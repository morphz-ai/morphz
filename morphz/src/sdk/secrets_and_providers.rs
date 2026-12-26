use super::errors::{
    classify_provider_oauth_start_error, provider_diagnostic_sdk_error, validate_product_page,
    SdkError, SdkErrorCode, SdkResult,
};
use super::types::OAuthProviderSetup;
use super::MorphzSdk;
use super::PendingOAuthProviderSetup;
use crate::config::{
    parse_managed_catalog, remove_managed_provider_accounts_at, save_managed_auth_account_at,
    save_managed_auto_review_model_at, save_managed_evaluation_model_policy_at,
    save_managed_model_route_at, save_managed_provider_account_at,
    save_managed_provider_account_models_at, save_managed_provider_catalog_at,
    save_managed_provider_instance_at, AppConfig, AuthAccountConfig, CredentialConfig,
    ModelProtocol, ModelRouteAffinity, ModelRouteCandidateConfig, ModelRouteConfig,
    ModelRouteSelection, ProviderInstanceConfig, ProviderModelConfig,
};
use crate::llm::{ModelRouteDiagnostic, ProviderAccountDiagnostic};
use crate::memory::{AgentProviderBindingSet, AgentProviderPolicyMode};
use crate::provider::auth::{
    OAuthAccountMetadata, OAuthLoginChallenge, OAuthLoginCompletion, OAuthLoginProgress,
    ProviderSubscriptionUsage,
};
use crate::provider::control::{
    ProviderAccountControlAction, ProviderCatalogMutationReceipt, ProviderCatalogObjectKind,
    ProviderControlSnapshot,
};
use crate::provider::routing::EffectiveProviderCatalog;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

// Setup discovery precedes creation of an account. Keep a small, short-lived
// observation keyed by a digest, not the bearer credential or its headers.
pub(crate) struct SetupCatalog {
    key: [u8; 32],
    at: std::time::Instant,
    ids: Vec<String>,
    profiles: BTreeMap<String, ProviderModelConfig>,
}

impl SetupCatalog {
    fn key(protocol: ModelProtocol, endpoint: &str, secret: &str) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        Sha256::new()
            .chain_update(protocol.as_str())
            .chain_update(crate::provider::media_endpoint_hash(endpoint))
            .chain_update(secret.trim().as_bytes())
            .finalize()
            .into()
    }
}

impl MorphzSdk {
    pub(crate) fn setup_discovery(
        &self,
        protocol: ModelProtocol,
        endpoint: &str,
        secret: &str,
    ) -> Option<[u8; 32]> {
        let key = SetupCatalog::key(protocol, endpoint, secret);
        let mut pending = self.pending_discovery.lock().ok()?;
        pending.retain(|v| v.at.elapsed() < std::time::Duration::from_secs(600));
        pending.iter().any(|entry| entry.key == key).then_some(key)
    }

    fn take_setup_discovery(&self, key: [u8; 32]) -> Option<SetupCatalog> {
        let mut pending = self.pending_discovery.lock().ok()?;
        pending.retain(|v| v.at.elapsed() < std::time::Duration::from_secs(600));
        let pos = pending.iter().position(|entry| entry.key == key)?;
        pending.remove(pos)
    }

    pub(crate) async fn commit_setup_discovery(
        &self,
        provider_id: &str,
        account_id: &str,
        provider: &ProviderInstanceConfig,
        key: [u8; 32],
    ) {
        let Some(catalog) = self.take_setup_discovery(key) else {
            return;
        };
        // The config/secret mutation has already committed. A catalog write
        // failure must never roll back credentials or negate its receipt.
        if let Err(error) = self
            .runtime
            .save_setup_observation(
                provider_id,
                account_id,
                provider,
                &catalog.ids,
                &catalog.profiles,
            )
            .await
        {
            tracing::warn!(%error, event_code="provider.setup.catalog_unavailable","Could not retain initial model discovery");
        }
    }
}

fn validate_provider_catalog_snapshot(snapshot: &ProviderControlSnapshot) -> SdkResult<()> {
    let app = AppConfig {
        provider_instances: snapshot.provider_instances.clone(),
        auth_accounts: snapshot
            .auth_accounts
            .iter()
            .map(|(id, record)| (id.clone(), record.config.clone()))
            .collect(),
        model_routes: snapshot.model_routes.clone(),
        ..AppConfig::default()
    };
    EffectiveProviderCatalog::from_config(&app)
        .map(|_| ())
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
}

/// Fold catalog edits already persisted in the managed layer over the live
/// Runtime projection before validating the next edit.
fn merge_managed_provider_catalog(
    snapshot: &mut ProviderControlSnapshot,
    managed_config_path: &Path,
) -> SdkResult<()> {
    if !managed_config_path.exists() {
        return Ok(());
    }
    let contents = std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
    if contents.trim().is_empty() {
        return Ok(());
    }
    let managed = parse_managed_catalog(&contents)
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
    snapshot
        .provider_instances
        .extend(managed.provider_instances);
    for (account_id, account) in managed.auth_accounts {
        snapshot.auth_accounts.insert(
            account_id,
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account,
            },
        );
    }
    snapshot.model_routes.extend(managed.model_routes);
    Ok(())
}

