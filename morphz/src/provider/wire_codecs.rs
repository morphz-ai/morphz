use super::*;

pub(in crate::provider) fn apply_output_encoding(
    protocol: ModelProtocol,
    request: &mut Value,
    encoding: Option<crate::llm::ModelOutputEncoding>,
) -> Result<(), ProviderError> {
    let Some(encoding) = encoding else {
        return Ok(());
    };
    if let crate::llm::ModelOutputEncoding::JsonSchema {
        name,
        schema,
        strict,
    } = encoding
    {
        // Forward exactly the bound schema. Never silently replace it with
        // json_object, strip constraints, put it in a prompt, or disable work
        // tools. A compatible service may reject or fail to enforce this
        // request; neither HTTP success nor a format echo proves conformance.
        let format = json!({"name":name,"schema":schema,"strict":strict});
        match protocol {
            ModelProtocol::OpenaiChat => {
                request["response_format"] = json!({
                    "type":"json_schema", "json_schema":format
                });
            }
            ModelProtocol::OpenaiResponses => {
                let mut format = format;
                format["type"] = json!("json_schema");
                request["text"]["format"] = format;
            }
            ModelProtocol::AnthropicMessages => {
                request["output_config"]["format"] = json!({
                    "type":"json_schema", "schema":schema
                });
            }
            ModelProtocol::GeminiContent => {
                request["generationConfig"]["responseMimeType"] = json!("application/json");
                request["generationConfig"]["responseJsonSchema"] = schema;
            }
        }
        return Ok(());
    }
    match protocol {
        ModelProtocol::OpenaiChat => {
            request["response_format"] = json!({"type":"json_object"});
            if request.get("tools").is_some() { request["tool_choice"] = json!("none"); }
        }
        ModelProtocol::OpenaiResponses => {
            request["text"]["format"] = json!({"type":"json_object"});
            if request.get("tools").is_some() { request["tool_choice"] = json!("none"); }
        }
        ModelProtocol::GeminiContent => {
            request["generationConfig"]["responseMimeType"] = json!("application/json");
            if request.get("tools").is_some() {
                request["toolConfig"]["functionCallingConfig"]["mode"] = json!("NONE");
            }
        }
        ModelProtocol::AnthropicMessages => return Err(Box::new(ModelFailure::new(
            ModelFailureKind::InvalidModelOrRequest,
            "The selected Provider adapter has no verified native JSON output transport; Session IO did not silently downgrade its output contract",
        ))),
    }
    Ok(())
}

pub(in crate::provider) fn apply_tool_choice(
    protocol: ModelProtocol,
    request: &mut Value,
    choice: Option<crate::llm::ModelToolChoice>,
) -> Result<(), ProviderError> {
    let Some(crate::llm::ModelToolChoice::None) = choice else {
        return Ok(());
    };
    // Keep the complete directory byte-for-byte. The caller explicitly chose
    // a single Evaluation value; these settings are not inferred from metadata.
    match protocol {
        ModelProtocol::OpenaiResponses | ModelProtocol::OpenaiChat => {
            request["tool_choice"] = json!("none");
        }
        ModelProtocol::GeminiContent => {
            request["toolConfig"]["functionCallingConfig"]["mode"] = json!("NONE");
        }
        ModelProtocol::AnthropicMessages => {
            request["tool_choice"] = json!({"type":"none"});
        }
    }
    Ok(())
}

pub(in crate::provider) fn build_request(
    protocol: ModelProtocol,
    model: &str,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
) -> Value {
    build_request_with_prompt_cache(
        media::InputPolicy::new(protocol, "", model, None),
        model,
        max_output_tokens,
        reasoning_effort,
        messages,
        tools,
        PromptCacheWireMode::ImplicitText,
    )
}

pub(in crate::provider) fn build_request_with_prompt_cache(
    policy: media::InputPolicy,
    model: &str,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
    prompt_cache_wire_mode: PromptCacheWireMode,
) -> Value {
    match policy.protocol {
        ModelProtocol::OpenaiChat => build_openai_chat_request(
            policy,
            model,
            max_output_tokens,
            reasoning_effort,
            messages,
            tools,
            prompt_cache_wire_mode,
        ),
        ModelProtocol::OpenaiResponses => build_openai_responses_request(
            policy,
            model,
            max_output_tokens,
            reasoning_effort,
            messages,
            tools,
            prompt_cache_wire_mode,
        ),
        ModelProtocol::AnthropicMessages => build_anthropic_request(
            policy,
            model,
            max_output_tokens,
            reasoning_effort,
            messages,
            tools,
            prompt_cache_wire_mode,
        ),
        ModelProtocol::GeminiContent => build_gemini_request(
            policy,
            max_output_tokens,
            reasoning_effort,
            messages,
            tools,
            prompt_cache_wire_mode,
        ),
    }
}

