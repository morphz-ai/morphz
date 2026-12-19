//! Provider protocol conformance tests.
//!
//! These tests deliberately exercise protocol contracts and transport edge
//! cases rather than model quality. Add sanitized official/provider fixtures
//! here whenever a protocol evolves or a compatible endpoint exposes a new
//! wire shape.

use super::*;
use crate::llm::{
    provider_continuation_message, segmented_text_message, FunctionCall, ModelRequestContext,
    ProviderContinuation, ToolCall,
};
use axum::{
    body::Body, http::StatusCode, response::Response as AxumResponse, routing::post, Json, Router,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

fn prompt() -> Vec<Message> {
    vec![Message {
        role: "user".to_string(),
        content: "hello".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }]
}

#[test]
fn malformed_native_continuation_never_becomes_model_visible_system_text() {
    let marker = Message {
        role: "system".into(),
        content: "{invalid-native-state".into(),
        name: Some(crate::llm::PROVIDER_CONTINUATION_MESSAGE_NAME.into()),
        tool_call_id: None,
        tool_calls: None,
    };
    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let client = client(protocol, "http://127.0.0.1:1".into(), 0);
        let error = client
            .prepare_prompt_cache_messages("test-model", vec![marker.clone()], &[], None, true)
            .expect_err("bad opaque state must fail before transport");
        assert!(error.to_string().contains("marker is malformed"));
    }
}

fn client(protocol: ModelProtocol, base_url: String, max_retries: u32) -> ProtocolClient {
    ProtocolClient::new(
        &ProviderConfig {
            protocol,
            base_url,
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            connect_timeout_secs: 5,
            stream_idle_timeout_secs: 5,
            max_retries,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap()
}

fn decode_sse_chunks(payload: &[u8], split_at: usize) -> Vec<String> {
    let mut pending = Vec::new();
    let mut decoded = Vec::new();
    for chunk in [&payload[..split_at], &payload[split_at..]] {
        pending.extend_from_slice(chunk);
        while let Some((frame, consumed)) = take_sse_frame(&pending) {
            pending.drain(..consumed);
            if let Some(data) = sse_data(&frame).unwrap() {
                decoded.push(data);
            }
        }
    }
    if !pending.is_empty() {
        if let Some(data) = sse_data(&pending).unwrap() {
            decoded.push(data);
        }
    }
    decoded
}

#[test]
fn openai_chat_uses_the_current_completion_budget_field() {
    let request = build_openai_chat_request(
        media::InputPolicy::new(ModelProtocol::OpenaiChat, "", "", None),
        "gpt-test",
        Some(4096),
        None,
        &prompt(),
        &[],
        PromptCacheWireMode::ImplicitText,
    );

    assert_eq!(request["max_completion_tokens"], 4096);
    assert!(request.get("max_tokens").is_none());
}

#[test]
fn openai_chat_replays_reasoning_content_on_the_assistant_tool_call_message() {
    let continuation = ProviderContinuation::OpenaiChat {
        reasoning_content: "opaque deepseek reasoning".to_string(),
    };
    let messages = vec![
        provider_continuation_message(continuation).unwrap(),
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: "call-1".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "lookup".to_string(),
                    arguments: "{}".to_string(),
                },
            }]),
        },
        Message {
            role: "tool".to_string(),
            content: "result".to_string(),
            name: None,
            tool_call_id: Some("call-1".to_string()),
            tool_calls: None,
        },
    ];

    let request = build_openai_chat_request(
        media::InputPolicy::new(ModelProtocol::OpenaiChat, "", "", None),
        "deepseek",
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );

    assert_eq!(request["messages"].as_array().unwrap().len(), 2);
    assert_eq!(
        request["messages"][0]["reasoning_content"],
        "opaque deepseek reasoning"
    );
    assert_eq!(request["messages"][0]["tool_calls"][0]["id"], "call-1");
}

#[test]
fn openai_responses_replays_the_exact_reasoning_item_before_tool_protocol_items() {
    let reasoning_item = json!({
        "id": "rs_1",
        "type": "reasoning",
        "encrypted_content": "opaque-ciphertext",
        "summary": [{"type": "summary_text", "text": "safe summary"}]
    });
    let messages = vec![
        provider_continuation_message(ProviderContinuation::OpenaiResponses {
            reasoning_items: vec![reasoning_item.clone()],
        })
        .unwrap(),
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: "call-1".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "lookup".to_string(),
                    arguments: "{}".to_string(),
                },
            }]),
        },
        Message {
            role: "tool".to_string(),
            content: "result".to_string(),
            name: None,
            tool_call_id: Some("call-1".to_string()),
            tool_calls: None,
        },
    ];

    let request = build_openai_responses_request(
        media::InputPolicy::new(ModelProtocol::OpenaiResponses, "", "", None),
        "gateway-model",
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );
    let input = request["input"].as_array().unwrap();

    assert_eq!(input[0], reasoning_item);
    assert_eq!(input[1]["type"], "function_call");
    assert_eq!(input[2]["type"], "function_call_output");
}

#[test]
fn reasoning_activity_is_observable_without_disclosing_private_deltas() {
    for protocol in [ModelProtocol::OpenaiChat, ModelProtocol::OpenaiResponses] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        for _ in 0..10 {
            let event = if protocol == ModelProtocol::OpenaiChat {
                json!({"choices":[{"delta":{"reasoning_content":"private reasoning"}}]})
            } else {
                json!({"type":"response.reasoning_text.delta","delta":"private reasoning"})
            };
            accumulator.apply(protocol, event, &tx).unwrap();
        }
        let observed = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(observed, vec![ModelStreamEvent::ReasoningStarted]);
        assert!(!serde_json::to_string(&observed)
            .unwrap()
            .contains("private reasoning"));
        accumulator.text("public answer", &tx);
        let observed = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(
            observed,
            vec![
                ModelStreamEvent::ReasoningCompleted,
                ModelStreamEvent::TextDelta {
                    text: "public answer".into()
                }
            ]
        );
    }
}

#[test]
fn provider_continuation_state_is_not_promoted_to_public_text_or_summary() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut chat = StreamAccumulator::default();
    for event in [
        json!({"choices":[{"delta":{"reasoning_content":"private "}}]}),
        json!({"choices":[{"delta":{"reasoning_content":"state","tool_calls":[{"index":0,"id":"call-1","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}),
    ] {
        chat.apply(ModelProtocol::OpenaiChat, event, &tx).unwrap();
    }
    let response = chat.finish(&tx).unwrap();
    assert!(response.content.is_empty());
    assert_eq!(response.tool_calls.len(), 1);

    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ProviderContinuation {
            continuation: ProviderContinuation::OpenaiChat { reasoning_content }
        } if reasoning_content == "private state"
    )));
    assert!(!events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::TextDelta { .. } | ModelStreamEvent::ReasoningSummaryDelta { .. }
    )));
}

#[test]
fn responses_done_reasoning_item_becomes_opaque_continuation_state() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    let reasoning_item = json!({
        "id": "rs_2",
        "type": "reasoning",
        "encrypted_content": "gateway-state",
        "summary": []
    });
    for event in [
        json!({"type":"response.output_item.done","output_index":0,"item":reasoning_item.clone()}),
        json!({"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"call-2","name":"lookup","arguments":"{}"}}),
        json!({"type":"response.completed","response":{}}),
    ] {
        accumulator
            .apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }
    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.tool_calls.len(), 1);
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|event| matches!(
            event,
            ModelStreamEvent::ProviderContinuation {
                continuation: ProviderContinuation::OpenaiResponses { reasoning_items }
            } if reasoning_items == vec![reasoning_item.clone()]
        ))
    );
}

#[test]
fn sse_decoder_is_invariant_to_every_transport_split() {
    let payload = concat!(
        ": keep-alive\r\n",
        "event: response.output_text.delta\r\n",
        "data: {\"type\":\"response.output_text.delta\",\r\n",
        "data: \"delta\":\"你好\"}\r\n\r\n",
        "data: [DONE]\n\n"
    )
    .as_bytes();
    let expected = vec![
        "{\"type\":\"response.output_text.delta\",\n\"delta\":\"你好\"}".to_string(),
        "[DONE]".to_string(),
    ];

    for split_at in 0..=payload.len() {
        assert_eq!(
            decode_sse_chunks(payload, split_at),
            expected,
            "split_at={split_at}"
        );
    }
}

#[test]
fn openai_responses_keeps_interleaved_parallel_tool_calls_separate() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call-a","name":"lookup"}}),
        json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call-b","name":"lookup"}}),
        json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"id\":2}"}),
        json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\"id\":1}"}),
        json!({"type":"response.function_call_arguments.done","output_index":0}),
        json!({"type":"response.function_call_arguments.done","output_index":1}),
        json!({"type":"response.completed","response":{}}),
    ] {
        accumulator
            .apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }

    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.tool_calls.len(), 2);
    assert_eq!(response.tool_calls[0].id, "call-a");
    assert_eq!(response.tool_calls[0].arguments, "{\"id\":1}");
    assert_eq!(response.tool_calls[1].id, "call-b");
    assert_eq!(response.tool_calls[1].arguments, "{\"id\":2}");
}

#[test]
fn openai_chat_waits_for_complete_tool_identity_before_streaming_it() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();

    // Some compatible endpoints split `id`, `name`, and even arguments over
    // independent chunks. The normalized stream must never expose an empty
    // tool name, nor arguments before ToolCallStarted.
    accumulator
        .apply(
            ModelProtocol::OpenaiChat,
            json!({
                "choices":[{"delta":{"tool_calls":[{
                    "index":0,
                    "id":"call-split",
                    "function":{"arguments":"{\"path\":"}
                }]}}]
            }),
            &tx,
        )
        .unwrap();
    assert!(
        rx.try_recv().is_err(),
        "incomplete identity must stay buffered"
    );

    accumulator
        .apply(
            ModelProtocol::OpenaiChat,
            json!({
                "choices":[{"delta":{"tool_calls":[{
                    "index":0,
                    "function":{"name":"read","arguments":"\"README.md\"}"}
                }]}}]
            }),
            &tx,
        )
        .unwrap();
    accumulator
        .apply(
            ModelProtocol::OpenaiChat,
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
            &tx,
        )
        .unwrap();

    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].id, "call-split");
    assert_eq!(response.tool_calls[0].func_name, "read");
    assert_eq!(response.tool_calls[0].arguments, "{\"path\":\"README.md\"}");

    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(
        events,
        vec![
            ModelStreamEvent::ToolCallStarted {
                index: 0,
                id: "call-split".to_string(),
                name: "read".to_string(),
            },
            ModelStreamEvent::ToolArgumentsDelta {
                index: 0,
                delta: "{\"path\":".to_string(),
            },
            ModelStreamEvent::ToolArgumentsDelta {
                index: 0,
                delta: "\"README.md\"}".to_string(),
            },
            ModelStreamEvent::ToolCallCompleted { index: 0 },
        ]
    );
}

