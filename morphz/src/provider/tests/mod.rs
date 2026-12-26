pub(super) use super::*;
pub(super) use crate::llm::{
    attachment_message, segmented_text_message, FunctionCall, ModelTextPart, SegmentedModelText,
    ToolCall,
};
pub(super) use axum::{
    body::Body,
    http::StatusCode,
    response::Response as AxumResponse,
    routing::{get, post},
    Json, Router,
};
pub(super) use std::sync::atomic::{AtomicUsize, Ordering};

#[path = "media.rs"]
mod media_inputs;
mod protocol_and_streaming;
mod wire_and_catalog;

impl ProtocolClient {
    /// Run Runtime-captured requests through the stateful production codec,
    /// without a transport or credentials.
    pub(crate) fn test_responses_sequence(
        batches: Vec<(Vec<Message>, Vec<ToolDefinition>)>,
    ) -> Vec<Value> {
        let model = "pressure-test";
        let mut provider = ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://proxy.invalid/v1".into(),
            ..Default::default()
        };
        provider.models.insert(
            model.into(),
            ProviderModelConfig {
                prompt_cache_strategy: PromptCacheStrategy::Delta,
                ..Default::default()
            },
        );
        let client = Self::new_with_adapter(
            &provider,
            "openai-codex",
            model.into(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        batches
            .into_iter()
            .map(|(messages, tools)| {
                let prepared = client
                    .prepare_prompt_cache_messages(model, messages, &tools, None, true)
                    .unwrap();
                client.request_for_model(model, &prepared, &tools)
            })
            .collect()
    }
}

pub(super) fn sse(body: &'static str) -> AxumResponse {
    AxumResponse::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from(body))
        .unwrap()
}

pub(super) fn gated_sse(
    chunks: Vec<&'static str>,
    gate: Arc<tokio::sync::Semaphore>,
) -> AxumResponse {
    let body = futures_util::stream::unfold(
        (chunks.into_iter(), true, gate),
        |(mut chunks, first, gate)| async move {
            let chunk = chunks.next()?;
            if !first {
                gate.acquire()
                    .await
                    .expect("test gate must remain open")
                    .forget();
            }
            Some((
                Ok::<_, std::convert::Infallible>(chunk.to_string()),
                (chunks, false, gate),
            ))
        },
    );
    AxumResponse::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(body))
        .unwrap()
}

pub(super) fn gated_first_sse(
    chunks: Vec<&'static str>,
    gate: Arc<tokio::sync::Semaphore>,
) -> AxumResponse {
    let body = futures_util::stream::unfold(
        (chunks.into_iter(), gate),
        |(mut chunks, gate)| async move {
            gate.acquire()
                .await
                .expect("test gate must remain open")
                .forget();
            let chunk = chunks.next()?;
            Some((
                Ok::<_, std::convert::Infallible>(chunk.to_string()),
                (chunks, gate),
            ))
        },
    );
    AxumResponse::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(body))
        .unwrap()
}

pub(super) fn messages() -> Vec<Message> {
    vec![
        Message {
            role: "system".to_string(),
            content: "system".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: "call-1".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "read_file".to_string(),
                    arguments: "{\"path\":\"README.md\"}".to_string(),
                },
            }]),
        },
        Message {
            role: "tool".to_string(),
            content: "contents".to_string(),
            name: Some("read_file".to_string()),
            tool_call_id: Some("call-1".to_string()),
            tool_calls: None,
        },
    ]
}

pub(super) fn discriminated_schedule_tool() -> ToolDefinition {
    ToolDefinition {
        name: "schedule_tx".to_string(),
        description: "Inspect or pause a schedule".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "operations": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "oneOf": [
                            {
                                "type": "object",
                                "properties": {
                                    "op": {"const": "inspect"},
                                    "schedule_id": {"type": "string"}
                                },
                                "required": ["op", "schedule_id"],
                                "additionalProperties": false
                            },
                            {
                                "type": "object",
                                "properties": {
                                    "op": {"const": "pause"},
                                    "schedule_id": {"type": "string"},
                                    "expected_revision": {"type": "integer", "minimum": 1}
                                },
                                "required": ["op", "schedule_id", "expected_revision"],
                                "additionalProperties": false
                            }
                        ]
                    }
                }
            },
            "required": ["operations"],
            "additionalProperties": false
        }),
    }
}