/// OpenAI and Gemini require every result for one assistant tool-call
/// batch before the conversation may continue with a user message. Morphz keeps
/// media payloads in transport-only user messages immediately after the tool
/// result that produced them, so a parallel batch can otherwise become:
///
/// assistant(A, B), tool(A), image(A), tool(B), image(B)
///
/// Strict Chat-compatible gateways reject that transcript because image(A)
/// begins a new user turn while B is still unanswered. Preserve the relative
/// order of both result sets, but place every result before the batch's media
/// messages. The transformation is idempotent and deliberately validates the
/// complete batch rather than hiding a genuinely missing or duplicated result.
pub(in crate::provider) fn normalize_tool_result_batches(
    messages: Vec<Message>,
) -> Result<Vec<Message>, ProviderError> {
    let message_count = messages.len();
    let mut pending = VecDeque::from(messages);
    let mut normalized = Vec::with_capacity(message_count);

    while let Some(message) = pending.pop_front() {
        let expected_ids = if message.role == "assistant" {
            message
                .tool_calls
                .as_deref()
                .unwrap_or_default()
                .iter()
                .map(|call| call.id.clone())
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        normalized.push(message);
        if expected_ids.is_empty() {
            continue;
        }

        let expected = expected_ids.iter().cloned().collect::<HashSet<_>>();
        if expected.len() != expected_ids.len() || expected.contains("") {
            return Err(format!(
                "Runtime cannot assemble a tool continuation: assistant tool-call IDs must be non-empty and unique ({expected_ids:?})"
            )
            .into());
        }

        let mut seen = HashSet::with_capacity(expected.len());
        let mut results = Vec::with_capacity(expected.len());
        let mut attachments = Vec::new();
        while let Some(next) = pending.front() {
            if next.role == "tool" {
                let result_id = next
                    .tool_call_id
                    .as_deref()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        "Runtime cannot assemble a tool continuation: a tool result has no tool_call_id"
                            .to_string()
                    })?;
                if !expected.contains(result_id) {
                    return Err(format!(
                        "Runtime cannot assemble a tool continuation: result '{result_id}' does not belong to assistant batch {expected_ids:?}"
                    )
                    .into());
                }
                if !seen.insert(result_id.to_string()) {
                    return Err(format!(
                        "Runtime cannot assemble a tool continuation: result '{result_id}' is duplicated"
                    )
                    .into());
                }
                results.push(pending.pop_front().expect("front was inspected"));
                continue;
            }
            if next.name.as_deref() == Some(MODEL_ATTACHMENT_MESSAGE_NAME) && !results.is_empty() {
                attachments.push(pending.pop_front().expect("front was inspected"));
                continue;
            }
            break;
        }

        if seen != expected {
            let missing = expected_ids
                .iter()
                .filter(|id| !seen.contains(id.as_str()))
                .cloned()
                .collect::<Vec<_>>();
            return Err(format!(
                "Runtime cannot assemble a tool continuation: missing results for {missing:?}"
            )
            .into());
        }
        normalized.extend(results);
        normalized.extend(attachments);
    }

    Ok(normalized)
}

pub(in crate::provider) fn build_openai_chat_request(
    policy: media::InputPolicy,
    model: &str,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
    prompt_cache_wire_mode: PromptCacheWireMode,
) -> Value {
    let mut converted = Vec::new();
    let mut pending_continuation = None;
    for message in messages {
        if let Some(continuation) = provider_continuation(message) {
            pending_continuation = Some(continuation);
            continue;
        }
        if let Some(attachments) = model_attachments(message) {
            let content = attachments
                .iter()
                .map(|a| policy.encode(a))
                .collect::<Vec<_>>();
            converted.push(json!({"role": "user", "content": content}));
            continue;
        }
        if let Some(segmented) = segmented_model_text(message) {
            let content = if prompt_cache_wire_mode.emits_content_blocks() {
                Value::Array(
                    segmented
                        .parts
                        .into_iter()
                        .filter(|part| !part.text.is_empty())
                        .map(|part| json!({"type": "text", "text": part.text}))
                        .collect(),
                )
            } else {
                Value::String(segmented.parts.into_iter().map(|part| part.text).collect())
            };
            converted.push(json!({"role": message.role, "content": content}));
            continue;
        }
        let mut converted_message = serde_json::to_value(message).unwrap_or_else(|_| json!({}));
        if message.role == "assistant" {
            if let Some(ProviderContinuation::OpenaiChat { reasoning_content }) =
                pending_continuation.take()
            {
                converted_message["reasoning_content"] = json!(reasoning_content);
            }
        }
        converted.push(converted_message);
    }
    let mut request = json!({"model": model, "messages": converted});
    if let Some(max_tokens) = max_output_tokens {
        request["max_completion_tokens"] = json!(max_tokens);
    }
    if let Some(effort) = reasoning_effort {
        request["reasoning_effort"] = json!(effort.as_str());
    }
    if !tools.is_empty() {
        request["tools"] = Value::Array(
            tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.parameters,
                        }
                    })
                })
                .collect(),
        );
    }
    request
}

