use super::*;

#[tokio::test]
async fn lane_activity_survives_durable_mirror_winning_before_local_projection() {
    use crate::memory::EventStore;
    let database = TempSqliteDb::new().unwrap();
    // No Server mirror or model workers: both delivery orders are controlled.
    let (state, runtime) = test_state_at_with_workers(database.path(), false).await;
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: "agent-test".into(),
            title: "TEST mirror ordering".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "TEST mirror ordering".into(),
        })
        .await
        .unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "lane-mirror-race".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "TEST lane mirror ordering".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let input = serde_json::json!({
        "io_version":"1", "client_message_id":"mirror-lane",
        "message":{"format":{"id":"morphz.chat","version":"1"},
            "content":{"encoding":"utf8","value":"TEST lane"}},
        "activation":{"dispatch_mode":"parallel"},
        "lane":{"id":"mirror-lane","publish_to_session":false,
            "source":{"key":"test:mirror","title":"TEST source","text":"selected text", "locator":{"kind":"test"}}}
    });
    let input = crate::session_io::Request::parse(
        input.to_string().as_bytes(),
        &crate::session_io::Limits::default(),
    )
    .unwrap();
    let receipt = session
        .send_io_as_principal(input, &runtime.identity().principal_id)
        .await
        .unwrap();
    let response = session_io_http::stream(
        State(state.clone()),
        Path(session.id().into()),
        HeaderMap::new(),
        Query(serde_json::from_value(json!({"lane":"mirror-lane"})).unwrap()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    async fn until(
        body: &mut (impl futures_util::Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin),
        needle: &str,
    ) -> String {
        let mut received = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !received.contains(needle) {
                let bytes = body.next().await.expect("SSE closed").unwrap();
                received.push_str(&String::from_utf8_lossy(&bytes));
                assert!(received.len() <= 64 * 1024, "bounded fixture SSE body");
            }
        })
        .await
        .unwrap_or_else(|_| panic!("SSE missing {needle}: {received}"));
        received
    }
    assert!(until(&mut body, "stream.opened")
        .await
        .contains("\"phase\":\"waiting\""));
    let event = |id: &str, topic: &str| {
        Event::new(
            id.into(),
            "TEST".into(),
            "runtime_control".into(),
            topic.into(),
            serde_json::from_value(
                json!({"context_id":"context-test", "session_id":session.id(),
            "root_turn_id":receipt.id, "state":"reasoning", "terminal":false}),
            )
            .unwrap(),
        )
    };
    let phase = event("mirror-reasoning", "runtime/model_attempt_state");
    let marker = event("mirror-read-barrier", "runtime/execution_probe");
    let store = SqliteStore::new(database.path().to_str().unwrap())
        .await
        .unwrap();
    store.append(phase.clone()).await.unwrap();
    store.append(marker.clone()).await.unwrap();
    // The real durable copies have no process-local activity-change bit.
    // A later durable marker proves the stream consumed this path first.
    assert!(!phase
        .payload
        .contains_key("session_io_lane_activity_changed"));
    state.broadcast_tx.send(phase.clone()).unwrap();
    state.broadcast_tx.send(marker).unwrap();
    until(&mut body, "mirror-read-barrier").await;
    // The already-committed immutable Event is now observed locally, but
    // the mirror's Event-ID deduplication suppresses its second broadcast.
    runtime.publish(phase).await.unwrap();
    let changed = until(&mut body, "\"phase\":\"reasoning\"").await;
    assert!(changed.contains("lane.activity"));
    assert!(changed.contains("\"inputId\":\"mirror-lane\""));
}

#[test]
fn terminal_changes_only_frames_expose_scope_metadata_without_screen_bytes() {
    let event=Event::new("terminal-hint".into(),"runtime/terminal".into(),"runtime/terminal_changed".into(),"runtime/terminal_changed".into(),json!({"session_id":"session","context_id":"context","terminal_id":"terminal","principal_id":"human","scope_ref":"scope","kind":"output","text":"X".repeat(100000),"screen":{"text":"untrusted bytes"}}).as_object().unwrap().clone());
    let hint = websocket_event_text(&event, true).unwrap();
    assert!(hint.len() < 1024);
    let value: serde_json::Value = serde_json::from_str(&hint).unwrap();
    assert_eq!(
        value["payload"],
        json!({"session_id":"session","context_id":"context","terminal_id":"terminal","principal_id":"human","scope_ref":"scope","kind":"output"})
    );
    assert!(!dashboard_event_requires_session_touch(&event));
}

#[test]
fn websocket_change_hints_never_serialize_event_bodies() {
    let mut payload = serde_json::Map::new();
    payload.insert("context_id".into(), json!("context-one"));
    payload.insert("session_id".into(), json!("session-one"));
    payload.insert("text".into(), json!("PRIVATE".repeat(100_000)));
    let event = Event::new(
        "bounded-hint".into(),
        "fixture".into(),
        "test".into(),
        "runtime/thread_completed".into(),
        payload,
    );
    let hint = websocket_event_text(&event, true).unwrap();
    assert!(hint.len() < 2048);
    assert!(!hint.contains("PRIVATE"));
    let value: serde_json::Value = serde_json::from_str(&hint).unwrap();
    assert_eq!(value["payload"]["session_id"], "session-one");
    assert_eq!(value["payload"].as_object().unwrap().len(), 2);
    assert!(websocket_event_text(&event, false)
        .unwrap()
        .contains("PRIVATE"));
}

