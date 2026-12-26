//! Provider Instance, Auth Account and Model Route resolution.
//!
//! This module is the only compatibility boundary between the former
//! provider+credential input format and the authoritative routed model. Once
//! normalized, evaluation never consults both representations.

use super::auth::ProviderAuthManager;
use super::{resolve_credential, DiscoveredProviderModel, ProtocolClient, ProviderError};
use crate::config::{
    AppConfig, AuthAccountConfig, CredentialConfig, CredentialSource, LlmConfig, ModelProtocol,
    ModelRouteAffinity, ModelRouteCandidateConfig, ModelRouteConfig, ModelRouteSelection,
    PromptCacheStrategy, ProviderConfig, ProviderInstanceConfig,
};
use crate::llm::{
    Client, Message, ModelAttemptBinding, ModelAttemptBindingError, ModelFailure, ModelFailureKind,
    ModelRequestContext, ModelRouteDiagnostic, ModelStreamSender, PromptTokenCount,
    ProviderAccountDiagnostic, ReasoningEffort, Response, ToolDefinition,
};
use crate::memory::{
    AgentProviderBindingStore, AgentProviderPolicyMode, ProviderAccountStateMutation,
    ProviderAccountStateStore, ProviderAccountStatus,
};
use chrono::{Duration as ChronoDuration, Utc};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, RwLock};

pub(crate) const ROUTE_ADAPTER_VERSION: &str = "1";

fn split_discovered_catalog(
    catalog: Vec<DiscoveredProviderModel>,
) -> (
    Vec<String>,
    BTreeMap<String, crate::config::ProviderModelConfig>,
) {
    let mut models = Vec::with_capacity(catalog.len());
    let mut profiles = BTreeMap::new();
    for discovered in catalog {
        let has_capacity = discovered.profile.input_modalities.is_some()
            || discovered.profile.supported_reasoning_efforts.is_some()
            || discovered.profile.context_window_tokens.is_some()
            || discovered.profile.max_input_tokens.is_some()
            || discovered.profile.max_output_tokens.is_some()
            || !discovered.profile.model_input_limits().is_unspecified();
        if has_capacity {
            profiles.insert(discovered.id.clone(), discovered.profile);
        }
        models.push(discovered.id);
    }
    (models, profiles)
}

#[derive(Debug, Clone)]
pub struct EffectiveProviderCatalog {
    pub provider_instances: BTreeMap<String, ProviderInstanceConfig>,
    pub auth_accounts: BTreeMap<String, AuthAccountConfig>,
    pub credentials: BTreeMap<String, CredentialConfig>,
    pub model_routes: BTreeMap<String, ModelRouteConfig>,
    aliases: BTreeMap<String, String>,
}

impl EffectiveProviderCatalog {
    pub fn empty() -> Self {
        Self {
            provider_instances: BTreeMap::new(),
            auth_accounts: BTreeMap::new(),
            credentials: BTreeMap::new(),
            model_routes: BTreeMap::new(),
            aliases: BTreeMap::new(),
        }
    }

    pub fn from_config(app: &AppConfig) -> Result<Self, String> {
        let mut provider_instances = app.provider_instances.clone();
        let mut auth_accounts = app.auth_accounts.clone();
        let mut model_routes = app.model_routes.clone();

        // Normalize deployments created before the routed model existed.
        // Legacy and routed entries may coexist while the operator composes a
        // new catalog through the control plane, so normalize every missing
        // legacy provider instead of doing so only while the routed map is
        // completely empty. Explicit routed entries remain authoritative.
        for (provider_id, provider) in &app.providers {
            if !provider_instances.contains_key(provider_id) {
                let account_id = format!("{provider_id}-default");
                let accounts = if let Some(credential_ref) = &provider.credential {
                    auth_accounts
                        .entry(account_id.clone())
                        .or_insert_with(|| AuthAccountConfig {
                            auth_adapter: "credential".to_string(),
                            credential_ref: credential_ref.clone(),
                            secret_backend: None,
                            provider: Some(provider_id.clone()),
                            label: Some(format!("{provider_id} default")),
                            enabled: true,
                        });
                    vec![account_id]
                } else {
                    let account_id = format!("{provider_id}-anonymous");
                    auth_accounts
                        .entry(account_id.clone())
                        .or_insert_with(|| AuthAccountConfig {
                            auth_adapter: "none".to_string(),
                            credential_ref: String::new(),
                            secret_backend: None,
                            provider: Some(provider_id.clone()),
                            label: Some(format!("{provider_id} anonymous")),
                            enabled: true,
                        });
                    vec![account_id]
                };
                provider_instances.insert(
                    provider_id.clone(),
                    ProviderInstanceConfig {
                        adapter: "protocol-compatible".to_string(),
                        protocol: provider.protocol,
                        base_url: provider.base_url.clone(),
                        chat_token_limit_parameter: provider.chat_token_limit_parameter,
                        accounts,
                        models: provider.models.clone(),
                        headers: provider.headers.clone(),
                        env_headers: provider.env_headers.clone(),
                    },
                );
            }
        }

        if model_routes.is_empty() {
            if let Some(provider_id) = app.llm.provider.as_ref() {
                if !provider_instances.contains_key(provider_id) {
                    return Err(format!("Provider Instance '{provider_id}' is not defined"));
                }
                let mut models = app.llm.models.clone();
                if !models.iter().any(|model| model == &app.llm.model) {
                    models.push(app.llm.model.clone());
                }
                for model in models.into_iter().filter(|model| !model.trim().is_empty()) {
                    model_routes.insert(
                        model.clone(),
                        ModelRouteConfig {
                            display_alias: None,
                            aliases: Vec::new(),
                            candidates: vec![ModelRouteCandidateConfig {
                                provider: provider_id.clone(),
                                model: model.clone(),
                                priority: 0,
                                account: None,
                                capabilities: Vec::new(),
                            }],
                            affinity: ModelRouteAffinity::Context,
                            selection: ModelRouteSelection::AvailableLeastRecentlyUsed,
                            fallback: false,
                        },
                    );
                }
            } else if !app.llm.model.trim().is_empty()
                || app.llm.models.iter().any(|model| !model.trim().is_empty())
            {
                return Err("no model Provider is selected; run `morphz setup` first".to_string());
            }
        }

        let mut aliases = BTreeMap::new();
        for (provider_id, provider) in &provider_instances {
            if provider.base_url.trim().is_empty() {
                return Err(format!(
                    "Provider Instance '{provider_id}' has an empty base_url"
                ));
            }
            validate_provider_adapter_protocol(provider_id, provider)?;
            for account_id in &provider.accounts {
                validate_account_for_provider(&auth_accounts, account_id, provider_id)?;
            }
        }
        for (account_id, account) in &auth_accounts {
            if account.auth_adapter.trim().is_empty() {
                return Err(format!(
                    "Auth Account '{account_id}' has an empty auth_adapter"
                ));
            }
            if account.credential_ref.trim().is_empty() && account.auth_adapter != "none" {
                return Err(format!(
                    "Auth Account '{account_id}' has an empty credential_ref"
                ));
            }
            if let Some(provider_id) = account.provider.as_deref() {
                if !provider_instances.contains_key(provider_id) {
                    return Err(format!(
                        "Auth Account '{account_id}' references missing Provider Instance '{provider_id}'"
                    ));
                }
            }
        }
        for (route_id, route) in &model_routes {
            validate_route_id(route_id)?;
            register_alias(&mut aliases, route_id, route_id)?;
            if route.candidates.is_empty() {
                return Err(format!(
                    "Model Route '{route_id}' has no Provider candidates"
                ));
            }
            for alias in &route.aliases {
                register_alias(&mut aliases, alias, route_id)?;
            }
            if let Some(display_alias) = route.display_alias.as_deref() {
                let display_alias = display_alias.trim();
                if display_alias.is_empty() {
                    return Err(format!(
                        "Model Route '{route_id}' has an empty display_alias"
                    ));
                }
                if display_alias != route_id
                    && !route.aliases.iter().any(|alias| alias == display_alias)
                {
                    return Err(format!(
                        "display alias '{display_alias}' is not an available alias of Model Route '{route_id}'"
                    ));
                }
            }
            for candidate in &route.candidates {
                let provider = provider_instances.get(&candidate.provider).ok_or_else(|| {
                    format!(
                        "Model Route '{route_id}' references missing Provider Instance '{}'",
                        candidate.provider
                    )
                })?;
                if candidate.model.trim().is_empty() {
                    return Err(format!(
                        "Model Route '{route_id}' contains an empty physical model name"
                    ));
                }
                if let Some(account_id) = &candidate.account {
                    validate_account_for_provider(&auth_accounts, account_id, &candidate.provider)?;
                } else if provider.accounts.is_empty() {
                    return Err(format!(
                        "Provider Instance '{}' has no Auth Account",
                        candidate.provider
                    ));
                }
            }
        }

        Ok(Self {
            provider_instances,
            auth_accounts,
            credentials: app.credentials.clone(),
            model_routes,
            aliases,
        })
    }

    pub fn resolve_route(&self, alias: &str) -> Result<(&str, &ModelRouteConfig), String> {
        let route_id = self
            .aliases
            .get(alias)
            .ok_or_else(|| format!("model alias '{alias}' has no configured Model Route"))?;
        Ok((
            route_id,
            self.model_routes
                .get(route_id)
                .expect("alias map must reference an existing route"),
        ))
    }

    // Encode before account selection. Every possible destination must permit
    // the same continuation, including when a request fails over mid-turn.
    fn route_prefers_delta(&self, route: &ModelRouteConfig) -> bool {
        !route.candidates.is_empty()
            && route.candidates.iter().all(|candidate| {
                self.provider_instances
                    .get(&candidate.provider)
                    .is_some_and(|provider| {
                        provider
                            .models
                            .get(&candidate.model)
                            .map(|profile| profile.prompt_cache_strategy)
                            .unwrap_or_default()
                            == PromptCacheStrategy::Delta
                    })
            })
    }

    // Keep token counting and serialization aligned with mixed-route fallback.
    // The saved catalog retains the original choice for single-model routes.
    fn request_profiles(
        &self,
        route_id: &str,
        provider: &ProviderInstanceConfig,
        model: &str,
    ) -> BTreeMap<String, crate::config::ProviderModelConfig> {
        let mut profiles = provider.models.clone();
        if !self
            .model_routes
            .get(route_id)
            .is_some_and(|route| self.route_prefers_delta(route))
        {
            let profile = profiles.entry(model.to_string()).or_default();
            if profile.prompt_cache_strategy == PromptCacheStrategy::Delta {
                profile.prompt_cache_strategy = PromptCacheStrategy::Full;
            }
        }
        profiles
    }

    fn media_profiles(
        &self,
        binding: &ModelAttemptBinding,
        provider: &ProviderInstanceConfig,
    ) -> BTreeMap<String, crate::config::ProviderModelConfig> {
        let mut models =
            self.request_profiles(&binding.route_id, provider, &binding.physical_model);
        if let Some(inputs) = &binding.observed_input_modalities {
            models
                .entry(binding.physical_model.clone())
                .or_default()
                .input_modalities
                .get_or_insert_with(|| inputs.clone());
        }
        models
    }
}

fn validate_provider_adapter_protocol(
    provider_id: &str,
    provider: &ProviderInstanceConfig,
) -> Result<(), String> {
    let expected = match provider.adapter.as_str() {
        "openai-codex" => Some(ModelProtocol::OpenaiResponses),
        "kimi-code" => Some(ModelProtocol::OpenaiChat),
        "xai-subscription" => Some(ModelProtocol::OpenaiResponses),
        _ => None,
    };
    if let Some(expected) = expected {
        if provider.protocol != expected {
            return Err(format!(
                "Adapter '{}' of Provider Instance '{provider_id}' requires protocol '{}', found '{}'",
                provider.adapter,
                expected.as_str(),
                provider.protocol.as_str()
            ));
        }
    }
    Ok(())
}

fn validate_route_id(value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        Err("Model Route ID must not be empty".to_string())
    } else {
        Ok(())
    }
}

fn register_alias(
    aliases: &mut BTreeMap<String, String>,
    alias: &str,
    route_id: &str,
) -> Result<(), String> {
    let alias = alias.trim();
    if alias.is_empty() {
        return Err(format!("Model Route '{route_id}' contains an empty alias"));
    }
    if let Some(existing) = aliases.insert(alias.to_string(), route_id.to_string()) {
        if existing != route_id {
            return Err(format!(
                "model alias '{alias}' belongs to both Route '{existing}' and '{route_id}'"
            ));
        }
    }
    Ok(())
}