pub(in crate::provider) fn build_openai_responses_request(
    policy: media::InputPolicy,
    model: &str,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
    prompt_cache_wire_mode: PromptCacheWireMode,
) -> Value {
    let mut input = Vec::new();
    let mut prompt_cache_key = None;
    let mut has_explicit_breakpoint = false;
    for message in messages {
        if let Some(continuation) = provider_continuation(message) {
            if let ProviderContinuation::OpenaiResponses { reasoning_items } = continuation {
                input.extend(reasoning_items);
            }
            continue;
        }
        if let Some(attachments) = model_attachments(message) {
            input.push(json!({
                "role": "user",
                "content": attachments.iter().map(|a| policy.encode(a)).collect::<Vec<_>>(),
            }));
            continue;
        }
        if let Some(mut segmented) = segmented_model_text(message) {
            // Only the leading segment receives the provider's routing key.
            // Later fragments around native images share that same cohort.
            if prompt_cache_key.is_none() {
                prompt_cache_key = segmented.prompt_cache_key.clone();
            }
            if prompt_cache_wire_mode == PromptCacheWireMode::ImplicitContentBoundaries
                && segmented.mind_prefix
                && crate::llm::is_delta_envelope(message)
                && segmented.has_split_seed()
                // An already two-part seed keeps its existing rebase policy.
                && segmented.parts.get(2).is_some_and(|p| {
                    p.cache_boundary_after && !p.cache_boundary_candidate_after
                })
            {
                // Keep one closed Mind item. Sending each old Inbox chunk as
                // another item can cost the next rebase its entire Mind hit.
                // Keep the original blocks, in order, in a single second item.
                // Never attach a temporary receipt to either closed item.
                // Removing it on the very next user turn would otherwise
                // invalidate the whole Inbox item again.
                let fixed = segmented
                    .parts
                    .iter()
                    .take_while(|p| p.cache_boundary_after && !p.cache_boundary_candidate_after)
                    .count();
                let mut seed = segmented
                    .parts
                    .drain(..fixed)
                    .map(|part| json!({"type":"input_text","text":part.text}));
                let head = seed.next().expect("split seed has at least two parts");
                input.push(json!({"role": message.role, "content": [head]}));
                input.push(json!({"role": message.role, "content": seed.collect::<Vec<_>>()}));
                if segmented.parts.is_empty() {
                    continue;
                }
            }
            if prompt_cache_wire_mode == PromptCacheWireMode::ImplicitMessageBoundaries {
                // Do not reuse the explicit-breakpoint planner here. Its
                // moving four-boundary window would regroup old text as the
                // Inbox grows, invalidating an otherwise identical prefix.
                input.extend(
                    segmented
                        .parts
                        .into_iter()
                        .filter(|part| !part.text.is_empty())
                        .map(|part| {
                            json!({
                                "role": message.role,
                                "content": part.text,
                            })
                        }),
                );
            } else if prompt_cache_wire_mode == PromptCacheWireMode::ImplicitContentBoundaries
                && message.name.as_deref() == Some(crate::llm::MODEL_APPEND_DELTA_NAME)
            {
                // Keep the exact input_text shape of the original seed. No
                // previous item, including the last, grows on continuation.
                for part in segmented.parts {
                    input.push(json!({
                        "role": message.role,
                        "content": [{"type":"input_text","text":part.text}]
                    }));
                }
            } else if prompt_cache_wire_mode == PromptCacheWireMode::ImplicitContentBoundaries {
                // A tool wake, follow-up and explicit evaluation must agree
                // on every earlier item boundary. Never put a new fact inside
                // a previously closed item, even when returning to dialogue.
                let split_tail = crate::llm::is_delta_envelope(message);
                let split_seed = split_tail && segmented.has_split_seed();
                // A rebase has no append-only history yet. Keep the receipt
                // as its own content block in the volatile item, preserving
                // the older complete Mind item. On continuation keep the
                // evaluation separate, so the growing Inbox stays reusable.
                let join_receipt = split_seed
                    && message.name.as_deref() == Some(crate::llm::MODEL_RETIRED_SEED_NAME)
                    && segmented.parts.len() == 3
                    && segmented.parts[0].text.len() >= segmented.parts[1].text.len()
                    && segmented.parts[2]
                        .text
                        .starts_with("\n(current-response-annotations ");
                let mut content = Vec::new();
                let mut tail = false;
                for (index, part) in segmented.parts.into_iter().enumerate() {
                    if part.text.is_empty() {
                        continue;
                    }
                    let start_tail = split_tail && !tail && !part.cache_boundary_after;
                    if (split_tail && !tail && !join_receipt || split_seed && index == 1)
                        && !content.is_empty()
                    {
                        input.push(json!({"role": message.role, "content": content}));
                        content.clear();
                    }
                    tail |= start_tail;
                    content.push(json!({"type": "input_text", "text": part.text}));
                }
                if !content.is_empty() {
                    input.push(json!({"role": message.role, "content": content}));
                }
            } else {
                let selected_parts = coalesce_selected_cache_parts(&segmented.parts);
                if prompt_cache_wire_mode.emits_content_blocks() {
                    let content = selected_parts
                        .into_iter()
                        .map(|part| {
                            let mut block = json!({
                                "type": "input_text",
                                "text": part.text,
                            });
                            if part.cache_boundary_after
                                && prompt_cache_wire_mode.emits_explicit_breakpoints()
                            {
                                block["prompt_cache_breakpoint"] = json!({"mode": "explicit"});
                                has_explicit_breakpoint = true;
                            }
                            block
                        })
                        .collect::<Vec<_>>();
                    input.push(json!({"role": message.role, "content": content}));
                } else {
                    input.push(json!({
                        "role": message.role,
                        "content": segmented.visible_text(),
                    }));
                }
            }
            continue;
        }
        if message.role == "tool" {
            input.push(json!({
                "type": "function_call_output",
                "call_id": message.tool_call_id,
                "output": message.content,
            }));
            continue;
        }
        if !message.content.is_empty() {
            input.push(json!({"role": message.role, "content": message.content}));
        }
        for call in message.tool_calls.as_deref().unwrap_or_default() {
            input.push(json!({
                "type": "function_call",
                "call_id": call.id,
                "name": call.function.name,
                "arguments": call.function.arguments,
            }));
        }
    }
    let mut request = json!({"model": model, "input": input});
    if has_explicit_breakpoint {
        request["prompt_cache_options"] = json!({"mode": "explicit", "ttl": "30m"});
    }
    if let Some(prompt_cache_key) = prompt_cache_key {
        request["prompt_cache_key"] = json!(prompt_cache_key);
    }
    if let Some(max_tokens) = max_output_tokens {
        request["max_output_tokens"] = json!(max_tokens);
    }
    if let Some(effort) = reasoning_effort {
        request["reasoning"] = json!({"effort": effort.as_str()});
    }
    if !tools.is_empty() {
        request["tools"] = Value::Array(
            tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters,
                        "strict": false,
                    })
                })
                .collect(),
        );
    }
    request
}

