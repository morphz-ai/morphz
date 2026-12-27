use super::*;

pub(crate) struct ProtocolClient {
    pub(in crate::provider) http: reqwest::Client,
    pub(in crate::provider) protocol: ModelProtocol,
    pub(in crate::provider) adapter: String,
    pub(in crate::provider) base_url: String,
    pub(in crate::provider) model: RwLock<String>,
    pub(in crate::provider) credential: Option<String>,
    pub(in crate::provider) headers: HeaderMap,
    pub(in crate::provider) request_context: BTreeMap<String, String>,
    pub(in crate::provider) max_retries: u32,
    pub(in crate::provider) initial_backoff_secs: u64,
    pub(in crate::provider) stream_idle_timeout: Duration,
    pub(in crate::provider) first_byte_timeout: Duration,
    pub(in crate::provider) max_output_tokens: Option<u32>,
    pub(in crate::provider) chat_token_limit_parameter: ChatTokenLimitParameter,
    pub(in crate::provider) reasoning_effort: RwLock<Option<ReasoningEffort>>,
    pub(in crate::provider) model_profiles: BTreeMap<String, ProviderModelConfig>,
    pub(in crate::provider) usage_anchors: Mutex<HashMap<u64, PromptUsageAnchor>>,
    /// Recent incremental Context-prefix boundaries, grouped by the exact
    /// stable Provider request cohort. This is transport optimization state:
    /// losing it on restart causes only a cold cache write, never a semantic
    /// change or an Event Store mutation.
    pub(in crate::provider) prompt_cache_lineages: Mutex<PromptCacheLineageStore>,
    /// Private, credential-bound Responses output, never persisted in the audit.
    pub(in crate::provider) responses_work: super::responses_work::Store,
    /// Privacy-preserving fingerprints of the exact OpenAI Responses wire
    /// items sent for each cache cohort. This lets production evidence prove
    /// whether an earlier eligible message boundary is still a byte-identical
    /// prefix without logging prompt or tool contents.
    pub(in crate::provider) prompt_cache_wire_audits: Mutex<PromptCacheWireAuditStore>,
}

pub(in crate::provider) fn boxed_model_failure(failure: ModelFailure) -> ProviderError {
    Box::new(failure)
}

pub(in crate::provider) fn provider_protocol_failure(
    protocol: ModelProtocol,
    detail: impl Into<String>,
) -> ProviderError {
    boxed_model_failure(ModelFailure::new(
        ModelFailureKind::ServerUnavailable,
        format!(
            "{} Provider returned an invalid protocol response: {}",
            protocol.as_str(),
            detail.into()
        ),
    ))
}

pub(in crate::provider) fn provider_empty_response(
    protocol: ModelProtocol,
    detail: impl Into<String>,
) -> ProviderError {
    boxed_model_failure(ModelFailure::new(
        ModelFailureKind::EmptyResponse,
        format!(
            "{} Provider completed the request without usable output: {}",
            protocol.as_str(),
            detail.into()
        ),
    ))
}

pub(in crate::provider) fn provider_safety_refusal(
    protocol: ModelProtocol,
    detail: impl Into<String>,
) -> ProviderError {
    boxed_model_failure(
        ModelFailure::new(
            ModelFailureKind::SafetyRefusal,
            format!(
                "{} Provider explicitly refused the request at its safety boundary: {}",
                protocol.as_str(),
                detail.into()
            ),
        )
        .with_provider_code(Some("refusal".to_string())),
    )
}

pub(in crate::provider) fn provider_incomplete_response(
    protocol: ModelProtocol,
    reason: &str,
) -> ProviderError {
    let normalized_reason = reason.trim();
    let kind = match normalized_reason {
        "max_output_tokens" | "max_tokens" | "length" => ModelFailureKind::OutputLimit,
        "content_filter" => ModelFailureKind::SafetyRefusal,
        _ => ModelFailureKind::IncompleteResponse,
    };
    let message = match kind {
        ModelFailureKind::OutputLimit => format!(
            "{} Provider ended the physical response at its output-token boundary",
            protocol.as_str()
        ),
        ModelFailureKind::SafetyRefusal => format!(
            "{} Provider ended the response incomplete at its content-filter boundary",
            protocol.as_str()
        ),
        _ => format!(
            "{} Provider ended the response with an incomplete terminal (reason={})",
            protocol.as_str(),
            if normalized_reason.is_empty() {
                "unspecified"
            } else {
                normalized_reason
            }
        ),
    };
    boxed_model_failure(
        ModelFailure::new(kind, message).with_provider_code(
            (!normalized_reason.is_empty()).then(|| normalized_reason.to_string()),
        ),
    )
}