#[test]
fn tool_argument_samples_keep_source_seconds_and_exclude_terminal_repairs() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut acc = StreamAccumulator::default();
    acc.apply(
        ModelProtocol::OpenaiResponses,
        json!({"type":"response.output_item.added", "output_index":0,
            "item":{"type":"function_call","call_id":"call-timed","name":"lookup"}}),
        &tx,
    )
    .unwrap();
    // Exactly the monitor regression's 82 CJK and 5761 ASCII code units.
    let args = format!(r#"{{"q":"{}{}"}}"#, "密".repeat(82), "x".repeat(5753));
    let start = 1_800_000_000_000i64;
    let chars: Vec<char> = args.chars().collect();
    for (i, part) in chars.chunks(167).enumerate() {
        acc.chunk_at_ms = Some(start + i as i64 * 1000 + 990);
        acc.apply(
            ModelProtocol::OpenaiResponses,
            json!({"type":"response.function_call_arguments.delta", "output_index":0,
                "delta":part.iter().collect::<String>()}),
            &tx,
        )
        .unwrap();
    }
    let repaired = format!("{args}{}", " ".repeat(2000));
    acc.chunk_at_ms = Some(start + 40_000);
    for event in [
        json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":repaired}),
        json!({"type":"response.completed","response":{}}),
    ] {
        acc.apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }
    let result = acc.finish(&tx).unwrap();
    assert_eq!(result.tool_calls[0].arguments, repaired);
    let mut samples = Vec::new();
    while let Ok(event) = rx.try_recv() {
        if let ModelStreamEvent::ToolArgumentSample {
            sampled_at_ms,
            estimated_tokens,
        } = event
        {
            assert_eq!(
                json!(event),
                json!({"kind":"tool_argument_sample", "estimated_tokens":estimated_tokens,
                    "sampled_at_ms":sampled_at_ms})
            );
            assert_eq!(sampled_at_ms, start + samples.len() as i64 * 1000 + 990);
            samples.push(estimated_tokens);
        }
    }
    assert_eq!(samples.len(), 35);
    assert_eq!(samples.iter().sum::<u64>(), 1672);
    assert!(samples.iter().all(|&n| n < 90));
}

#[test]
fn tool_argument_samples_ignore_single_arrival_and_separate_interleaved_calls() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut acc = StreamAccumulator::default();
    // Several SSE frames can be parsed from the same network read. A different
    // tool receiving later deltas cannot supply a clock for the single burst.
    for (at, index, delta) in [
        (1999, 0, "{"),
        (1999, 1, "{"),
        (1999, 0, &" ".repeat(6000)),
        (1999, 0, "}"),
        (2000, 1, "          "),
        (2001, 1, "}"),
    ] {
        acc.chunk_at_ms = Some(at);
        acc.apply(
            ModelProtocol::OpenaiChat,
            json!({"choices":[{"delta":{"tool_calls":[{"index":index,"id":format!("c{index}"),
                "function":{"name":"lookup","arguments":delta}}]}}]}),
            &tx,
        )
        .unwrap();
    }
    acc.apply(
        ModelProtocol::OpenaiChat,
        json!({"choices":[{"finish_reason":"tool_calls","delta":{}}]}),
        &tx,
    )
    .unwrap();
    let response = acc.finish(&tx).unwrap();
    assert_eq!(response.tool_calls[0].arguments.len(), 6002);
    assert_eq!(response.tool_calls[1].arguments, "{          }");
    let samples: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok())
        .filter(|e| matches!(e, ModelStreamEvent::ToolArgumentSample { .. }))
        .collect();
    assert_eq!(
        samples,
        vec![ModelStreamEvent::ToolArgumentSample {
            estimated_tokens: 3,
            sampled_at_ms: 2000,
        }]
    );
}

#[test]
fn openai_responses_output_item_done_backfills_undelivered_arguments() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({
            "type":"response.output_item.added",
            "output_index":0,
            "item":{"type":"function_call","call_id":"call-done","name":"lookup"}
        }),
        json!({
            "type":"response.output_item.done",
            "output_index":0,
            "item":{
                "type":"function_call",
                "call_id":"call-done",
                "name":"lookup",
                "arguments":"{\"id\":7}"
            }
        }),
        json!({"type":"response.completed","response":{}}),
    ] {
        accumulator
            .apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }

    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].id, "call-done");
    assert_eq!(response.tool_calls[0].func_name, "lookup");
    assert_eq!(response.tool_calls[0].arguments, "{\"id\":7}");
    assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|event| {
        matches!(
            event,
            ModelStreamEvent::ToolArgumentsDelta { index: 0, delta }
                if delta == "{\"id\":7}"
        )
    }));
}

#[test]
fn openai_responses_streams_reasoning_summary_without_promoting_it_to_reply_text() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({
            "type":"response.reasoning_summary_text.delta",
            "delta":"Check the current state. "
        }),
        json!({
            "type":"response.reasoning_summary_text.delta",
            "delta":"Then answer concisely."
        }),
        json!({"type":"response.reasoning_summary_text.done"}),
        json!({"type":"response.output_text.delta","delta":"Public answer"}),
        json!({"type":"response.completed","response":{}}),
    ] {
        accumulator
            .apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }

    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.content, "Public answer");
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(
        events,
        vec![
            ModelStreamEvent::ReasoningStarted,
            ModelStreamEvent::ReasoningSummaryDelta {
                text: "Check the current state. ".to_string(),
            },
            ModelStreamEvent::ReasoningSummaryDelta {
                text: "Then answer concisely.".to_string(),
            },
            ModelStreamEvent::ReasoningCompleted,
            ModelStreamEvent::ReasoningSummaryCompleted,
            ModelStreamEvent::TextDelta {
                text: "Public answer".to_string(),
            },
        ]
    );
}

#[test]
fn anthropic_ignores_future_events_without_losing_known_content() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"ping"}),
        json!({"type":"future_protocol_event","payload":{"value":1}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_stop"}),
    ] {
        accumulator
            .apply(ModelProtocol::AnthropicMessages, event, &tx)
            .unwrap();
    }

    assert_eq!(accumulator.finish(&tx).unwrap().content, "hello");
}

#[test]
fn anthropic_nonstream_thinking_is_not_mistaken_for_public_text_or_tool_input() {
    let response = parse_anthropic_response(json!({
        "stop_reason":"tool_use",
        "content":[
            {"type":"thinking","thinking":"private summary","signature":"opaque"},
            {"type":"redacted_thinking","data":"opaque-data"},
            {"type":"tool_use","id":"toolu_1","name":"lookup","input":{"id":1}}
        ]
    }))
    .unwrap();
    assert!(response.content.is_empty());
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].arguments, "{\"id\":1}");
}

#[test]
fn anthropic_plain_reply_emits_only_signed_thinking_as_native_state() {
    for (block, signed) in [
        (json!({"type":"thinking","thinking":"summary"}), false),
        (
            json!({"type":"thinking","thinking":"summary","signature":""}),
            false,
        ),
        (json!({"type":"redacted_thinking","data":""}), false),
        (
            json!({"type":"thinking","thinking":"","signature":"signed"}),
            true,
        ),
        (json!({"type":"redacted_thinking","data":"opaque"}), true),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let text = json!({"type":"text","text":"Public reply"});
        for event in [
            json!({"type":"content_block_start","index":0,"content_block":block}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":text}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
            json!({"type":"message_stop"}),
        ] {
            accumulator
                .apply(ModelProtocol::AnthropicMessages, event, &tx)
                .unwrap();
        }
        let response = accumulator.finish(&tx).unwrap();
        assert_eq!(response.content, "Public reply");
        assert!(response.tool_calls.is_empty());
        let continuation =
            std::iter::from_fn(|| rx.try_recv().ok()).find_map(|event| match event {
                ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
                _ => None,
            });
        assert_eq!(
            continuation,
            signed.then(|| ProviderContinuation::AnthropicMessages {
                blocks: vec![block, text]
            })
        );
    }
}

#[test]
fn anthropic_signed_blocks_survive_stream_and_tool_result_round_trip_in_order() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"first ","signature":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"second"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"content_block_start","index":1,"content_block":{"type":"text","text":"Checking "}}),
        json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"now"}}),
        json!({"type":"content_block_stop","index":1}),
        json!({"type":"content_block_start","index":2,"content_block":{"type":"redacted_thinking","data":"opaque-data"}}),
        json!({"type":"content_block_stop","index":2}),
        json!({"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}}),
        json!({"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\"id\":1}"}}),
        json!({"type":"content_block_stop","index":3}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}),
        json!({"type":"message_stop"}),
    ] {
        accumulator
            .apply(ModelProtocol::AnthropicMessages, event, &tx)
            .unwrap();
    }
    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.content, "Checking now");
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].arguments, "{\"id\":1}");
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(event, ModelStreamEvent::ReasoningSummaryDelta { text } if text == "second")));
    let continuation = events
        .into_iter()
        .find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        })
        .expect("signed native blocks must be available to the next request");
    let expected = vec![
        json!({"type":"thinking","thinking":"first second","signature":"signed"}),
        json!({"type":"text","text":"Checking now"}),
        json!({"type":"redacted_thinking","data":"opaque-data"}),
        json!({"type":"tool_use","id":"toolu_1","name":"lookup","input":{"id":1}}),
    ];
    assert_eq!(
        continuation,
        ProviderContinuation::AnthropicMessages {
            blocks: expected.clone()
        }
    );
    let messages = vec![
        Message {
            role: "system".into(),
            content: "original system".into(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        prompt().into_iter().next().unwrap(),
        provider_continuation_message(continuation).unwrap(),
        Message {
            role: "assistant".into(),
            content: response.content,
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: "toolu_1".into(),
                r#type: "function".into(),
                function: FunctionCall {
                    name: "lookup".into(),
                    arguments: "{\"id\":1}".into(),
                },
            }]),
        },
        Message {
            role: "tool".into(),
            content: "result".into(),
            name: None,
            tool_call_id: Some("toolu_1".into()),
            tool_calls: None,
        },
    ];
    let request = build_anthropic_request(
        media::InputPolicy::new(ModelProtocol::AnthropicMessages, "", "", None),
        "claude-test",
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );
    assert_eq!(
        request["system"], "original system",
        "the transport marker is not system text"
    );
    assert_eq!(request["messages"][1]["content"], json!(expected));
    assert_eq!(
        request["messages"][2]["content"][0]["tool_use_id"],
        "toolu_1"
    );
}