pub(in crate::provider) fn adapt_codex_request(mut request: Value) -> Value {
    let Some(object) = request.as_object_mut() else {
        return request;
    };

    object.insert("store".to_string(), Value::Bool(false));
    object.insert(
        "include".to_string(),
        json!(["reasoning.encrypted_content"]),
    );

    // These fields are valid for the public Responses API but rejected by
    // the ChatGPT Codex backend. The separately tested CLIProxyAPI v7.2.140
    // revision applies the same compatibility boundary before forwarding;
    // do not generalize that observation to unknown gateway revisions.
    for field in [
        "max_output_tokens",
        "max_completion_tokens",
        "temperature",
        "top_p",
        "truncation",
        "context_management",
        "user",
        "previous_response_id",
        "generate",
        "prompt_cache_options",
        "prompt_cache_retention",
        "safety_identifier",
        "stream_options",
    ] {
        object.remove(field);
    }
    if object
        .get("service_tier")
        .and_then(Value::as_str)
        .is_some_and(|tier| tier != "priority")
    {
        object.remove("service_tier");
    }

    let has_tools = object
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    if has_tools {
        object.insert("parallel_tool_calls".to_string(), Value::Bool(true));
    } else {
        object.remove("parallel_tool_calls");
    }

    if object.get("instructions").is_none_or(Value::is_null) {
        object.insert("instructions".to_string(), Value::String(String::new()));
    }
    if let Some(input) = object.get_mut("input").and_then(Value::as_array_mut) {
        for item in input {
            if item.get("role").and_then(Value::as_str) == Some("system") {
                item["role"] = Value::String("developer".to_string());
            }
            if let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) {
                for block in content {
                    if let Some(block) = block.as_object_mut() {
                        block.remove("prompt_cache_breakpoint");
                    }
                }
            }
        }
    }
    request
}

pub(in crate::provider) fn anthropic_system_text(messages: &[Message]) -> String {
    messages
        .iter()
        .filter(|message| {
            message.role == "system"
                && model_attachments(message).is_none()
                && provider_continuation(message).is_none()
        })
        .map(model_visible_message_text)
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(in crate::provider) fn anthropic_message_cache_slots(
    system: &str,
    tools: &[ToolDefinition],
) -> usize {
    // Anthropic evaluates tools -> system -> messages as a single prefix. When system is
    // present, one breakpoint at the end of system covers tools + system and saves one slot.
    let header_slots = usize::from(!system.is_empty() || !tools.is_empty());
    ANTHROPIC_MAX_CACHE_BREAKPOINTS - header_slots
}

pub(in crate::provider) fn build_anthropic_request(
    policy: media::InputPolicy,
    model: &str,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
    prompt_cache_wire_mode: PromptCacheWireMode,
) -> Value {
    let system = anthropic_system_text(messages);
    let explicit_cache = prompt_cache_wire_mode.emits_explicit_breakpoints();
    let mut message_cache_slots = if explicit_cache {
        anthropic_message_cache_slots(&system, tools)
    } else {
        0
    };
    let mut converted: Vec<Value> = Vec::new();
    let mut messages = messages.iter().peekable();
    let mut pending_continuation: Option<Vec<Value>> = None;
    while let Some(message) = messages.next() {
        if let Some(continuation) = provider_continuation(message) {
            pending_continuation = match continuation {
                ProviderContinuation::AnthropicMessages { blocks } => Some(blocks),
                _ => None,
            };
            continue;
        }
        if message.role == "system" {
            continue;
        }
        let native_blocks = if message.role == "assistant" {
            pending_continuation.take()
        } else {
            pending_continuation = None;
            None
        };
        if let Some(attachments) = model_attachments(message) {
            let content = attachments
                .iter()
                .map(|a| policy.encode(a))
                .collect::<Vec<_>>();
            if !content.is_empty() {
                converted.push(json!({"role": "user", "content": content}));
            }
            continue;
        }
        if let Some(segmented) = segmented_model_text(message) {
            let content = if prompt_cache_wire_mode.emits_content_blocks() {
                segmented
                    .parts
                    .into_iter()
                    .filter(|part| !part.text.is_empty())
                    .map(|part| {
                        let mut block = json!({"type": "text", "text": part.text});
                        if part.cache_boundary_after && message_cache_slots > 0 {
                            block["cache_control"] = json!({"type":"ephemeral"});
                            message_cache_slots -= 1;
                        }
                        block
                    })
                    .collect::<Vec<_>>()
            } else {
                let text = segmented
                    .parts
                    .into_iter()
                    .map(|part| part.text)
                    .collect::<String>();
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![json!({"type": "text", "text": text})]
                }
            };
            if !content.is_empty() {
                converted.push(json!({"role": "user", "content": content}));
            }
            continue;
        }
        let (role, mut content) = if message.role == "tool" {
            let mut attachment_content = Vec::new();
            while let Some(attachments) = messages
                .peek()
                .and_then(|message| model_attachments(message))
            {
                attachment_content.extend(attachments.iter().map(|a| policy.encode(a)));
                messages.next();
            }
            let result = if attachment_content.is_empty() {
                json!({
                    "type": "tool_result",
                    "tool_use_id": message.tool_call_id,
                    "content": message.content,
                })
            } else {
                let mut result_content = Vec::with_capacity(attachment_content.len() + 1);
                if !message.content.is_empty() {
                    result_content.push(json!({"type": "text", "text": message.content}));
                }
                result_content.append(&mut attachment_content);
                json!({
                    "type": "tool_result",
                    "tool_use_id": message.tool_call_id,
                    "content": result_content,
                })
            };
            ("user", vec![result])
        } else {
            let role = if message.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            let mut blocks = native_blocks.unwrap_or_default();
            if blocks.is_empty() {
                if !message.content.is_empty() {
                    blocks.push(json!({"type": "text", "text": message.content}));
                }
                for call in message.tool_calls.as_deref().unwrap_or_default() {
                    let input = serde_json::from_str::<Value>(&call.function.arguments)
                        .unwrap_or_else(|_| json!({"raw": call.function.arguments}));
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.function.name,
                        "input": input,
                    }));
                }
            }
            (role, blocks)
        };
        if content.is_empty() {
            continue;
        }
        if let Some(last) = converted.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some(role) {
                if let Some(blocks) = last.get_mut("content").and_then(Value::as_array_mut) {
                    blocks.append(&mut content);
                    continue;
                }
            }
        }
        converted.push(json!({"role": role, "content": content}));
    }
    let mut request = json!({
        "model": model,
        "max_tokens": max_output_tokens.unwrap_or(ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS),
        "messages": converted,
    });
    if !system.is_empty() {
        request["system"] = if explicit_cache {
            json!([{"type":"text","text":system,"cache_control":{"type":"ephemeral"}}])
        } else {
            json!(system)
        };
    }
    if let Some(effort) = reasoning_effort {
        request["output_config"] = json!({"effort": effort.as_str()});
    }
    if !tools.is_empty() {
        request["tools"] = Value::Array(
            tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": tool.parameters,
                    })
                })
                .collect(),
        );
        if explicit_cache && system.is_empty() {
            if let Some(last) = request["tools"]
                .as_array_mut()
                .and_then(|tools| tools.last_mut())
            {
                last["cache_control"] = json!({"type":"ephemeral"});
            }
        }
    }
    request
}