pub(in crate::provider) fn incomplete_reason(error: &ProviderError) -> Option<String> {
    let failure = error.downcast_ref::<ModelFailure>()?;
    if matches!(
        failure.kind,
        ModelFailureKind::OutputLimit | ModelFailureKind::IncompleteResponse
    ) || (failure.kind == ModelFailureKind::SafetyRefusal
        && failure.provider_code.as_deref() == Some("content_filter"))
    {
        Some(
            failure
                .provider_code
                .clone()
                .unwrap_or_else(|| "unspecified".to_string()),
        )
    } else {
        None
    }
}

pub(in crate::provider) fn provider_stream_error(
    protocol: ModelProtocol,
    payload: &str,
) -> ProviderError {
    let message = format!(
        "{} Provider stream returned an error event: {payload}",
        protocol.as_str()
    );
    let provider_code = provider_error_code(payload);
    let classified = ModelFailure::classify_message(message.clone());
    let kind = provider_failure_kind_from_code(provider_code.as_deref()).unwrap_or(
        match classified.kind {
            // Native response.failed can lack HTTP status. Do not let
            // incidental 401/403 digits in request IDs invalidate an
            // account; explicit quota and other specific failures still win.
            ModelFailureKind::Unknown | ModelFailureKind::Authentication
                if provider_code.as_deref() == Some("rate_limit_exceeded") =>
            {
                ModelFailureKind::RateLimited
            }
            ModelFailureKind::Unknown | ModelFailureKind::EmptyResponse => {
                ModelFailureKind::ServerUnavailable
            }
            kind => kind,
        },
    );
    boxed_model_failure(ModelFailure::new(kind, message).with_provider_code(provider_code))
}

pub(in crate::provider) fn retry_after_seconds(headers: &HeaderMap) -> Option<u64> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(seconds);
    }
    // RFC 9110 §10.2.3 permits an HTTP-date as well as delay-seconds.
    // Round up to preserve the provider's minimum even near a second edge.
    let retry_at = httpdate::parse_http_date(value).ok()?;
    let remaining = retry_at
        .duration_since(std::time::SystemTime::now())
        .unwrap_or_default();
    Some(remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0))
}

pub(in crate::provider) fn provider_error_code(body: &str) -> Option<String> {
    let value = serde_json::from_str::<Value>(body).ok()?;
    let code_from = |object: &Value| {
        ["code", "type", "status"]
            .into_iter()
            .find_map(|key| match object.get(key) {
                Some(Value::String(value)) if !value.trim().is_empty() => Some(value.clone()),
                Some(Value::Number(value)) => Some(value.to_string()),
                _ => None,
            })
    };
    value
        .get("error")
        .filter(|error| error.is_object())
        .and_then(code_from)
        .or_else(|| code_from(&value))
}

/// Maps only provider-authored, semantically unambiguous error codes.
///
/// Message classification remains the compatibility path for providers that
/// do not expose structured codes. Keeping this map exact is important: a
/// generic word such as `policy` can occur in transient gateway or account
/// errors and must not turn those failures into permanent safety refusals.
pub(in crate::provider) fn provider_failure_kind_from_code(
    code: Option<&str>,
) -> Option<ModelFailureKind> {
    match code {
        Some("cyber_policy") => Some(ModelFailureKind::SafetyRefusal),
        _ => None,
    }
}

