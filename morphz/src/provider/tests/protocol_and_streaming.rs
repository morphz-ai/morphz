use super::*;

#[test]
fn payment_required_balance_failure_is_not_an_invalid_request() {
    for body in [
        json!({"error": {
            "message": "Insufficient Balance (request_id: fixture-request)",
            "type": "unknown_error", "param": null,
            "code": "invalid_request_error"
        }})
        .to_string(),
        "Payment required".to_string(),
    ] {
        let failure = http_model_failure(reqwest::StatusCode::PAYMENT_REQUIRED, body, Some(60));
        assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
        assert_eq!(failure.http_status, Some(402));
        assert_eq!(failure.retry_after_secs, Some(60));
        assert!(!failure.kind.uses_provider_recovery());
        assert!(!failure.kind.requires_configuration());
        assert!(failure.message.contains("HTTP 402 Payment Required"));
    }
}

#[test]
fn balance_failure_fix_preserves_unrelated_http_classifications() {
    for (status, message, expected) in [
        (
            400,
            "Invalid request parameters",
            ModelFailureKind::InvalidModelOrRequest,
        ),
        (401, "Invalid API key", ModelFailureKind::Authentication),
        (
            403,
            "This model is not enabled for the current project",
            ModelFailureKind::InvalidModelOrRequest,
        ),
        (429, "Too many requests", ModelFailureKind::RateLimited),
        (
            503,
            "Temporarily unavailable",
            ModelFailureKind::ServerUnavailable,
        ),
    ] {
        let failure = http_model_failure(
            reqwest::StatusCode::from_u16(status).unwrap(),
            json!({"error": {"message": message}}).to_string(),
            None,
        );
        assert_eq!(failure.kind, expected, "status={status}");
        assert_eq!(failure.http_status, Some(status));
    }
}

#[test]
fn rate_limit_code_beats_incidental_status_digits_but_preserves_quota_exhaustion() {
    for (text, expected) in [
        ("slow down", ModelFailureKind::RateLimited),
        ("slow down; request 40125", ModelFailureKind::RateLimited),
        ("slow down; request 40361", ModelFailureKind::RateLimited),
        (
            "Insufficient Balance; request 40125",
            ModelFailureKind::QuotaExhausted,
        ),
        ("Individual quota reached", ModelFailureKind::QuotaExhausted),
    ] {
        let err = provider_stream_error(
            ModelProtocol::OpenaiResponses,
            &json!({"code":"rate_limit_exceeded","message":text}).to_string(),
        );
        let failure = err.downcast_ref::<ModelFailure>().unwrap();
        assert_eq!(failure.kind, expected, "{text}");
        assert_eq!(
            failure.provider_code.as_deref(),
            Some("rate_limit_exceeded")
        );
    }
}

#[test]
fn native_stream_balance_failure_does_not_become_a_provider_outage() {
    let error = provider_stream_error(
        ModelProtocol::OpenaiResponses,
        r#"{"error":{"code":"insufficient_balance","message":"Insufficient Balance"}}"#,
    );
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
    assert_eq!(
        failure.provider_code.as_deref(),
        Some("insufficient_balance")
    );
    assert!(!failure.kind.uses_provider_recovery());
}

#[tokio::test]
async fn http_balance_failure_is_terminal_for_chat_and_responses_with_or_without_streaming() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let handler = move || {
        let observed = Arc::clone(&observed);
        async move {
            observed.fetch_add(1, Ordering::SeqCst);
            (
                StatusCode::PAYMENT_REQUIRED,
                [("Retry-After", "60")],
                Json(json!({"error": {
                    "message": "Insufficient Balance (request_id: fixture-request)",
                    "type": "unknown_error", "param": null,
                    "code": "invalid_request_error"
                }})),
            )
        }
    };
    let app = Router::new()
        .route("/responses", post(handler.clone()))
        .route("/chat/completions", post(handler));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in [ModelProtocol::OpenaiChat, ModelProtocol::OpenaiResponses] {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol,
                base_url: format!("http://{address}"),
                ..ProviderConfig::default()
            },
            "fixture-model".to_string(),
            None,
            &LlmConfig {
                max_retries: 5,
                initial_backoff_secs: 0,
                ..LlmConfig::default()
            },
        )
        .unwrap();
        let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
        let previous = requests.load(Ordering::SeqCst);
        let streamed = tokio::time::timeout(
            Duration::from_secs(2),
            client.send_stream("fixture-model", &json!({}), None, &stream, None),
        )
        .await
        .expect("a payment failure must not sleep or retry")
        .unwrap_err();
        let ordinary = tokio::time::timeout(
            Duration::from_secs(2),
            client.send("fixture-model", &json!({})),
        )
        .await
        .expect("a payment failure must not sleep or retry")
        .unwrap_err();
        for error in [streamed, ordinary] {
            let failure = error.downcast_ref::<ModelFailure>().unwrap();
            assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
            assert_eq!(failure.http_status, Some(402));
            assert_eq!(
                failure.provider_code.as_deref(),
                Some("invalid_request_error")
            );
            assert_eq!(failure.retry_after_secs, Some(60));
            assert!(!failure.kind.uses_provider_recovery());
        }
        assert_eq!(requests.load(Ordering::SeqCst), previous + 2);
    }
    server.abort();
}

#[test]
fn billing_cycle_quota_on_http_403_is_not_authentication() {
    let failure = http_model_failure(
        reqwest::StatusCode::FORBIDDEN,
        serde_json::json!({
            "error": {
                "type": "permission_error",
                "message": "You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle."
            },
            "type": "error"
        })
        .to_string(),
        None,
    );

    assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
    assert_eq!(failure.http_status, Some(403));
}

#[test]
fn generic_http_403_permission_error_does_not_poison_auth_account() {
    let failure = http_model_failure(
        reqwest::StatusCode::FORBIDDEN,
        serde_json::json!({
            "error": {
                "type": "permission_error",
                "message": "This model is not enabled for the current project."
            }
        })
        .to_string(),
        None,
    );

    assert_eq!(failure.kind, ModelFailureKind::InvalidModelOrRequest);
    assert_eq!(failure.http_status, Some(403));
}

#[test]
fn cyber_policy_http_error_is_a_permanent_safety_refusal() {
    let failure = http_model_failure(
        reqwest::StatusCode::BAD_REQUEST,
        serde_json::json!({
            "error": {
                "code": "cyber_policy",
                "message": "Request rejected by the provider safety policy."
            }
        })
        .to_string(),
        None,
    );

    assert_eq!(failure.kind, ModelFailureKind::SafetyRefusal);
    assert_eq!(failure.http_status, Some(400));
    assert_eq!(failure.provider_code.as_deref(), Some("cyber_policy"));
    assert!(!failure.kind.uses_provider_recovery());
}

#[test]
fn model_names_cannot_override_the_configured_wire_protocol() {
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://provider.invalid/v1".to_string(),
            ..ProviderConfig::default()
        },
        "Claude-Opus-5".to_string(),
        Some("secret".to_string()),
        &LlmConfig::default(),
    )
    .unwrap();

    assert_eq!(
        client.protocol_for_model("Claude-Opus-5"),
        ModelProtocol::OpenaiResponses
    );
    assert_eq!(
        client.endpoint_for(true, "Claude-Opus-5").unwrap(),
        "https://provider.invalid/v1/responses"
    );
    let request = client.request_for_model("Claude-Opus-5", &messages(), &[]);
    assert_eq!(request["model"], "Claude-Opus-5");
    assert!(request["input"].is_array());
    assert!(request.get("messages").is_none());

    let authorized = client
        .authorize(
            ModelProtocol::OpenaiResponses,
            client.http.post("https://provider.invalid/v1/responses"),
        )
        .build()
        .unwrap();
    assert_eq!(authorized.headers()["authorization"], "Bearer secret");
    assert!(authorized.headers().get("x-api-key").is_none());

    assert_eq!(
        client.protocol_for_model("Qwen3.8-27B-FP8"),
        ModelProtocol::OpenaiResponses
    );
}