#[test]
fn anthropic_interleaved_text_and_tools_keep_native_order_without_thinking() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"before"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}}),
        json!({"type":"content_block_stop","index":1}),
        json!({"type":"content_block_start","index":2,"content_block":{"type":"text","text":"after"}}),
        json!({"type":"content_block_stop","index":2}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}),
        json!({"type":"message_stop"}),
    ] {
        accumulator
            .apply(ModelProtocol::AnthropicMessages, event, &tx)
            .unwrap();
    }
    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.content, "beforeafter");
    let continuation = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        })
        .expect("a tool turn must preserve native content order");
    let assistant = Message {
        role: "assistant".into(),
        content: response.content,
        name: None,
        tool_call_id: None,
        tool_calls: Some(vec![ToolCall {
            id: "toolu_1".into(),
            r#type: "function".into(),
            function: FunctionCall {
                name: "lookup".into(),
                arguments: "{}".into(),
            },
        }]),
    };
    let messages = vec![
        provider_continuation_message(continuation).unwrap(),
        assistant.clone(),
    ];
    validate_anthropic_native_blocks(&messages).unwrap();
    let request = build_anthropic_request(
        media::InputPolicy::new(ModelProtocol::AnthropicMessages, "", "", None),
        "claude-test",
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );
    let blocks = request["messages"][0]["content"].as_array().unwrap();
    assert_eq!(
        blocks
            .iter()
            .map(|block| block["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["text", "tool_use", "text"]
    );
    let mut changed = messages;
    changed[1] = Message {
        content: "changed".into(),
        ..assistant
    };
    assert!(validate_anthropic_native_blocks(&changed).is_err());
}

#[test]
fn anthropic_explicit_cache_breakpoints_are_bounded_and_off_is_silent() {
    let segmented = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![
                ModelTextPart {
                    text: "stable".into(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                },
                ModelTextPart {
                    text: " changing".into(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: true,
                },
            ],
            prompt_cache_key: None,
        },
    )
    .unwrap();
    let mut messages = vec![Message {
        role: "system".into(),
        content: "system".into(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];
    messages.extend(std::iter::repeat_n(segmented, 8));
    let tools = vec![ToolDefinition {
        name: "lookup".into(),
        description: "lookup".into(),
        parameters: json!({"type":"object"}),
    }];
    let direct = client(
        ModelProtocol::AnthropicMessages,
        "https://api.anthropic.com/v1/".into(),
        1,
    );
    let prepared = direct
        .prepare_prompt_cache_messages("test-model", messages.clone(), &tools, None, true)
        .unwrap();
    let explicit = direct.request_for_model("test-model", &prepared, &tools);
    assert_eq!(explicit["system"][0]["cache_control"]["type"], "ephemeral");
    assert!(explicit["tools"][0].get("cache_control").is_none());
    let message_markers = explicit["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().unwrap())
        .filter(|block| block.get("cache_control").is_some())
        .count();
    assert_eq!(message_markers, 3);
    assert_eq!(
        explicit["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    assert_eq!(
        explicit["messages"][0]["content"][1]["cache_control"]["type"],
        "ephemeral"
    );
    let no_system_messages = messages[1..].to_vec();
    let prepared_tools_only = direct
        .prepare_prompt_cache_messages("test-model", no_system_messages, &tools, None, true)
        .unwrap();
    let tools_only = direct.request_for_model("test-model", &prepared_tools_only, &tools);
    assert!(tools_only.get("system").is_none());
    assert_eq!(tools_only["tools"][0]["cache_control"]["type"], "ephemeral");
    let tools_only_message_markers = tools_only["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().unwrap())
        .filter(|block| block.get("cache_control").is_some())
        .count();
    assert_eq!(tools_only_message_markers, 3);
    let off = build_anthropic_request(
        media::InputPolicy::new(ModelProtocol::AnthropicMessages, "", "", None),
        "claude-test",
        None,
        None,
        &messages,
        &tools,
        PromptCacheWireMode::ImplicitText,
    );
    assert_eq!(off["system"], "system");
    assert!(!off.to_string().contains("cache_control"));
}

#[test]
fn anthropic_cache_rotates_inbox_boundaries_without_mutating_content() {
    let system = Message {
        role: "system".into(),
        ..prompt().remove(0)
    };
    let messages = |count| {
        let mut parts = vec![ModelTextPart {
            text: "stable".into(),
            cache_boundary_after: true,
            cache_boundary_candidate_after: false,
        }];
        parts.extend((0..count).map(|index| ModelTextPart {
            text: format!(" observation {index}"),
            cache_boundary_after: false,
            cache_boundary_candidate_after: true,
        }));
        parts.push(ModelTextPart {
            text: " variable suffix".into(),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
        vec![
            system.clone(),
            segmented_text_message(
                "user",
                SegmentedModelText {
                    mind_prefix: false,
                    parts,
                    prompt_cache_key: None,
                },
            )
            .unwrap(),
        ]
    };
    for (endpoint, strategy, expected) in [
        (
            "https://api.anthropic.com/v1",
            PromptCacheStrategy::Delta,
            true,
        ),
        (
            "https://api.anthropic.com/v1",
            PromptCacheStrategy::Disabled,
            false,
        ),
        (
            "https://anthropic-gateway.example.test/v1",
            PromptCacheStrategy::Delta,
            false,
        ),
        (
            "https://anthropic-gateway.example.test/v1",
            PromptCacheStrategy::Full,
            false,
        ),
        (
            "https://anthropic-gateway.example.test/v1",
            PromptCacheStrategy::ExplicitContentBoundaries,
            true,
        ),
    ] {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol: ModelProtocol::AnthropicMessages,
                base_url: endpoint.into(),
                models: BTreeMap::from([(
                    "test-model".into(),
                    ProviderModelConfig {
                        prompt_cache_strategy: strategy,
                        ..Default::default()
                    },
                )]),
                ..Default::default()
            },
            "test-model".into(),
            None,
            &LlmConfig::default(),
        )
        .unwrap();
        for (count, expected_markers) in [
            (1, vec!["stable", " observation 0"]),
            (2, vec!["stable", " observation 0", " observation 1"]),
            (3, vec!["stable", " observation 1", " observation 2"]),
        ] {
            // A single system slot leaves three for message boundaries,
            // enough for the fixed prefix, most recent reusable, and new end.
            let original = messages(count);
            let prepared = client
                .prepare_prompt_cache_messages("test-model", original.clone(), &[], None, true)
                .unwrap();
            let request = client.request_for_model("test-model", &prepared, &[]);
            let blocks = request["messages"][0]["content"].as_array().unwrap();
            let text = blocks
                .iter()
                .map(|block| block["text"].as_str().unwrap())
                .collect::<String>();
            assert_eq!(text, model_visible_message_text(&original[1]));
            if expected {
                let markers = blocks
                    .iter()
                    .filter(|block| block.get("cache_control").is_some())
                    .map(|block| block["text"].as_str().unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(markers, expected_markers, "{endpoint}, request {count}");
                assert_eq!(request["system"][0]["cache_control"]["type"], "ephemeral");
                assert_eq!(
                    request.to_string().matches("\"cache_control\"").count(),
                    markers.len() + 1
                );
            } else {
                if strategy == PromptCacheStrategy::Delta {
                    let parts = segmented_model_text(&original[1]).unwrap().parts;
                    assert_eq!(blocks.len(), parts.len());
                    for (block, part) in blocks.iter().zip(parts) {
                        assert_eq!(block, &json!({"type":"text", "text":part.text}));
                    }
                } else {
                    assert_eq!(blocks.len(), 1);
                }
                assert!(!request.to_string().contains("cache_control"));
            }
        }
    }
}

#[test]
fn large_mind_candidate_gets_breakpoint_without_displacing_inbox_history() {
    let client = client(
        ModelProtocol::AnthropicMessages,
        "https://api.anthropic.com/v1".into(),
        1,
    );
    let system = Message {
        role: "system".into(),
        ..prompt().remove(0)
    };
    let make = |obs: &[&str], mind_tag: &str| {
        let mut parts = vec![ModelTextPart {
            text: "stable".into(),
            cache_boundary_after: true,
            cache_boundary_candidate_after: false,
        }];
        parts.push(ModelTextPart {
            text: " (inbox".into(),
            cache_boundary_after: obs.is_empty(),
            cache_boundary_candidate_after: obs.is_empty(),
        });
        for (idx, item) in obs.iter().enumerate() {
            parts.push(ModelTextPart {
                text: format!(" (obs {item})"),
                cache_boundary_after: idx + 1 == obs.len(),
                cache_boundary_candidate_after: true,
            });
        }
        parts.push(ModelTextPart {
            text: format!(") (mind {mind_tag})"),
            cache_boundary_after: false,
            cache_boundary_candidate_after: true,
        });
        parts.push(ModelTextPart {
            text: " (evaluate (tick 1)))".into(),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
        vec![
            system.clone(),
            segmented_text_message(
                "user",
                SegmentedModelText {
                    mind_prefix: false,
                    parts,
                    prompt_cache_key: None,
                },
            )
            .unwrap(),
        ]
    };

    let req1 = client
        .prepare_prompt_cache_messages("test-model", make(&["a"], "m1"), &[], None, true)
        .unwrap();
    let json1 = client.request_for_model("test-model", &req1, &[]);
    let marked1: Vec<&str> = json1["messages"][0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| b.get("cache_control").is_some())
        .map(|b| b["text"].as_str().unwrap())
        .collect();
    assert_eq!(marked1, vec!["stable", " (obs a)", ") (mind m1)"]);

    // Appending obs b keeps historical anchor (obs a) alongside new end (obs b).
    let req2 = client
        .prepare_prompt_cache_messages("test-model", make(&["a", "b"], "m1"), &[], None, true)
        .unwrap();
    let json2 = client.request_for_model("test-model", &req2, &[]);
    let marked2: Vec<&str> = json2["messages"][0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| b.get("cache_control").is_some())
        .map(|b| b["text"].as_str().unwrap())
        .collect();
    assert_eq!(marked2, vec!["stable", " (obs a)", " (obs b)"]);
}

#[test]
fn claude_oauth_cache_profile_never_mixes_generic_5m_before_1h_breakpoints() {
    fn cache_controls(value: &Value, controls: &mut Vec<Value>) {
        match value {
            Value::Array(values) => values
                .iter()
                .for_each(|value| cache_controls(value, controls)),
            Value::Object(object) => {
                if let Some(control) = object.get("cache_control") {
                    controls.push(control.clone());
                }
                object
                    .iter()
                    .filter(|(key, _)| key.as_str() != "cache_control")
                    .for_each(|(_, value)| cache_controls(value, controls));
            }
            _ => {}
        }
    }
    let model = "claude-sonnet-4-6";
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            models: BTreeMap::from([(
                model.into(),
                ProviderModelConfig {
                    prompt_cache_strategy: PromptCacheStrategy::ExplicitContentBoundaries,
                    ..Default::default()
                },
            )]),
            ..Default::default()
        },
        "claude-code",
        model.into(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let messages = vec![
        Message {
            role: "system".into(),
            content: "stable system".into(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        segmented_text_message(
            "user",
            SegmentedModelText {
                mind_prefix: false,
                parts: vec![ModelTextPart {
                    text: "stable context".into(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                }],
                prompt_cache_key: None,
            },
        )
        .unwrap(),
    ];
    let tools = vec![ToolDefinition {
        name: "lookup".into(),
        description: "lookup".into(),
        parameters: json!({"type":"object"}),
    }];
    let request = client.request_for_model(model, &messages, &tools);
    let mut controls = Vec::new();
    cache_controls(&request, &mut controls);
    assert!(!controls.is_empty());
    assert!(controls.len() <= 4);
    assert!(controls
        .iter()
        .all(|control| control["type"] == "ephemeral" && control["ttl"] == "1h"));
}

#[test]
fn claude_oauth_legacy_model_preserves_multi_turn_1h_prefix_before_dynamic_tail() {
    let model = "claude-sonnet-4-6";
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            models: BTreeMap::from([(
                model.into(),
                ProviderModelConfig {
                    prompt_cache_strategy: PromptCacheStrategy::Delta,
                    ..Default::default()
                },
            )]),
            ..Default::default()
        },
        "claude-code",
        model.into(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let tools = vec![ToolDefinition {
        name: "lookup".into(),
        description: "lookup".into(),
        parameters: json!({"type": "object"}),
    }];
    let make_messages = |obs_b: Option<&str>, tail: &str| {
        let mut parts = vec![ModelTextPart {
            text: "(context (protocol (version 1)) (inbox (obs a)".into(),
            cache_boundary_after: true,
            cache_boundary_candidate_after: false,
        }];
        if let Some(obs_b) = obs_b {
            parts.push(ModelTextPart {
                text: obs_b.into(),
                cache_boundary_after: true,
                cache_boundary_candidate_after: true,
            });
        }
        parts.push(ModelTextPart {
            text: tail.into(),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
        vec![
            Message {
                role: "system".into(),
                content: "stable morphz system prompt".into(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            segmented_text_message(
                "user",
                SegmentedModelText {
                    mind_prefix: false,
                    parts,
                    prompt_cache_key: None,
                },
            )
            .unwrap(),
        ]
    };

    let m1 = make_messages(None, " (evaluate (tick 1)))");
    let m2 = make_messages(Some(" (obs b)"), " (evaluate (tick 2)))");
    let p1 = client
        .prepare_prompt_cache_messages(model, m1, &tools, None, true)
        .unwrap();
    let p2 = client
        .prepare_prompt_cache_messages(model, m2, &tools, None, true)
        .unwrap();
    let r1 = client.request_for_model(model, &p1, &tools);
    let r2 = client.request_for_model(model, &p2, &tools);

    let c1 = r1["messages"][0]["content"].as_array().unwrap();
    let c2 = r2["messages"][0]["content"].as_array().unwrap();
    // Blocks 0..3 are [date reminder, system-reminder, protocol+obs_a (1h)] and must match byte-for-byte.
    assert_eq!(c1[0], c2[0]);
    assert_eq!(c1[1], c2[1]);
    assert_eq!(c1[2], c2[2]);
    assert_eq!(
        c1[2]["cache_control"],
        json!({"type": "ephemeral", "ttl": "1h"})
    );
    assert_eq!(
        c2[3]["cache_control"],
        json!({"type": "ephemeral", "ttl": "1h"})
    );
    assert!(c2.last().unwrap().get("cache_control").is_none());
}

#[test]
fn claude_oauth_mid_conversation_system_precedes_dynamic_context_and_stays_cache_stable() {
    let model = "claude-opus-5";
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            models: BTreeMap::from([(
                model.into(),
                ProviderModelConfig {
                    prompt_cache_strategy: PromptCacheStrategy::Delta,
                    ..Default::default()
                },
            )]),
            ..Default::default()
        },
        "claude-code",
        model.into(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let tools = vec![ToolDefinition {
        name: "lookup".into(),
        description: "lookup".into(),
        parameters: json!({"type": "object"}),
    }];
    let make_messages = |tail: &str| {
        vec![
            Message {
                role: "system".into(),
                content: "stable morphz system prompt".into(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            segmented_text_message(
                "user",
                SegmentedModelText {
                    mind_prefix: false,
                    parts: vec![
                        ModelTextPart {
                            text: "(context (protocol (version 1)) (inbox (obs a)".into(),
                            cache_boundary_after: true,
                            cache_boundary_candidate_after: false,
                        },
                        ModelTextPart {
                            text: tail.into(),
                            cache_boundary_after: false,
                            cache_boundary_candidate_after: false,
                        },
                    ],
                    prompt_cache_key: None,
                },
            )
            .unwrap(),
        ]
    };

    let p1 = client
        .prepare_prompt_cache_messages(model, make_messages(" (tick 1))"), &tools, None, true)
        .unwrap();
    let p2 = client
        .prepare_prompt_cache_messages(model, make_messages(" (tick 2))"), &tools, None, true)
        .unwrap();
    let r1 = client.request_for_model(model, &p1, &tools);
    let r2 = client.request_for_model(model, &p2, &tools);

    // Date (0) + relocated system (1) MUST precede the dynamic Context message (2).
    assert_eq!(r1["messages"][0]["role"], "user");
    assert_eq!(r1["messages"][1]["role"], "system");
    assert_eq!(r1["messages"][2]["role"], "user");
    assert_eq!(r1["messages"][0], r2["messages"][0]);
    assert_eq!(r1["messages"][1], r2["messages"][1]);
    assert_eq!(
        r1["messages"][1]["content"][0]["cache_control"],
        json!({"type": "ephemeral", "ttl": "1h"})
    );
    assert_eq!(
        r1["messages"][2]["content"][0],
        r2["messages"][2]["content"][0]
    );
    assert_eq!(
        r1["messages"][2]["content"][0]["cache_control"],
        json!({"type": "ephemeral", "ttl": "1h"})
    );
    assert!(r1["messages"][2]["content"][1]
        .get("cache_control")
        .is_none());
}

#[test]
fn anthropic_thinking_mode_is_explicit_and_independent_of_effort_and_schema() {
    let model = "claude-sonnet-4-6";
    let profile: ProviderModelConfig =
        toml::from_str("anthropic_thinking = { type = 'adaptive', display = 'omitted' }").unwrap();
    let provider = ProviderConfig {
        protocol: ModelProtocol::AnthropicMessages,
        models: BTreeMap::from([(model.into(), profile)]),
        ..Default::default()
    };
    let client = ProtocolClient::new(&provider, model.into(), None, &LlmConfig::default()).unwrap();
    client
        .set_reasoning_effort(Some(ReasoningEffort::High))
        .unwrap();
    let mut request = client.request_for_model(model, &prompt(), &[]);
    assert_eq!(
        request["thinking"],
        json!({"type":"adaptive","display":"omitted"})
    );
    assert_eq!(request["output_config"]["effort"], "high");
    apply_output_encoding(
        ModelProtocol::AnthropicMessages,
        &mut request,
        Some(crate::llm::ModelOutputEncoding::JsonSchema {
            name: "result".into(),
            schema: json!({"type":"object"}),
            strict: true,
        }),
    )
    .unwrap();
    assert_eq!(request["thinking"]["type"], "adaptive");
    assert_eq!(request["output_config"]["effort"], "high");
    assert_eq!(request["output_config"]["format"]["type"], "json_schema");

    let default = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            ..Default::default()
        },
        model.into(),
        None,
        &LlmConfig::default(),
    )
    .unwrap()
    .request_for_model(model, &prompt(), &[]);
    assert!(default.get("thinking").is_none());

    for (mode, expected) in [
        ("{ type = 'disabled' }", json!({"type":"disabled"})),
        (
            "{ type = 'between_tools' }",
            json!({"type":"between_tools"}),
        ),
        (
            "{ type = 'enabled', budget_tokens = 2048 }",
            json!({"type":"enabled","budget_tokens":2048}),
        ),
    ] {
        let profile: ProviderModelConfig =
            toml::from_str(&format!("anthropic_thinking = {mode}")).unwrap();
        assert_eq!(
            serde_json::to_value(profile.anthropic_thinking).unwrap(),
            expected
        );
    }
    let invalid_budget: ProviderModelConfig =
        toml::from_str("anthropic_thinking = { type = 'enabled', budget_tokens = 1000 }").unwrap();
    let error = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            models: BTreeMap::from([(model.into(), invalid_budget)]),
            ..Default::default()
        },
        model.into(),
        None,
        &LlmConfig::default(),
    )
    .err()
    .expect("invalid manual thinking budget must fail before HTTP");
    assert!(error.to_string().contains("at least 1024"));
}

#[tokio::test]
async fn anthropic_rejects_invalid_effective_thinking_controls_before_http() {
    let profile = |max_output_tokens| ProviderModelConfig {
        max_output_tokens,
        anthropic_thinking: Some(AnthropicThinkingConfig::Enabled {
            budget_tokens: 8192,
            display: None,
        }),
        ..Default::default()
    };
    let new = |profile, max_output_tokens| {
        ProtocolClient::new(
            &ProviderConfig {
                protocol: ModelProtocol::AnthropicMessages,
                base_url: "http://127.0.0.1:1".into(),
                models: BTreeMap::from([("test-model".into(), profile)]),
                ..Default::default()
            },
            "test-model".into(),
            None,
            &LlmConfig {
                max_output_tokens,
                ..Default::default()
            },
        )
    };
    for (profile, override_tokens) in [(profile(None), None), (profile(Some(10000)), Some(8192))] {
        let error = new(profile, override_tokens)
            .err()
            .expect("budget must leave room for output");
        assert_eq!(
            error.downcast_ref::<ModelFailure>().unwrap().kind,
            ModelFailureKind::InvalidModelOrRequest
        );
        assert!(error
            .to_string()
            .contains("must exceed thinking budget_tokens"));
    }
    let valid = new(profile(Some(8193)), None).unwrap();
    assert_eq!(
        valid.request_for_model("test-model", &prompt(), &[])["max_tokens"],
        8193
    );
    let valid_override = new(profile(Some(8192)), Some(10000)).unwrap();
    assert_eq!(
        valid_override.request_for_model("test-model", &prompt(), &[])["max_tokens"],
        10000
    );

    let client = new(
        ProviderModelConfig {
            anthropic_thinking: Some(AnthropicThinkingConfig::BetweenTools),
            supported_reasoning_efforts: Some(ReasoningEffort::ALL.to_vec()),
            ..Default::default()
        },
        None,
    )
    .unwrap();
    for effort in [
        None,
        Some(ReasoningEffort::Low),
        Some(ReasoningEffort::Medium),
        Some(ReasoningEffort::High),
    ] {
        assert!(client
            .prepare_prompt_cache_messages("test-model", prompt(), &[], Some(effort), true)
            .is_ok());
    }
    for effort in [
        ReasoningEffort::Off,
        ReasoningEffort::XHigh,
        ReasoningEffort::Max,
    ] {
        client.set_reasoning_effort(Some(effort)).unwrap();
        let error = client
            .create_completion(prompt(), vec![])
            .await
            .unwrap_err();
        assert_eq!(
            error.downcast_ref::<ModelFailure>().unwrap().kind,
            ModelFailureKind::InvalidModelOrRequest
        );
        assert!(error.to_string().contains("between_tools"));
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: "ctx".into(),
                session_id: "session".into(),
                attempt_id: "attempt".into(),
                objective_id: None,
                required_capabilities: vec![],
            })
            .await
            .unwrap();
        let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
        let error = client
            .create_completion_bound_stream_with_options(
                &binding,
                prompt(),
                vec![],
                None,
                stream,
                crate::llm::ModelRequestOptions {
                    reasoning_effort: Some(Some(effort)),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            error.downcast_ref::<ModelFailure>().unwrap().kind,
            ModelFailureKind::InvalidModelOrRequest
        );
        assert!(error.to_string().contains("between_tools"));
    }
}

#[tokio::test]
async fn anthropic_stream_continuation_survives_the_complete_transport_round_trip() {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let captured = Arc::clone(&requests);
    let request_count = Arc::clone(&attempts);
    let app = Router::new().route(
        "/messages",
        post(move |Json(body): Json<Value>| {
            captured.lock().unwrap().push(body);
            let attempt = request_count.fetch_add(1, Ordering::SeqCst);
            async move {
                let wire = if attempt == 0 {
                    [
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}),
                        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"checking"}}),
                        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"opaque-signature"}}),
                        json!({"type":"content_block_stop","index":0}),
                        json!({"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque-data"}}),
                        json!({"type":"content_block_stop","index":1}),
                        json!({"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}}),
                        json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"id\":1}"}}),
                        json!({"type":"content_block_stop","index":2}),
                        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}),
                        json!({"type":"message_stop"}),
                    ].into_iter().map(|event| format!("data: {event}\n\n")).collect::<String>()
                } else {
                    [
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"done"}}),
                        json!({"type":"content_block_stop","index":0}),
                        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                        json!({"type":"message_stop"}),
                    ].into_iter().map(|event| format!("data: {event}\n\n")).collect::<String>()
                };
                AxumResponse::builder().header("content-type", "text/event-stream").body(Body::from(wire)).unwrap()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = client(
        ModelProtocol::AnthropicMessages,
        format!("http://{address}"),
        1,
    );
    let first = client
        .create_completion_with_state(prompt(), vec![])
        .await
        .unwrap();
    let continuation = first.provider_continuation.unwrap();
    let call = &first.response.tool_calls[0];
    let messages = vec![
        prompt().into_iter().next().unwrap(),
        provider_continuation_message(continuation).unwrap(),
        Message {
            role: "assistant".into(),
            content: first.response.content,
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: call.id.clone(),
                r#type: call.r#type.clone(),
                function: FunctionCall {
                    name: call.func_name.clone(),
                    arguments: call.arguments.clone(),
                },
            }]),
        },
        Message {
            role: "tool".into(),
            content: "result".into(),
            name: None,
            tool_call_id: Some(call.id.clone()),
            tool_calls: None,
        },
    ];
    let second = client
        .create_completion_with_state(messages, vec![])
        .await
        .unwrap();
    assert_eq!(second.response.content, "done");
    assert!(second.provider_continuation.is_none());
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[1].get("system").is_none(),
        "opaque marker must not become a system prompt"
    );
    assert_eq!(
        requests[1]["messages"][1]["content"][0],
        json!({"type":"thinking","thinking":"checking","signature":"opaque-signature"})
    );
    assert_eq!(
        requests[1]["messages"][1]["content"][1],
        json!({"type":"redacted_thinking","data":"opaque-data"})
    );
    assert_eq!(
        requests[1]["messages"][1]["content"][2]["tool_use_id"],
        Value::Null
    );
    assert_eq!(requests[1]["messages"][1]["content"][2]["id"], "toolu_1");
    assert_eq!(
        requests[1]["messages"][2]["content"][0]["tool_use_id"],
        "toolu_1"
    );
    server.abort();
}

