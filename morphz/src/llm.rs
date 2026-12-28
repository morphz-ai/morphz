use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::BTreeMap;
use std::sync::Arc;

mod argument_layout;
pub(crate) use argument_layout::{
    model_tool_arguments, project_function_arguments, project_tool_calls,
};

/// Runtime-facing classification of a failed physical model request.
///
/// Protocol adapters must preserve this distinction instead of flattening all
/// failures into strings.  The scheduler uses it to decide whether an
/// Objective should enter Context maintenance, wait for a Provider, or stop
/// for operator configuration.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelFailureKind {
    ContextLimit,
    RateLimited,
    /// The account's prepaid balance or subscription usage is exhausted. Unlike
    /// a short provider throttle, there is no useful near-term retry schedule
    /// for the current turn, so it must not occupy a durable Provider wait.
    QuotaExhausted,
    TransientNetwork,
    ServerUnavailable,
    Authentication,
    /// Local route or Agent account policy requires operator configuration.
    /// Endpoint health cannot resolve this pre-request admission failure.
    ProviderConfiguration,
    InvalidModelOrRequest,
    /// Local validation of a signed tool continuation failed before send.
    InvalidContinuation,
    /// HTTP response headers were accepted, but the Provider emitted no body
    /// bytes before the first-byte deadline. This is request-local latency,
    /// not evidence that the shared Provider is unavailable.
    FirstByteTimeout,
    /// At least one response-body byte was received, then the stream stopped
    /// making progress for the configured idle interval.
    StreamStalled,
    /// Runtime's optional absolute wall-clock deadline ended one physical
    /// request. This is request-local policy, not shared Provider health.
    HardDeadlineExceeded,
    /// Runtime could not admit the request before its local Provider queue
    /// deadline. No Provider request was made, so health recovery is invalid.
    ProviderQueueTimeout,
    /// Runtime stopped a reasoning-only continuation loop at its configured
    /// safety boundary. The Provider completed its requests successfully.
    ReasoningContinuationExhausted,
    /// The Provider reached its configured physical output-token boundary.
    /// This is a successful protocol terminal with unfinished model work, not
    /// a Provider failure. The current `Client` trait carries the boundary
    /// through its legacy `Result` channel so the Orchestrator can append the
    /// streamed text/reasoning prefix and issue a continuation request.
    OutputLimit,
    /// The Provider returned a standards-compliant incomplete terminal for a
    /// reason which the Runtime cannot resume automatically. This remains
    /// distinct from `failed`: it must not enter shared Provider recovery.
    IncompleteResponse,
    /// The Provider completed a syntactically valid response, but emitted
    /// neither public assistant text nor a tool call. This is a response
    /// protocol boundary, not evidence that the shared Provider is down.
    /// The Orchestrator may continue it when reasoning progress exists, or
    /// request one bounded protocol correction otherwise.
    EmptyResponse,
    /// The Provider explicitly refused the request at its safety/content
    /// policy boundary. This is request- and prompt-scoped: it must not poison
    /// shared Provider health, and compatibility gateways must not normalize
    /// it into a successful empty completion.
    SafetyRefusal,
    StreamIdleTimeout,
    Unknown,
}

impl ModelFailureKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ContextLimit => "context_limit",
            Self::RateLimited => "rate_limited",
            Self::QuotaExhausted => "quota_exhausted",
            Self::TransientNetwork => "transient_network",
            Self::ServerUnavailable => "server_unavailable",
            Self::Authentication => "authentication",
            Self::ProviderConfiguration => "provider_configuration",
            Self::InvalidModelOrRequest => "invalid_model_or_request",
            Self::InvalidContinuation => "invalid_continuation",
            Self::FirstByteTimeout => "first_byte_timeout",
            Self::StreamStalled => "stream_stalled",
            Self::HardDeadlineExceeded => "hard_deadline_exceeded",
            Self::ProviderQueueTimeout => "provider_queue_timeout",
            Self::ReasoningContinuationExhausted => "reasoning_continuation_exhausted",
            Self::OutputLimit => "output_limit",
            Self::IncompleteResponse => "incomplete_response",
            Self::EmptyResponse => "empty_response",
            Self::SafetyRefusal => "safety_refusal",
            Self::StreamIdleTimeout => "stream_idle_timeout",
            Self::Unknown => "unknown",
        }
    }

    pub const fn is_provider_transient(self) -> bool {
        matches!(
            self,
            Self::RateLimited
                | Self::TransientNetwork
                | Self::ServerUnavailable
                | Self::FirstByteTimeout
                | Self::StreamStalled
                | Self::StreamIdleTimeout
        )
    }

    /// A single slow/large request must never poison the endpoint+model
    /// circuit shared by unrelated Sessions. It may still be retried by the
    /// owning Dialogue Turn or Objective.
    pub const fn is_request_scoped_latency(self) -> bool {
        matches!(
            self,
            Self::FirstByteTimeout | Self::StreamStalled | Self::HardDeadlineExceeded
        )
    }

    /// A physical request boundary from which the owning Activation may
    /// continue using already streamed public text or reasoning state.
    pub const fn is_resumable_request_boundary(self) -> bool {
        self.is_request_scoped_latency() || matches!(self, Self::OutputLimit)
    }

    /// Whether a failed physical request should enter the durable Provider
    /// recovery loop for an Objective.
    ///
    /// Authentication remains recoverable because refreshing the credential
    /// preserves the immutable physical request binding. A malformed request
    /// or unsupported model does not: a small health probe can succeed while
    /// the original request keeps returning HTTP 400, and a newly selected
    /// model must acquire a new binding on a new Attempt. Such failures must
    /// therefore stop the current turn instead of entering Provider recovery.
    /// ContextLimit is handled separately by Context maintenance.
    pub const fn uses_provider_recovery(self) -> bool {
        !matches!(
            self,
            Self::ContextLimit
                | Self::ProviderConfiguration
                | Self::InvalidModelOrRequest
                | Self::InvalidContinuation
                | Self::QuotaExhausted
                | Self::HardDeadlineExceeded
                | Self::ProviderQueueTimeout
                | Self::ReasoningContinuationExhausted
                | Self::OutputLimit
                | Self::IncompleteResponse
                | Self::EmptyResponse
                | Self::SafetyRefusal
        )
    }

    pub const fn requires_configuration(self) -> bool {
        matches!(
            self,
            Self::Authentication | Self::ProviderConfiguration | Self::InvalidModelOrRequest
        )
    }
}

