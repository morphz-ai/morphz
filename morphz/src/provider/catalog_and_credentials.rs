use super::*;

/// A local credential is absent, before any upstream request is sent. Keep
/// this typed so control-plane clients can offer recovery without parsing or
/// publishing private credential references from the diagnostic message.
#[derive(Debug)]
pub(crate) struct MissingProviderCredential {
    pub credential_id: String,
    pub environment_alias: String,
}

impl std::fmt::Display for MissingProviderCredential {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "Credential '{}' requires managed secret or environment variable {}",
            self.credential_id, self.environment_alias
        )
    }
}

impl std::error::Error for MissingProviderCredential {}

// ChatGPT's Codex catalog endpoint is versioned independently from Morphz.
// Keep this compatibility value aligned with the Codex request headers and
// allow operators to advance it without rebuilding if the upstream raises its
// minimum client version.
pub(in crate::provider) const CODEX_CLIENT_VERSION: &str = "0.177.3";

pub(crate) const ANTIGRAVITY_DAILY_BASE_URL: &str = "https://daily-cloudcode-pa.googleapis.com";
pub(crate) const ANTIGRAVITY_PRODUCTION_BASE_URL: &str = "https://cloudcode-pa.googleapis.com";
pub(in crate::provider) const ANTIGRAVITY_FALLBACK_VERSION: &str = "2.37.0";
pub(in crate::provider) const ANTIGRAVITY_FALLBACK_CHANGELIST: &str = "1033035865";

pub(crate) fn antigravity_request_user_agent() -> String {
    std::env::var("MORPHZ_ANTIGRAVITY_USER_AGENT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            format!(
                "antigravity/hub/{ANTIGRAVITY_FALLBACK_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl={ANTIGRAVITY_FALLBACK_CHANGELIST})"
            )
        })
}

pub(in crate::provider) fn codex_client_version() -> String {
    std::env::var("MORPHZ_CODEX_CLIENT_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| CODEX_CLIENT_VERSION.to_string())
}

#[derive(Debug, Clone)]
pub struct SelectedProvider {
    pub id: String,
    pub protocol: ModelProtocol,
    pub base_url: String,
    pub model: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ProviderProbe {
    pub provider: String,
    pub protocol: String,
    pub base_url: String,
    pub models_discovered: usize,
    pub selected_model_available: Option<bool>,
    pub completion_stream_verified: bool,
    pub normalized_stream_events: usize,
    pub tool_call_verified: bool,
    pub catalog_error: Option<String>,
}

/// One model row returned by the Provider's catalog endpoint. Capacity fields
/// are copied only when the response contains an explicit numeric field; no
/// model-name lookup table or inferred default participates in discovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredProviderModel {
    pub id: String,
    pub profile: ProviderModelConfig,
}

pub(in crate::provider) fn positive_usize(value: Option<&Value>) -> Option<usize> {
    value
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value > 0)
}

pub(in crate::provider) fn discovered_model_profile(
    row: &Value,
    protocol: ModelProtocol,
) -> ProviderModelConfig {
    let supported_reasoning_efforts = row
        .get("supported_reasoning_efforts")
        .or_else(|| row.get("supported_reasoning_levels"))
        .and_then(Value::as_array)
        .map(|levels| {
            levels
                .iter()
                .filter_map(|level| {
                    level
                        .as_str()
                        .or_else(|| level.get("effort").and_then(Value::as_str))
                        .and_then(ReasoningEffort::parse)
                })
                .collect()
        });
    let context_window_tokens = ["context_window_tokens", "context_window", "context_length"]
        .into_iter()
        .find_map(|field| positive_usize(row.get(field)))
        .or_else(|| {
            (protocol == ModelProtocol::GeminiContent)
                .then(|| positive_usize(row.get("maxTokens")))
                .flatten()
        });
    let max_input_tokens = positive_usize(row.get("max_input_tokens")).or_else(|| {
        (protocol == ModelProtocol::GeminiContent)
            .then(|| positive_usize(row.get("inputTokenLimit")))
            .flatten()
    });
    let max_output_tokens = positive_usize(row.get("max_output_tokens")).or_else(|| {
        (protocol == ModelProtocol::GeminiContent)
            .then(|| {
                positive_usize(row.get("outputTokenLimit"))
                    .or_else(|| positive_usize(row.get("maxOutputTokens")))
            })
            .flatten()
    });
    // These fields are consumed only when a service returns them explicitly.
    // There is intentionally no model-name table or inferred visual limit.
    let max_input_attachments = positive_usize(row.get("max_input_attachments"));
    let max_input_attachment_bytes = positive_usize(row.get("max_input_attachment_bytes"));
    let max_input_attachment_total_bytes =
        positive_usize(row.get("max_input_attachment_total_bytes"));
    ProviderModelConfig {
        input_modalities: super::media::discovered_modalities(row),
        supported_reasoning_efforts,
        anthropic_thinking: None,
        prompt_cache_strategy: PromptCacheStrategy::default(),
        context_window_tokens,
        max_input_tokens,
        max_output_tokens,
        max_input_attachments,
        max_input_attachment_bytes,
        max_input_attachment_total_bytes,
    }
}