fn remove_accounts_from_catalog(config: &mut AppConfig, account_ids: &BTreeSet<String>) {
    let removed_credential_refs = account_ids
        .iter()
        .filter_map(|account_id| config.auth_accounts.get(account_id))
        .map(|account| account.credential_ref.trim())
        .filter(|credential_ref| !credential_ref.is_empty())
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    for account_id in account_ids {
        config.auth_accounts.remove(account_id);
    }

    let retained_credential_refs = config
        .auth_accounts
        .values()
        .map(|account| account.credential_ref.trim())
        .filter(|credential_ref| !credential_ref.is_empty())
        .chain(
            config
                .providers
                .values()
                .filter_map(|provider| provider.credential.as_deref())
                .map(str::trim)
                .filter(|credential_ref| !credential_ref.is_empty()),
        )
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    config.credentials.retain(|credential_id, _| {
        !removed_credential_refs.contains(credential_id)
            || retained_credential_refs.contains(credential_id)
    });

    let empty_providers = config
        .provider_instances
        .iter_mut()
        .filter_map(|(provider_id, provider)| {
            let previous_len = provider.accounts.len();
            provider
                .accounts
                .retain(|account_id| !account_ids.contains(account_id));
            (previous_len != provider.accounts.len() && provider.accounts.is_empty())
                .then(|| provider_id.clone())
        })
        .collect::<BTreeSet<_>>();
    config
        .provider_instances
        .retain(|provider_id, _| !empty_providers.contains(provider_id));

    let empty_routes = config
        .model_routes
        .iter_mut()
        .filter_map(|(route_id, route)| {
            let previous_len = route.candidates.len();
            route.candidates.retain(|candidate| {
                candidate
                    .account
                    .as_ref()
                    .is_none_or(|account_id| !account_ids.contains(account_id))
                    && !empty_providers.contains(&candidate.provider)
            });
            (previous_len != route.candidates.len() && route.candidates.is_empty())
                .then(|| route_id.clone())
        })
        .collect::<BTreeSet<_>>();
    config
        .model_routes
        .retain(|route_id, _| !empty_routes.contains(route_id));

    if config
        .llm
        .provider
        .as_ref()
        .is_some_and(|provider_id| empty_providers.contains(provider_id))
    {
        config.llm.provider = None;
    }
    let selected_model_exists = config.model_routes.iter().any(|(route_id, route)| {
        route_id == &config.llm.model
            || route.aliases.iter().any(|alias| alias == &config.llm.model)
    });
    if !selected_model_exists {
        config.llm.model = config
            .model_routes
            .keys()
            .next()
            .cloned()
            .unwrap_or_default();
    }
}

impl MorphzSdk {
    pub fn secret_backend_id(&self) -> &str {
        self.runtime.secret_backend_id()
    }

    pub fn recent_secret_usage(
        &self,
        limit: usize,
    ) -> SdkResult<Vec<crate::secret_store::SecretUseAuditRecord>> {
        self.runtime
            .recent_secret_usage(limit)
            .map_err(SdkError::internal)
    }

    pub fn managed_secret_metadata(
        &self,
        name: &str,
    ) -> SdkResult<Option<crate::secret_store::ManagedSecret>> {
        self.runtime
            .managed_secret_metadata(name)
            .map_err(SdkError::internal)
    }
    pub fn list_managed_secrets(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::memory::product_page::CursorPage<crate::secret_store::ManagedSecret>>
    {
        validate_product_page("managed-secrets".into(), cursor, limit)?;
        self.runtime
            .list_managed_secrets(cursor, limit)
            .map_err(SdkError::internal)
    }
    pub fn secret_import_page(
        &self,
        backend: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<
        crate::memory::product_page::CursorPage<crate::secret_store::SecretImportCandidate>,
    > {
        self.runtime
            .secret_import_page(backend, cursor, limit)
            .map_err(|error| {
                let code = match error.downcast_ref::<crate::secret_store::SecretPageError>() {
                    Some(crate::secret_store::SecretPageError::InvalidArgument(_)) => {
                        SdkErrorCode::InvalidArgument
                    }
                    Some(crate::secret_store::SecretPageError::SourceChanged) => {
                        SdkErrorCode::Conflict
                    }
                    _ => SdkErrorCode::Internal,
                };
                SdkError::new(code, error.to_string())
            })
    }
    pub fn secret_backend_descriptors(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::memory::product_page::CursorPage<serde_json::Value>> {
        validate_product_page("secret-backends".into(), cursor, limit)?;
        self.runtime
            .secret_backend_descriptors(cursor, limit)
            .map_err(SdkError::internal)
    }

    pub fn put_managed_secret(
        &self,
        name: &str,
        value: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .put_managed_secret(name, value, scope_kind, scope_id)
            .map_err(SdkError::internal)
    }

    pub fn put_managed_secret_with_backend(
        &self,
        name: &str,
        value: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .put_managed_secret_with_backend(name, value, scope_kind, scope_id, value_backend)
            .map_err(SdkError::internal)
    }

    pub fn import_managed_secret(
        &self,
        name: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .import_managed_secret(name, scope_kind, scope_id, value_backend)
            .map_err(SdkError::internal)
    }

    pub fn delete_managed_secret(&self, name: &str) -> SdkResult<bool> {
        self.runtime
            .delete_managed_secret(name)
            .map_err(SdkError::internal)
    }

    pub async fn provider_control_snapshot(&self) -> SdkResult<ProviderControlSnapshot> {
        self.runtime
            .provider_control_snapshot()
            .await
            .map_err(SdkError::internal)
    }

    pub async fn agent_provider_bindings(
        &self,
        agent_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        if agent_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        self.runtime
            .agent_provider_bindings(agent_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn set_agent_provider_policy(
        &self,
        agent_id: &str,
        mode: AgentProviderPolicyMode,
        account_ids: &[String],
        expected_revision: Option<u64>,
    ) -> SdkResult<AgentProviderBindingSet> {
        self.agent_provider_bindings(agent_id).await?;
        if mode == AgentProviderPolicyMode::Inherit && !account_ids.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Inherited Provider policy cannot contain explicit accounts",
            ));
        }
        let catalog = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        for account_id in account_ids {
            if !catalog.auth_accounts.contains_key(account_id.trim()) {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Auth Account '{account_id}' does not exist"),
                ));
            }
        }
        self.runtime
            .set_agent_provider_policy(agent_id.trim(), mode, account_ids, expected_revision)
            .await
            .map_err(|error| {
                if error
                    .downcast_ref::<crate::memory::AgentProviderPolicyRevisionConflict>()
                    .is_some()
                {
                    SdkError::new(SdkErrorCode::Conflict, error.to_string())
                } else {
                    SdkError::internal(error)
                }
            })
    }