/// Kimi Code's captured native Responses 400 uses an authentication type for
/// this explicit context-window failure. Do not generalize the type to other
/// statuses or search arbitrary echoed request text (see the budget audit).
pub(in crate::provider) fn explicit_bad_request_context_limit(
    status: reqwest::StatusCode,
    body: &str,
) -> bool {
    if status != reqwest::StatusCode::BAD_REQUEST {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let Some(message) = value.pointer("/error/message").and_then(Value::as_str) else {
        return false;
    };
    let Some(message) = message.strip_prefix("Your request exceeded ") else {
        return false;
    };
    let Some((model, limit)) = message.rsplit_once(" model token limit: ") else {
        return false;
    };
    !model.trim().is_empty() && limit.trim().parse::<u64>().is_ok_and(|limit| limit > 0)
}

pub(in crate::provider) fn http_model_failure(
    status: reqwest::StatusCode,
    body: String,
    retry_after: Option<u64>,
) -> ModelFailure {
    let message = format!("Provider returned HTTP {status}: {body}");
    // Classify the provider-authored body before adding the HTTP status text.
    // Otherwise every 403 body contains our synthetic "403 Forbidden"
    // prefix and is flattened into Authentication before quota/permission
    // semantics can be observed.
    let semantic = ModelFailure::classify_message(body.clone());
    let provider_code = provider_error_code(&body);
    let kind = if let Some(kind) = provider_failure_kind_from_code(provider_code.as_deref()) {
        kind
    } else if semantic.kind == ModelFailureKind::ContextLimit
        || explicit_bad_request_context_limit(status, &body)
    {
        ModelFailureKind::ContextLimit
    } else if status == reqwest::StatusCode::PAYMENT_REQUIRED
        || semantic.kind == ModelFailureKind::QuotaExhausted
        || provider_code.as_deref().is_some_and(|code| {
            matches!(
                code,
                "subscription:free-usage-exhausted"
                    | "free-usage-exhausted"
                    | "insufficient_quota"
                    | "quota_exceeded"
                    | "usage_limit_reached"
            )
        })
    {
        ModelFailureKind::QuotaExhausted
    } else if status.as_u16() == 429 {
        ModelFailureKind::RateLimited
    } else if status.as_u16() == 401
        || (status.as_u16() == 403 && semantic.kind == ModelFailureKind::Authentication)
    {
        ModelFailureKind::Authentication
    } else if status.is_server_error() {
        ModelFailureKind::ServerUnavailable
    } else if status.is_client_error() {
        ModelFailureKind::InvalidModelOrRequest
    } else {
        semantic.kind
    };
    ModelFailure::new(kind, message)
        .with_http_status(status.as_u16())
        .with_provider_code(provider_code)
        .with_retry_after(retry_after)
}

pub(in crate::provider) fn request_model_failure(error: reqwest::Error) -> ModelFailure {
    let kind = if error.is_timeout() {
        ModelFailureKind::StreamIdleTimeout
    } else if error.is_connect() || error.is_request() || error.is_body() {
        ModelFailureKind::TransientNetwork
    } else {
        ModelFailure::classify_message(error.to_string()).kind
    };
    ModelFailure::new(kind, error.to_string())
}

/// Provider-local retries cover only the short request-establishment window.
/// Respect an explicit Retry-After as a lower bound and add bounded jitter so
/// concurrent Activations do not all hit the same endpoint on one clock edge.
/// An outage longer than this local retry window belongs to Runtime recovery,
/// not a sleeping physical Model Attempt that keeps its Activation alive.
pub(in crate::provider) fn provider_retry_delay(
    exponential: Duration,
    retry_after_secs: Option<u64>,
    attempt: u32,
) -> Option<Duration> {
    const MAX_LOCAL_BACKOFF_SECS: u64 = 300;
    if retry_after_secs.is_some_and(|seconds| seconds > MAX_LOCAL_BACKOFF_SECS) {
        return None;
    }
    let base_millis = exponential
        .min(Duration::from_secs(MAX_LOCAL_BACKOFF_SECS))
        .as_millis();
    let entropy = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.subsec_nanos() as u64)
        .unwrap_or_default()
        ^ u64::from(attempt).wrapping_mul(0x9e37_79b9);
    // 80%..120% inclusive. Retry-After remains an exact lower bound.
    let jitter_percent = 80_u128 + u128::from(entropy % 41);
    let jittered_millis = base_millis.saturating_mul(jitter_percent) / 100;
    let retry_after_millis = retry_after_secs.unwrap_or_default().saturating_mul(1_000) as u128;
    let bounded_millis = jittered_millis
        .max(retry_after_millis)
        .min(u128::from(MAX_LOCAL_BACKOFF_SECS) * 1_000);
    Some(Duration::from_millis(
        u64::try_from(bounded_millis).unwrap_or(u64::MAX),
    ))
}

#[derive(Debug, Clone, Copy)]
pub(in crate::provider) struct PromptUsageAnchor {
    pub(in crate::provider) base_estimate_tokens: usize,
    pub(in crate::provider) actual_prompt_tokens: usize,
}

pub(in crate::provider) const OPENAI_MAX_EXPLICIT_CACHE_BOUNDARIES: usize = 4;
pub(in crate::provider) const ANTHROPIC_MAX_CACHE_BREAKPOINTS: usize = 4;
pub(in crate::provider) const ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS: u32 = 8192;
pub(in crate::provider) const OPENAI_TRACKED_CACHE_BOUNDARIES: usize = 50;
pub(in crate::provider) const OPENAI_TRACKED_CACHE_COHORTS: usize = 256;
pub(in crate::provider) const OPENAI_TRACKED_WIRE_REQUESTS: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::provider) enum PromptCacheWireMode {
    /// Preserve the canonical model-visible text as one string and let the
    /// physical endpoint choose its implicit prefix boundary.
    ImplicitText,
    /// Preserve Morphz's planned boundaries as content blocks and mark them
    /// with the public Responses API's explicit breakpoint metadata.
    ExplicitContentBoundaries,
    /// Preserve the same content-block boundaries without explicit metadata.
    /// The ChatGPT Codex backend rejects the public breakpoint fields, while
    /// still accepting standard Responses `input_text` blocks.
    ImplicitContentBoundaries,
    /// Preserve the same canonical text and User role, but emit every
    /// structural segment as a consecutive Responses message item. Keeping
    /// old item boundaries fixed lets a growing Inbox remain append-only.
    ImplicitMessageBoundaries,
}