#[test]
fn antigravity_uses_internal_endpoints_and_request_envelope() {
    let client = ProtocolClient::new_with_adapter_and_context(
        &ProviderConfig {
            protocol: ModelProtocol::GeminiContent,
            base_url: "https://cloudcode-pa.googleapis.com".to_string(),
            ..ProviderConfig::default()
        },
        "google-antigravity",
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
        BTreeMap::from([("project_id".to_string(), "project-123".to_string())]),
    )
    .unwrap();

    assert_eq!(
        client.endpoint_for(false, "gemini-test").unwrap(),
        "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent"
    );
    assert_eq!(
        client.endpoint_for(true, "gemini-test").unwrap(),
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"
    );

    let request = client.request_for_model("gemini-test", &messages(), &[]);
    assert_eq!(request["model"], "gemini-test");
    assert_eq!(request["userAgent"], "antigravity");
    assert_eq!(request["requestType"], "agent");
    assert_eq!(request["project"], "project-123");
    assert!(request["request"]["contents"].is_array());
    assert!(request["request"]["sessionId"]
        .as_str()
        .is_some_and(|value| value.starts_with('-')));
    assert!(request["requestId"]
        .as_str()
        .is_some_and(|value| value.starts_with("agent-")));
    assert!(client.headers[USER_AGENT]
        .to_str()
        .unwrap()
        .starts_with("antigravity/hub/"));
}

#[test]
fn gemini_and_antigravity_compile_runtime_tool_schemas_for_their_wire_dialects() {
    let tool = discriminated_schedule_tool();
    let canonical_request = build_gemini_request(
        media::InputPolicy::new(ModelProtocol::GeminiContent, "", "", None),
        None,
        None,
        &messages(),
        std::slice::from_ref(&tool),
        PromptCacheWireMode::ImplicitText,
    );

    let public_request = gemini_schema::project_request_tool_schemas(
        canonical_request.clone(),
        gemini_schema::GeminiToolSchemaDialect::PublicApi,
    );
    let public_declaration = &public_request["tools"][0]["functionDeclarations"][0];
    let public_schema = &public_declaration["parametersJsonSchema"];
    assert!(public_declaration.get("parameters").is_none());
    assert!(!contains_keyword(public_schema, "const", false));
    assert!(!contains_keyword(public_schema, "oneOf", false));
    assert_eq!(
        public_schema["properties"]["operations"]["items"]["properties"]["op"]["enum"],
        json!(["inspect", "pause"])
    );

    let antigravity_request = gemini_schema::project_request_tool_schemas(
        canonical_request,
        gemini_schema::GeminiToolSchemaDialect::Antigravity,
    );
    let antigravity_declaration = &antigravity_request["tools"][0]["functionDeclarations"][0];
    let antigravity_schema = &antigravity_declaration["parameters"];
    assert!(antigravity_declaration
        .get("parametersJsonSchema")
        .is_none());
    assert!(!contains_keyword(antigravity_schema, "const", false));
    assert!(!contains_keyword(antigravity_schema, "oneOf", false));
    assert!(!contains_keyword(antigravity_schema, "enum", false));
    assert!(
        antigravity_schema["properties"]["operations"]["items"]["properties"]
            .get("expected_revision")
            .is_some()
    );
}

#[test]
fn antigravity_unwraps_internal_response_without_changing_generic_gemini() {
    let provider = ProviderConfig {
        protocol: ModelProtocol::GeminiContent,
        base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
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
    let generic = ProtocolClient::new(
        &provider,
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let wrapped = json!({"response": {"candidates": [{"finishReason": "STOP"}]}});

    assert_eq!(
        antigravity.normalize_response(wrapped.clone()),
        wrapped["response"]
    );
    assert_eq!(generic.normalize_response(wrapped.clone()), wrapped);
    assert_eq!(
        generic.endpoint_for(true, "gemini-test").unwrap(),
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse"
    );
    let generic_request = generic.request_for_model("gemini-test", &messages(), &[]);
    assert!(generic_request.get("request").is_none());
    assert!(generic_request["contents"].is_array());
}

#[tokio::test]
async fn antigravity_discovers_agent_models_and_probes_internal_generation() {
    let app = Router::new().fallback(
        |method: axum::http::Method,
         uri: axum::http::Uri,
         headers: axum::http::HeaderMap,
         Json(body): Json<Value>| async move {
            assert_eq!(method, axum::http::Method::POST);
            match uri.path() {
                "/v1internal:fetchAvailableModels" => {
                    assert_eq!(body, json!({}));
                    assert_eq!(
                        headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok()),
                        Some("Bearer antigravity-access")
                    );
                    assert!(headers
                        .get("user-agent")
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| value.starts_with("antigravity/hub/")));
                    assert!(headers.get("x-goog-user-project").is_none());
                    Json(json!({
                        "defaultAgentModelId": "gemini-agent-default",
                        "agentModelSorts": [{
                            "groups": [{
                                "modelIds": [
                                    "gemini-agent-default",
                                    "claude-agent-secondary",
                                    "deprecated-agent"
                                ]
                            }]
                        }],
                        "deprecatedModelIds": {
                            "deprecated-agent": "gemini-agent-default"
                        },
                        "tabModelIds": ["tab-specialized"],
                        "models": {
                            "gemini-agent-default": {
                                "maxTokens": 200000,
                                "maxOutputTokens": 64000
                            },
                            "claude-agent-secondary": {"maxTokens": 180000},
                            "deprecated-agent": {"maxTokens": 1000},
                            "tab-specialized": {"maxTokens": 1000}
                        }
                    }))
                }
                "/v1internal:generateContent" => {
                    assert_eq!(body["model"], "gemini-agent-default");
                    assert_eq!(body["project"], "project-123");
                    assert_eq!(body["requestType"], "agent");
                    assert!(body["request"]["contents"].is_array());
                    assert_eq!(
                        headers
                            .get("authorization")
                            .and_then(|value| value.to_str().ok()),
                        Some("Bearer antigravity-access")
                    );
                    assert!(headers.get("x-goog-user-project").is_none());
                    Json(json!({
                            "response": {
                                "candidates": [{
                                    "finishReason": "STOP",
                                    "content": {"parts": [{"text": "MORPHZ_OK"}]}
                            }]
                        }
                    }))
                }
                path => panic!("unexpected Antigravity test path {path}"),
            }
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new_with_adapter_and_context(
        &ProviderConfig {
            protocol: ModelProtocol::GeminiContent,
            base_url: format!("http://{address}"),
            headers: BTreeMap::from([(
                "authorization".to_string(),
                "Bearer antigravity-access".to_string(),
            )]),
            ..ProviderConfig::default()
        },
        "google-antigravity",
        "gemini-agent-default".to_string(),
        None,
        &LlmConfig::default(),
        BTreeMap::from([("project_id".to_string(), "project-123".to_string())]),
    )
    .unwrap();

    let catalog = client.list_model_catalog().await.unwrap();
    assert_eq!(
        catalog
            .iter()
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>(),
        ["gemini-agent-default", "claude-agent-secondary"]
    );
    assert_eq!(catalog[0].profile.context_window_tokens, Some(200_000));
    assert_eq!(catalog[0].profile.max_output_tokens, Some(64_000));
    assert_eq!(catalog[1].profile.context_window_tokens, Some(180_000));
    client.probe_health().await.unwrap();
}

#[test]
fn model_failure_classifies_context_limit_before_generic_bad_request() {
    let failure = http_model_failure(
        reqwest::StatusCode::BAD_REQUEST,
        json!({
            "error": {
                "code": "context_length_exceeded",
                "message": "maximum context length is 262144 tokens"
            }
        })
        .to_string(),
        None,
    );
    assert_eq!(failure.kind, ModelFailureKind::ContextLimit);
    assert_eq!(failure.http_status, Some(400));
    assert_eq!(
        failure.provider_code.as_deref(),
        Some("context_length_exceeded")
    );
}

#[test]
fn physical_output_budget_overflow_400_preserves_authentication_boundaries() {
    let body = json!({"error": {
        "message": "Your request exceeded k3-256k model token limit: 262144",
        "type": "invalid_authentication_error"
    }})
    .to_string();
    let failure = http_model_failure(reqwest::StatusCode::BAD_REQUEST, body.clone(), None);
    assert_eq!(failure.kind, ModelFailureKind::ContextLimit);
    assert_eq!(failure.http_status, Some(400));
    assert_eq!(
        failure.provider_code.as_deref(),
        Some("invalid_authentication_error")
    );
    assert!(failure
        .message
        .contains("k3-256k model token limit: 262144"));
    for status in [
        reqwest::StatusCode::UNAUTHORIZED,
        reqwest::StatusCode::FORBIDDEN,
    ] {
        assert!(!explicit_bad_request_context_limit(status, &body));
        assert_eq!(
            http_model_failure(status, body.clone(), None).kind,
            ModelFailureKind::Authentication
        );
    }
    for message in [
        "Invalid API key",
        "Your request exceeded rate limit: 10",
        "Your request exceeded k3-256k model token limit: unknown",
        "Quoted error: Your request exceeded k3-256k model token limit: 262144",
    ] {
        let body =
            json!({"error":{"message":message,"type":"invalid_authentication_error"}}).to_string();
        assert!(!explicit_bad_request_context_limit(
            reqwest::StatusCode::BAD_REQUEST,
            &body
        ));
    }
}

#[test]
fn provider_retry_after_is_a_lower_bound_even_with_jitter() {
    let delay = provider_retry_delay(Duration::from_secs(1), Some(17), 3).unwrap();
    assert!(delay >= Duration::from_secs(17));
    assert_eq!(
        provider_retry_delay(Duration::from_secs(1), Some(393_782), 1),
        None
    );
}

#[test]
fn individual_quota_cooldown_is_not_a_transient_rate_limit() {
    let failure = http_model_failure(
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        json!({
            "error": {
                "code": "model_cooldown",
                "last_upstream_error": "Individual quota reached. Please upgrade your subscription."
            }
        })
        .to_string(),
        Some(393_782),
    );
    assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
    assert_eq!(failure.retry_after_secs, Some(393_782));
    assert!(!failure.kind.uses_provider_recovery());
}

#[tokio::test]
async fn long_retry_after_returns_to_runtime_without_sleeping_in_a_model_attempt() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("Retry-After", "393782")],
                    Json(json!({"error": {"code": "model_cooldown", "message": "Model temporarily unavailable"}})),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
    let streamed = tokio::time::timeout(
        Duration::from_secs(2),
        client.send_stream("test-model", &json!({}), None, &stream, None),
    )
    .await
    .expect("a long Retry-After must not hold the streaming Attempt")
    .unwrap_err();
    let failure = streamed.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::RateLimited);
    assert_eq!(failure.retry_after_secs, Some(393_782));

    let ordinary = tokio::time::timeout(
        Duration::from_secs(2),
        client.send("test-model", &json!({})),
    )
    .await
    .expect("a long Retry-After must not hold an ordinary request")
    .unwrap_err();
    let failure = ordinary.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::RateLimited);
    assert_eq!(failure.retry_after_secs, Some(393_782));
    assert_eq!(requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn retry_after_http_date_prevents_early_replay_for_stream_and_json() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = requests.clone();
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = observed.clone();
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                let retry_at = chrono::Utc::now() + chrono::Duration::hours(1);
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [(
                        "Retry-After",
                        retry_at.format("%a, %d %b %Y %T GMT").to_string(),
                    )],
                    "rate limited",
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 3,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
    let (streamed, ordinary) = tokio::time::timeout(Duration::from_secs(3), async {
        let body = json!({});
        tokio::join!(
            client.send_stream("test-model", &body, None, &stream, None),
            client.send("test-model", &body),
        )
    })
    .await
    .expect("the provider deadline exceeds the local retry budget");
    server.abort();
    assert_eq!(requests.load(Ordering::SeqCst), 2);
    for err in [streamed.unwrap_err(), ordinary.unwrap_err()] {
        let failure = err.downcast_ref::<ModelFailure>().unwrap();
        assert_eq!(failure.kind, ModelFailureKind::RateLimited);
        assert!(matches!(failure.retry_after_secs, Some(3597..=3600)));
    }
}