fn validate_account_for_provider(
    accounts: &BTreeMap<String, AuthAccountConfig>,
    account_id: &str,
    provider_id: &str,
) -> Result<(), String> {
    let account = accounts.get(account_id).ok_or_else(|| {
        format!("Provider '{provider_id}' references missing account '{account_id}'")
    })?;
    if account
        .provider
        .as_deref()
        .is_some_and(|id| id != provider_id)
    {
        return Err(format!(
            "Auth Account '{account_id}' belongs to Provider '{}', not '{provider_id}'",
            account.provider.as_deref().unwrap_or_default()
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Default)]
struct AccountRuntimeState {
    active: usize,
    last_used: u64,
}

#[derive(Debug, Clone)]
struct DurableAccountAvailability {
    healthy: bool,
    recoverable_static_failure: bool,
    route_revision: Option<u64>,
    status: Option<ProviderAccountStatus>,
    cooldown_until: Option<chrono::DateTime<Utc>>,
    last_error_kind: Option<String>,
    last_used: i64,
}

impl DurableAccountAvailability {
    fn selectable(&self) -> bool {
        self.healthy || self.recoverable_static_failure
    }

    fn summary(&self, account_id: &str, default_enabled: bool) -> String {
        match self.status {
            Some(status) => {
                let mut detail = format!("{account_id}={}", status.as_str());
                if let Some(error) = self.last_error_kind.as_deref() {
                    detail.push_str(&format!("({error})"));
                }
                if let Some(until) = self.cooldown_until {
                    detail.push_str(&format!(" until {until}"));
                }
                detail
            }
            None if default_enabled => format!("{account_id}=ready(default)"),
            None => format!("{account_id}=disabled(config)"),
        }
    }
}

#[derive(Debug, Default)]
struct RoutingState {
    clock: u64,
    accounts: HashMap<String, AccountRuntimeState>,
    affinity: HashMap<String, String>,
}

struct CachedProtocolClient {
    credential_revision: Option<u64>,
    observed_inputs: Option<Vec<crate::config::InputModality>>,
    client: Arc<ProtocolClient>,
}

pub struct RoutedClient {
    catalog: RwLock<EffectiveProviderCatalog>,
    llm: RwLock<LlmConfig>,
    selected_alias: RwLock<String>,
    state: Arc<Mutex<RoutingState>>,
    account_store: RwLock<Option<Arc<dyn ProviderAccountStateStore>>>,
    agent_binding_store: RwLock<Option<Arc<dyn AgentProviderBindingStore>>>,
    auth_manager: RwLock<Option<Arc<ProviderAuthManager>>>,
    clients: Mutex<HashMap<String, CachedProtocolClient>>,
    prompt_counters: Mutex<HashMap<String, Arc<ProtocolClient>>>,
}

impl RoutedClient {
    fn validate_agent_model_allowlist(
        catalog: &EffectiveProviderCatalog,
        llm: &LlmConfig,
    ) -> Result<(), String> {
        for configured in &llm.allowed_evaluation_models {
            let alias = configured.trim();
            if alias.is_empty() {
                return Err(
                    "llm.allowed_evaluation_models must not contain an empty model alias"
                        .to_string(),
                );
            }
            catalog.resolve_route(alias).map_err(|error| {
                format!(
                    "model alias '{alias}' in llm.allowed_evaluation_models is unavailable: {error}"
                )
            })?;
        }
        Ok(())
    }

    /// Creates an unconfigured routed client for first-run Dashboard setup.
    /// It cannot evaluate until a catalog is installed, but it retains the
    /// same hot-reload surface as a configured Runtime so the first OAuth/API
    /// account can become usable without replacing the process-local client.
    pub fn empty(llm: LlmConfig) -> Self {
        Self {
            catalog: RwLock::new(EffectiveProviderCatalog::empty()),
            llm: RwLock::new(llm),
            selected_alias: RwLock::new(String::new()),
            state: Arc::new(Mutex::new(RoutingState::default())),
            account_store: RwLock::new(None),
            agent_binding_store: RwLock::new(None),
            auth_manager: RwLock::new(None),
            clients: Mutex::new(HashMap::new()),
            prompt_counters: Mutex::new(HashMap::new()),
        }
    }

    pub fn for_diagnostics(app: &AppConfig) -> Result<Self, ProviderError> {
        let catalog = EffectiveProviderCatalog::from_config(app)?;
        Ok(Self {
            catalog: RwLock::new(catalog),
            llm: RwLock::new(app.llm.clone()),
            selected_alias: RwLock::new(app.llm.model.clone()),
            state: Arc::new(Mutex::new(RoutingState::default())),
            account_store: RwLock::new(None),
            agent_binding_store: RwLock::new(None),
            auth_manager: RwLock::new(None),
            clients: Mutex::new(HashMap::new()),
            prompt_counters: Mutex::new(HashMap::new()),
        })
    }

    pub fn validate_configured_primary(
        app: &AppConfig,
    ) -> Result<(super::SelectedProvider, String), ProviderError> {
        Self::validate_configured_primary_with_runtime(app, None, None)
    }

    pub fn validate_configured_primary_with_runtime(
        app: &AppConfig,
        auth_manager: Option<&ProviderAuthManager>,
        effective_enabled_overrides: Option<&BTreeMap<String, bool>>,
    ) -> Result<(super::SelectedProvider, String), ProviderError> {
        let alias = app.llm.model.trim().to_string();
        if alias.is_empty() {
            return Err("model alias must not be empty".into());
        }
        let client = Self::new(app, alias)?;
        if let Some(overrides) = effective_enabled_overrides {
            let mut catalog = client
                .catalog
                .write()
                .map_err(|_| "Provider routing table lock is poisoned".to_string())?;
            for (account_id, enabled) in overrides {
                if let Some(account) = catalog.auth_accounts.get_mut(account_id) {
                    account.enabled = *enabled;
                }
            }
        }
        let binding = client.primary_binding()?;
        let catalog = client.catalog()?;
        let provider = catalog
            .provider_instances
            .get(&binding.provider_instance_id)
            .ok_or_else(|| {
                format!(
                    "Attempt Binding references missing Provider Instance '{}'",
                    binding.provider_instance_id
                )
            })?;
        let account = catalog
            .auth_accounts
            .get(&binding.auth_account_id)
            .ok_or_else(|| {
                format!(
                    "Attempt Binding references missing Auth Account '{}'",
                    binding.auth_account_id
                )
            })?;
        let credential = match account.auth_adapter.as_str() {
            "none" => None,
            "credential" | "api-key" | "env" | "keychain" | "command" => {
                let cred_config = catalog
                    .credentials
                    .get(&account.credential_ref)
                    .ok_or_else(|| {
                        format!(
                            "Auth Account '{}' references missing Credential '{}'",
                            binding.auth_account_id, account.credential_ref
                        )
                    })?;
                let resolved = if cred_config.source == CredentialSource::Env {
                    if let Some(manager) = auth_manager {
                        let alias = cred_config.name.as_deref().ok_or_else(|| {
                            format!(
                                "Credential '{}' is missing an environment variable name",
                                account.credential_ref
                            )
                        })?;
                        manager.materialize_static_credential(alias)?
                    } else {
                        resolve_credential(&account.credential_ref, cred_config)?
                    }
                } else {
                    resolve_credential(&account.credential_ref, cred_config)?
                };
                let resolved =
                    resolved.and_then(|value| (!value.trim().is_empty()).then_some(value));
                if cred_config.source != CredentialSource::None && resolved.is_none() {
                    return Err(format!(
                        "Credential '{}' resolved no value",
                        account.credential_ref
                    )
                    .into());
                }
                resolved
            }
            adapter if adapter.ends_with("-oauth") => None,
            adapter => {
                return Err(format!("Auth Adapter '{adapter}' is not registered").into());
            }
        };
        let physical = ProviderConfig {
            protocol: provider.protocol,
            base_url: provider.base_url.clone(),
            chat_token_limit_parameter: provider.chat_token_limit_parameter,
            credential: None,
            models: catalog.request_profiles(&binding.route_id, provider, &binding.physical_model),
            headers: provider.headers.clone(),
            env_headers: provider.env_headers.clone(),
        };
        ProtocolClient::new_with_adapter_and_context(
            &physical,
            &provider.adapter,
            binding.physical_model.clone(),
            credential,
            &app.llm,
            BTreeMap::new(),
        )?;
        Ok((
            super::SelectedProvider {
                id: binding.provider_instance_id,
                protocol: provider.protocol,
                base_url: binding.endpoint,
                model: binding.requested_alias,
            },
            binding.auth_account_id,
        ))
    }

    pub fn new(app: &AppConfig, selected_alias: String) -> Result<Self, ProviderError> {
        let catalog = EffectiveProviderCatalog::from_config(app)?;
        catalog.resolve_route(&selected_alias)?;
        Self::validate_agent_model_allowlist(&catalog, &app.llm)?;
        Ok(Self {
            catalog: RwLock::new(catalog),
            llm: RwLock::new(app.llm.clone()),
            selected_alias: RwLock::new(selected_alias),
            state: Arc::new(Mutex::new(RoutingState::default())),
            account_store: RwLock::new(None),
            agent_binding_store: RwLock::new(None),
            auth_manager: RwLock::new(None),
            clients: Mutex::new(HashMap::new()),
            prompt_counters: Mutex::new(HashMap::new()),
        })
    }

    pub fn primary_binding(&self) -> Result<ModelAttemptBinding, String> {
        let request = Self::unscoped_control_request("startup");
        let alias = self.alias()?;
        let catalog = self.catalog()?;
        let (route_id, route) = catalog.resolve_route(&alias)?;
        let selection_route = Self::without_affinity(route);
        let (candidate, account_id) = self
            .select_candidate_and_account_local(
                &catalog,
                route_id,
                &selection_route,
                &request,
                None,
            )
            .map_err(|error| error.to_string())?;
        Ok(self.binding_from_selection(&catalog, &alias, route_id, route, candidate, account_id))
    }

    /// Build a request shape for Runtime control-plane work that has no
    /// owning Context or Session.  Empty identifiers are intentional here:
    /// they cannot be confused with a durable application identity.
    fn unscoped_control_request(attempt_id: &str) -> ModelRequestContext {
        ModelRequestContext {
            context_id: String::new(),
            session_id: String::new(),
            attempt_id: attempt_id.to_string(),
            objective_id: None,
            required_capabilities: Vec::new(),
        }
    }

    /// Control-plane selection must not create a sticky account affinity for
    /// an identity that does not exist.  The original route remains the
    /// immutable revision recorded in the resulting binding.
    fn without_affinity(route: &ModelRouteConfig) -> ModelRouteConfig {
        let mut selection_route = route.clone();
        selection_route.affinity = ModelRouteAffinity::None;
        selection_route
    }

    fn binding_from_selection(
        &self,
        catalog: &EffectiveProviderCatalog,
        alias: &str,
        route_id: &str,
        route: &ModelRouteConfig,
        candidate: ModelRouteCandidateConfig,
        account_id: String,
    ) -> ModelAttemptBinding {
        let provider = catalog
            .provider_instances
            .get(&candidate.provider)
            .expect("validated route provider");
        let model_input_limits = provider
            .models
            .get(&candidate.model)
            .map(crate::config::ProviderModelConfig::model_input_limits)
            .unwrap_or_default();
        let protocol = provider.protocol;
        ModelAttemptBinding {
            requested_alias: alias.to_string(),
            route_id: route_id.to_string(),
            route_revision: Self::route_revision(route_id, route),
            provider_instance_id: candidate.provider,
            auth_account_id: account_id,
            physical_model: candidate.model,
            protocol: protocol.as_str().to_string(),
            provider_adapter: provider.adapter.clone(),
            provider_adapter_version: ROUTE_ADAPTER_VERSION.to_string(),
            endpoint: provider.base_url.clone(),
            request_session_id: None,
            capabilities: candidate.capabilities,
            observed_input_modalities: None,
            model_input_limits,
        }
    }

    async fn diagnostic_binding(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> Result<ModelAttemptBinding, String> {
        let catalog = self.catalog()?;
        let (route_id, route) = catalog.resolve_route(alias)?;
        let candidate_and_account = if let Some(account_id) = account_id {
            let account = catalog
                .auth_accounts
                .get(account_id)
                .ok_or_else(|| format!("Auth Account '{account_id}' does not exist"))?;
            let mut candidates = route.candidates.clone();
            candidates.sort_by_key(|candidate| candidate.priority);
            let candidate = candidates
                .into_iter()
                .find(|candidate| {
                    Self::candidate_accounts(&catalog, candidate)
                        .is_ok_and(|accounts| accounts.contains(&account_id))
                })
                .ok_or_else(|| {
                    format!(
                        "Auth Account '{account_id}' does not belong to any candidate of Model Route '{route_id}'"
                    )
                })?;
            if account
                .provider
                .as_deref()
                .is_some_and(|provider| provider != candidate.provider)
            {
                return Err(format!(
                    "Auth Account '{account_id}' does not match candidate Provider '{}'",
                    candidate.provider
                ));
            }
            (candidate, account_id.to_string())
        } else {
            self.select_candidate_and_account(
                &catalog,
                route_id,
                route,
                &ModelRequestContext {
                    context_id: "operator-diagnostic".to_string(),
                    session_id: "operator-diagnostic".to_string(),
                    attempt_id: format!("diagnostic:{route_id}"),
                    objective_id: None,
                    required_capabilities: Vec::new(),
                },
                None,
            )
            .await
            .map_err(|error| error.to_string())?
        };
        Ok(self.binding_from_selection(
            &catalog,
            alias,
            route_id,
            route,
            candidate_and_account.0,
            candidate_and_account.1,
        ))
    }

    fn alias(&self) -> Result<String, String> {
        self.selected_alias
            .read()
            .map(|value| value.clone())
            .map_err(|_| "Model Route selection lock is poisoned".to_string())
    }

    fn catalog(&self) -> Result<EffectiveProviderCatalog, String> {
        self.catalog
            .read()
            .map(|catalog| catalog.clone())
            .map_err(|_| "Provider routing table lock is poisoned".to_string())
    }

    /// Local measurement never acquires credentials or updates durable
    /// account scheduling state. Only media needs the catalog point read.
    fn measurement_binding(
        &self,
        requested_model: Option<&str>,
        scope: &str,
    ) -> Result<(EffectiveProviderCatalog, ModelAttemptBinding), ProviderError> {
        let alias = requested_model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .map_or_else(|| self.alias(), Ok)?;
        let catalog = self.catalog()?;
        let (route_id, route) = catalog.resolve_route(&alias)?;
        let request = ModelRequestContext {
            context_id: scope.to_string(),
            session_id: scope.to_string(),
            attempt_id: format!("measurement:{scope}"),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let (candidate, account) =
            self.select_candidate_and_account_local(&catalog, route_id, route, &request, None)?;
        let binding =
            self.binding_from_selection(&catalog, &alias, route_id, route, candidate, account);
        Ok((catalog, binding))
    }

    #[cfg(test)]
    fn local_prompt_counter(
        &self,
        requested_model: Option<&str>,
        scope: &str,
    ) -> Result<Arc<ProtocolClient>, ProviderError> {
        let (catalog, binding) = self.measurement_binding(requested_model, scope)?;
        self.counter_for_binding(&catalog, &binding)
    }

    fn counter_for_binding(
        &self,
        catalog: &EffectiveProviderCatalog,
        binding: &ModelAttemptBinding,
    ) -> Result<Arc<ProtocolClient>, ProviderError> {
        let provider = catalog
            .provider_instances
            .get(&binding.provider_instance_id)
            .expect("validated route provider");
        let cache_key = format!(
            "{}:{}:{}:{}:{:?}",
            binding.provider_instance_id,
            provider.adapter,
            binding.physical_model,
            binding.route_id,
            binding.observed_input_modalities
        );
        if let Some(client) = self
            .prompt_counters
            .lock()
            .map_err(|_| "Prompt counter cache lock is poisoned")?
            .get(&cache_key)
            .cloned()
        {
            return Ok(client);
        }
        let physical = ProviderConfig {
            protocol: provider.protocol,
            base_url: provider.base_url.clone(),
            chat_token_limit_parameter: provider.chat_token_limit_parameter,
            credential: None,
            models: catalog.media_profiles(binding, provider),
            headers: provider.headers.clone(),
            // Sensitive transport headers are unnecessary for local request
            // serialization and resolving them here would violate the Client
            // token-counter contract.
            env_headers: BTreeMap::new(),
        };
        let llm = self
            .llm
            .read()
            .map_err(|_| "LLM configuration lock is poisoned")?
            .clone();
        let client = Arc::new(ProtocolClient::new_with_adapter(
            &physical,
            &provider.adapter,
            binding.physical_model.clone(),
            None,
            &llm,
        )?);
        let mut counters = self
            .prompt_counters
            .lock()
            .map_err(|_| "Prompt counter cache lock is poisoned")?;
        Ok(counters
            .entry(cache_key)
            .or_insert_with(|| Arc::clone(&client))
            .clone())
    }

    fn candidate_accounts<'a>(
        catalog: &'a EffectiveProviderCatalog,
        candidate: &'a ModelRouteCandidateConfig,
    ) -> Result<Vec<&'a str>, String> {
        let provider = catalog
            .provider_instances
            .get(&candidate.provider)
            .ok_or_else(|| format!("Provider Instance '{}' does not exist", candidate.provider))?;
        let ids = candidate
            .account
            .as_deref()
            .map(|id| vec![id])
            .unwrap_or_else(|| provider.accounts.iter().map(String::as_str).collect());
        let mut accounts = Vec::new();
        for id in ids {
            catalog
                .auth_accounts
                .get(id)
                .ok_or_else(|| format!("Auth Account '{id}' does not exist"))?;
            accounts.push(id);
        }
        Ok(accounts)
    }

    fn account_is_agent_allowed(
        allowed_accounts: Option<&BTreeMap<String, ()>>,
        account_id: &str,
    ) -> bool {
        allowed_accounts.is_none_or(|allowed| allowed.contains_key(account_id))
    }

    fn affinity_key(
        route_id: &str,
        route: &ModelRouteConfig,
        request: &ModelRequestContext,
    ) -> Option<String> {
        let scope = match route.affinity {
            ModelRouteAffinity::None => return None,
            ModelRouteAffinity::Session => &request.session_id,
            ModelRouteAffinity::Context => &request.context_id,
            ModelRouteAffinity::Objective => {
                request.objective_id.as_ref().unwrap_or(&request.context_id)
            }
            ModelRouteAffinity::Explicit => return None,
        };
        Some(format!("{route_id}:{scope}"))
    }

    fn eligible_route_candidates(
        route_id: &str,
        route: &ModelRouteConfig,
        request: &ModelRequestContext,
    ) -> Result<Vec<ModelRouteCandidateConfig>, ModelAttemptBindingError> {
        let mut candidates = route.candidates.clone();
        candidates.sort_by_key(|candidate| candidate.priority);
        candidates.retain(|candidate| {
            request
                .required_capabilities
                .iter()
                .all(|required| candidate.capabilities.iter().any(|item| item == required))
        });
        if candidates.is_empty() {
            return Err(ModelAttemptBindingError::configuration(format!(
                "Model Route '{route_id}' has no candidate satisfying capabilities {:?}",
                request.required_capabilities
            )));
        }

        // Account failover and model fallback are separate authorities. A
        // route may contain several account-pinned targets for the same
        // physical model; those remain eligible by default. Crossing to a
        // different physical model is permitted only when the operator has
        // explicitly enabled fallback for this route.
        if !route.fallback {
            let primary_model = candidates
                .first()
                .expect("non-empty candidates")
                .model
                .clone();
            candidates.retain(|candidate| candidate.model == primary_model);
        }
        Ok(candidates)
    }

    fn select_candidate_and_account_local(
        &self,
        catalog: &EffectiveProviderCatalog,
        route_id: &str,
        route: &ModelRouteConfig,
        request: &ModelRequestContext,
        allowed_accounts: Option<&BTreeMap<String, ()>>,
    ) -> Result<(ModelRouteCandidateConfig, String), ModelAttemptBindingError> {
        let candidates = Self::eligible_route_candidates(route_id, route, request)?;

        let affinity_key = Self::affinity_key(route_id, route, request);
        let mut state = self.state.lock().map_err(|_| {
            ModelAttemptBindingError::runtime("account scheduling-state lock is poisoned")
        })?;
        if let Some(account_id) = affinity_key
            .as_ref()
            .and_then(|key| state.affinity.get(key))
            .cloned()
        {
            for candidate in &candidates {
                if Self::candidate_accounts(catalog, candidate)
                    .map_err(ModelAttemptBindingError::configuration)?
                    .contains(&account_id.as_str())
                    && Self::account_is_agent_allowed(allowed_accounts, &account_id)
                {
                    return Ok((candidate.clone(), account_id));
                }
            }
        }

        let mut choices = Vec::new();
        for candidate in candidates {
            for account_id in Self::candidate_accounts(catalog, &candidate)
                .map_err(ModelAttemptBindingError::configuration)?
            {
                if !Self::account_is_agent_allowed(allowed_accounts, account_id) {
                    continue;
                }
                if !catalog
                    .auth_accounts
                    .get(account_id)
                    .is_some_and(AuthAccountConfig::enabled)
                {
                    continue;
                }
                let runtime = state.accounts.get(account_id).cloned().unwrap_or_default();
                choices.push((
                    candidate.priority,
                    runtime.active,
                    runtime.last_used,
                    candidate.clone(),
                    account_id.to_string(),
                ));
            }
        }
        choices.sort_by_key(
            |(priority, active, last_used, _, _)| match route.selection {
                ModelRouteSelection::Priority => (*priority, 0, 0),
                ModelRouteSelection::AvailableLeastRecentlyUsed => (*priority, *active, *last_used),
            },
        );
        let (_, _, _, candidate, account_id) = choices.into_iter().next().ok_or_else(|| {
            ModelAttemptBindingError::account_unavailable(format!(
                "Model Route '{route_id}' has no enabled Auth Account"
            ))
        })?;
        if let Some(key) = affinity_key {
            state.affinity.insert(key, account_id.clone());
        }
        Ok((candidate, account_id))
    }

    fn account_store(&self) -> Option<Arc<dyn ProviderAccountStateStore>> {
        self.account_store
            .read()
            .ok()
            .and_then(|store| store.clone())
    }

    fn agent_binding_store(&self) -> Option<Arc<dyn AgentProviderBindingStore>> {
        self.agent_binding_store
            .read()
            .ok()
            .and_then(|store| store.clone())
    }

    async fn agent_allowed_accounts(
        &self,
        request: &ModelRequestContext,
        catalog: &EffectiveProviderCatalog,
    ) -> Result<Option<BTreeMap<String, ()>>, ModelAttemptBindingError> {
        let Some(store) = self.agent_binding_store() else {
            return Ok(None);
        };
        let binding_set = store
            .get_context_agent_provider_bindings(&request.context_id)
            .await
            .map_err(|error| {
                ModelAttemptBindingError::runtime(format!(
                    "failed to resolve Agent Provider policy for Context '{}': {error}",
                    request.context_id
                ))
            })?
            .ok_or_else(|| {
                ModelAttemptBindingError::runtime(format!(
                    "Context '{}' is not durable, so its Agent Provider authority cannot be resolved",
                    request.context_id
                ))
            })?;
        let accounts = match binding_set.mode {
            AgentProviderPolicyMode::Inherit => catalog
                .auth_accounts
                .iter()
                .filter(|(id, account)| {
                    account.enabled && !binding_set.excluded_accounts.contains(id)
                })
                .map(|(id, _)| (id.clone(), ()))
                .collect::<BTreeMap<_, _>>(),
            AgentProviderPolicyMode::Restricted => binding_set
                .bindings
                .into_iter()
                .map(|binding| (binding.account_id, ()))
                .collect(),
        };
        if accounts.is_empty() {
            return Err(ModelAttemptBindingError::configuration(format!(
                "Agent '{}' has no Provider Account binding available under its policy; its operator must configure an enabled account before model evaluation",
                binding_set.agent_id
            )));
        }
        Ok(Some(accounts))
    }

    async fn account_availability(
        store: &dyn ProviderAccountStateStore,
        route_id: &str,
        account_id: &str,
        config: &AuthAccountConfig,
    ) -> Result<DurableAccountAvailability, ModelAttemptBindingError> {
        let (account_state, route_state) = tokio::try_join!(
            async {
                store
                    .get_provider_account_state(account_id)
                    .await
                    .map_err(|error| {
                        ModelAttemptBindingError::runtime(format!(
                            "failed to read Provider Account '{account_id}' state: {error}"
                        ))
                    })
            },
            async {
                store
                    .get_provider_route_account_state(route_id, account_id)
                    .await
                    .map_err(|error| {
                        ModelAttemptBindingError::runtime(format!(
                            "failed to read Model Route '{route_id}' Provider Account '{account_id}' state: {error}"
                        ))
                    })
            },
        )?;
        let last_used = route_state
            .as_ref()
            .and_then(|state| state.last_used_at)
            .map(|value| value.timestamp_millis())
            .unwrap_or_default();
        // A non-OAuth credential may be changed outside the Runtime (env,
        // keychain, command, managed secret, or a local gateway switching its
        // upstream account). A persisted Invalid(authentication) row cannot
        // prove the current credential is still invalid and must not form a
        // permanent restart-proof dead end. OAuth accounts remain fenced
        // until their explicit login/refresh authority marks them Ready.
        let account_fenced_by_operator_or_refresh = account_state.as_ref().is_some_and(|state| {
            matches!(
                state.status,
                ProviderAccountStatus::Disabled
                    | ProviderAccountStatus::Revoked
                    | ProviderAccountStatus::Refreshing
            )
        });
        let now = Utc::now();
        let route_healthy = route_state
            .as_ref()
            .is_none_or(|state| state.status.is_selectable(state.cooldown_until, now));
        let recoverable_static_failure = config.enabled
            && !account_fenced_by_operator_or_refresh
            && !config.auth_adapter.ends_with("-oauth")
            && (account_state.as_ref().is_some_and(|state| {
                route_healthy
                    && state.status == ProviderAccountStatus::Invalid
                    && state.last_error_kind.as_deref()
                        == Some(ModelFailureKind::Authentication.as_str())
            }) || route_state.as_ref().is_some_and(|state| {
                (state.status == ProviderAccountStatus::Invalid
                    && state.last_error_kind.as_deref()
                        == Some(ModelFailureKind::Authentication.as_str()))
                    || state.status == ProviderAccountStatus::QuotaExhausted
            }));
        let account_healthy = account_state.as_ref().is_none_or(|state| {
            match state.status {
                ProviderAccountStatus::Ready => true,
                ProviderAccountStatus::Refreshing
                | ProviderAccountStatus::Invalid
                | ProviderAccountStatus::Revoked
                | ProviderAccountStatus::Disabled => false,
                // These statuses belonged to the legacy account-global
                // health model. They are deliberately ignored here even
                // before the startup migration cleans them up: throttling
                // and physical-model quota are route-local facts.
                ProviderAccountStatus::RateLimited
                | ProviderAccountStatus::QuotaExhausted
                | ProviderAccountStatus::Cooldown => true,
            }
        });
        let diagnostic_state = route_state.as_ref().filter(|state| {
            state.status != ProviderAccountStatus::Ready || state.last_error_kind.is_some()
        });
        let status = diagnostic_state
            .map(|state| state.status)
            .or_else(|| account_state.as_ref().map(|state| state.status));
        let cooldown_until = diagnostic_state
            .and_then(|state| state.cooldown_until)
            .or_else(|| {
                account_state
                    .as_ref()
                    .and_then(|state| state.cooldown_until)
            });
        let last_error_kind = diagnostic_state
            .and_then(|state| state.last_error_kind.clone())
            .or_else(|| {
                account_state
                    .as_ref()
                    .and_then(|state| state.last_error_kind.clone())
            });
        Ok(DurableAccountAvailability {
            healthy: config.enabled && account_healthy && route_healthy,
            recoverable_static_failure,
            route_revision: route_state.as_ref().map(|state| state.revision),
            status,
            cooldown_until,
            last_error_kind,
            last_used,
        })
    }

    async fn select_candidate_and_account(
        &self,
        catalog: &EffectiveProviderCatalog,
        route_id: &str,
        route: &ModelRouteConfig,
        request: &ModelRequestContext,
        allowed_accounts: Option<&BTreeMap<String, ()>>,
    ) -> Result<(ModelRouteCandidateConfig, String), ModelAttemptBindingError> {
        let Some(store) = self.account_store() else {
            return self.select_candidate_and_account_local(
                catalog,
                route_id,
                route,
                request,
                allowed_accounts,
            );
        };
        let candidates = Self::eligible_route_candidates(route_id, route, request)?;

        let affinity_scope = Self::affinity_key(route_id, route, request).map(|key| {
            key.strip_prefix(&format!("{route_id}:"))
                .unwrap_or(&key)
                .to_string()
        });
        if let Some(scope_key) = affinity_scope.as_deref() {
            if let Some(affinity) = store
                .get_provider_account_affinity(route_id, scope_key)
                .await
                .map_err(|error| {
                    ModelAttemptBindingError::runtime(format!(
                        "failed to read Model Route affinity: {error}"
                    ))
                })?
            {
                for candidate in &candidates {
                    let Some(account) = catalog.auth_accounts.get(&affinity.account_id) else {
                        continue;
                    };
                    if Self::candidate_accounts(catalog, candidate)
                        .map_err(ModelAttemptBindingError::configuration)?
                        .contains(&affinity.account_id.as_str())
                        && Self::account_is_agent_allowed(allowed_accounts, &affinity.account_id)
                    {
                        let availability = Self::account_availability(
                            store.as_ref(),
                            route_id,
                            &affinity.account_id,
                            account,
                        )
                        .await?;
                        // A stale static credential/quota failure is a
                        // last-resort probe,
                        // not a sticky preference. Give every healthy account
                        // a chance below before retrying this affinity.
                        if !availability.healthy {
                            continue;
                        }
                        if store
                            .compare_and_set_provider_route_account_state(
                                route_id,
                                &affinity.account_id,
                                ProviderAccountStateMutation {
                                    expected_revision: availability.route_revision,
                                    status: ProviderAccountStatus::Ready,
                                    cooldown_until: None,
                                    last_error_kind: None,
                                    mark_used: true,
                                },
                            )
                            .await
                            .is_ok()
                        {
                            return Ok((candidate.clone(), affinity.account_id));
                        }
                    }
                }
            }
        }

        let local_accounts = self
            .state
            .lock()
            .map_err(|_| {
                ModelAttemptBindingError::runtime("account scheduling-state lock is poisoned")
            })?
            .accounts
            .clone();
        let mut healthy_choices = Vec::new();
        let mut recovery_choices = Vec::new();
        let mut unavailable = Vec::new();
        for candidate in candidates {
            for account_id in Self::candidate_accounts(catalog, &candidate)
                .map_err(ModelAttemptBindingError::configuration)?
            {
                if !Self::account_is_agent_allowed(allowed_accounts, account_id) {
                    continue;
                }
                let account = catalog
                    .auth_accounts
                    .get(account_id)
                    .expect("validated route account");
                let availability =
                    Self::account_availability(store.as_ref(), route_id, account_id, account)
                        .await?;
                if !availability.selectable() {
                    unavailable.push(availability.summary(account_id, account.enabled));
                    continue;
                }
                let local = local_accounts.get(account_id).cloned().unwrap_or_default();
                let choice = (
                    candidate.priority,
                    local.active,
                    availability.last_used,
                    local.last_used,
                    candidate.clone(),
                    account_id.to_string(),
                    availability.route_revision,
                );
                if availability.recoverable_static_failure {
                    recovery_choices.push(choice);
                } else {
                    healthy_choices.push(choice);
                }
            }
        }
        let mut choices = if healthy_choices.is_empty() {
            recovery_choices
        } else {
            healthy_choices
        };
        choices.sort_by_key(
            |(priority, active, durable_last_used, local_last_used, _, _, _)| match route.selection
            {
                ModelRouteSelection::Priority => (*priority, 0, 0, 0),
                ModelRouteSelection::AvailableLeastRecentlyUsed => (
                    *priority,
                    *active,
                    *durable_last_used,
                    i64::try_from(*local_last_used).unwrap_or(i64::MAX),
                ),
            },
        );
        let (_, _, _, _, candidate, account_id, expected_revision) =
            choices.into_iter().next().ok_or_else(|| {
                unavailable.sort();
                unavailable.dedup();
                ModelAttemptBindingError::account_unavailable(format!(
                    "Model Route '{route_id}' has no currently available Auth Account{}",
                    if unavailable.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", unavailable.join(", "))
                    }
                ))
            })?;
        let usage_update = store
            .compare_and_set_provider_route_account_state(
                route_id,
                &account_id,
                ProviderAccountStateMutation {
                    expected_revision,
                    status: ProviderAccountStatus::Ready,
                    cooldown_until: None,
                    last_error_kind: None,
                    mark_used: true,
                },
            )
            .await;
        if let Err(error) = usage_update {
            // Another request or an operator may have changed the state after
            // selection. Accept the winner's state only when the account is
            // still healthy; an explicit disable/revoke or a newly observed
            // failure must fence this binding.
            let account = catalog
                .auth_accounts
                .get(&account_id)
                .expect("validated route account");
            let refreshed =
                Self::account_availability(store.as_ref(), route_id, &account_id, account).await?;
            if !refreshed.healthy {
                return Err(ModelAttemptBindingError::runtime(format!(
                    "failed to update Provider Account '{account_id}' usage state: {error}"
                )));
            }
        }
        if let Some(scope_key) = affinity_scope {
            store
                .put_provider_account_affinity(route_id, &scope_key, &account_id)
                .await
                .map_err(|error| {
                    ModelAttemptBindingError::runtime(format!(
                        "failed to write Model Route affinity: {error}"
                    ))
                })?;
        }
        Ok((candidate, account_id))
    }

    fn account_state_after_failure(
        account: Option<&AuthAccountConfig>,
        failure: Option<&ModelFailure>,
    ) -> (
        ProviderAccountStatus,
        Option<chrono::DateTime<Utc>>,
        Option<&'static str>,
    ) {
        match failure.map(|value| value.kind) {
            Some(ModelFailureKind::RateLimited) => {
                // Keep the existing route cooldown as a floor. An oversized
                // delay must neither overflow chrono nor write a timestamp
                // outside the durable store's four-digit RFC 3339 years.
                let now = Utc::now();
                let last_second = 253_402_300_799; // 9999-12-31T23:59:59Z
                let seconds = failure
                    .and_then(|failure| failure.retry_after_secs)
                    .unwrap_or_default()
                    .clamp(60, (last_second - now.timestamp()) as u64);
                (
                    ProviderAccountStatus::RateLimited,
                    Some(now + ChronoDuration::seconds(seconds as i64)),
                    Some(ModelFailureKind::RateLimited.as_str()),
                )
            }
            Some(ModelFailureKind::Authentication)
                if account.is_some_and(|config| config.auth_adapter.ends_with("-oauth")) =>
            {
                (
                    ProviderAccountStatus::Invalid,
                    None,
                    Some(ModelFailureKind::Authentication.as_str()),
                )
            }
            Some(ModelFailureKind::QuotaExhausted) => (
                ProviderAccountStatus::QuotaExhausted,
                None,
                Some(ModelFailureKind::QuotaExhausted.as_str()),
            ),
            // Static credentials can change outside the Runtime, and a
            // protocol-compatible gateway may be switching an upstream
            // subscription behind one stable Morphz credential. Preserve the
            // diagnostic but never turn one request's 401/403 into a permanent
            // cross-model, cross-restart exclusion. Provider circuit backoff
            // remains the authority for repeated physical failures.
            Some(kind) => (ProviderAccountStatus::Ready, None, Some(kind.as_str())),
            None => (ProviderAccountStatus::Ready, None, Some("unknown")),
        }
    }

    async fn record_account_state_observation(
        &self,
        account_id: &str,
        status: ProviderAccountStatus,
        cooldown_until: Option<chrono::DateTime<Utc>>,
        error_kind: Option<&str>,
        mark_used: bool,
    ) {
        let Some(store) = self.account_store() else {
            return;
        };
        // A request or health probe only contributes an observation. It must
        // not revive an account disabled or revoked by newer operator action.
        let mut last_conflict = None;
        for _ in 0..3 {
            let current = match store.get_provider_account_state(account_id).await {
                Ok(current) => current,
                Err(error) => {
                    tracing::warn!(
                        account_id,
                        error = %error,
                        event_code = "provider.account_state.observation_read_failed",
                        "Failed to read the Provider Account state while recording an observation"
                    );
                    return;
                }
            };
            if current.as_ref().is_some_and(|state| {
                matches!(
                    state.status,
                    ProviderAccountStatus::Disabled | ProviderAccountStatus::Revoked
                )
            }) {
                return;
            }
            let expected_revision = current.as_ref().map(|state| state.revision);
            match store
                .compare_and_set_provider_account_state(
                    account_id,
                    expected_revision,
                    status,
                    cooldown_until,
                    error_kind,
                    mark_used,
                )
                .await
            {
                Ok(_) => return,
                Err(error) => last_conflict = Some(error.to_string()),
            }
        }
        tracing::warn!(
            account_id,
            error = last_conflict.as_deref().unwrap_or("unknown CAS conflict"),
            event_code = "provider.account_state.observation_cas_exhausted",
            "Provider Account observation was not persisted after bounded CAS retries"
        );
    }

    async fn record_route_account_state_observation(
        &self,
        route_id: &str,
        account_id: &str,
        status: ProviderAccountStatus,
        cooldown_until: Option<chrono::DateTime<Utc>>,
        error_kind: Option<&str>,
        mark_used: bool,
    ) {
        let Some(store) = self.account_store() else {
            return;
        };
        let mut last_conflict = None;
        for _ in 0..3 {
            let current = match store
                .get_provider_route_account_state(route_id, account_id)
                .await
            {
                Ok(current) => current,
                Err(error) => {
                    tracing::warn!(
                        route_id,
                        account_id,
                        error = %error,
                        event_code = "provider.route_account_state.observation_read_failed",
                        "Failed to read the Model Route account state while recording an observation"
                    );
                    return;
                }
            };
            // Concurrent attempts can return out of order. No new attempt
            // could have bound this route during its cooldown, so an older
            // response cannot cancel or shorten that fence, even on CAS retry.
            if current.as_ref().is_some_and(|state| {
                state.status == ProviderAccountStatus::RateLimited
                    && state.cooldown_until.is_some_and(|until| {
                        until > Utc::now() && cooldown_until.is_none_or(|next| next <= until)
                    })
            }) {
                return;
            }
            let expected_revision = current.as_ref().map(|state| state.revision);
            match store
                .compare_and_set_provider_route_account_state(
                    route_id,
                    account_id,
                    ProviderAccountStateMutation {
                        expected_revision,
                        status,
                        cooldown_until,
                        last_error_kind: error_kind.map(ToOwned::to_owned),
                        mark_used,
                    },
                )
                .await
            {
                Ok(_) => return,
                Err(error) => last_conflict = Some(error.to_string()),
            }
        }
        tracing::warn!(
            route_id,
            account_id,
            error = last_conflict.as_deref().unwrap_or("unknown CAS conflict"),
            event_code = "provider.route_account_state.observation_cas_exhausted",
            "Model Route account observation was not persisted after bounded CAS retries"
        );
    }

    async fn recover_legacy_static_account_state_after_success(&self, account_id: &str) {
        let Some(store) = self.account_store() else {
            return;
        };
        let mut last_conflict = None;
        for _ in 0..3 {
            let current = match store.get_provider_account_state(account_id).await {
                Ok(Some(current)) => current,
                Ok(None) => return,
                Err(error) => {
                    tracing::warn!(
                        account_id,
                        error = %error,
                        event_code = "provider.account_state.legacy_recovery_read_failed",
                        "Failed to read legacy account-global Provider health after a successful static request"
                    );
                    return;
                }
            };
            let is_legacy_transient = matches!(
                current.status,
                ProviderAccountStatus::RateLimited
                    | ProviderAccountStatus::QuotaExhausted
                    | ProviderAccountStatus::Cooldown
            ) || (current.status == ProviderAccountStatus::Invalid
                && current.last_error_kind.as_deref()
                    == Some(ModelFailureKind::Authentication.as_str()));
            if !is_legacy_transient {
                return;
            }
            match store
                .compare_and_set_provider_account_state(
                    account_id,
                    Some(current.revision),
                    ProviderAccountStatus::Ready,
                    None,
                    None,
                    false,
                )
                .await
            {
                Ok(_) => return,
                Err(error) => last_conflict = Some(error.to_string()),
            }
        }
        tracing::warn!(
            account_id,
            error = last_conflict.as_deref().unwrap_or("unknown CAS conflict"),
            event_code = "provider.account_state.legacy_recovery_cas_exhausted",
            "Legacy account-global Provider health was not cleared after bounded CAS retries"
        );
    }

    async fn record_binding_observation(
        &self,
        binding: &ModelAttemptBinding,
        account: Option<&AuthAccountConfig>,
        result: Result<(), &ProviderError>,
    ) {
        let failure = result
            .err()
            .and_then(|error| error.downcast_ref::<ModelFailure>());
        let (status, cooldown_until, error_kind) = if result.is_ok() {
            (ProviderAccountStatus::Ready, None, None)
        } else {
            Self::account_state_after_failure(account, failure)
        };
        let oauth_authentication_failure = failure.is_some_and(|failure| {
            failure.kind == ModelFailureKind::Authentication
                && account.is_some_and(|config| config.auth_adapter.ends_with("-oauth"))
        });
        if oauth_authentication_failure {
            self.record_account_state_observation(
                &binding.auth_account_id,
                status,
                cooldown_until,
                error_kind,
                false,
            )
            .await;
        } else {
            if result.is_ok()
                && account.is_some_and(|config| !config.auth_adapter.ends_with("-oauth"))
            {
                self.recover_legacy_static_account_state_after_success(&binding.auth_account_id)
                    .await;
            }
            self.record_route_account_state_observation(
                &binding.route_id,
                &binding.auth_account_id,
                status,
                cooldown_until,
                error_kind,
                false,
            )
            .await;
        }
    }

    async fn record_account_result(
        &self,
        binding: &ModelAttemptBinding,
        result: &Result<Response, ProviderError>,
    ) {
        let account = self
            .catalog()
            .ok()
            .and_then(|catalog| catalog.auth_accounts.get(&binding.auth_account_id).cloned());
        self.record_binding_observation(binding, account.as_ref(), result.as_ref().map(|_| ()))
            .await;
    }

    fn auth_manager(&self) -> Option<Arc<ProviderAuthManager>> {
        self.auth_manager
            .read()
            .ok()
            .and_then(|manager| manager.clone())
    }

    async fn protocol_client(
        &self,
        binding: &ModelAttemptBinding,
    ) -> Result<Arc<ProtocolClient>, ProviderError> {
        let catalog = self.catalog()?;
        let account = catalog
            .auth_accounts
            .get(&binding.auth_account_id)
            .ok_or_else(|| {
                format!(
                    "Attempt Binding references missing Auth Account '{}'",
                    binding.auth_account_id
                )
            })?;
        let oauth = account.auth_adapter.ends_with("-oauth");
        let auth_manager = self.auth_manager();
        // Capture before materialization. An in-flight build may overlap a
        // rotation, but its old generation can never be reused by a subsequent
        // request. Replacing one bounded cache entry also releases the old key.
        let credential_revision = auth_manager.as_ref().and_then(|manager| {
            catalog
                .credentials
                .get(&account.credential_ref)
                .filter(|credential| credential.source == CredentialSource::Env)
                .map(|_| manager.credential_revision())
        });
        let cache_key = format!(
            "{}:{}:{}:{}:{}",
            binding.provider_instance_id,
            binding.auth_account_id,
            binding.physical_model,
            binding.route_id,
            binding.route_revision,
        );
        let provider = catalog
            .provider_instances
            .get(&binding.provider_instance_id)
            .ok_or("Bound Provider Instance is no longer configured")?;
        if provider.base_url != binding.endpoint
            || provider.protocol.as_str() != binding.protocol
            || provider.adapter != binding.provider_adapter
        {
            return Err("Bound Provider endpoint changed before dispatch".into());
        }
        if !oauth {
            if let Some(client) = self
                .clients
                .lock()
                .map_err(|_| "Provider Client cache lock is poisoned")?
                .get(&cache_key)
                .filter(|cached| cached.credential_revision == credential_revision)
                .filter(|cached| cached.observed_inputs == binding.observed_input_modalities)
                .map(|cached| Arc::clone(&cached.client))
            {
                return Ok(client);
            }
        }
        let mut headers = provider.headers.clone();
        let mut request_context = BTreeMap::new();
        let credential = match account.auth_adapter.as_str() {
            "none" => None,
            "credential" | "api-key" | "env" | "keychain" | "command" => {
                let config = catalog
                    .credentials
                    .get(&account.credential_ref)
                    .ok_or_else(|| {
                        format!(
                            "Auth Account '{}' references missing Credential '{}'",
                            binding.auth_account_id, account.credential_ref
                        )
                    })?;
                if config.source == CredentialSource::Env {
                    let alias = config.name.as_deref().ok_or_else(|| {
                        format!(
                            "Credential '{}' is missing an environment variable name",
                            account.credential_ref
                        )
                    })?;
                    Some(match auth_manager.as_ref() {
                        Some(manager) => {
                            manager
                                .materialize_static_credential(alias)?
                                .ok_or_else(|| super::MissingProviderCredential {
                                    credential_id: account.credential_ref.clone(),
                                    environment_alias: alias.to_string(),
                                })?
                        }
                        None => resolve_credential(&account.credential_ref, config)?.ok_or_else(
                            || format!("Credential '{}' resolved no value", account.credential_ref),
                        )?,
                    })
                } else {
                    resolve_credential(&account.credential_ref, config)?
                }
            }
            adapter if adapter.ends_with("-oauth") => {
                let manager = self.auth_manager().ok_or_else(|| {
                    format!(
                        "Auth Adapter '{adapter}' is not connected to the Runtime authentication manager; authorization for account '{}' cannot be materialized",
                        binding.auth_account_id
                    )
                })?;
                let authorization = manager
                    .materialize_authorization(&binding.auth_account_id)
                    .await?;
                let supplies_authorization_header = authorization
                    .headers
                    .keys()
                    .any(|name| name.eq_ignore_ascii_case("authorization"));
                request_context = authorization.request_context;
                if let Some(session_id) = binding
                    .request_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    request_context.insert("session_id".to_string(), session_id.to_string());
                }
                headers.extend(authorization.headers);
                (!supplies_authorization_header).then_some(authorization.bearer_token)
            }
            adapter => {
                return Err(format!("Auth Adapter '{adapter}' is not registered").into());
            }
        };
        let models = catalog.media_profiles(binding, provider);
        let physical = ProviderConfig {
            protocol: provider.protocol,
            base_url: provider.base_url.clone(),
            chat_token_limit_parameter: provider.chat_token_limit_parameter,
            credential: None,
            models,
            headers,
            env_headers: provider.env_headers.clone(),
        };
        let llm = self
            .llm
            .read()
            .map_err(|_| "LLM configuration lock is poisoned")?
            .clone();
        let client = Arc::new(ProtocolClient::new_with_adapter_and_context(
            &physical,
            &provider.adapter,
            binding.physical_model.clone(),
            credential,
            &llm,
            request_context,
        )?);
        if !oauth {
            self.clients
                .lock()
                .map_err(|_| "Provider Client cache lock is poisoned")?
                .insert(
                    cache_key,
                    CachedProtocolClient {
                        credential_revision,
                        observed_inputs: binding.observed_input_modalities.clone(),
                        client: Arc::clone(&client),
                    },
                );
        }
        Ok(client)
    }

    fn route_revision(route_id: &str, route: &ModelRouteConfig) -> String {
        let bytes = serde_json::to_vec(&(route_id, route)).unwrap_or_default();
        let digest = Sha256::digest(bytes);
        format!("sha256:{:x}", digest)
    }

    async fn bind_model_attempt_for_alias(
        &self,
        alias: String,
        request: &ModelRequestContext,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        let catalog = self
            .catalog()
            .map_err(ModelAttemptBindingError::configuration)?;
        let (route_id, route) = catalog
            .resolve_route(&alias)
            .map_err(ModelAttemptBindingError::configuration)?;
        let allowed_accounts = self.agent_allowed_accounts(request, &catalog).await?;
        if let Some(allowed) = allowed_accounts.as_ref() {
            let candidates = Self::eligible_route_candidates(route_id, route, request)?;
            let mut has_authorized_candidate = false;
            for candidate in &candidates {
                has_authorized_candidate |= Self::candidate_accounts(&catalog, candidate)
                    .map_err(ModelAttemptBindingError::configuration)?
                    .iter()
                    .any(|account_id| allowed.contains_key(*account_id));
            }
            if !has_authorized_candidate {
                return Err(ModelAttemptBindingError::configuration(format!(
                    "Model Route '{route_id}' has no Provider Account authorized for the Agent owning Context '{}'; bind an account for this route or select an authorized model",
                    request.context_id
                )));
            }
        }
        let (candidate, account_id) = self
            .select_candidate_and_account(
                &catalog,
                route_id,
                route,
                request,
                allowed_accounts.as_ref(),
            )
            .await?;
        let provider = catalog
            .provider_instances
            .get(&candidate.provider)
            .expect("validated route provider");
        let model_input_limits = provider
            .models
            .get(&candidate.model)
            .map(crate::config::ProviderModelConfig::model_input_limits)
            .unwrap_or_default();
        let protocol = provider.protocol;
        Ok(ModelAttemptBinding {
            requested_alias: alias,
            route_id: route_id.to_string(),
            route_revision: Self::route_revision(route_id, route),
            provider_instance_id: candidate.provider,
            auth_account_id: account_id,
            physical_model: candidate.model,
            protocol: protocol.as_str().to_string(),
            provider_adapter: provider.adapter.clone(),
            provider_adapter_version: ROUTE_ADAPTER_VERSION.to_string(),
            endpoint: provider.base_url.clone(),
            request_session_id: (!request.session_id.trim().is_empty())
                .then(|| request.session_id.clone()),
            capabilities: candidate.capabilities,
            observed_input_modalities: None,
            model_input_limits,
        })
    }

    /// Resolve an operator control-plane probe without inventing an Agent,
    /// Context, or Session. Application evaluations must instead use
    /// `bind_model_attempt_for_alias`, which enforces durable Agent authority.
    async fn bind_control_plane_attempt_for_alias(
        &self,
        alias: String,
        attempt_id: &str,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        let catalog = self
            .catalog()
            .map_err(ModelAttemptBindingError::configuration)?;
        let (route_id, route) = catalog
            .resolve_route(&alias)
            .map_err(ModelAttemptBindingError::configuration)?;
        let selection_route = Self::without_affinity(route);
        let request = Self::unscoped_control_request(attempt_id);
        let (candidate, account_id) = self
            .select_candidate_and_account(&catalog, route_id, &selection_route, &request, None)
            .await?;
        Ok(self.binding_from_selection(&catalog, &alias, route_id, route, candidate, account_id))
    }
}

