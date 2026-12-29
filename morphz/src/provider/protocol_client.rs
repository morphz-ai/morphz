use super::*;

// A Codex health probe has one deadline across request attempts. Timing out
// while handling a known HTTP failure is not a first-byte timeout.
enum CodexProbePhase {
    Pending,
    ErrorBody(reqwest::StatusCode, Option<u64>),
    ThrottleBackoff(ModelFailure, tokio::time::Instant),
}

impl CodexProbePhase {
    fn timeout_failure(self) -> ModelFailure {
        match self {
            Self::Pending => ModelFailure::new(
                ModelFailureKind::FirstByteTimeout,
                "Codex health probe timed out",
            ),
            Self::ErrorBody(status, retry_after) => {
                http_model_failure(status, String::new(), retry_after)
            }
            Self::ThrottleBackoff(mut failure, started) => {
                let elapsed = started.elapsed().as_secs();
                failure.retry_after_secs = failure
                    .retry_after_secs
                    .map(|seconds| seconds.saturating_sub(elapsed));
                failure
            }
        }
    }
}

impl ProtocolClient {
    pub(crate) fn new(
        provider: &ProviderConfig,
        model: String,
        credential: Option<String>,
        llm: &LlmConfig,
    ) -> Result<Self, ProviderError> {
        Self::new_with_adapter(provider, "", model, credential, llm)
    }

    pub(crate) fn new_with_adapter(
        provider: &ProviderConfig,
        adapter: &str,
        model: String,
        credential: Option<String>,
        llm: &LlmConfig,
    ) -> Result<Self, ProviderError> {
        Self::new_with_adapter_and_context(
            provider,
            adapter,
            model,
            credential,
            llm,
            BTreeMap::new(),
        )
    }

    pub(crate) fn new_with_adapter_and_context(
        provider: &ProviderConfig,
        adapter: &str,
        model: String,
        credential: Option<String>,
        llm: &LlmConfig,
        request_context: BTreeMap<String, String>,
    ) -> Result<Self, ProviderError> {
        for (model, profile) in &provider.models {
            if profile
                .max_output_tokens
                .is_some_and(|limit| u32::try_from(limit).is_err())
            {
                return Err(format!(
                    "model '{model}' output allowance exceeds the request token-limit range"
                )
                .into());
            }
            if let Some(thinking) = &profile.anthropic_thinking {
                if provider.protocol != ModelProtocol::AnthropicMessages {
                    return Err(format!(
                        "model '{model}' declares anthropic_thinking on a non-Anthropic Provider"
                    )
                    .into());
                }
                validate_anthropic_thinking(
                    model,
                    thinking,
                    effective_model_output_tokens(llm.max_output_tokens, Some(profile)),
                    None,
                )?;
            }
        }
        let mut headers = HeaderMap::new();
        for (name, value) in &provider.headers {
            headers.insert(
                HeaderName::from_bytes(name.as_bytes())?,
                HeaderValue::from_str(value)?,
            );
        }
        for (name, variable) in &provider.env_headers {
            let value = std::env::var(variable).map_err(|_| {
                format!("Provider Header '{name}' requires environment variable {variable}")
            })?;
            headers.insert(
                HeaderName::from_bytes(name.as_bytes())?,
                HeaderValue::from_str(&value)?,
            );
        }
        if adapter == "google-antigravity" && !headers.contains_key(USER_AGENT) {
            headers.insert(
                USER_AGENT,
                HeaderValue::from_str(&antigravity_request_user_agent())?,
            );
        }
        let mut http_builder = crate::http_transport::client_builder_for_endpoint(
            crate::http_transport::HttpProxyScope::Provider,
            &provider.base_url,
        )
        .connect_timeout(Duration::from_secs(llm.connect_timeout_secs.max(1)));
        // Antigravity rejects or intermittently stalls HTTP/2 requests. This
        // is a physical-provider compatibility requirement, not a Gemini
        // protocol rule, so it is scoped to the adapter.
        if adapter == "google-antigravity" {
            http_builder = http_builder.http1_only();
        }
        let http = crate::http_transport::build_client(
            http_builder,
            crate::http_transport::HttpProxyScope::Provider,
        )?;
        Ok(Self {
            http,
            protocol: provider.protocol,
            adapter: adapter.to_string(),
            base_url: provider.base_url.trim_end_matches('/').to_string(),
            model: RwLock::new(model),
            credential,
            headers,
            request_context,
            max_retries: llm.max_retries.max(1),
            initial_backoff_secs: llm.initial_backoff_secs,
            stream_idle_timeout: Duration::from_secs(llm.stream_idle_timeout_secs.max(1)),
            first_byte_timeout: Duration::from_secs(llm.first_byte_timeout_secs.max(1)),
            max_output_tokens: llm.max_output_tokens,
            chat_token_limit_parameter: chat_token_limit::for_provider(provider),
            reasoning_effort: RwLock::new(llm.reasoning_effort),
            model_profiles: provider.models.clone(),
            usage_anchors: Mutex::new(HashMap::new()),
            prompt_cache_lineages: Mutex::new(PromptCacheLineageStore::default()),
            responses_work: Default::default(),
            prompt_cache_wire_audits: Mutex::new(PromptCacheWireAuditStore::default()),
        })
    }

    pub(in crate::provider) fn model_snapshot(&self) -> String {
        self.model
            .read()
            .map(|model| model.clone())
            .unwrap_or_default()
    }

    pub(in crate::provider) fn protocol_for_model(&self, _model: &str) -> ModelProtocol {
        self.protocol
    }

    pub(in crate::provider) fn request_reasoning_effort(
        &self,
        model: &str,
        reasoning_override: Option<Option<ReasoningEffort>>,
    ) -> Option<ReasoningEffort> {
        let reasoning_effort = reasoning_override.unwrap_or_else(|| {
            self.reasoning_effort
                .read()
                .map(|effort| *effort)
                .unwrap_or(None)
        });
        match reasoning_effort {
            Some(effort) => {
                normalize_reasoning_effort_for_model(self.adapter.as_str(), model, Some(effort))
            }
            None => default_reasoning_effort_for_model(
                self.adapter.as_str(),
                self.protocol_for_model(model),
                model,
                self.model_profiles.get(model),
            ),
        }
    }

    pub(in crate::provider) fn prepare_prompt_cache_messages(
        &self,
        model: &str,
        messages: Vec<Message>,
        tools: &[ToolDefinition],
        reasoning_override: Option<Option<ReasoningEffort>>,
        record_current_boundary: bool,
    ) -> Result<Vec<Message>, ProviderError> {
        if messages.iter().any(|message| {
            message.name.as_deref() == Some(PROVIDER_CONTINUATION_MESSAGE_NAME)
                && provider_continuation(message).is_none()
        }) {
            return Err(boxed_model_failure(ModelFailure::new(
                ModelFailureKind::InvalidModelOrRequest,
                "Provider continuation marker is malformed; refusing to expose opaque state as model text",
            )));
        }
        if self.model_profiles.get(model).is_some_and(|profile| {
            profile.context_window_tokens.is_some()
                && profile
                    .prompt_token_limit_for_request(self.max_output_tokens)
                    .is_none()
        }) {
            return Err(boxed_model_failure(ModelFailure::new(
                ModelFailureKind::InvalidModelOrRequest,
                "Configured output allowance leaves no input capacity in this model's context window",
            )));
        }
        let protocol = self.protocol_for_model(model);
        let effort = self.request_reasoning_effort(model, reasoning_override);
        let profile = self.model_profiles.get(model);
        if let Some(thinking) = profile.and_then(|profile| profile.anthropic_thinking.as_ref()) {
            validate_anthropic_thinking(
                model,
                thinking,
                effective_model_output_tokens(self.max_output_tokens, profile),
                effort,
            )?;
        }
        let capabilities = model_reasoning_efforts(
            &self.adapter,
            protocol,
            model,
            self.model_profiles.get(model),
        );
        if let Some(effort) = effort {
            let unsupported = capabilities
                .as_ref()
                .map_or(effort == ReasoningEffort::XHigh, |levels| {
                    !levels.contains(&effort)
                });
            if unsupported {
                return Err(boxed_model_failure(ModelFailure::new(
                    ModelFailureKind::InvalidModelOrRequest,
                    format!(
                        "reasoning effort '{}' is not declared supported by model '{model}'",
                        effort.as_str()
                    ),
                )));
            }
        }
        if protocol == ModelProtocol::GeminiContent {
            validate_gemini_native_parts(&messages)?;
        } else if protocol == ModelProtocol::AnthropicMessages {
            validate_anthropic_native_blocks(&messages)?;
        }
        let mut messages = if matches!(
            protocol,
            ModelProtocol::OpenaiChat | ModelProtocol::OpenaiResponses
        ) || (protocol == ModelProtocol::GeminiContent
            && messages
                .iter()
                .any(|m| m.name.as_deref() == Some(MODEL_ATTACHMENT_MESSAGE_NAME)))
        {
            normalize_tool_result_batches(messages)?
        } else {
            messages
        };
        let wire_mode = self.prompt_cache_wire_mode(model);
        let max_breakpoints = match protocol {
            ModelProtocol::OpenaiResponses => OPENAI_MAX_EXPLICIT_CACHE_BOUNDARIES,
            ModelProtocol::AnthropicMessages if wire_mode.plans_cache_boundaries() => {
                if self.adapter == "claude-code" {
                    claude_oauth::message_cache_slots(
                        model,
                        !anthropic_system_text(&messages).is_empty(),
                    )
                } else {
                    anthropic_message_cache_slots(&anthropic_system_text(&messages), tools)
                }
            }
            _ => return Ok(messages),
        };
        let Some(cohort_key) = prompt_cache_cohort_key(model, effort, wire_mode, &messages, tools)
        else {
            return Ok(messages);
        };

        for message in &mut messages {
            let Some(mut segmented) = segmented_model_text(message) else {
                continue;
            };
            segmented.prompt_cache_key = Some(cohort_key.clone());
            if wire_mode.plans_cache_boundaries() {
                if let Ok(mut lineages) = self.prompt_cache_lineages.lock() {
                    let tracked_cohorts_before = lineages.histories.len();
                    let history = lineages.history_mut(&cohort_key);
                    let history_before = history.len();
                    let candidate_count = incremental_cache_boundary_candidates(&segmented).len();
                    let planned =
                        plan_incremental_cache_boundaries(&mut segmented, history, max_breakpoints);
                    if record_current_boundary {
                        for current in planned {
                            history.retain(|prior| prior != &current);
                            history.push_front(current);
                        }
                        history.truncate(OPENAI_TRACKED_CACHE_BOUNDARIES);
                    }
                    let cohort_prefix = cohort_key.chars().take(16).collect::<String>();
                    let selected_boundaries = prompt_cache_boundary_diagnostics(&segmented);
                    tracing::info!(
                        model,
                        cache_cohort = %cohort_prefix,
                        tracked_cohorts_before,
                        history_before,
                        history_after = history.len(),
                        candidate_count,
                        selected_boundaries = %selected_boundaries,
                        record_current_boundary,
                        event_code = "provider.prompt_cache.plan",
                        wire_mode = ?wire_mode,
                        "Planned Prompt Cache content boundaries"
                    );
                } else {
                    let empty_history = VecDeque::new();
                    plan_incremental_cache_boundaries(
                        &mut segmented,
                        &empty_history,
                        max_breakpoints,
                    );
                }
            }
            message.content = serde_json::to_string(&segmented)?;
            break;
        }
        Ok(messages)
    }