#[test]
fn retry_after_http_date_handles_past_and_invalid_values() {
    let mut headers = HeaderMap::new();
    for (raw, expected) in [
        ("Sun, 06 Nov 1994 08:49:37 GMT", Some(0)),
        ("not an HTTP date", None),
        ("900", Some(900)),
        ("0", Some(0)),
    ] {
        headers.insert(RETRY_AFTER, HeaderValue::from_static(raw));
        assert_eq!(retry_after_seconds(&headers), expected, "{raw}");
    }
}

#[tokio::test]
async fn context_limit_is_not_retried_inside_protocol_adapter() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/chat/completions",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error": {
                            "code": "context_length_exceeded",
                            "message": "maximum context length exceeded"
                        }
                    })),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let error = client.send("test-model", &json!({})).await.unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::ContextLimit);
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn subscription_quota_exhaustion_is_terminal_and_not_retried() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({
                        "code": "subscription:free-usage-exhausted",
                        "error": "You've used all the included free usage for model grok-4.5 for now."
                    })),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "grok-4.5".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .send_stream("grok-4.5", &json!({}), None, &stream, None)
        .await
        .unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::QuotaExhausted);
    assert_eq!(failure.http_status, Some(429));
    assert_eq!(
        failure.provider_code.as_deref(),
        Some("subscription:free-usage-exhausted")
    );
    assert!(!failure.kind.uses_provider_recovery());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn cyber_policy_stream_error_is_terminal_and_not_provider_recoverable() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/responses",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                observed.fetch_add(1, Ordering::SeqCst);
                sse(concat!(
                    "event: error\n",
                    "data: {\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"Request rejected by the provider safety policy.\"}\n\n"
                ))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 5,
            initial_backoff_secs: 0,
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let (stream, _events) = tokio::sync::mpsc::unbounded_channel();
    let error = client
        .send_stream("test-model", &json!({}), None, &stream, None)
        .await
        .unwrap_err();
    let failure = error.downcast_ref::<ModelFailure>().unwrap();
    assert_eq!(failure.kind, ModelFailureKind::SafetyRefusal);
    assert_eq!(failure.provider_code.as_deref(), Some("cyber_policy"));
    assert!(!failure.kind.uses_provider_recovery());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn response_header_idle_timeout_uses_bounded_local_retry() {
    let requests = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&requests);
    let app = Router::new().route(
        "/chat/completions",
        post(move || {
            let observed = Arc::clone(&observed);
            async move {
                let call = observed.fetch_add(1, Ordering::SeqCst);
                if call == 0 {
                    tokio::time::sleep(Duration::from_millis(1_100)).await;
                }
                Json(json!({
                    "choices": [{"finish_reason":"stop","message":{"content":"recovered"}}]
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: format!("http://{address}"),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig {
            max_retries: 2,
            initial_backoff_secs: 0,
            stream_idle_timeout_secs: 1,
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let body = client.send("test-model", &json!({})).await.unwrap();
    assert_eq!(
        body.pointer("/choices/0/message/content")
            .and_then(Value::as_str),
        Some("recovered")
    );
    assert_eq!(requests.load(Ordering::SeqCst), 2);
}

#[test]
fn native_io_output_mode_preserves_tools_order_and_reasoning_controls() {
    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::GeminiContent,
    ] {
        let mut request = build_request(
            protocol,
            "test-model",
            Some(1024),
            Some(ReasoningEffort::Max),
            &messages(),
            &tools(),
        );
        let unchanged = request.clone();
        apply_output_encoding(protocol, &mut request, None).unwrap();
        assert_eq!(
            request, unchanged,
            "off must be byte-equivalent at the request-value boundary"
        );
        apply_output_encoding(
            protocol,
            &mut request,
            Some(crate::llm::ModelOutputEncoding::JsonObject),
        )
        .unwrap();
        assert_eq!(request["tools"], unchanged["tools"]);
        for key in [
            "reasoning",
            "reasoning_effort",
            "thinking",
            "max_tokens",
            "max_output_tokens",
            "generationConfig",
        ] {
            if key != "generationConfig" {
                assert_eq!(
                    request.get(key),
                    unchanged.get(key),
                    "output mode must not lower reasoning or token controls"
                );
            }
        }
        match protocol {
            ModelProtocol::OpenaiChat => {
                assert_eq!(request["response_format"]["type"], "json_object");
                assert_eq!(request["tool_choice"], "none");
            }
            ModelProtocol::OpenaiResponses => {
                assert_eq!(request["text"]["format"]["type"], "json_object");
                assert_eq!(request["tool_choice"], "none");
            }
            ModelProtocol::GeminiContent => {
                assert_eq!(
                    request["generationConfig"]["responseMimeType"],
                    "application/json"
                );
                assert_eq!(
                    request["toolConfig"]["functionCallingConfig"]["mode"],
                    "NONE"
                );
            }
            _ => unreachable!(),
        }
    }
    let mut request = json!({"sentinel":true});
    assert!(apply_output_encoding(
        ModelProtocol::AnthropicMessages,
        &mut request,
        Some(crate::llm::ModelOutputEncoding::JsonObject)
    )
    .is_err());
    assert_eq!(
        request,
        json!({"sentinel":true}),
        "unsupported native mode must not downgrade the contract or mutate tools"
    );
}

#[test]
fn native_schema_uploads_the_complete_binding_without_rewriting_tools() {
    let schema = json!({
        "type":"object", "additionalProperties":false,
        "required":["body","annotations"],
        "properties":{
            "body":{"type":"string"},
            "annotations":{"anyOf":[
                {"type":"null"},
                {"type":"object","additionalProperties":false,
                 "required":["title"],"properties":{"title":{"type":"string"}}}
            ]}
        }
    });
    for protocol in [ModelProtocol::OpenaiChat, ModelProtocol::OpenaiResponses] {
        for strict in [false, true] {
            for choice in [None, Some(json!("auto")), Some(json!("none"))] {
                let mut request = build_request(
                    protocol,
                    "test-model",
                    Some(2048),
                    Some(ReasoningEffort::Max),
                    &messages(),
                    &tools(),
                );
                if let Some(choice) = choice {
                    request["tool_choice"] = choice;
                }
                if protocol == ModelProtocol::OpenaiResponses {
                    request["text"]["verbosity"] = json!("low");
                }
                let unchanged = request.clone();
                apply_output_encoding(
                    protocol,
                    &mut request,
                    Some(crate::llm::ModelOutputEncoding::JsonSchema {
                        name: "session_io_output".into(),
                        schema: schema.clone(),
                        strict,
                    }),
                )
                .unwrap();
                let format = match protocol {
                    ModelProtocol::OpenaiChat => {
                        assert_eq!(request["response_format"]["type"], "json_schema");
                        &request["response_format"]["json_schema"]
                    }
                    ModelProtocol::OpenaiResponses => {
                        assert_eq!(request["text"]["format"]["type"], "json_schema");
                        assert_eq!(request["text"]["verbosity"], "low");
                        &request["text"]["format"]
                    }
                    _ => unreachable!(),
                };
                assert_eq!(format["schema"], schema);
                assert_eq!(format["name"], "session_io_output");
                assert_eq!(format["strict"], strict);
                for key in [
                    "tools",
                    "tool_choice",
                    "parallel_tool_calls",
                    "reasoning",
                    "reasoning_effort",
                    "max_tokens",
                    "max_output_tokens",
                    "input",
                    "messages",
                ] {
                    assert_eq!(request.get(key), unchanged.get(key), "{protocol:?}: {key}");
                }
            }
        }
    }
}

#[test]
fn native_schema_uses_anthropic_and_gemini_fields_without_erasing_controls() {
    let schema = json!({"type":"object","additionalProperties":false,"required":["body"],"properties":{"body":{"type":"string"}}});
    for protocol in [
        ModelProtocol::GeminiContent,
        ModelProtocol::AnthropicMessages,
    ] {
        let original = build_request(
            protocol,
            "test-model",
            Some(2048),
            Some(ReasoningEffort::High),
            &messages(),
            &tools(),
        );
        let mut request = original.clone();
        apply_output_encoding(
            protocol,
            &mut request,
            Some(crate::llm::ModelOutputEncoding::JsonSchema {
                name: "bound_output".into(),
                schema: schema.clone(),
                strict: true,
            }),
        )
        .unwrap();
        assert_eq!(request["tools"], original["tools"]);
        if protocol == ModelProtocol::AnthropicMessages {
            assert_eq!(
                request["output_config"]["effort"],
                original["output_config"]["effort"]
            );
            assert_eq!(
                request["output_config"]["format"],
                json!({"type":"json_schema","schema":schema})
            );
            assert_eq!(request["max_tokens"], original["max_tokens"]);
        } else {
            assert_eq!(
                request["generationConfig"]["responseMimeType"],
                "application/json"
            );
            assert_eq!(request["generationConfig"]["responseJsonSchema"], schema);
            assert!(request["generationConfig"].get("responseSchema").is_none());
            assert_eq!(
                request["generationConfig"]["thinkingConfig"],
                original["generationConfig"]["thinkingConfig"]
            );
            assert_eq!(
                request["generationConfig"]["maxOutputTokens"],
                original["generationConfig"]["maxOutputTokens"]
            );
            assert!(
                request.get("toolConfig").is_none(),
                "native schema must not disable work tools"
            );
        }
    }
}

#[test]
fn protocol_requests_preserve_tool_call_and_result_identity() {
    let messages = messages();
    let tools = tools();
    let responses = build_request(
        ModelProtocol::OpenaiResponses,
        "m",
        Some(100),
        None,
        &messages,
        &tools,
    );
    assert_eq!(responses["input"][1]["call_id"], "call-1");
    assert_eq!(responses["input"][2]["call_id"], "call-1");

    let anthropic = build_request(
        ModelProtocol::AnthropicMessages,
        "m",
        Some(100),
        None,
        &messages,
        &tools,
    );
    assert_eq!(anthropic["messages"][0]["content"][0]["id"], "call-1");
    assert_eq!(
        anthropic["messages"][1]["content"][0]["tool_use_id"],
        "call-1"
    );

    let gemini = build_request(
        ModelProtocol::GeminiContent,
        "m",
        Some(100),
        None,
        &messages,
        &tools,
    );
    assert_eq!(
        gemini["contents"][0]["parts"][0]["functionCall"]["name"],
        "read_file"
    );
    assert_eq!(
        gemini["contents"][1]["parts"][0]["functionResponse"]["name"],
        "read_file"
    );
}

#[test]
fn protocol_requests_translate_image_attachments_to_native_multimodal_inputs() {
    let attachment = ModelAttachment {
        name: "diagram.png".to_string(),
        media_type: "image/png".to_string(),
        data_base64: "aW1hZ2U=".to_string(),
    };
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: "What is in this image?".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        attachment_message(vec![attachment]).expect("attachment marker must serialize"),
    ];

    let chat = build_request(ModelProtocol::OpenaiChat, "m", None, None, &messages, &[]);
    assert_eq!(chat["messages"][1]["content"][0]["type"], "image_url");
    assert_eq!(
        chat["messages"][1]["content"][0]["image_url"]["url"],
        "data:image/png;base64,aW1hZ2U="
    );

    let responses = build_request(
        ModelProtocol::OpenaiResponses,
        "m",
        None,
        None,
        &messages,
        &[],
    );
    assert_eq!(responses["input"][1]["content"][0]["type"], "input_image");
    assert_eq!(
        responses["input"][1]["content"][0]["image_url"],
        "data:image/png;base64,aW1hZ2U="
    );

    let anthropic = build_request(
        ModelProtocol::AnthropicMessages,
        "m",
        None,
        None,
        &messages,
        &[],
    );
    assert_eq!(anthropic["messages"][1]["content"][0]["type"], "image");
    assert_eq!(
        anthropic["messages"][1]["content"][0]["source"]["media_type"],
        "image/png"
    );
    assert_eq!(
        anthropic["messages"][1]["content"][0]["source"]["data"],
        "aW1hZ2U="
    );

    let gemini = build_request(
        ModelProtocol::GeminiContent,
        "m",
        None,
        None,
        &messages,
        &[],
    );
    assert_eq!(
        gemini["contents"][1]["parts"][0]["inlineData"]["mimeType"],
        "image/png"
    );
    assert_eq!(
        gemini["contents"][1]["parts"][0]["inlineData"]["data"],
        "aW1hZ2U="
    );
}

#[test]
fn gemini_opaque_attachment_keeps_file_reference_without_inlining_binary() {
    // The browser acceptance fixture is 7.5 MiB. Its bytes belong in the
    // Runtime artifact store / transfer channel, not the model context.
    let attachment = ModelAttachment {
        name: "browser-proof.bin".to_string(),
        media_type: "application/octet-stream".to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(vec![0xa5; 7_864_320]),
    };
    let reference = "File browser-proof.bin; path=/workspace/attachments/browser-proof.bin; size_bytes=7864320; sha256=fixture-digest. Transfer this file to the selected Edge.";
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: reference.to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        attachment_message(vec![attachment]).unwrap(),
    ];
    let body = build_request(
        ModelProtocol::GeminiContent,
        "m",
        None,
        None,
        &messages,
        &[],
    );
    assert_eq!(body["contents"][0]["parts"][0]["text"], reference);
    let part = &body["contents"][1]["parts"][0];
    assert!(part.get("inlineData").is_none());
    let notice = part["text"].as_str().unwrap();
    assert!(notice.contains("browser-proof.bin"));
    assert!(notice.contains("application/octet-stream"));
    assert!(notice.contains("Runtime"));
    assert!(serde_json::to_string(&body).unwrap().len() < 2048);

    let client = ProtocolClient::new_with_adapter_and_context(
        &ProviderConfig {
            protocol: ModelProtocol::GeminiContent,
            base_url: "https://cloudcode-pa.googleapis.com".to_string(),
            ..ProviderConfig::default()
        },
        "google-antigravity",
        "gemini-test".to_string(),
        None,
        &LlmConfig::default(),
        BTreeMap::from([("project_id".to_string(), "project-123".to_string())]),
    )
    .unwrap();
    let envelope = client.request_for_model("gemini-test", &messages, &[]);
    assert_eq!(envelope["request"]["contents"], body["contents"]);
    assert!(serde_json::to_string(&envelope).unwrap().len() < 2048);
}

#[test]
fn gemini_attachment_parts_preserve_media_and_decode_text() {
    for media_type in ["image/png", "application/pdf", "audio/mpeg", "video/mp4"] {
        let part = gemini_attachment_part(&ModelAttachment {
            name: "supported-media".to_string(),
            media_type: media_type.to_string(),
            data_base64: "aW1hZ2U=".to_string(),
        });
        assert_eq!(part["inlineData"]["mimeType"], media_type);
        assert_eq!(part["inlineData"]["data"], "aW1hZ2U=");
    }
    for media_type in [
        "text/plain; charset=utf-8",
        "application/json",
        "application/x-python-code",
    ] {
        let part = gemini_attachment_part(&ModelAttachment {
            name: "supported-text".to_string(),
            media_type: media_type.to_string(),
            data_base64: base64::engine::general_purpose::STANDARD.encode("hello 世界"),
        });
        assert!(part.get("inlineData").is_none());
        assert_eq!(part["text"], "Attached file 'supported-text':\nhello 世界");
    }
    // Neither an archive nor invalid UTF-8 masquerading as text belongs in
    // inlineData or a lossy/base64 text fallback.
    for media_type in ["application/zip", "text/plain"] {
        let part = gemini_attachment_part(&ModelAttachment {
            name: "opaque".to_string(),
            media_type: media_type.to_string(),
            data_base64: base64::engine::general_purpose::STANDARD.encode([0xff; 1024]),
        });
        assert!(part.get("inlineData").is_none());
        assert!(part["text"].as_str().unwrap().contains("Runtime"));
        assert!(serde_json::to_string(&part).unwrap().len() < 1024);
    }
}

#[test]
fn native_image_payloads_are_estimated_as_modal_inputs_not_base64_text() {
    let attachment = |name: &str, encoded_chars: usize| ModelAttachment {
        name: name.to_string(),
        media_type: "image/jpeg".to_string(),
        data_base64: "A".repeat(encoded_chars),
    };
    // Mirrors the two-image payload size that previously inflated a
    // roughly 24k prompt to about 392k tokens during ME-08.
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: "Compare the two images and preserve the visual findings.".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        attachment_message(vec![
            attachment("contact.jpg", 406_112),
            attachment("jump_detail.jpg", 1_065_196),
        ])
        .unwrap(),
    ];

    for protocol in [
        ModelProtocol::OpenaiChat,
        ModelProtocol::OpenaiResponses,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let body = build_request(protocol, "m", None, None, &messages, &[]);
        let raw_ascii_estimate = serde_json::to_string(&body).unwrap().len() / 4;
        assert!(raw_ascii_estimate > 300_000, "protocol={protocol:?}");

        let estimate = serialized_request_token_estimate(&body);
        assert!(
            estimate >= 2 * HEURISTIC_IMAGE_INPUT_TOKENS,
            "protocol={protocol:?}, estimate={estimate}"
        );
        assert!(
            estimate < 100_000,
            "protocol={protocol:?}, estimate={estimate}"
        );
    }
}

#[test]
fn image_budget_tracks_geometry_across_native_codecs_and_preserves_payloads() {
    fn image(width: u32, height: u32, format: image::ImageFormat) -> ModelAttachment {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(width, height)
            .write_to(&mut bytes, format)
            .unwrap();
        ModelAttachment {
            name: "frame".into(),
            media_type: format.to_mime_type().into(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes.into_inner()),
        }
    }
    let frame = image(1440, 960, image::ImageFormat::Png);
    for protocol in [
        ModelProtocol::OpenaiResponses,
        ModelProtocol::OpenaiChat,
        ModelProtocol::AnthropicMessages,
        ModelProtocol::GeminiContent,
    ] {
        let request = |files| {
            build_request(
                protocol,
                "m",
                None,
                None,
                &[attachment_message(files).unwrap()],
                &[],
            )
        };
        let single = request(vec![frame.clone()]);
        let double = request(vec![frame.clone(), frame.clone()]);
        let original = double.clone();
        let cost = serialized_request_token_estimate(&double);
        assert!((3376..4000).contains(&cost), "{protocol:?} {cost}");
        let delta = cost - serialized_request_token_estimate(&single);
        assert!((1688..1900).contains(&delta), "{protocol:?} {delta}");
        assert_eq!(original, double);
    }
    for fmt in [
        image::ImageFormat::Jpeg,
        image::ImageFormat::WebP,
        image::ImageFormat::Gif,
    ] {
        let pic = image(410, 950, fmt);
        let req = build_request(
            ModelProtocol::OpenaiResponses,
            "m",
            None,
            None,
            &[attachment_message(vec![pic]).unwrap()],
            &[],
        );
        assert!(
            (512..1000).contains(&serialized_request_token_estimate(&req)),
            "{fmt:?}"
        );
    }
}

#[test]
fn same_resolution_screens_keep_calibration_without_merging_detail_or_opaque_inputs() {
    let body = |w, h, bright, detail: &str| {
        let mut bytes = std::io::Cursor::new(Vec::new());
        let mut rgb = image::RgbImage::new(w, h);
        if bright {
            for (x, y, p) in rgb.enumerate_pixels_mut() {
                *p = image::Rgb([x as u8, y as u8, (x * y) as u8]);
            }
        }
        rgb.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(bytes.into_inner());
        json!({"input":[{"role":"user","content":[{"type":"input_image",
            "image_url":format!("data:image/png;base64,{data}"),"detail":detail}]}]})
    };
    let shape = |v: &Value| prompt_calibration_shape(ModelProtocol::OpenaiResponses, "m", v);
    let a = body(512, 512, false, "high");
    let b = body(512, 512, true, "high");
    assert!(b.to_string().len() > 65536);
    assert_eq!(shape(&a), shape(&b));
    assert_ne!(shape(&a), shape(&body(256, 512, false, "high")));
    assert_ne!(shape(&a), shape(&body(512, 512, false, "low")));
    for url in [
        "https://example.invalid/p.png",
        "data:image/png;base64,c2hvcnQ=",
        "data:image/png;base64,???",
    ] {
        let req =
            json!({"input":[{"role":"user","content":[{"type":"input_image","image_url":url}]}]});
        assert!(serialized_request_token_estimate(&req) >= HEURISTIC_IMAGE_INPUT_TOKENS);
    }
}

#[test]
fn prompt_calibration_compares_interleaved_images_without_reordering_content() {
    let image = |width, detail: &str| {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(width, 128)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(bytes.into_inner());
        json!({"role":"user","content":[{"type":"input_image",
            "image_url":format!("data:image/png;base64,{data}"),"detail":detail}]})
    };
    let a = image(256, "high");
    let b = image(512, "high");
    let full = json!({"input":[b,a,a]});
    let delta = json!({"input":[a,b,a]});
    let original = delta.clone();
    let shape = |v: &Value| prompt_calibration_shape(ModelProtocol::OpenaiResponses, "m", v);
    assert_eq!(shape(&full), shape(&delta));
    assert_eq!(
        serialized_request_token_estimate(&full),
        serialized_request_token_estimate(&delta)
    );
    assert_ne!(shape(&full), shape(&json!({"input":[a,b]})));
    assert_ne!(shape(&full), shape(&json!({"input":[a,b,b]})));
    assert_ne!(
        shape(&full),
        shape(&json!({"input":[a,b,image(256,"low")]}))
    );
    assert_ne!(
        shape(&full),
        shape(&json!({"input":[a,b,a],"tools":[{"name":"read"}]}))
    );
    assert_ne!(
        shape(&full),
        prompt_calibration_shape(ModelProtocol::OpenaiResponses, "other", &delta)
    );
    assert_eq!(delta, original);
}

#[test]
fn prompt_calibration_shape_separates_visual_input_shapes() {
    let user = Message {
        role: "user".to_string(),
        content: "inspect".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let attachment = |name: &str| ModelAttachment {
        name: name.to_string(),
        media_type: "image/png".to_string(),
        data_base64: "A".repeat(4_096),
    };
    let plain = build_request(
        ModelProtocol::OpenaiResponses,
        "m",
        None,
        None,
        std::slice::from_ref(&user),
        &[],
    );
    let one = build_request(
        ModelProtocol::OpenaiResponses,
        "m",
        None,
        None,
        &[
            user.clone(),
            attachment_message(vec![attachment("one.png")]).unwrap(),
        ],
        &[],
    );
    let two = build_request(
        ModelProtocol::OpenaiResponses,
        "m",
        None,
        None,
        &[
            user,
            attachment_message(vec![attachment("one.png"), attachment("two.png")]).unwrap(),
        ],
        &[],
    );

    let shape = |body: &Value| prompt_calibration_shape(ModelProtocol::OpenaiResponses, "m", body);
    assert_ne!(shape(&plain), shape(&one));
    assert_ne!(shape(&one), shape(&two));
}

#[test]
fn anthropic_parallel_tool_results_keep_their_attachments_in_one_reply() {
    let tool_call = |id: &str, path: &str| ToolCall {
        id: id.to_string(),
        r#type: "function".to_string(),
        function: FunctionCall {
            name: "read".to_string(),
            arguments: json!({"path": path}).to_string(),
        },
    };
    let tool_result = |id: &str, content: &str| Message {
        role: "tool".to_string(),
        content: content.to_string(),
        name: Some("read".to_string()),
        tool_call_id: Some(id.to_string()),
        tool_calls: None,
    };
    let attachment = |name: &str, data: &str| {
        attachment_message(vec![ModelAttachment {
            name: name.to_string(),
            media_type: "image/jpeg".to_string(),
            data_base64: data.to_string(),
        }])
        .expect("attachment marker must serialize")
    };
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: "Compare both images.".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![
                tool_call("toolu_first", "/tmp/first.jpg"),
                tool_call("toolu_second", "/tmp/second.jpg"),
            ]),
        },
        tool_result("toolu_first", "first image loaded"),
        attachment("first.jpg", "Zmlyc3Q="),
        tool_result("toolu_second", "second image loaded"),
        attachment("second.jpg", "c2Vjb25k"),
    ];

    let request = build_request(
        ModelProtocol::AnthropicMessages,
        "m",
        None,
        None,
        &messages,
        &[],
    );

    assert_eq!(request["messages"].as_array().map(Vec::len), Some(3));
    let results = request["messages"][2]["content"]
        .as_array()
        .expect("parallel tool results must share the immediate user message");
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|block| block["type"] == "tool_result"));
    assert_eq!(results[0]["tool_use_id"], "toolu_first");
    assert_eq!(results[0]["content"][0]["type"], "text");
    assert_eq!(results[0]["content"][1]["type"], "image");
    assert_eq!(results[0]["content"][1]["source"]["data"], "Zmlyc3Q=");
    assert_eq!(results[1]["tool_use_id"], "toolu_second");
    assert_eq!(results[1]["content"][0]["type"], "text");
    assert_eq!(results[1]["content"][1]["type"], "image");
    assert_eq!(results[1]["content"][1]["source"]["data"], "c2Vjb25k");
}