pub(in crate::provider) fn push_unique_model_id(
    ids: &mut Vec<String>,
    seen: &mut HashSet<String>,
    value: &Value,
) {
    let Some(id) = value.as_str().map(str::trim).filter(|id| !id.is_empty()) else {
        return;
    };
    let id = id.strip_prefix("models/").unwrap_or(id).to_string();
    if seen.insert(id.clone()) {
        ids.push(id);
    }
}

pub(in crate::provider) fn collect_antigravity_agent_model_ids(
    value: &Value,
    ids: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    match value {
        Value::Array(values) => {
            for value in values {
                collect_antigravity_agent_model_ids(value, ids, seen);
            }
        }
        Value::Object(object) => {
            if let Some(Value::Array(model_ids)) = object.get("modelIds") {
                for model_id in model_ids {
                    push_unique_model_id(ids, seen, model_id);
                }
            }
            for (key, value) in object {
                if key != "modelIds" {
                    collect_antigravity_agent_model_ids(value, ids, seen);
                }
            }
        }
        _ => {}
    }
}

pub(in crate::provider) fn antigravity_deprecated_model_ids(value: &Value) -> HashSet<String> {
    match value.get("deprecatedModelIds") {
        Some(Value::Array(ids)) => ids
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        Some(Value::Object(ids)) => ids.keys().cloned().collect(),
        _ => HashSet::new(),
    }
}

pub(in crate::provider) fn parse_antigravity_model_catalog(
    value: &Value,
) -> Result<Vec<DiscoveredProviderModel>, ProviderError> {
    let metadata = value
        .get("models")
        .and_then(Value::as_object)
        .ok_or("Antigravity model catalog is missing the models object")?;
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    if let Some(default_model) = value.get("defaultAgentModelId") {
        push_unique_model_id(&mut ids, &mut seen, default_model);
    }
    if let Some(agent_sorts) = value.get("agentModelSorts") {
        collect_antigravity_agent_model_ids(agent_sorts, &mut ids, &mut seen);
    }
    if ids.is_empty() {
        return Err(
            "Antigravity model catalog has no defaultAgentModelId or agentModelSorts modelIds"
                .into(),
        );
    }
    let deprecated = antigravity_deprecated_model_ids(value);
    ids.retain(|id| !deprecated.contains(id));
    if ids.is_empty() {
        return Err("Antigravity model catalog contains only deprecated Agent models".into());
    }
    Ok(ids
        .into_iter()
        .map(|id| DiscoveredProviderModel {
            profile: metadata
                .get(&id)
                .map(|row| discovered_model_profile(row, ModelProtocol::GeminiContent))
                .unwrap_or_default(),
            id,
        })
        .collect())
}

pub(in crate::provider) fn response_body_preview(text: String) -> String {
    const MAX_CHARS: usize = 2_000;
    if text.chars().count() <= MAX_CHARS {
        text
    } else {
        format!("{}…", text.chars().take(MAX_CHARS).collect::<String>())
    }
}

pub fn build_configured_client(
    app: &AppConfig,
    provider_override: Option<&str>,
    model_override: Option<&str>,
) -> Result<ConfiguredClient, ProviderError> {
    // Normal Runtime startup always uses the routed client, including legacy
    // `providers + llm` configurations. `EffectiveProviderCatalog` already
    // normalizes that compatibility input into Provider/Account/Route objects;
    // keeping a direct `ProtocolClient` here made first-run OAuth setup unable
    // to hot-apply the newly created route until the process restarted.
    // Explicit provider overrides remain direct because they are used by
    // one-shot operator probes and intentionally bypass the active route.
    if provider_override.is_none() {
        let alias = model_override.unwrap_or(&app.llm.model).trim().to_string();
        if alias.is_empty() {
            return Err("model alias must not be empty".into());
        }
        let client = routing::RoutedClient::new(app, alias)?;
        let binding = client.primary_binding()?;
        let protocol = match binding.protocol.as_str() {
            "openai-responses" => ModelProtocol::OpenaiResponses,
            "openai-chat" => ModelProtocol::OpenaiChat,
            "anthropic-messages" => ModelProtocol::AnthropicMessages,
            "gemini-content" => ModelProtocol::GeminiContent,
            value => return Err(format!("Model Route returned unknown protocol '{value}'").into()),
        };
        let selected = SelectedProvider {
            id: binding.provider_instance_id.clone(),
            protocol,
            base_url: binding.endpoint.clone(),
            model: binding.requested_alias.clone(),
        };
        return Ok((Arc::new(client), selected));
    }
    let provider_id = provider_override
        .map(str::to_string)
        .or_else(|| app.llm.provider.clone())
        .ok_or("no model Provider has been selected; run `morphz setup` first")?;
    let provider = app
        .providers
        .get(&provider_id)
        .ok_or_else(|| format!("Provider '{provider_id}' is not defined in user configuration"))?;
    if provider.base_url.trim().is_empty() {
        return Err(format!("Provider '{provider_id}' base_url must not be empty").into());
    }
    let model = model_override.unwrap_or(&app.llm.model).trim().to_string();
    if model.is_empty() {
        return Err("model name must not be empty".into());
    }
    let credential = resolve_provider_credential(app, provider)?;
    let client = ProtocolClient::new(provider, model.clone(), credential, &app.llm)?;
    let selected = SelectedProvider {
        id: provider_id,
        protocol: provider.protocol,
        base_url: provider.base_url.clone(),
        model,
    };
    Ok((Arc::new(client), selected))
}