    pub(in crate::provider) fn endpoint_for(
        &self,
        streaming: bool,
        model: &str,
    ) -> Result<String, ProviderError> {
        if self.adapter == "google-antigravity" {
            let configured_root = self
                .base_url
                .trim_end_matches('/')
                .trim_end_matches("/v1internal");
            // Older Morphz releases persisted the production control-plane
            // host as the inference endpoint. Treat both built-in host values
            // as one compatibility family so those accounts migrate to the
            // current daily inference endpoint without another OAuth login.
            let root = if configured_root == ANTIGRAVITY_DAILY_BASE_URL
                || configured_root == ANTIGRAVITY_PRODUCTION_BASE_URL
            {
                ANTIGRAVITY_DAILY_BASE_URL
            } else {
                configured_root
            };
            let method = if streaming {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            return Ok(format!("{root}/v1internal:{method}"));
        }
        let endpoint = match self.protocol_for_model(model) {
            ModelProtocol::OpenaiResponses => format!("{}/responses", self.base_url),
            ModelProtocol::OpenaiChat => format!("{}/chat/completions", self.base_url),
            ModelProtocol::AnthropicMessages if self.adapter == "claude-code" => {
                format!("{}/messages?beta=true", self.base_url)
            }
            ModelProtocol::AnthropicMessages => format!("{}/messages", self.base_url),
            ModelProtocol::GeminiContent => {
                let mut url = reqwest::Url::parse(&self.base_url)?;
                let method = if streaming {
                    "streamGenerateContent"
                } else {
                    "generateContent"
                };
                url.path_segments_mut()
                    .map_err(|_| "Gemini Provider base_url cannot be used as a hierarchical URL")?
                    .push("models")
                    .push(&format!("{model}:{method}"));
                if streaming {
                    url.query_pairs_mut().append_pair("alt", "sse");
                }
                url.to_string()
            }
        };
        Ok(endpoint)
    }

    fn input_policy(&self, model: &str) -> media::InputPolicy {
        media::InputPolicy::new(
            self.protocol_for_model(model),
            &self.base_url,
            model,
            self.model_profiles
                .get(model)
                .and_then(|p| p.input_modalities.as_deref()),
        )
    }

    pub(in crate::provider) fn native_request_for_model(
        &self,
        model: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
        reasoning_override: Option<Option<ReasoningEffort>>,
    ) -> Value {
        let reasoning_effort = self.request_reasoning_effort(model, reasoning_override);
        let max_output_tokens =
            effective_model_output_tokens(self.max_output_tokens, self.model_profiles.get(model));
        let mut request = build_request_with_prompt_cache(
            self.input_policy(model),
            model,
            max_output_tokens,
            reasoning_effort,
            messages,
            tools,
            self.prompt_cache_wire_mode(model),
        );
        if self.protocol_for_model(model) == ModelProtocol::AnthropicMessages {
            if let Some(thinking) = self
                .model_profiles
                .get(model)
                .and_then(|profile| profile.anthropic_thinking.as_ref())
            {
                request["thinking"] =
                    serde_json::to_value(thinking).expect("validated Anthropic thinking config");
            }
        }
        request
    }

    // A closed Mind and the retained pixels of a split Seed must keep
    // the same boundary on continuations. Only the *first* retirement
    // may also need its temporary receipt to establish that boundary.
    fn layout_seed_boundary(&self, messages: &[Message], request: &mut Value) -> Option<()> {
        use crate::llm::{MODEL_ATTACHMENT_MESSAGE_NAME, MODEL_RETIRED_SEED_NAME};
        let [system, snapshot, rest @ ..] = messages else {
            return None;
        };
        if system.role != "system" || !crate::llm::is_delta_envelope(snapshot) {
            return None;
        }
        let retired = snapshot.name.as_deref() == Some(MODEL_RETIRED_SEED_NAME);
        let image_count = rest
            .iter()
            .take_while(|m| m.name.as_deref() == Some(MODEL_ATTACHMENT_MESSAGE_NAME))
            .count();
        if !retired && image_count == 0 {
            return None;
        }
        let seed = crate::llm::segmented_model_text(snapshot)?;
        if !seed.mind_prefix || !seed.has_split_seed() {
            return None;
        }
        // Interleave splits immediately after the corresponding observation.
        // Only a fragment consisting exclusively of closed Seed parts can
        // precede retained Seed images. Never hoist a new Delta's pixels.
        if image_count > 0
            && seed
                .parts
                .iter()
                .any(|p| !p.cache_boundary_after || p.cache_boundary_candidate_after)
        {
            return None;
        }
        let key = request.get("prompt_cache_key")?.as_str()?;
        let [system, mind, history, suffix @ ..] = request.get("input")?.as_array()?.as_slice()
        else {
            return None;
        };
        let [head] = mind["content"].as_array()?.as_slice() else {
            return None;
        };
        let blocks = history["content"].as_array()?;
        if !matches!(system["role"].as_str(), Some("system" | "developer"))
            || mind["role"] != "user"
            || history["role"] != "user"
            || head["type"] != "input_text"
            || blocks.is_empty()
            || blocks.iter().any(|b| b["type"] != "input_text")
            || (blocks.len() == 1
                && head["text"].as_str()?.len() < blocks[0]["text"].as_str()?.len())
            || suffix.is_empty()
        {
            return None;
        }
        for image in suffix.get(..image_count)? {
            let mut parts = image["content"].as_array()?.as_slice();
            if image["role"] != "user" || parts.is_empty() {
                return None;
            }
            while let Some((part, tail)) = parts.split_first() {
                parts = if part["type"] == "input_image" {
                    tail
                } else if part["type"] == "input_text" && tail.first()?["type"] == "input_image" {
                    &tail[1..]
                } else {
                    return None;
                };
            }
        }
        let receipt_only = match &suffix[image_count..] {
            [tail] if retired && tail["role"] == "user" => {
                matches!(tail["content"].as_array()?.as_slice(), [receipt]
                    if receipt["type"] == "input_text" && receipt["text"].as_str()?
                        .starts_with("\n(current-response-annotations "))
            }
            _ => false,
        };
        // Consult only actual bounded wire history. Repeated dry counts
        // cannot prime the cache. Preserve every later status as its own item.
        let fold_receipt = receipt_only
            && {
                let system_digest = super::errors_and_cache::sha256_json(system);
                let digest = super::errors_and_cache::sha256_json(mind);
                !self.prompt_cache_wire_audits.lock().ok()?.histories.get(key)
                .is_some_and(|seen| seen.iter().any(|previous| {
                    matches!(previous.input_items.as_slice(), [sys, head, rest]
                        if sys.digest == system_digest && head.digest == digest && rest.kind == "user")
                }))
            };
        if image_count == 0 && !fold_receipt {
            return None;
        }
        let input = request.get_mut("input")?.as_array_mut()?;
        let mut content = Vec::new();
        for mut image in input.drain(3..3 + image_count) {
            content.append(image["content"].as_array_mut().expect("checked image"));
        }
        content.append(input[2]["content"].as_array_mut().expect("checked history"));
        if fold_receipt {
            content.append(input[3]["content"].as_array_mut().expect("checked receipt"));
            input.truncate(3);
        }
        input[2]["content"] = Value::Array(content);
        Some(())
    }

    pub(in crate::provider) fn record_prompt_cache_wire_audit(
        &self,
        model: &str,
        body: &Value,
    ) -> Option<PromptCacheWireAudit> {
        if self.protocol_for_model(model) != ModelProtocol::OpenaiResponses {
            return None;
        }
        let cohort_key = body.get("prompt_cache_key")?.as_str()?;
        let snapshot = prompt_cache_wire_snapshot(body)?;
        let audit = self
            .prompt_cache_wire_audits
            .lock()
            .ok()?
            .record(cohort_key, snapshot);
        tracing::info!(
            model,
            adapter = self.adapter.as_str(),
            cache_cohort = %audit.cohort_prefix,
            request_sequence = audit.sequence,
            request_digest = %audit.request_digest_prefix,
            request_properties_digest = %audit.request_properties_digest_prefix,
            input_item_count = audit.input_item_count,
            latest_implicit_boundary_items = ?audit.latest_implicit_boundary_items,
            latest_implicit_boundary_digest = ?audit.latest_implicit_boundary_digest_prefix,
            previous_sequence = ?audit.previous_sequence,
            previous_input_item_count = ?audit.previous_input_item_count,
            longest_common_input_items = audit.longest_common_input_items,
            previous_is_strict_prefix = audit.previous_is_strict_prefix,
            content_block_count = audit.content_block_count,
            previous_content_block_count = ?audit.previous_content_block_count,
            longest_common_content_blocks = audit.longest_common_content_blocks,
            previous_content_blocks_is_strict_prefix = audit.previous_content_blocks_is_strict_prefix,
            matched_prior_boundary_items = audit.matched_prior_boundary_items,
            matched_prior_boundary_sequence = ?audit.matched_prior_boundary_sequence,
            matched_prior_boundary_digest = ?audit.matched_prior_boundary_digest_prefix,
            input_item_fingerprints = %audit.input_item_fingerprints,
            content_block_fingerprints = %audit.content_block_fingerprints,
            event_code = "provider.prompt_cache.wire_audit",
            "Audited Prompt Cache wire-prefix identity without recording model-visible content"
        );
        Some(audit)
    }

    pub(in crate::provider) fn log_prompt_cache_wire_outcome(
        &self,
        model: &str,
        audit: &PromptCacheWireAudit,
        usage: &ModelUsage,
    ) {
        tracing::info!(
            model,
            adapter = self.adapter.as_str(),
            cache_cohort = %audit.cohort_prefix,
            request_sequence = audit.sequence,
            request_digest = %audit.request_digest_prefix,
            matched_prior_boundary_items = audit.matched_prior_boundary_items,
            matched_prior_boundary_sequence = ?audit.matched_prior_boundary_sequence,
            longest_common_content_blocks = audit.longest_common_content_blocks,
            previous_content_blocks_is_strict_prefix = audit.previous_content_blocks_is_strict_prefix,
            input_tokens = ?usage.input_tokens,
            uncached_input_tokens = ?usage.uncached_input_tokens,
            cached_input_tokens = ?usage.cached_input_tokens,
            cache_write_input_tokens = ?usage.cache_write_input_tokens,
            event_code = "provider.prompt_cache.wire_outcome",
            "Correlated Prompt Cache wire-prefix evidence with Provider-reported usage"
        );
    }

    pub(in crate::provider) fn prompt_cache_wire_mode(&self, model: &str) -> PromptCacheWireMode {
        let strategy = self
            .model_profiles
            .get(model)
            .map(|profile| profile.prompt_cache_strategy)
            .unwrap_or_default();
        let protocol = self.protocol_for_model(model);
        if protocol == ModelProtocol::AnthropicMessages {
            // Keep native cache_control on the official endpoint and Claude
            // Code. Compatible gateways require explicit support for it.
            let native =
                self.adapter == "claude-code" || self.base_url == "https://api.anthropic.com/v1";
            return match strategy {
                PromptCacheStrategy::ExplicitContentBoundaries => {
                    PromptCacheWireMode::ExplicitContentBoundaries
                }
                PromptCacheStrategy::Delta | PromptCacheStrategy::Full if native => {
                    PromptCacheWireMode::ExplicitContentBoundaries
                }
                PromptCacheStrategy::ImplicitMessageBoundaries if self.adapter == "claude-code" => {
                    PromptCacheWireMode::ExplicitContentBoundaries
                }
                PromptCacheStrategy::Delta | PromptCacheStrategy::ImplicitContentBoundaries => {
                    PromptCacheWireMode::ImplicitContentBoundaries
                }
                _ => PromptCacheWireMode::ImplicitText,
            };
        }
        if strategy == PromptCacheStrategy::Delta {
            return PromptCacheWireMode::ImplicitContentBoundaries;
        }
        if protocol != ModelProtocol::OpenaiResponses {
            return PromptCacheWireMode::ImplicitText;
        }
        match strategy {
            PromptCacheStrategy::ImplicitMessageBoundaries => {
                PromptCacheWireMode::ImplicitMessageBoundaries
            }
            PromptCacheStrategy::ExplicitContentBoundaries if self.adapter != "openai-codex" => {
                PromptCacheWireMode::ExplicitContentBoundaries
            }
            PromptCacheStrategy::ExplicitContentBoundaries
            | PromptCacheStrategy::ImplicitContentBoundaries => {
                PromptCacheWireMode::ImplicitContentBoundaries
            }
            _ => PromptCacheWireMode::ImplicitText,
        }
    }

    pub(in crate::provider) fn request_for_model(
        &self,
        model: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Value {
        let native = self.native_request_for_model(model, messages, tools, None);
        self.adapt_prompt_request(model, native, messages, tools)
    }

    fn adapt_prompt_request(
        &self,
        model: &str,
        native: Value,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Value {
        // Compare the same representation that the wire audit records.
        // Codex changes the system item's role to developer.
        let mut request = self.adapt_request(model, native, tools);
        if self.protocol_for_model(model) == ModelProtocol::OpenaiResponses
            && self.prompt_cache_wire_mode(model) == PromptCacheWireMode::ImplicitContentBoundaries
        {
            self.layout_seed_boundary(messages, &mut request);
        }
        request
    }

    pub(in crate::provider) fn adapt_request(
        &self,
        model: &str,
        request: Value,
        tools: &[ToolDefinition],
    ) -> Value {
        let request = chat_token_limit::adapt(
            request,
            self.protocol_for_model(model),
            self.chat_token_limit_parameter,
        );
        let request = if self.protocol_for_model(model) == ModelProtocol::GeminiContent {
            let dialect = if self.adapter == "google-antigravity" {
                gemini_schema::GeminiToolSchemaDialect::Antigravity
            } else {
                gemini_schema::GeminiToolSchemaDialect::PublicApi
            };
            let request = normalize_gemini_function_history(
                request,
                self.adapter == "google-antigravity"
                    && model.to_ascii_lowercase().contains("gemini"),
            );
            gemini_schema::project_request_tool_schemas(request, dialect)
        } else {
            request
        };
        if self.adapter == "openai-codex" {
            return adapt_codex_request(request);
        }
        if self.adapter == "claude-code" {
            return claude_oauth::adapt_request(model, &self.request_context, tools, request).0;
        }
        if self.adapter != "google-antigravity" {
            return request;
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        request.to_string().hash(&mut hasher);
        let session_id = format!("-{}", hasher.finish() & i64::MAX as u64);
        let request_nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let mut nested = request;
        if let Some(object) = nested.as_object_mut() {
            object.remove("safetySettings");
            object.insert("sessionId".to_string(), json!(session_id));
        }
        let mut envelope = json!({
            "model": model,
            "userAgent": "antigravity",
            "requestType": "agent",
            "requestId": format!("agent-{request_nonce:x}"),
            "request": nested,
        });
        if let Some(project) = self
            .request_context
            .get("project_id")
            .filter(|value| !value.trim().is_empty())
        {
            envelope["project"] = json!(project);
        }
        envelope
    }

    pub(in crate::provider) fn normalize_response(&self, event: Value) -> Value {
        if self.adapter == "google-antigravity" {
            event.get("response").cloned().unwrap_or(event)
        } else {
            event
        }
    }

    pub(in crate::provider) fn authorize(
        &self,
        protocol: ModelProtocol,
        mut request: reqwest::RequestBuilder,
    ) -> reqwest::RequestBuilder {
        request = request.headers(self.headers.clone());
        if let Some(secret) = &self.credential {
            request = match protocol {
                ModelProtocol::OpenaiResponses | ModelProtocol::OpenaiChat => {
                    request.bearer_auth(secret)
                }
                ModelProtocol::AnthropicMessages => request
                    .header("x-api-key", secret)
                    .header("anthropic-version", "2023-06-01"),
                ModelProtocol::GeminiContent => request.header("x-goog-api-key", secret),
            };
        } else if protocol == ModelProtocol::AnthropicMessages {
            request = request.header("anthropic-version", "2023-06-01");
        }
        request
    }

    pub(in crate::provider) fn authorize_request(
        &self,
        protocol: ModelProtocol,
        request: reqwest::RequestBuilder,
        body: &Value,
    ) -> reqwest::RequestBuilder {
        let mut request = self.authorize(protocol, request);
        if self.adapter == "claude-code" && protocol == ModelProtocol::AnthropicMessages {
            request = request
                .header("anthropic-beta", claude_oauth::betas(body))
                .header("x-client-request-id", claude_oauth::fresh_request_id())
                .header("x-claude-code-request-class", "main")
                .header("x-claude-code-prompt-id", claude_oauth::fresh_request_id())
                .header("x-claude-code-sandy-plover", "[]");
            if let Some(session_id) = claude_oauth::session_id(body) {
                request = request.header("x-claude-code-session-id", session_id);
            }
        }
        if self.adapter == "openai-codex" && protocol == ModelProtocol::OpenaiResponses {
            // The subscription endpoint uses a separate session hint. Reuse
            // the opaque, finalized cache key without sending a local ID.
            if self.base_url == auth::CODEX_SUBSCRIPTION_ENDPOINT
                && !self.headers.contains_key("session-id")
                && !self.headers.contains_key("session_id")
            {
                if let Some(session) = body
                    .get("prompt_cache_key")
                    .and_then(Value::as_str)
                    .filter(|key| !key.trim().is_empty())
                    .and_then(|key| HeaderValue::from_str(key).ok())
                {
                    request = request.header("Session-Id", session);
                }
            }
            if let Some(model) = body
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let mut hint = format!("model={model}");
                if let Some(tier) = body
                    .get("service_tier")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    hint.push_str(";tier=");
                    hint.push_str(tier);
                }
                request = request.header("X-Codex-Routing-Hint", hint);
            }
        }
        request
    }

    pub(in crate::provider) fn finalize_request_body(
        &self,
        body: Value,
    ) -> Result<Value, ProviderError> {
        if self.adapter == "claude-code" {
            return claude_oauth::finalize_body(body).map_err(Into::into);
        }
        Ok(body)
    }

    pub(in crate::provider) fn claude_tool_aliases(
        &self,
        tools: &[ToolDefinition],
    ) -> Option<claude_oauth::ClaudeOAuthToolAliases> {
        (self.adapter == "claude-code").then(|| {
            let device_id = self
                .request_context
                .get("device_id")
                .map(String::as_str)
                .unwrap_or_default();
            claude_oauth::ClaudeOAuthToolAliases::for_tools(tools, device_id)
        })
    }

    pub(in crate::provider) async fn send(
        &self,
        model: &str,
        body: &Value,
    ) -> Result<Value, ProviderError> {
        let protocol = self.protocol_for_model(model);
        let endpoint = self.endpoint_for(false, model)?;
        let body = self.finalize_request_body(body.clone())?;
        let mut attempt = 0;
        let mut backoff = Duration::from_secs(self.initial_backoff_secs);
        loop {
            attempt += 1;
            let mut retry_after = None;
            let request = self.authorize_request(protocol, self.http.post(&endpoint), &body);
            crate::orchestrator::context::cognitive_version::sealed::observe_wire(&body);
            let send_result =
                match tokio::time::timeout(self.stream_idle_timeout, request.json(&body).send())
                    .await
                {
                    Ok(Ok(response)) => Ok(response),
                    Ok(Err(error)) => Err(request_model_failure(error)),
                    Err(_) => Err(ModelFailure::new(
                        ModelFailureKind::StreamIdleTimeout,
                        format!(
                            "{} Provider exceeded the {}-second idle timeout while waiting for response headers",
                            protocol.as_str(),
                            self.stream_idle_timeout.as_secs()
                        ),
                    )),
                };
            let delay = match send_result {
                Ok(response) => {
                    let status = response.status();
                    if status.is_success() {
                        let body = match tokio::time::timeout(
                            self.stream_idle_timeout,
                            response.json(),
                        )
                        .await
                        {
                            Ok(Ok(body)) => body,
                            Ok(Err(error)) => {
                                return Err(boxed_model_failure(request_model_failure(error)));
                            }
                            Err(_) => {
                                return Err(boxed_model_failure(ModelFailure::new(
                                        ModelFailureKind::StreamIdleTimeout,
                                        format!(
                                            "{} Provider response body did not complete within {} seconds",
                                            protocol.as_str(),
                                            self.stream_idle_timeout.as_secs()
                                        ),
                                    )));
                            }
                        };
                        return Ok(body);
                    }
                    retry_after = retry_after_seconds(response.headers());
                    let text = tokio::time::timeout(self.stream_idle_timeout, response.text())
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .unwrap_or_default();
                    let failure = http_model_failure(status, text, retry_after);
                    let retryable = failure.kind.is_provider_transient();
                    if !retryable || attempt >= self.max_retries {
                        return Err(boxed_model_failure(failure));
                    }
                    let Some(delay) = provider_retry_delay(backoff, retry_after, attempt) else {
                        tracing::warn!(
                            protocol = protocol.as_str(),
                            %status,
                            retry_after_secs = retry_after,
                            event_code = "provider.request.retry_deferred",
                            "Provider Retry-After exceeds the local retry window; returning failure to Runtime recovery"
                        );
                        return Err(boxed_model_failure(failure));
                    };
                    tracing::warn!(
                        protocol = protocol.as_str(),
                        %status,
                        failure_kind = failure.kind.as_str(),
                        attempt,
                        max = self.max_retries,
                        event_code = "provider.request.retrying_status",
                        "Provider request failed; preparing to retry"
                    );
                    delay
                }
                Err(failure)
                    if failure.kind.is_provider_transient() && attempt < self.max_retries =>
                {
                    tracing::warn!(
                        protocol = protocol.as_str(),
                        error = %failure,
                        failure_kind = failure.kind.as_str(),
                        attempt,
                        max = self.max_retries,
                        event_code = "provider.request.retrying_network",
                        "Provider network error; preparing to retry"
                    );
                    provider_retry_delay(backoff, None, attempt)
                        .expect("no Retry-After cannot defer local retry")
                }
                Err(failure) => return Err(boxed_model_failure(failure)),
            };
            tracing::debug!(
                protocol = protocol.as_str(),
                attempt,
                delay_ms = delay.as_millis(),
                retry_after_secs = retry_after,
                event_code = "provider.request.local_backoff",
                "Applying local Provider request retry backoff"
            );
            tokio::time::sleep(delay).await;
            backoff = backoff.saturating_mul(2);
        }
    }

    pub(in crate::provider) async fn send_stream(
        &self,
        model: &str,
        body: &Value,
        measurement: Option<&PromptTokenCount>,
        stream: &ModelStreamSender,
        claude_aliases: Option<&claude_oauth::ClaudeOAuthToolAliases>,
    ) -> Result<Response, ProviderError> {
        self.send_stream_with_probe(model, body, measurement, stream, claude_aliases, None, None)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_stream_with_probe(
        &self,
        model: &str,
        body: &Value,
        measurement: Option<&PromptTokenCount>,
        stream: &ModelStreamSender,
        claude_aliases: Option<&claude_oauth::ClaudeOAuthToolAliases>,
        mut probe: Option<&mut CodexProbePhase>,
        binding: Option<&ModelAttemptBinding>,
    ) -> Result<Response, ProviderError> {
        let protocol = self.protocol_for_model(model);
        let endpoint = self.endpoint_for(true, model)?;
        let mut streaming_body = body.clone();
        if protocol != ModelProtocol::GeminiContent {
            streaming_body["stream"] = Value::Bool(true);
        }
        if protocol == ModelProtocol::OpenaiChat {
            streaming_body["stream_options"] = json!({"include_usage": true});
        }
        streaming_body = self.finalize_request_body(streaming_body)?;
        let work = binding
            .filter(|_| protocol == ModelProtocol::OpenaiResponses)
            .and_then(|binding| {
                self.responses_work
                    .prepare(binding, &mut streaming_body, measurement)
            });
        let prompt_cache_wire_audit = self.record_prompt_cache_wire_audit(model, &streaming_body);

        // Retrying is safe until a successful response is accepted and stream
        // events begin. Once any event has been consumed we must not replay the
        // request, because that could duplicate model output or tool calls.
        let mut attempt = 0;
        let mut backoff = Duration::from_secs(self.initial_backoff_secs);
        let response = loop {
            attempt += 1;
            // Once the next physical request begins, its outcome alone
            // determines probe health, not the preceding attempt's headers.
            if let Some(phase) = probe.as_deref_mut() {
                *phase = CodexProbePhase::Pending;
            }
            let mut retry_after = None;
            let request =
                self.authorize_request(protocol, self.http.post(&endpoint), &streaming_body);
            crate::orchestrator::context::cognitive_version::sealed::observe_wire(&streaming_body);
            let send_result = match tokio::time::timeout(
                self.first_byte_timeout,
                request.json(&streaming_body).send(),
            )
            .await
            {
                Ok(Ok(response)) => Ok(response),
                Ok(Err(error)) => Err(request_model_failure(error)),
                Err(_) => Err(ModelFailure::new(
                    ModelFailureKind::FirstByteTimeout,
                    format!(
                        "{} Provider first byte timeout: waited more than {} seconds for HTTP response headers",
                        protocol.as_str(),
                        self.first_byte_timeout.as_secs()
                    ),
                )),
            };
            let delay = match send_result {
                Ok(response) if response.status().is_success() => break response,
                Ok(response) => {
                    let status = response.status();
                    retry_after = retry_after_seconds(response.headers());
                    if let Some(phase) = probe.as_deref_mut() {
                        *phase = CodexProbePhase::ErrorBody(status, retry_after);
                    }
                    let text = tokio::time::timeout(self.stream_idle_timeout, response.text())
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .unwrap_or_default();
                    let failure = http_model_failure(status, text, retry_after);
                    let retryable = failure.kind.is_provider_transient();
                    if !retryable || attempt >= self.max_retries {
                        return Err(boxed_model_failure(failure));
                    }
                    let Some(delay) = provider_retry_delay(backoff, retry_after, attempt) else {
                        tracing::warn!(
                            protocol = protocol.as_str(),
                            %status,
                            retry_after_secs = retry_after,
                            event_code = "provider.stream_open.retry_deferred",
                            "Provider Retry-After exceeds the local retry window; returning failure to Runtime recovery"
                        );
                        return Err(boxed_model_failure(failure));
                    };
                    tracing::warn!(
                        protocol = protocol.as_str(),
                        %status,
                        failure_kind = failure.kind.as_str(),
                        attempt,
                        max = self.max_retries,
                        event_code = "provider.stream_open.retrying_status",
                        "Provider stream establishment failed; preparing to retry"
                    );
                    if let Some(phase) = probe.as_deref_mut() {
                        *phase = if failure.kind == ModelFailureKind::RateLimited {
                            CodexProbePhase::ThrottleBackoff(failure, tokio::time::Instant::now())
                        } else {
                            CodexProbePhase::Pending
                        };
                    }
                    delay
                }
                Err(failure)
                    if failure.kind.is_provider_transient() && attempt < self.max_retries =>
                {
                    tracing::warn!(
                        protocol = protocol.as_str(),
                        error = %failure,
                        failure_kind = failure.kind.as_str(),
                        attempt,
                        max = self.max_retries,
                        event_code = "provider.stream_open.retrying_network",
                        "Provider stream establishment encountered a network error; preparing to retry"
                    );
                    provider_retry_delay(backoff, None, attempt)
                        .expect("no Retry-After cannot defer local retry")
                }
                Err(failure) => return Err(boxed_model_failure(failure)),
            };
            tracing::debug!(
                protocol = protocol.as_str(),
                attempt,
                delay_ms = delay.as_millis(),
                retry_after_secs = retry_after,
                event_code = "provider.stream_open.local_backoff",
                "Applying local Provider stream-establishment retry backoff"
            );
            tokio::time::sleep(delay).await;
            backoff = backoff.saturating_mul(2);
        };

        let mut accumulator = StreamAccumulator {
            work_output: work.as_ref().map(|_| Default::default()),
            ..Default::default()
        };
        let mut bytes = response.bytes_stream();
        let mut pending = Vec::new();
        let mut received_body_bytes = false;
        loop {
            let timeout = if received_body_bytes {
                self.stream_idle_timeout
            } else {
                self.first_byte_timeout
            };
            let chunk = tokio::time::timeout(timeout, bytes.next())
                .await
                .map_err(|_| -> ProviderError {
                    let (kind, message) = if received_body_bytes {
                        (
                            ModelFailureKind::StreamStalled,
                            format!(
                                "{} Provider stream stalled: no additional response body bytes arrived for {} seconds",
                                protocol.as_str(),
                                timeout.as_secs()
                            ),
                        )
                    } else {
                        (
                            ModelFailureKind::FirstByteTimeout,
                            format!(
                                "{} Provider first byte timeout: no response body bytes arrived within {} seconds after HTTP response headers",
                                protocol.as_str(),
                                timeout.as_secs()
                            ),
                        )
                    };
                    boxed_model_failure(ModelFailure::new(
                        kind,
                        message,
                    ))
                })?;
            let Some(chunk) = chunk else {
                break;
            };
            let chunk = chunk.map_err(|error| boxed_model_failure(request_model_failure(error)))?;
            if !chunk.is_empty() {
                received_body_bytes = true;
                // Several SSE frames can arrive in one read. Parsing them is
                // not evidence of distinct token arrival times.
                accumulator.chunk_at_ms = Some(chrono::Utc::now().timestamp_millis());
            }
            pending.extend_from_slice(&chunk);
            while let Some((frame, consumed)) = take_sse_frame(&pending) {
                pending.drain(..consumed);
                self.apply_sse_frame(protocol, &frame, &mut accumulator, stream, claude_aliases)?;
            }
        }
        if !pending.is_empty() {
            self.apply_sse_frame(protocol, &pending, &mut accumulator, stream, claude_aliases)?;
        }
        let actual_prompt_tokens = accumulator.prompt_tokens;
        let actual_usage = accumulator.usage.clone();
        let output = accumulator.work_output.take();
        let response = accumulator.finish(stream)?;
        let usage = measurement
            .zip(actual_prompt_tokens)
            .and_then(|(count, tokens)| {
                self.observe_completion_usage(protocol, model, body, count, tokens)
            });
        if let (Some(work), Some(output)) = (work, output) {
            self.responses_work.complete(work, output, &response, usage);
        }
        if let Some(audit) = prompt_cache_wire_audit.as_ref() {
            self.log_prompt_cache_wire_outcome(model, audit, &actual_usage);
        }
        Ok(response)
    }

    pub(in crate::provider) fn apply_sse_frame(
        &self,
        protocol: ModelProtocol,
        frame: &[u8],
        accumulator: &mut StreamAccumulator,
        stream: &ModelStreamSender,
        claude_aliases: Option<&claude_oauth::ClaudeOAuthToolAliases>,
    ) -> Result<(), ProviderError> {
        let frame = parse_sse_frame(frame)?;
        if frame.event.as_deref() == Some("error") {
            if protocol == ModelProtocol::OpenaiResponses
                && frame
                    .data
                    .as_deref()
                    .and_then(|data| serde_json::from_str::<Value>(data).ok())
                    .is_some_and(|event| accumulator.accept_reasoning_only_missing_terminal(&event))
            {
                return Ok(());
            }
            return Err(provider_stream_error(
                protocol,
                frame.data.as_deref().unwrap_or("<empty SSE error event>"),
            ));
        }
        let Some(data) = frame.data else {
            return Ok(());
        };
        if data == "[DONE]" {
            if accumulator.terminal {
                return Ok(());
            }
            if protocol == ModelProtocol::OpenaiChat {
                accumulator.terminal = true;
                return Ok(());
            }
            return Err(provider_protocol_failure(
                protocol,
                "received [DONE] before the native protocol terminal event",
            ));
        }
        let mut event: Value = serde_json::from_str(&data).map_err(|error| {
            provider_protocol_failure(protocol, format!("SSE event is not valid JSON: {error}"))
        })?;
        if let Some(aliases) = claude_aliases {
            aliases.restore_event(&mut event);
        }
        accumulator.apply(protocol, self.normalize_response(event), stream)
    }

    pub(in crate::provider) fn observe_completion_usage(
        &self,
        protocol: ModelProtocol,
        model: &str,
        body: &Value,
        measurement: &PromptTokenCount,
        actual_prompt_tokens: u64,
    ) -> Option<responses_work::WorkUsage> {
        let (Some(calibration_key), Some(calibration_shape)) =
            (measurement.calibration_key, measurement.calibration_shape)
        else {
            return None;
        };
        if measurement.accuracy == PromptTokenAccuracy::Exact || actual_prompt_tokens == 0 {
            return None;
        }
        let (base_estimate_tokens, actual_shape) = estimate_and_shape(protocol, model, body);
        if calibration_shape != actual_shape {
            return None;
        }
        let actual_prompt_tokens = usize::try_from(actual_prompt_tokens).unwrap_or(usize::MAX);
        let anchor = PromptUsageAnchor {
            base_estimate_tokens,
            actual_prompt_tokens,
        };
        self.usage_anchors
            .lock()
            .ok()?
            .insert(calibration_key, anchor);
        tracing::info!(
            protocol = protocol.as_str(),
            model,
            predicted_prompt_tokens = measurement.tokens,
            actual_prompt_tokens,
            base_estimate_tokens,
            absolute_error = measurement.tokens.abs_diff(actual_prompt_tokens),
            event_code = "provider.prompt_calibration.usage_recorded",
            "Recorded completion usage in the Prompt-token calibrator"
        );
        Some(responses_work::WorkUsage {
            key: calibration_key,
            shape: calibration_shape,
            anchor,
        })
    }

    pub(in crate::provider) fn antigravity_catalog_base_urls(&self) -> Vec<String> {
        let configured = self
            .base_url
            .trim_end_matches('/')
            .trim_end_matches("/v1internal")
            .to_string();
        if configured == ANTIGRAVITY_DAILY_BASE_URL || configured == ANTIGRAVITY_PRODUCTION_BASE_URL
        {
            vec![
                ANTIGRAVITY_DAILY_BASE_URL.to_string(),
                ANTIGRAVITY_PRODUCTION_BASE_URL.to_string(),
            ]
        } else {
            vec![configured]
        }
    }

    pub(in crate::provider) async fn list_antigravity_model_catalog(
        &self,
    ) -> Result<Vec<DiscoveredProviderModel>, ProviderError> {
        let mut failures = Vec::new();
        for base_url in self.antigravity_catalog_base_urls() {
            let endpoint = format!(
                "{}/v1internal:fetchAvailableModels",
                base_url.trim_end_matches('/')
            );
            let response = match tokio::time::timeout(
                self.stream_idle_timeout,
                self.authorize(
                    self.protocol,
                    self.http.post(&endpoint).json(&serde_json::json!({})),
                )
                .send(),
            )
            .await
            {
                Err(_) => {
                    failures.push(format!(
                        "{endpoint} exceeded {} seconds",
                        self.stream_idle_timeout.as_secs()
                    ));
                    continue;
                }
                Ok(Err(error)) => {
                    failures.push(format!("{endpoint}: {error}"));
                    continue;
                }
                Ok(Ok(response)) => response,
            };
            let status = response.status();
            if !status.is_success() {
                let text = response_body_preview(response.text().await.unwrap_or_default());
                failures.push(format!("{endpoint} returned HTTP {status}: {text}"));
                continue;
            }
            let value = match response.json::<Value>().await {
                Ok(value) => value,
                Err(error) => {
                    failures.push(format!("{endpoint} returned invalid JSON: {error}"));
                    continue;
                }
            };
            match parse_antigravity_model_catalog(&value) {
                Ok(models) => return Ok(models),
                Err(error) => failures.push(format!("{endpoint}: {error}")),
            }
        }
        Err(format!(
            "Antigravity model catalog discovery failed: {}",
            failures.join("; ")
        )
        .into())
    }

    pub(crate) async fn list_model_catalog(
        &self,
    ) -> Result<Vec<DiscoveredProviderModel>, ProviderError> {
        if self.adapter == "google-antigravity" {
            return self.list_antigravity_model_catalog().await;
        }
        let mut endpoint = reqwest::Url::parse(&format!("{}/models", self.base_url))?;
        if self.adapter == "openai-codex" {
            let client_version = codex_client_version();
            endpoint
                .query_pairs_mut()
                .append_pair("client_version", client_version.trim());
        }
        let response = tokio::time::timeout(
            self.stream_idle_timeout,
            self.authorize(self.protocol, self.http.get(endpoint))
                .send(),
        )
        .await
        .map_err(|_| {
            format!(
                "{} model catalog response exceeded {} seconds",
                self.protocol.as_str(),
                self.stream_idle_timeout.as_secs()
            )
        })??;
        let status = response.status();
        if !status.is_success() {
            let text = response_body_preview(response.text().await.unwrap_or_default());
            return Err(format!(
                "{} model catalog returned HTTP {}: {}",
                self.protocol.as_str(),
                status,
                text
            )
            .into());
        }
        let value: Value = response.json().await?;
        let rows = value
            .get("data")
            .or_else(|| value.get("models"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                format!(
                    "{} model catalog is missing the data/models array",
                    self.protocol.as_str()
                )
            })?;
        let mut models = rows
            .iter()
            .filter_map(|row| {
                let id = row
                    .get("id")
                    .or_else(|| row.get("name"))
                    .or_else(|| row.get("slug"))
                    .and_then(Value::as_str)?;
                Some(DiscoveredProviderModel {
                    id: id.strip_prefix("models/").unwrap_or(id).to_string(),
                    profile: discovered_model_profile(row, self.protocol),
                })
            })
            .collect::<Vec<_>>();
        if self.adapter == "openai-codex" {
            let mut seen = HashSet::new();
            models.retain(|model| seen.insert(model.id.clone()));
        } else {
            models.sort_by(|left, right| left.id.cmp(&right.id));
            models.dedup_by(|left, right| left.id == right.id);
        }
        Ok(models)
    }

    pub async fn list_models(&self) -> Result<Vec<String>, ProviderError> {
        Ok(self
            .list_model_catalog()
            .await?
            .into_iter()
            .map(|model| model.id)
            .collect())
    }
}

#[derive(Debug, Clone)]
pub(in crate::provider) struct GeminiFunctionRef {
    pub(in crate::provider) id: Option<String>,
    pub(in crate::provider) name: String,
}

pub(in crate::provider) fn gemini_function_ref(
    part: &Value,
    field: &str,
) -> Option<GeminiFunctionRef> {
    gemini_function_object_ref(part.get(field)?)
}

pub(in crate::provider) fn gemini_function_object_ref(
    function: &Value,
) -> Option<GeminiFunctionRef> {
    let function = function.as_object()?;
    let name = function.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    Some(GeminiFunctionRef {
        id: function
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string),
        name: name.to_string(),
    })
}

pub(in crate::provider) fn gemini_call_matches_response(
    call: &GeminiFunctionRef,
    response: &Value,
) -> bool {
    let Some(response) = gemini_function_ref(response, "functionResponse") else {
        return false;
    };
    match call.id.as_deref() {
        Some(id) => response.id.as_deref() == Some(id),
        None => response.name == call.name,
    }
}

/// Keep each Gemini function response group in the Provider-authored call
/// order. Antigravity consumes Gemini-shaped JSON but adds two endpoint-local
/// rules: its native client sends a pure response turn with `role=model` and
/// requires a leading user turn when compacted history starts with model
/// content. Public Gemini keeps the standard `role=user` response turn.
pub(in crate::provider) fn normalize_gemini_function_history(
    mut request: Value,
    antigravity: bool,
) -> Value {
    let Some(contents) = request.get_mut("contents").and_then(Value::as_array_mut) else {
        return request;
    };
    if antigravity
        && contents
            .first()
            .and_then(|content| content.get("role"))
            .and_then(Value::as_str)
            == Some("model")
    {
        contents.insert(0, json!({"role": "user", "parts": [{"text": ""}]}));
    }

    let mut pending_calls = Vec::<GeminiFunctionRef>::new();
    for content in contents {
        let Some(parts) = content.get_mut("parts").and_then(Value::as_array_mut) else {
            pending_calls.clear();
            continue;
        };
        let calls = parts
            .iter()
            .filter_map(|part| gemini_function_ref(part, "functionCall"))
            .collect::<Vec<_>>();
        let response_count = parts
            .iter()
            .filter(|part| part.get("functionResponse").is_some())
            .count();
        let has_other_parts = parts.iter().any(|part| {
            part.get("functionCall").is_none() && part.get("functionResponse").is_none()
        });

        if !calls.is_empty() {
            pending_calls = if response_count == 0 {
                calls
            } else {
                Vec::new()
            };
            continue;
        }
        if response_count == 0 {
            if has_other_parts {
                pending_calls.clear();
            }
            continue;
        }

        let old_parts = std::mem::take(parts);
        let (mut responses, other_parts): (Vec<_>, Vec<_>) = old_parts
            .into_iter()
            .partition(|part| part.get("functionResponse").is_some());
        if !pending_calls.is_empty() {
            let mut ordered = Vec::with_capacity(responses.len() + other_parts.len());
            for call in &pending_calls {
                if let Some(index) = responses
                    .iter()
                    .position(|response| gemini_call_matches_response(call, response))
                {
                    ordered.push(responses.remove(index));
                }
            }
            ordered.append(&mut responses);
            ordered.extend(other_parts);
            *parts = ordered;
        } else {
            responses.extend(other_parts);
            *parts = responses;
        }
        pending_calls.clear();
        if antigravity && !has_other_parts {
            content["role"] = json!("model");
        }
    }
    request
}

pub async fn list_provider_models(
    app: &AppConfig,
    provider_id: &str,
) -> Result<Vec<String>, ProviderError> {
    let provider = app
        .providers
        .get(provider_id)
        .ok_or_else(|| format!("Provider '{provider_id}' is not defined"))?;
    let credential = resolve_provider_credential(app, provider)?;
    ProtocolClient::new(provider, app.llm.model.clone(), credential, &app.llm)?
        .list_models()
        .await
}

/// Discover a model catalog from setup credentials without registering a
/// Provider, Auth Account, credential, or route. The API key lives only in
/// this request and is dropped with the temporary protocol client.
pub(crate) async fn discover_protocol_models(
    protocol: ModelProtocol,
    base_url: &str,
    api_key: &str,
) -> Result<Vec<DiscoveredProviderModel>, ProviderError> {
    let base_url = base_url.trim().trim_end_matches('/');
    if base_url.is_empty() {
        return Err("Provider URL must not be empty".into());
    }
    if api_key.trim().is_empty() {
        return Err("API Key must not be empty".into());
    }
    let provider = ProviderConfig {
        protocol,
        base_url: base_url.to_string(),
        ..ProviderConfig::default()
    };
    ProtocolClient::new(
        &provider,
        String::new(),
        Some(api_key.trim().to_string()),
        &LlmConfig::default(),
    )?
    .list_model_catalog()
    .await
}

pub async fn probe_provider(
    app: &AppConfig,
    provider_id: &str,
    model: Option<&str>,
) -> Result<ProviderProbe, ProviderError> {
    let provider = app
        .providers
        .get(provider_id)
        .ok_or_else(|| format!("Provider '{provider_id}' is not defined"))?;
    let (models, catalog_error) = match list_provider_models(app, provider_id).await {
        Ok(models) => (models, None),
        Err(error) => (Vec::new(), Some(error.to_string())),
    };
    let selected_model_available = model.map(|model| models.iter().any(|item| item == model));
    let selected_model = model.unwrap_or(&app.llm.model).trim();
    if selected_model.is_empty() {
        return Err("Provider test requires a model ID".into());
    }
    let credential = resolve_provider_credential(app, provider)?;
    let client = ProtocolClient::new(provider, selected_model.to_string(), credential, &app.llm)?;
    probe_protocol_client(
        provider_id,
        provider,
        &client,
        models,
        catalog_error,
        selected_model_available,
    )
    .await
}

/// Setup can verify an in-memory credential without persisting or exporting it.
/// Reuse the same streamed text/tool handshake as the operator's provider test.
pub(crate) async fn probe_protocol_client(
    provider_id: &str,
    provider: &ProviderConfig,
    client: &ProtocolClient,
    models: Vec<String>,
    catalog_error: Option<String>,
    selected_model_available: Option<bool>,
) -> Result<ProviderProbe, ProviderError> {
    let probe_message = |content: &str| Message {
        role: "user".to_string(),
        content: content.to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };

    let (stream_tx, mut stream_rx) = tokio::sync::mpsc::unbounded_channel();
    let completion = client
        .create_completion_measured_stream(
            vec![probe_message(
                "Protocol health check. Reply with the plain text MORPHZ_OK and do not call tools.",
            )],
            Vec::new(),
            None,
            stream_tx,
        )
        .await?;
    let stream_events = std::iter::from_fn(|| stream_rx.try_recv().ok()).collect::<Vec<_>>();
    let completion_stream_verified = !completion.content.trim().is_empty()
        && stream_events
            .iter()
            .any(|event| matches!(event, ModelStreamEvent::Completed));

    let probe_tool = ToolDefinition {
        name: "morphz_probe".to_string(),
        description: "Protocol health-check tool. Call it exactly once when instructed."
            .to_string(),
        parameters: json!({
            "type": "object",
            "properties": {"value": {"type": "string"}},
            "required": ["value"],
            "additionalProperties": false
        }),
    };
    let (tool_tx, mut tool_rx) = tokio::sync::mpsc::unbounded_channel();
    let tool_response = client
        .create_completion_measured_stream(
            vec![probe_message(
                "Call morphz_probe exactly once with value MORPHZ_OK. Do not answer in plain text.",
            )],
            vec![probe_tool],
            None,
            tool_tx,
        )
        .await?;
    let tool_events = std::iter::from_fn(|| tool_rx.try_recv().ok()).collect::<Vec<_>>();
    let tool_call_verified = tool_response.tool_calls.iter().any(|call| {
        call.func_name == "morphz_probe"
            && serde_json::from_str::<Value>(&call.arguments)
                .ok()
                .and_then(|value| {
                    value
                        .get("value")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .as_deref()
                == Some("MORPHZ_OK")
    }) && tool_events
        .iter()
        .any(|event| matches!(event, ModelStreamEvent::ToolArgumentsDelta { .. }));
    Ok(ProviderProbe {
        provider: provider_id.to_string(),
        protocol: provider.protocol.as_str().to_string(),
        base_url: provider.base_url.clone(),
        models_discovered: models.len(),
        selected_model_available,
        completion_stream_verified,
        normalized_stream_events: stream_events.len() + tool_events.len(),
        tool_call_verified,
        catalog_error,
    })
}

#[async_trait::async_trait]
impl Client for ProtocolClient {
    fn bound_model_input_usage(
        &self,
        binding: &ModelAttemptBinding,
        messages: &[Message],
        _host: crate::model_input::ModelInputUsage,
    ) -> Result<crate::model_input::ModelInputUsage, ProviderError> {
        self.input_policy(&binding.physical_model).usage(messages)
    }

    fn provider_resource_key(&self) -> String {
        let model = self.model_snapshot();
        let protocol = self.protocol_for_model(&model);
        format!(
            "model-provider:{}:{}:{}",
            protocol.as_str(),
            self.base_url,
            model
        )
    }

    fn prefers_structured_delta_cache_transport(&self, requested_model: Option<&str>) -> bool {
        let model = requested_model
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.model_snapshot());
        let strategy = self
            .model_profiles
            .get(&model)
            .map(|profile| profile.prompt_cache_strategy)
            .unwrap_or_default();
        strategy == PromptCacheStrategy::Delta
    }

    fn tool_projection_models(&self, requested_model: &str) -> Vec<crate::llm::ProjectionModel> {
        vec![crate::llm::ProjectionModel {
            protocol: self.protocol_for_model(requested_model),
            model: requested_model.to_owned(),
        }]
    }

    fn separates_delta_state(&self, requested_model: &str) -> bool {
        self.protocol_for_model(requested_model) == ModelProtocol::OpenaiResponses
            && self.prefers_structured_delta_cache_transport(Some(requested_model))
    }

    fn supports_async_cancellation(&self) -> bool {
        true
    }

    fn model(&self) -> Option<String> {
        Some(self.model_snapshot())
    }

    fn set_model(&self, model: &str) -> Result<(), String> {
        let model = model.trim();
        if model.is_empty() {
            return Err("model name must not be empty".to_string());
        }
        *self
            .model
            .write()
            .map_err(|_| "model configuration lock is poisoned".to_string())? = model.to_string();
        Ok(())
    }

    fn reasoning_effort(&self) -> Option<ReasoningEffort> {
        self.reasoning_effort
            .read()
            .map(|effort| *effort)
            .unwrap_or(None)
    }

    fn set_reasoning_effort(&self, effort: Option<ReasoningEffort>) -> Result<(), String> {
        *self
            .reasoning_effort
            .write()
            .map_err(|_| "reasoning effort configuration lock is poisoned".to_string())? = effort;
        Ok(())
    }

    fn effective_reasoning_effort_for_binding(
        &self,
        binding: &ModelAttemptBinding,
        requested: Option<ReasoningEffort>,
    ) -> Option<ReasoningEffort> {
        self.request_reasoning_effort(&binding.physical_model, Some(requested))
    }

    async fn count_prompt_tokens(
        &self,
        scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, ProviderError> {
        let model = self.model_snapshot();
        let protocol = self.protocol_for_model(&model);
        let messages =
            self.prepare_prompt_cache_messages(&model, messages.to_vec(), tools, None, false)?;
        let body = self.request_for_model(&model, &messages, tools);
        let (base_estimate_tokens, calibration_shape) = estimate_and_shape(protocol, &model, &body);
        let calibration_key = prompt_calibration_key(scope, calibration_shape);
        let anchor = self
            .usage_anchors
            .lock()
            .ok()
            .and_then(|anchors| anchors.get(&calibration_key).copied());
        let (tokens, source, accuracy) = match anchor {
            Some(anchor) => {
                let delta = signed_token_delta(base_estimate_tokens, anchor.base_estimate_tokens);
                (
                    apply_signed_token_delta(anchor.actual_prompt_tokens, delta),
                    format!(
                        "{}-serialized-request-estimate+usage-calibration",
                        protocol.as_str()
                    ),
                    PromptTokenAccuracy::UsageCalibratedEstimate,
                )
            }
            None => (
                base_estimate_tokens,
                format!("{}-serialized-request-estimate", protocol.as_str()),
                PromptTokenAccuracy::HeuristicEstimate,
            ),
        };
        Ok(Some(PromptTokenCount {
            tokens,
            source,
            model,
            accuracy,
            base_estimate_tokens,
            calibration_key: Some(calibration_key),
            calibration_shape: Some(calibration_shape),
        }))
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, ProviderError> {
        let model = self.model_snapshot();
        let protocol = self.protocol_for_model(&model);
        let messages = self.prepare_prompt_cache_messages(&model, messages, &tools, None, true)?;
        let request = self.request_for_model(&model, &messages, &tools);
        let claude_aliases = self.claude_tool_aliases(&tools);
        if self.adapter == "openai-codex" {
            // ChatGPT's Codex backend only accepts Responses requests in its
            // streaming form. Aggregate that stream here for callers using
            // the non-streaming Client API, matching the official client and
            // CLIProxyAPI compatibility boundary.
            let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
            return self
                .send_stream(&model, &request, None, &stream, None)
                .await;
        }
        let mut response = self.send(&model, &request).await?;
        if let Some(aliases) = claude_aliases.as_ref() {
            aliases.restore_event(&mut response);
        }
        parse_response(protocol, self.normalize_response(response))
    }

    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, ProviderError> {
        let _ = stream.send(ModelStreamEvent::Started);
        let model = self.model_snapshot();
        let messages = self.prepare_prompt_cache_messages(&model, messages, &tools, None, true)?;
        let request = self.request_for_model(&model, &messages, &tools);
        let claude_aliases = self.claude_tool_aliases(&tools);
        match self
            .send_stream(
                &model,
                &request,
                measurement.as_ref(),
                &stream,
                claude_aliases.as_ref(),
            )
            .await
        {
            Ok(response) => {
                let _ = stream.send(ModelStreamEvent::Completed);
                Ok(response)
            }
            Err(error) => {
                if let Some(reason) = incomplete_reason(&error) {
                    let _ = stream.send(ModelStreamEvent::Incomplete { reason });
                } else {
                    let _ = stream.send(ModelStreamEvent::Failed {
                        message: error.to_string(),
                    });
                }
                Err(error)
            }
        }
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
        let _ = stream.send(ModelStreamEvent::Started);
        let model = self.model_snapshot();
        let messages = self.prepare_prompt_cache_messages(
            &model,
            messages,
            &tools,
            options.reasoning_effort,
            true,
        )?;
        let protocol = self.protocol_for_model(&model);
        let mut native =
            self.native_request_for_model(&model, &messages, &tools, options.reasoning_effort);
        if let Err(error) = apply_output_encoding(protocol, &mut native, options.output_encoding)
            .and_then(|()| apply_tool_choice(protocol, &mut native, options.tool_choice))
        {
            let _ = stream.send(ModelStreamEvent::Failed {
                message: error.to_string(),
            });
            return Err(error);
        }
        // The adapter consumes a complete native request. Antigravity wraps
        // it in an envelope; later protocol-specific writes would miss it.
        let request = self.adapt_prompt_request(&model, native, &messages, &tools);
        let claude_aliases = self.claude_tool_aliases(&tools);
        match self
            .send_stream_with_probe(
                &model,
                &request,
                measurement.as_ref(),
                &stream,
                claude_aliases.as_ref(),
                None,
                Some(binding),
            )
            .await
        {
            Ok(response) => {
                let _ = stream.send(ModelStreamEvent::Completed);
                Ok(response)
            }
            Err(error) => {
                if let Some(reason) = incomplete_reason(&error) {
                    let _ = stream.send(ModelStreamEvent::Incomplete { reason });
                } else {
                    let _ = stream.send(ModelStreamEvent::Failed {
                        message: error.to_string(),
                    });
                }
                Err(error)
            }
        }
    }

    async fn probe_health(&self) -> Result<(), ProviderError> {
        const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(30);
        let model = self.model_snapshot();
        let protocol = self.protocol_for_model(&model);
        let messages = vec![Message {
            role: "user".to_string(),
            content: "Reply with the plain text MORPHZ_OK.".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        // This request is intentionally independent from every Activation and
        // never carries Context, tools, configured long reasoning, or the
        // application's output budget.
        let body = self.adapt_request(
            &model,
            build_request(protocol, &model, Some(64), None, &messages, &[]),
            &[],
        );
        if self.adapter == "openai-codex" {
            let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
            let mut phase = CodexProbePhase::Pending;
            return tokio::time::timeout(
                HEALTH_PROBE_TIMEOUT,
                self.send_stream_with_probe(
                    &model,
                    &body,
                    None,
                    &stream,
                    None,
                    Some(&mut phase),
                    None,
                ),
            )
            .await
            .map_err(|_| boxed_model_failure(phase.timeout_failure()))?
            .map(|_| ());
        }
        let endpoint = self.endpoint_for(false, &model)?;
        let body = self.finalize_request_body(body)?;
        let response = tokio::time::timeout(
            HEALTH_PROBE_TIMEOUT,
            self.authorize_request(protocol, self.http.post(&endpoint), &body)
                .json(&body)
                .send(),
        )
        .await
        .map_err(|_| {
            boxed_model_failure(ModelFailure::new(
                ModelFailureKind::FirstByteTimeout,
                "Provider health probe response header timeout",
            ))
        })?
        .map_err(|error| boxed_model_failure(request_model_failure(error)))?;
        let status = response.status();
        if !status.is_success() {
            let retry_after = retry_after_seconds(response.headers());
            // A stalled diagnostic body must not hide the HTTP status and
            // Retry-After already received by the bound account probe.
            let text = tokio::time::timeout(HEALTH_PROBE_TIMEOUT, response.text())
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            return Err(boxed_model_failure(http_model_failure(
                status,
                text,
                retry_after,
            )));
        }
        let value = tokio::time::timeout(HEALTH_PROBE_TIMEOUT, response.json::<Value>())
            .await
            .map_err(|_| {
                boxed_model_failure(ModelFailure::new(
                    ModelFailureKind::FirstByteTimeout,
                    "Provider health probe first byte timeout",
                ))
            })?
            .map_err(|error| boxed_model_failure(request_model_failure(error)))?;
        // A reasoning model may legitimately spend this tiny budget on a
        // reasoning-only item or stop at its output limit. For circuit health,
        // a schema-valid successful response is sufficient; completeness and
        // instruction following belong to inference tests, not connectivity.
        let normalized = self.normalize_response(value);
        if !health_response_schema_valid(protocol, &normalized) {
            let _ = parse_response(protocol, normalized)?;
        }
        Ok(())
    }
}

pub(in crate::provider) fn health_response_schema_valid(
    protocol: ModelProtocol,
    value: &Value,
) -> bool {
    if value.get("error").is_some_and(|error| !error.is_null()) {
        return false;
    }
    match protocol {
        ModelProtocol::OpenaiChat => value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .and_then(|choice| choice.get("message"))
            .is_some_and(Value::is_object),
        ModelProtocol::OpenaiResponses => match value.get("status").and_then(Value::as_str) {
            Some("completed" | "incomplete") => true,
            Some(_) => false,
            None => value.get("output").is_some_and(Value::is_array),
        },
        ModelProtocol::AnthropicMessages => value.get("content").is_some_and(Value::is_array),
        ModelProtocol::GeminiContent => value.get("candidates").is_some_and(Value::is_array),
    }
}

// Fallback for an opaque URL, malformed/unsupported header, or extreme size.
pub(in crate::provider) const HEURISTIC_IMAGE_INPUT_TOKENS: usize = 16_384;

const HEURISTIC_MEDIA_INPUT_TOKENS: usize = 16_384;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct ModalInputShape {
    media_type: String,
    encoded_chars: usize,
    dimensions: Option<(u32, u32)>,
    detail: Option<String>,
    estimated_tokens: usize,
}

// Decode only a bounded header. Never fetch URLs, decompress pixels or parse
// data that merely looks like an image inside a tool schema or a text result.
fn image_header_dimensions(data: &str) -> Option<(u32, u32)> {
    const PREFIX: usize = 64 * 1024; // multiple of four Base64 characters
    let prefix = data.get(..data.len().min(PREFIX))?;
    let header = base64::engine::general_purpose::STANDARD
        .decode(prefix)
        .ok()?;
    let mut reader = image::ImageReader::new(std::io::Cursor::new(header))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(4 << 20);
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    reader.limits(limits);
    let (w, h) = reader.into_dimensions().ok()?;
    (w > 0 && h > 0 && w <= 16_384 && h <= 16_384).then_some((w, h))
}

// Local forecast, never a price or a provider-reported count. On the observed
// 1440x960 reads a 32px grid with 25% headroom estimates 1,688 tokens.
// Round each axis up, leave a floor for small images and keep the existing
// conservative allowance for large and unmeasurable inputs. Usage anchors
// continue to correct the estimate separately per model, tools and detail.
fn image_estimate((width, height): (u32, u32)) -> usize {
    let cells = width.div_ceil(32) as usize * height.div_ceil(32) as usize;
    (cells * 5)
        .div_ceil(4)
        .clamp(512, HEURISTIC_IMAGE_INPUT_TOKENS)
}

// Only visit real content parts, never JSON schemas, tool arguments or text.
// Unknown compressed audio has no trustworthy duration; reserve a conservative
// allowance instead of treating transport bytes as prompt text.
fn redact_media_part(part: &mut Value, shapes: &mut Vec<ModalInputShape>) {
    let mut detail = None;
    let mut audio_rate = 32;
    let (path, mime) = match part.get("type").and_then(Value::as_str) {
        Some("tool_result") => {
            if let Some(parts) = part.get_mut("content").and_then(Value::as_array_mut) {
                for item in parts {
                    redact_media_part(item, shapes);
                }
            }
            return;
        }
        Some("image_url") => {
            detail = part
                .pointer("/image_url/detail")
                .and_then(Value::as_str)
                .map(str::to_owned);
            ("/image_url/url", None)
        }
        Some("input_image") => {
            detail = part
                .get("detail")
                .and_then(Value::as_str)
                .map(str::to_owned);
            ("/image_url", None)
        }
        Some("input_audio") if part.get("audio_url").is_some() => {
            audio_rate = 10;
            ("/audio_url", None)
        }
        Some("input_audio") => (
            "/input_audio/data",
            part.pointer("/input_audio/format")
                .and_then(Value::as_str)
                .map(|f| format!("audio/{f}")),
        ),
        Some("input_file") => ("/file_data", None),
        Some("image" | "document") => (
            "/source/data",
            part.pointer("/source/media_type")
                .and_then(Value::as_str)
                .map(str::to_owned),
        ),
        _ if part.get("inlineData").is_some() => (
            "/inlineData/data",
            part.pointer("/inlineData/mimeType")
                .and_then(Value::as_str)
                .map(str::to_owned),
        ),
        _ => return,
    };
    let Some(Value::String(payload)) = part.pointer_mut(path) else {
        return;
    };
    let (media_type, data) = match mime.as_deref() {
        Some(kind) => (kind, payload.as_str()),
        None => match payload
            .strip_prefix("data:")
            .and_then(|s| s.split_once(";base64,"))
        {
            Some(pair) => pair,
            None if path.starts_with("/image_url") => ("image/remote", ""),
            None => return,
        },
    };
    let dimensions = media_type
        .starts_with("image/")
        .then(|| image_header_dimensions(data))
        .flatten();
    let estimated_tokens = match media_type {
        "audio/wav" => media::wav_duration_ms(data)
            .map(|ms| ms.saturating_mul(audio_rate).div_ceil(1000))
            .unwrap_or(HEURISTIC_MEDIA_INPUT_TOKENS),
        kind if kind.starts_with("image/") => dimensions
            .map(image_estimate)
            .unwrap_or(HEURISTIC_IMAGE_INPUT_TOKENS),
        kind if kind.starts_with("audio/")
            || kind.starts_with("video/")
            || kind == "application/pdf" =>
        {
            HEURISTIC_MEDIA_INPUT_TOKENS
        }
        _ => return,
    };
    shapes.push(ModalInputShape {
        media_type: media_type.to_owned(),
        // Two frames from the same screen can compress very differently.
        // Their transport lengths must not invalidate usage calibration.
        encoded_chars: if dimensions.is_some() { 0 } else { data.len() },
        dimensions,
        detail,
        estimated_tokens,
    });
    if !data.is_empty() {
        *payload = "<runtime-media-payload>".to_owned();
    }
}

fn request_token_estimate_input(body: &Value) -> (Value, Vec<ModalInputShape>) {
    let mut redacted = body.clone();
    let mut shapes = Vec::new();
    for (collection, key) in [
        ("/input", "content"),
        ("/messages", "content"),
        ("/contents", "parts"),
        ("/request/contents", "parts"),
    ] {
        if let Some(messages) = redacted
            .pointer_mut(collection)
            .and_then(Value::as_array_mut)
        {
            for msg in messages {
                if let Some(parts) = msg.get_mut(key).and_then(Value::as_array_mut) {
                    for part in parts {
                        redact_media_part(part, &mut shapes);
                    }
                }
            }
        }
    }
    (redacted, shapes)
}

// Inspect native parts once so calibration sees exactly the geometry that
// contributed to this estimate, including inside nested tool results.
fn estimate_and_shape(protocol: ModelProtocol, model: &str, body: &Value) -> (usize, u64) {
    let (redacted, mut media) = request_token_estimate_input(body);
    let serialized = serde_json::to_string(&redacted).unwrap_or_default();
    let ascii = serialized.chars().filter(char::is_ascii).count();
    let non_ascii = serialized.chars().count().saturating_sub(ascii);
    let tokens = (ascii.saturating_add(3) / 4)
        .saturating_add(non_ascii)
        .saturating_add(media.iter().fold(0usize, |total, input| {
            total.saturating_add(input.estimated_tokens)
        }));
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    protocol.as_str().hash(&mut hasher);
    model.hash(&mut hasher);
    body.get("tools")
        .unwrap_or(&Value::Null)
        .to_string()
        .hash(&mut hasher);
    // Full places retained images before fresh reads. Delta can bind those
    // same pixels to earlier observations. Their additive cost depends on
    // geometry, detail and multiplicity, not placement. Canonicalize only
    // the detached estimate descriptors, never messages or wire identities.
    media.sort_unstable();
    media.hash(&mut hasher);
    (tokens, hasher.finish())
}

pub(in crate::provider) fn serialized_request_token_estimate(body: &Value) -> usize {
    estimate_and_shape(ModelProtocol::OpenaiResponses, "", body).0
}

#[cfg(test)]
pub(in crate::provider) fn prompt_calibration_shape(
    protocol: ModelProtocol,
    model: &str,
    body: &Value,
) -> u64 {
    estimate_and_shape(protocol, model, body).1
}

pub(in crate::provider) fn prompt_calibration_key(scope: &str, calibration_shape: u64) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    scope.hash(&mut hasher);
    calibration_shape.hash(&mut hasher);
    hasher.finish()
}

pub(in crate::provider) fn apply_signed_token_delta(base: usize, delta: i64) -> usize {
    if delta >= 0 {
        base.saturating_add(usize::try_from(delta).unwrap_or(usize::MAX))
    } else {
        base.saturating_sub(usize::try_from(delta.unsigned_abs()).unwrap_or(usize::MAX))
    }
}

pub(in crate::provider) fn signed_token_delta(value: usize, baseline: usize) -> i64 {
    if value >= baseline {
        i64::try_from(value - baseline).unwrap_or(i64::MAX)
    } else {
        -i64::try_from(baseline - value).unwrap_or(i64::MAX)
    }
}

pub(in crate::provider) fn subtract_optional(
    total: Option<u64>,
    subset: Option<u64>,
) -> Option<u64> {
    match (total, subset) {
        (Some(total), Some(subset)) => Some(total.saturating_sub(subset)),
        (Some(total), None) => Some(total),
        _ => None,
    }
}

pub(in crate::provider) fn anthropic_usage(usage: &Value) -> ModelUsage {
    let uncached_input_tokens = usage.get("input_tokens").and_then(Value::as_u64);
    let cache_write_input_tokens = usage
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64);
    let cached_input_tokens = usage.get("cache_read_input_tokens").and_then(Value::as_u64);
    let input_tokens = [
        uncached_input_tokens,
        cache_write_input_tokens,
        cached_input_tokens,
    ]
    .into_iter()
    .flatten()
    .reduce(u64::saturating_add);
    ModelUsage {
        input_tokens,
        uncached_input_tokens,
        cached_input_tokens,
        cache_write_input_tokens,
        raw: vec![usage.clone()],
        ..ModelUsage::default()
    }
}

pub(in crate::provider) fn openai_responses_has_explicit_refusal(response: &Value) -> bool {
    response.get("stop_reason").and_then(Value::as_str) == Some("refusal")
        || response
            .pointer("/status_details/reason")
            .and_then(Value::as_str)
            == Some("refusal")
        || response
            .get("output")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .flat_map(|item| {
                item.get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .any(|part| part.get("type").and_then(Value::as_str) == Some("refusal"))
}