struct AccountLease {
    account_id: String,
    state: Arc<Mutex<RoutingState>>,
}

impl AccountLease {
    fn acquire(account_id: &str, state: Arc<Mutex<RoutingState>>) -> Result<Self, String> {
        let mut guard = state
            .lock()
            .map_err(|_| "account scheduling-state lock is poisoned".to_string())?;
        guard.clock = guard.clock.saturating_add(1);
        let clock = guard.clock;
        let account = guard.accounts.entry(account_id.to_string()).or_default();
        account.active = account.active.saturating_add(1);
        account.last_used = clock;
        drop(guard);
        Ok(Self {
            account_id: account_id.to_string(),
            state,
        })
    }
}

impl Drop for AccountLease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(account) = state.accounts.get_mut(&self.account_id) {
                account.active = account.active.saturating_sub(1);
            }
        }
    }
}

#[async_trait::async_trait]
impl Client for RoutedClient {
    fn replace_provider_catalog(&self, config: &AppConfig) -> Result<(), String> {
        let catalog = EffectiveProviderCatalog::from_config(config)?;
        Self::validate_agent_model_allowlist(&catalog, &config.llm)?;
        let selected = self.alias()?;
        if catalog.model_routes.is_empty() {
            // OAuth setup authenticates an account before the operator imports
            // and selects any model. Keep that control-plane-only catalog live
            // while making the data-plane selection explicitly unconfigured.
            *self
                .selected_alias
                .write()
                .map_err(|_| "Model Route selection lock is poisoned".to_string())? = String::new();
        } else if catalog.resolve_route(&selected).is_err() {
            let fallback = if !config.llm.model.trim().is_empty()
                && catalog.resolve_route(config.llm.model.trim()).is_ok()
            {
                config.llm.model.trim()
            } else {
                catalog
                    .model_routes
                    .keys()
                    .next()
                    .map(String::as_str)
                    .ok_or("updated Provider routing table contains no model aliases")?
            };
            catalog.resolve_route(fallback)?;
            *self
                .selected_alias
                .write()
                .map_err(|_| "Model Route selection lock is poisoned".to_string())? =
                fallback.to_string();
        }
        *self
            .catalog
            .write()
            .map_err(|_| "Provider routing table lock is poisoned".to_string())? = catalog;
        *self
            .llm
            .write()
            .map_err(|_| "LLM configuration lock is poisoned".to_string())? = config.llm.clone();
        self.clients
            .lock()
            .map_err(|_| "Provider Client cache lock is poisoned".to_string())?
            .clear();
        self.prompt_counters
            .lock()
            .map_err(|_| "Prompt counter cache lock is poisoned".to_string())?
            .clear();
        if let Ok(mut state) = self.state.lock() {
            state.affinity.clear();
        }
        Ok(())
    }