#[test]
fn anthropic_tool_input_uses_nonblank_deltas_or_initial_object() {
    for (initial, deltas, expected) in [
        (json!({}), vec![""], json!({})),
        (json!({"id":1}), vec![], json!({"id":1})),
        (json!({"id":1}), vec!["", " \t"], json!({"id":1})),
        (json!({}), vec!["", " ", "{\"id\":", "2}"], json!({"id":2})),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let mut frames = vec![
            json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"lookup","input":initial}}),
        ];
        frames.extend(deltas.into_iter().map(|delta| json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":delta}})));
        frames.extend([
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}),
            json!({"type":"message_stop"}),
        ]);
        let client = client(
            ModelProtocol::AnthropicMessages,
            "http://127.0.0.1:1".into(),
            1,
        );
        for frame in frames {
            client
                .apply_sse_frame(
                    ModelProtocol::AnthropicMessages,
                    format!("data: {frame}\n\n").as_bytes(),
                    &mut accumulator,
                    &tx,
                    None,
                )
                .unwrap();
        }
        let response = accumulator.finish(&tx).unwrap();
        let mut emitted_arguments = String::new();
        let mut emitted_completion = false;
        let mut continuation = None;
        while let Ok(event) = rx.try_recv() {
            match event {
                ModelStreamEvent::ToolArgumentsDelta { delta, .. } => {
                    assert!(!emitted_completion);
                    emitted_arguments.push_str(&delta);
                }
                ModelStreamEvent::ToolCallCompleted { .. } => emitted_completion = true,
                ModelStreamEvent::ProviderContinuation {
                    continuation: state,
                } => continuation = Some(state),
                _ => {}
            }
        }
        assert!(emitted_completion);
        assert_eq!(emitted_arguments, response.tool_calls[0].arguments);
        assert_eq!(
            serde_json::from_str::<Value>(&emitted_arguments).unwrap(),
            expected
        );
        let Some(ProviderContinuation::AnthropicMessages { blocks }) = continuation else {
            panic!("missing native state");
        };
        assert_eq!(blocks[0]["input"], expected);
    }
}