#[tokio::test]
async fn session_approval_http_requires_gateway_auth_before_principal_assertion() {
    let dir = tempfile::tempdir().unwrap();
    let (mut state, runtime) =
        test_state_at_with_workers(&dir.path().join("store.sqlite"), false).await;
    let state_mut = Arc::get_mut(&mut state).unwrap();
    state_mut.auth_token = Some("test-admin".into());
    state_mut.gateway_token = Some("test-gateway".into());
    state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: "agent-test".into(),
            title: "Test".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    runtime
        .create_session_for_principal(
            NewSession {
                id: "approval-http-session".into(),
                agent_id: "agent-test".into(),
                context_id: "context-test".into(),
                title: "Test".into(),
                parent_session_id: None,
                mount_kind: SessionMountKind::ExistingContext,
            },
            PrincipalAssertion {
                principal_id: "alice".into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            },
        )
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-morphz-principal", "alice".parse().unwrap());
    assert_eq!(
        handle_session_pending_approvals(
            State(state.clone()),
            Path("approval-http-session".into()),
            Query(Default::default()),
            headers.clone()
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        handle_session_approval(
            State(state.clone()),
            Path(("approval-http-session".into(), "any-approval".into())),
            headers.clone()
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        handle_session_approval_decision(
            State(state.clone()),
            Path(("approval-http-session".into(), "any-approval".into())),
            headers.clone(),
            Json(crate::runtime::SessionApprovalCommand {
                expected_revision: 1,
                decision: crate::runtime::SessionApprovalChoice::AllowOnce,
                app_interaction: false,
            })
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    headers.insert(
        header::AUTHORIZATION,
        "Bearer test-gateway".parse().unwrap(),
    );
    assert_eq!(
        handle_session_pending_approvals(
            State(state.clone()),
            Path("approval-http-session".into()),
            Query(Default::default()),
            headers.clone()
        )
        .await
        .status(),
        StatusCode::OK
    );
    // A user gateway still cannot access the operator-wide list.
    assert_eq!(
        handle_list_approvals(
            State(state.clone()),
            headers.clone(),
            Query(PendingApprovalQuery::default())
        )
        .await
        .into_response()
        .status(),
        StatusCode::UNAUTHORIZED
    );
    headers.insert("x-morphz-principal", "bob".parse().unwrap());
    assert_eq!(
        handle_session_pending_approvals(
            State(state.clone()),
            Path("approval-http-session".into()),
            Query(Default::default()),
            headers
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
}

#[test]
fn dashboard_auth_accepts_local_no_token_mode() {
    assert!(token_is_authorized(None, &HeaderMap::new()));
}

#[test]
fn tokenless_loopback_cors_accepts_only_loopback_web_origins() {
    for origin in [
        "http://localhost:5173",
        "http://127.0.0.1:3000",
        "http://[::1]:8080",
    ] {
        assert!(is_loopback_web_origin(&origin.parse().unwrap()), "{origin}");
    }
    for origin in ["https://example.com", "null", "not-an-origin"] {
        assert!(
            !is_loopback_web_origin(&origin.parse().unwrap()),
            "{origin}"
        );
    }
}

#[tokio::test]
async fn api_errors_have_one_stable_envelope_and_hide_internal_details() {
    let bad_request = error_response(StatusCode::BAD_REQUEST, "bad input");
    let body = axum::body::to_bytes(bad_request.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["error"]["code"], "invalid_argument");
    assert_eq!(value["error"]["message"], "bad input");

    let internal = error_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "database password and implementation detail",
    );
    let body = axum::body::to_bytes(internal.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["error"]["code"], "internal");
    assert_eq!(
        value["error"]["message"],
        "The server could not complete the request"
    );
    assert!(!body
        .windows("database password".len())
        .any(|window| window == b"database password"));

    let unavailable = sdk_error_response(SdkError::new(
        SdkErrorCode::Unavailable,
        "Edge pairing storage is temporarily unavailable; retry the same request",
    ));
    assert_eq!(unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = axum::body::to_bytes(unavailable.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["error"]["code"], "unavailable");
    assert_ne!(value["error"]["code"], "unauthorized");

    let extractor_rejection = normalize_api_error_response(
        "/api/objectives",
        (StatusCode::BAD_REQUEST, "Failed to deserialize JSON").into_response(),
    );
    assert_eq!(
        extractor_rejection
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    let body = axum::body::to_bytes(extractor_rejection.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["error"]["code"], "invalid_argument");
    assert_eq!(value["error"]["message"], "Invalid request");
    assert!(!body
        .windows("deserialize".len())
        .any(|window| window == b"deserialize"));

    let dashboard_error = normalize_api_error_response(
        "/assets/missing.js",
        (StatusCode::NOT_FOUND, "asset missing").into_response(),
    );
    let body = axum::body::to_bytes(dashboard_error.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(&body[..], b"asset missing");
}

#[tokio::test]
async fn status_declares_http_and_sdk_contract_versions() {
    let (_database, state, _) = test_state().await;
    let response = handle_status(State(state), HeaderMap::new(), Query(AuthQuery::default()))
        .await
        .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["api_contract_version"], "1");
    assert_eq!(
        value["sdk_contract_version"],
        crate::sdk::SDK_CONTRACT_VERSION
    );
}

#[tokio::test]
async fn observability_endpoints_require_operator_auth_and_export_metrics() {
    let (_database, mut state, runtime) = test_state().await;
    Arc::get_mut(&mut state).unwrap().auth_token = Some("metrics-secret".to_string());
    runtime.observability().record_turn_stage(
        "msg-observability-test",
        Some("context-test"),
        Some("session-test"),
        "context.build",
        std::time::Duration::from_millis(125),
        "ok",
        None,
    );

    let unauthorized = handle_prometheus_metrics(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer metrics-secret"),
    );
    let response = handle_prometheus_metrics(
        State(Arc::clone(&state)),
        headers.clone(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body = std::str::from_utf8(&body).unwrap();
    assert!(body.contains("morphz_turn_stage_duration_seconds_bucket"));
    assert!(!body.contains("msg-observability-test"));

    let response = handle_turn_trace(
        State(state),
        Path("msg-observability-test".to_string()),
        headers,
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["root_turn_id"], "msg-observability-test");
    assert_eq!(value["stages"][0]["stage"], "context.build");
}

#[tokio::test]
async fn system_prompt_endpoint_exposes_the_authoritative_profile_content_and_hash() {
    let (_database, state, _) = test_state().await;
    let response =
        handle_get_system_prompt(State(state), HeaderMap::new(), Query(AuthQuery::default()))
            .await
            .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&body).unwrap();
    let inspection =
        crate::orchestrator::orchestrator::production_system_prompt_inspection().unwrap();
    assert_eq!(payload["profile"], inspection.profile);
    assert_eq!(payload["content"], inspection.content);
    assert_eq!(payload["stable"], true);
    assert_eq!(payload["bytes"], inspection.content.len());
    assert_eq!(payload["chars"], inspection.content.chars().count());
    assert_eq!(
        payload["sha256"],
        format!("sha256:{:x}", Sha256::digest(inspection.content.as_bytes()))
    );
}

#[tokio::test]
async fn live_harness_install_is_authenticated_bounded_and_idempotent() {
    let directory = tempfile::tempdir().unwrap();
    let (mut state, runtime) =
        test_state_at_with_workers(&directory.path().join("hot-install.sqlite"), false).await;
    let state_mut = Arc::get_mut(&mut state).unwrap();
    state_mut.auth_token = Some("operator-install".into());
    state_mut.gateway_token = Some("gateway-install".into());
    let source = r#"
      (manifest (id hot-install) (version "1.0.0") (title "Hot install") (capabilities (tools)))
      (contract (identity "Synthetic HTTP install"))
      (eval (returns String) "Installed without activation")
    "#;
    let package = crate::harness_package::HarnessPackage::from_source("test.hns", source).unwrap();
    let hash = package.artifact_hash.clone();
    let request = |source: &str, hash: Option<String>| {
        Json(InstallHarnessPackageRequest {
            source: source.into(),
            artifact_hash: hash,
        })
    };
    for token in [None, Some("gateway-install")] {
        let mut headers = HeaderMap::new();
        if let Some(token) = token {
            headers.insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
            );
        }
        assert_eq!(
            handle_install_harness_package(
                State(Arc::clone(&state)),
                headers,
                request(source, None)
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert!(runtime.harnesses().iter().all(|h| h.id != "hot-install"));
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer operator-install"),
    );
    assert_eq!(
        handle_install_harness_package(
            State(Arc::clone(&state)),
            headers.clone(),
            request(source, Some("sha256:wrong".into()))
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        handle_install_harness_package(
            State(Arc::clone(&state)),
            headers.clone(),
            request("(manifest broken)", None)
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    let oversized = "x".repeat(crate::harness_package::MAX_HARNESS_INSTALL_SOURCE_BYTES + 1);
    assert_eq!(
        handle_install_harness_package(
            State(Arc::clone(&state)),
            headers.clone(),
            request(&oversized, None)
        )
        .await
        .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    for _ in 0..2 {
        let response = handle_install_harness_package(
            State(Arc::clone(&state)),
            headers.clone(),
            request(source, Some(hash.clone())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 16384)
            .await
            .unwrap();
        let receipt: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(receipt["harness"]["id"], "hot-install");
        assert_eq!(receipt["artifact_hash"], hash);
    }
    let changed = source.replace("Installed without activation", "Changed same version");
    assert_eq!(
        handle_install_harness_package(
            State(Arc::clone(&state)),
            headers.clone(),
            request(&changed, None)
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        state
            .sdk
            .get_harness("hot-install", "1.0.0")
            .unwrap()
            .version,
        "1.0.0"
    );
    let catalog = runtime
        .query_events(QueryFilter {
            topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        catalog
            .iter()
            .filter(|event| event.payload.get("harness_id") == Some(&json!("hot-install")))
            .count(),
        1
    );
    assert!(runtime
        .query_events(QueryFilter {
            topic: Some("chat/infer_request".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn session_io_capabilities_reports_live_exact_harnesses() {
    let (_database, state, runtime) = test_state().await;
    let response = session_io_http::capabilities(State(Arc::clone(&state)), HeaderMap::new()).await;
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let before: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(!before["harnesses"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["id"] == "readiness-test"));
    let package = crate::harness_package::HarnessPackage::from_source(
        "readiness.hns",
        r#"
        (manifest (id readiness-test) (version "1.2.3") (title "Readiness") (capabilities (tools read)))
        (contract (identity "Synthetic test"))
        (eval (requires (tools read)) (call read (path "README.md")))
    "#,
    )
    .unwrap();
    runtime.register_harness_package(package).await.unwrap();
    let response = session_io_http::capabilities(State(state), HeaderMap::new()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let after: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(after["harnesses"]
        .as_array()
        .unwrap()
        .contains(&json!({"id":"readiness-test","version":"1.2.3","title":"Readiness"})));
    assert_eq!(after["retained_harnesses"], json!([]));
    assert_eq!(before["formats"], after["formats"]);
}

#[tokio::test]
async fn harness_upgrade_exposes_current_and_retained_separately_and_collects_after_completion() {
    let directory = tempfile::tempdir().unwrap();
    let (state, runtime) =
        test_state_at_with_workers(&directory.path().join("store.sqlite"), false).await;
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: "agent-test".into(),
            title: "TEST retention".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "TEST retention".into(),
        })
        .await
        .unwrap();
    let session = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("retention-http-session".into()),
            agent_id: None,
            parent_session_id: None,
            title: Some("TEST retention".into()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(session.status(), StatusCode::CREATED);
    let source = r#"
      (manifest (id retention-http) (version "1.0.0") (title "Retention") (capabilities (tools)))
      (contract (identity "TEST retention"))
      (infer (requires (tools)) "No effects")
    "#;
    runtime
        .register_harness_package(
            crate::harness_package::HarnessPackage::from_source("retention.hns", source).unwrap(),
        )
        .await
        .unwrap();
    let create = |id: &str| CreateObjectiveRequest {
        model_selection: Default::default(),
        id: Some(id.into()),
        coordinator_session_id: "retention-http-session".into(),
        delivery_session_id: None,
        parent_objective_id: None,
        stated_objective: "TEST retention".into(),
        token_budget: None,
        harness: Some(ExactHarnessRef {
            id: "retention-http".into(),
            version: "1.0.0".into(),
        }),
    };
    let created = handle_create_objective(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(create("retention-http-objective")),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);
    let objective = runtime
        .get_objective("retention-http-objective")
        .await
        .unwrap()
        .unwrap();
    let binding = runtime
        .objective_harness_binding(&objective.id)
        .await
        .unwrap()
        .unwrap();
    let installed = handle_install_harness_package(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Json(InstallHarnessPackageRequest {
            source: source.replace("1.0.0", "2.0.0"),
            artifact_hash: None,
        }),
    )
    .await;
    assert_eq!(installed.status(), StatusCode::OK);
    let unchanged = runtime.get_objective(&objective.id).await.unwrap().unwrap();
    assert_eq!(unchanged.status, objective.status);
    assert_eq!(
        unchanged.revision, objective.revision,
        "Hot installation does not pause, complete or rebind admitted work"
    );
    assert_eq!(
        state
            .sdk
            .list_harnesses()
            .iter()
            .find(|h| h.id == "retention-http")
            .unwrap()
            .version,
        "2.0.0"
    );
    assert_eq!(state.sdk.retained_harnesses()[0].version, "1.0.0");
    let capabilities =
        session_io_http::capabilities(State(Arc::clone(&state)), HeaderMap::new()).await;
    let body = axum::body::to_bytes(capabilities.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert!(value["harnesses"]
        .as_array()
        .unwrap()
        .contains(&json!({"id":"retention-http","version":"2.0.0","title":"Retention"})));
    assert_eq!(
        value["retained_harnesses"],
        json!([{"id":"retention-http","version":"1.0.0","title":"Retention"}])
    );
    assert_eq!(
        runtime
            .objective_harness_binding(&objective.id)
            .await
            .unwrap()
            .unwrap(),
        binding
    );
    assert_eq!(
        runtime
            .bind_objective_harness(&objective.id, "retention-http", "1.0.0")
            .await
            .unwrap(),
        binding
    );
    let rejected = handle_create_objective(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(create("rejected-retired-objective")),
    )
    .await
    .into_response();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(std::str::from_utf8(&rejected_body)
        .unwrap()
        .contains("Harness 'retention-http@1.0.0' is not registered"));
    assert!(runtime
        .get_objective("rejected-retired-objective")
        .await
        .unwrap()
        .is_none());
    let history = runtime
        .query_events(QueryFilter {
            topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let paused = runtime.get_objective(&objective.id).await.unwrap().unwrap();
    let cancellation = runtime
        .cancel_objective(&paused.id, paused.revision, "TEST complete")
        .await
        .unwrap();
    let after_cancellation = runtime.get_objective(&objective.id).await;
    // Exercise automatic maintenance, not a manual collection call.
    let collected = tokio::time::timeout(std::time::Duration::from_secs(12), async {
        loop {
            if state.sdk.retained_harnesses().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await;
    if collected.is_err() {
        // Failure-only diagnostics for this isolated synthetic database.
        // Do not collect manually, stop workers, or mutate the facts that
        // determine retention. One read-only SQL statement captures all
        // relations from one SQLite snapshot, not mixed-time API reads.
        use sqlx::Connection;
        let snapshot = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let options = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(directory.path().join("store.sqlite"))
                .create_if_missing(false)
                .read_only(true)
                .busy_timeout(std::time::Duration::from_secs(1));
            let mut connection = sqlx::SqliteConnection::connect_with(&options).await?;
            let result = sqlx::query_scalar::<_, String>(
                r#"
                    SELECT json_object(
                      'objectives', (SELECT json_group_array(json_object(
                        'id', id, 'revision', revision, 'generation', generation,
                        'status', status, 'reason', status_reason,
                        'active_evaluation_id', active_evaluation_id,
                        'lease', evaluation_lease_expires_at, 'updated_at', updated_at
                      )) FROM objectives),
                      'threads', (SELECT json_group_array(json_object(
                        'id', id, 'root', root_turn_id, 'revision', revision,
                        'generation', generation, 'status', status,
                        'control', control_state, 'executor', executor_kind,
                        'executor_id', executor_id, 'supervisor', supervisor_kind,
                        'supervisor_id', supervisor_id,
                        'supervision_generation', supervision_generation,
                        'origin_evaluation_id', origin_evaluation_id,
                        'parent', parent_thread_id, 'result_event', result_event_id,
                        'updated_at', updated_at
                      )) FROM threads),
                      'activations', (SELECT json_group_array(json_object(
                        'id', id, 'root', root_turn_id, 'revision', revision,
                        'generation', generation, 'status', status,
                        'trigger', trigger_event_id, 'parent', parent_activation_id,
                        'claimed_by', claimed_by, 'lease', lease_expires_at,
                        'updated_at', updated_at
                      )) FROM thread_activations),
                      'plans', (SELECT json_group_array(json_object(
                        'id', id, 'revision', revision, 'status', status,
                        'activation', activation_id, 'thread', thread_id,
                        'objective_id', objective_id,
                        'objective_evaluation_id', objective_evaluation_id,
                        'harness_id', harness_id, 'harness_version', harness_version,
                        'pending_kind', pending_kind, 'pending_id', pending_id,
                        'error', error, 'updated_at', updated_at
                      )) FROM plan_executions),
                      'schedules', (SELECT json_group_array(json_object(
                        'id', id, 'thread', thread_id, 'source', source_turn_id,
                        'status', status, 'updated_at', updated_at
                      )) FROM schedules),
                      'event_count', (SELECT count(*) FROM events),
                      'events_latest_256', (SELECT json_group_array(json_object(
                        'sequence', rowid, 'id', id, 'topic', topic,
                        'timestamp', timestamp, 'payload', json(payload)
                      )) FROM (SELECT rowid, * FROM events ORDER BY rowid DESC LIMIT 256))
                    )
                "#,
            )
            .fetch_one(&mut connection)
            .await;
            let closed = connection.close().await;
            Ok::<_, sqlx::Error>((result, closed))
        })
        .await;
        eprintln!(
            "HARNESS_RETENTION_TIMEOUT before_cancel={paused:?} cancellation={cancellation:?} after_cancel={after_cancellation:?} retained={:?} snapshot={snapshot:?}",
            state.sdk.retained_harnesses(),
        );
    }
    collected.unwrap();
    assert_eq!(
        runtime
            .objective_harness_binding(&objective.id)
            .await
            .unwrap()
            .unwrap(),
        binding
    );
    let after = runtime
        .query_events(QueryFilter {
            topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(history).unwrap(),
        serde_json::to_value(after).unwrap()
    );
}

#[tokio::test]
async fn harness_malformed_unfinished_reference_defers_collection_without_failing_install_or_startup(
) {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("store.sqlite");
    let (_, runtime) = test_state_at_with_workers(&path, false).await;
    let source = r#"
      (manifest (id retention-invalid) (version "1.0.0") (title "Retention") (capabilities (tools)))
      (contract (identity "TEST invalid retention"))
      (infer (requires (tools)) "No effects")
    "#;
    runtime
        .register_harness_package(
            crate::harness_package::HarnessPackage::from_source("retention.hns", source).unwrap(),
        )
        .await
        .unwrap();
    let store = crate::memory::sqlite::SqliteStore::new(path.to_str().unwrap())
        .await
        .unwrap();
    crate::memory::EventStore::append(
        &store,
        Event::new(
            "TEST-invalid-retention-binding".into(),
            "runtime".into(),
            "harness_binding".into(),
            "runtime/evaluation_harness_binding".into(),
            json!({"evaluation_id":"unknown-owner", "harness_id":"retention-invalid"})
                .as_object()
                .unwrap()
                .clone(),
        ),
    )
    .await
    .unwrap();
    runtime
        .register_harness_package(
            crate::harness_package::HarnessPackage::from_source(
                "retention-2.hns",
                &source.replace("1.0.0", "2.0.0"),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(runtime.harnesses()[0].version, "2.0.0");
    assert_eq!(runtime.retained_harnesses()[0].version, "1.0.0");
    assert!(runtime.collect_unused_harnesses().await.is_err());
    let history = runtime.query_events(QueryFilter::default()).await.unwrap();
    drop(runtime);
    let (_, restarted) = test_state_at_with_workers(&path, false).await;
    assert_eq!(restarted.harnesses()[0].version, "2.0.0");
    assert_eq!(restarted.retained_harnesses()[0].version, "1.0.0");
    assert!(restarted.collect_unused_harnesses().await.is_err());
    assert_eq!(
        restarted
            .query_events(QueryFilter::default())
            .await
            .unwrap(),
        history
    );
}

#[tokio::test]
async fn objective_http_creation_atomically_binds_exact_harness() {
    // This contract is HTTP atomic binding/editing. Live evaluation owns
    // its own lifecycle tests; a running supervisor can legitimately
    // advance the CAS revision between the read and edit below.
    let database = TempSqliteDb::new().unwrap();
    let (state, runtime) = test_state_at_with_workers(database.path(), false).await;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-test".into(),
            title: "Test".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    let session_response = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("harness-http-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Harness HTTP".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(session_response.status(), StatusCode::CREATED);
    let package = crate::harness_package::HarnessPackage::from_source(
        "http-test.hns",
        r#"
            (manifest
              (id http-test)
              (version "1.2.3")
              (title "HTTP Test")
              (capabilities (tools read)))
            (contract (identity "http-test"))
            (eval
              (requires (tools read))
              (call read (path "README.md")))
        "#,
    )
    .unwrap();
    runtime.register_harness_package(package).await.unwrap();

    let response = handle_create_objective(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateObjectiveRequest {
            model_selection: crate::model_selection::ModelSelection {
                model: None,
                reasoning_effort: Some("high".into()),
            },
            id: Some("objective-http-harness".to_string()),
            coordinator_session_id: "harness-http-session".to_string(),
            delivery_session_id: None,
            parent_objective_id: None,
            stated_objective: "通过 HTTP 运行精确 Harness".to_string(),
            token_budget: Some(4_096),
            harness: Some(ExactHarnessRef {
                id: "http-test".to_string(),
                version: "1.2.3".to_string(),
            }),
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["objective"]["reasoning_effort"], "high");
    assert_eq!(
        value["objective"]["id"],
        serde_json::json!("objective-http-harness")
    );
    assert_eq!(
        value["harness_binding"]["harness_id"],
        serde_json::json!("http-test")
    );
    assert_eq!(
        value["harness_binding"]["harness_version"],
        serde_json::json!("1.2.3")
    );
    let objective_request_events = runtime
        .query_events(QueryFilter {
            context_id: Some("context-test".to_string()),
            topic: Some("objective/requested".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(objective_request_events.len(), 1);
    assert_eq!(
        objective_request_events[0]
            .payload
            .get("requested_objective_id"),
        Some(&serde_json::json!("objective-http-harness"))
    );
    assert_eq!(
        objective_request_events[0].actor,
        objective_request_events[0]
            .payload
            .get("principal_id")
            .and_then(Value::as_str)
            .unwrap()
    );
    assert_eq!(
        objective_request_events[0].payload.get("source_origin"),
        Some(&serde_json::json!("http"))
    );

    let duplicate = handle_create_objective(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateObjectiveRequest {
            model_selection: Default::default(),
            id: Some("objective-http-harness".to_string()),
            coordinator_session_id: "harness-http-session".to_string(),
            delivery_session_id: None,
            parent_objective_id: None,
            stated_objective: "duplicate must not leave a source Event".to_string(),
            token_budget: None,
            harness: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(duplicate.status(), StatusCode::CONFLICT);
    assert_eq!(
        runtime
            .query_events(QueryFilter {
                context_id: Some("context-test".to_string()),
                topic: Some("objective/requested".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .len(),
        1,
        "a rejected Objective must not leave an orphan request Event"
    );

    // Fence the edit to the authoritative record, rather than depending
    // on the creation response or weakening the revision assertion.
    let objective_before_edit = runtime
        .get_objective("objective-http-harness")
        .await
        .unwrap()
        .unwrap();
    let edit_response = handle_edit_objective(
        State(Arc::clone(&state)),
        Path("objective-http-harness".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(EditObjectiveRequest {
            expected_revision: objective_before_edit.revision,
            stated_objective: "通过 HTTP 编辑后的精确 Harness 目标".to_string(),
        }),
    )
    .await
    .into_response();
    assert_eq!(edit_response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(edit_response.into_body(), usize::MAX)
        .await
        .unwrap();
    let edited: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        edited["objective"]["stated_objective"],
        serde_json::json!("通过 HTTP 编辑后的精确 Harness 目标")
    );
    assert_eq!(
        edited["objective"]["revision"],
        serde_json::json!(objective_before_edit.revision + 1)
    );
}

#[tokio::test]
async fn event_with_only_session_route_mounts_into_default_context() {
    let (_database, _, runtime) = test_state().await;

    ensure_dashboard_event_session_route(
        &runtime,
        "agent-test",
        "context-test",
        ServerIdentityMode::Default,
        "session-from-event",
        None,
        None,
    )
    .await
    .unwrap();

    let session = runtime
        .get_session("session-from-event")
        .await
        .unwrap()
        .expect("event route should adopt the local Session");
    assert_eq!(session.context_id, "context-test");
    assert!(runtime
        .get_context("session-from-event")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn event_without_context_uses_registered_session_mount() {
    let (_database, state, runtime) = test_state().await;
    let response = handle_create_session(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("registered-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Registered".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::CREATED);

    ensure_dashboard_event_session_route(
        &runtime,
        "agent-test",
        "context-test",
        ServerIdentityMode::Default,
        "registered-session",
        None,
        None,
    )
    .await
    .unwrap();

    let session = runtime
        .get_session("registered-session")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.context_id, "context-test");
}

#[test]
fn model_observability_events_do_not_mutate_session_activity() {
    let event = Event::new(
        "model-stream-test".to_string(),
        "Model-Provider".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/model_stream".to_string(),
        serde_json::Map::new(),
    );
    assert!(!dashboard_event_requires_session_touch(&event));

    let durable_summary = Event::new(
        "model-summary-test".to_string(),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        "runtime/model_reasoning_summary".to_string(),
        serde_json::Map::new(),
    );
    assert!(!dashboard_event_requires_session_touch(&durable_summary));

    let model_usage = Event::new(
        "model-usage-test".to_string(),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        "runtime/model_usage".to_string(),
        serde_json::Map::new(),
    );
    assert!(!dashboard_event_requires_session_touch(&model_usage));

    let model_request_snapshot = Event::new(
        "model-request-snapshot-test".to_string(),
        "System-ContextKernel".to_string(),
        crate::event::TYPE_PROPOSAL.to_string(),
        "runtime/model_request_snapshot".to_string(),
        serde_json::Map::new(),
    );
    assert!(!dashboard_event_requires_session_touch(
        &model_request_snapshot
    ));

    let unrelated_ephemeral = Event::new(
        "other-ephemeral-test".to_string(),
        "Runtime-Test".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/other_ephemeral".to_string(),
        serde_json::Map::new(),
    );
    assert!(dashboard_event_requires_session_touch(&unrelated_ephemeral));

    let durable = Event::new(
        "reply-test".to_string(),
        "Agent-Morphz".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/reply".to_string(),
        serde_json::Map::new(),
    );
    assert!(dashboard_event_requires_session_touch(&durable));
}

#[test]
fn model_attempt_snapshot_folds_latest_nonterminal_state_for_live_activation() {
    let state = |id: &str,
                 attempt: &str,
                 activation: &str,
                 value: &str,
                 terminal: bool,
                 continuation_pending: bool| {
        Event::new(
            id.to_string(),
            "Runtime-Test".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            [
                ("attempt_id".to_string(), json!(attempt)),
                ("activation_id".to_string(), json!(activation)),
                ("thread_id".to_string(), json!("thread-live")),
                ("root_turn_id".to_string(), json!("root-live")),
                ("thread_kind".to_string(), json!("dialogue_turn")),
                ("objective_id".to_string(), json!("objective-live")),
                ("state".to_string(), json!(value)),
                ("terminal".to_string(), json!(terminal)),
                (
                    "continuation_pending".to_string(),
                    json!(continuation_pending),
                ),
            ]
            .into_iter()
            .collect(),
        )
    };
    let active = HashSet::from(["activation-live".to_string()]);
    let attempts = fold_active_model_attempts(
        vec![
            state(
                "1",
                "attempt-live",
                "activation-live",
                "queued",
                false,
                false,
            ),
            state(
                "2",
                "attempt-live",
                "activation-live",
                "waiting_final_output",
                false,
                true,
            ),
            state(
                "3",
                "attempt-done",
                "activation-live",
                "completed",
                true,
                false,
            ),
            state(
                "4",
                "attempt-stale",
                "activation-stale",
                "streaming",
                false,
                false,
            ),
        ],
        &active,
    );

    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].get("attempt_id"), Some(&json!("attempt-live")));
    assert_eq!(attempts[0].get("thread_id"), Some(&json!("thread-live")));
    assert_eq!(attempts[0].get("root_turn_id"), Some(&json!("root-live")));
    assert_eq!(
        attempts[0].get("objective_id"),
        Some(&json!("objective-live"))
    );
    assert_eq!(
        attempts[0].get("state"),
        Some(&json!("waiting_final_output"))
    );
    assert_eq!(attempts[0].get("continuation_pending"), Some(&json!(true)));
}

#[test]
fn embedded_dashboard_assets_form_a_self_contained_entrypoint() {
    let index = std::str::from_utf8(DASHBOARD_INDEX).unwrap();
    assert!(index.contains("./assets/app.js"));
    assert!(index.contains("./assets/app.css"));
    assert!(index.contains("<base href=\"/\" />"));
    assert!(!DASHBOARD_APP_JS.is_empty());
    assert!(!DASHBOARD_APP_CSS.is_empty());
    assert!(std::str::from_utf8(DASHBOARD_FAVICON)
        .unwrap()
        .contains("<svg"));
}

#[test]
fn dashboard_asset_urls_follow_bytes_and_preserve_deployment_prefix() {
    let first = dashboard_asset_url("app.css", b"first stylesheet");
    assert_eq!(first, dashboard_asset_url("app.css", b"first stylesheet"));
    assert_ne!(first, dashboard_asset_url("app.css", b"changed stylesheet"));
    assert_ne!(first, dashboard_asset_url("app.js", b"first stylesheet"));
    let index = dashboard_index_html("/console/");
    assert!(index.contains("<base href=\"/console/\">"));
    assert!(index.contains(&dashboard_asset_url("app.css", DASHBOARD_APP_CSS)));
    assert!(index.contains(&dashboard_asset_url("app.js", DASHBOARD_APP_JS)));
    assert!(!index.contains("href=\"./assets/app.css\""));
    assert!(!index.contains("src=\"./assets/app.js\""));
}

#[test]
fn dashboard_base_path_is_normalized_and_injected_into_embedded_html() {
    assert_eq!(normalize_dashboard_base_path("").unwrap(), "/");
    assert_eq!(
        normalize_dashboard_base_path("/console").unwrap(),
        "/console/"
    );
    assert_eq!(
        normalize_dashboard_base_path("/internal//console///").unwrap(),
        "/internal/console/"
    );
    assert!(normalize_dashboard_base_path("console").is_err());
    assert!(normalize_dashboard_base_path("/console/../admin").is_err());
    assert!(normalize_dashboard_base_path("/console/\"bad").is_err());

    let cloud_index = dashboard_index_html("/console/");
    assert!(cloud_index.contains("<base href=\"/console/\">"));
    assert!(cloud_index.contains("./assets/app.js"));
}

#[tokio::test]
async fn dashboard_fallback_serves_spa_routes_but_never_masks_missing_api() {
    let route = handle_dashboard_fallback(
        "/contexts/context-a/threads/thread-b"
            .parse::<Uri>()
            .unwrap(),
    )
    .await;
    assert_eq!(route.status(), StatusCode::OK);
    assert_eq!(
        route.headers().get(header::CONTENT_TYPE).unwrap(),
        "text/html; charset=utf-8"
    );

    let missing_api = handle_dashboard_fallback("/api/not-real".parse::<Uri>().unwrap()).await;
    assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
}

#[test]
fn dashboard_auth_requires_bearer_header() {
    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, "Bearer correct".parse().unwrap());
    assert!(token_is_authorized(Some("correct"), &headers));
    assert!(!token_is_authorized(Some("correct"), &HeaderMap::new()));
    let mut wrong = HeaderMap::new();
    wrong.insert(header::AUTHORIZATION, "Bearer wrong".parse().unwrap());
    assert!(!token_is_authorized(Some("correct"), &wrong));
}

#[test]
fn url_token_query_detection_catches_api_and_ws_credentials() {
    assert!(request_has_url_token_query(
        &"/api/admin/overview?token=abc".parse().unwrap()
    ));
    assert!(request_has_url_token_query(
        &"/ws?session_id=s1&TOKEN=abc".parse().unwrap()
    ));
    assert!(!request_has_url_token_query(
        &"/ws?session_id=s1&ticket=abc".parse().unwrap()
    ));
    assert!(!request_has_url_token_query(
        &"/api/admin/overview".parse().unwrap()
    ));
}

#[test]
fn auth_ticket_store_is_single_use_and_purpose_bound() {
    let store = AuthTicketStore::default();
    let ticket = store.issue(AuthTicketPurpose::Ws, true, None).unwrap();
    assert!(store
        .consume(&ticket, AuthTicketPurpose::Resource)
        .is_none());
    // Consuming with the wrong purpose still burned the ticket.
    assert!(store.consume(&ticket, AuthTicketPurpose::Ws).is_none());

    let ticket2 = store.issue(AuthTicketPurpose::Ws, false, None).unwrap();
    let issued = store.consume(&ticket2, AuthTicketPurpose::Ws).unwrap();
    assert!(!issued.is_operator);
    // Replay must fail.
    assert!(store.consume(&ticket2, AuthTicketPurpose::Ws).is_none());
}

#[tokio::test]
async fn ready_probe_reflects_shutdown_and_issue_auth_ticket_requires_header() {
    let (_db, state, _runtime) = test_state().await;
    #[cfg(feature = "remote-store")]
    let ready = handle_ready(State(Arc::clone(&state)), None).await;
    #[cfg(not(feature = "remote-store"))]
    let ready = handle_ready(State(Arc::clone(&state))).await;
    assert_eq!(ready.status(), StatusCode::OK);

    state.shutting_down.store(true, Ordering::Release);
    #[cfg(feature = "remote-store")]
    let draining = handle_ready(State(Arc::clone(&state)), None).await;
    #[cfg(not(feature = "remote-store"))]
    let draining = handle_ready(State(Arc::clone(&state))).await;
    assert_eq!(draining.status(), StatusCode::SERVICE_UNAVAILABLE);

    let protected = Arc::new(AppState {
        runtime: state.runtime.clone(),
        sdk: MorphzSdk::new(state.runtime.clone()),
        broadcast_tx: state.broadcast_tx.clone(),
        auth_token: Some("op-secret".into()),
        gateway_token: None,
        default_agent_id: state.default_agent_id.clone(),
        default_context_id: state.default_context_id.clone(),
        identity: state.identity.clone(),
        core_config_path: state.core_config_path.clone(),
        managed_config_path: state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let unauth = handle_issue_auth_ticket(
        State(Arc::clone(&protected)),
        HeaderMap::new(),
        axum::body::Bytes::new(),
    )
    .await;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, "Bearer op-secret".parse().unwrap());
    let ok = handle_issue_auth_ticket(
        State(Arc::clone(&protected)),
        headers,
        axum::body::Bytes::from_static(br#"{"purpose":"ws"}"#),
    )
    .await;
    assert_eq!(ok.status(), StatusCode::OK);
    let body = axum::body::to_bytes(ok.into_body(), 1024 * 64)
        .await
        .unwrap();
    let parsed: Value = serde_json::from_slice(&body).unwrap();
    let ticket = parsed["ticket"].as_str().unwrap();
    assert!(protected
        .auth_tickets
        .consume(ticket, AuthTicketPurpose::Ws)
        .is_some());
}

#[tokio::test]
async fn list_objectives_is_bounded_and_returns_created_objective() {
    let (_db, state, runtime) = test_state().await;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-obj".into(),
            title: "Objective Agent".into(),
            root_context_id: "context-obj".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-obj".into(),
            agent_id: "agent-obj".into(),
            title: "Objective Context".into(),
        })
        .await
        .unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-obj".into(),
            agent_id: "agent-obj".into(),
            context_id: "context-obj".into(),
            parent_session_id: None,
            title: "Objective Session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let created = handle_create_objective(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateObjectiveRequest {
            id: Some("obj-list-1".into()),
            coordinator_session_id: session.id().into(),
            delivery_session_id: None,
            parent_objective_id: None,
            stated_objective: "Ship Campaign C cleanly".into(),
            token_budget: None,
            model_selection: crate::model_selection::ModelSelection::default(),
            harness: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);

    let listed = handle_list_objectives(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(ListObjectivesQuery {
            context_id: Some("context-obj".into()),
            session_id: None,
            include_terminal: true,
            cursor: None,
            limit: Some(10),
            metadata_only: Some(true),
        }),
    )
    .await;
    assert_eq!(listed.status(), StatusCode::OK);
    let body = axum::body::to_bytes(listed.into_body(), 1024 * 128)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&body).unwrap();
    let objectives = payload["objectives"].as_array().unwrap();
    assert_eq!(objectives.len(), 1);
    assert_eq!(objectives[0]["stated_objective"], "Ship Campaign C cleanly");
    assert_eq!(payload["has_more"], false);
}

#[tokio::test]
async fn trajectory_http_endpoints_export_verify_commit_and_derive_episode() {
    let (_db, state, runtime) = test_state().await;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-traj".into(),
            title: "Trajectory Agent".into(),
            root_context_id: "context-traj".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-traj".into(),
            agent_id: "agent-traj".into(),
            title: "Trajectory Context".into(),
        })
        .await
        .unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-traj".into(),
            agent_id: "agent-traj".into(),
            context_id: "context-traj".into(),
            parent_session_id: None,
            title: "Trajectory Session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    // 1. Seed a Context state transaction + agent decision event, then commit verifier & reward via HTTP
    let state_commit = Event::new(
        "evt-traj-state-1".into(),
        "Runtime".into(),
        "context_state".into(),
        "chat/context_tx_committed".into(),
        serde_json::from_value(json!({
            "context_id": "context-traj",
            "session_id": session.id(),
            "version": 1,
            "context_revision": 1
        }))
        .unwrap(),
    );
    runtime.publish(state_commit).await.unwrap();
    let evidence = Event::new(
        "evt-traj-evidence-1".into(),
        "Model".into(),
        "agent_call".into(),
        "chat/agent_call".into(),
        serde_json::from_value(json!({
            "context_id": "context-traj",
            "session_id": session.id(),
            "context_snapshot_version": 1,
            "text": "Done",
            "status": "ok"
        }))
        .unwrap(),
    );
    runtime.publish(evidence).await.unwrap();

    let verifier_resp = trajectories_http::commit_verifier_result(
        State(Arc::clone(&state)),
        Path("context-traj".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "session_id": session.id(),
                "verifier": "cargo-test",
                "verifier_version": "1.0.0",
                "checked_property": "unit_tests_pass",
                "evidence_refs": ["evt-traj-evidence-1"],
                "status": "pass",
                "output": {"passed": 10},
                "producer": "ci-runner"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(verifier_resp.status(), StatusCode::CREATED);
    let verifier_bytes = axum::body::to_bytes(verifier_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let verifier_json: Value = serde_json::from_slice(&verifier_bytes).unwrap();
    let verifier_event_id = verifier_json["event"]["id"].as_str().unwrap().to_string();

    let reward_resp = trajectories_http::commit_reward_record(
        State(Arc::clone(&state)),
        Path("context-traj".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "session_id": session.id(),
                "policy": "verifiable-pass",
                "policy_version": "1.0.0",
                "sources": [verifier_event_id],
                "scope": "context",
                "attribution_target": "context-traj",
                "signal_type": "scalar",
                "value": 1.0,
                "aggregation": "final",
                "producer": "ci-runner",
                "timing": "online"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(reward_resp.status(), StatusCode::CREATED);

    // 2. Export trajectory bundle via HTTP
    let export_resp = trajectories_http::export_context_trajectory(
        State(Arc::clone(&state)),
        Path("context-traj".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "profiles": ["AT-Core", "AT-Evaluation", "AT-Training"],
                "include_payloads": true,
                "include_user_content": false,
                "rights": {
                    "training": true
                }
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(export_resp.status(), StatusCode::OK);
    let bundle_bytes = axum::body::to_bytes(export_resp.into_body(), 1024 * 512)
        .await
        .unwrap();
    let bundle: crate::trajectory::AgentTrajectoryBundle =
        serde_json::from_slice(&bundle_bytes).unwrap();
    assert_eq!(bundle.scope.context_id, "context-traj");
    assert_eq!(bundle.verifier_results.len(), 1);
    assert_eq!(bundle.reward_records.len(), 1);

    // 3. Verify trajectory bundle via HTTP
    let verify_resp = trajectories_http::verify_trajectory(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Json(bundle.clone()),
    )
    .await;
    assert_eq!(verify_resp.status(), StatusCode::OK);
    let verify_bytes = axum::body::to_bytes(verify_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let report: Value = serde_json::from_slice(&verify_bytes).unwrap();
    assert_eq!(report["valid"], true);

    // 4. Derive and verify training episode via HTTP
    let derive_resp = trajectories_http::derive_training_episode(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Json(bundle),
    )
    .await;
    assert_eq!(derive_resp.status(), StatusCode::OK);
    let episode_bytes = axum::body::to_bytes(derive_resp.into_body(), 1024 * 512)
        .await
        .unwrap();
    let episode: crate::trajectory::TrainingEpisode =
        serde_json::from_slice(&episode_bytes).unwrap();
    assert_eq!(episode.reward_refs.len(), 1);

    let verify_ep_resp = trajectories_http::verify_training_episode(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Json(episode),
    )
    .await;
    assert_eq!(verify_ep_resp.status(), StatusCode::OK);
    let ep_report_bytes = axum::body::to_bytes(verify_ep_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let ep_report: Value = serde_json::from_slice(&ep_report_bytes).unwrap();
    assert_eq!(ep_report["valid"], true);

    // 5. Verify HTTP response strictly respects actual serialized max_bytes & cursor continuation.
    // A budget smaller than a single event + envelope must fail explicitly (400), never over-return.
    let too_small_resp = trajectories_http::export_context_trajectory(
        State(Arc::clone(&state)),
        Path("context-traj".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "max_events": 100,
                "max_bytes": 1_500,
                "profiles": ["AT-Core"],
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(too_small_resp.status(), StatusCode::BAD_REQUEST);

    let budget = 3_200usize;
    let mut collected_ids = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        pages += 1;
        let page_resp = trajectories_http::export_context_trajectory(
            State(Arc::clone(&state)),
            Path("context-traj".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "max_events": 100,
                    "max_bytes": budget,
                    "cursor": cursor,
                    "profiles": ["AT-Core"],
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(page_resp.status(), StatusCode::OK);
        let page_bytes = axum::body::to_bytes(page_resp.into_body(), 1024 * 512)
            .await
            .unwrap();
        assert!(
            page_bytes.len() <= budget,
            "HTTP trajectory response ({} bytes) exceeded max_bytes budget ({budget})",
            page_bytes.len()
        );
        let page_bundle: crate::trajectory::AgentTrajectoryBundle =
            serde_json::from_slice(&page_bytes).unwrap();
        assert!(page_bundle.verify().valid);
        collected_ids.extend(
            page_bundle
                .nodes
                .iter()
                .map(|node| node.source_event_id.clone()),
        );
        if !page_bundle.completeness.has_more {
            assert!(page_bundle.completeness.next_cursor.is_none());
            break;
        }
        assert_eq!(page_bundle.completeness.status, "partial");
        cursor = page_bundle.completeness.next_cursor;
        assert!(cursor.is_some());
    }
    assert!(
        pages >= 2,
        "tight max_bytes must split across multiple HTTP pages"
    );
    assert!(collected_ids.contains(&"evt-traj-state-1".to_string()));
    assert!(collected_ids.contains(&"evt-traj-evidence-1".to_string()));
}

#[tokio::test]
async fn trajectory_commit_rejects_missing_context_and_cross_context_session_or_objective() {
    let (_db, state, runtime) = test_state().await;
    for (agent_id, context_id, session_id) in [
        ("agent-scope-a", "context-scope-a", "session-scope-a"),
        ("agent-scope-b", "context-scope-b", "session-scope-b"),
    ] {
        runtime
            .ensure_agent(NewAgent {
                id: agent_id.into(),
                title: agent_id.into(),
                root_context_id: context_id.into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: context_id.into(),
                agent_id: agent_id.into(),
                title: context_id.into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_session(NewSession {
                id: session_id.into(),
                agent_id: agent_id.into(),
                context_id: context_id.into(),
                parent_session_id: None,
                title: session_id.into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    runtime
        .create_objective(crate::memory::NewObjective {
            id: "objective-scope-b".to_string(),
            agent_id: "agent-scope-b".to_string(),
            context_id: "context-scope-b".to_string(),
            coordinator_session_id: "session-scope-b".to_string(),
            delivery_session_id: "session-scope-b".to_string(),
            parent_objective_id: None,
            source_event_id: "evt-scope-b-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "Belongs strictly to Context B".to_string(),
            model_alias: None,
            reasoning_effort: None,
            token_budget: None,
        })
        .await
        .unwrap();

    // 1. Verifier result with empty evidence_refs against a non-existent Context must be 404.
    let missing_ctx_resp = trajectories_http::commit_verifier_result(
        State(Arc::clone(&state)),
        Path("context-does-not-exist".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "verifier": "cargo-test",
                "verifier_version": "1.0.0",
                "checked_property": "empty_evidence",
                "evidence_refs": [],
                "status": "pass",
                "output": {"ok": true},
                "producer": "ci-runner"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(missing_ctx_resp.status(), StatusCode::NOT_FOUND);
    let ghost_export = trajectories_http::export_context_trajectory(
        State(Arc::clone(&state)),
        Path("context-does-not-exist".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "profiles": ["AT-Core", "AT-Evaluation"]
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(ghost_export.status(), StatusCode::OK);
    let ghost_bytes = axum::body::to_bytes(ghost_export.into_body(), 1024 * 64)
        .await
        .unwrap();
    let ghost_bundle: crate::trajectory::AgentTrajectoryBundle =
        serde_json::from_slice(&ghost_bytes).unwrap();
    assert!(ghost_bundle.nodes.is_empty());
    assert!(ghost_bundle.verifier_results.is_empty());

    // 2. Context A verifier result linked to Context B's Session must be 400.
    let cross_session_resp = trajectories_http::commit_verifier_result(
        State(Arc::clone(&state)),
        Path("context-scope-a".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "session_id": "session-scope-b",
                "verifier": "cargo-test",
                "verifier_version": "1.0.0",
                "checked_property": "cross_session",
                "evidence_refs": [],
                "status": "pass",
                "output": {"ok": true},
                "producer": "ci-runner"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(cross_session_resp.status(), StatusCode::BAD_REQUEST);

    // 3. Context A verifier result linked to Context B's Objective must be 400.
    let cross_objective_resp = trajectories_http::commit_verifier_result(
        State(Arc::clone(&state)),
        Path("context-scope-a".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "objective_id": "objective-scope-b",
                "verifier": "cargo-test",
                "verifier_version": "1.0.0",
                "checked_property": "cross_objective",
                "evidence_refs": [],
                "status": "pass",
                "output": {"ok": true},
                "producer": "ci-runner"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(cross_objective_resp.status(), StatusCode::BAD_REQUEST);

    // 4. Same scope checks apply to Reward Record commits (missing Context -> 404, cross-Context -> 400).
    let valid_verifier_resp = trajectories_http::commit_verifier_result(
        State(Arc::clone(&state)),
        Path("context-scope-a".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "session_id": "session-scope-a",
                "verifier": "cargo-test",
                "verifier_version": "1.0.0",
                "checked_property": "valid_scope",
                "evidence_refs": [],
                "status": "pass",
                "output": {"ok": true},
                "producer": "ci-runner"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(valid_verifier_resp.status(), StatusCode::CREATED);
    let valid_verifier_bytes = axum::body::to_bytes(valid_verifier_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let valid_verifier_json: Value = serde_json::from_slice(&valid_verifier_bytes).unwrap();
    let verifier_id = valid_verifier_json["event"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let missing_reward_ctx = trajectories_http::commit_reward_record(
        State(Arc::clone(&state)),
        Path("context-does-not-exist".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "policy": "verifiable-pass",
                "policy_version": "1.0.0",
                "sources": [],
                "scope": "context",
                "attribution_target": "context-does-not-exist",
                "signal_type": "scalar",
                "value": 1.0,
                "aggregation": "final",
                "producer": "ci-runner",
                "timing": "online"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(missing_reward_ctx.status(), StatusCode::NOT_FOUND);

    let cross_reward_session = trajectories_http::commit_reward_record(
        State(Arc::clone(&state)),
        Path("context-scope-a".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "session_id": "session-scope-b",
                "policy": "verifiable-pass",
                "policy_version": "1.0.0",
                "sources": [verifier_id.clone()],
                "scope": "context",
                "attribution_target": "context-scope-a",
                "signal_type": "scalar",
                "value": 1.0,
                "aggregation": "final",
                "producer": "ci-runner",
                "timing": "online"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(cross_reward_session.status(), StatusCode::BAD_REQUEST);

    let cross_reward_objective = trajectories_http::commit_reward_record(
        State(Arc::clone(&state)),
        Path("context-scope-a".into()),
        HeaderMap::new(),
        Json(
            serde_json::from_value(json!({
                "objective_id": "objective-scope-b",
                "policy": "verifiable-pass",
                "policy_version": "1.0.0",
                "sources": [verifier_id],
                "scope": "context",
                "attribution_target": "context-scope-a",
                "signal_type": "scalar",
                "value": 1.0,
                "aggregation": "final",
                "producer": "ci-runner",
                "timing": "online"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(cross_reward_objective.status(), StatusCode::BAD_REQUEST);
}

#[test]
fn external_principal_ids_accept_provider_native_opaque_values() {
    assert!(validate_principal_id("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat").is_ok());
    assert!(validate_principal_id("github/user+release=bot%2F1").is_ok());
    assert!(validate_principal_id(" principal").is_err());
    assert!(validate_principal_id("principal\nforged").is_err());
}

#[tokio::test]
async fn custom_control_plane_and_self_identity_require_real_ingress_authority() {
    let temp = tempfile::TempDir::new().unwrap();
    let (default_state, runtime) =
        test_state_at_with_workers(&temp.path().join("custom-http.db"), false).await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".into()),
        gateway_token: Some("gateway-secret".into()),
        default_agent_id: "agent-test".into(),
        default_context_id: "context-test".into(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-site".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let original_sessions = runtime.list_sessions(true).await.unwrap();
    let original_agents = runtime.list_agents(true).await.unwrap();
    let mut forged = HeaderMap::new();
    forged.insert("x-morphz-principal", "rom-human".parse().unwrap());
    assert_eq!(
        handle_ensure_self_principal(
            State(state.clone()),
            forged,
            Query(AuthQuery::default()),
            axum::body::Bytes::new()
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        handle_ensure_self_principal(
            State(state.clone()),
            gateway_headers(None),
            Query(AuthQuery::default()),
            axum::body::Bytes::new()
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        handle_ensure_self_principal(
            State(state.clone()),
            gateway_headers(Some("rom-human")),
            Query(AuthQuery::default()),
            axum::body::Bytes::from_static(b"{\"principal_id\":\"forged\"}")
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    for _ in 0..2 {
        let response = handle_ensure_self_principal(
            State(state.clone()),
            gateway_headers(Some("rom-human")),
            Query(AuthQuery::default()),
            axum::body::Bytes::new(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            json!({"principal_id":"rom-human"})
        );
    }
    assert_eq!(
        runtime.list_sessions(true).await.unwrap(),
        original_sessions,
        "Self registration must not manufacture a conversation"
    );
    assert_eq!(
        runtime.list_agents(true).await.unwrap(),
        original_agents,
        "Self registration must not manufacture an Agent"
    );
    runtime
        .create_agent_bundle(
            NewAgent {
                id: "agent-test".into(),
                title: "Custom HTTP test".into(),
                root_context_id: "context-test".into(),
            },
            NewCognitiveContext {
                id: "context-test".into(),
                agent_id: "agent-test".into(),
                title: "Context".into(),
            },
            NewSession {
                id: "session-rom-http".into(),
                agent_id: "agent-test".into(),
                context_id: "context-test".into(),
                parent_session_id: None,
                title: "Session".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let command = crate::context::PutCustomCommand {
        command_id: "rom-http-create".into(),
        expected_revision: 0,
        key: crate::context::CustomKey {
            agent_id: "agent-test".into(),
            namespace: "example.human".into(),
            principal_scope: Some("rom-human".into()),
        },
        schema_tag: "example/v1".into(),
        body_sexpr: "(preferences (call-me Alice))".into(),
        authoring_state_sexpr: None,
        enabled: true,
    };
    let query = || CustomQuery {
        cursor: None,
        limit: None,
        revision: None,
        principal_scope: Some("rom-human".into()),
    };
    let path = || Path(("agent-test".into(), "example.human".into()));
    assert_eq!(
        handle_put_custom(
            State(state.clone()),
            path(),
            gateway_headers(Some("rom-human")),
            Query(query()),
            Json(command.clone())
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED,
        "Gateway identity is not operator configuration authority"
    );
    assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
    let mut bad = command.clone();
    bad.key.principal_scope = None;
    assert_eq!(
        handle_put_custom(
            State(state.clone()),
            path(),
            dashboard_headers(),
            Query(query()),
            Json(bad)
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    for duplicate in [false, true] {
        let response = handle_put_custom(
            State(state.clone()),
            path(),
            dashboard_headers(),
            Query(query()),
            Json(command.clone()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 16384)
            .await
            .unwrap();
        let response: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(response["duplicate"], json!(duplicate));
        assert_eq!(response["record"]["revision"], 1);
    }
    let mut conflict = command.clone();
    conflict.command_id = "rom-http-stale".into();
    assert_eq!(
        handle_put_custom(
            State(state.clone()),
            path(),
            dashboard_headers(),
            Query(query()),
            Json(conflict)
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        handle_get_custom(
            State(state.clone()),
            path(),
            gateway_headers(Some("rom-human")),
            Query(query())
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    let response = handle_list_custom(
        State(state.clone()),
        Path("agent-test".into()),
        dashboard_headers(),
        Query(CustomQuery {
            cursor: None,
            limit: None,
            revision: None,
            principal_scope: None,
        }),
    )
    .await;
    let bytes = axum::body::to_bytes(response.into_body(), 16384)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        json!({"entries":[],"has_more":false,"next_cursor":null})
    );
}

#[tokio::test]
async fn custom_admin_http_routes_enforce_receipts_and_operator_scope() {
    let temp = tempfile::TempDir::new().unwrap();
    let (mut state, runtime) =
        test_state_at_with_workers(&temp.path().join("custom-aliases.db"), false).await;
    let state_mut = Arc::get_mut(&mut state).unwrap();
    state_mut.auth_token = Some("dashboard-secret".into());
    state_mut.gateway_token = Some("gateway-secret".into());
    state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-test".into(),
            title: "Custom admin".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    state
        .sdk
        .ensure_authenticated_principal(PrincipalAssertion {
            principal_id: "custom-human".into(),
            provider_id: "test-ingress".into(),
            assurance: "test".into(),
            display_name: None,
        })
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let app = custom_operator_routes().with_state(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for (label, principal_scope) in [("scoped", Some("custom-human")), ("public", None)] {
        let command = crate::context::PutCustomCommand {
            command_id: format!("custom-admin-{label}"),
            expected_revision: 0,
            key: crate::context::CustomKey {
                agent_id: "agent-test".into(),
                namespace: "example.profile".into(),
                principal_scope: principal_scope.map(str::to_owned),
            },
            schema_tag: "example/v1".into(),
            body_sexpr: "(profile (name Echo))".into(),
            authoring_state_sexpr: Some("(editor (retained INACTIVE_ONLY))".into()),
            enabled: true,
        };
        let query = principal_scope
            .map(|scope| format!("?principal_scope={scope}"))
            .unwrap_or_default();
        let entry_url =
            format!("{base_url}/api/admin/agents/agent-test/custom/example.profile{query}");
        let list_url = format!("{base_url}/api/admin/agents/agent-test/custom{query}");
        let thread_url = format!("{base_url}/api/admin/threads/missing-thread/custom");
        for legacy_url in [
            format!("{base_url}/api/agents/agent-test/custom{query}"),
            format!("{base_url}/api/agents/agent-test/rom{query}"),
            format!("{base_url}/api/threads/missing-thread/custom"),
        ] {
            let response = client
                .get(legacy_url)
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 404);
        }
        let response = client
            .put(&entry_url)
            .bearer_auth("gateway-secret")
            .header("x-morphz-principal", "custom-human")
            .json(&command)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 401);
        for url in [&entry_url, &list_url, &thread_url] {
            let response = client
                .get(url)
                .bearer_auth("gateway-secret")
                .header("x-morphz-principal", "custom-human")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 401);
        }
        assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
        let mut mismatched = command.clone();
        mismatched.key.namespace = "different.namespace".into();
        let response = client
            .put(&entry_url)
            .bearer_auth("dashboard-secret")
            .json(&mismatched)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 400);
        assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
        let mut committed: Option<Value> = None;
        for duplicate in [false, true] {
            let response = client
                .put(&entry_url)
                .bearer_auth("dashboard-secret")
                .json(&command)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let response: Value = response.json().await.unwrap();
            assert_eq!(response["duplicate"], duplicate);
            assert_eq!(response["record"]["revision"], 1);
            assert_eq!(response["receipt"]["actor_authority_id"], "http-operator");
            if let Some(previous) = &committed {
                assert_eq!(response["record"], previous["record"]);
                assert_eq!(response["receipt"], previous["receipt"]);
            } else {
                committed = Some(response);
            }
        }
        let committed = committed.unwrap();
        let response = client
            .get(&entry_url)
            .bearer_auth("dashboard-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.json::<Value>().await.unwrap(), committed["record"]);
        let mut stale = command.clone();
        stale.command_id = format!("stale-{label}");
        let response = client
            .put(&entry_url)
            .bearer_auth("dashboard-secret")
            .json(&stale)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 409);
        let conflict: Value = response.json().await.unwrap();
        assert_eq!(conflict["status"], "conflict");
        assert_eq!(conflict["current"], committed["record"]);
        let response = client
            .get(&list_url)
            .bearer_auth("dashboard-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let listed: Value = response.json().await.unwrap();
        let summary: crate::context::CustomSummary =
            serde_json::from_value(committed["record"].clone()).unwrap();
        assert_eq!(listed["entries"], json!([summary]));
        assert_eq!(listed["has_more"], false);
        assert!(listed["next_cursor"].is_null());
        assert!(
            !listed.to_string().contains("canonical_sexpr")
                && !listed.to_string().contains("canonical_authoring_state")
        );

        let mut changed = command.clone();
        changed.command_id = format!("custom-history-{label}");
        changed.expected_revision = 1;
        changed.body_sexpr = "(profile (name Nora))".into();
        changed.authoring_state_sexpr = Some("(editor (retained CHANGED_INACTIVE_ONLY))".into());
        changed.enabled = false;
        let response = client
            .put(&entry_url)
            .bearer_auth("dashboard-secret")
            .json(&changed)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let changed: Value = response.json().await.unwrap();
        assert_eq!(changed["record"]["revision"], 2);
        assert_eq!(changed["record"]["enabled"], false);
        let history_path = |revision: &str| {
            let separator = if query.is_empty() { '?' } else { '&' };
            format!("{entry_url}{separator}revision={revision}")
        };
        let response = client
            .get(history_path("1"))
            .bearer_auth("gateway-secret")
            .header("x-morphz-principal", "custom-human")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 401);
        for (revision, expected) in [("1", &committed["record"]), ("2", &changed["record"])] {
            let response = client
                .get(history_path(revision))
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(response.json::<Value>().await.unwrap(), *expected);
        }
        for revision in ["0", "3", "18446744073709551615"] {
            let response = client
                .get(history_path(revision))
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 404);
        }
        for revision in ["-1", "not-a-revision"] {
            let response = client
                .get(history_path(revision))
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 400);
        }
        let response = client
            .put(&entry_url)
            .bearer_auth("dashboard-secret")
            .json(&command)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let replay: Value = response.json().await.unwrap();
        assert_eq!(replay["duplicate"], true);
        assert_eq!(replay["record"], committed["record"]);
        assert_eq!(replay["receipt"], committed["receipt"]);
        let response = client
            .get(&entry_url)
            .bearer_auth("dashboard-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.json::<Value>().await.unwrap(), changed["record"]);
    }
    let response = client
        .get(format!(
            "{base_url}/api/admin/agents/agent-test/custom?principal_scope=someone-else"
        ))
        .bearer_auth("dashboard-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"entries":[],"has_more":false,"next_cursor":null})
    );
    let response = client
        .get(format!(
            "{base_url}/api/admin/threads/missing-thread/custom"
        ))
        .bearer_auth("dashboard-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 404);
    let missing: Value = response.json().await.unwrap();
    assert_eq!(missing["error"]["code"], "not_found");
    assert_eq!(
        missing["error"]["message"],
        "Thread Custom has not been bound"
    );
    server.abort();
}

#[tokio::test]
async fn custom_admin_routes_preserve_tokenless_operator_semantics() {
    let temp = tempfile::TempDir::new().unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for gateway_mode in [false, true] {
        let (mut state, _runtime) = test_state_at_with_workers(
            &temp
                .path()
                .join(format!("custom-tokenless-{gateway_mode}.db")),
            false,
        )
        .await;
        if gateway_mode {
            let state_mut = Arc::get_mut(&mut state).unwrap();
            state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
            state_mut.gateway_token = Some("gateway-secret".into());
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let app = custom_operator_routes().with_state(state);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut request = client.get(format!("{base_url}/api/admin/agents/agent-test/custom"));
        if gateway_mode {
            request = request
                .bearer_auth("gateway-secret")
                .header("x-morphz-principal", "custom-human");
        }
        let response = request.send().await.unwrap();
        assert_eq!(
            response.status().as_u16(),
            if gateway_mode { 401 } else { 200 },
            "tokenless local default access must not become gateway operator authority"
        );
        server.abort();
    }
}

#[tokio::test]
async fn rejected_gateway_preconditions_do_not_leave_new_blank_context() {
    let (_database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-site".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    let response = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("principal-web-test")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
                model_alias: Some("unknown-model-must-not-preempt-identity".into()),
                reasoning_effort: Some(ReasoningEffort::Max),
            }),
            id: Some("gateway-provider-conflict-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Rejected".to_string()),
            mount: Some(ContextMountRequest::NewBlankContext {
                context_id: Some("gateway-provider-conflict-context".to_string()),
                context_title: Some("Must not remain".to_string()),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();

    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(runtime
        .get_context("gateway-provider-conflict-context")
        .await
        .unwrap()
        .is_none());
    assert!(runtime
        .get_session("gateway-provider-conflict-session")
        .await
        .unwrap()
        .is_none());

    let parent = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-parent-owner")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gateway-owned-parent".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Owned parent".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(parent.status(), StatusCode::CREATED);

    let foreign_child = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-foreign-child")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
                model_alias: Some("unknown-model-must-not-preempt-parent-auth".into()),
                reasoning_effort: Some(ReasoningEffort::Max),
            }),
            id: Some("gateway-foreign-child".to_string()),
            agent_id: None,
            parent_session_id: Some("gateway-owned-parent".to_string()),
            title: Some("Rejected child".to_string()),
            mount: Some(ContextMountRequest::NewBlankContext {
                context_id: Some("gateway-foreign-child-context".to_string()),
                context_title: Some("Must not remain".to_string()),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(foreign_child.status(), StatusCode::FORBIDDEN);
    assert!(runtime
        .get_context("gateway-foreign-child-context")
        .await
        .unwrap()
        .is_none());
    assert!(runtime
        .get_session("gateway-foreign-child")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn session_initial_evaluation_validates_before_mount_and_preserves_later_choices() {
    let (_database, state, runtime) = test_state().await;
    let capability = handle_get_inference(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(capability.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(capability.into_body(), 65536)
        .await
        .unwrap();
    let capability: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(capability["initial_session_evaluation"], true);
    let request = |id: &str, model: &str| CreateSessionRequest {
        id: Some(id.into()),
        agent_id: None,
        parent_session_id: None,
        title: Some("TEST initial evaluation".into()),
        mount: Some(ContextMountRequest::NewBlankContext {
            context_id: Some(format!("{id}-context")),
            context_title: Some("TEST initial evaluation".into()),
        }),
        initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
            model_alias: Some(model.into()),
            reasoning_effort: Some(ReasoningEffort::Max),
        }),
        context_sharing: None,
    };
    let invalid = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(request("initial-invalid", "unknown-fixture-model")),
    )
    .await
    .into_response();
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert!(runtime
        .get_session("initial-invalid")
        .await
        .unwrap()
        .is_none());
    assert!(runtime
        .get_context("initial-invalid-context")
        .await
        .unwrap()
        .is_none());
    let created = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(request("initial-valid", "fixture-model")),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(created.into_body(), 65536)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["model_alias"], "fixture-model");
    assert_eq!(body["reasoning_effort"], "max");
    assert!(runtime
        .verify_session_principal("initial-valid", "principal-web-test")
        .await
        .unwrap());
    runtime
        .update_session(
            "initial-valid",
            SessionUpdate {
                model_alias: Some(None),
                reasoning_effort: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let retry = handle_create_session(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(request("initial-valid", "fixture-model")),
    )
    .await
    .into_response();
    assert_eq!(retry.status(), StatusCode::CONFLICT);
    let actual = runtime.get_session("initial-valid").await.unwrap().unwrap();
    assert_eq!(actual.model_alias, None);
    assert_eq!(actual.reasoning_effort, None);
}

#[tokio::test]
async fn catalog_mutations_rename_and_archive_without_erasing_context_history() {
    let (_database, state, runtime) = test_state().await;
    let create_context = handle_create_context(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateContextRequest {
            id: Some("context-catalog-test".to_string()),
            agent_id: Some("agent-test".to_string()),
            title: Some("Before".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(create_context.status(), StatusCode::CREATED);

    let create_session = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("session-catalog-test".to_string()),
            agent_id: Some("agent-test".to_string()),
            parent_session_id: None,
            title: Some("Catalog Session".to_string()),
            mount: Some(ContextMountRequest::ExistingContext {
                context_id: "context-catalog-test".to_string(),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create_session.status(), StatusCode::CREATED);

    let rename = handle_update_context(
        State(Arc::clone(&state)),
        Path("context-catalog-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextRequest {
            title: Some("After".to_string()),
            status: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(rename.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_context("context-catalog-test")
            .await
            .unwrap()
            .unwrap()
            .title,
        "After"
    );

    let archive = handle_update_context(
        State(Arc::clone(&state)),
        Path("context-catalog-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextRequest {
            title: None,
            status: Some(SessionStatus::Archived),
        }),
    )
    .await
    .into_response();
    assert_eq!(archive.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_context("context-catalog-test")
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::Archived
    );
    assert_eq!(
        runtime
            .get_session("session-catalog-test")
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::Archived
    );

    let archive_root = handle_update_context(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextRequest {
            title: None,
            status: Some(SessionStatus::Archived),
        }),
    )
    .await
    .into_response();
    assert_eq!(archive_root.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn trusted_gateway_requires_principal_and_fences_cross_identity_sessions() {
    let (_database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-site".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    assert!(!websocket_may_subscribe_globally(
        &state,
        &gateway_headers(Some("site-user-1")),
    ));
    let mut operator_headers = HeaderMap::new();
    operator_headers.insert(
        header::AUTHORIZATION,
        "Bearer dashboard-secret".parse().unwrap(),
    );
    assert!(websocket_may_subscribe_globally(&state, &operator_headers));
    let unauthorized = handle_status(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let body = axum::body::to_bytes(unauthorized.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");

    let gateway_overview = handle_get_runtime_overview(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(RuntimeOverviewHttpQuery {
            include_archived: false,
            context_limit: Some(10),
            sessions_per_context: Some(4),
            context_id: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(gateway_overview.status(), StatusCode::UNAUTHORIZED);

    let gateway_status = handle_status(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(gateway_status.status(), StatusCode::UNAUTHORIZED);

    let gateway_inference = handle_get_inference(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(gateway_inference.status(), StatusCode::UNAUTHORIZED);

    let gateway_agents = handle_list_agents(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(SessionListQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(gateway_agents.status(), StatusCode::UNAUTHORIZED);

    let operator_overview = handle_get_runtime_overview(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(RuntimeOverviewHttpQuery {
            include_archived: false,
            context_limit: Some(10),
            sessions_per_context: Some(4),
            context_id: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_overview.status(), StatusCode::OK);

    let gateway_secrets = handle_list_managed_secrets(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(SecretCatalogHttpQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(gateway_secrets.status(), StatusCode::UNAUTHORIZED);

    let missing_principal = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(None),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gateway-missing-principal".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: None,
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(missing_principal.status(), StatusCode::UNAUTHORIZED);

    let created = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gateway-session-a".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("A".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);

    let own = handle_get_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(own.status(), StatusCode::OK);

    let service_member = handle_bind_session_principal(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("morphz-service")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(service_member.status(), StatusCode::OK);

    // A gateway participant can verify exact Thread provenance without
    // gaining the Operator-only aggregate, and a different Principal
    // cannot read it through a guessed Thread ID.
    {
        use crate::memory::sqlite::SqliteStore;
        use crate::memory::{NewThread, ThreadKind};
        let session = runtime
            .get_session("gateway-session-a")
            .await
            .unwrap()
            .unwrap();
        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "gateway-provenance-thread".into(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some("site-user-1".into()),
                root_turn_id: "gateway-provenance-root".into(),
                kind: ThreadKind::Execution,
                executor_kind: "plan_infer".into(),
                executor_id: Some("plan-test".into()),
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        for (headers, expected) in [
            (gateway_headers(Some("site-user-1")), StatusCode::OK),
            (gateway_headers(Some("morphz-service")), StatusCode::OK),
            (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
            (dashboard_headers(), StatusCode::OK),
            (HeaderMap::new(), StatusCode::UNAUTHORIZED),
        ] {
            let response = handle_get_session_thread(
                State(Arc::clone(&state)),
                Path((session.id.clone(), "gateway-provenance-thread".into())),
                headers,
                Query(AuthQuery::default()),
            )
            .await;
            assert_eq!(response.status(), expected);
            if expected == StatusCode::OK {
                let body = axum::body::to_bytes(response.into_body(), 16_384)
                    .await
                    .unwrap();
                let value: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(
                    value["snapshot"]["thread"]["root_turn_id"],
                    "gateway-provenance-root"
                );
                assert_eq!(
                    value["snapshot"]["thread"]["initiating_principal_id"],
                    "site-user-1"
                );
                assert_eq!(value["snapshot"]["thread"]["executor_id"], "plan-test");
                assert_eq!(
                    value["snapshot"]["thread"]["supervision"],
                    json!({"parent_thread_id": null})
                );
                let mut fields = value["snapshot"]["thread"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(String::as_str)
                    .collect::<Vec<_>>();
                fields.sort_unstable();
                assert_eq!(
                    fields,
                    [
                        "agent_id",
                        "context_id",
                        "executor_id",
                        "executor_kind",
                        "id",
                        "initiating_principal_id",
                        "revision",
                        "root_turn_id",
                        "session_id",
                        "supervision"
                    ]
                );
            }
        }
    }

    let objective_created = handle_create_objective(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
        Json(CreateObjectiveRequest {
            model_selection: Default::default(),
            id: Some("gateway-objective-a".to_string()),
            coordinator_session_id: "gateway-session-a".to_string(),
            delivery_session_id: None,
            parent_objective_id: None,
            stated_objective: "gateway owned objective".to_string(),
            token_budget: None,
            harness: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(objective_created.status(), StatusCode::CREATED);
    let objective = runtime
        .get_objective("gateway-objective-a")
        .await
        .unwrap()
        .unwrap();
    for mut untrusted in [HeaderMap::new(), gateway_headers(Some("site-user-1"))] {
        // Preserve the real owner's assertion but remove or invalidate
        // the service credential. Neither may reach the object read.
        untrusted.remove(header::AUTHORIZATION);
        for credential in [None, Some("Bearer incorrect-service")] {
            let mut headers = untrusted.clone();
            if let Some(value) = credential {
                headers.insert(header::AUTHORIZATION, value.parse().unwrap());
            }
            let denied = handle_read_objective(
                State(Arc::clone(&state)),
                Path("gateway-objective-a".into()),
                headers,
                Query(AuthQuery::default()),
            )
            .await;
            assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        }
    }
    for (headers, status) in [
        (gateway_headers(Some("site-user-1")), StatusCode::OK),
        (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
        (operator_headers.clone(), StatusCode::OK),
    ] {
        let observed = handle_read_objective(
            State(Arc::clone(&state)),
            Path("gateway-objective-a".into()),
            headers,
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(observed.status(), status);
    }
    let foreign_objective_edit = handle_edit_objective(
        State(Arc::clone(&state)),
        Path("gateway-objective-a".to_string()),
        gateway_headers(Some("site-user-2")),
        Query(AuthQuery::default()),
        Json(EditObjectiveRequest {
            expected_revision: objective.revision,
            stated_objective: "stolen objective".to_string(),
        }),
    )
    .await
    .into_response();
    assert_eq!(foreign_objective_edit.status(), StatusCode::FORBIDDEN);

    let foreign = handle_get_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("site-user-2")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(foreign.status(), StatusCode::FORBIDDEN);
    let body = axum::body::to_bytes(foreign.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error"]["code"], "forbidden");

    let foreign_send = handle_send_message(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("site-user-2")),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "I am user 1".to_string(),
            client_message_id: Some("forged-identity-message".to_string()),
            attachments: Vec::new(),
            staged_attachment_ids: Vec::new(),
            references: Vec::new(),
            harness: None,
            dispatch_mode: None,
            model_alias: None,
            reasoning_effort: None,
            target_id: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(foreign_send.status(), StatusCode::FORBIDDEN);

    let external_principal = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gateway-session-wechat".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("WeChat".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(external_principal.status(), StatusCode::CREATED);

    let cross_session_thread = handle_get_session_thread(
        State(Arc::clone(&state)),
        Path((
            "gateway-session-wechat".into(),
            "gateway-provenance-thread".into(),
        )),
        gateway_headers(Some("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat")),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(cross_session_thread.status(), StatusCode::NOT_FOUND);

    // The Dashboard Operator sees the complete catalog through its
    // administrative authorization. It must not need to impersonate or be
    // added as a participant in either trusted-gateway Session.
    let operator_sessions = handle_list_sessions(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(SessionListQuery {
            include_archived: true,
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_sessions.status(), StatusCode::OK);
    let body = axum::body::to_bytes(operator_sessions.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let operator_session_ids = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|session| session["id"].as_str())
        .collect::<HashSet<_>>();
    assert!(operator_session_ids.contains("gateway-session-a"));
    assert!(operator_session_ids.contains("gateway-session-wechat"));

    let gateway_sessions = handle_list_sessions(
        State(Arc::clone(&state)),
        gateway_headers(Some("site-user-1")),
        Query(SessionListQuery {
            include_archived: true,
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(gateway_sessions.status(), StatusCode::OK);
    let body = axum::body::to_bytes(gateway_sessions.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let gateway_session_ids = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|session| session["id"].as_str())
        .collect::<HashSet<_>>();
    assert!(gateway_session_ids.contains("gateway-session-a"));
    assert!(!gateway_session_ids.contains("gateway-session-wechat"));

    let principal_search = handle_search_operator_principals(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(PrincipalDirectoryQuery {
            query: "site-user".to_string(),
            cursor: None,
            limit: Some(20),
        }),
    )
    .await
    .into_response();
    assert_eq!(principal_search.status(), StatusCode::OK);
    let body = axum::body::to_bytes(principal_search.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["principal"]["id"] == "site-user-1"));

    let external_principal_search = handle_search_operator_principals(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(PrincipalDirectoryQuery {
            query: "wechat".to_string(),
            cursor: None,
            limit: Some(20),
        }),
    )
    .await
    .into_response();
    assert_eq!(external_principal_search.status(), StatusCode::OK);
    let body = axum::body::to_bytes(external_principal_search.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| { entry["principal"]["id"] == "o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat" }));

    let status_response = handle_status(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(status_response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(status_response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["identity_mode"], "trusted-gateway");
    assert_eq!(body["identity_provider_id"], "morphz-site");

    let observed_sessions = handle_list_operator_principal_sessions(
        State(Arc::clone(&state)),
        Path("site-user-1".to_string()),
        dashboard_headers(),
        Query(OperatorPrincipalSessionsQuery {
            include_archived: true,
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(observed_sessions.status(), StatusCode::OK);

    let operator_read = handle_get_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery {
            session_id: None,
            principal_id: Some("site-user-1".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_read.status(), StatusCode::OK);

    // Listing a foreign/ delegated Session as Operator must also allow
    // reading it without silently adding the default Principal to it.
    let bindings_before = runtime
        .list_session_principals("gateway-session-a")
        .await
        .unwrap();
    runtime
        .publish(Event::new(
            "operator-read-progress".to_string(),
            "test".to_string(),
            "test".to_string(),
            "chat/progress".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!("context-test")),
                ("session_id".to_string(), json!("gateway-session-a")),
                ("text".to_string(), json!("Child task is running")),
            ]),
        ))
        .await
        .unwrap();
    runtime
        .publish(Event::new(
            "operator-other-session".to_string(),
            "test".to_string(),
            "test".to_string(),
            "chat/progress".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!("context-test")),
                ("session_id".to_string(), json!("gateway-session-wechat")),
                ("text".to_string(), json!("Another session")),
            ]),
        ))
        .await
        .unwrap();
    for (headers, principal_id, expected) in [
        (dashboard_headers(), None, StatusCode::OK),
        (gateway_headers(Some("site-user-1")), None, StatusCode::OK),
        (
            gateway_headers(Some("site-user-2")),
            None,
            StatusCode::FORBIDDEN,
        ),
        (
            dashboard_headers(),
            Some("site-user-2".to_string()),
            StatusCode::FORBIDDEN,
        ),
        (HeaderMap::new(), None, StatusCode::UNAUTHORIZED),
    ] {
        let response = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            headers.clone(),
            Query(EventQuery {
                principal_id: principal_id.clone(),
                conversation_only: true,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert!(body["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["id"] == "operator-read-progress"));
        }
        let timeline = handle_get_session_timeline(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            headers.clone(),
            Query(SessionTimelineHttpQuery {
                principal_id: principal_id.clone(),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(timeline.status(), expected);
        let exact = handle_get_session_event(
            State(Arc::clone(&state)),
            Path((
                "gateway-session-a".to_string(),
                "operator-read-progress".to_string(),
            )),
            headers,
            Query(AuthQuery {
                principal_id,
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(exact.status(), expected);
        if expected == StatusCode::OK {
            let body = axum::body::to_bytes(exact.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["event"]["id"], "operator-read-progress");
        }
    }
    for event_id in ["operator-other-session", "missing-event"] {
        let response = handle_get_session_event(
            State(Arc::clone(&state)),
            Path(("gateway-session-a".to_string(), event_id.to_string())),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    let operator_session = handle_get_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(operator_session.status(), StatusCode::OK);
    // A read-only connection identity must not turn operator visibility
    // into membership, nor disclose another participant's identity.
    for (headers, expected) in [
        (gateway_headers(Some("site-user-1")), StatusCode::OK),
        (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
        (dashboard_headers(), StatusCode::FORBIDDEN),
        (HeaderMap::new(), StatusCode::UNAUTHORIZED),
    ] {
        let response = handle_get_session_principal(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            headers,
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            let body = axum::body::to_bytes(response.into_body(), 16_384)
                .await
                .unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["principal_id"], "site-user-1");
            assert_eq!(value["session_id"], "gateway-session-a");
        }
    }
    for (headers, expected) in [
        (gateway_headers(Some("site-user-1")), StatusCode::NOT_FOUND),
        (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
        (dashboard_headers(), StatusCode::FORBIDDEN),
        (HeaderMap::new(), StatusCode::UNAUTHORIZED),
    ] {
        let path = ("gateway-session-a".to_string(), "missing-root".to_string());
        let read = handle_session_turn_thread(
            State(Arc::clone(&state)),
            Path(path.clone()),
            headers.clone(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(read.status(), expected);
        let write = handle_cancel_session_turn_thread(
            State(Arc::clone(&state)),
            Path(path),
            headers,
            Query(AuthQuery::default()),
            Json(CancelSessionTurnRequest {
                expected_revision: 1,
            }),
        )
        .await
        .into_response();
        assert_eq!(write.status(), expected);
    }
    let projection = handle_get_session_context(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(projection.status(), StatusCode::OK);
    let missing = handle_get_session_events(
        State(Arc::clone(&state)),
        Path("nonexistent-session".to_string()),
        dashboard_headers(),
        Query(EventQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::to_value(
            runtime
                .list_session_principals("gateway-session-a")
                .await
                .unwrap()
        )
        .unwrap(),
        serde_json::to_value(bindings_before).unwrap()
    );
    assert!(state
        .sdk
        .authorize_session(
            &state.sdk.default_principal().principal_id,
            "gateway-session-a"
        )
        .await
        .is_err());

    // Participant policy presets live on `PATCH /api/sessions/:id/policy`
    // and use explicit `"inherit"` instead of nullable permission_mode.
    assert!(
        serde_json::from_value::<UpdateSessionRequest>(json!({
            "permission_mode": "request_approval"
        }))
        .is_err(),
        "regular session update must reject policy fields"
    );
    for (principal, patch, expected_status, expected_mode) in [
        (
            "site-user-1",
            json!({"permission_mode":"request_approval"}),
            StatusCode::OK,
            Some(crate::permission::PermissionMode::RequestApproval),
        ),
        (
            "site-user-2",
            json!({"permission_mode":"inherit"}),
            StatusCode::FORBIDDEN,
            Some(crate::permission::PermissionMode::RequestApproval),
        ),
        (
            "site-user-1",
            json!({"permission_mode":"inherit"}),
            StatusCode::OK,
            None,
        ),
        (
            "site-user-1",
            json!({"permission_mode":"inherit"}),
            StatusCode::OK,
            None,
        ),
        (
            "site-user-1",
            json!({"permission_mode":"custom"}),
            StatusCode::BAD_REQUEST,
            None,
        ),
    ] {
        let response = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path("gateway-session-a".into()),
            gateway_headers(Some(principal)),
            Query(AuthQuery::default()),
            Json(serde_json::from_value(patch).unwrap()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), expected_status);
        assert_eq!(
            runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap()
                .permission_mode,
            expected_mode
        );
    }
    let rename_response = handle_update_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".into()),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            title: Some("Main".into()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(rename_response.status(), StatusCode::OK);

    // A Dashboard Operator may change the Session's Evaluation model as
    // control-plane policy without impersonating its participant.
    let operator_model_update = handle_update_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            title: None,
            status: None,
            model_alias: Some("fixture-model".to_string()),
            reasoning_effort: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_model_update.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session("gateway-session-a")
            .await
            .unwrap()
            .unwrap()
            .model_alias
            .as_deref(),
        Some("fixture-model")
    );
    let refreshed_sessions = handle_list_operator_principal_sessions(
        State(Arc::clone(&state)),
        Path("site-user-1".to_string()),
        dashboard_headers(),
        Query(OperatorPrincipalSessionsQuery {
            include_archived: true,
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(refreshed_sessions.status(), StatusCode::OK);
    let body = axum::body::to_bytes(refreshed_sessions.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let refreshed = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["id"] == "gateway-session-a")
        .unwrap();
    assert_eq!(refreshed["model_alias"], "fixture-model");

    // Session context sharing on `PATCH /api/sessions/:id/policy` may be
    // updated by the Operator or the Session's owning Principal, while
    // non-owning Principals remain rejected with 403 Forbidden.
    let operator_sharing_update = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            context_sharing: Some(crate::memory::SessionContextSharing::Isolated),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_sharing_update.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session("gateway-session-a")
            .await
            .unwrap()
            .unwrap()
            .context_sharing,
        crate::memory::SessionContextSharing::Isolated
    );
    let foreign_sharing_update = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("site-user-2")),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            context_sharing: Some(crate::memory::SessionContextSharing::Shared),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(foreign_sharing_update.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        runtime
            .get_session("gateway-session-a")
            .await
            .unwrap()
            .unwrap()
            .context_sharing,
        crate::memory::SessionContextSharing::Isolated
    );
    let owner_sharing_update = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        gateway_headers(Some("site-user-1")),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            context_sharing: Some(crate::memory::SessionContextSharing::Shared),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(owner_sharing_update.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session("gateway-session-a")
            .await
            .unwrap()
            .unwrap()
            .context_sharing,
        crate::memory::SessionContextSharing::Shared
    );

    // The exception is intentionally narrow: participant-owned metadata
    // remains read-only to the observing Operator.
    let operator_title_update = handle_update_session(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            title: Some("Operator must not rewrite this".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_title_update.status(), StatusCode::FORBIDDEN);

    // Observation scope is intentionally ignored by write endpoints. An
    // Operator may inspect a Principal's Session, but may not send a
    // message while impersonating that Principal.
    let operator_impersonated_send = handle_send_message(
        State(Arc::clone(&state)),
        Path("gateway-session-a".to_string()),
        dashboard_headers(),
        Query(AuthQuery {
            session_id: None,
            principal_id: Some("site-user-1".to_string()),
            ..Default::default()
        }),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "operator must not impersonate".to_string(),
            client_message_id: Some("operator-impersonation-message".to_string()),
            attachments: Vec::new(),
            staged_attachment_ids: Vec::new(),
            references: Vec::new(),
            harness: None,
            dispatch_mode: None,
            model_alias: None,
            reasoning_effort: None,
            target_id: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(operator_impersonated_send.status(), StatusCode::FORBIDDEN);

    let operator = handle_create_session(
        State(state),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("dashboard-session-in-trusted-mode".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Dashboard".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(operator.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn trusted_gateway_can_explicitly_claim_legacy_session_mapping() {
    let (_database, default_state, runtime) = test_state().await;
    runtime
        .create_session(NewSession {
            id: "legacy-site-session".to_string(),
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            parent_session_id: None,
            title: "Legacy".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-site".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    let claim = handle_bind_session_principal(
        State(Arc::clone(&state)),
        Path("legacy-site-session".to_string()),
        gateway_headers(Some("site-user-9")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(claim.status(), StatusCode::OK);

    let read = handle_get_session(
        State(state),
        Path("legacy-site-session".to_string()),
        gateway_headers(Some("site-user-9")),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(read.status(), StatusCode::OK);
}

#[tokio::test]
async fn session_io_stream_recovers_in_place_after_broadcast_lag() {
    let database = TempSqliteDb::new().unwrap();
    let (base_state, runtime) = test_state_at_with_workers(database.path(), false).await;
    let (broadcast_tx, _) = broadcast::channel(2);
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "TEST lag recovery".into(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "TEST lag recovery".into(),
        })
        .await
        .unwrap();
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: broadcast_tx.clone(),
        auth_token: base_state.auth_token.clone(),
        gateway_token: base_state.gateway_token.clone(),
        default_agent_id: base_state.default_agent_id.clone(),
        default_context_id: base_state.default_context_id.clone(),
        identity: base_state.identity.clone(),
        core_config_path: base_state.core_config_path.clone(),
        managed_config_path: base_state.managed_config_path.clone(),
        auth_tickets: base_state.auth_tickets.clone(),
        shutting_down: base_state.shutting_down.clone(),
    });
    let session = runtime
        .ensure_session(NewSession {
            id: "lag-recovery-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Lag Recovery".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let input = serde_json::json!({
        "io_version": "1",
        "client_message_id": "lag-msg",
        "message": {
            "format": { "id": "morphz.chat", "version": "1" },
            "content": { "encoding": "utf8", "value": "hello" }
        }
    });
    let request = crate::session_io::Request::parse(
        input.to_string().as_bytes(),
        &crate::session_io::Limits::default(),
    )
    .unwrap();
    let receipt = session
        .send_io_as_principal(request, &runtime.identity().principal_id)
        .await
        .unwrap();

    let mut bus = runtime.subscribe("*", 64);
    let forwarder = tokio::spawn(async move {
        while let Some(ev) = bus.recv().await {
            let _ = broadcast_tx.send(ev);
        }
    });

    let response = session_io_http::stream(
        State(state.clone()),
        Path(session.id().into()),
        HeaderMap::new(),
        Query(serde_json::from_value(json!({"lane": "main"})).unwrap()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    let mut received = String::new();
    let mut read_until = async |needle: &str, buf: &mut String| {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !buf.contains(needle) {
                let bytes = body
                    .next()
                    .await
                    .expect("SSE stream must remain open across broadcast lag")
                    .unwrap();
                buf.push_str(&String::from_utf8_lossy(&bytes));
            }
        })
        .await
        .unwrap_or_else(|_| panic!("SSE missing {needle}: {buf}"));
    };
    read_until("input.accepted", &mut received).await;

    let make_stream = |id: &str, stream: serde_json::Value| {
        Event::new(
            id.into(),
            "TEST".into(),
            "runtime_model".into(),
            "runtime/model_stream".into(),
            serde_json::from_value(json!({
                "context_id": runtime.identity().context_id,
                "session_id": session.id(),
                "thread_id": "thread-lag",
                "thread_generation": 1,
                "root_turn_id": receipt.id,
                "activation_id": "act-lag",
                "model_attempt_id": "attempt-lag",
                "publication_key": "pub-lag",
                "model_output_visibility": "public",
                "stream": stream,
            }))
            .unwrap(),
        )
    };

    runtime
        .publish(make_stream("ev-started", json!({"kind": "started"})))
        .await
        .unwrap();
    read_until("output.started", &mut received).await;

    // Publish 6 rapid deltas without polling `body` and while letting `forwarder`
    // overflow capacity=2 on the SSE receiver so `live.recv()` hits `Lagged`.
    for i in 0..6 {
        runtime
            .publish(make_stream(
                &format!("ev-delta-{i}"),
                json!({"kind": "text_delta", "text": format!("[{i}]")}),
            ))
            .await
            .unwrap();
    }
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    // The stream must recover in-place with an authoritative `output.started`
    // snapshot containing all missed deltas and never emit `stream.reset`.
    read_until("[5]", &mut received).await;
    assert!(
        !received.contains("stream.reset"),
        "expected in-place snapshot recovery without stream.reset: {received}"
    );

    // Subsequent deltas continue streaming live on the same SSE connection.
    runtime
        .publish(make_stream(
            "ev-delta-tail",
            json!({"kind": "text_delta", "text": "[tail]"}),
        ))
        .await
        .unwrap();
    read_until("[tail]", &mut received).await;
    forwarder.abort();
}

#[tokio::test]
async fn trusted_gateway_delegated_operator_allows_session_io_permission_mode_for_asserted_principal(
) {
    let (_database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    let created = handle_create_session(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-principal")),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gw-delegated-io".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Delegated IO".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);

    let make_body = |msg_id: &str| {
        Body::from(
            json!({
                "io_version": "1",
                "client_message_id": msg_id,
                "message": {
                    "format": { "id": "morphz.chat", "version": "1" },
                    "content": { "encoding": "utf8", "value": "hello with permission_mode" }
                },
                "activation": {
                    "mode": "evaluate",
                    "dispatch_mode": "parallel",
                    "permission_mode": "auto_review"
                }
            })
            .to_string(),
        )
    };

    // 1. Missing X-Morphz-Operator-Token -> 403 Forbidden
    let missing_op = session_io_http::send(
        State(Arc::clone(&state)),
        Path("gw-delegated-io".to_string()),
        gateway_headers(Some("owner-principal")),
        make_body("msg-missing-op"),
    )
    .await;
    assert_eq!(missing_op.status(), StatusCode::FORBIDDEN);

    // 2. Wrong X-Morphz-Operator-Token -> 403 Forbidden
    let mut wrong_headers = gateway_headers(Some("owner-principal"));
    wrong_headers.insert("x-morphz-operator-token", "wrong-secret".parse().unwrap());
    let wrong_op = session_io_http::send(
        State(Arc::clone(&state)),
        Path("gw-delegated-io".to_string()),
        wrong_headers,
        make_body("msg-wrong-op"),
    )
    .await;
    assert_eq!(wrong_op.status(), StatusCode::FORBIDDEN);

    // 3. Invalid gateway Bearer + valid X-Morphz-Operator-Token -> 401 Unauthorized
    let mut bad_bearer = HeaderMap::new();
    bad_bearer.insert(
        header::AUTHORIZATION,
        "Bearer wrong-gateway".parse().unwrap(),
    );
    bad_bearer.insert("x-morphz-principal", "owner-principal".parse().unwrap());
    bad_bearer.insert(
        "x-morphz-operator-token",
        "dashboard-secret".parse().unwrap(),
    );
    let bad_bearer_resp = session_io_http::send(
        State(Arc::clone(&state)),
        Path("gw-delegated-io".to_string()),
        bad_bearer,
        make_body("msg-bad-bearer"),
    )
    .await;
    assert_eq!(bad_bearer_resp.status(), StatusCode::UNAUTHORIZED);

    // 4. Valid gateway Bearer + asserted principal + X-Morphz-Operator-Token -> 200 OK
    //    and request_principal remains owner-principal (never downgraded to principal-default).
    let mut delegated_headers = gateway_headers(Some("owner-principal"));
    delegated_headers.insert(
        "x-morphz-operator-token",
        "dashboard-secret".parse().unwrap(),
    );
    let ok_resp = session_io_http::send(
        State(Arc::clone(&state)),
        Path("gw-delegated-io".to_string()),
        delegated_headers,
        make_body("msg-ok-op"),
    )
    .await;
    assert_eq!(ok_resp.status(), StatusCode::OK);
    let ok_bytes = axum::body::to_bytes(ok_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let receipt: Value = serde_json::from_slice(&ok_bytes).unwrap();
    assert_eq!(receipt["accepted"], true);

    let event_id = receipt["event_id"].as_str().unwrap();
    let events = runtime
        .query_events(crate::memory::QueryFilter {
            session_id: Some("gw-delegated-io".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let event = events
        .iter()
        .find(|ev| ev.id == event_id)
        .expect("accepted event stored");
    assert_eq!(event.payload["principal_id"], "owner-principal");
    let bindings = runtime
        .list_session_principals("gw-delegated-io")
        .await
        .unwrap();
    assert!(bindings.iter().any(|b| b.principal_id == "owner-principal"));
    assert!(
        !bindings
            .iter()
            .any(|b| b.principal_id == "principal-default"),
        "delegated operator header must not bind principal-default"
    );
}

#[tokio::test]
async fn patch_session_authorizes_principal_before_reading_missing_session_or_model_validation() {
    let (_database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("operator-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    // 1. Valid gateway bearer token + missing principal header + reasoning_effort
    // targeting a nonexistent session MUST return UNAUTHORIZED (401), never 404.
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        "Bearer gateway-secret".parse().unwrap(),
    );
    let response = handle_update_session(
        State(Arc::clone(&state)),
        Path("nonexistent-session-probe".to_string()),
        headers,
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            reasoning_effort: Some("low".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(
        response.status(),
        StatusCode::UNAUTHORIZED,
        "handle_update_session must require principal before probing session existence"
    );

    // 2. Foreign principal targeting an existing session owned by another principal
    // MUST return FORBIDDEN (403) before validating reasoning_effort against the session's model.
    runtime
        .ensure_agent(NewAgent {
            id: "agent-test".into(),
            title: "Test".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    let owned = state
        .sdk
        .create_session(
            PrincipalAssertion {
                principal_id: "owner-principal".into(),
                provider_id: "morphz-host".into(),
                assurance: "gateway".into(),
                display_name: None,
            },
            NewSession {
                id: "owned-session-auth-order".to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "Owned".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    let mut foreign_headers = HeaderMap::new();
    foreign_headers.insert(
        header::AUTHORIZATION,
        "Bearer gateway-secret".parse().unwrap(),
    );
    foreign_headers.insert("x-morphz-principal", "foreign-principal".parse().unwrap());
    let foreign_response = handle_update_session(
        State(Arc::clone(&state)),
        Path(owned.id.clone()),
        foreign_headers,
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            reasoning_effort: Some("xhigh".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(
        foreign_response.status(),
        StatusCode::FORBIDDEN,
        "foreign principal must receive 403 before model/reasoning validation"
    );
}

#[tokio::test]
async fn ws_security_guards_enforce_read_scope_revocation_and_constant_time_tokens() {
    let (database, default_state, runtime) = test_state().await;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-test".into(),
            title: "Test".into(),
            root_context_id: "context-test".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-test".into(),
            agent_id: "agent-test".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("operator-secret-123".to_string()),
        gateway_token: Some("gateway-secret-456".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    // Constant-time token checks accept exact tokens and reject prefix/length mismatches.
    let mut ok_headers = HeaderMap::new();
    ok_headers.insert(
        header::AUTHORIZATION,
        "Bearer operator-secret-123".parse().unwrap(),
    );
    assert!(token_is_authorized(
        Some("operator-secret-123"),
        &ok_headers
    ));
    assert!(!token_is_authorized(
        Some("operator-secret-12"),
        &ok_headers
    ));
    assert!(!token_is_authorized(
        Some("operator-secret-124"),
        &ok_headers
    ));

    // Non-lane ReadScope with a bound principal enforces live revocation on unbind.
    let session = state
        .sdk
        .create_session(
            PrincipalAssertion {
                principal_id: "ws-member".into(),
                provider_id: "morphz-host".into(),
                assurance: "gateway".into(),
                display_name: None,
            },
            NewSession {
                id: "ws-revoke-session".to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "WS Revoke".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    let scope =
        session_lanes_http::ReadScope::new(&session.id, Some("ws-member".to_string()), None)
            .unwrap();
    assert!(
        scope.authorized(&state).await.is_ok(),
        "bound principal must be authorized on non-lane WS ReadScope"
    );
    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", database.path().display()))
        .await
        .unwrap();
    sqlx::query(
        "UPDATE session_principal_bindings SET unbound_at = '2099-01-01T00:00:00Z' WHERE session_id = ? AND principal_id = ?",
    )
    .bind(&session.id)
    .bind("ws-member")
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;
    assert!(
        scope.authorized(&state).await.is_err(),
        "unbound principal must fail authorization on non-lane WS ReadScope"
    );
}

#[tokio::test]
async fn update_inference_does_not_persist_managed_config_when_runtime_rejects_change() {
    let (_database, default_state, runtime) = test_state().await;
    let temp = tempfile::tempdir().unwrap();
    let managed_path = temp.path().join("managed.toml");
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: None,
        gateway_token: None,
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig::default(),
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: Some(managed_path.clone()),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    // Use a nonexistent model? No, test_state's FakeClient rejects set_model on unknown model,
    // or test invalid prompt_token_limit on a non-configured model.
    // Even simpler: pass reasoning_effort = None with an unconfigured model only if catalog allows;
    // here we check that if managed.toml did not exist before a rejected update, it still does not exist.
    let response = handle_update_inference(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("not-a-real-model".to_string()),
            reasoning_effort: None,
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(
        !managed_path.exists(),
        "failed inference update must not write managed.toml"
    );
}

#[tokio::test]
async fn principal_policy_and_lease_revoke_endpoints_enforce_delegated_operator_and_isolation() {
    async fn read_json(res: axum::response::Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }
    let (_database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    // 1. Gateway caller WITHOUT X-Morphz-Operator-Token cannot PATCH /api/principal/policy
    let denied = handle_update_principal_policy(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Json(UpdatePrincipalPolicyRequest {
            agent_id: None,
            permission_mode: Some(SessionPermissionModePatch::FullAccess),
            sandbox_mode: None,
            expected_revision: Some(0),
            revoke_principal_leases: false,
        }),
    )
    .await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    // 2. Owner WITH delegated operator token updates policy -> 200 rev 1
    let mut op_headers = gateway_headers(Some("owner-p"));
    op_headers.insert(
        "x-morphz-operator-token",
        "dashboard-secret".parse().unwrap(),
    );
    let custom_rejected = handle_update_principal_policy(
        State(Arc::clone(&state)),
        op_headers.clone(),
        Json(UpdatePrincipalPolicyRequest {
            agent_id: None,
            permission_mode: Some(SessionPermissionModePatch::Custom),
            sandbox_mode: None,
            expected_revision: Some(0),
            revoke_principal_leases: false,
        }),
    )
    .await;
    assert_eq!(custom_rejected.status(), StatusCode::BAD_REQUEST);

    let updated = handle_update_principal_policy(
        State(Arc::clone(&state)),
        op_headers.clone(),
        Json(UpdatePrincipalPolicyRequest {
            agent_id: None,
            permission_mode: Some(SessionPermissionModePatch::FullAccess),
            sandbox_mode: None,
            expected_revision: Some(0),
            revoke_principal_leases: false,
        }),
    )
    .await;
    assert_eq!(updated.status(), StatusCode::OK);
    let updated_json = read_json(updated).await;
    assert_eq!(updated_json["revision"], 1);
    assert_eq!(updated_json["permission_mode"], "full_access");
    assert_eq!(updated_json["effective_permission_mode"], "full_access");

    // 3. Stale CAS revision -> 409 Conflict
    let conflict = handle_update_principal_policy(
        State(Arc::clone(&state)),
        op_headers,
        Json(UpdatePrincipalPolicyRequest {
            agent_id: None,
            permission_mode: Some(SessionPermissionModePatch::RequestApproval),
            sandbox_mode: None,
            expected_revision: Some(0),
            revoke_principal_leases: false,
        }),
    )
    .await;
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    // 4. GET reflects owner's FullAccess while another principal remains RequestApproval
    let owner_get = handle_get_principal_policy(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Query(PrincipalPolicyQuery::default()),
    )
    .await;
    assert_eq!(owner_get.status(), StatusCode::OK);
    let owner_json = read_json(owner_get).await;
    assert_eq!(owner_json["effective_permission_mode"], "full_access");

    let other_get = handle_get_principal_policy(
        State(Arc::clone(&state)),
        gateway_headers(Some("collab-p")),
        Query(PrincipalPolicyQuery::default()),
    )
    .await;
    assert_eq!(other_get.status(), StatusCode::OK);
    let other_json = read_json(other_get).await;
    assert_eq!(other_json["effective_permission_mode"], "auto_review");
    assert_ne!(other_json["effective_permission_mode"], "full_access");
    assert_eq!(other_json["revision"], 0);

    // 5. Revoke principal leases endpoint returns cleanly and isolates caller
    let revoke = handle_revoke_principal_capability_leases(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Json(RevokePrincipalCapabilityLeasesRequest {
            agent_id: None,
            reason: Some("test_revoke".to_string()),
        }),
    )
    .await;
    assert_eq!(revoke.status(), StatusCode::OK);
    let revoke_json = read_json(revoke).await;
    assert_eq!(revoke_json["principal_id"], "owner-p");
    assert_eq!(revoke_json["revoked_count"], 0);
}

#[tokio::test]
async fn principal_capability_leases_endpoints_list_paginate_and_revoke_with_isolation() {
    async fn read_json(res: axum::response::Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }
    use crate::memory::{CapabilityLeaseScope, CapabilityLeaseStore, NewCapabilityLease};

    let (database, default_state, runtime) = test_state().await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let store = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let default_agent = state.runtime.default_agent_id().to_string();

    // Verify SQLite EXPLAIN QUERY PLAN uses our composite principal+scope+scope_id indexes
    for active_only in [false, true] {
        let query = crate::memory::RuntimeInventoryQuery {
            kind: crate::memory::RuntimeInventoryKind::Leases,
            principal_id: "owner-p".into(),
            context_id: None,
            thread_id: None,
            target_id: None,
            scope: Some(CapabilityLeaseScope::Principal),
            scope_id: Some(default_agent.clone()),
            active_only,
            cursor: None,
            limit: 20,
        };
        let explain = crate::memory::inventory::inventory_query!(sqlx::Sqlite, &query).unwrap();
        let plan_sql = explain.sql().to_string();
        assert!(
            plan_sql.contains("scope_id="),
            "expected scope_id predicate in {plan_sql}"
        );
        let explain_sql = format!("EXPLAIN QUERY PLAN {plan_sql}");
        let plan_rows = sqlx::query(&explain_sql)
            .bind("owner-p")
            .bind("principal")
            .bind(&default_agent);
        let rows = if active_only {
            plan_rows
                .bind("2026-12-20T00:00:00Z")
                .bind(21i64)
                .bind(21i64)
                .fetch_all(store.pool())
                .await
                .unwrap()
        } else {
            plan_rows
                .bind(21i64)
                .bind(21i64)
                .fetch_all(store.pool())
                .await
                .unwrap()
        };
        let details = rows
            .iter()
            .map(|row| sqlx::Row::get::<String, _>(row, "detail"))
            .collect::<Vec<_>>()
            .join(" | ");
        let expected_idx = if active_only {
            "idx_inventory_leases_principal_scope_status_activity"
        } else {
            "idx_inventory_leases_principal_scope_activity"
        };
        assert!(
            details.contains(expected_idx),
            "expected {expected_idx} in EXPLAIN QUERY PLAN: {details}"
        );
    }

    // Seed FK rows (session, thread) matching capability_leases constraints
    {
        use crate::memory::{
            NewSession, NewThread, SessionDirectoryStore, SessionMountKind, ThreadKind, ThreadStore,
        };
        store
            .create_session(NewSession {
                id: "sess-1".into(),
                agent_id: default_agent.clone(),
                context_id: "context-test".into(),
                parent_session_id: None,
                title: "Principal Lease Test".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "thr-1".into(),
                agent_id: default_agent.clone(),
                context_id: "context-test".into(),
                session_id: "sess-1".into(),
                initiating_principal_id: Some("owner-p".into()),
                root_turn_id: "root-1".into(),
                kind: ThreadKind::Execution,
                executor_kind: "plan_infer".into(),
                executor_id: Some("plan-test".into()),
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }

    // Seed 3 principal leases for owner-p + 1 thread lease for owner-p + 1 principal lease for other-p
    let expires = chrono::Utc::now() + chrono::Duration::hours(2);
    for (id, principal_id, scope, scope_id) in [
        (
            "pl-1",
            "owner-p",
            CapabilityLeaseScope::Principal,
            default_agent.as_str(),
        ),
        (
            "pl-2",
            "owner-p",
            CapabilityLeaseScope::Principal,
            default_agent.as_str(),
        ),
        (
            "pl-3",
            "owner-p",
            CapabilityLeaseScope::Principal,
            default_agent.as_str(),
        ),
        ("tl-1", "owner-p", CapabilityLeaseScope::Thread, "thr-1"),
        (
            "pl-other",
            "other-p",
            CapabilityLeaseScope::Principal,
            default_agent.as_str(),
        ),
    ] {
        store
            .ensure_capability_lease(NewCapabilityLease {
                id: id.into(),
                principal_id: principal_id.into(),
                agent_id: default_agent.clone(),
                scope,
                session_id: "sess-1".into(),
                thread_id: "thr-1".into(),
                scope_id: scope_id.into(),
                target_id: "target-default".into(),
                capabilities: vec!["filesystem.read".into()],
                requested: serde_json::json!({}),
                policy_digest: "digest-1".into(),
                issued_by_approval_id: None,
                expires_at: expires,
            })
            .await
            .unwrap();
    }

    // List page 1 (limit 2) returns only owner-p's principal leases
    let page1 = handle_list_principal_capability_leases(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Query(PrincipalCapabilityLeasesQuery {
            agent_id: None,
            active_only: true,
            cursor: None,
            limit: Some(2),
        }),
    )
    .await;
    assert_eq!(page1.status(), StatusCode::OK);
    let json1 = read_json(page1).await;
    let leases1 = json1["leases"].as_array().unwrap();
    assert_eq!(leases1.len(), 2);
    assert_eq!(json1["has_more"], true);
    let cursor = json1["next_cursor"].as_str().unwrap().to_string();

    let page2 = handle_list_principal_capability_leases(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Query(PrincipalCapabilityLeasesQuery {
            agent_id: None,
            active_only: true,
            cursor: Some(cursor),
            limit: Some(2),
        }),
    )
    .await;
    assert_eq!(page2.status(), StatusCode::OK);
    let json2 = read_json(page2).await;
    let leases2 = json2["leases"].as_array().unwrap();
    assert_eq!(leases2.len(), 1);
    assert_eq!(json2["has_more"], false);

    let mut seen_ids = leases1
        .iter()
        .chain(leases2.iter())
        .map(|l| l["id"].as_str().unwrap().to_string())
        .collect::<Vec<_>>();
    seen_ids.sort();
    assert_eq!(seen_ids, vec!["pl-1", "pl-2", "pl-3"]);

    // Cross-principal DELETE and thread-scoped DELETE must return 404
    let foreign_del = handle_revoke_principal_capability_lease(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Path("pl-other".into()),
        Query(RevokePrincipalCapabilityLeaseQuery {
            expected_revision: 1,
            reason: Some("steal".into()),
        }),
    )
    .await;
    assert_eq!(foreign_del.status(), StatusCode::NOT_FOUND);

    let thread_del = handle_revoke_principal_capability_lease(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Path("tl-1".into()),
        Query(RevokePrincipalCapabilityLeaseQuery {
            expected_revision: 1,
            reason: Some("wrong_scope".into()),
        }),
    )
    .await;
    assert_eq!(thread_del.status(), StatusCode::NOT_FOUND);

    // Owner DELETE succeeds and replays idempotently with same reason
    let del1 = handle_revoke_principal_capability_lease(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Path("pl-1".into()),
        Query(RevokePrincipalCapabilityLeaseQuery {
            expected_revision: 1,
            reason: Some("manual_revoke".into()),
        }),
    )
    .await;
    assert_eq!(del1.status(), StatusCode::OK);
    let del1_json = read_json(del1).await;
    assert_eq!(del1_json["status"], "revoked");
    assert_eq!(del1_json["revision"], 2);

    let del_replay = handle_revoke_principal_capability_lease(
        State(Arc::clone(&state)),
        gateway_headers(Some("owner-p")),
        Path("pl-1".into()),
        Query(RevokePrincipalCapabilityLeaseQuery {
            expected_revision: 1,
            reason: Some("manual_revoke".into()),
        }),
    )
    .await;
    assert_eq!(del_replay.status(), StatusCode::OK);
    let replay_json = read_json(del_replay).await;
    assert_eq!(replay_json["status"], "revoked");
    assert_eq!(replay_json["revision"], 2);
}

#[tokio::test]
async fn delegated_operator_dashboard_uses_owner_principal_with_operator_control_plane() {
    async fn read_json(response: axum::response::Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }
    let db = TempSqliteDb::new().unwrap();
    let (default_state, runtime) = test_state_at_with_workers(db.path(), true).await;
    let owner = "morphz:owner:0123456789abcdef";
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: Some("gateway-secret".to_string()),
        default_agent_id: "agent-test".to_string(),
        default_context_id: "context-test".to_string(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "morphz-host".to_string(),
            service_token_env: "MORPHZ_API_TOKEN".to_string(),
        },
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });

    // Register an execution target owned exclusively by `owner`.
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "owner-dev-target".to_string(),
            owner_principal_id: Some(owner.to_string()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Owner Mac".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("darwin".to_string()),
            workspace_root: Some("/tmp".to_string()),
            capabilities: vec!["read".to_string(), "exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-owner".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let mut delegated_headers = gateway_headers(Some(owner));
    delegated_headers.insert(
        "x-morphz-operator-token",
        "dashboard-secret".parse().unwrap(),
    );

    // 1. Valid delegated operator -> 200 OK with owner's principal_id.
    let status_ok = handle_status(
        State(Arc::clone(&state)),
        delegated_headers.clone(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(status_ok.status(), StatusCode::OK);
    let status_ok_json = read_json(status_ok).await;
    assert_eq!(status_ok_json["principal_id"], owner);
    assert_eq!(status_ok_json["identity_mode"], "trusted-gateway");

    // 2. Missing X-Morphz-Operator-Token -> 401.
    let missing_op = handle_status(
        State(Arc::clone(&state)),
        gateway_headers(Some(owner)),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(missing_op.status(), StatusCode::UNAUTHORIZED);

    // 3. Wrong X-Morphz-Operator-Token -> 401.
    let mut wrong_op_headers = gateway_headers(Some(owner));
    wrong_op_headers.insert("x-morphz-operator-token", "wrong-secret".parse().unwrap());
    let wrong_op = handle_status(
        State(Arc::clone(&state)),
        wrong_op_headers,
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(wrong_op.status(), StatusCode::UNAUTHORIZED);

    // 4. Missing X-Morphz-Principal -> 401.
    let mut missing_principal_headers = gateway_headers(None);
    missing_principal_headers.insert(
        "x-morphz-operator-token",
        "dashboard-secret".parse().unwrap(),
    );
    let missing_principal = handle_status(
        State(Arc::clone(&state)),
        missing_principal_headers,
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(missing_principal.status(), StatusCode::UNAUTHORIZED);

    // 5. Direct operator still reports runtime's default principal.
    let direct_status = handle_status(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(direct_status.status(), StatusCode::OK);
    let direct_json = read_json(direct_status).await;
    assert_eq!(direct_json["principal_id"], runtime.identity().principal_id);

    // 6. Delegated operator POST /api/sessions binds to owner and sees owner's targets,
    //    whereas bare operator (principal-default) does not see owner-dev-target.
    let created = handle_create_session(
        State(Arc::clone(&state)),
        delegated_headers.clone(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("gw-delegated-owner-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Owner Dashboard Session".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::CREATED);
    let bindings = runtime
        .list_session_principals("gw-delegated-owner-session")
        .await
        .unwrap();
    assert!(bindings.iter().any(|b| b.principal_id == owner));

    let owner_targets = handle_get_session_execution_targets(
        State(Arc::clone(&state)),
        Path("gw-delegated-owner-session".to_string()),
        delegated_headers.clone(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(owner_targets.status(), StatusCode::OK);
    let owner_targets_json = read_json(owner_targets).await;
    assert!(owner_targets_json["targets"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == "owner-dev-target"));

    let direct_targets = handle_get_session_execution_targets(
        State(Arc::clone(&state)),
        Path("gw-delegated-owner-session".to_string()),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(direct_targets.status(), StatusCode::OK);
    let direct_targets_json = read_json(direct_targets).await;
    assert!(!direct_targets_json["targets"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["id"] == "owner-dev-target"));

    // 7. POST /api/auth/ticket keeps is_operator=true AND binds principal=owner.
    let ticket_resp = handle_issue_auth_ticket(
        State(Arc::clone(&state)),
        delegated_headers,
        axum::body::Bytes::from_static(br#"{"purpose":"ws"}"#),
    )
    .await;
    assert_eq!(ticket_resp.status(), StatusCode::OK);
    let ticket_json = read_json(ticket_resp).await;
    let ticket = ticket_json["ticket"].as_str().unwrap();
    let consumed = state
        .auth_tickets
        .consume(ticket, AuthTicketPurpose::Ws)
        .expect("ticket must be issued");
    assert!(consumed.is_operator);
    assert_eq!(
        consumed.principal.as_ref().map(|p| p.principal_id.as_str()),
        Some(owner)
    );
}

#[tokio::test]
async fn sealed_delegation_endpoint_enforces_operator_auth_and_sealed_scope() {
    let database = TempSqliteDb::new().unwrap();
    let (default_state, runtime) = test_state_at_with_workers(database.path(), false).await;
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: default_state.broadcast_tx.clone(),
        auth_token: Some("dashboard-secret".to_string()),
        gateway_token: None,
        default_agent_id: default_state.default_agent_id.clone(),
        default_context_id: default_state.default_context_id.clone(),
        identity: default_state.identity.clone(),
        core_config_path: default_state.core_config_path.clone(),
        managed_config_path: default_state.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let agent_id = runtime.identity().agent_id.clone();
    let parent_context_id = runtime.identity().context_id.clone();
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: agent_id.clone(),
            title: "sealed delegation test agent".into(),
            root_context_id: parent_context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: parent_context_id.clone(),
            agent_id: agent_id.clone(),
            title: "parent plain context".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: "child-plain".into(),
            agent_id: agent_id.clone(),
            title: "child plain context".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "parent-plain".into(),
            agent_id: agent_id.clone(),
            context_id: parent_context_id.clone(),
            parent_session_id: None,
            title: "parent plain session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "child-session-plain".into(),
            agent_id: agent_id.clone(),
            context_id: "child-plain".into(),
            parent_session_id: None,
            title: "child plain session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .create_delegation(crate::memory::NewDelegation {
            id: "delegation_plain_test".into(),
            agent_id: runtime.identity().agent_id.clone(),
            parent_context_id: runtime.identity().context_id.clone(),
            parent_session_id: "parent-plain".into(),
            child_context_id: "child-plain".into(),
            child_session_id: "child-session-plain".into(),
            initiating_principal_id: Some(runtime.identity().principal_id.clone()),
            task: "plain delegation".into(),
            success_when: None,
            context_scope: "blank".into(),
        })
        .await
        .unwrap();

    // Unauthorized request must fail with 401.
    let unauth = handle_get_sealed_delegation(
        State(Arc::clone(&state)),
        Path("delegation_plain_test".into()),
        HeaderMap::new(),
        Query(SealedDelegationQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Missing delegation returns 404.
    let missing = handle_get_sealed_delegation(
        State(Arc::clone(&state)),
        Path("delegation_missing_test".into()),
        dashboard_headers(),
        Query(SealedDelegationQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    // Non-sealed delegation returns 404.
    let non_sealed = handle_get_sealed_delegation(
        State(Arc::clone(&state)),
        Path("delegation_plain_test".into()),
        dashboard_headers(),
        Query(SealedDelegationQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(non_sealed.status(), StatusCode::NOT_FOUND);

    // Listing delegations succeeds and omits sealed_summary for non-sealed rows.
    let list_resp = handle_list_delegations(
        State(Arc::clone(&state)),
        dashboard_headers(),
        Query(DelegationHttpQuery {
            context_id: None,
            session_id: None,
            include_terminal: true,
            cursor: None,
            limit: Some(10),
        }),
    )
    .await
    .into_response();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(list_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let first = body["delegations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == "delegation_plain_test")
        .expect("delegation listed");
    assert!(first.get("sealed_summary").is_none());
}