    fn attach_provider_auth_manager(&self, manager: Arc<ProviderAuthManager>) {
        if let Ok(mut target) = self.auth_manager.write() {
            *target = Some(manager);
        }
    }

    fn attach_provider_account_state_store(&self, store: Arc<dyn ProviderAccountStateStore>) {
        if let Ok(mut target) = self.account_store.write() {
            *target = Some(store);
        }
    }

    fn attach_agent_provider_binding_store(&self, store: Arc<dyn AgentProviderBindingStore>) {
        if let Ok(mut target) = self.agent_binding_store.write() {
            *target = Some(store);
        }
    }

    fn provider_resource_key(&self) -> String {
        format!("model-route:{}", self.alias().unwrap_or_default())
    }

    fn provider_resource_key_for_requested_model(&self, requested_model: Option<&str>) -> String {
        let requested = requested_model
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| self.alias().ok())
            .unwrap_or_default();
        let route_id = self
            .catalog()
            .ok()
            .and_then(|catalog| {
                catalog
                    .resolve_route(&requested)
                    .ok()
                    .map(|(route_id, _)| route_id.to_string())
            })
            .unwrap_or(requested);
        format!("model-route:{route_id}")
    }

    fn provider_resource_key_for_binding(&self, binding: &ModelAttemptBinding) -> String {
        format!("model-route:{}", binding.route_id)
    }

    async fn bind_media_inputs(
        &self,
        binding: &mut ModelAttemptBinding,
    ) -> Result<(), ProviderError> {
        if let Some(store) = self.account_store() {
            binding.observed_input_modalities = store.observed_input_modalities(binding).await?;
        }
        Ok(())
    }

    fn bound_model_input_usage(
        &self,
        binding: &ModelAttemptBinding,
        messages: &[Message],
        _host: crate::model_input::ModelInputUsage,
    ) -> Result<crate::model_input::ModelInputUsage, ProviderError> {
        let policy = {
            let catalog = self
                .catalog
                .read()
                .map_err(|_| "Provider routing table lock is poisoned")?;
            let provider = catalog
                .provider_instances
                .get(&binding.provider_instance_id)
                .ok_or("Bound media provider is no longer configured")?;
            if provider.protocol.as_str() != binding.protocol
                || provider.base_url != binding.endpoint
            {
                return Err("Bound media endpoint changed before request admission".into());
            }
            super::media::InputPolicy::new(
                provider.protocol,
                &provider.base_url,
                &binding.physical_model,
                provider
                    .models
                    .get(&binding.physical_model)
                    .and_then(|p| p.input_modalities.as_deref())
                    .or(binding.observed_input_modalities.as_deref()),
            )
        };
        policy.usage(messages)
    }

    fn prefers_structured_delta_cache_transport(&self, requested_model: Option<&str>) -> bool {
        let alias = requested_model
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| self.alias().ok());
        let Some(alias) = alias else {
            return false;
        };
        let Ok(catalog) = self.catalog.read() else {
            return false;
        };
        let Ok((_, route)) = catalog.resolve_route(&alias) else {
            return false;
        };
        catalog.route_prefers_delta(route)
    }

    fn tool_projection_models(&self, requested_model: &str) -> Vec<crate::llm::ProjectionModel> {
        let Ok(catalog) = self.catalog.read() else {
            return Vec::new();
        };
        let Ok((_, route)) = catalog.resolve_route(requested_model) else {
            return Vec::new();
        };
        route
            .candidates
            .iter()
            .map(|candidate| {
                let provider = catalog.provider_instances.get(&candidate.provider)?;
                Some(crate::llm::ProjectionModel {
                    protocol: provider.protocol,
                    model: candidate.model.clone(),
                })
            })
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default()
    }

    fn separates_delta_state(&self, requested_model: &str) -> bool {
        let Ok(catalog) = self.catalog.read() else {
            return false;
        };
        let Ok((_, route)) = catalog.resolve_route(requested_model) else {
            return false;
        };
        catalog.route_prefers_delta(route)
            && route.candidates.iter().all(|candidate| {
                catalog
                    .provider_instances
                    .get(&candidate.provider)
                    .is_some_and(|provider| provider.protocol == ModelProtocol::OpenaiResponses)
            })
    }

    fn supports_async_cancellation(&self) -> bool {
        true
    }

    fn model(&self) -> Option<String> {
        self.alias().ok()
    }

    fn set_model(&self, model: &str) -> Result<(), String> {
        let model = model.trim();
        self.catalog()?.resolve_route(model)?;
        *self
            .selected_alias
            .write()
            .map_err(|_| "Model Route selection lock is poisoned".to_string())? = model.to_string();
        self.llm
            .write()
            .map_err(|_| "LLM configuration lock is poisoned".to_string())?
            .model = model.to_string();
        Ok(())
    }

    fn reasoning_effort(&self) -> Option<ReasoningEffort> {
        self.llm.read().ok().and_then(|llm| llm.reasoning_effort)
    }

    fn set_reasoning_effort(&self, effort: Option<ReasoningEffort>) -> Result<(), String> {
        self.llm
            .write()
            .map_err(|_| "LLM configuration lock is poisoned".to_string())?
            .reasoning_effort = effort;
        self.clients
            .lock()
            .map_err(|_| "Provider Client cache lock is poisoned".to_string())?
            .clear();
        self.prompt_counters
            .lock()
            .map_err(|_| "Prompt counter cache lock is poisoned".to_string())?
            .clear();
        Ok(())
    }

    fn effective_reasoning_effort_for_binding(
        &self,
        binding: &ModelAttemptBinding,
        requested: Option<ReasoningEffort>,
    ) -> Option<ReasoningEffort> {
        match requested {
            Some(effort) => crate::provider::normalize_reasoning_effort_for_model(
                &binding.provider_adapter,
                &binding.physical_model,
                Some(effort),
            ),
            None => {
                let catalog = self.catalog.read().ok()?;
                let provider = catalog
                    .provider_instances
                    .get(&binding.provider_instance_id)?;
                crate::provider::default_reasoning_effort_for_model(
                    provider.adapter.as_str(),
                    provider.protocol,
                    &binding.physical_model,
                    provider.models.get(&binding.physical_model),
                )
            }
        }
    }

    fn model_is_agent_allowed(&self, model: &str) -> bool {
        let model = model.trim();
        let Ok(llm) = self.llm.read() else {
            return false;
        };
        model == llm.model
            || llm
                .allowed_evaluation_models
                .iter()
                .any(|allowed| allowed.trim() == model)
    }

    async fn bind_model_attempt(
        &self,
        request: &ModelRequestContext,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        let alias = self
            .alias()
            .map_err(ModelAttemptBindingError::configuration)?;
        self.bind_model_attempt_for_alias(alias, request).await
    }

    async fn bind_requested_model_attempt(
        &self,
        request: &ModelRequestContext,
        requested_model: Option<&str>,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        let alias = match requested_model
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(alias) => alias.to_string(),
            None => self
                .alias()
                .map_err(ModelAttemptBindingError::configuration)?,
        };
        self.bind_model_attempt_for_alias(alias, request).await
    }

    async fn diagnose_model_route(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> Result<ModelRouteDiagnostic, ProviderError> {
        let binding = self.diagnostic_binding(alias, account_id).await?;
        let started = std::time::Instant::now();
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        let client = self.protocol_client(&binding).await?;
        let (discovered_models, discovered_model_profiles, catalog_error) =
            match client.list_model_catalog().await {
                Ok(catalog) => {
                    let (models, profiles) = split_discovered_catalog(catalog);
                    (models, profiles, None)
                }
                Err(error) => (Vec::new(), BTreeMap::new(), Some(error.to_string())),
            };
        let health_result = client.probe_health().await;
        if self.account_store().is_some() {
            let account = self
                .catalog()
                .ok()
                .and_then(|catalog| catalog.auth_accounts.get(&binding.auth_account_id).cloned());
            self.record_binding_observation(
                &binding,
                account.as_ref(),
                health_result.as_ref().map(|_| ()),
            )
            .await;
        }
        let (health_verified, health_error) = match health_result {
            Ok(()) => (true, None),
            Err(error) => (false, Some(error.to_string())),
        };
        Ok(ModelRouteDiagnostic {
            checked_at: Utc::now(),
            binding,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            discovered_models,
            discovered_model_profiles,
            catalog_error,
            health_verified,
            health_error,
        })
    }

    async fn diagnose_provider_account(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> Result<ProviderAccountDiagnostic, ProviderError> {
        let catalog = self.catalog()?;
        let account = catalog
            .auth_accounts
            .get(account_id)
            .ok_or_else(|| format!("Auth Account '{account_id}' does not exist"))?;
        let provider_id = account
            .provider
            .clone()
            .or_else(|| {
                catalog
                    .provider_instances
                    .iter()
                    .find(|(_, provider)| provider.accounts.iter().any(|id| id == account_id))
                    .map(|(provider_id, _)| provider_id.clone())
            })
            .ok_or_else(|| {
                format!("Auth Account '{account_id}' is not associated with a Provider Instance")
            })?;
        let provider = catalog
            .provider_instances
            .get(&provider_id)
            .ok_or_else(|| format!("Provider Instance '{provider_id}' does not exist"))?;
        if !provider.accounts.iter().any(|id| id == account_id) {
            return Err(format!(
                "Auth Account '{account_id}' does not belong to Provider Instance '{provider_id}'"
            )
            .into());
        }

        let requested_model = model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);
        let enabled_model = catalog.model_routes.values().find_map(|route| {
            route.candidates.iter().find_map(|candidate| {
                (candidate.provider == provider_id
                    && candidate.account.as_deref() == Some(account_id))
                .then(|| candidate.model.clone())
            })
        });
        let initial_model = requested_model
            .clone()
            .or(enabled_model.clone())
            .unwrap_or_default();
        let binding_for = |physical_model: String| {
            let model_input_limits = provider
                .models
                .get(&physical_model)
                .map(crate::config::ProviderModelConfig::model_input_limits)
                .unwrap_or_default();
            let protocol = provider.protocol;
            ModelAttemptBinding {
                requested_alias: physical_model.clone(),
                route_id: format!("account:{account_id}"),
                route_revision: "account-diagnostic-v1".to_string(),
                provider_instance_id: provider_id.clone(),
                auth_account_id: account_id.to_string(),
                physical_model,
                protocol: protocol.as_str().to_string(),
                provider_adapter: provider.adapter.clone(),
                provider_adapter_version: ROUTE_ADAPTER_VERSION.to_string(),
                endpoint: provider.base_url.clone(),
                request_session_id: None,
                capabilities: Vec::new(),
                observed_input_modalities: None,
                model_input_limits,
            }
        };

        let started = std::time::Instant::now();
        let _lease = AccountLease::acquire(account_id, Arc::clone(&self.state))?;
        let discovery_client = self
            .protocol_client(&binding_for(initial_model.clone()))
            .await?;
        let (discovered_models, discovered_model_profiles, catalog_error) =
            match discovery_client.list_model_catalog().await {
                Ok(catalog) => {
                    let (models, profiles) = split_discovered_catalog(catalog);
                    (models, profiles, None)
                }
                Err(error) => (Vec::new(), BTreeMap::new(), Some(error.to_string())),
            };
        let probed_model = requested_model
            .or_else(|| {
                enabled_model.filter(|model| {
                    discovered_models.is_empty() || discovered_models.contains(model)
                })
            })
            .or_else(|| discovered_models.first().cloned());
        let health_result = if let Some(probed_model) = probed_model.as_deref() {
            Some(
                self.protocol_client(&binding_for(probed_model.to_string()))
                    .await?
                    .probe_health()
                    .await,
            )
        } else {
            None
        };

        if let (true, Some(health_result)) =
            (self.account_store().is_some(), health_result.as_ref())
        {
            let physical_model = probed_model
                .clone()
                .unwrap_or_else(|| initial_model.clone());
            let matching_routes = catalog
                .model_routes
                .iter()
                .filter(|(_, route)| {
                    route.candidates.iter().any(|candidate| {
                        candidate.provider == provider_id
                            && candidate.model == physical_model
                            && (candidate.account.as_deref() == Some(account_id)
                                || (candidate.account.is_none()
                                    && provider.accounts.iter().any(|id| id == account_id)))
                    })
                })
                .map(|(route_id, _)| route_id.clone())
                .collect::<Vec<_>>();
            if matching_routes.is_empty() {
                let diagnostic_binding = binding_for(physical_model);
                self.record_binding_observation(
                    &diagnostic_binding,
                    Some(account),
                    health_result.as_ref().map(|_| ()),
                )
                .await;
            } else {
                for route_id in matching_routes {
                    let mut diagnostic_binding = binding_for(physical_model.clone());
                    diagnostic_binding.requested_alias = route_id.clone();
                    diagnostic_binding.route_id = route_id;
                    self.record_binding_observation(
                        &diagnostic_binding,
                        Some(account),
                        health_result.as_ref().map(|_| ()),
                    )
                    .await;
                }
            }
        }
        let (health_verified, health_error) = match health_result {
            Some(Ok(())) => (true, None),
            Some(Err(error)) => (false, Some(error.to_string())),
            None => (false, None),
        };
        Ok(ProviderAccountDiagnostic {
            checked_at: Utc::now(),
            provider_instance_id: provider_id,
            auth_account_id: account_id.to_string(),
            protocol: provider.protocol.as_str().to_string(),
            provider_adapter: provider.adapter.clone(),
            provider_adapter_version: ROUTE_ADAPTER_VERSION.to_string(),
            endpoint: provider.base_url.clone(),
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            discovered_models,
            discovered_model_profiles,
            catalog_error,
            probed_model,
            health_verified,
            health_error,
        })
    }

    async fn count_prompt_tokens(
        &self,
        scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, ProviderError> {
        self.count_prompt_tokens_for_requested_model(scope, None, messages, tools)
            .await
    }

    async fn count_prompt_tokens_for_requested_model(
        &self,
        scope: &str,
        requested_model: Option<&str>,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, ProviderError> {
        let (catalog, mut binding) = self.measurement_binding(requested_model, scope)?;
        if messages
            .iter()
            .any(|m| m.name.as_deref() == Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
        {
            self.bind_media_inputs(&mut binding).await?;
        }
        self.counter_for_binding(&catalog, &binding)?
            .count_prompt_tokens(scope, messages, tools)
            .await
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, ProviderError> {
        if self.agent_binding_store().is_some() {
            return Err(
                "unbound RoutedClient completion is unavailable after Runtime Agent authority is attached; bind the request to its durable Context and Session first"
                    .into(),
            );
        }
        let alias = self.alias()?;
        let mut binding = self
            .bind_control_plane_attempt_for_alias(alias, "direct-completion")
            .await?;
        if messages
            .iter()
            .any(|m| m.name.as_deref() == Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
        {
            self.bind_media_inputs(&mut binding).await?;
        }
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        let result = self
            .protocol_client(&binding)
            .await?
            .create_completion(messages, tools)
            .await;
        self.record_account_result(&binding, &result).await;
        result
    }

    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, ProviderError> {
        if self.agent_binding_store().is_some() {
            return Err(
                "unbound RoutedClient completion is unavailable after Runtime Agent authority is attached; bind the request to its durable Context and Session first"
                    .into(),
            );
        }
        let alias = self.alias()?;
        let mut binding = self
            .bind_control_plane_attempt_for_alias(alias, "direct-completion-stream")
            .await?;
        if messages
            .iter()
            .any(|m| m.name.as_deref() == Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME))
        {
            self.bind_media_inputs(&mut binding).await?;
        }
        self.create_completion_bound_stream(&binding, messages, tools, measurement, stream)
            .await
    }

    async fn create_completion_bound_stream(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, ProviderError> {
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        let result = self
            .protocol_client(binding)
            .await?
            .create_completion_measured_stream(messages, tools, measurement, stream)
            .await;
        self.record_account_result(binding, &result).await;
        result
    }

    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
        options: crate::llm::ModelRequestOptions,
    ) -> Result<Response, ProviderError> {
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        let result = self
            .protocol_client(binding)
            .await?
            .create_completion_bound_stream_with_options(
                binding,
                messages,
                tools,
                measurement,
                stream,
                options,
            )
            .await;
        self.record_account_result(binding, &result).await;
        result
    }

    async fn probe_health(&self) -> Result<(), ProviderError> {
        let alias = self.alias()?;
        let binding = self
            .bind_control_plane_attempt_for_alias(alias, "health-probe")
            .await?;
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        self.protocol_client(&binding).await?.probe_health().await
    }

    async fn probe_health_bound(&self, binding: &ModelAttemptBinding) -> Result<(), ProviderError> {
        // A persisted request binding is the complete authority for recovery.
        // Re-selecting here would either need the original causal Context or
        // bypass its Agent account policy. Probe the exact physical account;
        // a subsequent Evaluation can perform ordinary failover with its real
        // Context and Session.
        let _lease = AccountLease::acquire(&binding.auth_account_id, Arc::clone(&self.state))?;
        let result = self.protocol_client(binding).await?.probe_health().await;
        if let Err(error) = &result {
            if error
                .downcast_ref::<ModelFailure>()
                .is_some_and(|failure| failure.kind == ModelFailureKind::RateLimited)
            {
                // A probe consumes the same account quota as application
                // traffic. Persist its throttle, but don't let a successful
                // probe clear an application's active cooldown.
                self.record_binding_observation(binding, None, Err(error))
                    .await;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{CredentialSource, ModelProtocol, ProviderModelConfig};
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{NewAgent, NewCognitiveContext, SessionDirectoryStore};
    use crate::provider::auth::{
        CODEX_ADAPTER_ID, CODEX_DEVICE_ADAPTER_ID, CODEX_SUBSCRIPTION_ENDPOINT,
    };
    use crate::test_sqlite::TempSqliteDb;

    fn routed_config() -> AppConfig {
        let mut app = AppConfig::default();
        app.llm.model = "coding".to_string();
        app.llm.models = vec!["coding".to_string()];
        app.provider_instances.insert(
            "direct".to_string(),
            ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: ModelProtocol::OpenaiResponses,
                base_url: "http://localhost:8317/v1".to_string(),
                accounts: vec!["account-a".to_string(), "account-b".to_string()],
                models: BTreeMap::from([(
                    "physical-model-alpha".to_string(),
                    ProviderModelConfig {
                        max_input_attachments: Some(48),
                        max_input_attachment_bytes: Some(96 * 1024 * 1024),
                        max_input_attachment_total_bytes: Some(192 * 1024 * 1024),
                        ..ProviderModelConfig::default()
                    },
                )]),
                ..ProviderInstanceConfig::default()
            },
        );
        for id in ["account-a", "account-b"] {
            app.auth_accounts.insert(
                id.to_string(),
                AuthAccountConfig {
                    auth_adapter: "none".to_string(),
                    provider: Some("direct".to_string()),
                    ..AuthAccountConfig::default()
                },
            );
        }
        app.model_routes.insert(
            "coding-primary".to_string(),
            ModelRouteConfig {
                aliases: vec!["coding".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-alpha".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                affinity: ModelRouteAffinity::Context,
                ..ModelRouteConfig::default()
            },
        );
        app
    }

    const OLD_CATALOG: &str = "CREATE TABLE provider_model_catalog (
        provider_instance_id TEXT NOT NULL, auth_account_id TEXT NOT NULL, physical_model TEXT NOT NULL,
        adapter_id TEXT NOT NULL, adapter_version TEXT NOT NULL, protocol TEXT NOT NULL,
        source TEXT NOT NULL, observed_at TEXT NOT NULL,
        PRIMARY KEY(provider_instance_id, auth_account_id, physical_model))";
    const OLD_MODEL: &str = "INSERT INTO provider_model_catalog VALUES
        ('direct','account-a','physical-model-alpha','openai-compatible','1','openai_responses',
        'remote_provider','2026-01-01T00:00:00Z')";

    #[tokio::test]
    async fn observed_media_uses_bound_account_and_survives_restart() {
        use crate::config::InputModality::Audio;
        use crate::memory::ProviderAccountStateStore;
        use crate::memory::ProviderModelCatalogStore;
        let database = TempSqliteDb::new().unwrap();
        let path = database.path().to_str().unwrap();
        let app = routed_config();
        let client = RoutedClient::new(&app, "coding".into()).unwrap();
        let mut binding = client.primary_binding().unwrap();
        binding.auth_account_id = "account-a".into();
        let model = binding.physical_model.clone();
        let inputs = vec![
            crate::llm::attachment_message(vec![crate::llm::ModelAttachment {
                name: "clip.wav".into(),
                media_type: "audio/wav".into(),
                data_base64: "YQ==".into(),
            }])
            .unwrap(),
        ];
        let host = crate::model_input::inspect_model_input_messages(&inputs).unwrap();
        {
            let old = sqlx::SqlitePool::connect(&format!("sqlite://{path}"))
                .await
                .unwrap();
            sqlx::query(OLD_CATALOG).execute(&old).await.unwrap();
            sqlx::query(OLD_MODEL).execute(&old).await.unwrap();
            old.close().await;
            let db = crate::memory::sqlite::SqliteStore::new(path).await.unwrap();
            assert_eq!(db.list_provider_model_catalog().await.unwrap().len(), 1);
            assert_eq!(db.observed_input_modalities(&binding).await.unwrap(), None);
            sqlx::query("WITH RECURSIVE t(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM t WHERE i<10000)
              INSERT INTO provider_model_catalog SELECT 'direct','noise-'||i,'physical-model-alpha',
              'openai-compatible','1','openai_responses','remote_provider','2026-01-01T00:00:00Z',NULL,NULL FROM t")
                .execute(db.pool()).await.unwrap();
            let sql = format!("EXPLAIN QUERY PLAN {}", crate::memory::OBSERVED_MEDIA_SQL);
            let (_, _, _, plan): (i64, i64, i64, String) = sqlx::query_as(&sql)
                .bind("direct")
                .bind("account-a")
                .bind(&model)
                .bind(&binding.protocol)
                .bind(&binding.provider_adapter)
                .bind(&binding.provider_adapter_version)
                .bind(crate::provider::media_endpoint_hash(&binding.endpoint))
                .fetch_one(db.pool())
                .await
                .unwrap();
            assert!(plan.contains("SEARCH provider_model_catalog USING INDEX sqlite_autoindex_provider_model_catalog") && plan.contains("physical_model=?"),"{plan}");
            for (account, allowed) in [("account-a", vec![Audio]), ("account-b", vec![])] {
                db.replace_observed_model_catalog(
                    "direct",
                    account,
                    &binding.provider_adapter,
                    "1",
                    &binding.protocol,
                    "remote_provider",
                    std::slice::from_ref(&model),
                    Utc::now(),
                    &binding.endpoint,
                    &BTreeMap::from([(
                        model.clone(),
                        ProviderModelConfig {
                            input_modalities: Some(allowed),
                            ..Default::default()
                        },
                    )]),
                )
                .await
                .unwrap();
            }
        }
        let db = Arc::new(crate::memory::sqlite::SqliteStore::new(path).await.unwrap());
        client.attach_provider_account_state_store(db.clone());
        let counter = client
            .count_prompt_tokens("media", &inputs, &[])
            .await
            .unwrap()
            .unwrap();
        assert!(counter.tokens >= 16_384);
        for (account, expected) in [
            ("account-a", true),
            ("account-b", false),
            ("account-a", false),
        ] {
            binding.auth_account_id = account.into();
            client.bind_media_inputs(&mut binding).await.unwrap();
            let usage = client
                .bound_model_input_usage(&binding, &inputs, host)
                .unwrap();
            assert_eq!(usage.attachment_count, usize::from(expected));
            let physical = client.protocol_client(&binding).await.unwrap();
            let body = physical.request_for_model(&model, &inputs, &[]);
            assert_eq!(
                body["input"][0]["content"][0]["type"] == "input_audio",
                expected
            );
            if expected {
                let mut other = binding.clone();
                other.endpoint.push_str("/other");
                client.bind_media_inputs(&mut other).await.unwrap();
                assert_eq!(other.observed_input_modalities, None);
                db.replace_observed_model_catalog(
                    "direct",
                    account,
                    &binding.provider_adapter,
                    "1",
                    &binding.protocol,
                    "remote_provider",
                    std::slice::from_ref(&model),
                    Utc::now(),
                    &binding.endpoint,
                    &BTreeMap::from([(
                        model.clone(),
                        ProviderModelConfig {
                            input_modalities: Some(vec![]),
                            ..Default::default()
                        },
                    )]),
                )
                .await
                .unwrap();
            }
        }
        let counter = client
            .count_prompt_tokens("media", &inputs, &[])
            .await
            .unwrap()
            .unwrap();
        assert!(counter.tokens < 1_000);
    }

    #[tokio::test]
    #[ignore = "requires a dedicated PostgreSQL test database"]
    async fn observed_media_postgres() {
        use crate::config::InputModality::Audio;
        use crate::memory::{ProviderAccountStateStore, ProviderModelCatalogStore};
        let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
        let schema = format!(
            "media_{}_{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        );
        let admin = sqlx::PgPool::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let sep = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
        let old = sqlx::PgPool::connect(&scoped).await.unwrap();
        sqlx::query(OLD_CATALOG).execute(&old).await.unwrap();
        sqlx::query(OLD_MODEL).execute(&old).await.unwrap();
        old.close().await;
        let db = crate::memory::postgres::PostgresStore::new(&scoped, 4)
            .await
            .unwrap();
        let mut binding = RoutedClient::new(&routed_config(), "coding".into())
            .unwrap()
            .primary_binding()
            .unwrap();
        binding.auth_account_id = "account-a".into();
        assert_eq!(db.list_provider_model_catalog().await.unwrap().len(), 1);
        assert_eq!(db.observed_input_modalities(&binding).await.unwrap(), None);
        sqlx::query("INSERT INTO provider_model_catalog SELECT 'direct','noise-'||i,'physical-model-alpha',
            'openai-compatible','1','openai_responses','remote_provider','2026-01-01T00:00:00Z',NULL,NULL FROM generate_series(1,10000) i")
            .execute(db.pool()).await.unwrap();
        let model = &binding.physical_model;
        db.replace_observed_model_catalog(
            "direct",
            "account-a",
            &binding.provider_adapter,
            &binding.provider_adapter_version,
            &binding.protocol,
            "remote_provider",
            std::slice::from_ref(model),
            Utc::now(),
            &binding.endpoint,
            &BTreeMap::from([(
                model.clone(),
                ProviderModelConfig {
                    input_modalities: Some(vec![Audio]),
                    ..Default::default()
                },
            )]),
        )
        .await
        .unwrap();
        assert_eq!(
            db.observed_input_modalities(&binding).await.unwrap(),
            Some(vec![Audio])
        );
        sqlx::query("ANALYZE provider_model_catalog")
            .execute(db.pool())
            .await
            .unwrap();
        let sql = format!(
            "EXPLAIN (ANALYZE, FORMAT JSON) {}",
            crate::memory::OBSERVED_MEDIA_SQL
        );
        let plan: serde_json::Value = sqlx::query_scalar(&sql)
            .bind("direct")
            .bind("account-a")
            .bind(model)
            .bind(&binding.protocol)
            .bind(&binding.provider_adapter)
            .bind(&binding.provider_adapter_version)
            .bind(crate::provider::media_endpoint_hash(&binding.endpoint))
            .fetch_one(db.pool())
            .await
            .unwrap();
        assert_eq!(
            plan[0]["Plan"]["Index Name"], "provider_model_catalog_pkey",
            "{plan}"
        );
        assert_eq!(plan[0]["Plan"]["Actual Rows"], 1);
        db.pool().close().await;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&admin)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn physical_media_admission_matches_wire_across_hot_reload() {
        use crate::config::InputModality::{Audio, Image};
        let mut app = routed_config();
        let alias = app.llm.model.clone();
        let client = RoutedClient::new(&app, alias.clone()).unwrap();
        let messages = vec![crate::llm::attachment_message(vec![
            crate::llm::ModelAttachment {
                name: "a.wav".into(),
                media_type: "audio/wav".into(),
                data_base64: "YWJj".into(),
            },
            crate::llm::ModelAttachment {
                name: "b.jpg".into(),
                media_type: "image/jpeg".into(),
                data_base64: "ZA==".into(),
            },
        ])
        .unwrap()];
        let host = crate::model_input::inspect_model_input_messages(&messages).unwrap();
        assert_eq!(host.total_bytes, 4);
        for (inputs, expected) in [(vec![Image], 1), (vec![Image, Audio], 4), (vec![], 0)] {
            let profile = app
                .provider_instances
                .get_mut("direct")
                .unwrap()
                .models
                .get_mut("physical-model-alpha")
                .unwrap();
            profile.input_modalities = Some(inputs);
            profile.max_input_attachments = Some(1);
            client.replace_provider_catalog(&app).unwrap();
            let binding = client.primary_binding().unwrap();
            let usage = client
                .bound_model_input_usage(&binding, &messages, host)
                .unwrap();
            assert_eq!(usage.total_bytes, expected);
            assert_eq!(
                crate::model_input::validate_model_input_usage(
                    usage,
                    binding.model_input_limits,
                    "test"
                )
                .is_ok(),
                expected != 4
            );
            let physical = client.protocol_client(&binding).await.unwrap();
            let wire = physical
                .request_for_model(&binding.physical_model, &messages, &[])
                .to_string();
            assert_eq!(wire.contains("YWJj"), expected == 4);
            assert_eq!(wire.contains("ZA=="), expected != 0);
        }
    }

    #[tokio::test]
    async fn cached_static_clients_follow_secret_rotation_and_revocation() {
        use crate::secret_store::{HostEnvFileSecretBackend, SecretScopeKind, SecretStore};

        let directory = tempfile::tempdir().unwrap();
        let secrets = Arc::new(
            SecretStore::new(
                directory.path().join("secrets.json"),
                Arc::new(HostEnvFileSecretBackend::new(
                    directory.path().join("credentials.env"),
                )),
            )
            .unwrap(),
        );
        let alias = "MORPHZ_TEST_HOT_ROTATION";
        secrets
            .put(alias, "synthetic-one", SecretScopeKind::Runtime, None)
            .unwrap();
        let mut config = routed_config();
        config.credentials.insert(
            "shared".into(),
            CredentialConfig {
                source: CredentialSource::Env,
                name: Some(alias.into()),
                ..CredentialConfig::default()
            },
        );
        for account in config.auth_accounts.values_mut() {
            account.auth_adapter = "credential".into();
            account.credential_ref = "shared".into();
        }
        let store = Arc::new(
            SqliteStore::new(directory.path().join("accounts.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&config, "coding".into()).unwrap();
        client.attach_provider_auth_manager(Arc::new(ProviderAuthManager::new(
            config.auth_accounts.clone(),
            Arc::clone(&secrets),
            store,
        )));
        let first_binding = client.primary_binding().unwrap();
        let mut other_binding = first_binding.clone();
        other_binding.auth_account_id = if first_binding.auth_account_id == "account-a" {
            "account-b"
        } else {
            "account-a"
        }
        .into();
        let first = client.protocol_client(&first_binding).await.unwrap();
        let other = client.protocol_client(&other_binding).await.unwrap();
        assert!(Arc::ptr_eq(
            &first,
            &client.protocol_client(&first_binding).await.unwrap()
        ));
        // A completed key write must invalidate both accounts sharing the alias,
        // without any catalog publication or caller-specific invalidation hook.
        secrets
            .put(alias, "synthetic-two", SecretScopeKind::Runtime, None)
            .unwrap();
        let rotated = client.protocol_client(&first_binding).await.unwrap();
        assert!(!Arc::ptr_eq(&first, &rotated));
        assert!(!Arc::ptr_eq(
            &other,
            &client.protocol_client(&other_binding).await.unwrap()
        ));
        assert!(Arc::ptr_eq(
            &rotated,
            &client.protocol_client(&first_binding).await.unwrap()
        ));
        assert_eq!(client.clients.lock().unwrap().len(), 2);
        // Simulate an old in-flight construction inserting after the rotation.
        let key = format!(
            "{}:{}:{}",
            first_binding.provider_instance_id,
            first_binding.auth_account_id,
            first_binding.physical_model
        );
        client.clients.lock().unwrap().insert(
            key,
            CachedProtocolClient {
                credential_revision: Some(secrets.credential_revision() - 1),
                observed_inputs: None,
                client: Arc::clone(&first),
            },
        );
        assert!(!Arc::ptr_eq(
            &first,
            &client.protocol_client(&first_binding).await.unwrap()
        ));
        secrets.delete(alias).unwrap();
        assert!(client.protocol_client(&first_binding).await.is_err());
    }

    #[tokio::test]
    async fn routed_prompt_measurement_is_local_and_honors_the_requested_alias() {
        let mut config = routed_config();
        config.model_routes.insert(
            "review-primary".to_string(),
            ModelRouteConfig {
                aliases: vec!["review".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-review".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-review".to_string(),
                ProviderModelConfig::default(),
            );
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        let first_counter = client
            .local_prompt_counter(Some("review"), "measurement-scope")
            .unwrap();
        let reused_counter = client
            .local_prompt_counter(Some("review"), "another-scope")
            .unwrap();
        assert!(Arc::ptr_eq(&first_counter, &reused_counter));
        let count = client
            .count_prompt_tokens_for_requested_model(
                "measurement-scope",
                Some("review"),
                &[Message {
                    role: "user".to_string(),
                    content: "measure locally".to_string(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                &[],
            )
            .await
            .unwrap()
            .unwrap();

        assert_eq!(count.model, "physical-model-review");
        assert!(count.tokens > 0);
    }

    fn codex_delta_config() -> AppConfig {
        let mut app = routed_config();
        let provider = app.provider_instances.get_mut("direct").unwrap();
        provider.adapter = "openai-codex".into();
        provider.base_url = format!("{CODEX_SUBSCRIPTION_ENDPOINT}/");
        for (id, adapter) in [
            ("account-a", CODEX_ADAPTER_ID),
            ("account-b", CODEX_DEVICE_ADAPTER_ID),
        ] {
            let account = app.auth_accounts.get_mut(id).unwrap();
            account.auth_adapter = adapter.into();
            account.credential_ref = "MORPHZ_TEST_CODEX_DELTA".into();
        }
        app
    }

    #[test]
    fn default_delta_works_across_endpoints_without_rewriting_the_catalog() {
        use crate::provider::PromptCacheWireMode;

        let mut app = codex_delta_config();
        let model = "physical-model-alpha";
        let client = RoutedClient::new(&app, "coding".into()).unwrap();
        let check = |delta, mode| {
            assert_eq!(client.prefers_structured_delta_cache_transport(None), delta);
            let counter = client.local_prompt_counter(Some("coding"), "test").unwrap();
            assert_eq!(
                counter.prefers_structured_delta_cache_transport(None),
                delta
            );
            assert_eq!(counter.prompt_cache_wire_mode(model), mode);
        };
        use PromptCacheWireMode::{
            ImplicitContentBoundaries, ImplicitMessageBoundaries, ImplicitText,
        };
        check(true, ImplicitContentBoundaries);
        assert_eq!(
            client.catalog().unwrap().provider_instances["direct"].models[model]
                .prompt_cache_strategy,
            PromptCacheStrategy::Delta
        );
        let provider = app.provider_instances.get_mut("direct").unwrap();
        provider.models.clear();
        client.replace_provider_catalog(&app).unwrap();
        check(true, ImplicitContentBoundaries);
        assert!(client.catalog().unwrap().provider_instances["direct"]
            .models
            .is_empty());
        for (strategy, delta, mode) in [
            (PromptCacheStrategy::Full, false, ImplicitText),
            (PromptCacheStrategy::Disabled, false, ImplicitText),
            (PromptCacheStrategy::ImplicitPrefix, false, ImplicitText),
            (
                PromptCacheStrategy::ImplicitContentBoundaries,
                false,
                ImplicitContentBoundaries,
            ),
            (
                PromptCacheStrategy::ImplicitMessageBoundaries,
                false,
                ImplicitMessageBoundaries,
            ),
            (PromptCacheStrategy::Delta, true, ImplicitContentBoundaries),
        ] {
            let provider = app.provider_instances.get_mut("direct").unwrap();
            provider
                .models
                .entry(model.into())
                .or_default()
                .prompt_cache_strategy = strategy;
            client.replace_provider_catalog(&app).unwrap();
            check(delta, mode);
        }
        for url in [
            "http://localhost:8317/v1",
            "https://chatgpt.com/backend-api/codex/proxy",
            "https://api.openai.com/v1",
        ] {
            app.provider_instances.get_mut("direct").unwrap().base_url = url.into();
            client.replace_provider_catalog(&app).unwrap();
            check(true, ImplicitContentBoundaries);
        }
        let provider = app.provider_instances.get_mut("direct").unwrap();
        provider.base_url = CODEX_SUBSCRIPTION_ENDPOINT.into();
        provider.adapter = "openai-compatible".into();
        client.replace_provider_catalog(&app).unwrap();
        check(true, ImplicitContentBoundaries);
    }

    #[test]
    fn default_delta_is_independent_of_account_selection() {
        let mut app = codex_delta_config();
        app.auth_accounts.get_mut("account-b").unwrap().auth_adapter = "api-key".into();
        let mut pinned = app.model_routes["coding-primary"].clone();
        pinned.aliases.clear();
        pinned.candidates[0].account = Some("account-a".into());
        app.model_routes.insert("pinned".into(), pinned.clone());
        let mut fallback = pinned.candidates[0].clone();
        fallback.account = Some("account-b".into());
        fallback.priority = 20;
        pinned.candidates.push(fallback);
        app.model_routes.insert("fallback".into(), pinned);
        let client = RoutedClient::new(&app, "coding".into()).unwrap();
        for alias in ["coding", "pinned", "fallback"] {
            assert!(client.prefers_structured_delta_cache_transport(Some(alias)));
            let counter = client.local_prompt_counter(Some(alias), "test").unwrap();
            assert!(counter.prefers_structured_delta_cache_transport(None));
        }
    }

    #[tokio::test]
    async fn default_delta_codex_oauth_serializes_the_same_blocks_as_local_measurement() {
        use crate::provider::tests::incremental_context_message;
        use crate::secret_store::{HostEnvFileSecretBackend, SecretScopeKind, SecretStore};

        let app = codex_delta_config();
        let client = RoutedClient::new(&app, "coding".into()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(
            SecretStore::new(
                dir.path().join("secrets.json"),
                Arc::new(HostEnvFileSecretBackend::new(dir.path().join("test.env"))),
            )
            .unwrap(),
        );
        let token = serde_json::json!({
            "adapter_id": CODEX_ADAPTER_ID,
            "adapter_version": "test",
            "access_token": "synthetic",
            "account_id": "test-codex-account"
        });
        secrets
            .put(
                "MORPHZ_TEST_CODEX_DELTA",
                &token.to_string(),
                SecretScopeKind::Runtime,
                None,
            )
            .unwrap();
        let store = SqliteStore::new(dir.path().join("accounts.db").to_str().unwrap())
            .await
            .unwrap();
        client.attach_provider_auth_manager(Arc::new(ProviderAuthManager::new(
            app.auth_accounts.clone(),
            secrets,
            Arc::new(store),
        )));
        let mut binding = client.primary_binding().unwrap();
        let serialize = |client: &ProtocolClient| {
            let model = "physical-model-alpha";
            let message = incremental_context_message("test", &["one", "two"]);
            let prepared = client
                .prepare_prompt_cache_messages(model, vec![message], &[], None, true)
                .unwrap();
            client.request_for_model(model, &prepared, &[])
        };
        let counter = client.local_prompt_counter(None, "test").unwrap();
        let measured = serialize(&counter);
        for id in ["account-a", "account-b"] {
            binding.auth_account_id = id.into();
            let physical = client.protocol_client(&binding).await.unwrap();
            let request = serialize(&physical);
            assert_eq!(request, measured);
            assert_eq!(request["input"].as_array().unwrap().len(), 1);
            assert_eq!(request["input"][0]["role"], "user");
            assert!(request["input"][0]["content"].as_array().unwrap().len() > 1);
            assert!(request["prompt_cache_key"].is_string());
            assert!(request.get("prompt_cache_options").is_none());
            assert!(!request.to_string().contains("prompt_cache_breakpoint"));
        }
    }

    #[test]
    fn tool_projection_uses_physical_candidates_not_display_aliases() {
        let mut app = routed_config();
        let provider = app.provider_instances.get_mut("direct").unwrap();
        let protocol = provider.protocol;
        provider
            .models
            .insert("second".into(), ProviderModelConfig::default());
        app.model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates
            .push(ModelRouteCandidateConfig {
                provider: "direct".into(),
                model: "second".into(),
                priority: 20,
                ..Default::default()
            });
        let client = RoutedClient::new(&app, "coding".into()).unwrap();
        assert!(client.tool_projection_models("unknown").is_empty());
        let models = client.tool_projection_models("coding");
        assert_eq!(models, client.tool_projection_models("coding-primary"));
        assert_eq!(models.len(), 2);
        assert!(models.iter().all(|m| m.protocol == protocol));
        assert_eq!(models[0].model, "physical-model-alpha");
        assert_eq!(models[1].model, "second");
    }

    #[test]
    fn routed_delta_defaults_on_and_respects_each_candidate_override() {
        let public_config = routed_config();
        let public = RoutedClient::new(&public_config, "coding".to_string()).unwrap();
        assert!(public.prefers_structured_delta_cache_transport(Some("coding")));

        let mut declared_implicit_config = public_config;
        declared_implicit_config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .get_mut("physical-model-alpha")
            .unwrap()
            .prompt_cache_strategy = PromptCacheStrategy::ImplicitPrefix;
        let declared_implicit =
            RoutedClient::new(&declared_implicit_config, "coding".to_string()).unwrap();
        assert!(!declared_implicit.prefers_structured_delta_cache_transport(Some("coding")));

        let mut codex_config = routed_config();
        codex_config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .adapter = "openai-codex".into();
        let structured = RoutedClient::new(&codex_config, "coding".to_string()).unwrap();
        assert!(structured.prefers_structured_delta_cache_transport(Some("coding")));

        codex_config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-beta".to_string(),
                ProviderModelConfig {
                    prompt_cache_strategy: PromptCacheStrategy::ExplicitContentBoundaries,
                    ..ProviderModelConfig::default()
                },
            );
        codex_config
            .model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates
            .push(ModelRouteCandidateConfig {
                provider: "direct".to_string(),
                model: "physical-model-beta".to_string(),
                priority: 20,
                ..ModelRouteCandidateConfig::default()
            });
        let mixed = RoutedClient::new(&codex_config, "coding".to_string()).unwrap();
        assert!(!mixed.prefers_structured_delta_cache_transport(Some("coding")));
        assert!(!mixed.separates_delta_state("coding"));
        let counter = mixed.local_prompt_counter(Some("coding"), "test").unwrap();
        assert!(!counter.prefers_structured_delta_cache_transport(None));
        assert_eq!(
            mixed.catalog().unwrap().provider_instances["direct"].models["physical-model-alpha"]
                .prompt_cache_strategy,
            PromptCacheStrategy::Delta
        );
        let models = &mut codex_config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models;
        models.remove("physical-model-alpha");
        models
            .get_mut("physical-model-beta")
            .unwrap()
            .prompt_cache_strategy = PromptCacheStrategy::Full;
        mixed.replace_provider_catalog(&codex_config).unwrap();
        assert!(!mixed.prefers_structured_delta_cache_transport(Some("coding")));
        assert!(!mixed
            .local_prompt_counter(Some("coding"), "test")
            .unwrap()
            .prefers_structured_delta_cache_transport(None));
        codex_config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .remove("physical-model-beta");
        mixed.replace_provider_catalog(&codex_config).unwrap();
        assert!(mixed.prefers_structured_delta_cache_transport(Some("coding")));
        assert!(mixed.separates_delta_state("coding"));
        assert!(mixed
            .local_prompt_counter(Some("coding"), "test")
            .unwrap()
            .prefers_structured_delta_cache_transport(None));
    }

    #[tokio::test]
    async fn alias_resolves_to_physical_model_and_stable_context_account() {
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        let request = ModelRequestContext {
            context_id: "context-a".to_string(),
            session_id: "session-a".to_string(),
            attempt_id: "attempt-a".to_string(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        let second = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "attempt-b".to_string(),
                ..request
            })
            .await
            .unwrap();
        assert_eq!(first.requested_alias, "coding");
        assert_eq!(first.route_id, "coding-primary");
        assert_eq!(first.physical_model, "physical-model-alpha");
        assert_eq!(first.model_input_limits.max_attachments, Some(48));
        assert_eq!(
            first.model_input_limits.max_total_bytes,
            Some(192 * 1024 * 1024)
        );
        assert_eq!(first.auth_account_id, second.auth_account_id);
    }

    #[tokio::test]
    async fn a_model_name_cannot_override_the_configured_wire_protocol() {
        let mut config = routed_config();
        let provider = config.provider_instances.get_mut("direct").unwrap();
        provider
            .models
            .insert("claude-opus-5".to_string(), ProviderModelConfig::default());
        config
            .model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates[0]
            .model = "claude-opus-5".to_string();
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-claude".to_string(),
                session_id: "session-claude".to_string(),
                attempt_id: "attempt-claude".to_string(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(binding.physical_model, "claude-opus-5");
        assert_eq!(binding.protocol, "openai-responses");
        assert_eq!(
            binding.request_session_id.as_deref(),
            Some("session-claude")
        );
    }

    #[tokio::test]
    async fn bound_resource_identity_does_not_follow_later_model_selection() {
        let mut config = routed_config();
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-beta".to_string(),
                ProviderModelConfig::default(),
            );
        config.model_routes.insert(
            "review-primary".to_string(),
            ModelRouteConfig {
                aliases: vec!["review".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-beta".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-bound-resource".to_string(),
                session_id: "session-bound-resource".to_string(),
                attempt_id: "attempt-bound-resource".to_string(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        client.set_model("review").unwrap();
        assert_eq!(client.provider_resource_key(), "model-route:review");
        assert!(client.model_is_agent_allowed("review"));
        assert!(!client.model_is_agent_allowed("coding"));
        assert_eq!(
            client.provider_resource_key_for_binding(&binding),
            client.provider_resource_key_for_requested_model(Some("coding"))
        );
    }

    #[tokio::test]
    async fn agent_allowlist_selects_an_explicit_route_without_mutating_the_primary_model() {
        let mut config = routed_config();
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-fast".to_string(),
                ProviderModelConfig::default(),
            );
        config.model_routes.insert(
            "fast-route".to_string(),
            ModelRouteConfig {
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-fast".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        config.llm.allowed_evaluation_models = vec!["fast-route".to_string()];
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        assert!(client.model_is_agent_allowed("coding"));
        assert!(client.model_is_agent_allowed("fast-route"));
        assert!(!client.model_is_agent_allowed("unlisted-route"));

        let binding = client
            .bind_requested_model_attempt(
                &ModelRequestContext {
                    context_id: "context-explicit-route".to_string(),
                    session_id: "session-explicit-route".to_string(),
                    attempt_id: "attempt-explicit-route".to_string(),
                    objective_id: None,
                    required_capabilities: Vec::new(),
                },
                Some("fast-route"),
            )
            .await
            .unwrap();
        assert_eq!(binding.requested_alias, "fast-route");
        assert_eq!(binding.route_id, "fast-route");
        assert_eq!(binding.physical_model, "physical-model-fast");
        assert_eq!(client.model().as_deref(), Some("coding"));
    }

    #[test]
    fn configured_agent_model_allowlist_rejects_unknown_routes_at_startup() {
        let mut config = routed_config();
        config.llm.allowed_evaluation_models = vec!["missing-route".to_string()];

        let error = RoutedClient::new(&config, "coding".to_string())
            .err()
            .expect("unknown agent-selectable route must fail startup");
        let message = error.to_string();
        assert!(message.contains("allowed_evaluation_models"));
        assert!(message.contains("missing-route"));
    }

    #[tokio::test]
    async fn hot_catalog_replacement_routes_new_oauth_account_without_restart() {
        let initial = routed_config();
        let client = RoutedClient::new(&initial, "coding".to_string()).unwrap();

        let mut updated = initial;
        updated.provider_instances.insert(
            "oauth-provider".to_string(),
            ProviderInstanceConfig {
                adapter: "oauth-test".to_string(),
                protocol: ModelProtocol::OpenaiResponses,
                base_url: "https://api.example.test/v1".to_string(),
                accounts: vec!["oauth-account".to_string()],
                models: BTreeMap::new(),
                ..ProviderInstanceConfig::default()
            },
        );
        updated.auth_accounts.insert(
            "oauth-account".to_string(),
            AuthAccountConfig {
                auth_adapter: "web-test-oauth".to_string(),
                credential_ref: "MORPHZ_OAUTH_TEST_TOKEN".to_string(),
                provider: Some("oauth-provider".to_string()),
                ..AuthAccountConfig::default()
            },
        );
        updated.model_routes.insert(
            "oauth-model".to_string(),
            ModelRouteConfig {
                aliases: vec!["oauth/model".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "oauth-provider".to_string(),
                    account: Some("oauth-account".to_string()),
                    model: "physical-oauth-model".to_string(),
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        updated.llm.model = "oauth/model".to_string();

        client.replace_provider_catalog(&updated).unwrap();
        client.set_model("oauth/model").unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-hot-oauth".to_string(),
                session_id: "session-hot-oauth".to_string(),
                attempt_id: "attempt-hot-oauth".to_string(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(binding.provider_instance_id, "oauth-provider");
        assert_eq!(binding.auth_account_id, "oauth-account");
        assert_eq!(binding.physical_model, "physical-oauth-model");
        assert_eq!(binding.endpoint, "https://api.example.test/v1");
    }

    #[tokio::test]
    async fn empty_first_run_client_keeps_authenticated_accounts_before_model_selection() {
        let client = RoutedClient::empty(LlmConfig::default());
        let mut account_only = routed_config();
        account_only.llm = LlmConfig::default();
        account_only.model_routes.clear();

        client.replace_provider_catalog(&account_only).unwrap();
        assert_eq!(client.model().as_deref(), Some(""));
        let catalog = client.catalog().unwrap();
        assert_eq!(catalog.provider_instances.len(), 1);
        assert_eq!(catalog.auth_accounts.len(), 2);
        assert!(catalog.model_routes.is_empty());

        let mut configured = account_only;
        configured.llm.model = "coding".to_string();
        configured.model_routes.insert(
            "coding-primary".to_string(),
            ModelRouteConfig {
                aliases: vec!["coding".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-alpha".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                affinity: ModelRouteAffinity::Context,
                ..ModelRouteConfig::default()
            },
        );

        client.replace_provider_catalog(&configured).unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-first-account".to_string(),
                session_id: "session-first-account".to_string(),
                attempt_id: "attempt-first-account".to_string(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();
        assert_eq!(client.model().as_deref(), Some("coding"));
        assert_eq!(binding.route_id, "coding-primary");
    }

    #[tokio::test]
    async fn empty_first_run_client_accepts_its_first_provider_without_restart() {
        let client = RoutedClient::empty(LlmConfig::default());
        let mut configured = routed_config();
        configured.llm.model = "coding".to_string();

        client.replace_provider_catalog(&configured).unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-first-run".to_string(),
                session_id: "session-first-run".to_string(),
                attempt_id: "attempt-first-run".to_string(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(client.model().as_deref(), Some("coding"));
        assert_eq!(binding.route_id, "coding-primary");
        assert_eq!(binding.provider_instance_id, "direct");
        assert_eq!(binding.physical_model, "physical-model-alpha");
    }

    #[tokio::test]
    async fn durable_account_state_fails_over_without_changing_the_alias() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store);

        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-failover".into(),
                session_id: "session-failover".into(),
                attempt_id: "attempt-failover".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(binding.requested_alias, "coding");
        assert_eq!(binding.physical_model, "physical-model-alpha");
        assert_eq!(binding.auth_account_id, "account-b");
    }

    #[tokio::test]
    async fn inherited_agent_accounts_follow_catalog_without_bypassing_exclusions_or_route_gates() {
        let database = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(database.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .ensure_agent(NewAgent {
                id: "inherit-agent".into(),
                title: "Inherit".into(),
                root_context_id: "inherit-context".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "inherit-context".into(),
                title: "Inherit".into(),
                agent_id: "inherit-agent".into(),
            })
            .await
            .unwrap();
        store
            .initialize_agent_provider_policy(
                "inherit-agent",
                AgentProviderPolicyMode::Inherit,
                &[],
            )
            .await
            .unwrap();
        let mut config = routed_config();
        let client = RoutedClient::new(&config, "coding".into()).unwrap();
        client.attach_agent_provider_binding_store(store.clone());
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "inherit-context".into(),
            session_id: "inherit-session".into(),
            attempt_id: "inherit-attempt".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        assert!(["account-a", "account-b"].contains(&first.auth_account_id.as_str()));
        store
            .unbind_agent_provider_account("inherit-agent", "account-a")
            .await
            .unwrap();
        config.auth_accounts.get_mut("account-b").unwrap().enabled = false;
        client.replace_provider_catalog(&config).unwrap();
        assert!(client.bind_model_attempt(&request).await.is_err());
        // A new config account becomes usable without writing an Agent grant.
        config.auth_accounts.insert(
            "account-c".into(),
            AuthAccountConfig {
                auth_adapter: "none".into(),
                provider: Some("direct".into()),
                ..Default::default()
            },
        );
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .accounts
            .push("account-c".into());
        client.replace_provider_catalog(&config).unwrap();
        assert_eq!(
            client
                .bind_model_attempt(&request)
                .await
                .unwrap()
                .auth_account_id,
            "account-c"
        );
        // Still honor account health: an excluded account cannot rescue it.
        store
            .put_provider_account_state(
                "account-c",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("test_disabled"),
                false,
            )
            .await
            .unwrap();
        assert!(client.bind_model_attempt(&request).await.is_err());
        // A configured route with only an excluded account must not escape the policy.
        config
            .model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates[0]
            .account = Some("account-a".into());
        client.replace_provider_catalog(&config).unwrap();
        assert!(client
            .bind_model_attempt(&request)
            .await
            .unwrap_err()
            .to_string()
            .contains("no Provider Account authorized"));
        let mut unknown = request;
        unknown.context_id = "unknown-context".into();
        assert!(client
            .bind_model_attempt(&unknown)
            .await
            .unwrap_err()
            .to_string()
            .contains("not durable"));
    }

    #[tokio::test]
    async fn durable_agent_binding_filters_accounts_by_context_owner() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .ensure_agent(NewAgent {
                id: "agent-provider-b".into(),
                title: "Agent B".into(),
                root_context_id: "context-provider-b".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "context-provider-b".into(),
                agent_id: "agent-provider-b".into(),
                title: "Provider B".into(),
            })
            .await
            .unwrap();
        store
            .initialize_agent_provider_bindings("agent-provider-b", &["account-b".to_string()])
            .await
            .unwrap();

        store
            .ensure_agent(NewAgent {
                id: "agent-provider-empty".into(),
                title: "Agent without Provider".into(),
                root_context_id: "context-provider-empty".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "context-provider-empty".into(),
                agent_id: "agent-provider-empty".into(),
                title: "No Provider".into(),
            })
            .await
            .unwrap();
        store
            .initialize_agent_provider_bindings("agent-provider-empty", &[])
            .await
            .unwrap();

        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        client.attach_agent_provider_binding_store(store.clone());

        let unbound_error = client
            .create_completion(Vec::new(), Vec::new())
            .await
            .unwrap_err();
        assert!(unbound_error
            .to_string()
            .contains("bind the request to its durable Context and Session"));
        let (stream_tx, _stream_rx) = tokio::sync::mpsc::unbounded_channel();
        let unbound_stream_error = client
            .create_completion_measured_stream(Vec::new(), Vec::new(), None, stream_tx)
            .await
            .unwrap_err();
        assert!(unbound_stream_error
            .to_string()
            .contains("bind the request to its durable Context and Session"));

        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-provider-b".into(),
                session_id: "session-provider-b".into(),
                attempt_id: "attempt-provider-b".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();
        assert_eq!(binding.auth_account_id, "account-b");

        let error = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-provider-empty".into(),
                session_id: "session-provider-empty".into(),
                attempt_id: "attempt-provider-empty".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap_err();
        assert!(matches!(error, ModelAttemptBindingError::Configuration(_)));
        assert!(error
            .to_string()
            .contains("has no Provider Account binding"));

        // A nonempty policy for another route is still a configuration issue,
        // not an outage that a globally healthy account can fix by probing.
        store
            .bind_agent_provider_account("agent-provider-empty", "unrelated-account")
            .await
            .unwrap();
        let error = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-provider-empty".into(),
                session_id: "session-provider-empty".into(),
                attempt_id: "attempt-provider-wrong-route".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap_err();
        assert!(matches!(error, ModelAttemptBindingError::Configuration(_)));
        assert!(error.to_string().contains("no Provider Account authorized"));

        let error = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "unknown-context".into(),
                session_id: "unknown-session".into(),
                attempt_id: "unknown-attempt".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap_err();
        assert!(matches!(error, ModelAttemptBindingError::Runtime(_)));
        assert!(error.to_string().contains("is not durable"));
    }

    #[tokio::test]
    async fn bound_health_probe_never_crosses_the_agents_authorized_account() {
        let provider_app = axum::Router::new().route(
            "/responses",
            axum::routing::post(|| async {
                axum::Json(serde_json::json!({
                    "status": "completed",
                    "output": [{
                        "type": "message",
                        "content": [{ "type": "output_text", "text": "MORPHZ_OK" }]
                    }]
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, provider_app).await.unwrap();
        });

        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .ensure_agent(NewAgent {
                id: "agent-health-a".into(),
                title: "Agent Health A".into(),
                root_context_id: "context-health-a".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "context-health-a".into(),
                agent_id: "agent-health-a".into(),
                title: "Health A".into(),
            })
            .await
            .unwrap();
        store
            .initialize_agent_provider_bindings("agent-health-a", &["account-a".to_string()])
            .await
            .unwrap();

        let mut config = routed_config();
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .base_url = format!("http://{address}");
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        client.attach_agent_provider_binding_store(store.clone());
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-health-a".into(),
                session_id: "session-health-a".into(),
                attempt_id: "attempt-health-a".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();
        assert_eq!(binding.auth_account_id, "account-a");

        // Once the attempt exists, a shared health transition may make the
        // route prefer account-b. The recovery probe must still use the exact
        // account that this Agent was authorized to bind.
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("test_disabled_after_binding"),
                false,
            )
            .await
            .unwrap();
        client.probe_health_bound(&binding).await.unwrap();

        let state = client.state.lock().unwrap();
        assert!(state.accounts.contains_key("account-a"));
        assert!(!state.accounts.contains_key("account-b"));
    }

    #[derive(Clone, Copy)]
    enum ProbeThrottle {
        Http,
        Embedded,
        StalledBody,
        CodexHttp,
        CodexStalledBody,
        CodexStalledRetry,
        CodexBackoff(u64),
    }

    async fn assert_probe_throttle_fences_normal_binding(throttle: ProbeThrottle) {
        use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
        use serde_json::json;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let requests = Arc::new(AtomicUsize::new(0));
        let observed = requests.clone();
        let codex = matches!(
            throttle,
            ProbeThrottle::CodexHttp
                | ProbeThrottle::CodexStalledBody
                | ProbeThrottle::CodexStalledRetry
                | ProbeThrottle::CodexBackoff(_)
        );
        let retry = matches!(throttle, ProbeThrottle::CodexStalledRetry);
        let app = Router::new().route("/responses", post(move || {
            let observed = observed.clone();
            async move {
                if observed.fetch_add(1, Ordering::SeqCst) == 0 {
                    let body = Json(json!({"status":"failed","error":{
                        "code":"rate_limit_exceeded","message":"slow down"
                    }}));
                    let body = match throttle {
                        ProbeThrottle::Embedded => return body.into_response(),
                        ProbeThrottle::CodexStalledRetry => {
                            return (StatusCode::TOO_MANY_REQUESTS, [("Retry-After","1")], body).into_response();
                        }
                        ProbeThrottle::CodexBackoff(seconds) => {
                            return (StatusCode::TOO_MANY_REQUESTS, [("Retry-After", seconds.to_string())], body).into_response();
                        }
                        ProbeThrottle::Http | ProbeThrottle::CodexHttp => body.into_response(),
                        ProbeThrottle::StalledBody | ProbeThrottle::CodexStalledBody => crate::provider::tests::gated_sse(
                            vec!["{", "}"],
                            Arc::new(tokio::sync::Semaphore::new(0)),
                        ),
                    };
                    return (StatusCode::TOO_MANY_REQUESTS, [("Retry-After","3600")], body).into_response();
                }
                if retry {
                    // A different attempt has already returned HTTP 200.
                    return crate::provider::tests::gated_first_sse(
                        vec!["data: [DONE]\n\n"],
                        Arc::new(tokio::sync::Semaphore::new(0)),
                    );
                }
                if codex {
                    return crate::provider::tests::sse(concat!(
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"MORPHZ_OK\"}\n\n",
                        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
                    ));
                }
                Json(json!({"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}})).into_response()
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = routed_config();
        let provider = config.provider_instances.get_mut("direct").unwrap();
        provider.base_url = format!("http://{}", listener.local_addr().unwrap());
        if codex {
            provider.adapter = "openai-codex".into();
        }
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let tmp = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&config, "coding".into()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "probe-throttle".into(),
            session_id: "probe-throttle".into(),
            attempt_id: "original".into(),
            objective_id: None,
            required_capabilities: vec![],
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        let delay = match throttle {
            ProbeThrottle::Embedded => 60,
            ProbeThrottle::CodexBackoff(seconds) => (seconds as i64 - 32).max(60),
            _ => 3600,
        };
        let earliest = Utc::now() + ChronoDuration::seconds(delay);
        let probe = client.probe_health_bound(&first);
        let error = if matches!(
            throttle,
            ProbeThrottle::StalledBody
                | ProbeThrottle::CodexStalledBody
                | ProbeThrottle::CodexStalledRetry
                | ProbeThrottle::CodexBackoff(_)
        ) {
            tokio::time::timeout(Duration::from_secs(36), async {
                let advance_deadline = async {
                    // Deliver real loopback headers before advancing only
                    // the probe deadline; SQLite uses wall time.
                    let expected_requests = if retry { 2 } else { 1 };
                    while requests.load(Ordering::SeqCst) < expected_requests {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    tokio::time::pause();
                    tokio::time::advance(Duration::from_secs(31)).await;
                    tokio::time::resume();
                };
                tokio::join!(probe, advance_deadline).0
            })
            .await
            .expect("the probe failed to stop at its deadline")
            .unwrap_err()
        } else {
            probe.await.unwrap_err()
        };
        let kind = error.downcast_ref::<ModelFailure>().unwrap().kind;
        if retry {
            assert_eq!(requests.load(Ordering::SeqCst), 2);
            assert_eq!(kind, ModelFailureKind::FirstByteTimeout);
            assert!(store
                .get_provider_route_account_state(&first.route_id, &first.auth_account_id)
                .await
                .unwrap()
                .is_none_or(|state| state.status != ProviderAccountStatus::RateLimited));
            server.abort();
            return;
        }
        assert_eq!(kind, ModelFailureKind::RateLimited);
        if let ProbeThrottle::CodexBackoff(seconds) = throttle {
            let failure = error.downcast_ref::<ModelFailure>().unwrap();
            assert_eq!(failure.http_status, Some(429));
            assert_eq!(
                failure.provider_code.as_deref(),
                Some("rate_limit_exceeded")
            );
            let remaining = failure.retry_after_secs.unwrap();
            assert!(
                (seconds - 32..=seconds - 30).contains(&remaining),
                "{failure:?}"
            );
        }
        let next = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "next".into(),
                ..request
            })
            .await
            .unwrap();
        assert_ne!(first.auth_account_id, next.auth_account_id);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        // A late success from a second already-bound monitor is not an
        // application request and cannot release the route's active fence.
        client.probe_health_bound(&first).await.unwrap();
        let state = store
            .get_provider_route_account_state(&first.route_id, &first.auth_account_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(state.status, ProviderAccountStatus::RateLimited);
        assert!(state.cooldown_until.unwrap() >= earliest);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        server.abort();
    }

    #[tokio::test]
    async fn bound_probe_http_throttle_fences_normal_binding() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::Http).await;
    }

    #[tokio::test]
    async fn bound_probe_stalled_throttle_body_preserves_retry_after() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::StalledBody).await;
    }

    #[tokio::test]
    async fn bound_probe_codex_http_throttle_fences_normal_binding() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::CodexHttp).await;
    }

    #[tokio::test]
    async fn bound_probe_codex_stalled_throttle_body_preserves_retry_after() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::CodexStalledBody).await;
    }

    #[tokio::test]
    async fn bound_probe_codex_timeout_does_not_reuse_a_previous_throttle() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::CodexStalledRetry).await;
    }

    #[tokio::test]
    async fn bound_probe_codex_deadline_during_backoff_preserves_remaining_throttle() {
        for seconds in [90, 180] {
            assert_probe_throttle_fences_normal_binding(ProbeThrottle::CodexBackoff(seconds)).await;
        }
    }

    #[tokio::test]
    async fn bound_probe_embedded_failure_is_not_a_healthy_response() {
        assert_probe_throttle_fences_normal_binding(ProbeThrottle::Embedded).await;
    }

    fn cross_model_fallback_config(fallback: bool) -> AppConfig {
        let mut config = routed_config();
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-beta".to_string(),
                ProviderModelConfig::default(),
            );
        let route = config.model_routes.get_mut("coding-primary").unwrap();
        route.candidates = vec![
            ModelRouteCandidateConfig {
                provider: "direct".to_string(),
                model: "physical-model-alpha".to_string(),
                priority: 0,
                account: Some("account-a".to_string()),
                capabilities: Vec::new(),
            },
            ModelRouteCandidateConfig {
                provider: "direct".to_string(),
                model: "physical-model-beta".to_string(),
                priority: 1,
                account: Some("account-b".to_string()),
                capabilities: Vec::new(),
            },
        ];
        route.fallback = fallback;
        config
    }

    #[tokio::test]
    async fn account_failure_never_switches_physical_model_without_explicit_fallback() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let client =
            RoutedClient::new(&cross_model_fallback_config(false), "coding".into()).unwrap();
        client.attach_provider_account_state_store(store);

        let error = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-no-model-fallback".into(),
                session_id: "session-no-model-fallback".into(),
                attempt_id: "attempt-no-model-fallback".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap_err();

        assert!(matches!(
            error,
            ModelAttemptBindingError::AccountUnavailable(_)
        ));
    }

    #[tokio::test]
    async fn explicit_route_fallback_allows_switching_physical_model() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let client =
            RoutedClient::new(&cross_model_fallback_config(true), "coding".into()).unwrap();
        client.attach_provider_account_state_store(store);

        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-model-fallback".into(),
                session_id: "session-model-fallback".into(),
                attempt_id: "attempt-model-fallback".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(binding.physical_model, "physical-model-beta");
        assert_eq!(binding.auth_account_id, "account-b");
    }

    #[tokio::test]
    async fn legacy_static_auth_failure_is_retried_after_restart() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Invalid,
                None,
                Some(ModelFailureKind::Authentication.as_str()),
                false,
            )
            .await
            .unwrap();
        store
            .put_provider_account_state(
                "account-b",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());

        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-static-recovery".into(),
                session_id: "session-static-recovery".into(),
                attempt_id: "attempt-static-recovery".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(binding.auth_account_id, "account-a");
        assert_eq!(
            store
                .get_provider_account_state("account-a")
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::Invalid
        );
        client
            .record_account_result(
                &binding,
                &Ok(Response {
                    content: "credential recovered".to_string(),
                    tool_calls: Vec::new(),
                }),
            )
            .await;
        assert_eq!(
            store
                .get_provider_account_state("account-a")
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::Ready
        );
    }

    #[tokio::test]
    async fn healthy_account_beats_stale_static_auth_affinity() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "context-stale-affinity".into(),
            session_id: "session-stale-affinity".into(),
            attempt_id: "attempt-first".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        assert_eq!(first.auth_account_id, "account-a");
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Invalid,
                None,
                Some(ModelFailureKind::Authentication.as_str()),
                false,
            )
            .await
            .unwrap();

        let second = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "attempt-second".into(),
                ..request
            })
            .await
            .unwrap();

        assert_eq!(second.auth_account_id, "account-b");
    }

    #[tokio::test]
    async fn quota_exhaustion_fails_over_then_route_success_recovers_account() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "context-quota-failover".into(),
            session_id: "session-quota-failover".into(),
            attempt_id: "attempt-quota-first".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        assert_eq!(first.auth_account_id, "account-a");
        let selected_state = store
            .get_provider_route_account_state("coding-primary", "account-a")
            .await
            .unwrap()
            .unwrap();
        store
            .compare_and_set_provider_route_account_state(
                "coding-primary",
                "account-a",
                ProviderAccountStateMutation {
                    expected_revision: Some(selected_state.revision),
                    status: ProviderAccountStatus::QuotaExhausted,
                    cooldown_until: None,
                    last_error_kind: Some(ModelFailureKind::QuotaExhausted.as_str().to_string()),
                    mark_used: false,
                },
            )
            .await
            .unwrap();

        let second = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "attempt-quota-second".into(),
                ..request.clone()
            })
            .await
            .unwrap();
        assert_eq!(second.auth_account_id, "account-b");

        store
            .put_provider_account_state(
                "account-b",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let third = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "attempt-quota-third".into(),
                ..request
            })
            .await
            .unwrap();
        assert_eq!(third.auth_account_id, "account-a");
        client
            .record_account_result(
                &third,
                &Ok(Response {
                    content: "route recovered".to_string(),
                    tool_calls: Vec::new(),
                }),
            )
            .await;
        assert_eq!(
            store
                .get_provider_route_account_state("coding-primary", "account-a")
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::Ready
        );
    }

    #[tokio::test]
    async fn rate_limit_after_partial_tool_never_replays_the_bound_attempt() {
        use crate::llm::ModelStreamEvent;
        use axum::{routing::post, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let count = Arc::new(AtomicUsize::new(0));
        let observed = count.clone();
        let app = Router::new().route(
            "/responses",
            post(move || {
                let observed = observed.clone();
                async move {
                    let wire = if observed.fetch_add(1, Ordering::SeqCst) == 0 {
                        concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n",
                            "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"c\",\"name\":\"read\"}}\n\n",
                            "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\"}\n\n",
                            "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"slow down; request 40125\"}}}\n\n"
                        )
                    } else {
                        concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"next\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{}}\n\n"
                        )
                    };
                    ([("content-type", "text/event-stream")], wire)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = routed_config();
        config.llm.max_retries = 4;
        config.llm.initial_backoff_secs = 0;
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let tmp = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&config, "coding".into()).unwrap();
        client.attach_provider_account_state_store(store);
        let request = ModelRequestContext {
            context_id: "context-stream".into(),
            session_id: "session-stream".into(),
            attempt_id: "first".into(),
            objective_id: None,
            required_capabilities: vec![],
        };
        let binding = client.bind_model_attempt(&request).await.unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let failure = client
            .create_completion_bound_stream(&binding, vec![], vec![], None, tx)
            .await
            .unwrap_err();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(matches!(
            events.last(),
            Some(ModelStreamEvent::Failed { .. })
        ));
        assert!(events
            .iter()
            .any(|event| matches!(event, ModelStreamEvent::ToolArgumentsDelta { .. })));
        assert!(!events.iter().any(|event| matches!(
            event,
            ModelStreamEvent::ToolCallCompleted { .. } | ModelStreamEvent::Completed
        )));
        assert_eq!(
            failure.downcast_ref::<ModelFailure>().unwrap().kind,
            ModelFailureKind::RateLimited
        );

        let next = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "next".into(),
                ..request
            })
            .await
            .unwrap();
        assert_ne!(binding.auth_account_id, next.auth_account_id);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let response = client
            .create_completion_bound_stream(&next, vec![], vec![], None, tx)
            .await
            .unwrap();
        assert_eq!(response.content, "next");
        assert_eq!(count.load(Ordering::SeqCst), 2);
        server.abort();
    }

    #[tokio::test]
    async fn route_retry_after_fences_late_success_and_shorter_throttles() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "context-rate-limit".into(),
            session_id: "session-rate-limit".into(),
            attempt_id: "first".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let older = client.bind_model_attempt(&request).await.unwrap();
        let second = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "second".into(),
                ..request.clone()
            })
            .await
            .unwrap();
        assert_eq!(older.auth_account_id, second.auth_account_id);
        let throttled = |seconds| -> Result<Response, ProviderError> {
            Err(Box::new(
                ModelFailure::new(ModelFailureKind::RateLimited, "rate limit")
                    .with_retry_after(Some(seconds)),
            ))
        };
        let earliest = Utc::now() + ChronoDuration::hours(1);
        client
            .record_account_result(&second, &throttled(3600))
            .await;
        for late in [
            Ok(Response {
                content: "finished earlier work".into(),
                tool_calls: vec![],
            }),
            throttled(120),
        ] {
            client.record_account_result(&older, &late).await;
            let state = store
                .get_provider_route_account_state(&second.route_id, &second.auth_account_id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(state.status, ProviderAccountStatus::RateLimited);
            assert!(state.cooldown_until.unwrap() >= earliest);
        }
        let next = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "third".into(),
                ..request
            })
            .await
            .unwrap();
        assert_ne!(next.auth_account_id, second.auth_account_id);
    }

    #[test]
    fn route_retry_after_keeps_the_provider_floor_and_handles_overflow() {
        for seconds in [None, Some(0), Some(600), Some(u64::MAX)] {
            let failure = ModelFailure::new(ModelFailureKind::RateLimited, "throttled")
                .with_retry_after(seconds);
            let now = Utc::now();
            let (status, until, _) =
                RoutedClient::account_state_after_failure(None, Some(&failure));
            assert_eq!(status, ProviderAccountStatus::RateLimited);
            let expected = seconds.unwrap_or(60).clamp(60, 600);
            assert!(until.unwrap() >= now + ChronoDuration::seconds(expected as i64));
        }
    }

    #[tokio::test]
    async fn route_retry_after_cannot_be_bypassed_by_stale_static_auth_recovery() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let mut config = routed_config();
        config
            .model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates[0]
            .account = Some("account-a".to_string());
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "context-old-auth".into(),
            session_id: "session-old-auth".into(),
            attempt_id: "first".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let first = client.bind_model_attempt(&request).await.unwrap();
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Invalid,
                None,
                Some(ModelFailureKind::Authentication.as_str()),
                false,
            )
            .await
            .unwrap();
        let failure = ModelFailure::new(ModelFailureKind::RateLimited, "rate limit");
        client
            .record_account_result(&first, &Err(Box::new(failure)))
            .await;
        let next = client
            .bind_model_attempt(&ModelRequestContext {
                attempt_id: "second".into(),
                ..request
            })
            .await;
        assert!(matches!(
            next,
            Err(ModelAttemptBindingError::AccountUnavailable(_))
        ));
    }

    #[tokio::test]
    async fn route_failure_does_not_fence_sibling_route_sharing_account() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let mut config = routed_config();
        config
            .model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates[0]
            .account = Some("account-a".to_string());
        config
            .provider_instances
            .get_mut("direct")
            .unwrap()
            .models
            .insert(
                "physical-model-beta".to_string(),
                ProviderModelConfig::default(),
            );
        config.model_routes.insert(
            "review-primary".to_string(),
            ModelRouteConfig {
                aliases: vec!["review".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    account: Some("account-a".to_string()),
                    model: "physical-model-beta".to_string(),
                    priority: 10,
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        store
            .compare_and_set_provider_route_account_state(
                "coding-primary",
                "account-a",
                ProviderAccountStateMutation {
                    expected_revision: None,
                    status: ProviderAccountStatus::RateLimited,
                    cooldown_until: Some(Utc::now() + ChronoDuration::minutes(5)),
                    last_error_kind: Some(ModelFailureKind::RateLimited.as_str().to_string()),
                    mark_used: false,
                },
            )
            .await
            .unwrap();
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let request = ModelRequestContext {
            context_id: "context-route-isolation".into(),
            session_id: "session-route-isolation".into(),
            attempt_id: "attempt-route-isolation".into(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };

        assert!(matches!(
            client.bind_model_attempt(&request).await.unwrap_err(),
            ModelAttemptBindingError::AccountUnavailable(_)
        ));
        let review = client
            .bind_requested_model_attempt(&request, Some("review"))
            .await
            .unwrap();
        assert_eq!(review.route_id, "review-primary");
        assert_eq!(review.auth_account_id, "account-a");
        assert_eq!(review.physical_model, "physical-model-beta");
        assert_eq!(
            store
                .get_provider_route_account_state("coding-primary", "account-a")
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::RateLimited
        );
        assert_eq!(
            store
                .get_provider_route_account_state("review-primary", "account-a")
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::Ready
        );
    }

    #[tokio::test]
    async fn oauth_auth_failure_remains_fenced_until_login() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let mut config = routed_config();
        let oauth_account = config.auth_accounts.get_mut("account-a").unwrap();
        oauth_account.auth_adapter = "test-oauth".to_string();
        oauth_account.credential_ref = "oauth-token".to_string();
        config.credentials.insert(
            "oauth-token".to_string(),
            CredentialConfig {
                source: CredentialSource::Env,
                name: Some("MORPHZ_TEST_OAUTH_TOKEN".to_string()),
                ..CredentialConfig::default()
            },
        );
        store
            .put_provider_account_state(
                "account-a",
                None,
                ProviderAccountStatus::Invalid,
                None,
                Some(ModelFailureKind::Authentication.as_str()),
                false,
            )
            .await
            .unwrap();
        store
            .put_provider_account_state(
                "account-b",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
        let client = RoutedClient::new(&config, "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store);

        let error = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-oauth-fenced".into(),
                session_id: "session-oauth-fenced".into(),
                attempt_id: "attempt-oauth-fenced".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap_err();

        assert!(matches!(
            error,
            ModelAttemptBindingError::AccountUnavailable(_)
        ));
    }

    #[tokio::test]
    async fn in_flight_success_does_not_revive_operator_disabled_account() {
        let tmp_file = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp_file.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = RoutedClient::new(&routed_config(), "coding".to_string()).unwrap();
        client.attach_provider_account_state_store(store.clone());
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "context-disable-race".into(),
                session_id: "session-disable-race".into(),
                attempt_id: "attempt-disable-race".into(),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();
        store
            .put_provider_account_state(
                &binding.auth_account_id,
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();

        client
            .record_account_result(
                &binding,
                &Ok(Response {
                    content: "ok".to_string(),
                    tool_calls: Vec::new(),
                }),
            )
            .await;

        assert_eq!(
            store
                .get_provider_account_state(&binding.auth_account_id)
                .await
                .unwrap()
                .unwrap()
                .status,
            ProviderAccountStatus::Disabled
        );
    }

    #[test]
    fn static_and_oauth_auth_failures_have_different_durable_transitions() {
        let static_account = AuthAccountConfig {
            auth_adapter: "credential".to_string(),
            ..AuthAccountConfig::default()
        };
        let oauth_account = AuthAccountConfig {
            auth_adapter: "test-oauth".to_string(),
            ..AuthAccountConfig::default()
        };
        let failure = ModelFailure::new(ModelFailureKind::Authentication, "expired");

        assert_eq!(
            RoutedClient::account_state_after_failure(Some(&static_account), Some(&failure)).0,
            ProviderAccountStatus::Ready
        );
        assert_eq!(
            RoutedClient::account_state_after_failure(Some(&oauth_account), Some(&failure)).0,
            ProviderAccountStatus::Invalid
        );
    }

    #[test]
    fn several_public_aliases_resolve_to_one_logical_route() {
        let mut app = routed_config();
        app.model_routes
            .get_mut("coding-primary")
            .unwrap()
            .aliases
            .push("coding/primary".to_string());
        let catalog = EffectiveProviderCatalog::from_config(&app).unwrap();

        let (short_id, short_route) = catalog.resolve_route("coding").unwrap();
        let (qualified_id, qualified_route) = catalog.resolve_route("coding/primary").unwrap();
        assert_eq!(short_id, "coding-primary");
        assert_eq!(qualified_id, short_id);
        assert_eq!(
            qualified_route.candidates[0].model,
            short_route.candidates[0].model
        );
    }

    #[test]
    fn provider_account_references_are_validated_before_routing() {
        let mut app = routed_config();
        app.provider_instances
            .get_mut("direct")
            .unwrap()
            .accounts
            .push("missing-account".to_string());
        let error = EffectiveProviderCatalog::from_config(&app).unwrap_err();
        assert!(error.contains("missing-account"));
        assert!(error.contains("references missing account"));
    }

    #[test]
    fn known_service_adapters_reject_an_incompatible_wire_protocol() {
        let mut app = routed_config();
        let provider = app.provider_instances.get_mut("direct").unwrap();
        provider.adapter = "openai-codex".to_string();
        provider.protocol = ModelProtocol::OpenaiChat;
        let error = EffectiveProviderCatalog::from_config(&app).unwrap_err();
        assert!(error.contains("openai-codex"));
        assert!(error.contains("openai-responses"));

        let provider = app.provider_instances.get_mut("direct").unwrap();
        provider.adapter = "kimi-code".to_string();
        provider.protocol = ModelProtocol::OpenaiResponses;
        let error = EffectiveProviderCatalog::from_config(&app).unwrap_err();
        assert!(error.contains("kimi-code"));
        assert!(error.contains("openai-chat"));
    }

    #[test]
    fn duplicate_alias_is_rejected() {
        let mut app = routed_config();
        app.model_routes.insert(
            "other".to_string(),
            ModelRouteConfig {
                aliases: vec!["coding".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "other".to_string(),
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        assert!(EffectiveProviderCatalog::from_config(&app)
            .unwrap_err()
            .contains("belongs to both"));
    }

    #[test]
    fn legacy_provider_is_normalized_once() {
        let mut app = AppConfig::default();
        app.llm.provider = Some("legacy".to_string());
        app.llm.model = "model-a".to_string();
        app.providers.insert(
            "legacy".to_string(),
            ProviderConfig {
                protocol: ModelProtocol::OpenaiResponses,
                base_url: "http://localhost/v1".to_string(),
                ..ProviderConfig::default()
            },
        );
        let catalog = EffectiveProviderCatalog::from_config(&app).unwrap();
        assert!(catalog.provider_instances.contains_key("legacy"));
        assert!(catalog.resolve_route("model-a").is_ok());
    }

    #[test]
    fn credential_source_enum_remains_usable_by_normalized_accounts() {
        let credential = CredentialConfig {
            source: CredentialSource::None,
            ..CredentialConfig::default()
        };
        assert_eq!(credential.source, CredentialSource::None);
    }

    #[tokio::test]
    async fn round8_disabled_revoked_static_account_never_bypasses_via_recovery_and_blank_env_rejected(
    ) {
        use crate::provider::auth::ProviderAuthManager;
        use crate::secret_store::{HostEnvFileSecretBackend, SecretScopeKind, SecretStore};

        let mut app = routed_config();
        app.credentials.insert(
            "static_cred".to_string(),
            CredentialConfig {
                source: CredentialSource::Env,
                name: Some("MORPHZ_ROUND8_BLANK_ENV_TEST".to_string()),
                ..CredentialConfig::default()
            },
        );
        app.auth_accounts.insert(
            "acct-a".to_string(),
            AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "static_cred".to_string(),
                provider: Some("direct".to_string()),
                ..AuthAccountConfig::default()
            },
        );
        app.auth_accounts.remove("acct-b");
        app.provider_instances.get_mut("direct").unwrap().accounts = vec!["acct-a".to_string()];

        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().join("routing-round8.db").to_str().unwrap())
                .await
                .unwrap(),
        );
        // Seed a route-level QuotaExhausted failure plus an operator Disabled/Revoked account state.
        store
            .compare_and_set_provider_route_account_state(
                "coding-primary",
                "acct-a",
                ProviderAccountStateMutation {
                    expected_revision: None,
                    status: ProviderAccountStatus::QuotaExhausted,
                    cooldown_until: None,
                    last_error_kind: Some("quota".to_string()),
                    mark_used: false,
                },
            )
            .await
            .unwrap();
        for status in [
            ProviderAccountStatus::Disabled,
            ProviderAccountStatus::Revoked,
            ProviderAccountStatus::Refreshing,
        ] {
            store
                .put_provider_account_state("acct-a", None, status, None, None, false)
                .await
                .unwrap();
            let catalog = EffectiveProviderCatalog::from_config(&app).unwrap();
            let avail = RoutedClient::account_availability(
                store.as_ref(),
                "coding-primary",
                "acct-a",
                catalog.auth_accounts.get("acct-a").unwrap(),
            )
            .await
            .unwrap();
            assert!(!avail.healthy);
            assert!(
                !avail.recoverable_static_failure,
                "{status:?} must block recoverable_static_failure"
            );
            assert!(!avail.selectable());
        }

        // Whitespace-only process env var must be rejected even with ProviderAuthManager attached.
        let secrets = Arc::new(
            SecretStore::new(
                tmp.path().join("secrets.json"),
                Arc::new(HostEnvFileSecretBackend::new(
                    tmp.path().join("secrets.env"),
                )),
            )
            .unwrap(),
        );
        let auth_manager = ProviderAuthManager::new(app.auth_accounts.clone(), secrets, store);
        std::env::set_var("MORPHZ_ROUND8_BLANK_ENV_TEST", "   \t\n ");
        let err =
            RoutedClient::validate_configured_primary_with_runtime(&app, Some(&auth_manager), None)
                .unwrap_err()
                .to_string();
        std::env::remove_var("MORPHZ_ROUND8_BLANK_ENV_TEST");
        assert!(
            err.contains("resolved no value"),
            "expected blank env credential rejection, got: {err}"
        );
        let _ = SecretScopeKind::Runtime;
    }

    #[tokio::test]
    async fn protocol_client_cache_isolates_distinct_routes_for_same_physical_model() {
        let mut app = routed_config();
        app.model_routes.insert(
            "coding-secondary".to_string(),
            ModelRouteConfig {
                aliases: vec!["coding-secondary".to_string()],
                candidates: vec![ModelRouteCandidateConfig {
                    provider: "direct".to_string(),
                    model: "physical-model-alpha".to_string(),
                    account: Some("account-a".to_string()),
                    ..ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        );
        app.model_routes
            .get_mut("coding-primary")
            .unwrap()
            .candidates[0]
            .account = Some("account-a".to_string());
        let client = RoutedClient::new(&app, "coding".to_string()).unwrap();
        let req = ModelRequestContext {
            context_id: "ctx-1".to_string(),
            session_id: "sess-1".to_string(),
            attempt_id: "att-1".to_string(),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let binding_a = client
            .bind_model_attempt_for_alias("coding".to_string(), &req)
            .await
            .unwrap();
        let binding_b = client
            .bind_model_attempt_for_alias("coding-secondary".to_string(), &req)
            .await
            .unwrap();
        assert_eq!(
            binding_a.provider_instance_id,
            binding_b.provider_instance_id
        );
        assert_eq!(binding_a.auth_account_id, binding_b.auth_account_id);
        assert_eq!(binding_a.physical_model, binding_b.physical_model);
        assert_ne!(binding_a.route_id, binding_b.route_id);

        let proto_a1 = client.protocol_client(&binding_a).await.unwrap();
        let proto_a2 = client.protocol_client(&binding_a).await.unwrap();
        let proto_b = client.protocol_client(&binding_b).await.unwrap();

        assert!(
            Arc::ptr_eq(&proto_a1, &proto_a2),
            "same route and revision should reuse cached ProtocolClient"
        );
        assert!(
            !Arc::ptr_eq(&proto_a1, &proto_b),
            "distinct routes sharing physical model must not share a cached ProtocolClient"
        );
    }
}