    pub async fn bind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID and Provider Account ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        if !self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?
            .auth_accounts
            .contains_key(account_id)
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            ));
        }
        self.runtime
            .bind_agent_provider_account(agent_id, account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn unbind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID and Provider Account ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        self.runtime
            .unbind_agent_provider_account(agent_id, account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn discover_provider_models(
        &self,
        protocol: ModelProtocol,
        base_url: &str,
        api_key: &str,
    ) -> SdkResult<Vec<String>> {
        let catalog = crate::provider::discover_protocol_models(protocol, base_url, api_key)
            .await
            .map_err(SdkError::internal)?;
        let key = SetupCatalog::key(protocol, base_url, api_key);
        let ids = catalog.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        let mut pending = self
            .pending_discovery
            .lock()
            .map_err(|_| SdkError::internal("Provider discovery lock unavailable"))?;
        pending.retain(|entry| {
            entry.key != key && entry.at.elapsed() < std::time::Duration::from_secs(600)
        });
        if crate::memory::catalog_within_budget(&ids) {
            if pending.len() >= 8 {
                pending.pop_front();
            }
            let profiles = catalog
                .into_iter()
                .filter_map(|item| {
                    Some((
                        item.id,
                        ProviderModelConfig {
                            input_modalities: Some(item.profile.input_modalities?),
                            ..Default::default()
                        },
                    ))
                })
                .collect();
            pending.push_back(SetupCatalog {
                key,
                at: std::time::Instant::now(),
                ids: ids.clone(),
                profiles,
            });
        }
        Ok(ids)
    }

    pub fn provider_oauth_adapter_descriptors(
        &self,
    ) -> Vec<crate::provider::auth::AuthAdapterDescriptor> {
        self.runtime.provider_oauth_adapter_descriptors()
    }

    pub async fn recent_provider_attempts(
        &self,
        limit: usize,
    ) -> SdkResult<Vec<crate::runtime::ModelUsageRecord>> {
        self.runtime
            .recent_provider_attempts(limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn diagnose_model_route(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> SdkResult<ModelRouteDiagnostic> {
        self.runtime
            .diagnose_model_route(alias, account_id)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn refresh_model_catalog(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> SdkResult<ModelRouteDiagnostic> {
        self.runtime
            .refresh_model_catalog(alias, account_id)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn diagnose_provider_account(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> SdkResult<ProviderAccountDiagnostic> {
        self.runtime
            .diagnose_provider_account(account_id, model)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn refresh_provider_account_catalog(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> SdkResult<ProviderAccountDiagnostic> {
        self.runtime
            .refresh_provider_account_catalog(account_id, model)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn put_provider_instance_config(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        self.put_provider_instance_config_unlocked(managed_config_path, provider_id, provider)
            .await
    }

    pub(super) async fn put_provider_instance_config_unlocked(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .provider_instances
            .insert(provider_id.to_string(), provider.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_provider_instance_at(managed_config_path, provider_id, &provider)
            .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(provider_id.to_string(), provider);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderInstance,
            provider_id,
            managed_config_path,
        ))
    }

    /// Atomically persist one complete Provider/Account/Route graph.
    ///
    /// This is the setup boundary shared by Dashboard, HTTP clients and future
    /// SDK hosts.  Saving the three objects independently can expose a broken
    /// intermediate catalog after a process stop, so first-run setup must use
    /// this operation instead of sequencing the individual mutation methods.
    #[allow(clippy::too_many_arguments)]
    pub async fn put_provider_catalog_config(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
        account_id: &str,
        account: AuthAccountConfig,
        credential: Option<(&str, CredentialConfig)>,
        route_id: &str,
        route: ModelRouteConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .provider_instances
            .insert(provider_id.to_string(), provider.clone());
        snapshot.auth_accounts.insert(
            account_id.to_string(),
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account.clone(),
            },
        );
        snapshot
            .model_routes
            .insert(route_id.to_string(), route.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        let selected_model = snapshot
            .model_routes
            .iter()
            .any(|(candidate_route_id, candidate_route)| {
                candidate_route_id == &snapshot.selected_model_alias
                    || candidate_route
                        .aliases
                        .iter()
                        .any(|alias| alias == &snapshot.selected_model_alias)
            })
            .then(|| snapshot.selected_model_alias.clone())
            .filter(|selected| !selected.trim().is_empty())
            .unwrap_or_else(|| route_id.to_string());

        let credential_ref = credential.as_ref().map(|(id, config)| (*id, config));
        save_managed_provider_catalog_at(
            managed_config_path,
            provider_id,
            &provider,
            account_id,
            &account,
            credential_ref,
            route_id,
            &route,
            &selected_model,
        )
        .map_err(SdkError::internal)?;
        if account.auth_adapter.ends_with("-oauth") {
            self.runtime
                .register_provider_auth_account(account_id, account.clone())
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(provider_id.to_string(), provider);
        live.auth_accounts.insert(account_id.to_string(), account);
        if let Some((credential_id, credential)) = credential {
            live.credentials
                .insert(credential_id.to_string(), credential);
        }
        live.model_routes.insert(route_id.to_string(), route);
        live.llm.model = selected_model;
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderCatalog,
            route_id,
            managed_config_path,
        ))
    }

    /// Start OAuth for one account. No Provider, account, model or route is
    /// persisted until authorization succeeds.
    pub async fn setup_oauth_provider_account(
        &self,
        managed_config_path: &Path,
        setup: OAuthProviderSetup,
    ) -> SdkResult<OAuthLoginChallenge> {
        for (label, value) in [
            ("Provider ID", setup.provider_id.as_str()),
            ("Provider Adapter", setup.provider_adapter.as_str()),
            ("Provider URL", setup.base_url.as_str()),
            ("Account ID", setup.account_id.as_str()),
            ("Auth Adapter", setup.auth_adapter.as_str()),
            ("Credential Ref", setup.credential_ref.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("{label} must not be empty"),
                ));
            }
        }

        let account = AuthAccountConfig {
            auth_adapter: setup.auth_adapter.clone(),
            credential_ref: setup.credential_ref.clone(),
            secret_backend: setup.secret_backend.clone(),
            provider: Some(setup.provider_id.clone()),
            label: Some(setup.account_label.clone()),
            enabled: true,
        };
        self.runtime
            .register_transient_provider_auth_account(&setup.account_id, account)
            .map_err(SdkError::internal)?;
        let challenge = match setup.login_adapter.as_deref() {
            Some(adapter_id) if adapter_id != setup.auth_adapter => {
                self.start_provider_oauth_login_using(&setup.account_id, adapter_id)
                    .await
            }
            _ => self.start_provider_oauth_login(&setup.account_id).await,
        };
        let challenge = match challenge {
            Ok(challenge) => challenge,
            Err(error) => {
                let _ = self
                    .runtime
                    .discard_transient_provider_auth_account(&setup.account_id);
                return Err(error);
            }
        };
        self.pending_oauth_setups
            .write()
            .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
            .insert(
                challenge.login_id.clone(),
                PendingOAuthProviderSetup {
                    managed_config_path: managed_config_path.to_path_buf(),
                    setup,
                },
            );
        Ok(challenge)
    }

    /// One-time cleanup for catalogs written by older OAuth setup flows.
    /// Authentication attempts without a token are not accounts and are
    /// removed from managed config, the live router, Secret Store and state DB.
    pub async fn prune_unfinished_oauth_accounts(
        &self,
        managed_config_path: &Path,
    ) -> SdkResult<usize> {
        if !managed_config_path.exists() {
            return Ok(0);
        }
        let managed_contents =
            std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
        if managed_contents.trim().is_empty() {
            return Ok(0);
        }
        let managed = parse_managed_catalog(&managed_contents)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        let managed_account_ids = managed
            .auth_accounts
            .keys()
            .cloned()
            .collect::<BTreeSet<_>>();
        let snapshot = self.provider_control_snapshot().await?;
        let account_ids = snapshot
            .auth_accounts
            .iter()
            .filter(|(account_id, record)| {
                // Legacy setup attempts were written before authentication
                // and never received a durable account-state row. Preserve a
                // completed account if its Secret Backend is temporarily
                // unavailable; absence of token metadata alone is not safe
                // deletion evidence.
                managed_account_ids.contains(*account_id)
                    && record.oauth
                    && !record.authenticated
                    && record.state.is_none()
            })
            .map(|(account_id, _)| account_id.clone())
            .collect::<BTreeSet<_>>();
        if account_ids.is_empty() {
            return Ok(0);
        }

        remove_managed_provider_accounts_at(managed_config_path, &account_ids)
            .map_err(SdkError::internal)?;
        for account_id in &account_ids {
            self.runtime
                .remove_provider_auth_account(account_id)
                .await
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        remove_accounts_from_catalog(&mut live, &account_ids);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(account_ids.len())
    }

    async fn finalize_oauth_provider_account(
        &self,
        pending: &PendingOAuthProviderSetup,
    ) -> SdkResult<()> {
        let setup = &pending.setup;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, &pending.managed_config_path)?;

        let mut provider = snapshot
            .provider_instances
            .get(&setup.provider_id)
            .cloned()
            .unwrap_or_else(|| ProviderInstanceConfig {
                adapter: setup.provider_adapter.clone(),
                protocol: setup.protocol,
                base_url: setup.base_url.clone(),
                chat_token_limit_parameter: None,
                accounts: Vec::new(),
                models: BTreeMap::new(),
                headers: BTreeMap::new(),
                env_headers: BTreeMap::new(),
            });
        provider.adapter = setup.provider_adapter.clone();
        provider.protocol = setup.protocol;
        provider.base_url = setup.base_url.clone();
        if !provider.accounts.iter().any(|id| id == &setup.account_id) {
            provider.accounts.push(setup.account_id.clone());
        }

        let account = AuthAccountConfig {
            auth_adapter: setup.auth_adapter.clone(),
            credential_ref: setup.credential_ref.clone(),
            secret_backend: setup.secret_backend.clone(),
            provider: Some(setup.provider_id.clone()),
            label: Some(setup.account_label.clone()),
            enabled: true,
        };
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(setup.provider_id.clone(), provider.clone());
        live.auth_accounts
            .insert(setup.account_id.clone(), account.clone());
        EffectiveProviderCatalog::from_config(&live)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        save_managed_provider_account_at(
            &pending.managed_config_path,
            &setup.provider_id,
            &provider,
            &setup.account_id,
            &account,
        )
        .map_err(SdkError::internal)?;
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        self.runtime
            .mark_provider_auth_account_ready(&setup.account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn put_auth_account_config(
        &self,
        managed_config_path: &Path,
        account_id: &str,
        account: AuthAccountConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot.auth_accounts.insert(
            account_id.to_string(),
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account.clone(),
            },
        );
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_auth_account_at(managed_config_path, account_id, &account)
            .map_err(SdkError::internal)?;
        if account.auth_adapter.ends_with("-oauth") {
            self.runtime
                .register_provider_auth_account(account_id, account.clone())
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.auth_accounts.insert(account_id.to_string(), account);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::AuthAccount,
            account_id,
            managed_config_path,
        ))
    }

    /// Delete one Dashboard-managed authentication account and every catalog
    /// fragment that becomes unreachable with it. Shared credentials,
    /// Provider pools and routes are retained.
    pub async fn delete_auth_account_config(
        &self,
        managed_config_path: &Path,
        account_id: &str,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let account_id = account_id.trim();
        if account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Auth Account ID cannot be empty",
            ));
        }
        let agent_bindings = self
            .runtime
            .provider_account_agent_bindings(account_id)
            .await
            .map_err(SdkError::internal)?;
        if !agent_bindings.is_empty() {
            let agent_ids = agent_bindings
                .iter()
                .map(|binding| binding.agent_id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Auth Account '{account_id}' is still associated with Agent(s): {agent_ids}; remove those Agent bindings before deleting the account"
                ),
            ));
        }
        let managed_contents =
            std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
        let managed = parse_managed_catalog(&managed_contents)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        if !managed.auth_accounts.contains_key(account_id) {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!("Auth Account '{account_id}' is not managed by the Dashboard; delete it from its source configuration"),
            ));
        }

        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        let account = live.auth_accounts.get(account_id).cloned().ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            )
        })?;
        let credential_id = (!account.credential_ref.trim().is_empty())
            .then(|| account.credential_ref.trim().to_string());
        let secret_name = credential_id.as_deref().and_then(|credential_id| {
            live.credentials
                .get(credential_id)
                .filter(|credential| credential.source == crate::config::CredentialSource::Env)
                .and_then(|credential| credential.name.clone())
        });

        let account_ids = BTreeSet::from([account_id.to_string()]);
        remove_accounts_from_catalog(&mut live, &account_ids);
        EffectiveProviderCatalog::from_config(&live).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "deleting Auth Account '{account_id}' would leave no usable model route; add another model service first: {error}"
                ),
            )
        })?;

        remove_managed_provider_accounts_at(managed_config_path, &account_ids)
            .map_err(SdkError::internal)?;
        self.runtime
            .replace_provider_catalog(live.clone())
            .await
            .map_err(SdkError::internal)?;
        self.runtime
            .remove_provider_auth_account(account_id)
            .await
            .map_err(SdkError::internal)?;

        let removed_credential = credential_id
            .as_ref()
            .is_some_and(|credential_id| !live.credentials.contains_key(credential_id));
        if removed_credential {
            if let Some(secret_name) = secret_name {
                self.delete_managed_secret(&secret_name)?;
            }
        }

        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::AuthAccount,
            account_id,
            managed_config_path,
        ))
    }

    pub async fn put_model_route_config(
        &self,
        managed_config_path: &Path,
        route_id: &str,
        route: ModelRouteConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .model_routes
            .insert(route_id.to_string(), route.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_model_route_at(managed_config_path, route_id, &route)
            .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.model_routes.insert(route_id.to_string(), route);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ModelRoute,
            route_id,
            managed_config_path,
        ))
    }

    /// Replace the Runtime primary model and the extra model routes the Agent
    /// may choose for its own child Evaluations. This is one policy mutation:
    /// the managed file never exposes a new primary with an old allowlist (or
    /// vice versa), and a persistence failure restores the live policy.
    pub async fn put_evaluation_model_policy(
        &self,
        managed_config_path: &Path,
        primary_model: &str,
        allowed_evaluation_models: Vec<String>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let previous = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        let previous_selected = self.runtime.model();

        let canonicalize = |requested: &str| -> SdkResult<String> {
            let requested = requested.trim();
            if requested.is_empty() {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "evaluation model route must not be empty",
                ));
            }
            if previous.model_routes.contains_key(requested)
                || previous.llm.model == requested
                || previous.llm.models.iter().any(|model| model == requested)
            {
                return Ok(requested.to_string());
            }
            previous
                .model_routes
                .iter()
                .find_map(|(route_id, route)| {
                    route
                        .aliases
                        .iter()
                        .any(|alias| alias == requested)
                        .then(|| route_id.clone())
                })
                .ok_or_else(|| {
                    SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        format!("model route '{requested}' is not in the configured model catalog"),
                    )
                })
        };

        let primary_model = canonicalize(primary_model)?;
        let mut allowed = Vec::new();
        for requested in allowed_evaluation_models {
            let route = canonicalize(&requested)?;
            if route != primary_model && !allowed.contains(&route) {
                allowed.push(route);
            }
        }
        allowed.sort();

        let mut updated = previous.clone();
        updated.llm.model = primary_model.clone();
        let exclusions = if updated.llm.inherit_enabled_models {
            let excluded = &mut updated.llm.excluded_evaluation_models;
            for id in updated
                .model_routes
                .keys()
                .filter(|id| *id != &primary_model)
            {
                if allowed.contains(id) {
                    excluded.remove(id);
                } else {
                    excluded.insert(id.clone());
                }
            }
            Some(excluded.clone())
        } else {
            updated.llm.allowed_evaluation_models = allowed.clone();
            None
        };
        self.runtime
            .replace_provider_catalog(updated)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if let Err(error) = self.runtime.set_model(&primary_model).await {
            let _ = self
                .runtime
                .replace_provider_catalog(previous.clone())
                .await;
            let _ = self.runtime.set_model(&previous_selected).await;
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                error.to_string(),
            ));
        }

        let saved = match exclusions {
            Some(ids) => crate::config::save_personal_model_exclusions(
                managed_config_path,
                &primary_model,
                &ids,
            ),
            None => save_managed_evaluation_model_policy_at(
                managed_config_path,
                &primary_model,
                &allowed,
            ),
        };
        if let Err(error) = saved {
            let rollback_catalog = self.runtime.replace_provider_catalog(previous).await;
            let rollback_model = self.runtime.set_model(&previous_selected).await;
            let rollback_error = rollback_catalog
                .err()
                .map(|error| error.to_string())
                .or_else(|| rollback_model.err().map(|error| error.to_string()));
            return Err(SdkError::internal(match rollback_error {
                Some(rollback_error) => format!(
                    "{error}; evaluation model policy rollback also failed: {rollback_error}"
                ),
                None => error,
            }));
        }

        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::EvaluationModelPolicy,
            "evaluation-model-policy",
            managed_config_path,
        ))
    }

    pub fn put_auto_review_model(
        &self,
        managed_config_path: &Path,
        model: Option<String>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let model = model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let previous = self.runtime.auto_review_model();
        self.runtime
            .set_auto_review_model(model.as_deref())
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if let Err(error) = save_managed_auto_review_model_at(managed_config_path, model.as_deref())
        {
            let rollback = self.runtime.set_auto_review_model(previous.as_deref());
            let message = match rollback {
                Ok(()) => error,
                Err(rollback_error) => format!(
                    "{error}; automatic reviewer runtime rollback also failed: {rollback_error}"
                ),
            };
            return Err(SdkError::internal(message));
        }
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::PermissionSettings,
            "auto-review-model",
            managed_config_path,
        ))
    }

    /// Replace the enabled physical-model subset for one account. Remote
    /// discovery remains observational data; this method is the explicit
    /// operator decision that turns discovered models into logical routes.
    pub async fn put_provider_account_models(
        &self,
        managed_config_path: &Path,
        account_id: &str,
        models: BTreeMap<String, ProviderModelConfig>,
        display_aliases: BTreeMap<String, Option<String>>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        if models.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "each enabled account must select at least one model",
            ));
        }
        for (model, profile) in &models {
            if model.trim().is_empty() || model.trim() != model {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "model ID cannot be empty or contain leading or trailing whitespace",
                ));
            }
            if [
                profile.context_window_tokens,
                profile.max_input_tokens,
                profile.max_output_tokens,
                profile.max_input_attachments,
                profile.max_input_attachment_bytes,
                profile.max_input_attachment_total_bytes,
            ]
            .into_iter()
            .flatten()
            .any(|value| value == 0)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("capacity for model '{model}' must be greater than 0"),
                ));
            }
            if profile
                .context_window_tokens
                .zip(profile.max_output_tokens)
                .is_some_and(|(window, output)| output >= window)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("maximum output for model '{model}' must be smaller than its context window"),
                ));
            }
            if profile
                .max_input_attachment_bytes
                .zip(profile.max_input_attachment_total_bytes)
                .is_some_and(|(single, total)| single > total)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("per-attachment limit for model '{model}' cannot exceed its total attachment limit"),
                ));
            }
            if profile
                .context_window_tokens
                .zip(profile.max_input_tokens)
                .is_some_and(|(window, input)| input > window)
                || profile
                    .context_window_tokens
                    .zip(profile.max_input_tokens.zip(profile.max_output_tokens))
                    .is_some_and(|(window, (input, output))| input.saturating_add(output) > window)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!(
                        "input and output capacity for model '{model}' exceeds its context window"
                    ),
                ));
            }
            if let Some(alias) = display_aliases
                .get(model)
                .and_then(|alias| alias.as_deref())
            {
                if alias.trim().is_empty() || alias.trim() != alias {
                    return Err(SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        format!("alias for model '{model}' must not be empty or contain leading or trailing whitespace"),
                    ));
                }
            }
        }

        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        let account = snapshot.auth_accounts.get(account_id).ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            )
        })?;
        let provider_id = account
            .config
            .provider
            .clone()
            .or_else(|| {
                snapshot
                    .provider_instances
                    .iter()
                    .find(|(_, provider)| provider.accounts.iter().any(|id| id == account_id))
                    .map(|(provider_id, _)| provider_id.clone())
            })
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!(
                        "Auth Account '{account_id}' is not associated with a Provider Instance"
                    ),
                )
            })?;
        let mut provider = snapshot
            .provider_instances
            .get(&provider_id)
            .cloned()
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Provider Instance '{provider_id}' does not exist"),
                )
            })?;

        let mut selectable = snapshot
            .discovered_models
            .iter()
            .filter(|record| {
                record.provider_instance_id == provider_id && record.auth_account_id == account_id
            })
            .map(|record| record.physical_model.clone())
            .collect::<BTreeSet<_>>();
        let mut preferred_routes = BTreeMap::<String, String>::new();
        for (route_id, route) in &snapshot.model_routes {
            for candidate in &route.candidates {
                if candidate.provider == provider_id
                    && candidate.account.as_deref() == Some(account_id)
                {
                    selectable.insert(candidate.model.clone());
                    preferred_routes
                        .entry(candidate.model.clone())
                        .or_insert_with(|| route_id.clone());
                }
            }
        }
        if let Some(unknown) = models.keys().find(|model| !selectable.contains(*model)) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("model '{unknown}' is not in the catalog most recently discovered for this account"),
            ));
        }

        let original_routes = snapshot.model_routes.clone();
        for route in snapshot.model_routes.values_mut() {
            route.candidates.retain(|candidate| {
                candidate.provider != provider_id
                    || candidate.account.as_deref() != Some(account_id)
            });
        }
        snapshot
            .model_routes
            .retain(|_, route| !route.candidates.is_empty());

        for model in models.keys() {
            let existing_route = preferred_routes.get(model).cloned().or_else(|| {
                snapshot.model_routes.iter().find_map(|(route_id, route)| {
                    route
                        .candidates
                        .iter()
                        .any(|candidate| {
                            candidate.provider == provider_id && candidate.model == *model
                        })
                        .then(|| route_id.clone())
                })
            });
            let route_id = existing_route.unwrap_or_else(|| {
                let alias_in_use = |candidate: &str| {
                    snapshot.model_routes.iter().any(|(route_id, route)| {
                        route_id == candidate
                            || route.aliases.iter().any(|alias| alias == candidate)
                    })
                };
                if !alias_in_use(model) {
                    return model.clone();
                }
                let base = format!("{provider_id}:{model}");
                if !alias_in_use(&base) {
                    return base;
                }
                (2..)
                    .map(|index| format!("{base}:{index}"))
                    .find(|candidate| !alias_in_use(candidate))
                    .expect("an unbounded route suffix must eventually be unique")
            });
            let route = snapshot
                .model_routes
                .entry(route_id.clone())
                .or_insert_with(|| ModelRouteConfig {
                    display_alias: None,
                    aliases: Vec::new(),
                    candidates: Vec::new(),
                    affinity: ModelRouteAffinity::Context,
                    selection: ModelRouteSelection::AvailableLeastRecentlyUsed,
                    fallback: false,
                });
            let previous_display_alias = route
                .display_alias
                .clone()
                .or_else(|| route.aliases.first().cloned());
            if let Some(previous_display_alias) = previous_display_alias {
                if previous_display_alias != route_id {
                    route
                        .aliases
                        .retain(|alias| alias != &previous_display_alias);
                }
            }
            let display_alias = display_aliases
                .get(model)
                .and_then(|alias| alias.as_ref())
                .cloned();
            route.display_alias = display_alias.clone();
            if let Some(display_alias) = display_alias {
                if display_alias != route_id
                    && !route.aliases.iter().any(|alias| alias == &display_alias)
                {
                    route.aliases.insert(0, display_alias);
                }
            }
            let priority = route
                .candidates
                .iter()
                .map(|candidate| candidate.priority)
                .max()
                .map_or(0, |priority| priority.saturating_add(1));
            route.candidates.push(ModelRouteCandidateConfig {
                provider: provider_id.clone(),
                model: model.clone(),
                priority,
                account: Some(account_id.to_string()),
                capabilities: Vec::new(),
            });
        }

        let referenced_models = snapshot
            .model_routes
            .values()
            .flat_map(|route| route.candidates.iter())
            .filter(|candidate| candidate.provider == provider_id)
            .map(|candidate| candidate.model.clone())
            .collect::<BTreeSet<_>>();
        provider
            .models
            .retain(|model, _| referenced_models.contains(model));
        for (model, mut profile) in models {
            // Older hosts don't edit media capabilities. Saving an unrelated
            // alias or capacity must not erase a physical model's restrictions.
            if profile.input_modalities.is_none() {
                profile.input_modalities = provider
                    .models
                    .get(&model)
                    .and_then(|existing| existing.input_modalities.clone());
            }
            if profile.supported_reasoning_efforts.is_none() {
                profile.supported_reasoning_efforts = provider
                    .models
                    .get(&model)
                    .and_then(|existing| existing.supported_reasoning_efforts.clone());
            }
            provider.models.insert(model, profile);
        }
        snapshot
            .provider_instances
            .insert(provider_id.clone(), provider.clone());
        validate_provider_catalog_snapshot(&snapshot)?;

        let changed_routes = snapshot
            .model_routes
            .iter()
            .filter(|(route_id, route)| original_routes.get(*route_id) != Some(*route))
            .map(|(route_id, route)| (route_id.clone(), route.clone()))
            .collect::<BTreeMap<_, _>>();
        let removed_route_ids = original_routes
            .keys()
            .filter(|route_id| !snapshot.model_routes.contains_key(*route_id))
            .cloned()
            .collect::<BTreeSet<_>>();
        let selected_still_exists = snapshot.model_routes.iter().any(|(route_id, route)| {
            route_id == &snapshot.selected_model_alias
                || route
                    .aliases
                    .iter()
                    .any(|alias| alias == &snapshot.selected_model_alias)
        });
        let fallback_model = (!selected_still_exists)
            .then(|| snapshot.model_routes.keys().next().cloned())
            .flatten();

        save_managed_provider_account_models_at(
            managed_config_path,
            &provider_id,
            &provider,
            &changed_routes,
            &removed_route_ids,
            fallback_model.as_deref(),
        )
        .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances.insert(provider_id, provider);
        // `changed_routes` is a disk delta, computed after merging the managed
        // file. It cannot describe what this running instance is missing.
        // Publish the validated result, including routes/aliases already saved
        // by another writer, rather than silently treating them as live.
        live.model_routes = snapshot.model_routes;
        if let Some(model) = fallback_model {
            live.llm.model = model;
        }
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderCatalog,
            account_id,
            managed_config_path,
        ))
    }

    pub async fn control_provider_account(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        action: ProviderAccountControlAction,
    ) -> SdkResult<crate::memory::ProviderAccountStateRecord> {
        self.runtime
            .control_provider_account(account_id, expected_revision, action)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn start_provider_oauth_login(
        &self,
        account_id: &str,
    ) -> SdkResult<OAuthLoginChallenge> {
        self.runtime
            .start_provider_oauth_login(account_id)
            .await
            .map_err(classify_provider_oauth_start_error)
    }

    pub async fn start_provider_oauth_login_using(
        &self,
        account_id: &str,
        adapter_id: &str,
    ) -> SdkResult<OAuthLoginChallenge> {
        self.runtime
            .start_provider_oauth_login_using(account_id, adapter_id)
            .await
            .map_err(classify_provider_oauth_start_error)
    }

    pub async fn continue_provider_oauth_login(
        &self,
        login_id: &str,
        completion: OAuthLoginCompletion,
    ) -> SdkResult<OAuthLoginProgress> {
        let progress = self
            .runtime
            .continue_provider_oauth_login(login_id, completion)
            .await
            .map_err(SdkError::internal);
        let progress = match progress {
            Ok(progress) => progress,
            Err(error) => {
                // Adapters may report a temporary transport failure while the
                // provider authorization is still valid. Keep the in-memory
                // setup whenever the Auth Manager still owns the login; only
                // expiry/terminal removal tears it down.
                if !self
                    .runtime
                    .provider_oauth_login_exists(login_id)
                    .unwrap_or(false)
                {
                    if let Ok(mut pending) = self.pending_oauth_setups.write() {
                        if let Some(pending) = pending.remove(login_id) {
                            let _ = self
                                .runtime
                                .discard_transient_provider_auth_account(&pending.setup.account_id);
                        }
                    }
                }
                return Err(error);
            }
        };
        if matches!(progress, OAuthLoginProgress::Complete { .. }) {
            let pending = self
                .pending_oauth_setups
                .read()
                .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
                .get(login_id)
                .cloned();
            if let Some(pending) = pending {
                // Token exchange has already consumed a one-time provider code. On
                // failure, keep both halves of the setup transaction so the same
                // completion can retry only the catalog commit.
                self.finalize_oauth_provider_account(&pending).await?;
                self.pending_oauth_setups
                    .write()
                    .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
                    .remove(login_id);
            }
            self.runtime
                .finish_provider_oauth_login(login_id)
                .map_err(SdkError::internal)?;
        }
        Ok(progress)
    }

    pub fn cancel_provider_oauth_login(&self, login_id: &str) -> SdkResult<bool> {
        let pending = self
            .pending_oauth_setups
            .write()
            .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
            .remove(login_id);
        let cancelled = self
            .runtime
            .cancel_provider_oauth_login(login_id)
            .map_err(SdkError::internal)?;
        if let Some(pending) = pending {
            let _ = self
                .runtime
                .discard_transient_provider_auth_account(&pending.setup.account_id);
        }
        Ok(cancelled)
    }

    pub fn provider_oauth_account_metadata(
        &self,
        account_id: &str,
    ) -> SdkResult<OAuthAccountMetadata> {
        self.runtime
            .provider_oauth_account_metadata(account_id)
            .map_err(SdkError::internal)
    }

    pub async fn provider_subscription_usage(
        &self,
        account_id: &str,
    ) -> SdkResult<ProviderSubscriptionUsage> {
        self.runtime
            .provider_subscription_usage(account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn logout_provider_oauth_account(&self, account_id: &str) -> SdkResult<bool> {
        self.runtime
            .logout_provider_oauth_account(account_id)
            .await
            .map_err(SdkError::internal)
    }
}