#[test]
fn anthropic_max_tokens_retains_only_closed_signed_state_and_final_usage() {
    let signed = json!({"type":"thinking","thinking":"","signature":"signed"});
    for (stop, terminal, kind) in [
        ("max_tokens", true, Some(ModelFailureKind::OutputLimit)),
        ("tool_use", true, Some(ModelFailureKind::ServerUnavailable)),
        ("max_tokens", false, None),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut accumulator = StreamAccumulator::default();
        let mut events = vec![
            json!({"type":"content_block_start","index":0,"content_block":signed.clone()}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"partial","name":"lookup","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"id\":"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":stop},"usage":{"output_tokens":50}}),
        ];
        if terminal {
            events.push(json!({"type":"message_stop"}));
        }
        for event in events {
            accumulator
                .apply(ModelProtocol::AnthropicMessages, event, &tx)
                .unwrap();
        }
        let error = accumulator.finish(&tx).unwrap_err();
        assert_eq!(
            error
                .downcast_ref::<ModelFailure>()
                .map(|failure| failure.kind),
            kind
        );
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(!events
            .iter()
            .any(|event| matches!(event, ModelStreamEvent::ToolCallCompleted { .. })));
        assert!(events.iter().any(|event| matches!(event, ModelStreamEvent::Usage { usage } if usage.output_tokens == Some(50))));
        let replay = events.iter().find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        });
        assert_eq!(
            replay,
            (stop == "max_tokens" && terminal)
                .then(|| ProviderContinuation::AnthropicMessages {
                    blocks: vec![signed.clone()]
                })
                .as_ref()
        );
    }
}

#[test]
fn truncated_stream_is_never_promoted_to_a_successful_response() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({"type":"response.output_text.delta","delta":"partial"}),
            &tx,
        )
        .unwrap();

    let error = accumulator.finish(&tx).unwrap_err().to_string();
    assert!(error.contains("protocol terminal event"));
}

#[test]
fn responses_incomplete_event_preserves_partial_output_as_a_distinct_terminal() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.incomplete",
                "response":{
                    "status":"incomplete",
                    "error":null,
                    "incomplete_details":{"reason":"max_output_tokens"},
                    "output":[{
                        "type":"message",
                        "status":"in_progress",
                        "content":[{"type":"output_text","text":"authentication is user content, not an error code"}]
                    }]
                }
            }),
            &tx,
        )
        .unwrap();

    let error = accumulator.finish(&tx).unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
    assert_eq!(failure.provider_code.as_deref(), Some("max_output_tokens"));
    assert!(!failure.message.contains("authentication"));
    assert!(!failure.message.contains("user content"));
    assert!(!failure.kind.uses_provider_recovery());
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|event| matches!(
            event,
            ModelStreamEvent::TextDelta { text }
                if text == "authentication is user content, not an error code"
        ))
    );
}

#[test]
fn responses_reasoning_only_output_limit_is_a_resumable_boundary() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.reasoning_summary_text.delta",
                "delta":"reasoning progress"
            }),
            &tx,
        )
        .unwrap();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({"type":"response.reasoning_summary_text.done"}),
            &tx,
        )
        .unwrap();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.incomplete",
                "response":{
                    "error":null,
                    "incomplete_details":{"reason":"max_output_tokens"},
                    "output":[{
                        "type":"reasoning",
                        "id":"reasoning-output-limit",
                        "encrypted_content":"opaque-output-limit-state"
                    }],
                    "usage":{
                        "input_tokens":100,
                        "output_tokens":4096,
                        "total_tokens":4196,
                        "output_tokens_details":{"reasoning_tokens":4096}
                    }
                }
            }),
            &tx,
        )
        .unwrap();

    let error = accumulator.finish(&tx).unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
    assert!(!failure.kind.uses_provider_recovery());
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ProviderContinuation {
            continuation: ProviderContinuation::OpenaiResponses { reasoning_items }
        } if reasoning_items.iter().any(|item| {
            item["id"] == "reasoning-output-limit"
                && item["encrypted_content"] == "opaque-output-limit-state"
        })
    )));
}

#[test]
fn responses_summary_only_output_limit_does_not_require_a_reasoning_item() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.reasoning_summary_text.delta",
                "delta":"GLM still has useful reasoning progress"
            }),
            &tx,
        )
        .unwrap();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({"type":"response.reasoning_summary_text.done"}),
            &tx,
        )
        .unwrap();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.incomplete",
                "response":{
                    "status":"incomplete",
                    "error":null,
                    "incomplete_details":{"reason":"max_output_tokens"},
                    "output":[],
                    "usage":{
                        "input_tokens":100,
                        "output_tokens":4096,
                        "total_tokens":4196,
                        "output_tokens_details":{"reasoning_tokens":4096}
                    }
                }
            }),
            &tx,
        )
        .unwrap();

    let error = accumulator.finish(&tx).unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(events.iter().any(|event| matches!(
        event,
        ModelStreamEvent::ReasoningSummaryDelta { text }
            if text == "GLM still has useful reasoning progress"
    )));
    assert!(!events
        .iter()
        .any(|event| matches!(event, ModelStreamEvent::Failed { .. })));
}

#[test]
fn responses_completed_rejects_an_embedded_failed_state() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    let error = accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.completed",
                "response":{
                    "status":"failed",
                    "error":{"code":"server_error","message":"upstream failed"}
                }
            }),
            &tx,
        )
        .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::ServerUnavailable);
    assert_eq!(failure.provider_code.as_deref(), Some("server_error"));
    assert!(failure.message.contains("upstream failed"));
}

#[test]
fn responses_zero_token_empty_completion_is_request_scoped() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.completed",
                "response":{
                    "status":"completed",
                    "output":[],
                    "usage":{"input_tokens":143476,"output_tokens":0,"total_tokens":143476}
                }
            }),
            &tx,
        )
        .unwrap();

    let error = accumulator.finish(&tx).unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::EmptyResponse);
    assert!(!failure.kind.is_provider_transient());
    assert!(!failure.kind.uses_provider_recovery());
    assert!(failure.message.contains("output_tokens=0"));
}

#[test]
fn responses_completed_backfills_terminal_only_text() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.completed",
                "response":{
                    "status":"completed",
                    "output":[{
                        "type":"message",
                        "role":"assistant",
                        "status":"completed",
                        "content":[{"type":"output_text","text":"terminal answer"}]
                    }],
                    "usage":{"input_tokens":143476,"output_tokens":0,"total_tokens":143476}
                }
            }),
            &tx,
        )
        .unwrap();

    assert_eq!(accumulator.finish(&tx).unwrap().content, "terminal answer");
    assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|event| {
        matches!(event, ModelStreamEvent::TextDelta { text } if text == "terminal answer")
    }));
}