impl PromptCacheWireMode {
    pub(in crate::provider) fn cohort_tag(self) -> &'static [u8] {
        match self {
            Self::ImplicitText => b"implicit-prefix",
            Self::ExplicitContentBoundaries => b"explicit-content-boundaries",
            Self::ImplicitContentBoundaries => b"implicit-content-boundaries",
            Self::ImplicitMessageBoundaries => b"implicit-message-boundaries",
        }
    }

    pub(in crate::provider) fn plans_cache_boundaries(self) -> bool {
        self == Self::ExplicitContentBoundaries
    }

    pub(in crate::provider) fn emits_content_blocks(self) -> bool {
        matches!(
            self,
            Self::ExplicitContentBoundaries | Self::ImplicitContentBoundaries
        )
    }

    pub(in crate::provider) fn emits_explicit_breakpoints(self) -> bool {
        self == Self::ExplicitContentBoundaries
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::provider) struct PromptCacheBoundaryIdentity {
    pub(in crate::provider) visible_bytes: usize,
    pub(in crate::provider) digest: [u8; 32],
}

#[derive(Debug, Default)]
pub(in crate::provider) struct PromptCacheLineageStore {
    pub(in crate::provider) histories: HashMap<String, VecDeque<PromptCacheBoundaryIdentity>>,
    pub(in crate::provider) recency: VecDeque<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::provider) struct PromptCacheWireItemIdentity {
    pub(in crate::provider) kind: &'static str,
    pub(in crate::provider) encoded_bytes: usize,
    pub(in crate::provider) digest: [u8; 32],
}

#[derive(Debug, Clone)]
pub(in crate::provider) struct PromptCacheWireSnapshot {
    pub(in crate::provider) sequence: u64,
    pub(in crate::provider) request_digest: [u8; 32],
    pub(in crate::provider) request_properties_digest: [u8; 32],
    pub(in crate::provider) input_items: Vec<PromptCacheWireItemIdentity>,
    pub(in crate::provider) content_blocks: Vec<PromptCacheWireItemIdentity>,
    pub(in crate::provider) latest_implicit_boundary_items: Option<usize>,
}

#[derive(Debug, Clone)]
pub(in crate::provider) struct PromptCacheWireAudit {
    pub(in crate::provider) sequence: u64,
    pub(in crate::provider) cohort_prefix: String,
    pub(in crate::provider) request_digest_prefix: String,
    pub(in crate::provider) request_properties_digest_prefix: String,
    pub(in crate::provider) input_item_count: usize,
    pub(in crate::provider) latest_implicit_boundary_items: Option<usize>,
    pub(in crate::provider) latest_implicit_boundary_digest_prefix: Option<String>,
    pub(in crate::provider) previous_sequence: Option<u64>,
    pub(in crate::provider) previous_input_item_count: Option<usize>,
    pub(in crate::provider) longest_common_input_items: usize,
    pub(in crate::provider) previous_is_strict_prefix: bool,
    pub(in crate::provider) content_block_count: usize,
    pub(in crate::provider) previous_content_block_count: Option<usize>,
    pub(in crate::provider) longest_common_content_blocks: usize,
    pub(in crate::provider) previous_content_blocks_is_strict_prefix: bool,
    pub(in crate::provider) matched_prior_boundary_items: usize,
    pub(in crate::provider) matched_prior_boundary_sequence: Option<u64>,
    pub(in crate::provider) matched_prior_boundary_digest_prefix: Option<String>,
    pub(in crate::provider) input_item_fingerprints: String,
    pub(in crate::provider) content_block_fingerprints: String,
}

#[derive(Debug, Default)]
pub(in crate::provider) struct PromptCacheWireAuditStore {
    pub(in crate::provider) histories: HashMap<String, VecDeque<PromptCacheWireSnapshot>>,
    pub(in crate::provider) recency: VecDeque<String>,
    pub(in crate::provider) next_sequence: u64,
}

