pub(in crate::provider) use crate::config::{
    AnthropicThinkingConfig, AppConfig, ChatTokenLimitParameter, CredentialConfig,
    CredentialSource, LlmConfig, ModelProtocol, PromptCacheStrategy, ProviderConfig,
    ProviderModelConfig,
};
pub(in crate::provider) use crate::llm::{
    anthropic_signed_thinking, model_attachments, model_visible_message_text,
    provider_continuation, segmented_model_text, Client, GeminiFunctionCallContinuation, Message,
    ModelAttachment, ModelAttemptBinding, ModelFailure, ModelFailureKind, ModelStreamEvent,
    ModelStreamSender, ModelTextPart, ModelUsage, PromptTokenAccuracy, PromptTokenCount,
    ProviderContinuation, ReasoningEffort, Response, SegmentedModelText, ToolCallRepr,
    ToolDefinition, MODEL_ATTACHMENT_MESSAGE_NAME, PROVIDER_CONTINUATION_MESSAGE_NAME,
};
pub(in crate::provider) use base64::Engine;
pub(in crate::provider) use futures_util::StreamExt;
pub(in crate::provider) use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, RETRY_AFTER, USER_AGENT,
};
pub(in crate::provider) use serde_json::{json, Value};
pub(in crate::provider) use sha2::{Digest, Sha256};
pub(in crate::provider) use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
pub(in crate::provider) use std::hash::{Hash, Hasher};
pub(in crate::provider) use std::io::Read;
pub(in crate::provider) use std::process::{Command, Stdio};
pub(in crate::provider) use std::sync::{Arc, Mutex, RwLock};
pub(in crate::provider) use std::time::Duration;

pub mod auth;
pub(crate) mod cache_evidence;
mod chat_token_limit;
mod claude_oauth;
pub mod control;
pub(crate) mod gemini_schema;
pub(crate) mod gemini_usage;
mod media;
pub(crate) mod responses_work;
pub(crate) fn media_endpoint_hash(endpoint: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(endpoint.trim().trim_end_matches('/').as_bytes())
    )
}
#[cfg(test)]
mod native_message_tests;
#[cfg(test)]
mod native_output_tests;
mod reasoning;
mod refresh_diagnostics;
pub(crate) use reasoning::{
    common_reasoning_efforts, common_reasoning_efforts_typed, default_reasoning_effort_for_levels,
    default_reasoning_effort_for_model, model_reasoning_efforts, resolve_reasoning_effort,
};
pub mod routing;

pub(crate) type ProviderError = Box<dyn std::error::Error + Send + Sync>;
pub type ConfiguredClient = (Arc<dyn Client>, SelectedProvider);

mod catalog_and_credentials;
mod errors_and_cache;
mod protocol_client;
mod streaming;
mod wire_codecs;

pub(crate) use self::catalog_and_credentials::{
    antigravity_request_user_agent, resolve_credential, DiscoveredProviderModel,
    MissingProviderCredential, ANTIGRAVITY_DAILY_BASE_URL, ANTIGRAVITY_PRODUCTION_BASE_URL,
};
pub use self::catalog_and_credentials::{
    build_configured_client, builtin_provider_catalog, delete_keychain_credential,
    store_keychain_credential, ProviderProbe, SelectedProvider,
};
pub(crate) use self::errors_and_cache::{
    normalize_reasoning_effort_for_model, supported_reasoning_efforts_for_model, ProtocolClient,
};
pub(crate) use self::protocol_client::{discover_protocol_models, probe_protocol_client};
pub use self::protocol_client::{list_provider_models, probe_provider};

pub(in crate::provider) use self::catalog_and_credentials::{
    codex_client_version, discovered_model_profile, parse_antigravity_model_catalog,
    resolve_provider_credential, response_body_preview,
};
pub(in crate::provider) use self::errors_and_cache::{
    boxed_model_failure, coalesce_selected_cache_parts, effective_model_output_tokens,
    http_model_failure, incomplete_reason, incremental_cache_boundary_candidates,
    plan_incremental_cache_boundaries, prompt_cache_boundary_diagnostics, prompt_cache_cohort_key,
    prompt_cache_wire_snapshot, provider_empty_response, provider_incomplete_response,
    provider_protocol_failure, provider_retry_delay, provider_safety_refusal,
    provider_stream_error, request_model_failure, retry_after_seconds, validate_anthropic_thinking,
    PromptCacheLineageStore, PromptCacheWireAudit, PromptCacheWireAuditStore, PromptCacheWireMode,
    PromptUsageAnchor, ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS, ANTHROPIC_MAX_CACHE_BREAKPOINTS,
    OPENAI_MAX_EXPLICIT_CACHE_BOUNDARIES, OPENAI_TRACKED_CACHE_BOUNDARIES,
};
#[cfg(test)]
pub(in crate::provider) use self::errors_and_cache::{
    explicit_bad_request_context_limit, PromptCacheBoundaryIdentity,
};
pub(in crate::provider) use self::protocol_client::{
    anthropic_usage, gemini_function_object_ref, openai_responses_has_explicit_refusal,
    subtract_optional, GeminiFunctionRef,
};
#[cfg(test)]
pub(in crate::provider) use self::protocol_client::{
    apply_signed_token_delta, prompt_calibration_shape, serialized_request_token_estimate,
    signed_token_delta, HEURISTIC_IMAGE_INPUT_TOKENS,
};
#[cfg(test)]
pub(in crate::provider) use self::streaming::sse_data;
pub(in crate::provider) use self::streaming::{parse_sse_frame, take_sse_frame, StreamAccumulator};
pub(in crate::provider) use self::wire_codecs::{
    adapt_codex_request, anthropic_message_cache_slots, anthropic_system_text,
    apply_output_encoding, apply_tool_choice, build_request, build_request_with_prompt_cache,
    ensure_nonempty, gemini_finish_failure, normalize_tool_result_batches, parse_response,
    validate_anthropic_native_blocks, validate_gemini_native_parts,
};
#[cfg(test)]
pub(in crate::provider) use self::wire_codecs::{
    build_anthropic_request, build_gemini_request, build_openai_chat_request,
    build_openai_responses_request, gemini_attachment_part, parse_anthropic_response,
    parse_gemini_response, parse_openai_chat_response, parse_openai_responses_response,
};

#[cfg(test)]
mod conformance;
#[cfg(test)]
mod tests;