#[test]
fn responses_completed_backfills_terminal_only_function_call() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(
            ModelProtocol::OpenaiResponses,
            json!({
                "type":"response.completed",
                "response":{
                    "status":"completed",
                    "output":[{
                        "type":"function_call",
                        "call_id":"call-terminal",
                        "name":"lookup",
                        "arguments":"{\"id\":7}"
                    }],
                    "usage":{"input_tokens":143476,"output_tokens":0,"total_tokens":143476}
                }
            }),
            &tx,
        )
        .unwrap();

    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].id, "call-terminal");
    assert_eq!(response.tool_calls[0].func_name, "lookup");
    assert_eq!(response.tool_calls[0].arguments, "{\"id\":7}");
}

#[test]
fn responses_completed_does_not_duplicate_streamed_text() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for event in [
        json!({"type":"response.output_text.delta","delta":"streamed answer"}),
        json!({
            "type":"response.completed",
            "response":{
                "status":"completed",
                "output":[{
                    "type":"message",
                    "role":"assistant",
                    "status":"completed",
                    "content":[{"type":"output_text","text":"streamed answer"}]
                }]
            }
        }),
    ] {
        accumulator
            .apply(ModelProtocol::OpenaiResponses, event, &tx)
            .unwrap();
    }

    assert_eq!(accumulator.finish(&tx).unwrap().content, "streamed answer");
}

#[test]
fn responses_nonstream_failed_status_preserves_the_provider_error() {
    let error = parse_openai_responses_response(json!({
        "status":"failed",
        "error":{"code":"upstream_failure","message":"gateway failed"},
        "output":[]
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::ServerUnavailable);
    assert_eq!(failure.provider_code.as_deref(), Some("upstream_failure"));
    assert!(failure.message.contains("gateway failed"));
}

#[test]
fn responses_nonstream_incomplete_status_is_not_a_provider_failure() {
    let error = parse_openai_responses_response(json!({
        "status":"incomplete",
        "error":null,
        "incomplete_details":{"reason":"max_output_tokens"},
        "output":[]
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::OutputLimit);
    assert_eq!(failure.provider_code.as_deref(), Some("max_output_tokens"));
    assert!(!failure.kind.uses_provider_recovery());
}

#[test]
fn responses_nonstream_content_filter_incomplete_is_a_safety_boundary() {
    let error = parse_openai_responses_response(json!({
        "status":"incomplete",
        "error":null,
        "incomplete_details":{"reason":"content_filter"},
        "output":[]
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::SafetyRefusal);
    assert_eq!(failure.provider_code.as_deref(), Some("content_filter"));
    assert!(!failure.kind.uses_provider_recovery());
}

#[test]
fn responses_nonstream_unknown_incomplete_reason_stays_distinct_from_failed() {
    let error = parse_openai_responses_response(json!({
        "status":"incomplete",
        "error":null,
        "incomplete_details":{"reason":"provider_specific_boundary"},
        "output":[]
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::IncompleteResponse);
    assert_eq!(
        failure.provider_code.as_deref(),
        Some("provider_specific_boundary")
    );
    assert!(!failure.kind.uses_provider_recovery());
}

#[test]
fn responses_nonstream_zero_token_empty_completion_is_request_scoped() {
    let error = parse_openai_responses_response(json!({
        "status":"completed",
        "output":[],
        "usage":{"input_tokens":143476,"output_tokens":0,"total_tokens":143476}
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::EmptyResponse);
    assert!(!failure.kind.is_provider_transient());
    assert!(!failure.kind.uses_provider_recovery());
    assert!(failure.message.contains("output_tokens=0"));
}

#[test]
fn anthropic_refusal_terminal_is_typed_and_request_scoped() {
    let error = parse_anthropic_response(json!({
        "id":"msg-refused",
        "type":"message",
        "role":"assistant",
        "content":[],
        "stop_reason":"refusal"
    }))
    .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::SafetyRefusal);
    assert_eq!(failure.provider_code.as_deref(), Some("refusal"));
    assert!(!failure.kind.uses_provider_recovery());
}

#[test]
fn anthropic_stream_refusal_terminal_is_typed_and_request_scoped() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    let error = accumulator
        .apply(
            ModelProtocol::AnthropicMessages,
            json!({
                "type":"message_delta",
                "delta":{"stop_reason":"refusal"},
                "usage":{"output_tokens":0}
            }),
            &tx,
        )
        .unwrap_err();

    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::SafetyRefusal);
    assert_eq!(failure.provider_code.as_deref(), Some("refusal"));
    assert!(!failure.kind.uses_provider_recovery());
}

#[tokio::test]
async fn responses_done_without_native_terminal_is_a_provider_failure() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = requests.clone();
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = observed.clone();
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                AxumResponse::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from("data: [DONE]\n\n"))
                    .unwrap()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = client(
        ModelProtocol::OpenaiResponses,
        format!("http://{address}"),
        5,
    );
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

    let error = client
        .create_completion_measured_stream(prompt(), vec![], None, tx)
        .await
        .unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::ServerUnavailable);
    assert!(failure.message.contains("[DONE]"));
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn named_sse_error_without_a_json_type_is_preserved() {
    let app = Router::new().route(
        "/responses",
        post(|| async {
            AxumResponse::builder()
                .header("content-type", "text/event-stream")
                .body(Body::from(concat!(
                    "event: error\n",
                    "data: {\"error\":{\"code\":\"upstream_failure\",\"message\":\"gateway failed\"}}\n\n"
                )))
                .unwrap()
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = client(
        ModelProtocol::OpenaiResponses,
        format!("http://{address}"),
        1,
    );
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

    let error = client
        .create_completion_measured_stream(prompt(), vec![], None, tx)
        .await
        .unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::ServerUnavailable);
    assert_eq!(failure.provider_code.as_deref(), Some("upstream_failure"));
    assert!(failure.message.contains("gateway failed"));
}

async fn run_stream_fixture(
    protocol: ModelProtocol,
    wire: String,
) -> (Result<Response, ProviderError>, Vec<ModelStreamEvent>) {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = requests.clone();
    let app = Router::new().fallback(post(move || {
        let observed = observed.clone();
        let wire = wire.clone();
        async move {
            observed.fetch_add(1, Ordering::SeqCst);
            AxumResponse::builder()
                .header("content-type", "text/event-stream")
                .body(Body::from(wire))
                .unwrap()
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = client(protocol, format!("http://{address}"), 3);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let result = client
        .create_completion_measured_stream(prompt(), vec![], None, tx)
        .await;
    server.abort();
    assert_eq!(requests.load(Ordering::SeqCst), 1, "{protocol:?}");
    let events = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    (result, events)
}

#[tokio::test]
async fn data_only_error_cannot_be_overwritten_by_a_success_terminal() {
    for (protocol, first, terminal) in [
        (
            ModelProtocol::OpenaiChat,
            json!({"choices":[{"delta":{"content":"partial","tool_calls":[{"index":0,"id":"c","function":{"name":"lookup","arguments":"{\"key\":"}}]}}]}),
            "[DONE]",
        ),
        (
            ModelProtocol::OpenaiResponses,
            json!({"type":"response.output_text.delta","delta":"partial"}),
            r#"{"type":"response.completed","response":{}}"#,
        ),
        (
            ModelProtocol::AnthropicMessages,
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}),
            r#"{"type":"message_stop"}"#,
        ),
        (
            ModelProtocol::GeminiContent,
            json!({"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}),
            r#"{"candidates":[{"finishReason":"STOP"}]}"#,
        ),
    ] {
        let error =
            json!({"error":{"code":"insufficient_balance","message":"Insufficient Balance"}});
        let wire = format!("data: {first}\n\ndata: {error}\n\ndata: {terminal}\n\n");
        let (result, events) = run_stream_fixture(protocol, wire).await;
        let err = result.expect_err("a provider error invalidates an otherwise usable prefix");
        let failure = err.downcast_ref::<ModelFailure>().unwrap();
        assert_eq!(
            failure.kind,
            ModelFailureKind::QuotaExhausted,
            "{protocol:?}"
        );
        assert_eq!(
            failure.provider_code.as_deref(),
            Some("insufficient_balance")
        );
        assert!(events.iter().any(|event| {
            matches!(event, ModelStreamEvent::TextDelta { text } if text == "partial")
        }));
        assert!(matches!(
            events.last(),
            Some(ModelStreamEvent::Failed { .. })
        ));
        assert!(!events.iter().any(|event| matches!(
            event,
            ModelStreamEvent::Completed | ModelStreamEvent::ToolCallCompleted { .. }
        )));
    }
}

#[test]
fn data_only_error_preserves_provider_failure_on_json_responses() {
    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let err = parse_response(
            protocol,
            json!({"error":{"code":"insufficient_balance","message":"Insufficient Balance"}}),
        )
        .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ModelFailure>()
                .map(|failure| failure.kind),
            Some(ModelFailureKind::QuotaExhausted),
            "{protocol:?}"
        );
    }
}

#[tokio::test]
async fn interrupted_or_malformed_tool_stream_never_replays_after_visible_output() {
    let prefix = concat!(
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n",
        "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"c\",\"name\":\"read\"}}\n\n",
        "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\"}\n\n"
    );
    for tail in [
        "",
        "data: {\"type\":\"response.completed\"",
        "data: {bad}\n\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n",
        "data: [DONE]\n\n",
        "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":1,\"arguments\":\"{}\"}\n\n",
    ] {
        let (result, events) =
            run_stream_fixture(ModelProtocol::OpenaiResponses, format!("{prefix}{tail}")).await;
        assert!(result.is_err(), "accepted {tail}");
        assert!(matches!(events.last(), Some(ModelStreamEvent::Failed { .. })));
        assert!(events.iter().any(|event| matches!(
            event, ModelStreamEvent::ToolArgumentsDelta { index: 1, .. }
        )));
        assert!(!events.iter().any(|event| matches!(
            event,
            ModelStreamEvent::Completed | ModelStreamEvent::ToolCallCompleted { .. }
        )), "{tail}");
    }
}

#[test]
fn gemini_reports_cumulative_generation_including_thoughts_and_unknown_cache() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut stream = StreamAccumulator::default();
    for (meta, expected) in [
        (
            json!({"promptTokenCount":229082, "thoughtsTokenCount":5759, "candidatesTokenCount":17}),
            5776,
        ),
        (
            json!({"candidatesTokenCount":1638, "totalTokenCount":236479}),
            7397,
        ),
    ] {
        stream
            .apply_gemini(json!({"usageMetadata":meta}), &tx)
            .unwrap();
        let ModelStreamEvent::Usage { usage } = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(usage.output_tokens, Some(expected));
        assert_eq!(usage.reasoning_tokens, Some(5759));
        assert_eq!(usage.uncached_input_tokens, None);
        assert_eq!(usage.cached_input_tokens, None);
        assert_eq!(usage.raw, vec![meta]);
    }
    assert_eq!(stream.usage.total_tokens, Some(236479));
    assert_eq!(stream.usage.output_tokens, Some(7397));
    assert_eq!(stream.usage.raw.len(), 2);
}

#[test]
fn gemini_history_uses_original_counters_once_and_distinguishes_cache_zero() {
    for cached in [None, Some(0_u64), Some(630)] {
        let mut meta = json!({"promptTokenCount":1200, "candidatesTokenCount":42,
            "thoughtsTokenCount":81, "totalTokenCount":1323});
        if let Some(n) = cached {
            meta["cachedContentTokenCount"] = json!(n);
        }
        let mut usage = ModelUsage {
            input_tokens: Some(1200),
            uncached_input_tokens: Some(1200),
            output_tokens: Some(42),
            reasoning_tokens: Some(81),
            raw: vec![meta.clone()],
            ..Default::default()
        };
        for _ in 0..2 {
            gemini_usage::GeminiUsage::project_record(&mut usage);
            assert_eq!(usage.output_tokens, Some(123));
            assert_eq!(usage.reasoning_tokens, Some(81));
            assert_eq!(usage.total_tokens, Some(1323));
            assert_eq!(usage.cached_input_tokens, cached);
            assert_eq!(usage.uncached_input_tokens, cached.map(|n| 1200 - n));
            assert_eq!(usage.raw, vec![meta.clone()]);
        }
    }
}

#[test]
fn gemini_parallel_calls_preserve_native_ids_in_both_directions() {
    let parsed = parse_gemini_response(json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {"parts": [
                {"functionCall":{"id":"call-a","name":"lookup","args":{"id":1}}},
                {"functionCall":{"id":"call-b","name":"lookup","args":{"id":2}}}
            ]}
        }]
    }))
    .unwrap();
    assert_eq!(parsed.tool_calls[0].id, "call-a");
    assert_eq!(parsed.tool_calls[1].id, "call-b");

    let assistant = Message {
        role: "assistant".to_string(),
        content: String::new(),
        name: None,
        tool_call_id: None,
        tool_calls: Some(
            parsed
                .tool_calls
                .iter()
                .map(|call| ToolCall {
                    id: call.id.clone(),
                    r#type: "function".to_string(),
                    function: FunctionCall {
                        name: call.func_name.clone(),
                        arguments: call.arguments.clone(),
                    },
                })
                .collect(),
        ),
    };
    let tool_result = |id: &str, value: i32| Message {
        role: "tool".to_string(),
        content: json!({"value":value}).to_string(),
        name: Some("lookup".to_string()),
        tool_call_id: Some(id.to_string()),
        tool_calls: None,
    };
    let request = build_gemini_request(
        media::InputPolicy::new(ModelProtocol::GeminiContent, "", "", None),
        None,
        None,
        &[
            assistant,
            tool_result("call-b", 2),
            tool_result("call-a", 1),
        ],
        &[],
        PromptCacheWireMode::ImplicitText,
    );

    assert_eq!(
        request["contents"][0]["parts"][0]["functionCall"]["id"],
        "call-a"
    );
    assert_eq!(
        request["contents"][0]["parts"][1]["functionCall"]["id"],
        "call-b"
    );
    assert_eq!(
        request["contents"][1]["parts"][0]["functionResponse"]["id"],
        "call-b"
    );
    assert_eq!(
        request["contents"][1]["parts"][1]["functionResponse"]["id"],
        "call-a"
    );
}

#[test]
fn gemini_replays_native_thought_signature_with_the_exact_function_call_part() {
    let fixture = json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {"parts": [
                {
                    "functionCall":{"name":"lookup","args":{"id":1}},
                    "thoughtSignature":"opaque-gemini-signature"
                },
                {"functionCall":{"id":"native-b","name":"lookup","args":{"id":2}}}
            ]}
        }]
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(ModelProtocol::GeminiContent, fixture, &tx)
        .unwrap();
    let parsed = accumulator.finish(&tx).unwrap();
    let continuation = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        })
        .expect("signed Gemini tool call must produce opaque continuation state");

    let assistant = Message {
        role: "assistant".to_string(),
        content: parsed.content,
        name: None,
        tool_call_id: None,
        tool_calls: Some(
            parsed
                .tool_calls
                .iter()
                .map(|call| ToolCall {
                    id: call.id.clone(),
                    r#type: call.r#type.clone(),
                    function: FunctionCall {
                        name: call.func_name.clone(),
                        arguments: call.arguments.clone(),
                    },
                })
                .collect(),
        ),
    };
    let tool_result = |id: &str, value: i32| Message {
        role: "tool".to_string(),
        content: json!({"value":value}).to_string(),
        name: Some("lookup".to_string()),
        tool_call_id: Some(id.to_string()),
        tool_calls: None,
    };
    let messages = vec![
        provider_continuation_message(continuation).unwrap(),
        assistant,
        tool_result("gemini-call-0", 1),
        tool_result("native-b", 2),
    ];
    let request = build_gemini_request(
        media::InputPolicy::new(ModelProtocol::GeminiContent, "", "", None),
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );

    let first_call = &request["contents"][0]["parts"][0];
    assert_eq!(first_call["thoughtSignature"], "opaque-gemini-signature");
    assert_eq!(first_call["functionCall"]["name"], "lookup");
    assert_eq!(first_call["functionCall"]["args"], json!({"id": 1}));
    assert!(first_call["functionCall"].get("id").is_none());
    assert!(request["contents"][1]["parts"][0]["functionResponse"]
        .get("id")
        .is_none());
    assert_eq!(
        request["contents"][1]["parts"][1]["functionResponse"]["id"],
        "native-b"
    );
    assert!(request.get("systemInstruction").is_none());
}