pub(in crate::provider) fn resolve_provider_credential(
    app: &AppConfig,
    provider: &ProviderConfig,
) -> Result<Option<String>, ProviderError> {
    let Some(reference) = provider.credential.as_deref() else {
        return Ok(None);
    };
    let credential = app
        .credentials
        .get(reference)
        .ok_or_else(|| format!("Provider references nonexistent Credential '{reference}'"))?;
    resolve_credential(reference, credential)
}

pub(crate) fn resolve_credential(
    id: &str,
    credential: &CredentialConfig,
) -> Result<Option<String>, ProviderError> {
    match credential.source {
        CredentialSource::None => Ok(None),
        CredentialSource::Env => {
            let name = credential.name.as_deref().ok_or_else(|| {
                format!("Credential '{id}' is missing an environment variable name")
            })?;
            let value = std::env::var(name)
                .map_err(|_| format!("Credential '{id}' requires environment variable {name}"))?;
            if value.trim().is_empty() {
                Err(format!("environment variable {name} for Credential '{id}' is empty").into())
            } else {
                Ok(Some(value))
            }
        }
        CredentialSource::Keychain => {
            let account = credential.name.as_deref().unwrap_or(id);
            let service = credential.service.as_deref().unwrap_or("morphz");
            let value = keyring::Entry::new(service, account)?.get_password()?;
            if value.trim().is_empty() {
                Err(format!("Keychain value for Credential '{id}' is empty").into())
            } else {
                Ok(Some(value))
            }
        }
        CredentialSource::Command => resolve_command_credential(id, &credential.command),
    }
}

pub(in crate::provider) fn resolve_command_credential(
    id: &str,
    command: &[String],
) -> Result<Option<String>, ProviderError> {
    let executable = command
        .first()
        .ok_or_else(|| format!("command for Credential '{id}' is empty"))?;
    let mut child = Command::new(executable)
        .args(&command[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err(format!("Credential '{id}' Helper exited with status {status}").into());
            }
            let mut value = String::new();
            if let Some(mut stdout) = child.stdout.take() {
                stdout.read_to_string(&mut value)?;
            }
            let value = value.trim().to_string();
            if value.is_empty() {
                return Err(format!("Credential '{id}' Helper returned an empty value").into());
            }
            return Ok(Some(value));
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Credential '{id}' Helper did not finish within 5 seconds").into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

pub fn store_keychain_credential(
    service: &str,
    account: &str,
    secret: &str,
) -> Result<(), ProviderError> {
    if secret.is_empty() {
        return Err("refusing to write an empty credential to Keychain".into());
    }
    keyring::Entry::new(service, account)?.set_password(secret)?;
    Ok(())
}

pub fn delete_keychain_credential(service: &str, account: &str) -> Result<(), ProviderError> {
    keyring::Entry::new(service, account)?.delete_credential()?;
    Ok(())
}

pub fn builtin_provider_catalog() -> BTreeMap<String, ProviderConfig> {
    BTreeMap::from([
        (
            "openai".to_string(),
            ProviderConfig {
                protocol: ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                credential: Some("openai".to_string()),
                ..ProviderConfig::default()
            },
        ),
        (
            "anthropic".to_string(),
            ProviderConfig {
                protocol: ModelProtocol::AnthropicMessages,
                base_url: "https://api.anthropic.com/v1".to_string(),
                credential: Some("anthropic".to_string()),
                ..ProviderConfig::default()
            },
        ),
        (
            "gemini".to_string(),
            ProviderConfig {
                protocol: ModelProtocol::GeminiContent,
                base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
                credential: Some("gemini".to_string()),
                ..ProviderConfig::default()
            },
        ),
    ])
}