pub(super) fn contains_keyword(value: &Value, keyword: &str, in_properties: bool) -> bool {
    match value {
        Value::Array(values) => values
            .iter()
            .any(|value| contains_keyword(value, keyword, false)),
        Value::Object(object) => object.iter().any(|(key, value)| {
            (!in_properties && key == keyword)
                || contains_keyword(value, keyword, key == "properties")
        }),
        _ => false,
    }
}

pub(super) fn tools() -> Vec<ToolDefinition> {
    vec![ToolDefinition {
        name: "read_file".to_string(),
        description: "read".to_string(),
        parameters: json!({"type":"object"}),
    }]
}

pub(super) fn incremental_context_message(provisional_key: &str, observations: &[&str]) -> Message {
    let mut parts = vec![
        ModelTextPart {
            text: "stable-system-and-protocol".to_string(),
            cache_boundary_after: true,
            cache_boundary_candidate_after: false,
        },
        ModelTextPart {
            text: " (inbox".to_string(),
            cache_boundary_after: observations.is_empty(),
            cache_boundary_candidate_after: observations.is_empty(),
        },
    ];
    for (index, observation) in observations.iter().enumerate() {
        parts.push(ModelTextPart {
            text: format!(" (observation {observation})"),
            cache_boundary_after: index + 1 == observations.len(),
            cache_boundary_candidate_after: true,
        });
    }
    parts.push(ModelTextPart {
        text: ") dynamic-tail".to_string(),
        cache_boundary_after: false,
        cache_boundary_candidate_after: false,
    });
    segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts,
            prompt_cache_key: Some(provisional_key.to_string()),
        },
    )
    .unwrap()
}

pub(super) fn explicit_breakpoint_texts(request: &Value) -> Vec<String> {
    request
        .pointer("/input/1/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| block.get("prompt_cache_breakpoint").is_some())
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .collect()
}

pub(super) fn prepare_incremental_request(
    history: &mut VecDeque<PromptCacheBoundaryIdentity>,
    provisional_key: &str,
    observations: &[&str],
    wire_mode: PromptCacheWireMode,
) -> (Value, String) {
    let mut messages = vec![
        Message {
            role: "system".to_string(),
            content: "stable system".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        incremental_context_message(provisional_key, observations),
    ];
    let cohort_key =
        prompt_cache_cohort_key("gpt-5.6-sol", None, wire_mode, &messages, &[]).unwrap();
    let mut segmented = segmented_model_text(&messages[1]).unwrap();
    segmented.prompt_cache_key = Some(cohort_key.clone());
    if wire_mode.plans_cache_boundaries() {
        for current in plan_incremental_cache_boundaries(
            &mut segmented,
            history,
            OPENAI_MAX_EXPLICIT_CACHE_BOUNDARIES,
        ) {
            history.retain(|prior| prior != &current);
            history.push_front(current);
        }
        history.truncate(OPENAI_TRACKED_CACHE_BOUNDARIES);
    }
    messages[1].content = serde_json::to_string(&segmented).unwrap();
    (
        build_openai_responses_request(
            media::InputPolicy::new(ModelProtocol::OpenaiResponses, "", "", None),
            "gpt-5.6-sol",
            None,
            None,
            &messages,
            &[],
            wire_mode,
        ),
        cohort_key,
    )
}

pub(super) fn model_visible_responses_contract(request: &Value) -> Value {
    let mut input = Vec::<Value>::new();
    for message in request.get("input").and_then(Value::as_array).unwrap() {
        let role = message.get("role").unwrap();
        let content = match message.get("content").unwrap() {
            Value::String(text) => text.clone(),
            Value::Array(blocks) => blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect::<String>(),
            other => panic!("unexpected Responses content: {other}"),
        };
        if let Some(previous) = input.last_mut().filter(|previous| {
            previous.get("role") == Some(role)
                && previous.get("content").is_some_and(Value::is_string)
        }) {
            previous["content"] = json!(format!(
                "{}{}",
                previous["content"].as_str().unwrap(),
                content
            ));
        } else {
            input.push(json!({"role": role, "content": content}));
        }
    }
    json!({
        "model": request.get("model").unwrap(),
        "input": input,
        "tools": request.get("tools").cloned().unwrap_or_else(|| json!([])),
    })
}

pub(super) fn json_sha256(value: &Value) -> String {
    format!("{:x}", Sha256::digest(serde_json::to_vec(value).unwrap()))
}

pub(super) fn record_wire_audit(
    store: &mut PromptCacheWireAuditStore,
    request: &Value,
) -> PromptCacheWireAudit {
    store.record(
        request["prompt_cache_key"].as_str().unwrap(),
        prompt_cache_wire_snapshot(request).unwrap(),
    )
}