#[test]
fn gemini_replays_signed_text_and_thought_parts_in_native_order() {
    let native_parts = vec![
        json!({"text":"Checking "}),
        json!({"text":"the ","thoughtSignature":"signed-visible-text"}),
        json!({"text":"private summary","thought":true,"thoughtSignature":"signed-thought"}),
        json!({"functionCall":{"id":"native-1","name":"lookup","args":{"id":1}},"thoughtSignature":"signed-call"}),
        json!({"text":"now","thoughtSignature":"signed-final-text"}),
        json!({"text":"","thoughtSignature":"signed-terminal"}),
    ];
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    for (index, part) in native_parts.iter().enumerate() {
        let mut candidate =
            json!({"content":{"parts":[part,{"text":""},{"text":"","thought":true}]}});
        if index + 1 == native_parts.len() {
            candidate["finishReason"] = json!("STOP");
        }
        accumulator
            .apply(
                ModelProtocol::GeminiContent,
                json!({"candidates":[candidate]}),
                &tx,
            )
            .unwrap();
    }
    let response = accumulator.finish(&tx).unwrap();
    assert_eq!(response.content, "Checking the now");
    let continuation = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        })
        .unwrap();
    let ProviderContinuation::GeminiContent { parts, .. } = &continuation else {
        panic!("Gemini must emit its native Parts");
    };
    assert_eq!(parts, &native_parts);
    let assistant = Message {
        role: "assistant".into(),
        content: response.content,
        name: None,
        tool_call_id: None,
        tool_calls: Some(vec![ToolCall {
            id: response.tool_calls[0].id.clone(),
            r#type: "function".into(),
            function: FunctionCall {
                name: response.tool_calls[0].func_name.clone(),
                arguments: response.tool_calls[0].arguments.clone(),
            },
        }]),
    };
    let messages = vec![
        provider_continuation_message(continuation).unwrap(),
        assistant.clone(),
        Message {
            role: "tool".into(),
            content: "result".into(),
            name: None,
            tool_call_id: Some("native-1".into()),
            tool_calls: None,
        },
    ];
    validate_gemini_native_parts(&messages).unwrap();
    let request = build_gemini_request(
        media::InputPolicy::new(ModelProtocol::GeminiContent, "", "", None),
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );
    assert_eq!(request["contents"][0]["parts"], json!(native_parts));
    assert_eq!(
        request["contents"][1]["parts"][0]["functionResponse"]["id"],
        "native-1"
    );
    let mut modified = messages;
    modified[1] = Message {
        content: "changed".into(),
        ..assistant
    };
    let error = validate_gemini_native_parts(&modified).unwrap_err();
    let kind = error.downcast_ref::<ModelFailure>().unwrap().kind;
    assert_eq!(kind, ModelFailureKind::InvalidContinuation);
    assert!(!kind.uses_provider_recovery() && !kind.requires_configuration());
    assert!(error
        .to_string()
        .contains("refusing to replay modified signed Parts"));
}

#[test]
fn old_gemini_function_call_continuation_remains_readable() {
    let legacy = json!({
        "protocol":"gemini-content",
        "function_calls":[{
            "tool_call_id":"call-1",
            "function_call":{"name":"lookup","args":{}},
            "thought_signature":"opaque"
        }]
    });
    let restored: ProviderContinuation = serde_json::from_value(legacy).unwrap();
    assert!(matches!(
        restored,
        ProviderContinuation::GeminiContent { parts, .. } if parts.is_empty()
    ));
}