impl PromptCacheWireAuditStore {
    pub(in crate::provider) fn record(
        &mut self,
        cohort_key: &str,
        mut snapshot: PromptCacheWireSnapshot,
    ) -> PromptCacheWireAudit {
        self.next_sequence = self.next_sequence.saturating_add(1);
        snapshot.sequence = self.next_sequence;
        super::cache_evidence::observe(cohort_key, &snapshot);

        self.recency.retain(|key| key != cohort_key);
        self.recency.push_front(cohort_key.to_string());
        while self.recency.len() > OPENAI_TRACKED_CACHE_COHORTS {
            if let Some(stale_key) = self.recency.pop_back() {
                self.histories.remove(&stale_key);
            }
        }

        let history = self.histories.entry(cohort_key.to_string()).or_default();
        let previous = history.front();
        let longest_common_input_items = previous
            .map(|prior| common_wire_item_prefix_len(&prior.input_items, &snapshot.input_items))
            .unwrap_or_default();
        let previous_is_strict_prefix = previous.is_some_and(|prior| {
            prior.request_properties_digest == snapshot.request_properties_digest
                && prior.input_items.len() < snapshot.input_items.len()
                && longest_common_input_items == prior.input_items.len()
        });
        let longest_common_content_blocks = previous
            .map(|prior| {
                common_wire_item_prefix_len(&prior.content_blocks, &snapshot.content_blocks)
            })
            .unwrap_or_default();
        let previous_content_blocks_is_strict_prefix = previous.is_some_and(|prior| {
            prior.request_properties_digest == snapshot.request_properties_digest
                && prior.content_blocks.len() < snapshot.content_blocks.len()
                && longest_common_content_blocks == prior.content_blocks.len()
        });

        let matched_prior = history
            .iter()
            .filter(|prior| prior.request_properties_digest == snapshot.request_properties_digest)
            .filter_map(|prior| {
                let boundary_items = prior.latest_implicit_boundary_items?;
                wire_item_prefix_matches(&prior.input_items, &snapshot.input_items, boundary_items)
                    .then_some((prior, boundary_items))
            })
            .max_by_key(|(_, boundary_items)| *boundary_items);
        let matched_prior_boundary_items = matched_prior
            .map(|(_, boundary_items)| boundary_items)
            .unwrap_or_default();
        let matched_prior_boundary_sequence = matched_prior.map(|(prior, _)| prior.sequence);
        let matched_prior_boundary_digest_prefix = matched_prior.map(|(prior, boundary_items)| {
            digest_prefix(&wire_item_prefix_digest(&prior.input_items, boundary_items))
        });

        let audit = PromptCacheWireAudit {
            sequence: snapshot.sequence,
            cohort_prefix: cohort_key.chars().take(16).collect(),
            request_digest_prefix: digest_prefix(&snapshot.request_digest),
            request_properties_digest_prefix: digest_prefix(&snapshot.request_properties_digest),
            input_item_count: snapshot.input_items.len(),
            latest_implicit_boundary_items: snapshot.latest_implicit_boundary_items,
            latest_implicit_boundary_digest_prefix: snapshot.latest_implicit_boundary_items.map(
                |boundary_items| {
                    digest_prefix(&wire_item_prefix_digest(
                        &snapshot.input_items,
                        boundary_items,
                    ))
                },
            ),
            previous_sequence: previous.map(|prior| prior.sequence),
            previous_input_item_count: previous.map(|prior| prior.input_items.len()),
            longest_common_input_items,
            previous_is_strict_prefix,
            content_block_count: snapshot.content_blocks.len(),
            previous_content_block_count: previous.map(|prior| prior.content_blocks.len()),
            longest_common_content_blocks,
            previous_content_blocks_is_strict_prefix,
            matched_prior_boundary_items,
            matched_prior_boundary_sequence,
            matched_prior_boundary_digest_prefix,
            input_item_fingerprints: wire_item_diagnostics(&snapshot.input_items),
            content_block_fingerprints: wire_item_diagnostics(&snapshot.content_blocks),
        };

        history.push_front(snapshot);
        history.truncate(OPENAI_TRACKED_WIRE_REQUESTS);
        audit
    }
}

impl PromptCacheLineageStore {
    pub(in crate::provider) fn history_mut(
        &mut self,
        cohort_key: &str,
    ) -> &mut VecDeque<PromptCacheBoundaryIdentity> {
        self.recency.retain(|key| key != cohort_key);
        self.recency.push_front(cohort_key.to_string());
        while self.recency.len() > OPENAI_TRACKED_CACHE_COHORTS {
            if let Some(stale_key) = self.recency.pop_back() {
                self.histories.remove(&stale_key);
            }
        }
        self.histories.entry(cohort_key.to_string()).or_default()
    }
}

pub(crate) fn supported_reasoning_efforts_for_model(
    adapter: &str,
    model: &str,
) -> Option<&'static [ReasoningEffort]> {
    if adapter != "xai-subscription" {
        return None;
    }

    let normalized = model.trim().to_ascii_lowercase();
    if normalized == "grok-4.5" || normalized.starts_with("grok-4.5-") {
        return Some(&[
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
        ]);
    }
    if normalized == "grok-4.3" || normalized.starts_with("grok-4.3-") {
        return Some(&[
            ReasoningEffort::Off,
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
        ]);
    }
    None
}

pub(crate) fn normalize_reasoning_effort_for_model(
    adapter: &str,
    model: &str,
    effort: Option<ReasoningEffort>,
) -> Option<ReasoningEffort> {
    if adapter != "xai-subscription" {
        return effort;
    }

    // xAI's OAuth catalog currently reports only whether an effort dial is
    // supported; it does not publish the accepted vocabulary for every
    // physical model. Keep this compatibility rule model-scoped. Native
    // reasoning models outside this allowlist must receive no `effort` field:
    // several Grok models reason by default but reject the dial with HTTP 400.
    let normalized = model.trim().to_ascii_lowercase();
    let configurable = normalized == "grok-latest"
        || normalized == "grok-4.3"
        || normalized.starts_with("grok-4.3-")
        || normalized == "grok-4.5"
        || normalized.starts_with("grok-4.5-");
    if !configurable {
        return None;
    }

    match effort {
        // Morphz's provider-neutral `max` means the strongest level available
        // on the selected physical model. Grok 4.3/4.5 call that level `high`.
        Some(ReasoningEffort::Max) => Some(ReasoningEffort::High),
        // Grok 4.5 cannot disable reasoning. Omitting the field preserves its
        // declared provider default instead of sending an invalid `none`.
        Some(ReasoningEffort::Off)
            if normalized == "grok-4.5" || normalized.starts_with("grok-4.5-") =>
        {
            None
        }
        other => other,
    }
}