pub(in crate::provider) fn validate_anthropic_native_blocks(
    messages: &[Message],
) -> Result<(), ProviderError> {
    let mut pending: Option<Vec<Value>> = None;
    for message in messages {
        if let Some(ProviderContinuation::AnthropicMessages { blocks }) =
            provider_continuation(message)
        {
            pending = Some(blocks);
            continue;
        }
        if message.role == "assistant" {
            if let Some(blocks) = pending.take() {
                let text = blocks
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .collect::<String>();
                let native_calls = blocks
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                    .collect::<Vec<_>>();
                let calls = message.tool_calls.as_deref().unwrap_or_default();
                let matches = text == message.content
                    && native_calls.len() == calls.len()
                    && native_calls.into_iter().zip(calls).all(|(native, call)| {
                        serde_json::from_str::<Value>(&call.function.arguments).is_ok_and(|args| {
                            native.get("id").and_then(Value::as_str) == Some(call.id.as_str())
                                && native.get("name").and_then(Value::as_str)
                                    == Some(call.function.name.as_str())
                                && native.get("input") == Some(&args)
                        })
                    });
                if !matches {
                    return Err(boxed_model_failure(ModelFailure::new(
                        ModelFailureKind::InvalidModelOrRequest,
                        "Anthropic native content blocks belong to a different assistant response; refusing to replay modified signed content",
                    )));
                }
            }
        } else {
            pending = None;
        }
    }
    Ok(())
}

pub(in crate::provider) fn validate_gemini_native_parts(
    messages: &[Message],
) -> Result<(), ProviderError> {
    let mut pending: Option<(Vec<GeminiFunctionCallContinuation>, Vec<Value>)> = None;
    for message in messages {
        if let Some(ProviderContinuation::GeminiContent {
            function_calls,
            parts,
        }) = provider_continuation(message)
        {
            pending = Some((function_calls, parts));
            continue;
        }
        if message.role == "assistant" {
            if let Some((function_calls, parts)) = pending.take() {
                if !parts.is_empty()
                    && !gemini_native_parts_match_assistant(
                        &parts,
                        &message.content,
                        message.tool_calls.as_deref().unwrap_or_default(),
                        &function_calls,
                    )
                {
                    return Err(boxed_model_failure(ModelFailure::new(
                        ModelFailureKind::InvalidModelOrRequest,
                        "Gemini native thought signature belongs to a different assistant response; refusing to replay modified signed Parts",
                    )));
                }
            }
        } else {
            pending = None;
        }
    }
    Ok(())
}

pub(in crate::provider) fn gemini_native_parts_match_assistant(
    parts: &[Value],
    visible_text: &str,
    tool_calls: &[crate::llm::ToolCall],
    continuation_calls: &[GeminiFunctionCallContinuation],
) -> bool {
    let replay_text = parts
        .iter()
        .filter(|part| part.get("thought").and_then(Value::as_bool) != Some(true))
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .collect::<String>();
    if replay_text != visible_text || tool_calls.len() != continuation_calls.len() {
        return false;
    }
    let native_calls = parts
        .iter()
        .filter_map(|part| part.get("functionCall"))
        .collect::<Vec<_>>();
    native_calls.len() == tool_calls.len()
        && native_calls
            .into_iter()
            .zip(tool_calls)
            .zip(continuation_calls)
            .all(|((native, call), continuation)| {
                let Ok(args) = serde_json::from_str::<Value>(&call.function.arguments) else {
                    return false;
                };
                call.id == continuation.tool_call_id
                    && native == &continuation.function_call
                    && native.get("name").and_then(Value::as_str)
                        == Some(call.function.name.as_str())
                    && native.get("args").cloned().unwrap_or_else(|| json!({})) == args
            })
}

