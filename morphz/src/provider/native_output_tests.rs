//! Real HTTP-boundary checks with an isolated synthetic upstream. These prove
//! the adapter sends the requested schema, not that every service enforces it.
use super::*;
use crate::llm::{ModelOutputEncoding, ModelRequestContext, ModelRequestOptions, ModelToolChoice};
use axum::{
    body::Body, extract::State, http::StatusCode, response::Response as HttpResponse,
    routing::post, Json, Router,
};

#[tokio::test]
async fn xhigh_reasoning_reaches_both_actual_wires_and_unsupported_models_send_nothing() {
    for (protocol, adapter) in [
        (ModelProtocol::OpenaiResponses, "openai-compatible"),
        (ModelProtocol::OpenaiChat, "openai-compatible"),
        (ModelProtocol::OpenaiResponses, "openai-codex"),
    ] {
        let requests = Arc::new(Mutex::new(vec![]));
        let path = if protocol == ModelProtocol::OpenaiResponses {
            "/responses"
        } else {
            "/chat/completions"
        };
        let app = Router::new()
            .route(path, post(endpoint))
            .with_state(Upstream {
                requests: requests.clone(),
                rejection: false,
                protocol,
            });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for model in [
            "gpt-6.1-sol",
            "TEST-declared",
            "TEST-unknown",
            "deepseek-flash",
        ] {
            let client = ProtocolClient::new_with_adapter(
                &ProviderConfig {
                    protocol,
                    base_url: format!("http://{address}"),
                    models: BTreeMap::from([(
                        "TEST-declared".into(),
                        ProviderModelConfig {
                            supported_reasoning_efforts: Some(vec![
                                ReasoningEffort::High,
                                ReasoningEffort::XHigh,
                            ]),
                            ..Default::default()
                        },
                    )]),
                    ..Default::default()
                },
                adapter,
                model.into(),
                None,
                &LlmConfig {
                    reasoning_effort: Some(ReasoningEffort::High),
                    ..Default::default()
                },
            )
            .unwrap();
            let binding = binding(&client).await;
            let before = requests.lock().unwrap().len();
            let (stream, _receiver) = tokio::sync::mpsc::unbounded_channel();
            let result = client
                .create_completion_bound_stream_with_options(
                    &binding,
                    prompt(),
                    vec![],
                    None,
                    stream,
                    ModelRequestOptions {
                        reasoning_effort: Some(Some(ReasoningEffort::XHigh)),
                        ..Default::default()
                    },
                )
                .await;
            let packets = requests.lock().unwrap();
            if model == "TEST-unknown" || model == "deepseek-flash" {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("not declared supported"));
                assert_eq!(
                    packets.len(),
                    before,
                    "unsupported depth must fail before HTTP"
                );
            } else {
                assert!(result.is_ok(), "{model}: {result:?}");
                assert_eq!(packets.len(), before + 1);
                let packet = packets.last().unwrap();
                assert_eq!(packet["model"], model);
                if protocol == ModelProtocol::OpenaiResponses {
                    assert_eq!(packet["reasoning"]["effort"], "xhigh");
                    assert!(packet.get("reasoning_effort").is_none());
                    if adapter == "openai-codex" {
                        assert_eq!(packet["store"], false);
                    }
                } else {
                    assert_eq!(packet["reasoning_effort"], "xhigh");
                    assert!(packet.get("reasoning").is_none());
                }
                assert_eq!(
                    client.reasoning_effort(),
                    Some(ReasoningEffort::High),
                    "one attempt does not mutate defaults"
                );
            }
        }
        server.abort();
    }
}

fn prompt() -> Vec<Message> {
    vec![Message {
        role: "user".into(),
        content: "Synthetic structured output boundary test".into(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }]
}

fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["body"],
        "properties":{"body":{"type":"string"}}})
}

fn options() -> ModelRequestOptions {
    ModelRequestOptions {
        reasoning_effort: Some(Some(ReasoningEffort::Max)),
        output_encoding: Some(ModelOutputEncoding::JsonSchema {
            name: "session_io_test".into(),
            schema: schema(),
            strict: true,
        }),
        tool_choice: None,
    }
}