#[test]
fn openai_parallel_tool_results_precede_their_attachment_messages() {
    let tool_call = |id: &str, path: &str| ToolCall {
        id: id.to_string(),
        r#type: "function".to_string(),
        function: FunctionCall {
            name: "read".to_string(),
            arguments: json!({"path": path}).to_string(),
        },
    };
    let tool_result = |id: &str, content: &str| Message {
        role: "tool".to_string(),
        content: content.to_string(),
        name: Some("read".to_string()),
        tool_call_id: Some(id.to_string()),
        tool_calls: None,
    };
    let attachment = |name: &str, data: &str| {
        attachment_message(vec![ModelAttachment {
            name: name.to_string(),
            media_type: "image/jpeg".to_string(),
            data_base64: data.to_string(),
        }])
        .expect("attachment marker must serialize")
    };
    let messages = vec![
        Message {
            role: "user".to_string(),
            content: "Compare both images.".to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        },
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(vec![
                tool_call("call_first", "/tmp/first.jpg"),
                tool_call("call_second", "/tmp/second.jpg"),
            ]),
        },
        tool_result("call_first", "first image loaded"),
        attachment("first.jpg", "Zmlyc3Q="),
        tool_result("call_second", "second image loaded"),
        attachment("second.jpg", "c2Vjb25k"),
    ];

    for protocol in [ModelProtocol::OpenaiChat, ModelProtocol::OpenaiResponses] {
        let normalized = normalize_tool_result_batches(messages.clone()).unwrap();
        assert_eq!(
            normalize_tool_result_batches(normalized.clone()).unwrap(),
            normalized,
            "normalization must be safe for token measurement followed by dispatch"
        );
        assert_eq!(normalized[2].tool_call_id.as_deref(), Some("call_first"));
        assert_eq!(normalized[3].tool_call_id.as_deref(), Some("call_second"));
        assert_eq!(
            normalized[4].name.as_deref(),
            Some(MODEL_ATTACHMENT_MESSAGE_NAME)
        );
        assert_eq!(
            normalized[5].name.as_deref(),
            Some(MODEL_ATTACHMENT_MESSAGE_NAME)
        );

        let request = build_request(protocol, "m", None, None, &normalized, &[]);
        match protocol {
            ModelProtocol::OpenaiChat => {
                assert_eq!(request["messages"][2]["role"], "tool");
                assert_eq!(request["messages"][2]["tool_call_id"], "call_first");
                assert_eq!(request["messages"][3]["role"], "tool");
                assert_eq!(request["messages"][3]["tool_call_id"], "call_second");
                assert_eq!(request["messages"][4]["role"], "user");
                assert_eq!(request["messages"][5]["role"], "user");
            }
            ModelProtocol::OpenaiResponses => {
                assert_eq!(request["input"][3]["type"], "function_call_output");
                assert_eq!(request["input"][3]["call_id"], "call_first");
                assert_eq!(request["input"][4]["type"], "function_call_output");
                assert_eq!(request["input"][4]["call_id"], "call_second");
                assert_eq!(request["input"][5]["role"], "user");
                assert_eq!(request["input"][6]["role"], "user");
            }
            _ => unreachable!(),
        }
    }
}