pub(in crate::provider) fn build_gemini_request(
    policy: media::InputPolicy,
    max_output_tokens: Option<u32>,
    reasoning_effort: Option<ReasoningEffort>,
    messages: &[Message],
    tools: &[ToolDefinition],
    prompt_cache_wire_mode: PromptCacheWireMode,
) -> Value {
    let system = messages
        .iter()
        .filter(|message| {
            message.role == "system"
                && model_attachments(message).is_none()
                && provider_continuation(message).is_none()
        })
        .map(model_visible_message_text)
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut contents: Vec<Value> = Vec::new();
    let mut pending_continuation: Option<(Vec<GeminiFunctionCallContinuation>, Vec<Value>)> = None;
    let mut pending_function_responses = HashMap::<String, GeminiFunctionRef>::new();
    for message in messages {
        if let Some(continuation) = provider_continuation(message) {
            pending_continuation = match continuation {
                ProviderContinuation::GeminiContent {
                    function_calls,
                    parts,
                } => Some((function_calls, parts)),
                _ => None,
            };
            continue;
        }
        if message.role == "system" {
            continue;
        }
        if let Some(attachments) = model_attachments(message) {
            let parts = attachments
                .iter()
                .map(|a| policy.encode(a))
                .collect::<Vec<_>>();
            if !parts.is_empty() {
                contents.push(json!({"role": "user", "parts": parts}));
            }
            continue;
        }
        if let Some(segmented) = segmented_model_text(message) {
            let parts = if prompt_cache_wire_mode.emits_content_blocks() {
                segmented
                    .parts
                    .into_iter()
                    .filter(|part| !part.text.is_empty())
                    .map(|part| json!({"text": part.text}))
                    .collect::<Vec<_>>()
            } else {
                let text = segmented
                    .parts
                    .into_iter()
                    .map(|part| part.text)
                    .collect::<String>();
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![json!({"text": text})]
                }
            };
            if !parts.is_empty() {
                contents.push(json!({"role": "user", "parts": parts}));
            }
            continue;
        }
        let (role, mut parts) = if message.role == "tool" {
            let response = serde_json::from_str::<Value>(&message.content)
                .unwrap_or_else(|_| json!({"output": message.content}));
            let runtime_call_id = message.tool_call_id.as_deref().filter(|id| !id.is_empty());
            let native_call = runtime_call_id.and_then(|id| pending_function_responses.remove(id));
            let mut function_response = json!({
                "name": native_call
                    .as_ref()
                    .map(|call| call.name.as_str())
                    .or(message.name.as_deref())
                    .unwrap_or("tool"),
                "response": response,
            });
            let response_id = match native_call.as_ref() {
                Some(call) => call.id.as_deref(),
                None => runtime_call_id,
            };
            if let Some(id) = response_id {
                function_response["id"] = json!(id);
            }
            ("user", vec![json!({"functionResponse": function_response})])
        } else {
            let role = if message.role == "assistant" {
                "model"
            } else {
                "user"
            };
            let mut parts = Vec::new();
            if message.role == "assistant" {
                pending_function_responses.clear();
            }
            let (mut continuation_calls, native_parts) =
                pending_continuation.take().unwrap_or_default();
            let tool_calls = message.tool_calls.as_deref().unwrap_or_default();
            if message.role == "assistant"
                && !native_parts.is_empty()
                && gemini_native_parts_match_assistant(
                    &native_parts,
                    &message.content,
                    tool_calls,
                    &continuation_calls,
                )
            {
                for signed_call in continuation_calls {
                    if let Some(function_ref) =
                        gemini_function_object_ref(&signed_call.function_call)
                    {
                        pending_function_responses.insert(signed_call.tool_call_id, function_ref);
                    }
                }
                parts = native_parts;
            } else {
                if !message.content.is_empty() {
                    parts.push(json!({"text": message.content}));
                }
                for call in tool_calls {
                    let args = serde_json::from_str::<Value>(&call.function.arguments)
                        .unwrap_or_else(|_| json!({"raw": call.function.arguments}));
                    let signed_call_index = continuation_calls.iter().position(|candidate| {
                        candidate.tool_call_id == call.id
                            && candidate.function_call.get("name").and_then(Value::as_str)
                                == Some(call.function.name.as_str())
                            && candidate
                                .function_call
                                .get("args")
                                .map_or(args == json!({}), |candidate_args| candidate_args == &args)
                    });
                    if let Some(index) = signed_call_index {
                        let signed_call = continuation_calls.remove(index);
                        if let Some(function_ref) =
                            gemini_function_object_ref(&signed_call.function_call)
                        {
                            pending_function_responses.insert(call.id.clone(), function_ref);
                        }
                        let mut part = json!({"functionCall": signed_call.function_call});
                        if let Some(signature) = signed_call.thought_signature {
                            part["thoughtSignature"] = json!(signature);
                        }
                        parts.push(part);
                    } else {
                        let mut function_call = json!({"name": call.function.name, "args": args});
                        if !call.id.is_empty() {
                            function_call["id"] = json!(call.id);
                        }
                        if let Some(function_ref) = gemini_function_object_ref(&function_call) {
                            pending_function_responses.insert(call.id.clone(), function_ref);
                        }
                        parts.push(json!({"functionCall": function_call}));
                    }
                }
            }
            (role, parts)
        };
        if parts.is_empty() {
            continue;
        }
        if let Some(last) = contents.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some(role) {
                if let Some(existing) = last.get_mut("parts").and_then(Value::as_array_mut) {
                    existing.append(&mut parts);
                    continue;
                }
            }
        }
        contents.push(json!({"role": role, "parts": parts}));
    }
    let mut request = json!({"contents": contents});
    if !system.is_empty() {
        request["systemInstruction"] = json!({"parts": [{"text": system}]});
    }
    if max_output_tokens.is_some() || reasoning_effort.is_some() {
        let mut generation_config = json!({});
        if let Some(max_tokens) = max_output_tokens {
            generation_config["maxOutputTokens"] = json!(max_tokens);
        }
        if let Some(effort) = reasoning_effort {
            generation_config["thinkingConfig"] = json!({"thinkingLevel": effort.as_str()});
        }
        request["generationConfig"] = generation_config;
    }
    if !tools.is_empty() {
        request["tools"] = json!([{
            "functionDeclarations": tools.iter().map(|tool| json!({
                "name": tool.name,
                "description": tool.description,
                // Keep the canonical Runtime schema intact until the physical
                // Provider adapter projects it into its supported dialect.
                "parametersJsonSchema": tool.parameters,
            })).collect::<Vec<_>>()
        }]);
    }
    request
}

pub(in crate::provider) fn gemini_attachment_part(attachment: &ModelAttachment) -> Value {
    let media_type = attachment
        .media_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    // Gemini's Blob contract is for supported media, not arbitrary file bytes.
    // Text uses a text part; opaque artifacts remain accessible through the
    // Runtime file references already included in the structured context.
    // https://ai.google.dev/api/generate-content#Blob
    let is_text = media_type.starts_with("text/")
        || matches!(
            media_type.as_str(),
            "application/json"
                | "application/xml"
                | "application/x-javascript"
                | "application/x-typescript"
                | "application/x-python-code"
                | "application/x-ipynb+json"
                | "application/rtf"
                | "video/text/timestamp"
        );
    if is_text {
        if let Some(text) = base64::engine::general_purpose::STANDARD
            .decode(&attachment.data_base64)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
        {
            return json!({
                "text": format!("Attached file '{}':\n{}", attachment.name, text),
            });
        }
    } else if matches!(
        media_type.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/jpg"
            | "image/webp"
            | "image/heic"
            | "image/heif"
            | "image/gif"
            | "image/avif"
            | "application/pdf"
    ) || media_type.starts_with("audio/")
        || media_type.starts_with("video/")
    {
        return json!({
            "inlineData": {"mimeType": media_type, "data": attachment.data_base64},
        });
    }
    json!({
        "text": format!(
            "Attached file '{}' ({}) is available to the Runtime but is not a supported Gemini media or UTF-8 text input. Its bytes are not included in this model request. Use the file reference and Runtime tools to inspect or transfer it.",
            attachment.name, attachment.media_type
        ),
    })
}