pub(in crate::provider) fn hash_prompt_cache_field(hasher: &mut Sha256, value: &[u8]) {
    hasher.update(value.len().to_le_bytes());
    hasher.update(value);
}

pub(in crate::provider) fn sha256_json(value: &Value) -> [u8; 32] {
    Sha256::digest(serde_json::to_vec(value).unwrap_or_default()).into()
}

pub(in crate::provider) fn digest_prefix(digest: &[u8; 32]) -> String {
    digest
        .iter()
        .take(6)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(in crate::provider) fn prompt_cache_wire_item_kind(item: &Value) -> &'static str {
    match item.get("role").and_then(Value::as_str) {
        Some("user") => "user",
        Some("developer") => "developer",
        Some("system") => "system",
        Some("assistant") => "assistant",
        Some("tool") => "tool",
        Some(_) => "other-role",
        None => match item.get("type").and_then(Value::as_str) {
            Some("function_call_output") => "function-call-output",
            Some("function_call") => "function-call",
            Some("reasoning") => "reasoning",
            Some("message") => "message",
            Some(_) => "other-type",
            None => "unknown",
        },
    }
}

pub(in crate::provider) fn prompt_cache_wire_content_block_kind(block: &Value) -> &'static str {
    match block.get("type").and_then(Value::as_str) {
        Some("input_text") => "input-text",
        Some("input_image") => "input-image",
        Some("input_audio") => "input-audio",
        Some("input_file") => "input-file",
        Some(_) => "other-content",
        None => "unknown-content",
    }
}

pub(in crate::provider) fn prompt_cache_wire_item_is_implicitly_eligible(item: &Value) -> bool {
    matches!(
        item.get("role").and_then(Value::as_str),
        Some("user" | "tool")
    ) || item.get("type").and_then(Value::as_str) == Some("function_call_output")
}

pub(in crate::provider) fn prompt_cache_wire_snapshot(
    body: &Value,
) -> Option<PromptCacheWireSnapshot> {
    let input = body.get("input")?.as_array()?;
    let input_items = input
        .iter()
        .map(|item| {
            let encoded = serde_json::to_vec(item).unwrap_or_default();
            PromptCacheWireItemIdentity {
                kind: prompt_cache_wire_item_kind(item),
                encoded_bytes: encoded.len(),
                digest: Sha256::digest(&encoded).into(),
            }
        })
        .collect::<Vec<_>>();
    let content_blocks = input
        .iter()
        .enumerate()
        .flat_map(|(item_index, item)| {
            item.get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(move |block| {
                    let encoded = serde_json::to_vec(block).unwrap_or_default();
                    let mut hasher = Sha256::new();
                    hash_prompt_cache_field(
                        &mut hasher,
                        b"morphz.prompt-cache-wire-content-block.v1",
                    );
                    hash_prompt_cache_field(&mut hasher, &item_index.to_le_bytes());
                    hash_prompt_cache_field(&mut hasher, &encoded);
                    PromptCacheWireItemIdentity {
                        kind: prompt_cache_wire_content_block_kind(block),
                        encoded_bytes: encoded.len(),
                        digest: hasher.finalize().into(),
                    }
                })
        })
        .collect::<Vec<_>>();
    let explicit_only = body
        .pointer("/prompt_cache_options/mode")
        .and_then(Value::as_str)
        == Some("explicit");
    let latest_implicit_boundary_items = (!explicit_only)
        .then(|| {
            input
                .iter()
                .rposition(prompt_cache_wire_item_is_implicitly_eligible)
                .map(|index| index + 1)
        })
        .flatten();
    let mut request_properties = body.clone();
    request_properties.as_object_mut()?.remove("input");

    Some(PromptCacheWireSnapshot {
        sequence: 0,
        request_digest: sha256_json(body),
        request_properties_digest: sha256_json(&request_properties),
        input_items,
        content_blocks,
        latest_implicit_boundary_items,
    })
}

pub(in crate::provider) fn common_wire_item_prefix_len(
    previous: &[PromptCacheWireItemIdentity],
    current: &[PromptCacheWireItemIdentity],
) -> usize {
    previous
        .iter()
        .zip(current)
        .take_while(|(left, right)| left == right)
        .count()
}

pub(in crate::provider) fn wire_item_prefix_matches(
    previous: &[PromptCacheWireItemIdentity],
    current: &[PromptCacheWireItemIdentity],
    prefix_items: usize,
) -> bool {
    prefix_items <= previous.len()
        && prefix_items <= current.len()
        && previous[..prefix_items] == current[..prefix_items]
}