/// Structured error emitted by first-class Provider adapters.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelFailure {
    pub kind: ModelFailureKind,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

impl ModelFailure {
    pub fn new(kind: ModelFailureKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            http_status: None,
            provider_code: None,
            retry_after_secs: None,
        }
    }

    pub fn with_http_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    pub fn with_provider_code(mut self, code: Option<String>) -> Self {
        self.provider_code = code;
        self
    }

    pub fn with_retry_after(mut self, seconds: Option<u64>) -> Self {
        self.retry_after_secs = seconds;
        self
    }

    /// Compatibility classifier for custom Client implementations that have
    /// not yet adopted `ModelFailure`.  First-class adapters should construct
    /// the structured value directly; this fallback deliberately recognizes
    /// only stable cross-provider phrases.
    pub fn classify_message(message: impl Into<String>) -> Self {
        let message = message.into();
        let normalized = message.to_ascii_lowercase();
        let kind = if contains_any(
            &normalized,
            &[
                "context_length_exceeded",
                "maximum context length",
                "max context length",
                "context window",
                "too many input tokens",
                "input token limit",
                "prompt is too long",
                "request too large",
                "上下文长度",
                "上下文上限",
                "输入 token 超",
            ],
        ) {
            ModelFailureKind::ContextLimit
        } else if contains_any(
            &normalized,
            &[
                "stop_reason=refusal",
                "stop reason refusal",
                "safety refusal",
                "content filter refusal",
            ],
        ) {
            ModelFailureKind::SafetyRefusal
        } else if contains_any(
            &normalized,
            &[
                "subscription:free-usage-exhausted",
                "free-usage-exhausted",
                "insufficient_quota",
                "insufficient_balance",
                "insufficient balance",
                "quota exceeded",
                "usage limit reached",
                "reached your usage limit",
                "usage limit for this billing cycle",
                "quota will be refreshed in the next cycle",
                "used all the included free usage",
                "individual quota reached",
            ],
        ) {
            ModelFailureKind::QuotaExhausted
        } else if contains_any(&normalized, &["429", "rate limit", "too many requests"]) {
            ModelFailureKind::RateLimited
        } else if contains_any(
            &normalized,
            &["first byte timeout", "first-byte timeout", "首字节超时"],
        ) {
            ModelFailureKind::FirstByteTimeout
        } else if contains_any(
            &normalized,
            &["stream stalled", "stream_stalled", "流已停滞"],
        ) {
            ModelFailureKind::StreamStalled
        } else if contains_any(
            &normalized,
            &["hard deadline exceeded", "hard_deadline_exceeded"],
        ) {
            ModelFailureKind::HardDeadlineExceeded
        } else if contains_any(
            &normalized,
            &[
                "401",
                "403",
                "unauthorized",
                "forbidden",
                "invalid api key",
                "authentication",
            ],
        ) {
            ModelFailureKind::Authentication
        } else if contains_any(
            &normalized,
            &[
                "model_not_found",
                "model not found",
                "unknown model",
                "invalid model",
                "invalid request",
            ],
        ) {
            ModelFailureKind::InvalidModelOrRequest
        } else if contains_any(
            &normalized,
            &[
                "neither non-empty content nor a tool call",
                "neither nonempty content nor a tool call",
                "既没有非空正文，也没有工具调用",
            ],
        ) {
            ModelFailureKind::EmptyResponse
        } else if contains_any(
            &normalized,
            &[
                "connection refused",
                "connection reset",
                "connection closed",
                "dns error",
                "failed to lookup address",
                "no route to host",
                "network is unreachable",
                "tcp connect error",
            ],
        ) {
            ModelFailureKind::TransientNetwork
        } else if contains_any(
            &normalized,
            &["idle timeout", "timed out", "timeout awaiting response"],
        ) {
            ModelFailureKind::StreamIdleTimeout
        } else if contains_any(
            &normalized,
            &["http 500", "http 502", "http 503", "http 504"],
        ) {
            ModelFailureKind::ServerUnavailable
        } else {
            ModelFailureKind::Unknown
        };
        Self::new(kind, message)
    }
}

impl std::fmt::Display for ModelFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ModelFailure {}

/// Failure while resolving one immutable physical model binding.
///
/// This boundary is typed because an unavailable account is a Provider/auth
/// condition, a malformed route is operator configuration, and a Store/lock
/// failure is Runtime infrastructure. Flattening them into one String caused
/// unavailable accounts to be reported as unrelated Runtime internal errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelAttemptBindingError {
    AccountUnavailable(String),
    Configuration(String),
    Runtime(String),
}

impl ModelAttemptBindingError {
    pub fn account_unavailable(message: impl Into<String>) -> Self {
        Self::AccountUnavailable(message.into())
    }

    pub fn configuration(message: impl Into<String>) -> Self {
        Self::Configuration(message.into())
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self::Runtime(message.into())
    }
}

impl std::fmt::Display for ModelAttemptBindingError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AccountUnavailable(message)
            | Self::Configuration(message)
            | Self::Runtime(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for ModelAttemptBindingError {}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack.contains(needle))
}

/// Normalized reasoning control forwarded by every first-class Morphz
/// protocol adapter. `None` is intentionally represented by `Option`: when
/// unset, Morphz omits the native field and preserves the model's own default.
/// Providers may still reject levels unsupported by a particular model.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    #[serde(rename = "none", alias = "off", alias = "disabled")]
    Off,
    Low,
    Medium,
    High,
    XHigh,
    Max,
}