async fn binding(client: &dyn Client) -> ModelAttemptBinding {
    client
        .bind_model_attempt(&ModelRequestContext {
            context_id: "TEST-native-output".into(),
            session_id: "TEST-native-output".into(),
            attempt_id: "TEST-native-output".into(),
            objective_id: None,
            required_capabilities: vec![],
        })
        .await
        .unwrap()
}

#[derive(Clone)]
struct Upstream {
    requests: Arc<Mutex<Vec<Value>>>,
    rejection: bool,
    protocol: ModelProtocol,
}

async fn endpoint(State(state): State<Upstream>, Json(request): Json<Value>) -> HttpResponse {
    let antigravity = request["userAgent"] == "antigravity";
    state.requests.lock().unwrap().push(request);
    if state.rejection {
        return HttpResponse::builder()
            .status(StatusCode::BAD_REQUEST)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"error":{"type":"invalid_request_error",
                "message":"This response_format type is unavailable now"}})
                .to_string(),
            ))
            .unwrap();
    }
    // Deliberately preserve the observed DeepSeek counterexample: HTTP 200 and
    // completed do not imply that this scalar satisfies the requested object.
    let frames = match state.protocol {
        ModelProtocol::OpenaiResponses => vec![
            json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"5"}),
            json!({"type":"response.output_text.done","output_index":0,"content_index":0,"text":"5"}),
            json!({"type":"response.completed","response":{"status":"completed",
                "output":[{"type":"message","content":[{"type":"output_text","text":"5"}]}]}}),
        ],
        ModelProtocol::OpenaiChat => vec![
            json!({"choices":[{"index":0,"delta":{"role":"assistant","content":"5"}}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
        ],
        ModelProtocol::AnthropicMessages => vec![
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"5"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
            json!({"type":"message_stop"}),
        ],
        ModelProtocol::GeminiContent => {
            vec![json!({"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"5"}]}}]})]
        }
    };
    let mut wire = frames
        .into_iter()
        .map(|value| {
            let value = if antigravity {
                json!({"response":value})
            } else {
                value
            };
            format!("data: {value}\n\n")
        })
        .collect::<String>();
    if state.protocol == ModelProtocol::OpenaiChat {
        wire.push_str("data: [DONE]\n\n");
    }
    HttpResponse::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from(wire))
        .unwrap()
}

#[tokio::test]
async fn schema_is_on_the_actual_wire_without_schema_repair_or_retry() {
    for protocol in [ModelProtocol::OpenaiResponses, ModelProtocol::OpenaiChat] {
        for (rejection, tool_choice) in [
            (false, None),
            (true, None),
            (false, Some(crate::llm::ModelToolChoice::None)),
            (true, Some(crate::llm::ModelToolChoice::None)),
        ] {
            let requests = Arc::new(Mutex::new(vec![]));
            let upstream = Upstream {
                requests: requests.clone(),
                rejection,
                protocol,
            };
            let path = if protocol == ModelProtocol::OpenaiResponses {
                "/responses"
            } else {
                "/chat/completions"
            };
            let app = Router::new()
                .route(path, post(endpoint))
                .with_state(upstream);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let client = ProtocolClient::new(
                &ProviderConfig {
                    protocol,
                    base_url: format!("http://{address}"),
                    ..Default::default()
                },
                "TEST-native-model".into(),
                None,
                &LlmConfig {
                    max_retries: 2,
                    initial_backoff_secs: 0,
                    ..Default::default()
                },
            )
            .unwrap();
            let binding = binding(&client).await;
            let tools = vec![ToolDefinition {
                name: "read_fixture".into(),
                description: "Read the isolated fixture".into(),
                parameters: json!({"type":"object","additionalProperties":false,"properties":{}}),
            }];
            let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
            let result = client
                .create_completion_bound_stream_with_options(
                    &binding,
                    prompt(),
                    tools.clone(),
                    None,
                    stream,
                    ModelRequestOptions {
                        tool_choice,
                        ..options()
                    },
                )
                .await;
            let events = std::iter::from_fn(|| receiver.try_recv().ok()).collect::<Vec<_>>();
            let packets = requests.lock().unwrap().clone();
            assert_eq!(
                packets.len(),
                1,
                "no schema downgrade, repair or semantic retry"
            );
            let packet = &packets[0];
            let format = if protocol == ModelProtocol::OpenaiResponses {
                assert_eq!(packet["reasoning"]["effort"], "max");
                &packet["text"]["format"]
            } else {
                assert_eq!(packet["reasoning_effort"], "max");
                assert_eq!(packet["response_format"]["type"], "json_schema");
                &packet["response_format"]["json_schema"]
            };
            assert_eq!(format["schema"], schema());
            assert_eq!(format["name"], "session_io_test");
            assert_eq!(format["strict"], true);
            if tool_choice.is_some() {
                assert_eq!(packet["tool_choice"], "none");
            } else {
                assert_ne!(packet["tool_choice"], "none");
            }
            assert_eq!(
                packet["tools"],
                client.request_for_model("TEST-native-model", &prompt(), &tools)["tools"]
            );
            if rejection {
                let error = result.unwrap_err();
                assert_eq!(
                    error.downcast_ref::<ModelFailure>().unwrap().kind,
                    ModelFailureKind::InvalidModelOrRequest
                );
                assert!(error
                    .to_string()
                    .contains("response_format type is unavailable"));
                assert!(events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::Failed { .. })));
                assert!(!events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::Completed)));
            } else {
                let response = result.unwrap();
                assert_eq!(
                    response.content, "5",
                    "do not coerce a scalar into a successful business result"
                );
                assert!(response.tool_calls.is_empty());
                let error = crate::session_io::schema::validate(
                    &schema(),
                    &crate::session_io::Data::parse(
                        response.content.as_bytes(),
                        &crate::session_io::Limits::default(),
                    )
                    .unwrap(),
                    "",
                )
                .unwrap_err();
                assert_eq!(
                    error.code, "schema_validation_failed",
                    "Session IO remains the value-validation authority"
                );
                assert_eq!(
                    events
                        .iter()
                        .filter_map(|event| match event {
                            ModelStreamEvent::TextDelta { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<String>(),
                    "5"
                );
            }
            server.abort();
            let _ = server.await;
        }
    }
}

#[tokio::test]
async fn anthropic_and_gemini_native_schema_reach_wire_without_downgrade_or_retry() {
    for (protocol, adapter, path) in [
        (ModelProtocol::AnthropicMessages, "", "/messages"),
        (
            ModelProtocol::GeminiContent,
            "",
            "/models/TEST-native-model:streamGenerateContent",
        ),
        (
            ModelProtocol::GeminiContent,
            "google-antigravity",
            "/v1internal:streamGenerateContent",
        ),
    ] {
        for (rejection, tool_choice) in [
            (false, None),
            (false, Some(ModelToolChoice::None)),
            (true, Some(ModelToolChoice::None)),
        ] {
            let requests = Arc::new(Mutex::new(vec![]));
            let app = Router::new()
                .route(path, post(endpoint))
                .with_state(Upstream {
                    requests: requests.clone(),
                    rejection,
                    protocol,
                });
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let client = ProtocolClient::new_with_adapter(
                &ProviderConfig {
                    protocol,
                    base_url: format!("http://{address}"),
                    ..Default::default()
                },
                adapter,
                "TEST-native-model".into(),
                None,
                &LlmConfig {
                    max_retries: 2,
                    initial_backoff_secs: 0,
                    max_output_tokens: Some(2048),
                    ..Default::default()
                },
            )
            .unwrap();
            let binding = binding(&client).await;
            let tools = vec![ToolDefinition {
                name: "read_fixture".into(),
                description: "Read fixture".into(),
                parameters: json!({"type":"object","properties":{}}),
            }];
            let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
            let result = client
                .create_completion_bound_stream_with_options(
                    &binding,
                    prompt(),
                    tools,
                    None,
                    stream,
                    ModelRequestOptions {
                        reasoning_effort: Some(Some(ReasoningEffort::High)),
                        output_encoding: Some(ModelOutputEncoding::JsonSchema {
                            name: "native_test".into(),
                            schema: schema(),
                            strict: true,
                        }),
                        tool_choice,
                    },
                )
                .await;
            let packets = requests.lock().unwrap();
            assert_eq!(
                packets.len(),
                1,
                "HTTP 400 must not trigger schema repair or retry"
            );
            let envelope = &packets[0];
            let packet = if adapter == "google-antigravity" {
                assert_eq!(envelope["model"], "TEST-native-model");
                assert_eq!(envelope["requestType"], "agent");
                assert!(envelope.get("generationConfig").is_none());
                assert!(envelope.get("toolConfig").is_none());
                assert!(envelope["request"]["sessionId"].is_string());
                &envelope["request"]
            } else {
                envelope
            };
            match protocol {
                ModelProtocol::AnthropicMessages => {
                    assert_eq!(
                        packet["output_config"]["format"],
                        json!({"type":"json_schema","schema":schema()})
                    );
                    assert_eq!(packet["max_tokens"], 2048);
                    assert_eq!(packet["output_config"]["effort"], "high");
                    if tool_choice.is_some() {
                        assert_eq!(packet["tool_choice"], json!({"type":"none"}));
                    } else {
                        assert!(packet.get("tool_choice").is_none());
                    }
                    assert_eq!(packet["tools"][0]["name"], "read_fixture");
                }
                ModelProtocol::GeminiContent => {
                    assert_eq!(
                        packet["generationConfig"]["responseMimeType"],
                        "application/json"
                    );
                    assert_eq!(packet["generationConfig"]["responseJsonSchema"], schema());
                    assert!(packet["generationConfig"].get("responseSchema").is_none());
                    assert_eq!(packet["generationConfig"]["maxOutputTokens"], 2048);
                    assert_eq!(
                        packet["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                        "high"
                    );
                    if tool_choice.is_some() {
                        assert_eq!(
                            packet["toolConfig"]["functionCallingConfig"]["mode"],
                            "NONE"
                        );
                    } else {
                        assert!(packet.get("toolConfig").is_none());
                    }
                    let declaration = &packet["tools"][0]["functionDeclarations"][0];
                    assert_eq!(declaration["name"], "read_fixture");
                    if adapter == "google-antigravity" {
                        assert!(declaration["parameters"].is_object());
                        assert!(declaration.get("parametersJsonSchema").is_none());
                    } else {
                        assert!(declaration["parametersJsonSchema"].is_object());
                    }
                }
                _ => unreachable!(),
            }
            drop(packets);
            let events = std::iter::from_fn(|| receiver.try_recv().ok()).collect::<Vec<_>>();
            if rejection {
                let error = result.unwrap_err();
                assert_eq!(
                    error.downcast_ref::<ModelFailure>().unwrap().kind,
                    ModelFailureKind::InvalidModelOrRequest
                );
                assert!(events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::Failed { .. })));
                assert!(!events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::Completed)));
            } else {
                assert_eq!(result.unwrap().content, "5");
                assert!(events
                    .iter()
                    .any(|event| matches!(event, ModelStreamEvent::Completed)));
            }
            server.abort();
        }
    }
}

struct UnsupportedClient;
#[async_trait::async_trait]
impl Client for UnsupportedClient {
    async fn create_completion(
        &self,
        _: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, ProviderError> {
        panic!("a client must not execute after silently discarding a native schema")
    }
}

#[tokio::test]
async fn custom_client_cannot_silently_discard_a_native_schema() {
    let client = UnsupportedClient;
    let binding = binding(&client).await;
    let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .create_completion_bound_stream_with_options(
            &binding,
            prompt(),
            vec![],
            None,
            stream,
            options(),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("not silently discarded"));
    assert!(matches!(
        receiver.try_recv(),
        Ok(ModelStreamEvent::Failed { .. })
    ));
}