#[test]
fn openai_tool_result_preflight_rejects_an_incomplete_parallel_batch() {
    let calls = ["call_first", "call_second"]
        .into_iter()
        .map(|id| ToolCall {
            id: id.to_string(),
            r#type: "function".to_string(),
            function: FunctionCall {
                name: "read".to_string(),
                arguments: json!({"path": format!("/tmp/{id}.jpg")}).to_string(),
            },
        })
        .collect();
    let messages = vec![
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(calls),
        },
        Message {
            role: "tool".to_string(),
            content: "first image loaded".to_string(),
            name: Some("read".to_string()),
            tool_call_id: Some("call_first".to_string()),
            tool_calls: None,
        },
        attachment_message(vec![ModelAttachment {
            name: "first.jpg".to_string(),
            media_type: "image/jpeg".to_string(),
            data_base64: "Zmlyc3Q=".to_string(),
        }])
        .unwrap(),
    ];

    let error = normalize_tool_result_batches(messages).unwrap_err();
    assert!(error.to_string().contains("call_second"));
    assert!(error.to_string().contains("missing results"));
}

#[test]
fn reasoning_effort_maps_to_each_native_protocol_without_model_name_inference() {
    let messages = messages();
    let tools = tools();
    let chat = build_request(
        ModelProtocol::OpenaiChat,
        "model",
        None,
        Some(ReasoningEffort::High),
        &messages,
        &tools,
    );
    assert_eq!(chat["reasoning_effort"], "high");

    let responses = build_request(
        ModelProtocol::OpenaiResponses,
        "gemini-through-a-proxy",
        None,
        Some(ReasoningEffort::High),
        &messages,
        &tools,
    );
    assert_eq!(responses["reasoning"]["effort"], "high");
    assert!(responses.get("reasoning_effort").is_none());

    let responses_off = build_request(
        ModelProtocol::OpenaiResponses,
        "model",
        None,
        Some(ReasoningEffort::Off),
        &messages,
        &tools,
    );
    assert_eq!(responses_off["reasoning"]["effort"], "none");

    let responses_max = build_request(
        ModelProtocol::OpenaiResponses,
        "model",
        None,
        Some(ReasoningEffort::Max),
        &messages,
        &tools,
    );
    assert_eq!(responses_max["reasoning"]["effort"], "max");

    let anthropic = build_request(
        ModelProtocol::AnthropicMessages,
        "model",
        None,
        Some(ReasoningEffort::Medium),
        &messages,
        &tools,
    );
    assert_eq!(anthropic["output_config"]["effort"], "medium");

    let gemini = build_request(
        ModelProtocol::GeminiContent,
        "model",
        None,
        Some(ReasoningEffort::Low),
        &messages,
        &tools,
    );
    assert_eq!(
        gemini["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "low"
    );

    let provider_default = build_request(
        ModelProtocol::OpenaiResponses,
        "model",
        None,
        None,
        &messages,
        &tools,
    );
    assert!(provider_default.get("reasoning").is_none());
}

#[test]
fn xai_subscription_maps_abstract_max_for_grok_45_only() {
    assert_eq!(
        supported_reasoning_efforts_for_model("xai-subscription", "grok-4.5"),
        Some(
            [
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ]
            .as_slice()
        )
    );
    assert_eq!(
        supported_reasoning_efforts_for_model("xai-subscription", "grok-4"),
        None
    );
    let client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
            ..ProviderConfig::default()
        },
        "xai-subscription",
        "grok-4.5".to_string(),
        None,
        &LlmConfig {
            reasoning_effort: Some(ReasoningEffort::Max),
            ..LlmConfig::default()
        },
    )
    .unwrap();

    let request = client.request_for_model("grok-4.5", &messages(), &tools());

    assert_eq!(request["reasoning"]["effort"], "high");

    let unsupported = client.request_for_model("grok-4", &messages(), &tools());
    assert!(unsupported.get("reasoning").is_none());

    let off_client = ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
            ..ProviderConfig::default()
        },
        "xai-subscription",
        "grok-4.5".to_string(),
        None,
        &LlmConfig {
            reasoning_effort: Some(ReasoningEffort::Off),
            ..LlmConfig::default()
        },
    )
    .unwrap();
    let off_request = off_client.request_for_model("grok-4.5", &messages(), &tools());
    assert!(off_request.get("reasoning").is_none());
}