pub(in crate::provider) fn wire_item_prefix_digest(
    items: &[PromptCacheWireItemIdentity],
    prefix_items: usize,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_prompt_cache_field(&mut hasher, b"morphz.prompt-cache-wire-prefix.v1");
    for item in items.iter().take(prefix_items) {
        hash_prompt_cache_field(&mut hasher, &item.digest);
    }
    hasher.finalize().into()
}

pub(in crate::provider) fn wire_item_diagnostics(items: &[PromptCacheWireItemIdentity]) -> String {
    items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            format!(
                "{index}:{}:{}:{}",
                item.kind,
                item.encoded_bytes,
                digest_prefix(&item.digest)
            )
        })
        .collect::<Vec<_>>()
        .join(",")
}

pub(in crate::provider) fn prompt_cache_cohort_key(
    model: &str,
    reasoning_effort: Option<ReasoningEffort>,
    wire_mode: PromptCacheWireMode,
    messages: &[Message],
    tools: &[ToolDefinition],
) -> Option<String> {
    let segmented_index = messages
        .iter()
        .position(|message| segmented_model_text(message).is_some())?;
    let segmented = segmented_model_text(&messages[segmented_index])?;
    let stable_end = segmented
        .parts
        .iter()
        .position(|part| part.cache_boundary_after && !part.cache_boundary_candidate_after)?;

    let mut hasher = Sha256::new();
    hash_prompt_cache_field(&mut hasher, b"morphz.prompt-cache-cohort.v3");
    hash_prompt_cache_field(&mut hasher, model.as_bytes());
    hash_prompt_cache_field(&mut hasher, wire_mode.cohort_tag());
    hash_prompt_cache_field(
        &mut hasher,
        reasoning_effort
            .map(ReasoningEffort::as_str)
            .unwrap_or("provider_default")
            .as_bytes(),
    );
    for tool in tools {
        hash_prompt_cache_field(&mut hasher, tool.name.as_bytes());
        hash_prompt_cache_field(&mut hasher, tool.description.as_bytes());
        hash_prompt_cache_field(
            &mut hasher,
            serde_json::to_string(&tool.parameters)
                .unwrap_or_default()
                .as_bytes(),
        );
    }
    for (index, message) in messages.iter().enumerate().take(segmented_index + 1) {
        hash_prompt_cache_field(&mut hasher, message.role.as_bytes());
        if index == segmented_index {
            // A closed Delta seed includes mutable Inbox and Mind content.
            // Hash its Runtime-provided scope, not that entire snapshot.
            // Full and unmarked segmented messages keep their original key.
            if let Some(scope) = segmented.prompt_cache_key.as_deref().filter(|key| {
                crate::llm::is_delta_envelope(message) && key.starts_with("morphz-delta-v1-")
            }) {
                hash_prompt_cache_field(&mut hasher, scope.as_bytes());
            } else {
                for part in segmented.parts.iter().take(stable_end + 1) {
                    hash_prompt_cache_field(&mut hasher, part.text.as_bytes());
                }
            }
        } else {
            hash_prompt_cache_field(&mut hasher, model_visible_message_text(message).as_bytes());
            hash_prompt_cache_field(
                &mut hasher,
                message.name.as_deref().unwrap_or_default().as_bytes(),
            );
        }
    }
    let digest = format!("{:x}", hasher.finalize());
    Some(format!("morphz-v3-{}", &digest[..54]))
}

pub(in crate::provider) fn incremental_cache_boundary_candidates(
    segmented: &SegmentedModelText,
) -> Vec<(usize, PromptCacheBoundaryIdentity)> {
    let mut hasher = Sha256::new();
    let mut visible_bytes = 0usize;
    let mut candidates = Vec::new();
    for (index, part) in segmented.parts.iter().enumerate() {
        hasher.update(part.text.as_bytes());
        visible_bytes = visible_bytes.saturating_add(part.text.len());
        if part.cache_boundary_candidate_after {
            candidates.push((
                index,
                PromptCacheBoundaryIdentity {
                    visible_bytes,
                    digest: hasher.clone().finalize().into(),
                },
            ));
        }
    }
    candidates
}

pub(in crate::provider) fn prompt_cache_boundary_diagnostics(
    segmented: &SegmentedModelText,
) -> String {
    let mut hasher = Sha256::new();
    let mut visible_bytes = 0usize;
    let mut boundaries = Vec::new();
    for part in &segmented.parts {
        hasher.update(part.text.as_bytes());
        visible_bytes = visible_bytes.saturating_add(part.text.len());
        if !part.cache_boundary_after {
            continue;
        }
        let digest = hasher.clone().finalize();
        let digest_prefix = digest
            .iter()
            .take(6)
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        boundaries.push(format!("{visible_bytes}:{digest_prefix}"));
    }
    boundaries.join(",")
}