pub(in crate::provider) fn data_url(attachment: &ModelAttachment) -> String {
    format!(
        "data:{};base64,{}",
        attachment.media_type, attachment.data_base64
    )
}

pub(in crate::provider) fn decoded_text_attachment(attachment: &ModelAttachment) -> Option<String> {
    if !attachment.media_type.starts_with("text/")
        && attachment.media_type != "application/json"
        && attachment.media_type != "application/xml"
    {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&attachment.data_base64)
        .ok()?;
    String::from_utf8(bytes).ok()
}

pub(in crate::provider) fn openai_chat_attachment_block(attachment: &ModelAttachment) -> Value {
    if let Some(format) = match attachment.media_type.as_str() {
        "audio/mpeg" => Some("mp3"),
        "audio/wav" => Some("wav"),
        _ => None,
    } {
        return json!({"type":"input_audio", "input_audio":{"format":format,"data":attachment.data_base64}});
    }
    if attachment.media_type.starts_with("image/") {
        return json!({
            "type": "image_url",
            "image_url": {"url": data_url(attachment), "detail": "auto"},
        });
    }
    if let Some(text) = decoded_text_attachment(attachment) {
        return json!({
            "type": "text",
            "text": format!("Attached file '{}':\n{}", attachment.name, text),
        });
    }
    json!({
        "type": "text",
        "text": format!(
            "Attached file '{}' ({}) is available to the Runtime, but this OpenAI Chat-compatible protocol cannot transmit arbitrary binary files.",
            attachment.name, attachment.media_type
        ),
    })
}

pub(in crate::provider) fn openai_responses_attachment_block(
    attachment: &ModelAttachment,
) -> Value {
    if attachment.media_type.starts_with("audio/") {
        json!({"type": "input_audio", "audio_url": data_url(attachment)})
    } else if attachment.media_type.starts_with("image/") {
        json!({"type": "input_image", "image_url": data_url(attachment), "detail": "auto"})
    } else if let Some(text) = decoded_text_attachment(attachment) {
        json!({
            "type": "input_text",
            "text": format!("Attached file '{}':\n{}", attachment.name, text),
        })
    } else if attachment.media_type == "application/pdf" {
        json!({
            "type": "input_file",
            "filename": attachment.name,
            "file_data": data_url(attachment),
        })
    } else {
        json!({"type":"input_text", "text":format!("Runtime retained '{}'; no valid UTF-8 text was available. No file bytes were sent.", attachment.name)})
    }
}

pub(in crate::provider) fn anthropic_attachment_block(attachment: &ModelAttachment) -> Value {
    if attachment.media_type.starts_with("image/") {
        json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": attachment.media_type,
                "data": attachment.data_base64,
            }
        })
    } else if attachment.media_type == "application/pdf" {
        json!({
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": attachment.media_type,
                "data": attachment.data_base64,
            },
            "title": attachment.name,
        })
    } else if let Some(text) = decoded_text_attachment(attachment) {
        json!({
            "type": "text",
            "text": format!("Attached file '{}':\n{}", attachment.name, text),
        })
    } else {
        json!({
            "type": "text",
            "text": format!(
                "Attached file '{}' ({}) is not a natively supported Anthropic image/PDF/text input.",
                attachment.name, attachment.media_type
            ),
        })
    }
}

pub(in crate::provider) fn parse_response(
    protocol: ModelProtocol,
    value: Value,
) -> Result<Response, ProviderError> {
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        return Err(provider_stream_error(protocol, &error.to_string()));
    }
    match protocol {
        ModelProtocol::OpenaiChat => parse_openai_chat_response(value),
        ModelProtocol::OpenaiResponses => parse_openai_responses_response(value),
        ModelProtocol::AnthropicMessages => parse_anthropic_response(value),
        ModelProtocol::GeminiContent => parse_gemini_response(value),
    }
}

pub(in crate::provider) fn ensure_nonempty(response: Response) -> Result<Response, ProviderError> {
    if response.content.trim().is_empty() && response.tool_calls.is_empty() {
        Err(boxed_model_failure(ModelFailure::new(
            ModelFailureKind::EmptyResponse,
            "model response contains neither non-empty content nor tool calls",
        )))
    } else {
        Ok(response)
    }
}

pub(in crate::provider) fn parse_openai_chat_response(
    value: Value,
) -> Result<Response, ProviderError> {
    let choice = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .ok_or("OpenAI Chat response is missing choices[0]")?;
    if choice.get("finish_reason").and_then(Value::as_str) == Some("length") {
        return Err(provider_incomplete_response(
            ModelProtocol::OpenaiChat,
            "length",
        ));
    }
    if choice.get("finish_reason").and_then(Value::as_str) == Some("content_filter") {
        return Err(provider_safety_refusal(
            ModelProtocol::OpenaiChat,
            "finish_reason=content_filter",
        ));
    }
    let message = choice
        .get("message")
        .ok_or("OpenAI Chat response is missing message")?;
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tool_calls = message
        .get("tool_calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|call| ToolCallRepr {
            id: call
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            r#type: call
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("function")
                .to_string(),
            func_name: call
                .pointer("/function/name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            arguments: call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .unwrap_or("{}")
                .to_string(),
        })
        .collect();
    ensure_nonempty(Response {
        content,
        tool_calls,
    })
}