#[test]
fn protocol_responses_normalize_text_and_function_calls() {
    let openai = parse_response(
        ModelProtocol::OpenaiResponses,
        json!({"status":"completed","output":[
            {"type":"message","content":[{"type":"output_text","text":"working"}]},
            {"type":"function_call","call_id":"c1","name":"reply","arguments":"{\"text\":\"done\"}"}
        ]}),
    )
    .unwrap();
    assert_eq!(openai.content, "working");
    assert_eq!(openai.tool_calls[0].func_name, "reply");

    let anthropic = parse_response(
        ModelProtocol::AnthropicMessages,
        json!({"stop_reason":"tool_use","content":[
            {"type":"text","text":"working"},
            {"type":"tool_use","id":"c1","name":"reply","input":{"text":"done"}}
        ]}),
    )
    .unwrap();
    assert_eq!(anthropic.tool_calls[0].arguments, "{\"text\":\"done\"}");

    let gemini = parse_response(
        ModelProtocol::GeminiContent,
        json!({"candidates":[{"finishReason":"STOP","content":{"parts":[
            {"text":"working"}, {"functionCall":{"name":"reply","args":{"text":"done"}}}
        ]}}]}),
    )
    .unwrap();
    assert_eq!(gemini.tool_calls[0].func_name, "reply");
}