/// Select explicit breakpoints within the wire budget: fixed protocol, the
/// longest still-matching recent Inbox prefixes, and the current Inbox end.
/// Returning the current identity lets the caller remember it for the next
/// physical request without persisting cache state into Context semantics.
pub(in crate::provider) fn plan_incremental_cache_boundaries(
    segmented: &mut SegmentedModelText,
    history: &VecDeque<PromptCacheBoundaryIdentity>,
    max_breakpoints: usize,
) -> Vec<PromptCacheBoundaryIdentity> {
    let candidates = incremental_cache_boundary_candidates(segmented);
    let Some((primary_index, primary_identity)) = candidates
        .iter()
        .rev()
        .find(|(index, _)| segmented.parts[*index].cache_boundary_after)
        .or_else(|| candidates.last())
        .cloned()
    else {
        return Vec::new();
    };
    let Some((tail_index, tail_identity)) = candidates.last().cloned() else {
        return Vec::new();
    };

    for part in &mut segmented.parts {
        if part.cache_boundary_candidate_after {
            part.cache_boundary_after = false;
        }
    }
    let fixed_boundaries = segmented
        .parts
        .iter()
        .filter(|part| part.cache_boundary_after && !part.cache_boundary_candidate_after)
        .count();
    if fixed_boundaries >= max_breakpoints {
        return Vec::new();
    }
    let mut selected = HashSet::from([primary_index]);
    let mut matching_history = history
        .iter()
        .filter_map(|prior| {
            candidates
                .iter()
                .find(|(_, candidate)| candidate == prior)
                .map(|(index, candidate)| (*index, candidate.visible_bytes))
        })
        .collect::<Vec<_>>();
    matching_history.sort_by_key(|candidate| std::cmp::Reverse(candidate.1));
    matching_history.dedup_by_key(|(index, _)| *index);
    let remaining = max_breakpoints.saturating_sub(fixed_boundaries + selected.len());
    for (index, _) in matching_history
        .into_iter()
        .filter(|(index, _)| *index != primary_index)
        .take(remaining)
    {
        selected.insert(index);
    }
    if tail_index != primary_index
        && !selected.contains(&tail_index)
        && fixed_boundaries + selected.len() < max_breakpoints
    {
        selected.insert(tail_index);
    }
    for index in &selected {
        segmented.parts[*index].cache_boundary_after = true;
    }
    let mut tracked = vec![primary_identity];
    if tail_index != primary_index && selected.contains(&tail_index) {
        tracked.push(tail_identity);
    }
    tracked
}

pub(in crate::provider) fn coalesce_selected_cache_parts(
    parts: &[ModelTextPart],
) -> Vec<ModelTextPart> {
    let mut coalesced = Vec::new();
    let mut text = String::new();
    for part in parts {
        text.push_str(&part.text);
        if part.cache_boundary_after {
            coalesced.push(ModelTextPart {
                text: std::mem::take(&mut text),
                cache_boundary_after: true,
                cache_boundary_candidate_after: false,
            });
        }
    }
    if !text.is_empty() {
        coalesced.push(ModelTextPart {
            text,
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
    }
    coalesced
}

pub(in crate::provider) fn effective_model_output_tokens(
    override_tokens: Option<u32>,
    profile: Option<&ProviderModelConfig>,
) -> Option<u32> {
    override_tokens.or_else(|| {
        profile
            .and_then(|profile| profile.max_output_tokens)
            .and_then(|limit| u32::try_from(limit).ok())
    })
}

pub(in crate::provider) fn validate_anthropic_thinking(
    model: &str,
    thinking: &AnthropicThinkingConfig,
    max_output_tokens: Option<u32>,
    effort: Option<ReasoningEffort>,
) -> Result<(), ProviderError> {
    let max_tokens = max_output_tokens.unwrap_or(ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS);
    let detail = match thinking {
        AnthropicThinkingConfig::Enabled { budget_tokens, .. } if *budget_tokens < 1024 => {
            "Anthropic thinking budget_tokens must be at least 1024".to_owned()
        }
        // This profile represents standard manual thinking, not the legacy
        // beta's tool-interleaved budget spanning several physical requests.
        AnthropicThinkingConfig::Enabled { budget_tokens, .. } if *budget_tokens >= max_tokens => {
            format!("Anthropic max_tokens ({max_tokens}) must exceed thinking budget_tokens ({budget_tokens})")
        }
        AnthropicThinkingConfig::BetweenTools
            if matches!(
                effort,
                Some(ReasoningEffort::Off | ReasoningEffort::XHigh | ReasoningEffort::Max)
            ) =>
        {
            "Anthropic between_tools thinking supports only low, medium, or high effort".to_owned()
        }
        _ => return Ok(()),
    };
    Err(boxed_model_failure(ModelFailure::new(
        ModelFailureKind::InvalidModelOrRequest,
        format!("model '{model}': {detail}"),
    )))
}