pub(super) fn responses_tool_unfinished(item: &Value) -> bool {
    item.get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| status != "completed")
}

pub(in crate::provider) fn parse_openai_responses_response(
    value: Value,
) -> Result<Response, ProviderError> {
    if openai_responses_has_explicit_refusal(&value) {
        return Err(provider_safety_refusal(
            ModelProtocol::OpenaiResponses,
            "completed response carried an explicit refusal terminal",
        ));
    }
    let status = value.get("status").and_then(Value::as_str);
    if status == Some("incomplete") {
        if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
            return Err(provider_stream_error(
                ModelProtocol::OpenaiResponses,
                &error.to_string(),
            ));
        }
        let reason = value
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
            .unwrap_or("unspecified");
        return Err(provider_incomplete_response(
            ModelProtocol::OpenaiResponses,
            reason,
        ));
    }
    if let Some(error) = value.get("error").filter(|value| !value.is_null()) {
        return Err(provider_stream_error(
            ModelProtocol::OpenaiResponses,
            &error.to_string(),
        ));
    }
    if let Some(status) = status.filter(|status| *status != "completed") {
        return Err(provider_protocol_failure(
            ModelProtocol::OpenaiResponses,
            format!("non-streaming response has non-completed status '{status}'"),
        ));
    }
    if let Some(details) = value
        .get("incomplete_details")
        .filter(|value| !value.is_null())
    {
        return Err(provider_protocol_failure(
            ModelProtocol::OpenaiResponses,
            format!("completed response contains incomplete_details: {details}"),
        ));
    }
    let mut content = Vec::new();
    let mut tool_calls = Vec::new();
    for item in value
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                for block in item
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        content.push(text.to_string());
                    }
                }
            }
            Some("function_call") if responses_tool_unfinished(item) => {
                return Err(provider_protocol_failure(
                    ModelProtocol::OpenaiResponses,
                    "completed response contains an unfinished function call",
                ));
            }
            Some("function_call") => tool_calls.push(ToolCallRepr {
                id: item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                r#type: "function".to_string(),
                func_name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                arguments: item
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("{}")
                    .to_string(),
            }),
            _ => {}
        }
    }
    let response = Response {
        content: content.join(""),
        tool_calls,
    };
    if value
        .pointer("/usage/output_tokens")
        .and_then(Value::as_u64)
        == Some(0)
        && response.content.trim().is_empty()
        && response.tool_calls.is_empty()
    {
        return Err(provider_empty_response(
            ModelProtocol::OpenaiResponses,
            "completed non-streaming response reports output_tokens=0 and contains neither content nor tool calls",
        ));
    }
    ensure_nonempty(response)
}

pub(in crate::provider) fn parse_anthropic_response(
    value: Value,
) -> Result<Response, ProviderError> {
    match value.get("stop_reason").and_then(Value::as_str) {
        Some("max_tokens") => {
            return Err(provider_incomplete_response(
                ModelProtocol::AnthropicMessages,
                "max_tokens",
            ));
        }
        Some("refusal") => {
            return Err(provider_safety_refusal(
                ModelProtocol::AnthropicMessages,
                "stop_reason=refusal",
            ));
        }
        _ => {}
    }
    let mut content = Vec::new();
    let mut tool_calls = Vec::new();
    for block in value
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    content.push(text.to_string());
                }
            }
            Some("tool_use") => tool_calls.push(ToolCallRepr {
                id: block
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                r#type: "function".to_string(),
                func_name: block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                arguments: serde_json::to_string(block.get("input").unwrap_or(&json!({})))?,
            }),
            _ => {}
        }
    }
    ensure_nonempty(Response {
        content: content.join(""),
        tool_calls,
    })
}

pub(in crate::provider) fn parse_gemini_response(value: Value) -> Result<Response, ProviderError> {
    gemini_finish_failure(&value)?;
    let candidate = value
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|candidates| candidates.first())
        .ok_or("Gemini response is missing candidates[0]")?;
    let mut content = Vec::new();
    let mut tool_calls = Vec::new();
    for part in candidate
        .pointer("/content/parts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if part.get("thought").and_then(Value::as_bool) != Some(true) {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                content.push(text.to_string());
            }
        }
        if let Some(call) = part.get("functionCall") {
            let index = tool_calls.len();
            tool_calls.push(ToolCallRepr {
                id: call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("gemini-call-{index}")),
                r#type: "function".to_string(),
                func_name: call
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                arguments: serde_json::to_string(call.get("args").unwrap_or(&json!({})))?,
            });
        }
    }
    ensure_nonempty(Response {
        content: content.join(""),
        tool_calls,
    })
}

pub(in crate::provider) fn gemini_finish_failure(value: &Value) -> Result<(), ProviderError> {
    // A blocked prompt has no candidate. Do not misclassify it as a broken
    // stream or retry it against a different provider account.
    let blocked = value
        .pointer("/promptFeedback/blockReason")
        .and_then(Value::as_str)
        .filter(|reason| !matches!(*reason, "" | "BLOCK_REASON_UNSPECIFIED"));
    let Some(reason) = blocked.or_else(|| {
        value
            .pointer("/candidates/0/finishReason")
            .and_then(Value::as_str)
            .filter(|reason| !matches!(*reason, "" | "STOP"))
    }) else {
        return Ok(());
    };
    let kind = match reason {
        "MAX_TOKENS" => ModelFailureKind::OutputLimit,
        "SAFETY"
        | "BLOCKLIST"
        | "PROHIBITED_CONTENT"
        | "SPII"
        | "IMAGE_SAFETY"
        | "IMAGE_PROHIBITED_CONTENT" => ModelFailureKind::SafetyRefusal,
        _ => ModelFailureKind::IncompleteResponse,
    };
    Err(boxed_model_failure(
        ModelFailure::new(kind, format!("Gemini response did not complete: {reason}"))
            .with_provider_code(Some(reason.to_owned())),
    ))
}