#[test]
fn configured_provider_never_infers_protocol_from_model_name() {
    let mut app = AppConfig::default();
    app.llm.provider = Some("proxy".to_string());
    app.llm.model = "gemini-looking-name".to_string();
    app.providers.insert(
        "proxy".to_string(),
        ProviderConfig {
            protocol: ModelProtocol::AnthropicMessages,
            base_url: "http://localhost:1234/v1".to_string(),
            ..ProviderConfig::default()
        },
    );

    let (_, selected) = build_configured_client(&app, None, None).unwrap();

    assert_eq!(selected.protocol, ModelProtocol::AnthropicMessages);
}

#[test]
fn protocol_client_switches_models_without_rebuilding_the_provider() {
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "http://127.0.0.1:1".to_string(),
            ..ProviderConfig::default()
        },
        "model-a".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();

    assert_eq!(Client::model(&client).as_deref(), Some("model-a"));
    Client::set_model(&client, "model-b").unwrap();
    assert_eq!(Client::model(&client).as_deref(), Some("model-b"));
    let selected_model = Client::model(&client).unwrap();
    assert_eq!(
        client.request_for_model(&selected_model, &messages(), &[])["model"],
        "model-b"
    );
}

#[tokio::test]
async fn usage_calibration_is_isolated_by_scope_and_tool_shape() {
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiChat,
            base_url: "http://127.0.0.1:1".to_string(),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let prompt = vec![Message {
        role: "user".to_string(),
        content: "hello".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];

    let first = client
        .count_prompt_tokens("scope-a", &prompt, &[])
        .await
        .unwrap()
        .unwrap();
    let matching_body = client.request_for_model("test-model", &prompt, &[]);
    client.observe_completion_usage(
        ModelProtocol::OpenaiChat,
        "test-model",
        &matching_body,
        &first,
        0,
    );
    let uncalibrated = client
        .count_prompt_tokens("scope-a", &prompt, &[])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(uncalibrated.tokens, first.tokens);
    assert_eq!(uncalibrated.accuracy, first.accuracy);
    client.observe_completion_usage(
        ModelProtocol::OpenaiChat,
        "test-model",
        &matching_body,
        &first,
        123,
    );

    let calibrated = client
        .count_prompt_tokens("scope-a", &prompt, &[])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(calibrated.tokens, 123);
    assert_eq!(
        calibrated.accuracy,
        PromptTokenAccuracy::UsageCalibratedEstimate
    );
    assert_eq!(
        client
            .count_prompt_tokens("scope-b", &prompt, &[])
            .await
            .unwrap()
            .unwrap()
            .accuracy,
        PromptTokenAccuracy::HeuristicEstimate
    );

    let tool_definitions = tools();
    let tool_measurement = client
        .count_prompt_tokens("scope-a", &prompt, &tool_definitions)
        .await
        .unwrap()
        .unwrap();
    client.observe_completion_usage(
        ModelProtocol::OpenaiChat,
        "test-model",
        &matching_body,
        &tool_measurement,
        999,
    );
    assert_eq!(
        client
            .count_prompt_tokens("scope-a", &prompt, &tool_definitions)
            .await
            .unwrap()
            .unwrap()
            .accuracy,
        PromptTokenAccuracy::HeuristicEstimate
    );
}

#[tokio::test]
async fn visual_usage_calibration_does_not_contaminate_plain_text_requests() {
    let client = ProtocolClient::new(
        &ProviderConfig {
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "http://127.0.0.1:1".to_string(),
            ..ProviderConfig::default()
        },
        "test-model".to_string(),
        None,
        &LlmConfig::default(),
    )
    .unwrap();
    let user = Message {
        role: "user".to_string(),
        content: "inspect".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let visual_prompt = vec![
        user.clone(),
        attachment_message(vec![ModelAttachment {
            name: "stable.jpg".to_string(),
            media_type: "image/jpeg".to_string(),
            data_base64: "A".repeat(304_582 * 4 / 3),
        }])
        .unwrap(),
    ];

    let visual = client
        .count_prompt_tokens("same-evaluation", &visual_prompt, &[])
        .await
        .unwrap()
        .unwrap();
    let visual_body = client.request_for_model("test-model", &visual_prompt, &[]);
    client.observe_completion_usage(
        ModelProtocol::OpenaiResponses,
        "test-model",
        &visual_body,
        &visual,
        24_000,
    );

    let same_visual = client
        .count_prompt_tokens("same-evaluation", &visual_prompt, &[])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        same_visual.accuracy,
        PromptTokenAccuracy::UsageCalibratedEstimate
    );

    let plain = client
        .count_prompt_tokens("same-evaluation", &[user], &[])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(plain.accuracy, PromptTokenAccuracy::HeuristicEstimate);
    assert!(plain.tokens < visual.tokens);
}

#[tokio::test]
async fn all_protocol_clients_reach_their_native_endpoint() {
    let app = Router::new()
        .route(
            "/models",
            get(|| async { Json(json!({"data":[{"id":"model-b"},{"id":"model-a"}]})) }),
        )
        .route(
            "/chat/completions",
            post(|| async {
                Json(json!({"choices":[{"finish_reason":"stop","message":{"content":"chat"}}]}))
            }),
        )
        .route(
            "/responses",
            post(|| async {
                Json(json!({"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"responses"}]}]}))
            }),
        )
        .route(
            "/messages",
            post(|| async {
                Json(json!({"stop_reason":"end_turn","content":[{"type":"text","text":"anthropic"}]}))
            }),
        )
        .route(
            "/models/test-model:generateContent",
            post(|| async {
                Json(json!({"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"gemini"}]}}]}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let base_url = format!("http://{address}");
    let prompt = vec![Message {
        role: "user".to_string(),
        content: "hello".to_string(),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }];

    for (protocol, expected) in [
        (ModelProtocol::OpenaiChat, "chat"),
        (ModelProtocol::OpenaiResponses, "responses"),
        (ModelProtocol::AnthropicMessages, "anthropic"),
        (ModelProtocol::GeminiContent, "gemini"),
    ] {
        let client = ProtocolClient::new(
            &ProviderConfig {
                protocol,
                base_url: base_url.clone(),
                ..ProviderConfig::default()
            },
            "test-model".to_string(),
            None,
            &LlmConfig {
                max_retries: 1,
                ..LlmConfig::default()
            },
        )
        .unwrap();
        assert!(client.supports_async_cancellation());
        let response = client
            .create_completion(prompt.clone(), Vec::new())
            .await
            .unwrap();
        assert_eq!(response.content, expected, "protocol={protocol:?}");
        let models = client.list_models().await.unwrap();
        assert_eq!(models, ["model-a", "model-b"]);
    }
}

#[test]
fn default_delta_and_full_preserve_text_and_cohort_on_public_and_codex() {
    let context = segmented_text_message(
        "user",
        SegmentedModelText {
            mind_prefix: false,
            parts: vec![
                ModelTextPart {
                    text: "stable".to_string(),
                    cache_boundary_after: true,
                    cache_boundary_candidate_after: false,
                },
                ModelTextPart {
                    text: "dynamic".to_string(),
                    cache_boundary_after: false,
                    cache_boundary_candidate_after: false,
                },
            ],
            prompt_cache_key: Some("morphz-context-test".to_string()),
        },
    )
    .unwrap();
    let blocks = json!([
        {"type":"input_text","text":"stable"},
        {"type":"input_text","text":"dynamic"}
    ]);
    for adapter in ["openai-compatible", "openai-codex"] {
        for model in ["gpt-5.5", "gpt-5.6-sol", "gpt-5.7-sol", "deepseek-flash"] {
            let mut provider = ProviderConfig {
                protocol: ModelProtocol::OpenaiResponses,
                base_url: "https://provider.invalid/v1".to_string(),
                ..ProviderConfig::default()
            };
            for full in [false, true] {
                if full {
                    provider.models.insert(
                        model.into(),
                        ProviderModelConfig {
                            prompt_cache_strategy: PromptCacheStrategy::Full,
                            ..Default::default()
                        },
                    );
                }
                let client = ProtocolClient::new_with_adapter(
                    &provider,
                    adapter,
                    model.into(),
                    None,
                    &LlmConfig::default(),
                )
                .unwrap();
                assert_eq!(client.prefers_structured_delta_cache_transport(None), !full);
                let request = client.request_for_model(model, std::slice::from_ref(&context), &[]);
                assert_eq!(request["prompt_cache_key"], "morphz-context-test");
                assert_eq!(request["input"].as_array().unwrap().len(), 1);
                assert_eq!(request["input"][0]["role"], "user");
                if full {
                    assert_eq!(request["input"][0]["content"], "stabledynamic");
                } else {
                    assert_eq!(request["input"][0]["content"], blocks);
                }
                assert!(request.get("prompt_cache_options").is_none());
                assert!(!request.to_string().contains("prompt_cache_breakpoint"));
                let inbox = client.request_for_model(
                    model,
                    &[incremental_context_message("older", &["one"])],
                    &[],
                );
                assert_eq!(
                    model_visible_responses_contract(&inbox)["input"][0]["content"],
                    "stable-system-and-protocol (inbox (observation one)) dynamic-tail"
                );
                assert!(inbox.get("prompt_cache_options").is_none());
            }
        }
    }
}