/// Immutable controls frozen for one physical model Attempt.
///
/// The outer `Option` distinguishes "this caller did not bind a policy" from
/// an explicit `None`, which means preserve the Provider/model default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelRequestOptions {
    pub reasoning_effort: Option<Option<ReasoningEffort>>,
    /// Native output controls for this physical Attempt. Requesting a schema
    /// is not evidence that a compatible endpoint enforces it: Session IO
    /// still validates the returned business value against its frozen binding.
    pub output_encoding: Option<ModelOutputEncoding>,
    /// Explicit carrier selection, independent of output schema and annotation
    /// mode. None preserves the Provider default and the original tool list.
    pub tool_choice: Option<ModelToolChoice>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelToolChoice {
    None,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelOutputEncoding {
    /// Legacy syntax-only mode, including its frozen tool-choice behavior.
    JsonObject,
    /// The complete output schema is sent as a native API parameter, not
    /// merely printed in Context. This does not change the function directory
    /// or choose whether work calls are allowed in the current Evaluation.
    JsonSchema {
        name: String,
        schema: serde_json::Value,
        strict: bool,
    },
}

impl ReasoningEffort {
    pub const ALL: [Self; 6] = [
        Self::Off,
        Self::Low,
        Self::Medium,
        Self::High,
        Self::XHigh,
        Self::Max,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "none",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::XHigh => "xhigh",
            Self::Max => "max",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "none" | "off" | "disabled" => Some(Self::Off),
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::XHigh),
            "max" | "maximum" => Some(Self::Max),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Message {
    pub role: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(rename = "tool_call_id", skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(rename = "tool_calls", skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

/// Ephemeral provider-envelope marker for one logical text message whose
/// canonical text is split into transport-only content parts. The marker is
/// assembled immediately before a model request and is never persisted as
/// conversational text. Providers without explicit content-boundary support
/// concatenate the parts and observe exactly the original message.
pub const MODEL_SEGMENTED_TEXT_MESSAGE_NAME: &str = "__morphz_segmented_text__";
/// A segmented Context with a separately replaceable request tail. Only
/// the closed prefix participates in the cohort, not the current evaluation.
pub(crate) const MODEL_DELTA_TAIL_NAME: &str = "__morphz_delta_tail__";
/// Verified execution stream. Each part is one immutable Responses item.
pub(crate) const MODEL_APPEND_DELTA_NAME: &str = "__morphz_append_delta__";
/// An ephemeral layout hint on a freshly measured snapshot following an
/// Observation retirement. Never a durable seed, role, tool or permission.
pub(crate) const MODEL_RETIRED_SEED_NAME: &str = "__morphz_retired_seed__";
pub(crate) fn is_delta_envelope(message: &Message) -> bool {
    matches!(
        message.name.as_deref(),
        Some(MODEL_DELTA_TAIL_NAME | MODEL_RETIRED_SEED_NAME | MODEL_APPEND_DELTA_NAME)
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelTextPart {
    pub text: String,
    #[serde(default)]
    pub cache_boundary_after: bool,
    /// Provider-neutral structural boundary that may be selected by a
    /// request-local cache planner. This metadata is transport-only and is
    /// never emitted in the Provider request or model-visible text.
    #[serde(default)]
    pub cache_boundary_candidate_after: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SegmentedModelText {
    /// Transport-only. The first mandatory part is a closed Mind prefix,
    /// followed by the rest of the same snapshot, never an appended event.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mind_prefix: bool,
    pub parts: Vec<ModelTextPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
}

impl SegmentedModelText {
    /// Only for a marked Delta envelope. Two mandatory parts encode one
    /// logical seed. Appendable observations are optional cache candidates.
    pub(crate) fn has_split_seed(&self) -> bool {
        self.parts.len() >= 2
            && self.parts[..2]
                .iter()
                .all(|part| part.cache_boundary_after && !part.cache_boundary_candidate_after)
    }

    pub fn visible_text(&self) -> String {
        self.parts.iter().map(|part| part.text.as_str()).collect()
    }
}

pub fn segmented_text_message(
    role: impl Into<String>,
    content: SegmentedModelText,
) -> Result<Message, serde_json::Error> {
    Ok(Message {
        role: role.into(),
        content: serde_json::to_string(&content)?,
        name: Some(MODEL_SEGMENTED_TEXT_MESSAGE_NAME.to_string()),
        tool_call_id: None,
        tool_calls: None,
    })
}

pub fn segmented_model_text(message: &Message) -> Option<SegmentedModelText> {
    matches!(
        message.name.as_deref(),
        Some(
            MODEL_SEGMENTED_TEXT_MESSAGE_NAME
                | MODEL_DELTA_TAIL_NAME
                | MODEL_RETIRED_SEED_NAME
                | MODEL_APPEND_DELTA_NAME
        )
    )
    .then(|| serde_json::from_str(&message.content).ok())
    .flatten()
}

pub fn model_visible_message_text(message: &Message) -> String {
    segmented_model_text(message)
        .map(|content| content.visible_text())
        .unwrap_or_else(|| message.content.clone())
}

/// Ephemeral provider-envelope marker. This message is assembled from
/// Event-backed attachment metadata immediately before a model request and is
/// never persisted as conversational text.
pub const MODEL_ATTACHMENT_MESSAGE_NAME: &str = "__morphz_model_attachments__";

/// Ephemeral marker carrying Provider-native state that is required to
/// continue a tool-calling response. The Runtime persists the typed value at
/// the assistant-call boundary, then reconstructs this marker immediately
/// before the next physical model request. It is protocol state, not Context
/// content, and must never be compiled into Mind, Inbox, Recall, or visible
/// conversation text.
pub const PROVIDER_CONTINUATION_MESSAGE_NAME: &str = "__morphz_provider_continuation__";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "protocol", rename_all = "kebab-case")]
pub enum ProviderContinuation {
    /// OpenAI-compatible Chat providers such as DeepSeek require the exact
    /// assistant `reasoning_content` to accompany the assistant tool_calls
    /// message on the next request.
    OpenaiChat { reasoning_content: String },
    /// The Responses protocol represents continuation state as output items.
    /// Keep the complete Provider-authored JSON so opaque fields such as
    /// `encrypted_content` survive without Morphz interpreting them.
    OpenaiResponses { reasoning_items: Vec<JsonValue> },
    /// Anthropic requires the assistant content blocks that accompany a
    /// tool-use response to be replayed in their original order. Keep the
    /// complete native block sequence so signed thinking and interleaved
    /// redacted_thinking are not reconstructed from normalized text/tools.
    AnthropicMessages { blocks: Vec<JsonValue> },
    /// Gemini `generateContent` can attach a thought signature to any Part.
    /// Keep the complete native Part sequence when available so signatures on
    /// text/thought Parts and the original interleaving survive a tool turn.
    /// Older persisted continuations contain only `function_calls`.
    GeminiContent {
        function_calls: Vec<GeminiFunctionCallContinuation>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        parts: Vec<JsonValue>,
    },
}

pub(crate) fn anthropic_signed_thinking(block: &JsonValue) -> bool {
    let signature_field = match block.get("type").and_then(JsonValue::as_str) {
        Some("thinking") => "signature",
        Some("redacted_thinking") => "data",
        _ => return false,
    };
    block
        .get(signature_field)
        .and_then(JsonValue::as_str)
        .is_some_and(|value| !value.is_empty())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GeminiFunctionCallContinuation {
    /// Stable Runtime ID used only to associate this opaque state with the
    /// normalized ToolCall that crossed the execution boundary.
    pub tool_call_id: String,
    /// Exact Provider-authored `functionCall` object.
    pub function_call: JsonValue,
    /// Exact sibling `thoughtSignature`, when Gemini emitted one. Parallel
    /// calls are allowed to leave later entries unsigned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

pub fn provider_continuation_message(
    continuation: ProviderContinuation,
) -> Result<Message, serde_json::Error> {
    Ok(Message {
        role: "system".to_string(),
        content: serde_json::to_string(&continuation)?,
        name: Some(PROVIDER_CONTINUATION_MESSAGE_NAME.to_string()),
        tool_call_id: None,
        tool_calls: None,
    })
}

pub fn provider_continuation(message: &Message) -> Option<ProviderContinuation> {
    (message.name.as_deref() == Some(PROVIDER_CONTINUATION_MESSAGE_NAME))
        .then(|| serde_json::from_str(&message.content).ok())
        .flatten()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelAttachment {
    pub name: String,
    pub media_type: String,
    pub data_base64: String,
}

pub fn attachment_message(attachments: Vec<ModelAttachment>) -> Result<Message, serde_json::Error> {
    attachment_envelope(&attachments)
}

// Only the Artifact Store can bind an image to its verified content digest.
// Keep the tool/plugin contract and the decoded byte budget unchanged.
#[derive(Serialize, Deserialize)]
pub(crate) struct BoundAttachment {
    #[serde(flatten)]
    pub attachment: ModelAttachment,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_ref: Option<String>,
}

pub(crate) fn attachment_envelope<T: Serialize>(
    attachments: &[T],
) -> Result<Message, serde_json::Error> {
    Ok(Message {
        role: "user".to_string(),
        content: serde_json::to_string(&attachments)?,
        name: Some(MODEL_ATTACHMENT_MESSAGE_NAME.to_string()),
        tool_call_id: None,
        tool_calls: None,
    })
}

pub fn model_attachments(message: &Message) -> Option<Vec<ModelAttachment>> {
    (message.name.as_deref() == Some(MODEL_ATTACHMENT_MESSAGE_NAME))
        .then(|| serde_json::from_str(&message.content).unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub r#type: String,
    pub function: FunctionCall,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FunctionCall {
    pub name: String,
    pub arguments: String,
}

/// Physical model and wire format only. Routes with more than one
/// destination must agree on a tool projection before account selection.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectionModel {
    pub protocol: crate::config::ModelProtocol,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub content: String,
    pub tool_calls: Vec<ToolCallRepr>,
}

/// A direct completion that keeps Provider-native state needed by the next
/// request. `Response` remains the normalized convenience result; callers
/// performing their own tool loop must use this state-carrying entry point.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelCompletion {
    pub response: Response,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_continuation: Option<ProviderContinuation>,
}

/// Normalized representation of actual usage reported by a Provider for one model request.
///
/// These values are billing and audit facts, not local Prompt estimates presented as exact.
/// `raw` retains the original Provider usage object so normalization cannot lose new fields.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, schemars::JsonSchema)]
pub struct ModelUsage {
    /// All input tokens counted by the Provider, including cache hits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    /// Ordinary input tokens that were neither read from nor written to the Provider cache,
    /// when the protocol reports those categories separately.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncached_input_tokens: Option<u64>,
    /// Input tokens read from the Provider cache, when the protocol distinguishes them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    /// Input tokens written to the Provider cache, when the protocol distinguishes them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    /// Subset of output tokens used for reasoning, when the protocol distinguishes them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub raw: Vec<JsonValue>,
}

impl ModelUsage {
    pub fn has_usage(&self) -> bool {
        self.input_tokens.is_some()
            || self.uncached_input_tokens.is_some()
            || self.cached_input_tokens.is_some()
            || self.cache_write_input_tokens.is_some()
            || self.output_tokens.is_some()
            || self.reasoning_tokens.is_some()
            || self.total_tokens.is_some()
            || !self.raw.is_empty()
    }

    /// Merges usage returned in multiple streaming segments. Scalar fields take the latest present
    /// value, while all raw Provider objects are retained for complete audit of segmented usage such
    /// as Anthropic's.
    pub fn merge_from(&mut self, newer: &Self) {
        self.input_tokens = newer.input_tokens.or(self.input_tokens);
        self.uncached_input_tokens = newer.uncached_input_tokens.or(self.uncached_input_tokens);
        self.cached_input_tokens = newer.cached_input_tokens.or(self.cached_input_tokens);
        self.cache_write_input_tokens = newer
            .cache_write_input_tokens
            .or(self.cache_write_input_tokens);
        self.output_tokens = newer.output_tokens.or(self.output_tokens);
        self.reasoning_tokens = newer.reasoning_tokens.or(self.reasoning_tokens);
        self.total_tokens = newer.total_tokens.or(self.total_tokens);
        self.raw.extend(newer.raw.iter().cloned());
        // Protocols such as Anthropic may report input and output usage at opposite ends of a stream
        // without a total. When both parts are original Provider facts, their arithmetic sum remains
        // exact and must not appear as zero in statistics.
        if self.total_tokens.is_none() {
            self.total_tokens = self
                .input_tokens
                .zip(self.output_tokens)
                .map(|(input, output)| input.saturating_add(output));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ModelFailure, ModelFailureKind, ModelUsage};

    #[test]
    fn insufficient_balance_failure_is_not_authentication_or_request_syntax() {
        for message in [
            "Insufficient Balance (request_id: fixture-request)",
            r#"{"error":{"code":"insufficient_balance"}}"#,
            r#"{"error":{"code":"invalid_request_error","message":"Insufficient Balance"}}"#,
        ] {
            let failure = ModelFailure::classify_message(message);
            assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
            assert_eq!(failure.message, message);
            assert!(!failure.kind.uses_provider_recovery());
            assert!(!failure.kind.requires_configuration());
        }
    }

    #[test]
    fn split_provider_usage_merges_into_an_exact_total() {
        let mut usage = ModelUsage {
            input_tokens: Some(10),
            raw: vec![serde_json::json!({"input_tokens": 10})],
            ..Default::default()
        };
        usage.merge_from(&ModelUsage {
            output_tokens: Some(4),
            raw: vec![serde_json::json!({"output_tokens": 4})],
            ..Default::default()
        });
        assert_eq!(usage.total_tokens, Some(14));
        assert_eq!(usage.raw.len(), 2);
    }

    #[test]
    fn deterministic_invalid_requests_do_not_enter_provider_health_recovery() {
        assert!(!ModelFailureKind::ProviderConfiguration.uses_provider_recovery());
        assert!(ModelFailureKind::ProviderConfiguration.requires_configuration());
        assert!(!ModelFailureKind::InvalidModelOrRequest.uses_provider_recovery());
        assert!(!ModelFailureKind::QuotaExhausted.uses_provider_recovery());
        assert!(!ModelFailureKind::ContextLimit.uses_provider_recovery());
        assert!(!ModelFailureKind::HardDeadlineExceeded.uses_provider_recovery());
        assert!(!ModelFailureKind::ProviderQueueTimeout.uses_provider_recovery());
        assert!(!ModelFailureKind::ReasoningContinuationExhausted.uses_provider_recovery());
        assert!(!ModelFailureKind::OutputLimit.uses_provider_recovery());
        assert!(!ModelFailureKind::IncompleteResponse.uses_provider_recovery());
        assert!(!ModelFailureKind::EmptyResponse.uses_provider_recovery());
        assert!(!ModelFailureKind::SafetyRefusal.uses_provider_recovery());
        assert!(ModelFailureKind::Authentication.uses_provider_recovery());
        assert!(ModelFailureKind::TransientNetwork.uses_provider_recovery());
        assert!(ModelFailureKind::ServerUnavailable.uses_provider_recovery());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ModelStreamEvent {
    Started,
    TextDelta {
        text: String,
    },
    /// A provisional display replacement, not a committed answer. A native
    /// message's phase can change at its authoritative terminal. Consumers
    /// must replace this attempt's draft rather than append a second answer.
    TextSnapshot {
        text: String,
    },
    /// Native message identity/phase, kept separate from the legacy flattened
    /// text stream. `text` is supplied only by an authoritative item terminal.
    /// Internal transport metadata: never broadcast it as presentation text.
    ProviderMessageItem {
        index: usize,
        id: Option<String>,
        phase: Option<String>,
        text: Option<String>,
    },
    /// Indexed companion to TextDelta for consumers with an explicit native
    /// message binding. It does not add another copy to Response.content.
    ProviderMessageDelta {
        index: usize,
        content_index: usize,
        text: String,
    },
    /// A provider-authored summary of its reasoning process. This is a
    /// transient presentation channel: callers must not merge it into the
    /// assistant reply or persist it as conversation content.
    ReasoningSummaryDelta {
        text: String,
    },
    /// Provider explicitly closed its reasoning-summary item, while the
    /// overall response may still be waiting for public text or tool calls.
    ReasoningSummaryCompleted,
    /// Observed Provider reasoning activity, without private reasoning bytes.
    /// Consumers may name the current phase but must not invent a summary.
    ReasoningStarted,
    ReasoningCompleted,
    /// Opaque protocol state needed to continue a Provider tool-call turn.
    /// The Orchestrator consumes this event internally; unlike a reasoning
    /// summary, it must never be published to presentation clients.
    ProviderContinuation {
        #[schemars(with = "JsonValue")]
        continuation: ProviderContinuation,
    },
    ToolCallStarted {
        index: usize,
        id: String,
        name: String,
    },
    /// Ephemeral rate telemetry from timed provider fragments. Contains no
    /// argument bytes; neither a tool delta nor billable usage. The source
    /// clock is independent of the eventual publication time of this event.
    ToolArgumentSample {
        estimated_tokens: u64,
        sampled_at_ms: i64,
    },
    ToolArgumentsDelta {
        index: usize,
        delta: String,
    },
    ToolCallCompleted {
        index: usize,
    },
    Usage {
        usage: ModelUsage,
    },
    /// The Provider ended this physical response in the protocol's distinct
    /// `incomplete` state. This is presentation/control progress, not a stream
    /// failure; the Orchestrator decides whether the reason is resumable.
    Incomplete {
        reason: String,
    },
    Completed,
    Failed {
        message: String,
    },
}

pub type ModelStreamSender = tokio::sync::mpsc::UnboundedSender<ModelStreamEvent>;

/// Confidence of Prompt-token measurement, independent of specific Provider names.
///
/// Even a real tokenizer remains an estimate when the Provider's actual chat template is unknown and
/// therefore cannot be marked exact.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum PromptTokenAccuracy {
    Exact,
    LocalTokenizerEstimate,
    UsageCalibratedEstimate,
    #[default]
    HeuristicEstimate,
}

impl PromptTokenAccuracy {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::LocalTokenizerEstimate => "local-tokenizer-estimate",
            Self::UsageCalibratedEstimate => "usage-calibrated-estimate",
            Self::HeuristicEstimate => "heuristic-estimate",
        }
    }
}

/// Token measurement for one complete Prompt about to be sent to a model.
///
/// `source` identifies provenance and `accuracy` separates exact counts from estimates so the runtime
/// never presents an approximation as exact. `tokens` covers the full request: messages, System
/// Prompt, and tool definitions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PromptTokenCount {
    pub tokens: usize,
    pub source: String,
    pub model: String,
    #[serde(default)]
    pub accuracy: PromptTokenAccuracy,
    #[serde(default)]
    pub base_estimate_tokens: usize,
    #[serde(default)]
    pub calibration_key: Option<u64>,
    /// Calibration shape formed by Provider protocol, model, and tool definitions. On completion
    /// usage, the client uses it to verify that the sent request still matches the pre-request
    /// measurement anchor.
    #[serde(default)]
    pub calibration_shape: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolCallRepr {
    pub id: String,
    pub r#type: String,
    pub func_name: String,
    pub arguments: String,
}

/// Runtime facts available while resolving one physical model request. These
/// identifiers are routing inputs only; they never become model-visible prompt
/// text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelRequestContext {
    pub context_id: String,
    pub session_id: String,
    pub attempt_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
    #[serde(default)]
    pub required_capabilities: Vec<String>,
}

/// Optional decoded-binary ceilings for one physical model request. Missing
/// values are deliberately unknown rather than guessed. The Runtime combines
/// a binding's declared limits with host policy by taking the stricter value
/// for each dimension.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ModelInputLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attachments: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attachment_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_total_bytes: Option<usize>,
}

impl ModelInputLimits {
    pub fn stricter(self, other: Self) -> Self {
        fn minimum(left: Option<usize>, right: Option<usize>) -> Option<usize> {
            match (left, right) {
                (Some(left), Some(right)) => Some(left.min(right)),
                (Some(value), None) | (None, Some(value)) => Some(value),
                (None, None) => None,
            }
        }
        Self {
            max_attachments: minimum(self.max_attachments, other.max_attachments),
            max_attachment_bytes: minimum(self.max_attachment_bytes, other.max_attachment_bytes),
            max_total_bytes: minimum(self.max_total_bytes, other.max_total_bytes),
        }
    }

    pub fn is_unspecified(&self) -> bool {
        self.max_attachments.is_none()
            && self.max_attachment_bytes.is_none()
            && self.max_total_bytes.is_none()
    }
}

/// Immutable physical identity of a Model Attempt. A retry may only change
/// these fields by creating and persisting a new binding revision explicitly.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelAttemptBinding {
    pub requested_alias: String,
    pub route_id: String,
    pub route_revision: String,
    pub provider_instance_id: String,
    pub auth_account_id: String,
    pub physical_model: String,
    pub protocol: String,
    pub provider_adapter: String,
    pub provider_adapter_version: String,
    pub endpoint: String,
    /// Durable Session that owns this request. Provider adapters may project
    /// a stable, opaque derivative for upstream conversation affinity; the
    /// raw identifier is never added to model-visible prompt text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_session_id: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Endpoint-scoped catalog evidence, frozen only for media-bearing requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_input_modalities: Option<Vec<crate::config::InputModality>>,
    /// Exact limits declared for this physical model. Empty means the service
    /// did not declare them; it does not mean unlimited.
    #[serde(default, skip_serializing_if = "ModelInputLimits::is_unspecified")]
    pub model_input_limits: ModelInputLimits,
}

/// Secret-free result of an explicit operator probe against one immutable
/// physical model binding. A failed catalog lookup or health request remains
/// data in this receipt so CLI, HTTP and Dashboard present the same diagnosis.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelRouteDiagnostic {
    pub checked_at: chrono::DateTime<chrono::Utc>,
    pub binding: ModelAttemptBinding,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub discovered_models: Vec<String>,
    /// Exact capacity fields returned alongside the corresponding model row.
    /// Missing fields remain `None`; the Runtime never fills them from model
    /// names or a built-in capacity table.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub discovered_model_profiles: BTreeMap<String, crate::config::ProviderModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_error: Option<String>,
    pub health_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_error: Option<String>,
}

/// Secret-free result of an explicit operator check against one Provider
/// account. Account checks do not require a Model Route: OAuth establishes the
/// account first, and model discovery/selection is a separate operator step.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderAccountDiagnostic {
    pub checked_at: chrono::DateTime<chrono::Utc>,
    pub provider_instance_id: String,
    pub auth_account_id: String,
    pub protocol: String,
    pub provider_adapter: String,
    pub provider_adapter_version: String,
    pub endpoint: String,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub discovered_models: Vec<String>,
    /// Exact capacity fields returned alongside the corresponding model row.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub discovered_model_profiles: BTreeMap<String, crate::config::ProviderModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probed_model: Option<String>,
    pub health_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_error: Option<String>,
}

#[async_trait::async_trait]
pub trait Client: Send + Sync {
    /// Replace the effective Provider/Account/Route catalog for subsequent
    /// requests. Direct clients keep the conservative default; routed clients
    /// use this after control-plane mutations so a completed OAuth login is
    /// usable without restarting the Runtime.
    fn replace_provider_catalog(&self, _config: &crate::config::AppConfig) -> Result<(), String> {
        Err("current model client does not support runtime Provider route updates".to_string())
    }

    /// Attach the Runtime's provider authentication authority after Secret
    /// Store and durable storage have both been constructed. Routed clients
    /// use it to materialize OAuth authorization for one immutable binding.
    fn attach_provider_auth_manager(
        &self,
        _manager: Arc<crate::provider::auth::ProviderAuthManager>,
    ) {
    }

    /// Attach the Runtime's durable provider-account authority after physical
    /// storage has been constructed. Direct clients intentionally ignore it;
    /// routed clients use it for affinity, cooldown and refresh fencing.
    fn attach_provider_account_state_store(
        &self,
        _store: Arc<dyn crate::memory::ProviderAccountStateStore>,
    ) {
    }

    /// Attach the durable Agent-to-Provider-Account authority. Direct clients
    /// intentionally ignore it; routed clients use it to ensure that a model
    /// request can consume only accounts explicitly assigned to the owning
    /// Agent, independently from the request Principal.
    fn attach_agent_provider_binding_store(
        &self,
        _store: Arc<dyn crate::memory::AgentProviderBindingStore>,
    ) {
    }

    /// Stable Runtime resource identity used for shared backoff and durable
    /// Objective waits.  Custom clients may keep the conservative default;
    /// first-class protocol adapters include endpoint, protocol and model.
    fn provider_resource_key(&self) -> String {
        "model-provider:default".to_string()
    }

    /// Stable circuit-breaker resource for an explicitly requested logical
    /// model. It is resolved before the physical request binding so an
    /// unavailable Runtime primary route cannot block an Evaluation that is
    /// explicitly assigned to another model.
    fn provider_resource_key_for_requested_model(&self, _requested_model: Option<&str>) -> String {
        self.provider_resource_key()
    }

    /// Stable Runtime resource identity for one already-bound physical
    /// request. Routing and model selection may change while a request is in
    /// flight, so recovery attribution must use the immutable binding rather
    /// than recomputing the process-wide current selection afterwards.
    fn provider_resource_key_for_binding(&self, binding: &ModelAttemptBinding) -> String {
        binding.provider_instance_id.clone()
    }

    async fn bind_media_inputs(
        &self,
        _binding: &mut ModelAttemptBinding,
    ) -> Result<(), crate::model_input::ModelInputError> {
        Ok(())
    }

    /// Account for the subset actually carried by a bound provider. Custom
    /// clients without a media projection retain the full host accounting.
    fn bound_model_input_usage(
        &self,
        _binding: &ModelAttemptBinding,
        _messages: &[Message],
        host: crate::model_input::ModelInputUsage,
    ) -> Result<crate::model_input::ModelInputUsage, crate::model_input::ModelInputError> {
        Ok(host)
    }

    /// An unknown route retains the complete tool contract.
    fn tool_projection_models(&self, _requested_model: &str) -> Vec<ProjectionModel> {
        Vec::new()
    }

    /// Whether this logical route opts into the bounded
    /// Structured ContextDelta cache transport. The representation remains one
    /// User message; no ordinary assistant/tool transcript is substituted for
    /// Morphz's Context semantics.
    fn prefers_structured_delta_cache_transport(&self, _requested_model: Option<&str>) -> bool {
        false
    }

    /// True only when all candidates can put the replaceable Delta state
    /// in its own physical item. Other routes retain the ordinary block chain.
    fn separates_delta_state(&self, _requested_model: &str) -> bool {
        false
    }

    /// Whether dropping an in-flight completion future reliably cancels its
    /// underlying I/O.
    ///
    /// This is deliberately independent from streaming support. Compatibility
    /// clients may implement an async trait method with synchronously blocking
    /// work inside it; awaiting such a client directly would let one bad
    /// implementation pin a Tokio worker past the Runtime deadline. The
    /// default therefore stays conservative and lets the Orchestrator isolate
    /// the call on a dedicated OS thread. Native async protocol adapters should
    /// opt in so a Tokio timeout can drop the reqwest future and close the
    /// actual HTTP request rather than merely abandoning a receiver.
    fn supports_async_cancellation(&self) -> bool {
        false
    }

    /// Current process-local model selected for subsequent requests.
    fn model(&self) -> Option<String> {
        None
    }

    /// Change the model for subsequent requests. Runtime callers must validate
    /// the requested value against the operator-configured model catalog.
    fn set_model(&self, _model: &str) -> Result<(), String> {
        Err("current model client does not support runtime model switching".to_string())
    }

    /// Whether an Agent may explicitly delegate an Evaluation to this model.
    /// The operator-selected primary model is always allowed; direct clients
    /// expose no additional routes unless they override this method.
    fn model_is_agent_allowed(&self, model: &str) -> bool {
        self.model().as_deref() == Some(model.trim())
    }

    /// Current process-local reasoning override. `None` means provider/model
    /// default and therefore emits no protocol-specific request field.
    fn reasoning_effort(&self) -> Option<ReasoningEffort> {
        None
    }

    /// Change the reasoning override for subsequent requests. Implementations
    /// without a controllable native protocol should return a clear error.
    fn set_reasoning_effort(&self, _effort: Option<ReasoningEffort>) -> Result<(), String> {
        Err("current model client does not support dynamic reasoning-effort changes".to_string())
    }

    /// Concrete reasoning effort actually sent for a bound physical model.
    fn effective_reasoning_effort_for_binding(
        &self,
        binding: &ModelAttemptBinding,
        requested: Option<ReasoningEffort>,
    ) -> Option<ReasoningEffort> {
        crate::provider::normalize_reasoning_effort_for_model(
            &binding.provider_adapter,
            &binding.physical_model,
            requested,
        )
    }

    /// Resolve one immutable physical binding before request-state persistence.
    /// Basic clients return a single-resource binding; routed clients override
    /// this to choose a Provider Instance and Auth Account.
    async fn bind_model_attempt(
        &self,
        request: &ModelRequestContext,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        let model = self.model().unwrap_or_else(|| "unknown".to_string());
        Ok(ModelAttemptBinding {
            requested_alias: model.clone(),
            route_id: "direct".to_string(),
            route_revision: "direct-v1".to_string(),
            provider_instance_id: self.provider_resource_key(),
            auth_account_id: "direct".to_string(),
            physical_model: model,
            protocol: "custom".to_string(),
            provider_adapter: "direct-client".to_string(),
            provider_adapter_version: "1".to_string(),
            endpoint: self.provider_resource_key(),
            request_session_id: (!request.session_id.trim().is_empty())
                .then(|| request.session_id.clone()),
            capabilities: Vec::new(),
            observed_input_modalities: None,
            model_input_limits: ModelInputLimits::default(),
        })
    }

    /// Resolve an explicit logical route without mutating the process-wide
    /// primary model. Routed clients override this; a direct client accepts
    /// only its already configured model.
    async fn bind_requested_model_attempt(
        &self,
        request: &ModelRequestContext,
        requested_model: Option<&str>,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        if let Some(requested) = requested_model
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let configured = self
                .model()
                .map(|model| model.trim().to_string())
                .filter(|model| !model.is_empty());
            let matches_direct_client = configured
                .as_deref()
                .is_some_and(|configured| requested == configured)
                || (configured.is_none() && requested == "direct");
            if !matches_direct_client {
                return Err(ModelAttemptBindingError::configuration(format!(
                    "Direct Model Client is bound only to model '{}' and cannot select '{requested}' for this evaluation",
                    configured.as_deref().unwrap_or("direct")
                )));
            }
        }
        self.bind_model_attempt(request).await
    }

    /// Explicit control-plane diagnosis for one logical route and optional
    /// account. Implementations must not silently change the process-wide
    /// selected model while running the probe.
    async fn diagnose_model_route(
        &self,
        _alias: &str,
        _account_id: Option<&str>,
    ) -> Result<ModelRouteDiagnostic, Box<dyn std::error::Error + Send + Sync>> {
        Err("current model client does not support Model Route diagnostics".into())
    }

    /// Discover and optionally probe one Provider account without requiring a
    /// pre-existing Model Route.
    async fn diagnose_provider_account(
        &self,
        _account_id: &str,
        _model: Option<&str>,
    ) -> Result<ProviderAccountDiagnostic, Box<dyn std::error::Error + Send + Sync>> {
        Err("current model client does not support Provider Account diagnostics".into())
    }

    /// Measures a complete Prompt locally before completion. Implementations must not add remote
    /// requests to core evaluation.
    async fn count_prompt_tokens(
        &self,
        _scope: &str,
        _messages: &[Message],
        _tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(None)
    }

    /// Measures a Prompt for an explicitly requested logical model without
    /// binding an Evaluation attempt. The default preserves direct-client
    /// behavior; routed clients override this to resolve the logical route
    /// entirely in memory. Token measurement is advisory and must never
    /// mutate durable account affinity or perform remote authentication.
    async fn count_prompt_tokens_for_requested_model(
        &self,
        scope: &str,
        _requested_model: Option<&str>,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, Box<dyn std::error::Error + Send + Sync>> {
        self.count_prompt_tokens(scope, messages, tools).await
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>>;

    /// Carries this turn's pre-request measurement so protocol adapters can feed usage back into
    /// subsequent local estimates.
    async fn create_completion_measured(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _measurement: Option<PromptTokenCount>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        self.create_completion(messages, tools).await
    }

    /// Unified streaming entry point. Adapters with native streaming should override this method;
    /// other implementations get lossless atomic fallback while callers consume normalized Events.
    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        let _ = stream.send(ModelStreamEvent::Started);
        match self
            .create_completion_measured(messages, tools, measurement)
            .await
        {
            Ok(response) => {
                if !response.content.is_empty() {
                    let _ = stream.send(ModelStreamEvent::TextDelta {
                        text: response.content.clone(),
                    });
                }
                for (index, call) in response.tool_calls.iter().enumerate() {
                    let _ = stream.send(ModelStreamEvent::ToolCallStarted {
                        index,
                        id: call.id.clone(),
                        name: call.func_name.clone(),
                    });
                    let _ = stream.send(ModelStreamEvent::ToolArgumentsDelta {
                        index,
                        delta: call.arguments.clone(),
                    });
                    let _ = stream.send(ModelStreamEvent::ToolCallCompleted { index });
                }
                let _ = stream.send(ModelStreamEvent::Completed);
                Ok(response)
            }
            Err(error) => {
                let _ = stream.send(ModelStreamEvent::Failed {
                    message: error.to_string(),
                });
                Err(error)
            }
        }
    }

    /// Non-UI entry point for callers that manage a Provider tool loop outside
    /// Runtime. It uses the streaming contract internally so opaque signed
    /// state is returned with the normalized response instead of discarded.
    async fn create_completion_with_state(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<ModelCompletion, Box<dyn std::error::Error + Send + Sync>> {
        let (stream, mut events) = tokio::sync::mpsc::unbounded_channel();
        let response = self
            .create_completion_measured_stream(messages, tools, None, stream)
            .await?;
        let mut provider_continuation = None;
        while let Ok(event) = events.try_recv() {
            if let ModelStreamEvent::ProviderContinuation { continuation } = event {
                provider_continuation = Some(continuation);
            }
        }
        Ok(ModelCompletion {
            response,
            provider_continuation,
        })
    }

    /// Execute against a previously persisted immutable binding. Implementors
    /// that expose only one physical client can safely use the default.
    async fn create_completion_bound_stream(
        &self,
        _binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        self.create_completion_measured_stream(messages, tools, measurement, stream)
            .await
    }

    /// Execute against a persisted binding and an immutable Evaluation policy.
    /// The default preserves compatibility with custom Clients that do not
    /// expose native reasoning controls. A newly requested native schema must
    /// never be silently discarded by that compatibility path.
    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
        options: ModelRequestOptions,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        if matches!(
            options.output_encoding,
            Some(ModelOutputEncoding::JsonSchema { .. })
        ) || options.tool_choice.is_some()
        {
            let error = ModelFailure::new(
                ModelFailureKind::InvalidModelOrRequest,
                "This model client does not implement the requested native output controls; they were not silently discarded",
            );
            let _ = stream.send(ModelStreamEvent::Failed {
                message: error.to_string(),
            });
            return Err(Box::new(error));
        }
        self.create_completion_bound_stream(binding, messages, tools, measurement, stream)
            .await
    }

    /// Small request used exclusively to confirm shared Provider health.
    /// Implementations should not reuse an application request or its large
    /// Context as a recovery probe.
    async fn probe_health(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let _response = self
            .create_completion(
                vec![Message {
                    role: "user".to_string(),
                    content: "Reply MORPHZ_OK.".to_string(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                Vec::new(),
            )
            .await?;
        Ok(())
    }

    /// Probe the logical Provider resource represented by an immutable
    /// binding. Single-resource clients can use their ordinary probe; routed
    /// clients must not let a later model selection redirect the probe or
    /// select an account outside the binding's Agent authorization.
    async fn probe_health_bound(
        &self,
        _binding: &ModelAttemptBinding,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.probe_health().await
    }
}