#[test]
fn antigravity_normalizes_native_function_response_role_and_parallel_order() {
    let continuation = ProviderContinuation::GeminiContent {
        function_calls: vec![
            GeminiFunctionCallContinuation {
                tool_call_id: "runtime-a".to_string(),
                function_call: json!({"id":"native-a","name":"lookup","args":{"id":1}}),
                thought_signature: Some("opaque-native-signature".to_string()),
            },
            GeminiFunctionCallContinuation {
                tool_call_id: "runtime-b".to_string(),
                function_call: json!({"id":"native-b","name":"lookup","args":{"id":2}}),
                thought_signature: None,
            },
        ],
        parts: vec![],
    };
    let assistant = Message {
        role: "assistant".to_string(),
        content: String::new(),
        name: None,
        tool_call_id: None,
        tool_calls: Some(vec![
            ToolCall {
                id: "runtime-a".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "lookup".to_string(),
                    arguments: json!({"id":1}).to_string(),
                },
            },
            ToolCall {
                id: "runtime-b".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "lookup".to_string(),
                    arguments: json!({"id":2}).to_string(),
                },
            },
        ]),
    };
    let tool_result = |runtime_id: &str, native_id: i32| Message {
        role: "tool".to_string(),
        content: json!({"value":native_id}).to_string(),
        name: Some("lookup".to_string()),
        tool_call_id: Some(runtime_id.to_string()),
        tool_calls: None,
    };
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: "look up both".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        provider_continuation_message(continuation).unwrap(),
        assistant,
        // Execution may finish parallel calls out of order. The Provider wire
        // contract still follows the original functionCall order.
        tool_result("runtime-b", 2),
        tool_result("runtime-a", 1),
    ];
    let provider = ProviderConfig {
        protocol: ModelProtocol::GeminiContent,
        base_url: "https://provider.invalid".to_string(),
        ..ProviderConfig::default()
    };
    let antigravity = ProtocolClient::new_with_adapter(
        &provider,
        "google-antigravity",
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let public = ProtocolClient::new(
        &provider,
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    let antigravity_request = antigravity.request_for_model("gemini-test", &messages, &[]);
    let native_contents = antigravity_request["request"]["contents"]
        .as_array()
        .unwrap();
    assert_eq!(
        native_contents[1]["parts"][0]["thoughtSignature"],
        "opaque-native-signature"
    );
    assert_eq!(native_contents[2]["role"], "model");
    assert_eq!(
        native_contents[2]["parts"][0]["functionResponse"]["id"],
        "native-a"
    );
    assert_eq!(
        native_contents[2]["parts"][1]["functionResponse"]["id"],
        "native-b"
    );

    let public_request = public.request_for_model("gemini-test", &messages, &[]);
    assert_eq!(public_request["contents"][2]["role"], "user");
    assert_eq!(
        public_request["contents"][2]["parts"][0]["functionResponse"]["id"],
        "native-a"
    );
    assert_eq!(
        public_request["contents"][2]["parts"][1]["functionResponse"]["id"],
        "native-b"
    );
}

#[test]
fn antigravity_compacted_gemini_history_starts_with_a_user_turn() {
    let provider = ProviderConfig {
        protocol: ModelProtocol::GeminiContent,
        base_url: "https://provider.invalid".to_string(),
        ..ProviderConfig::default()
    };
    let antigravity = ProtocolClient::new_with_adapter(
        &provider,
        "google-antigravity",
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let messages = vec![Message {
        role: "assistant".to_string(),
        content: "retained model history".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];

    let request = antigravity.request_for_model("gemini-test", &messages, &[]);
    assert_eq!(request["request"]["contents"][0]["role"], "user");
    assert_eq!(request["request"]["contents"][0]["parts"][0]["text"], "");
    assert_eq!(request["request"]["contents"][1]["role"], "model");
}

#[test]
fn gemini_never_attaches_a_signature_to_a_modified_function_call() {
    let messages = vec![
        provider_continuation_message(ProviderContinuation::GeminiContent {
            function_calls: vec![GeminiFunctionCallContinuation {
                tool_call_id: "call-1".to_string(),
                function_call: json!({"id":"call-1","name":"lookup","args":{"id":1}}),
                thought_signature: Some("signature-for-original-call".to_string()),
            }],
            parts: vec![],
        })
        .unwrap(),
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: "call-1".to_string(),
                r#type: "function".to_string(),
                function: FunctionCall {
                    name: "lookup".to_string(),
                    arguments: json!({"id":2}).to_string(),
                },
            }]),
        },
    ];
    let request = build_gemini_request(
        media::InputPolicy::new(ModelProtocol::GeminiContent, "", "", None),
        None,
        None,
        &messages,
        &[],
        PromptCacheWireMode::ImplicitText,
    );

    let call = &request["contents"][0]["parts"][0];
    assert!(call.get("thoughtSignature").is_none());
    assert_eq!(call["functionCall"]["args"], json!({"id": 2}));
}

#[tokio::test]
async fn gemini_stream_continuation_survives_the_complete_transport_round_trip() {
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let captured = Arc::clone(&requests);
    let request_count = Arc::clone(&attempts);
    let app = Router::new().route(
        "/models/test-model:streamGenerateContent",
        post(move |Json(body): Json<Value>| {
            captured.lock().unwrap().push(body);
            let attempt = request_count.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    AxumResponse::builder()
                        .header("content-type", "text/event-stream")
                        .body(Body::from(
                            "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"thoughtSignature\":\"transport-signature\",\"functionCall\":{\"name\":\"lookup\",\"args\":{\"id\":1}}}]}}]}\n\n",
                        ))
                        .unwrap()
                } else {
                    AxumResponse::builder()
                        .header("content-type", "text/event-stream")
                        .body(Body::from(
                            "data: {\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"text\":\"done\"}]}}]}\n\n",
                        ))
                        .unwrap()
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = client(ModelProtocol::GeminiContent, format!("http://{address}"), 1);

    let (first_tx, mut first_rx) = tokio::sync::mpsc::unbounded_channel();
    let first = client
        .create_completion_measured_stream(prompt(), vec![], None, first_tx)
        .await
        .unwrap();
    let continuation = std::iter::from_fn(|| first_rx.try_recv().ok())
        .find_map(|event| match event {
            ModelStreamEvent::ProviderContinuation { continuation } => Some(continuation),
            _ => None,
        })
        .unwrap();
    let call = &first.tool_calls[0];
    let messages = vec![
        provider_continuation_message(continuation).unwrap(),
        Message {
            role: "assistant".to_string(),
            content: first.content,
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![ToolCall {
                id: call.id.clone(),
                r#type: call.r#type.clone(),
                function: FunctionCall {
                    name: call.func_name.clone(),
                    arguments: call.arguments.clone(),
                },
            }]),
        },
        Message {
            role: "tool".to_string(),
            content: json!({"value":1}).to_string(),
            name: Some("lookup".to_string()),
            tool_call_id: Some(call.id.clone()),
            tool_calls: None,
        },
    ];
    let (second_tx, _second_rx) = tokio::sync::mpsc::unbounded_channel();
    let second = client
        .create_completion_measured_stream(messages, vec![], None, second_tx)
        .await
        .unwrap();
    assert_eq!(second.content, "done");

    let requests = requests.lock().unwrap();
    let replayed_call = &requests[1]["contents"][0]["parts"][0];
    assert_eq!(replayed_call["thoughtSignature"], "transport-signature");
    assert_eq!(replayed_call["functionCall"]["name"], "lookup");
    assert!(replayed_call["functionCall"].get("id").is_none());
    assert!(requests[1]["contents"][1]["parts"][0]["functionResponse"]
        .get("id")
        .is_none());
}

#[test]
fn gemini_never_exposes_thought_parts_as_assistant_text() {
    let fixture = json!({
        "candidates": [{
            "finishReason": "STOP",
            "content": {"parts": [
                {
                    "thought": true,
                    "text": "private chain of thought",
                    "thoughtSignature": "opaque-provider-signature"
                },
                {"text": "public answer"}
            ]}
        }]
    });

    let parsed = parse_gemini_response(fixture.clone()).unwrap();
    assert_eq!(parsed.content, "public answer");

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut accumulator = StreamAccumulator::default();
    accumulator
        .apply(ModelProtocol::GeminiContent, fixture, &tx)
        .unwrap();
    let streamed = accumulator.finish(&tx).unwrap();
    assert_eq!(streamed.content, "public answer");

    let deltas = std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|event| match event {
            ModelStreamEvent::TextDelta { text } => Some(text),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(deltas, vec!["public answer"]);
}

#[test]
fn gemini_non_success_terminals_are_typed_for_stream_and_json() {
    for (body, expected) in [
        (
            json!({"candidates":[{"finishReason":"MAX_TOKENS"}]}),
            ModelFailureKind::OutputLimit,
        ),
        (
            json!({"candidates":[{"finishReason":"SAFETY"}]}),
            ModelFailureKind::SafetyRefusal,
        ),
        (
            json!({"promptFeedback":{"blockReason":"SAFETY"}}),
            ModelFailureKind::SafetyRefusal,
        ),
    ] {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut stream = StreamAccumulator::default();
        let plain = parse_gemini_response(body.clone()).unwrap_err();
        let streamed = stream
            .apply(ModelProtocol::GeminiContent, body, &tx)
            .and_then(|()| stream.finish(&tx))
            .unwrap_err();
        for error in [plain, streamed] {
            let failure = error
                .downcast_ref::<ModelFailure>()
                .expect("typed Gemini terminal");
            assert_eq!(failure.kind, expected);
            assert!(!failure.kind.uses_provider_recovery());
        }
    }
}

#[test]
fn gemini_only_preserves_visible_terminal_text_for_output_continuation() {
    for (reason, visible) in [("MAX_TOKENS", "tail"), ("SAFETY", "")] {
        let event = json!({"candidates":[{"finishReason":reason,"content":{"parts":[
            {"text":"hidden", "thought":true}, {"text":"tail"},
            {"functionCall":{"name":"fetch","args":{}}}
        ]}}]});
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut stream = StreamAccumulator::default();
        stream
            .apply(ModelProtocol::GeminiContent, event, &tx)
            .unwrap_err();
        assert!(stream.tools.is_empty());
        let text = std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|event| match event {
                ModelStreamEvent::TextDelta { text } => Some(text),
                _ => None,
            })
            .collect::<String>();
        assert_eq!(text, visible);
    }
}

#[test]
fn gemini_text_parts_do_not_shift_synthetic_call_ids() {
    let body = json!({"candidates":[{"finishReason":"STOP","content":{"parts":[
        {"text":"reason", "thought":true}, {"text":"prefix"},
        {"functionCall":{"name":"fetch","args":{}}},
        {"text":"suffix"}, {"functionCall":{"name":"fetch","args":{}}}
    ]}}]});
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut stream = StreamAccumulator::default();
    let json = parse_gemini_response(body.clone()).unwrap();
    stream
        .apply(ModelProtocol::GeminiContent, body, &tx)
        .unwrap();
    let sse = stream.finish(&tx).unwrap();
    assert_eq!(json.content, sse.content);
    assert_eq!(json.tool_calls.len(), 2);
    assert_eq!(json.tool_calls[0].id, sse.tool_calls[0].id);
    assert_eq!(json.tool_calls[1].id, sse.tool_calls[1].id);
}

#[test]
fn gemini_reports_every_non_success_finish_reason() {
    for reason in ["SAFETY", "RECITATION", "UNEXPECTED_TOOL_CALL"] {
        let error = parse_gemini_response(json!({
            "candidates": [{"finishReason":reason,"content":{"parts":[]}}]
        }))
        .unwrap_err()
        .to_string();
        assert!(error.contains(reason), "reason={reason}, error={error}");
    }
}

#[test]
fn native_protocol_authentication_headers_are_exact() {
    let cases = [
        (
            ModelProtocol::OpenaiResponses,
            "authorization",
            "Bearer secret",
        ),
        (ModelProtocol::OpenaiChat, "authorization", "Bearer secret"),
        (ModelProtocol::AnthropicMessages, "x-api-key", "secret"),
        (ModelProtocol::GeminiContent, "x-goog-api-key", "secret"),
    ];
    for (protocol, header, expected) in cases {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol,
                base_url: "https://provider.invalid/v1".to_string(),
                ..ProviderConfig::default()
            },
            "test-model".to_string(),
            Some("secret".to_string()),
            &LlmConfig::default(),
        )
        .unwrap();
        let request = client
            .authorize(protocol, client.http.post("https://provider.invalid/test"))
            .build()
            .unwrap();
        assert_eq!(request.headers()[header].to_str().unwrap(), expected);
        if protocol == ModelProtocol::AnthropicMessages {
            assert_eq!(request.headers()["anthropic-version"], "2023-06-01");
        }
    }
}

#[tokio::test]
async fn stream_retries_retryable_http_status_before_consuming_events() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let observed = attempts.clone();
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = observed.clone();
            async move {
                if observed.fetch_add(1, Ordering::SeqCst) == 0 {
                    return AxumResponse::builder()
                        .status(StatusCode::TOO_MANY_REQUESTS)
                        .body(Body::from("rate limited"))
                        .unwrap();
                }
                AxumResponse::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from(concat!(
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n",
                        "data: {\"type\":\"response.completed\",\"response\":{}}\n\n"
                    )))
                    .unwrap()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = client(
        ModelProtocol::OpenaiResponses,
        format!("http://{address}"),
        2,
    );
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

    let response = client
        .create_completion_measured_stream(prompt(), vec![], None, tx)
        .await
        .unwrap();

    assert_eq!(response.content, "ok");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}
