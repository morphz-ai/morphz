use super::*;

#[tokio::test]
async fn cloud_session_target_api_distinguishes_edge_onboarding_from_device_selection() {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.providers.insert(
        "fixture-provider".to_string(),
        crate::config::ProviderConfig {
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "http://localhost:8317/v1".to_string(),
            ..crate::config::ProviderConfig::default()
        },
    );
    config.execution_targets.local_enabled = false;
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&path, true, config, None, None).await;
    let session_id = "cloud-session-without-device";
    runtime
        .ensure_session(crate::memory::NewSession {
            id: session_id.to_string(),
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            parent_session_id: None,
            title: "Cloud target onboarding".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let availability = handle_get_session_execution_targets(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
        .await
        .unwrap();
    let availability: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(availability["effective_target_id"], Value::Null);
    assert_eq!(availability["ready"], false);
    assert_eq!(availability["reason"], "execution_target_required");
    assert_eq!(availability["onboarding"]["required"], true);
    assert_eq!(availability["onboarding"]["client"], "morphz-edge");

    runtime
        .register_execution_target(ExecutionTargetRegistration {
            id: "edge-cloud-laptop".to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Cloud user's laptop".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("macos-aarch64".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({"test": "cloud_target_selection"}),
            policy_digest: "cloud-laptop-policy".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    let availability = handle_get_session_execution_targets(
        State(state),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
        .await
        .unwrap();
    let availability: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(availability["reason"], "target_selection_required");
    assert_eq!(availability["onboarding"]["required"], false);
}

#[tokio::test]
async fn context_token_budget_http_control_is_revision_fenced_and_reversible() {
    let (_database, state, _) = test_state().await;

    let initial = handle_get_context_token_budget(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ContextTokenBudgetQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(initial.status(), StatusCode::OK);
    let initial_body = axum::body::to_bytes(initial.into_body(), usize::MAX)
        .await
        .unwrap();
    let initial_json: serde_json::Value = serde_json::from_slice(&initial_body).unwrap();
    assert_eq!(initial_json["requested_hard_token_limit"], json!(null));
    assert_eq!(initial_json["token_budget_revision"], json!(0));

    let missing = handle_get_context_token_budget(
        State(Arc::clone(&state)),
        Path("context-missing".to_string()),
        HeaderMap::new(),
        Query(ContextTokenBudgetQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    let updated = handle_update_context_token_budget(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextTokenBudgetRequest {
            requested_hard_token_limit: Some(12_000),
            expected_revision: 0,
        }),
    )
    .await
    .into_response();
    assert_eq!(updated.status(), StatusCode::OK);
    let updated_body = axum::body::to_bytes(updated.into_body(), usize::MAX)
        .await
        .unwrap();
    let updated_json: serde_json::Value = serde_json::from_slice(&updated_body).unwrap();
    assert_eq!(
        updated_json["budget"]["requested_hard_token_limit"],
        json!(12_000)
    );
    assert_eq!(
        updated_json["budget"]["effective_hard_token_limit"],
        json!(12_000)
    );
    assert_eq!(updated_json["budget"]["soft_token_limit"], json!(9_600));
    assert_eq!(
        updated_json["budget"]["critical_token_limit"],
        json!(10_500)
    );
    assert_eq!(
        updated_json["budget"]["maintenance_reserve_tokens"],
        json!(1_500)
    );
    assert_eq!(updated_json["budget"]["token_budget_revision"], json!(1));

    let conflict = handle_update_context_token_budget(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextTokenBudgetRequest {
            requested_hard_token_limit: Some(8_000),
            expected_revision: 0,
        }),
    )
    .await
    .into_response();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    let automatic = handle_update_context_token_budget(
        State(state),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextTokenBudgetRequest {
            requested_hard_token_limit: None,
            expected_revision: 1,
        }),
    )
    .await
    .into_response();
    assert_eq!(automatic.status(), StatusCode::OK);
    let automatic_body = axum::body::to_bytes(automatic.into_body(), usize::MAX)
        .await
        .unwrap();
    let automatic_json: serde_json::Value = serde_json::from_slice(&automatic_body).unwrap();
    assert_eq!(
        automatic_json["budget"]["requested_hard_token_limit"],
        json!(null)
    );
    assert_eq!(automatic_json["budget"]["token_budget_revision"], json!(2));
}

#[tokio::test]
async fn context_token_budget_http_read_honors_session_model_override() {
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let config: AppConfig = toml::from_str(
        r#"
[llm]
model = "deepseek-flash"

[services.dev]
adapter = "protocol-compatible"
protocol = "openai-responses"
base_url = "http://localhost:8317/v1"
accounts = ["dev-acc"]

[services.dev.models."deepseek-flash"]
max_input_tokens = 131072

[services.dev.models."gpt-6.3-astra"]
max_input_tokens = 262144

[accounts.dev-acc]
auth_adapter = "none"
provider = "dev"

[models."deepseek-flash"]
service = "dev"
physical_model = "deepseek-flash"
account = "dev-acc"

[models."gpt-6.3-astra"]
service = "dev"
physical_model = "gpt-6.3-astra"
account = "dev-acc"
"#,
    )
    .unwrap();
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&database_path, true, config, None, None).await;
    runtime
        .ensure_session(NewSession {
            id: "session-override-test".to_string(),
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            parent_session_id: None,
            title: "Budget Override Test".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let default_resp = handle_get_context_token_budget(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ContextTokenBudgetQuery {
            auth: AuthQuery {
                session_id: Some("session-override-test".to_string()),
                ..AuthQuery::default()
            },
            model: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(default_resp.status(), StatusCode::OK);
    let default_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(default_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(default_json["model"], json!("deepseek-flash"));
    assert_eq!(default_json["physical_prompt_token_limit"], json!(131072));

    let overridden = handle_get_context_token_budget(
        State(state),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ContextTokenBudgetQuery {
            auth: AuthQuery {
                session_id: Some("session-override-test".to_string()),
                ..AuthQuery::default()
            },
            model: Some("gpt-6.3-astra".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(overridden.status(), StatusCode::OK);
    let overridden_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(overridden.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(overridden_json["model"], json!("gpt-6.3-astra"));
    assert_eq!(
        overridden_json["physical_prompt_token_limit"],
        json!(262144)
    );
}

#[cfg(feature = "experimental-cognitive-coordination")]
#[test]
fn coordination_execution_sessions_are_request_scoped_not_interactive_session_scoped() {
    let first = coordination_evaluation_session_id("request-a", "authority-a");
    assert_eq!(
        first,
        coordination_evaluation_session_id("request-a", "authority-a")
    );
    assert_ne!(
        first,
        coordination_evaluation_session_id("request-b", "authority-a")
    );
    assert_ne!(
        first,
        coordination_evaluation_session_id("request-a", "authority-b")
    );
    assert!(first.starts_with("coord-eval-"));
}

#[cfg(feature = "experimental-cognitive-coordination")]
#[tokio::test]
async fn coordination_execution_sessions_follow_default_shared_context_semantics() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("coordination-session.db");
    let (state, runtime) = test_state_at_with_workers(&database_path, true).await;
    let participant = crate::config::CognitiveCoordinationParticipantConfig {
        agent_id: "agent-test".to_string(),
        context_id: "context-test".to_string(),
        ..Default::default()
    };
    let session_id = coordination_evaluation_session_id("request-shared", "authority-local");
    ensure_coordination_evaluation_session(
        state.as_ref(),
        &participant,
        &session_id,
        "request-shared",
    )
    .await
    .unwrap();

    let session = runtime.get_session(&session_id).await.unwrap().unwrap();
    assert_eq!(
        session.context_sharing,
        crate::memory::SessionContextSharing::Shared,
        "coordination work should participate in the Agent's shared Context unless an operator explicitly isolates its Session",
    );
}

#[cfg(feature = "experimental-cognitive-coordination")]
#[tokio::test]
async fn context_cognitive_coordination_http_control_is_gated_and_revision_fenced() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.providers.insert(
        "fixture-provider".to_string(),
        crate::config::ProviderConfig {
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "http://localhost:8317/v1".to_string(),
            ..crate::config::ProviderConfig::default()
        },
    );
    config
        .experimental
        .enabled
        .insert(crate::experimental::COGNITIVE_COORDINATION.to_string());
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&database_path, true, config, None, None).await;

    let initial = handle_get_context_capability_binding(
        State(Arc::clone(&state)),
        Path((
            "context-test".to_string(),
            crate::experimental::COGNITIVE_COORDINATION.to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(initial.status(), StatusCode::OK);
    let initial_body = axum::body::to_bytes(initial.into_body(), usize::MAX)
        .await
        .unwrap();
    let initial_json: serde_json::Value = serde_json::from_slice(&initial_body).unwrap();
    assert_eq!(initial_json["enabled"], json!(false));
    assert_eq!(initial_json["revision"], json!(0));
    assert_eq!(initial_json["feature"]["available"], json!(true));

    let enabled = handle_update_context_capability_binding(
        State(Arc::clone(&state)),
        Path((
            "context-test".to_string(),
            crate::experimental::COGNITIVE_COORDINATION.to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextCapabilityBindingRequest {
            enabled: true,
            expected_revision: 0,
        }),
    )
    .await
    .into_response();
    assert_eq!(enabled.status(), StatusCode::OK);
    let enabled_body = axum::body::to_bytes(enabled.into_body(), usize::MAX)
        .await
        .unwrap();
    let enabled_json: serde_json::Value = serde_json::from_slice(&enabled_body).unwrap();
    assert_eq!(enabled_json["binding"]["enabled"], json!(true));
    assert_eq!(enabled_json["binding"]["revision"], json!(1));

    let session = runtime
        .create_session(crate::memory::NewSession {
            id: "coordination-context-session".to_string(),
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            parent_session_id: None,
            title: "Coordination Context".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let enabled_projection = runtime
        .context_encoding("context-test", &session.id)
        .await
        .unwrap();
    assert!(enabled_projection.sexpr.contains("(cognitive-capabilities"));
    assert!(enabled_projection.sexpr.contains("(tool coordinate)"));

    let required_message = handle_send_message(
        State(Arc::clone(&state)),
        Path(session.id.clone()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "evaluate this through the Mesh".to_string(),
            client_message_id: Some("coordination-required-message".to_string()),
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
    assert_eq!(required_message.status(), StatusCode::ACCEPTED);
    let required_body = axum::body::to_bytes(required_message.into_body(), usize::MAX)
        .await
        .unwrap();
    let required_json: serde_json::Value = serde_json::from_slice(&required_body).unwrap();
    let required_events = runtime
        .query_events(crate::memory::QueryFilter {
            event_id: required_json["event_id"].as_str().map(str::to_string),
            ..crate::memory::QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(required_events.len(), 1);
    assert_eq!(
        required_events[0].payload["coordination_mode"], "required",
        "the Context switch must be frozen onto the accepted root message"
    );

    let stale = handle_update_context_capability_binding(
        State(Arc::clone(&state)),
        Path((
            "context-test".to_string(),
            crate::experimental::COGNITIVE_COORDINATION.to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextCapabilityBindingRequest {
            enabled: false,
            expected_revision: 0,
        }),
    )
    .await
    .into_response();
    assert_eq!(stale.status(), StatusCode::CONFLICT);

    let disabled = handle_update_context_capability_binding(
        State(state),
        Path((
            "context-test".to_string(),
            crate::experimental::COGNITIVE_COORDINATION.to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateContextCapabilityBindingRequest {
            enabled: false,
            expected_revision: 1,
        }),
    )
    .await
    .into_response();
    assert_eq!(disabled.status(), StatusCode::OK);
    let disabled_projection = runtime
        .context_encoding("context-test", &session.id)
        .await
        .unwrap();
    assert!(!disabled_projection
        .sexpr
        .contains("(cognitive-capabilities"));
    assert!(!disabled_projection.sexpr.contains("(tool coordinate)"));
}

#[tokio::test]
async fn attachment_stage_http_flow_resumes_and_binds_once_to_the_message_event() {
    let (_database, state, runtime) = test_state().await;
    let create_session = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("attachment-stage-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Attachment stage session".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create_session.status(), StatusCode::CREATED);

    let bytes = b"streamed-document-payload";
    let digest = format!("{:x}", sha2::Sha256::digest(bytes));
    let create_stage = handle_create_message_attachment_stage(
        State(Arc::clone(&state)),
        Path("attachment-stage-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateMessageAttachmentStageRequest {
            stage_id: Some("attachment-stage-http-1".to_string()),
            client_message_id: "attachment-client-message-1".to_string(),
            name: "manual.pdf".to_string(),
            media_type: "application/pdf".to_string(),
            size_bytes: bytes.len() as u64,
            expected_sha256: Some(digest.clone()),
        }),
    )
    .await
    .into_response();
    assert_eq!(create_stage.status(), StatusCode::OK);

    let mut first_headers = HeaderMap::new();
    first_headers.insert("x-morphz-upload-offset", "0".parse().unwrap());
    let first_upload = handle_upload_message_attachment_stage(
        State(Arc::clone(&state)),
        Path((
            "attachment-stage-session".to_string(),
            "attachment-stage-http-1".to_string(),
        )),
        first_headers,
        Query(AuthQuery::default()),
        Body::from(bytes[..9].to_vec()),
    )
    .await
    .into_response();
    assert_eq!(first_upload.status(), StatusCode::OK);
    let first_body = axum::body::to_bytes(first_upload.into_body(), usize::MAX)
        .await
        .unwrap();
    let first_stage: crate::model_input::MessageAttachmentStage =
        serde_json::from_slice(&first_body).unwrap();
    assert_eq!(first_stage.offset, 9);
    assert_eq!(
        first_stage.status,
        crate::model_input::MessageAttachmentStageStatus::Uploading
    );

    let mut stale_headers = HeaderMap::new();
    stale_headers.insert("x-morphz-upload-offset", "0".parse().unwrap());
    let stale_upload = handle_upload_message_attachment_stage(
        State(Arc::clone(&state)),
        Path((
            "attachment-stage-session".to_string(),
            "attachment-stage-http-1".to_string(),
        )),
        stale_headers,
        Query(AuthQuery::default()),
        Body::from(bytes[9..].to_vec()),
    )
    .await
    .into_response();
    assert_eq!(stale_upload.status(), StatusCode::CONFLICT);

    let mut remaining_headers = HeaderMap::new();
    remaining_headers.insert("x-morphz-upload-offset", "9".parse().unwrap());
    let completed_upload = handle_upload_message_attachment_stage(
        State(Arc::clone(&state)),
        Path((
            "attachment-stage-session".to_string(),
            "attachment-stage-http-1".to_string(),
        )),
        remaining_headers,
        Query(AuthQuery::default()),
        Body::from(bytes[9..].to_vec()),
    )
    .await
    .into_response();
    assert_eq!(completed_upload.status(), StatusCode::OK);
    let completed_body = axum::body::to_bytes(completed_upload.into_body(), usize::MAX)
        .await
        .unwrap();
    let completed_stage: crate::model_input::MessageAttachmentStage =
        serde_json::from_slice(&completed_body).unwrap();
    assert_eq!(
        completed_stage.status,
        crate::model_input::MessageAttachmentStageStatus::Ready
    );
    assert_eq!(completed_stage.sha256.as_deref(), Some(digest.as_str()));

    let listed = handle_list_message_attachment_stages(
        State(Arc::clone(&state)),
        Path("attachment-stage-session".to_string()),
        HeaderMap::new(),
        Query(MessageAttachmentStagesQuery {
            cursor: None,
            limit: None,
            client_message_id: Some("attachment-client-message-1".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(listed.status(), StatusCode::OK);
    let listed_body = axum::body::to_bytes(listed.into_body(), usize::MAX)
        .await
        .unwrap();
    let listed_json: serde_json::Value = serde_json::from_slice(&listed_body).unwrap();
    assert_eq!(listed_json["stages"].as_array().unwrap().len(), 1);

    for expected_status in [StatusCode::ACCEPTED, StatusCode::OK] {
        let sent = handle_send_message(
            State(Arc::clone(&state)),
            Path("attachment-stage-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                text: String::new(),
                client_message_id: Some("attachment-client-message-1".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: vec!["attachment-stage-http-1".to_string()],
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
        assert_eq!(sent.status(), expected_status);
    }

    let user_events = runtime
        .query_events(QueryFilter {
            session_id: Some("attachment-stage-session".to_string()),
            topic: Some("chat/user_message".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(user_events.len(), 1);
    let attachment = &user_events[0].payload["attachments"][0];
    assert_eq!(attachment["name"], "manual.pdf");
    assert_eq!(attachment["sha256"], digest);
    assert_eq!(
        tokio::fs::read(attachment["storage_path"].as_str().unwrap())
            .await
            .unwrap(),
        bytes
    );
    let preview = handle_get_session_event_attachment(
        State(Arc::clone(&state)),
        Path((
            "attachment-stage-session".to_string(),
            user_events[0].id.clone(),
            attachment["id"].as_str().unwrap().to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(preview.status(), StatusCode::OK);
    assert_eq!(
        preview.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/pdf"
    );
    assert_eq!(
        axum::body::to_bytes(preview.into_body(), usize::MAX)
            .await
            .unwrap(),
        bytes.as_slice(),
    );
    let consumed = runtime
        .message_attachment_stages()
        .inspect(
            &runtime.identity().principal_id,
            "attachment-stage-session",
            "attachment-stage-http-1",
        )
        .await
        .unwrap();
    assert_eq!(
        consumed.status,
        crate::model_input::MessageAttachmentStageStatus::Consumed
    );
    assert_eq!(
        consumed.consumed_event_id.as_deref(),
        Some(user_events[0].id.as_str())
    );
}

#[tokio::test]
async fn session_cancel_notification_preserves_authorized_context_route() {
    let (_database, state, runtime) = test_state().await;
    let session = runtime
        .ensure_session(NewSession {
            id: "api-cancel-route".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Cancellation route".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut events = runtime.subscribe("chat/cancelled", 4);
    let response = handle_cancel_session(
        State(state),
        Path(session.id().to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let event = tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["context_id"], runtime.identity().context_id);
    assert_eq!(event.payload["session_id"], session.id());
    assert_eq!(
        event.payload["principal_id"],
        runtime.identity().principal_id
    );
    assert_eq!(event.payload["was_running"], false);
}

#[tokio::test]
async fn session_message_endpoint_is_idempotent_and_routes_to_session() {
    let (_database, state, runtime) = test_state().await;
    let create = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("api-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("API Session".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create.status(), StatusCode::CREATED);
    let target = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("api-session-target".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("API Target".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(target.status(), StatusCode::CREATED);
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "api-message-target".to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "API message target".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("linux-x86_64".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({"test": "http_message_target"}),
            policy_digest: "api-message-target-policy".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let rejected = handle_send_message(
        State(Arc::clone(&state)),
        Path("api-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "too many".to_string(),
            client_message_id: Some("client-message-too-many".to_string()),
            staged_attachment_ids: Vec::new(),
            attachments: (0..129)
                .map(|index| IncomingMessageAttachment {
                    name: format!("shot-{index}.png"),
                    media_type: "image/png".to_string(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode([index as u8]),
                })
                .collect(),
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
    assert_eq!(rejected.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&rejected_body).contains("exceeding the limit of 128"));

    for expected_status in [StatusCode::ACCEPTED, StatusCode::OK] {
        let response = handle_send_message(
            State(Arc::clone(&state)),
            Path("api-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                text: "hello".to_string(),
                client_message_id: Some("client-message-1".to_string()),
                staged_attachment_ids: Vec::new(),
                attachments: vec![IncomingMessageAttachment {
                    name: "hello.png".to_string(),
                    media_type: "image/png".to_string(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode(b"same-image"),
                }],
                references: vec![crate::sdk::MessageReferenceInput::Session {
                    session_id: "api-session-target".to_string(),
                }],
                harness: None,
                dispatch_mode: Some(crate::memory::MessageDispatchMode::Parallel),
                model_alias: None,
                reasoning_effort: None,
                target_id: Some("api-message-target".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), expected_status);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(receipt["interrupted"], json!(false));
        assert_eq!(receipt["dispatch_mode"], json!("parallel"));
    }

    let conflict = handle_send_message(
        State(Arc::clone(&state)),
        Path("api-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "different request".to_string(),
            client_message_id: Some("client-message-1".to_string()),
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
    assert_eq!(conflict.status(), StatusCode::CONFLICT);
    let conflict_body = axum::body::to_bytes(conflict.into_body(), usize::MAX)
        .await
        .unwrap();
    let conflict_json: serde_json::Value = serde_json::from_slice(&conflict_body).unwrap();
    assert_eq!(conflict_json["error"]["code"], "conflict");

    let user_message = runtime
        .query_events(QueryFilter {
            session_id: Some("api-session".to_string()),
            topic: Some("chat/user_message".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(
        user_message.payload["dispatch_mode"],
        json!("parallel"),
        "the one-shot HTTP scheduling choice must be an immutable part of the accepted user Event",
    );
    assert_eq!(
        user_message.payload["target_id"],
        json!("api-message-target"),
        "the HTTP message Target must be persisted before Dialogue Thread creation",
    );
    assert_eq!(
        user_message.payload["references"][0]["session_id"],
        json!("api-session-target")
    );
    assert_eq!(
        user_message.payload["references"][0]["title"],
        json!("API Target")
    );
    let storage_path = user_message.payload["attachments"][0]["storage_path"]
        .as_str()
        .unwrap();
    assert_eq!(tokio::fs::read(storage_path).await.unwrap(), b"same-image");
    let attachment_id = user_message.payload["attachments"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let preview = handle_get_session_event_attachment(
        State(Arc::clone(&state)),
        Path((
            "api-session".to_string(),
            user_message.id.clone(),
            attachment_id,
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(preview.status(), StatusCode::OK);
    assert_eq!(
        preview.headers().get(header::CONTENT_TYPE).unwrap(),
        "image/png"
    );
    assert_eq!(
        axum::body::to_bytes(preview.into_body(), usize::MAX)
            .await
            .unwrap(),
        b"same-image".as_slice()
    );
    let cross_session_preview = handle_get_session_event_attachment(
        State(Arc::clone(&state)),
        Path((
            "api-session-target".to_string(),
            user_message.id.clone(),
            user_message.payload["attachments"][0]["id"]
                .as_str()
                .unwrap()
                .to_string(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(cross_session_preview.status(), StatusCode::NOT_FOUND);

    // Wait for the reply itself rather than for a fixed span. The suite
    // runs in parallel, and under CPU contention the orchestrator needs
    // longer than any constant short enough to keep the suite quick, which
    // turned load into spurious failures.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let events = loop {
        let events = runtime
            .query_events(QueryFilter {
                session_id: Some("api-session".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap();
        if events.iter().any(|event| event.topic == "chat/reply") {
            break events;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the session endpoint never produced a reply: {:?}",
            events
                .iter()
                .map(|event| event.topic.as_str())
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == crate::event::TYPE_USER_MESSAGE)
            .count(),
        1
    );
    assert!(events.iter().any(|event| event.topic == "chat/reply"));
}

#[tokio::test]
async fn model_stream_precedes_durable_reply_and_carries_stable_route() {
    let (_database, state, runtime) = test_state().await;
    let create = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("stream-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Stream Session".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create.status(), StatusCode::CREATED);

    let mut live_events = runtime.subscribe("*", 32);
    let response = handle_send_message(
        State(Arc::clone(&state)),
        Path("stream-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "stream please".to_string(),
            client_message_id: Some("stream-message-1".to_string()),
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
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let trace_id = response
        .headers()
        .get("x-morphz-trace-id")
        .and_then(|value| value.to_str().ok())
        .expect("accepted message response must expose its root Turn ID")
        .to_string();

    let mut stream_kinds = Vec::new();
    let mut streamed_text = String::new();
    let mut streamed_reasoning_summary = String::new();
    let mut stable_activation_id = None;
    let mut reply_seen = false;
    // Admission and Context construction happen before the first Provider
    // frame. This checks stream-before-commit ordering, not a two-second
    // ingress/SQLite SLO. Keep that original bound for the stream itself,
    // with a separate bounded admission wait and phase-specific evidence.
    let mut deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut model_started = false;
    {
        while !reply_seen {
            let event = tokio::time::timeout_at(deadline, live_events.recv())
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "stream/reply timed out (model_started={model_started}, kinds={stream_kinds:?}, stages={:?})",
                        runtime.observability().turn(&trace_id).map(|turn| turn.stages)
                    )
                })
                .expect("runtime event stream closed");
            if event.topic == "runtime/model_stream" {
                if !model_started {
                    model_started = true;
                    deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                }
                let activation_id = event
                    .payload
                    .get("activation_id")
                    .and_then(|value| value.as_str())
                    .expect("model stream route must include activation_id");
                if let Some(expected) = stable_activation_id.as_deref() {
                    assert_eq!(activation_id, expected);
                } else {
                    stable_activation_id = Some(activation_id.to_string());
                }
                let stream_kind = event
                    .payload
                    .get("stream")
                    .and_then(|value| value.get("kind"))
                    .and_then(|value| value.as_str())
                    .expect("stream kind");
                stream_kinds.push(stream_kind.to_string());
                if stream_kind == "text_delta" {
                    if let Some(text) = event
                        .payload
                        .get("stream")
                        .and_then(|value| value.get("text"))
                        .and_then(|value| value.as_str())
                    {
                        streamed_text.push_str(text);
                    }
                } else if stream_kind == "reasoning_summary_delta" {
                    if let Some(text) = event
                        .payload
                        .get("stream")
                        .and_then(|value| value.get("text"))
                        .and_then(|value| value.as_str())
                    {
                        streamed_reasoning_summary.push_str(text);
                    }
                }
            } else if event.topic == "chat/reply" {
                assert_eq!(
                    event
                        .payload
                        .get("activation_id")
                        .and_then(|value| value.as_str()),
                    stable_activation_id.as_deref()
                );
                reply_seen = true;
            }
        }
    }

    assert_eq!(
        stream_kinds,
        [
            "started",
            "reasoning_summary_delta",
            "text_delta",
            "text_delta",
            "completed"
        ]
    );
    assert_eq!(streamed_text, "session-api-reply");
    assert_eq!(streamed_reasoning_summary, "provider-authored summary");
    let turn_trace = runtime
        .observability()
        .turn(&trace_id)
        .expect("accepted message must retain a Turn timeline");
    let observed_stages = turn_trace
        .stages
        .iter()
        .map(|stage| stage.stage.as_str())
        .collect::<std::collections::HashSet<_>>();
    for expected in [
        "ingress.claim_message",
        "ingress.dispatch",
        "scheduler.to_activation_running",
        "context.build",
        "provider.request_ready",
        "provider.stream_started",
        "provider.first_output",
    ] {
        assert!(
            observed_stages.contains(expected),
            "Turn timeline is missing {expected}: {:?}",
            turn_trace.stages
        );
    }
    let persisted = runtime
        .query_events(QueryFilter {
            session_id: Some("stream-session".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert!(persisted
        .iter()
        .all(|event| event.topic != "runtime/model_stream"));
    let reply = persisted.iter().find(|event| {
        event.topic == "chat/reply"
            && event.payload.get("text").and_then(|value| value.as_str())
                == Some("session-api-reply")
    });
    assert!(reply.is_some());
    let summary = persisted
        .iter()
        .find(|event| event.topic == "runtime/model_reasoning_summary")
        .expect("reasoning summary must be durable independently of reply");
    assert_eq!(
        summary
            .payload
            .get("context_id")
            .and_then(|value| value.as_str()),
        Some("context-test")
    );
    assert_eq!(
        summary
            .payload
            .get("session_id")
            .and_then(|value| value.as_str()),
        Some("stream-session")
    );
    assert_eq!(
        summary
            .payload
            .get("activation_id")
            .and_then(|value| value.as_str()),
        stable_activation_id.as_deref()
    );
    assert_eq!(
        summary
            .payload
            .get("thread_kind")
            .and_then(|value| value.as_str()),
        Some("dialogue_turn")
    );
    assert_eq!(
        summary.payload.get("text").and_then(|value| value.as_str()),
        Some("provider-authored summary")
    );
    assert_eq!(
        summary
            .payload
            .get("complete")
            .and_then(|value| value.as_bool()),
        Some(true)
    );
    assert_ne!(summary.id, reply.unwrap().id);

    let context = runtime
        .context_encoding("context-test", "stream-session")
        .await
        .unwrap();
    assert!(context
        .observations
        .iter()
        .all(|observation| observation.preview != "provider-authored summary"));
}

#[tokio::test]
async fn reasoning_summary_survives_runtime_rebuild_and_remains_queryable() {
    let directory = tempfile::tempdir().unwrap();
    let database_path = directory.path().join("reasoning-summary.db");
    let (state, runtime) = test_state_at(&database_path).await;
    let create = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("summary-restart-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Reasoning Summary Restart".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create.status(), StatusCode::CREATED);

    let response = handle_send_message(
        State(Arc::clone(&state)),
        Path("summary-restart-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SendMessageRequest {
            initial_posture: None,
            write_roots: Vec::new(),
            response_annotations: None,
            input_destination: None,
            text: "persist summary".to_string(),
            client_message_id: Some("summary-restart-message".to_string()),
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
    assert_eq!(response.status(), StatusCode::ACCEPTED);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let events = runtime
                .query_events(QueryFilter {
                    session_id: Some("summary-restart-session".to_string()),
                    ..QueryFilter::default()
                })
                .await
                .unwrap();
            if events
                .iter()
                .any(|event| event.topic == "runtime/model_reasoning_summary")
                && events.iter().any(|event| event.topic == "chat/reply")
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("summary and reply were not durably committed");

    drop(state);
    drop(runtime);

    let (_restarted_state, restarted_runtime) = test_state_at(&database_path).await;
    let restored = restarted_runtime
        .query_events(QueryFilter {
            session_id: Some("summary-restart-session".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    let summary = restored
        .iter()
        .find(|event| event.topic == "runtime/model_reasoning_summary")
        .expect("restarted Runtime must recover the reasoning summary from persisted Events");
    assert_eq!(
        summary.payload.get("text").and_then(|value| value.as_str()),
        Some("provider-authored summary")
    );
    assert_eq!(
        summary
            .payload
            .get("complete")
            .and_then(|value| value.as_bool()),
        Some(true)
    );
}

#[tokio::test]
async fn context_observability_endpoints_expose_working_set_and_activations() {
    let (_database, state, _) = test_state().await;
    let create = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("api-observability-session".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Observability Session".to_string()),
            mount: None,
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(create.status(), StatusCode::CREATED);

    let working_set = handle_get_context_working_set(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery {
            session_id: Some("api-observability-session".to_string()),
            principal_id: None,
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(working_set.status(), StatusCode::OK);
    let working_set_body = axum::body::to_bytes(working_set.into_body(), usize::MAX)
        .await
        .unwrap();
    let working_set_json: serde_json::Value = serde_json::from_slice(&working_set_body).unwrap();
    assert_eq!(
        working_set_json["active_session_id"],
        json!("api-observability-session")
    );
    assert!(working_set_json.get("working_set").is_some());
    assert!(working_set_json.get("session_directory").is_some());

    let overview = handle_get_context_overview(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ContextOverviewHttpQuery {
            session_id: Some("api-observability-session".to_string()),
            include_scheduler_summary: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(overview.status(), StatusCode::OK);
    let overview_body = axum::body::to_bytes(overview.into_body(), usize::MAX)
        .await
        .unwrap();
    let overview_json: serde_json::Value = serde_json::from_slice(&overview_body).unwrap();
    assert_eq!(overview_json["context"]["id"], json!("context-test"));
    assert_eq!(
        overview_json["active_session_id"],
        json!("api-observability-session")
    );
    assert!(overview_json["scheduler"].is_object());

    let runtime_overview = handle_get_runtime_overview(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(RuntimeOverviewHttpQuery {
            include_archived: false,
            context_limit: Some(10),
            sessions_per_context: Some(4),
            context_id: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(runtime_overview.status(), StatusCode::OK);
    let runtime_overview_body = axum::body::to_bytes(runtime_overview.into_body(), usize::MAX)
        .await
        .unwrap();
    let runtime_overview_json: serde_json::Value =
        serde_json::from_slice(&runtime_overview_body).unwrap();
    assert_eq!(runtime_overview_json["summary"]["contexts"], json!(1));
    assert_eq!(
        runtime_overview_json["contexts"][0]["context"]["id"],
        json!("context-test")
    );
    assert_eq!(
        runtime_overview_json["contexts"][0]["sessions"][0]["session"]["id"],
        json!("api-observability-session")
    );
    assert!(runtime_overview_json["summary"]["active_execution_jobs"].is_number());
    assert!(runtime_overview_json["summary"]["waiting"].is_number());
    assert!(runtime_overview_json["contexts"][0]["sessions"][0]["objectives"].is_array());
    assert!(runtime_overview_json["contexts"][0]["sessions"][0]["threads"].is_array());

    let projection = handle_get_session_context(
        State(Arc::clone(&state)),
        Path("api-observability-session".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(projection.status(), StatusCode::OK);
    let projection_body = axum::body::to_bytes(projection.into_body(), usize::MAX)
        .await
        .unwrap();
    let projection_json: serde_json::Value = serde_json::from_slice(&projection_body).unwrap();
    assert_eq!(projection_json["context_id"], json!("context-test"));
    assert!(projection_json.get("state").is_some());
    assert!(projection_json.get("sexpr").is_none());

    let encoding = handle_get_session_context_encoding(
        State(Arc::clone(&state)),
        Path("api-observability-session".to_string()),
        HeaderMap::new(),
        Query(ContextEncodingQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(encoding.status(), StatusCode::OK);
    let encoding_body = axum::body::to_bytes(encoding.into_body(), usize::MAX)
        .await
        .unwrap();
    let encoding_json: serde_json::Value = serde_json::from_slice(&encoding_body).unwrap();
    assert_eq!(encoding_json["context_id"], json!("context-test"));
    assert_eq!(
        encoding_json["session_id"],
        json!("api-observability-session")
    );
    assert!(encoding_json["encoding"]
        .as_str()
        .is_some_and(|value| value.starts_with("(context")));

    let activations = handle_get_context_activations(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ProductPageHttpQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(activations.status(), StatusCode::OK);
    let activations_body = axum::body::to_bytes(activations.into_body(), usize::MAX)
        .await
        .unwrap();
    let activations_json: serde_json::Value = serde_json::from_slice(&activations_body).unwrap();
    assert!(activations_json["activations"].is_array());

    let scheduler = handle_get_scheduler_snapshot(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(SchedulerSnapshotHttpQuery {
            include_terminal: true,
            limit: Some(100),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(scheduler.status(), StatusCode::OK);
    let scheduler_body = axum::body::to_bytes(scheduler.into_body(), usize::MAX)
        .await
        .unwrap();
    let scheduler_json: serde_json::Value = serde_json::from_slice(&scheduler_body).unwrap();
    assert_eq!(scheduler_json["context_id"], json!("context-test"));
    assert!(scheduler_json["threads"].is_array());
    assert!(scheduler_json["thread_groups"].is_array());
    assert!(scheduler_json["admission"].is_object());
    assert!(scheduler_json["model_provider"].is_object());
    assert!(scheduler_json["context_capacity"].is_object());

    let event_history = handle_query_event_history(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(EventHistoryHttpQuery {
            session_id: Some("api-observability-session".to_string()),
            limit: Some(50),
            ..EventHistoryHttpQuery::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(event_history.status(), StatusCode::OK);
    let event_history_body = axum::body::to_bytes(event_history.into_body(), usize::MAX)
        .await
        .unwrap();
    let event_history_json: serde_json::Value =
        serde_json::from_slice(&event_history_body).unwrap();
    assert_eq!(event_history_json["context_id"], json!("context-test"));
    assert!(event_history_json["events"].is_array());
    assert!(event_history_json["scanned_count"].is_number());

    let projection_audit = handle_audit_mind_projection(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(projection_audit.status(), StatusCode::OK);
    let projection_audit_body = axum::body::to_bytes(projection_audit.into_body(), usize::MAX)
        .await
        .unwrap();
    let projection_audit_json: serde_json::Value =
        serde_json::from_slice(&projection_audit_body).unwrap();
    assert_eq!(projection_audit_json["context_id"], json!("context-test"));
    assert_eq!(projection_audit_json["matches"], json!(true));

    let status = handle_status(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(status.status(), StatusCode::OK);
    let status_body = axum::body::to_bytes(status.into_body(), usize::MAX)
        .await
        .unwrap();
    let status_json: serde_json::Value = serde_json::from_slice(&status_body).unwrap();
    assert_eq!(status_json["agent_id"], json!("agent-test"));
    assert_eq!(status_json["model"], json!("fixture-model"));
    assert_eq!(status_json["models"], json!(["fixture-model"]));
    assert_eq!(
        status_json["model_options"][0]["id"],
        json!("fixture-model")
    );
    assert_eq!(
        status_json["model_options"][0]["source"],
        json!("configured")
    );
    assert_eq!(status_json["storage_backend"], json!("sqlite"));
    assert!(status_json["git_commit"].is_string());
    assert!(status_json["uptime_seconds"].is_number());
    assert!(status_json["recovery"].is_object());
}

#[tokio::test]
async fn event_history_query_returns_the_latest_page_and_pages_backward_without_overlap() {
    let (_database, _, runtime) = test_state().await;
    for index in 1..=5 {
        runtime
            .publish(Event::new(
                format!("event-history-page-{index}"),
                "Event-History-Pagination-Test".to_string(),
                "event_history_test".to_string(),
                "test/event-history-pagination".to_string(),
                vec![
                    ("context_id".to_string(), json!("context-test")),
                    ("ordinal".to_string(), json!(index)),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }

    let latest = runtime
        .query_event_history(EventHistoryQuery {
            context_id: "context-test".to_string(),
            actor: Some("Event-History-Pagination-Test".to_string()),
            limit: 2,
            ..EventHistoryQuery::default()
        })
        .await
        .unwrap();
    assert_eq!(
        latest
            .events
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["event-history-page-4", "event-history-page-5"]
    );
    let older_cursor = latest
        .next_before_sequence
        .expect("an older page must exist");

    let older = runtime
        .query_event_history(EventHistoryQuery {
            context_id: "context-test".to_string(),
            actor: Some("Event-History-Pagination-Test".to_string()),
            before_sequence: Some(older_cursor),
            limit: 2,
            ..EventHistoryQuery::default()
        })
        .await
        .unwrap();
    assert_eq!(
        older
            .events
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["event-history-page-2", "event-history-page-3"]
    );
    assert!(older.next_before_sequence.is_some());
}

#[tokio::test]
async fn model_usage_endpoint_returns_exact_durable_facts_without_pricing() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .publish(Event::new(
            "model_usage_http_attempt-1".to_string(),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_usage".to_string(),
            vec![
                ("context_id".to_string(), json!("context-test")),
                ("session_id".to_string(), json!("session-usage-http")),
                ("thread_id".to_string(), json!("thread-usage-http")),
                ("attempt_id".to_string(), json!("attempt-1")),
                ("model".to_string(), json!("fixture-model")),
                (
                    "usage".to_string(),
                    json!({
                        "input_tokens": 10,
                        "cached_input_tokens": 6,
                        "uncached_input_tokens": 4,
                        "output_tokens": 4,
                        "total_tokens": 14,
                        "raw": [{"prompt_tokens": 10, "completion_tokens": 4}]
                    }),
                ),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();

    let response = handle_thread_cache_usage(
        State(state.clone()),
        Path(("context-test".into(), "thread-usage-http".into())),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let counts: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        counts,
        json!({
            "attempts": 1, "input_tokens": 10, "reported_attempts": 1,
            "reported_input_tokens": 10, "hit_attempts": 1, "hit_input_tokens": 10,
            "cached_input_tokens": 6
        })
    );

    let response = handle_get_model_usage(
        State(state),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(ModelUsageHttpQuery {
            session_id: Some("session-usage-http".to_string()),
            before_sequence: None,
            limit: Some(20),
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["records"][0]["usage"]["total_tokens"], json!(14));
    assert_eq!(value["totals"]["input_tokens"], json!(10));
    assert_eq!(value["totals"]["output_tokens"], json!(4));
    assert_eq!(value["totals"]["total_tokens"], json!(14));
    assert_eq!(value["cost_totals"], json!([]));
}

#[tokio::test]
async fn session_turn_cancel_is_root_scoped_and_revision_fenced() {
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{NewThread, ThreadKind};
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "scoped-cancel".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Scoped cancel".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
        .await
        .unwrap();
    for suffix in ["a", "b"] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-{suffix}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "scoped-cancel".into(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{suffix}"),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }
    let thread = runtime
        .session_thread_by_root("scoped-cancel", "root-a")
        .await
        .unwrap()
        .unwrap();
    let path = ("scoped-cancel".into(), "root-a".into());
    for (revision, status) in [
        (thread.revision + 99, StatusCode::CONFLICT),
        (thread.revision, StatusCode::OK),
        (thread.revision, StatusCode::CONFLICT),
    ] {
        let response = handle_cancel_session_turn_thread(
            State(Arc::clone(&state)),
            Path(path.clone()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CancelSessionTurnRequest {
                expected_revision: revision,
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), status);
    }
    let cancelled = runtime
        .session_thread_by_root("scoped-cancel", "root-a")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        cancelled.result_text.as_deref(),
        Some("The user stopped this input")
    );
    let other = runtime
        .session_thread_by_root("scoped-cancel", "root-b")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(other.lifecycle).unwrap(),
        json!("open")
    );
    assert!(runtime
        .session_thread_by_root("unrelated-session", "root-b")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn session_schedule_uses_kernel_idempotency_and_live_dispatch() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "work-schedule-session".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Work schedule".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let request = crate::sdk::SessionScheduleRequest {
        response_annotations: None,
        reasoning_effort: Some("high".into()),
        id: "work-once".into(),
        intent: "execute one persisted work request".into(),
        model_alias: None,
        not_before: chrono::Utc::now() + chrono::Duration::hours(1),
        interval_seconds: None,
        dependency_thread_ids: vec![],
    };
    let principal = "principal-web-test";
    let first = state
        .sdk
        .create_session_schedule(principal, "work-schedule-session", request.clone())
        .await
        .unwrap();
    let again = state
        .sdk
        .create_session_schedule(principal, "work-schedule-session", request.clone())
        .await
        .unwrap();
    assert_eq!(first, again);
    assert_eq!(first.reasoning_effort.as_deref(), Some("high"));
    let mut different_effort = request.clone();
    different_effort.reasoning_effort = Some("low".into());
    assert!(state
        .sdk
        .create_session_schedule(principal, "work-schedule-session", different_effort)
        .await
        .is_err());
    let mut changed = request.clone();
    changed.interval_seconds = Some(60);
    assert!(state
        .sdk
        .create_session_schedule(principal, "work-schedule-session", changed)
        .await
        .is_err());
    assert!(state
        .sdk
        .session_schedule("another-user", "work-schedule-session", &first.id)
        .await
        .is_err());
    let paused = runtime
        .pause_schedule(&first.id, first.revision)
        .await
        .unwrap();
    let ScheduleMutation::Updated(paused) = paused else {
        panic!("pause failed")
    };
    assert_eq!(
        state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", request.clone())
            .await
            .unwrap()
            .status,
        crate::memory::ScheduleStatus::Paused
    );
    let resumed = runtime
        .resume_schedule(&first.id, paused.revision)
        .await
        .unwrap();
    let ScheduleMutation::Updated(resumed) = resumed else {
        panic!("resume failed")
    };
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime
        .reschedule_with_model_selection(
            &first.id,
            resumed.revision,
            Some(chrono::Utc::now() + chrono::Duration::milliseconds(30)),
            None,
            crate::model_selection::ModelSelection {
                model: None,
                reasoning_effort: Some("low".into()),
            },
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["session_id"], "work-schedule-session");
    let detail = runtime
        .thread_detail(&runtime.identity().context_id, &first.thread_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        detail.snapshot.thread.reasoning_effort.as_deref(),
        Some("low")
    );
    let retry = state
        .sdk
        .create_session_schedule(principal, "work-schedule-session", request)
        .await
        .unwrap();
    assert_eq!(retry.reasoning_effort.as_deref(), Some("low"));
    assert_eq!(
        runtime
            .inspect_schedule(&first.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::ScheduleStatus::Dispatched
    );
}

#[tokio::test]
async fn session_annotations_endpoint_authorizes_before_reading_and_keeps_off_nullable() {
    let (_database, base, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "annotations-http-own".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Synthetic annotation read".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let accepted = runtime
        .session("annotations-http-own")
        .send(
            "Synthetic ordinary request",
            "Synthetic-Human",
            Some("annotations-http-request".into()),
        )
        .await
        .unwrap();
    let thread = runtime
        .session_thread_by_root("annotations-http-own", &accepted.event_id)
        .await
        .unwrap()
        .unwrap();
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx: base.broadcast_tx.clone(),
        auth_token: Some("annotation-operator".into()),
        gateway_token: Some("annotation-gateway".into()),
        default_agent_id: base.default_agent_id.clone(),
        default_context_id: base.default_context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "annotation-test".into(),
            service_token_env: "SYNTHETIC_UNUSED_TOKEN".into(),
        },
        core_config_path: base.core_config_path.clone(),
        managed_config_path: base.managed_config_path.clone(),
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let request = |headers: HeaderMap, session: &str| {
        handle_get_session_thread_annotations(
            State(state.clone()),
            Path((session.into(), thread.id.clone())),
            headers,
            Query(AuthQuery::default()),
        )
    };
    assert_eq!(
        request(HeaderMap::new(), "annotations-http-own")
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let mut gateway = HeaderMap::new();
    gateway.insert(
        header::AUTHORIZATION,
        "Bearer annotation-gateway".parse().unwrap(),
    );
    gateway.insert("x-morphz-principal", "foreign-principal".parse().unwrap());
    assert_eq!(
        request(gateway.clone(), "annotations-http-own")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    gateway.insert("x-morphz-principal", "principal-web-test".parse().unwrap());
    let own = request(gateway, "annotations-http-own").await;
    assert_eq!(own.status(), StatusCode::OK);
    assert_eq!(
        axum::body::to_bytes(own.into_body(), 1024)
            .await
            .unwrap()
            .as_ref(),
        b"null"
    );
    let mut operator = HeaderMap::new();
    operator.insert(
        header::AUTHORIZATION,
        "Bearer annotation-operator".parse().unwrap(),
    );
    assert_eq!(
        request(operator, "missing-session").await.status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn thread_family_http_scopes_gateway_operator_and_rechecks_revocation() {
    use crate::memory::{NewThread, ThreadKind, ThreadSupervision};
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("family-http.sqlite");
    let (mut state, runtime) = test_state_at_with_workers(&path, false).await;
    let mutable = Arc::get_mut(&mut state).unwrap();
    mutable.auth_token = Some("family-http-operator".into());
    mutable.gateway_token = Some("family-http-gateway".into());
    mutable.identity.mode = ServerIdentityMode::TrustedGateway;
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Family HTTP".into(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Family HTTP".into(),
        })
        .await
        .unwrap();
    for (session, owner) in [
        ("family-http-a", "family-http-owner-a"),
        ("family-http-b", "family-http-owner-b"),
    ] {
        runtime
            .create_session_for_principal(
                NewSession {
                    id: session.into(),
                    agent_id: runtime.identity().agent_id.clone(),
                    context_id: runtime.identity().context_id.clone(),
                    parent_session_id: None,
                    title: session.into(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
                PrincipalAssertion {
                    principal_id: owner.into(),
                    provider_id: "test".into(),
                    assurance: "test".into(),
                    display_name: None,
                },
            )
            .await
            .unwrap();
    }
    let store = crate::memory::sqlite::SqliteStore::new(path.to_str().unwrap())
        .await
        .unwrap();
    for (id, parent) in [
        ("family-http-parent", None),
        ("family-http-child", Some("family-http-parent")),
    ] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: id.into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "family-http-a".into(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{id}"),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: parent.map_or_else(ThreadSupervision::legacy, |parent| {
                    ThreadSupervision::attached(parent, 1, "family-http-evaluation")
                }),
            })
            .await
            .unwrap();
    }
    // Exercise actual HTTP extraction and the production endpoint, not a
    // fake transport response or a separately reimplemented authorizer.
    let app = Router::new()
        .route(
            "/api/sessions/:session_id/threads/:thread_id/family",
            get(handle_get_session_thread_family),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url =
        format!("http://{address}/api/sessions/family-http-a/threads/family-http-parent/family");
    assert_eq!(
        client.get(&url).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(&url)
            .bearer_auth("family-http-gateway")
            .header("x-morphz-principal", "family-http-owner-b")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .get(&url)
            .bearer_auth("family-http-gateway")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let own = client
        .get(&url)
        .bearer_auth("family-http-gateway")
        .header("x-morphz-principal", "family-http-owner-a")
        .send()
        .await
        .unwrap();
    assert_eq!(own.status(), StatusCode::OK);
    let family: serde_json::Value = own.json().await.unwrap();
    assert_eq!(family["has_more"], json!(false));
    assert_eq!(
        family["threads"][1]["parent_thread_id"],
        json!("family-http-parent")
    );
    assert_eq!(family["threads"].as_array().unwrap().len(), 2);
    assert!(family["threads"][0].get("result_text").is_none());
    assert_eq!(
        client
            .get(&url)
            .bearer_auth("family-http-operator")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!("{url}?principal_id=family-http-owner-b"))
            .bearer_auth("family-http-operator")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let crossed = url.replace("/family-http-a/", "/family-http-b/");
    assert_eq!(
        client
            .get(&crossed)
            .bearer_auth("family-http-gateway")
            .header("x-morphz-principal", "family-http-owner-b")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(&crossed)
            .bearer_auth("family-http-operator")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    for limit in [0, 65] {
        assert_eq!(
            client
                .get(format!("{url}?limit={limit}"))
                .bearer_auth("family-http-operator")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let bounded: serde_json::Value = client
        .get(format!("{url}?limit=1"))
        .bearer_auth("family-http-operator")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bounded["has_more"], json!(true));
    assert_eq!(bounded["threads"].as_array().unwrap().len(), 1);
    server.abort();

    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(&path))
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        "Bearer family-http-gateway".parse().unwrap(),
    );
    headers.insert("x-morphz-principal", "family-http-owner-a".parse().unwrap());
    let read_runtime = &runtime;
    let read_pool = &pool;
    let response = read_session_thread_family_response(&state, "family-http-a", &headers, &ThreadFamilyHttpQuery { auth: AuthQuery::default(), limit: None }, |context_id, limit| async move {
        let family = read_runtime.session_thread_family(&context_id, "family-http-a", "family-http-parent", limit).await?;
        assert_eq!(family.as_ref().unwrap().threads.len(), 2);
        let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
            .bind(chrono::Utc::now().to_rfc3339()).bind("family-http-a").bind("family-http-owner-a")
            .execute(read_pool).await?;
        assert_eq!(revoked.rows_affected(), 1);
        Ok(family)
    }).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(!String::from_utf8_lossy(&body).contains("family-http-child"));
    pool.close().await;
}

#[tokio::test]
async fn schedule_control_endpoint_is_revision_fenced() {
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{NewSchedule, NewThread, ThreadKind};

    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "api-schedule-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Schedule API".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "api-schedule-thread".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "api-schedule-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "api-schedule-turn".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let schedule = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "api-schedule".to_string(),
            thread_id: thread.id,
            source_turn_id: "api-schedule-turn".to_string(),
            intent: "continue later".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::hours(1)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();

    let paused = handle_mutate_schedule(
        State(Arc::clone(&state)),
        Path(schedule.id.clone()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(MutateScheduleRequest {
            model_selection: Default::default(),
            action: ScheduleControlAction::Pause,
            expected_revision: schedule.revision,
            not_before: None,
            interval_seconds: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(paused.status(), StatusCode::OK);

    let stale = handle_mutate_schedule(
        State(state),
        Path(schedule.id),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(MutateScheduleRequest {
            model_selection: Default::default(),
            action: ScheduleControlAction::Pause,
            expected_revision: schedule.revision,
            not_before: None,
            interval_seconds: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let body = axum::body::to_bytes(stale.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(payload["outcome"], "conflict");
    assert_eq!(payload["schedule"]["status"], "paused");
}

#[test]
fn thread_evaluation_policy_requires_complete_strict_nullable_settings() {
    assert!(
        serde_json::from_value::<SetThreadEvaluationPolicyRequest>(json!({
            "expected_revision":1,"model_alias":null,"reasoning_effort":null
        }))
        .is_ok()
    );
    for value in [
        json!({"expected_revision":1}),
        json!({"expected_revision":1,"model_alias":null}),
        json!({"expected_revision":1,"reasoning_effort":null}),
        json!({"expected_revision":1,"model_alias":false,"reasoning_effort":null}),
        json!({"expected_revision":1,"model_alias":null,"reasoning_effort":null,"intent":"not allowed"}),
    ] {
        assert!(serde_json::from_value::<SetThreadEvaluationPolicyRequest>(value).is_err());
    }
}

#[tokio::test]
async fn thread_evaluation_policy_endpoint_is_operator_only_scoped_and_revision_fenced() {
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{NewThread, ThreadStore};
    let (_database, mut state, runtime) = test_state().await;
    {
        let state = Arc::get_mut(&mut state).unwrap();
        state.auth_token = Some("test-policy-operator".into());
        state.gateway_token = Some("test-policy-gateway".into());
        state.identity.mode = ServerIdentityMode::TrustedGateway;
    }
    runtime
        .ensure_session(NewSession {
            id: "api-policy-session".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "TEST task policy".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::On,
            model_alias: Some("fixture-model".into()),
            reasoning_effort: Some("max".into()),
            id: "api-policy-thread".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "api-policy-session".into(),
            initiating_principal_id: None,
            root_turn_id: "api-policy-root".into(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let request = || SetThreadEvaluationPolicyRequest {
        expected_revision: thread.revision,
        model_alias: None,
        reasoning_effort: None,
    };
    for token in [None, Some("test-policy-gateway"), Some("invalid")] {
        let mut headers = HeaderMap::new();
        if let Some(token) = token {
            headers.insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
            );
        }
        let response = handle_set_thread_evaluation_policy(
            State(state.clone()),
            Path((thread.context_id.clone(), thread.id.clone())),
            headers.clone(),
            Query(AuthQuery::default()),
            Json(request()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = handle_get_thread_evaluation_policy(
            State(state.clone()),
            Path((thread.context_id.clone(), thread.id.clone())),
            headers,
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(store.get_thread(&thread.id).await.unwrap().unwrap(), thread);
    }
    let mut operator = HeaderMap::new();
    operator.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer test-policy-operator"),
    );
    let wrong = handle_set_thread_evaluation_policy(
        State(state.clone()),
        Path(("foreign-context".into(), thread.id.clone())),
        operator.clone(),
        Query(AuthQuery::default()),
        Json(request()),
    )
    .await
    .into_response();
    assert_eq!(wrong.status(), StatusCode::NOT_FOUND);
    for (model, effort) in [
        (Some("not-enabled"), None),
        (None, Some("turbo")),
        (Some(" "), None),
    ] {
        let invalid = handle_set_thread_evaluation_policy(
            State(state.clone()),
            Path((thread.context_id.clone(), thread.id.clone())),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(SetThreadEvaluationPolicyRequest {
                expected_revision: thread.revision,
                model_alias: model.map(str::to_string),
                reasoning_effort: effort.map(str::to_string),
            }),
        )
        .await
        .into_response();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        assert_eq!(store.get_thread(&thread.id).await.unwrap().unwrap(), thread);
    }
    let updated = handle_set_thread_evaluation_policy(
        State(state.clone()),
        Path((thread.context_id.clone(), thread.id.clone())),
        operator.clone(),
        Query(AuthQuery::default()),
        Json(request()),
    )
    .await
    .into_response();
    assert_eq!(updated.status(), StatusCode::OK);
    let current = store
        .get_thread_evaluation_policy(&thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.control_revision, Some(thread.revision + 1));
    assert_eq!(current.thread.model_alias, None);
    assert_eq!(current.thread.reasoning_effort, None);
    assert_eq!(current.thread.generation, thread.generation);
    assert_eq!(current.thread.root_turn_id, thread.root_turn_id);
    let stale = handle_set_thread_evaluation_policy(
        State(state.clone()),
        Path((thread.context_id.clone(), thread.id.clone())),
        operator.clone(),
        Query(AuthQuery::default()),
        Json(request()),
    )
    .await
    .into_response();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let read = handle_get_thread_evaluation_policy(
        State(state),
        Path((thread.context_id.clone(), thread.id.clone())),
        operator,
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(read.status(), StatusCode::OK);
    let value: Value = serde_json::from_slice(
        &axum::body::to_bytes(read.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(value["control_revision"], json!(current.control_revision));
    assert_eq!(value["thread"]["revision"], json!(current.thread.revision));
    assert_eq!(value["thread"]["model_alias"], Value::Null);
}

#[tokio::test]
async fn thread_supersede_endpoint_advances_one_logical_thread_generation() {
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{NewThread, ThreadKind};

    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "api-supersede-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Thread Supersede API".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "api-supersede-thread".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "api-supersede-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "api-supersede-turn".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let superseded = handle_supersede_thread(
        State(Arc::clone(&state)),
        Path((thread.context_id.clone(), thread.id.clone())),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SupersedeThreadRequest {
            expected_revision: thread.revision,
            intent: "Use the corrected contract".to_string(),
            reason: Some("operator correction".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(superseded.status(), StatusCode::OK);
    let body = axum::body::to_bytes(superseded.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(payload["thread"]["id"], thread.id);
    assert_eq!(payload["thread"]["generation"], thread.generation + 1);
    assert_eq!(payload["thread"]["lifecycle"], "open");

    let stale = handle_supersede_thread(
        State(state),
        Path((thread.context_id, thread.id)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(SupersedeThreadRequest {
            expected_revision: thread.revision,
            intent: "Duplicate stale correction".to_string(),
            reason: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn recall_http_endpoints_share_the_runtime_domain_service() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "api-recall-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Recall API".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .apply_context_transaction(
            "context-test",
            "api-recall-session",
            r#"(context-tx
                (base-version 0)
                (reason "验证统一 Recall HTTP API")
                (create frame-source (fact "阳光电源项目资料"))
                (create frame-summary (summary "新能源业务归纳"))
                (relate frame-summary supersedes frame-source))"#,
        )
        .await
        .unwrap();
    // Recall is an eventually consistent, rebuildable Projection and is
    // deliberately outside the Event and Mind commit transaction.
    runtime.rebuild_recall_index("context-test").await.unwrap();

    let inspect = handle_inspect_recall_index(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(inspect.status(), StatusCode::OK);
    let body = axum::body::to_bytes(inspect.into_body(), usize::MAX)
        .await
        .unwrap();
    let audit: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(audit["frame_documents"], json!(2));
    assert!(audit["capability"]["indexed"].as_bool().unwrap());

    let search = handle_search_recall(
        State(Arc::clone(&state)),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(RecallSearchHttpQuery {
            query: Some("阳光电源".to_string()),
            start_time: None,
            end_time: None,
            cursor: None,
            limit: Some(10),
        }),
    )
    .await
    .into_response();
    assert_eq!(search.status(), StatusCode::OK);
    let body = axum::body::to_bytes(search.into_body(), usize::MAX)
        .await
        .unwrap();
    let results: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(results["matches"][0]["document_id"], "frame-source");

    let graph = handle_recall_frame(
        State(Arc::clone(&state)),
        Path(("context-test".to_string(), "frame-source".to_string())),
        HeaderMap::new(),
        Query(FrameRecallHttpQuery {
            depth: Some(2),
            direction: Some(FrameRecallDirection::Both),
            include_bodies: Some(true),
            include_events: Some(false),
            frames_only: None,
            max_nodes: Some(10),
            cursor: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(graph.status(), StatusCode::OK);
    let body = axum::body::to_bytes(graph.into_body(), usize::MAX)
        .await
        .unwrap();
    let graph: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(graph["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(graph["edges"].as_array().unwrap().len(), 1);

    let lifecycle = handle_mutate_frame_lifecycle(
        State(Arc::clone(&state)),
        Path(("context-test".to_string(), "frame-summary".to_string())),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(MutateFrameLifecycleRequest {
            session_id: "api-recall-session".to_string(),
            expected_version: 1,
            action: FrameLifecycleAction::Protect,
            reason: Some("保留归纳结果".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(lifecycle.status(), StatusCode::OK);

    let rebuild = handle_rebuild_recall_index(
        State(state),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(rebuild.status(), StatusCode::OK);
    let body = axum::body::to_bytes(rebuild.into_body(), usize::MAX)
        .await
        .unwrap();
    let audit: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(audit["frame_documents"], json!(2));
}

#[tokio::test]
async fn dialogue_history_search_only_returns_openable_messages() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "dialogue-search-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Dialogue Search".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    for (id, topic, text, objective_id) in [
        (
            "dialogue-search-user",
            "chat/user_message",
            "dialogue-search-sentinel user request",
            None,
        ),
        (
            "dialogue-search-steering",
            "chat/steering",
            "dialogue-search-sentinel directed correction",
            None,
        ),
        (
            "dialogue-search-delivery",
            "chat/reply",
            "dialogue-search-sentinel application delivery",
            Some("objective-dialogue-search"),
        ),
        (
            "dialogue-search-interrupted",
            "runtime/dialogue_interrupted",
            "dialogue-search-sentinel interrupted partial reply",
            None,
        ),
        (
            "dialogue-search-control",
            "runtime/model_attempt_state",
            "dialogue-search-sentinel internal control event",
            None,
        ),
    ] {
        let mut payload = serde_json::Map::from_iter([
            ("context_id".to_string(), json!("context-test")),
            ("session_id".to_string(), json!("dialogue-search-session")),
            ("text".to_string(), json!(text)),
        ]);
        if let Some(objective_id) = objective_id {
            payload.insert("objective_id".to_string(), json!(objective_id));
        }
        runtime
            .publish(Event::new(
                id.to_string(),
                "Dialogue-Search-Test".to_string(),
                "test".to_string(),
                topic.to_string(),
                payload,
            ))
            .await
            .unwrap();
    }
    runtime.rebuild_recall_index("context-test").await.unwrap();

    let response = handle_search_dialogue_history(
        State(state),
        Path("context-test".to_string()),
        HeaderMap::new(),
        Query(DialogueHistorySearchHttpQuery {
            principal_id: None,
            query: "dialogue-search-sentinel".to_string(),
            limit: Some(20),
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let matches = payload["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 4);
    assert!(matches
        .iter()
        .all(|hit| hit["session_id"] == "dialogue-search-session"));
    assert!(matches
        .iter()
        .any(|hit| hit["kind"] == "user" && hit["event_id"] == "dialogue-search-user"));
    assert!(matches
        .iter()
        .any(|hit| hit["kind"] == "user" && hit["event_id"] == "dialogue-search-steering"));
    assert!(matches
        .iter()
        .any(|hit| hit["kind"] == "agent" && hit["event_id"] == "dialogue-search-interrupted"));
    assert!(matches.iter().any(|hit| {
        hit["kind"] == "execution_result" && hit["event_id"] == "dialogue-search-delivery"
    }));
    assert!(!matches
        .iter()
        .any(|hit| hit["event_id"] == "dialogue-search-control"));
}

#[tokio::test]
async fn session_events_http_pages_backward_without_losing_old_messages() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "dialogue-page-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Dialogue Pagination".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for ordinal in 1..=5 {
        let mut event = Event::new(
            format!("dialogue-page-{ordinal}"),
            "Dialogue-Pagination-Test".to_string(),
            "test".to_string(),
            "chat/user_message".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!("context-test")),
                ("session_id".to_string(), json!("dialogue-page-session")),
                ("text".to_string(), json!(format!("message {ordinal}"))),
            ]),
        );
        event.timestamp =
            chrono::Utc::now() - chrono::Duration::days(1) + chrono::Duration::seconds(ordinal);
        runtime.publish(event).await.unwrap();
    }
    // Recent Runtime noise must not evict an old but still newest
    // Dialogue tail. The initial page is defined by message count and
    // immutable Event sequence, not by wall-clock date or arbitrary
    // Event count.
    for ordinal in 1..=8 {
        runtime
            .publish(Event::new(
                format!("dialogue-page-runtime-{ordinal}"),
                "Dialogue-Pagination-Test".to_string(),
                "test".to_string(),
                "runtime/internal_signal".to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!("context-test")),
                    ("session_id".to_string(), json!("dialogue-page-session")),
                ]),
            ))
            .await
            .unwrap();
    }

    let latest = handle_get_session_events(
        State(Arc::clone(&state)),
        Path("dialogue-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            lane: None,
            head_only: false,
            principal_id: None,
            after_sequence: None,
            before_sequence: None,
            root_turn_id: None,
            attempt_id: None,
            conversation_only: true,
            limit: Some(2),
        }),
    )
    .await
    .into_response();
    assert_eq!(latest.status(), StatusCode::OK);
    let body = axum::body::to_bytes(latest.into_body(), usize::MAX)
        .await
        .unwrap();
    let latest: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        latest["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["dialogue-page-4", "dialogue-page-5"]
    );
    let cursor = latest["next_before_sequence"].as_u64().unwrap();

    let older = handle_get_session_events(
        State(state),
        Path("dialogue-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            lane: None,
            head_only: false,
            principal_id: None,
            after_sequence: None,
            before_sequence: Some(cursor),
            root_turn_id: None,
            attempt_id: None,
            conversation_only: true,
            limit: Some(2),
        }),
    )
    .await
    .into_response();
    assert_eq!(older.status(), StatusCode::OK);
    let body = axum::body::to_bytes(older.into_body(), usize::MAX)
        .await
        .unwrap();
    let older: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        older["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["dialogue-page-2", "dialogue-page-3"]
    );
}

#[tokio::test]
async fn session_timeline_http_pages_by_first_visible_time_and_validates_cursor() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "timeline-http-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Timeline Pagination".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for ordinal in 1..=3 {
        let id = format!("timeline-http-input-{ordinal}");
        let mut event = Event::new(
            id.clone(),
            "Timeline-Test".to_string(),
            "session_message".to_string(),
            "chat/user_message".to_string(),
            serde_json::Map::from_iter([
                (
                    "context_id".to_string(),
                    json!(runtime.identity().context_id),
                ),
                ("session_id".to_string(), json!("timeline-http-session")),
                ("root_turn_id".to_string(), json!(id)),
                (
                    "client_message_id".to_string(),
                    json!(format!("client-{ordinal}")),
                ),
                ("text".to_string(), json!(format!("message {ordinal}"))),
            ]),
        );
        event.timestamp =
            chrono::Utc::now() - chrono::Duration::minutes(5) + chrono::Duration::seconds(ordinal);
        runtime.publish(event).await.unwrap();
    }
    let latest = handle_get_session_timeline(
        State(Arc::clone(&state)),
        Path("timeline-http-session".to_string()),
        HeaderMap::new(),
        Query(SessionTimelineHttpQuery {
            limit: Some(2),
            ..Default::default()
        }),
    )
    .await;
    assert_eq!(latest.status(), StatusCode::OK);
    let body = axum::body::to_bytes(latest.into_body(), usize::MAX)
        .await
        .unwrap();
    let latest: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(latest["entries"].as_array().unwrap().len(), 2);
    assert_eq!(latest["entries"][0]["entry_id"], "client-2");
    assert_eq!(latest["entries"][1]["entry_id"], "client-3");
    assert_eq!(
        latest["entries"][1]["input_event"]["id"],
        "timeline-http-input-3"
    );
    let exact = handle_get_session_timeline_entry(
        State(Arc::clone(&state)),
        Path(("timeline-http-session".into(), "client-3".into())),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(exact.status(), StatusCode::OK);
    let body = axum::body::to_bytes(exact.into_body(), usize::MAX)
        .await
        .unwrap();
    let exact: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(exact["entry"], latest["entries"][1]);
    let source = handle_session_turn_source(
        State(Arc::clone(&state)),
        Path((
            "timeline-http-session".into(),
            "timeline-http-input-3".into(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(source.status(), StatusCode::OK);
    let body = axum::body::to_bytes(source.into_body(), usize::MAX)
        .await
        .unwrap();
    let source: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(source["input_event"], exact["entry"]["input_event"]);
    let missing = handle_get_session_timeline_entry(
        State(Arc::clone(&state)),
        Path(("timeline-http-session".into(), "missing".into())),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let older = handle_get_session_timeline(
        State(Arc::clone(&state)),
        Path("timeline-http-session".to_string()),
        HeaderMap::new(),
        Query(SessionTimelineHttpQuery {
            before_time_micros: latest["next_before"]["visible_at_micros"].as_i64(),
            before_entry_id: latest["next_before"]["entry_id"]
                .as_str()
                .map(str::to_string),
            limit: Some(2),
            ..Default::default()
        }),
    )
    .await;
    assert_eq!(older.status(), StatusCode::OK);
    let body = axum::body::to_bytes(older.into_body(), usize::MAX)
        .await
        .unwrap();
    let older: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(older["entries"].as_array().unwrap().len(), 1);
    assert_eq!(older["entries"][0]["entry_id"], "client-1");
    assert!(older["next_before"].is_null());
    runtime
        .publish(Event::new(
            "timeline-http-recovery-metadata".into(),
            "Runtime-ProviderRecovery".into(),
            "tool_output".into(),
            "runtime/provider_recovered".into(),
            serde_json::from_value(json!({"context_id":runtime.identity().context_id,
            "session_id":"timeline-http-session","root_turn_id":"timeline-http-input-3",
            "runtime_force_evaluation":true,"dependency_id":"provider",
            "recovery_event_id":"recovery"}))
            .unwrap(),
        ))
        .await
        .unwrap();
    let text_page = handle_get_session_timeline(
        State(Arc::clone(&state)),
        Path("timeline-http-session".into()),
        HeaderMap::new(),
        Query(SessionTimelineHttpQuery {
            text_only: true,
            limit: Some(2),
            ..Default::default()
        }),
    )
    .await;
    assert_eq!(text_page.status(), StatusCode::OK);
    let body = axum::body::to_bytes(text_page.into_body(), usize::MAX)
        .await
        .unwrap();
    let text_page: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(text_page["text_only"], true);
    assert_eq!(text_page["entries"], latest["entries"]);
    assert_eq!(text_page["next_before"], latest["next_before"]);
    let metadata = handle_get_session_timeline_entry(
        State(Arc::clone(&state)),
        Path((
            "timeline-http-session".into(),
            "timeline-http-recovery-metadata".into(),
        )),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await;
    assert_eq!(metadata.status(), StatusCode::OK);
    let malformed = handle_get_session_timeline(
        State(state),
        Path("timeline-http-session".to_string()),
        HeaderMap::new(),
        Query(SessionTimelineHttpQuery {
            before_time_micros: Some(1),
            ..Default::default()
        }),
    )
    .await;
    assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn session_events_http_filters_one_root_without_scanning_other_dialogue() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "root-page-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Root-scoped Events".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (ordinal, root) in ["root-a", "root-b", "root-a"].iter().enumerate() {
        runtime
            .publish(Event::new(
                format!("root-page-{ordinal}"),
                "Root-Page-Test".to_string(),
                "test".to_string(),
                "chat/reply".to_string(),
                serde_json::Map::from_iter([
                    (
                        "context_id".to_string(),
                        json!(runtime.identity().context_id),
                    ),
                    ("session_id".to_string(), json!("root-page-session")),
                    ("root_turn_id".to_string(), json!(root)),
                    (
                        "attempt_id".to_string(),
                        json!(format!("attempt-{ordinal}")),
                    ),
                    ("text".to_string(), json!(format!("reply {ordinal}"))),
                ]),
            ))
            .await
            .unwrap();
    }
    let page = handle_get_session_events(
        State(Arc::clone(&state)),
        Path("root-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            root_turn_id: Some("root-a".to_string()),
            conversation_only: true,
            limit: Some(2),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(page.status(), StatusCode::OK);
    let body = axum::body::to_bytes(page.into_body(), usize::MAX)
        .await
        .unwrap();
    let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        page["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["root-page-0", "root-page-2"]
    );
    let exact_attempt = handle_get_session_events(
        State(Arc::clone(&state)),
        Path("root-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            root_turn_id: Some("root-a".to_string()),
            attempt_id: Some("attempt-0".to_string()),
            limit: Some(10),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(exact_attempt.status(), StatusCode::OK);
    let body = axum::body::to_bytes(exact_attempt.into_body(), usize::MAX)
        .await
        .unwrap();
    let exact_attempt: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(exact_attempt["events"].as_array().unwrap().len(), 1);
    assert_eq!(exact_attempt["events"][0]["id"], "root-page-0");
    let unscoped_attempt = handle_get_session_events(
        State(Arc::clone(&state)),
        Path("root-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            attempt_id: Some("attempt-0".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(unscoped_attempt.status(), StatusCode::BAD_REQUEST);
    let rejected = handle_get_session_events(
        State(state),
        Path("root-page-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            root_turn_id: Some("x".repeat(513)),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn conversation_events_include_durable_tool_lifecycle_and_public_output() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_session(NewSession {
            id: "dialogue-tool-lifecycle-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Dialogue Tool Lifecycle".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    for (id, event_type, topic, payload) in [
        (
            "dialogue-stream-publication",
            "runtime_control",
            "runtime/model_public_output",
            json!({
                "context_id": "context-test",
                "session_id": "dialogue-tool-lifecycle-session",
                "attempt_id": "attempt-publication",
                "thread_kind": "execution",
                "text": "saved stream text",
                "first_visible_at": "2026-10-17T00:00:00Z"
            }),
        ),
        (
            "dialogue-tool-selected",
            "assistant_call",
            "runtime/tool_calls_selected",
            json!({
                "context_id": "context-test",
                "session_id": "dialogue-tool-lifecycle-session",
                "calls": [{
                    "id": "call-list-skills",
                    "name": "list_skills",
                    "arguments": "{}"
                }]
            }),
        ),
        (
            "dialogue-tool-output",
            "tool_output",
            "chat/tool_output",
            json!({
                "context_id": "context-test",
                "session_id": "dialogue-tool-lifecycle-session",
                "tool_call_id": "call-list-skills",
                "tool_name": "list_skills",
                "tool_status": "success",
                "text": "agent-reach"
            }),
        ),
        (
            "dialogue-transfer-output",
            "tool_output",
            "runtime/artifact_transfer_completed",
            json!({
                "context_id": "context-test",
                "session_id": "dialogue-tool-lifecycle-session",
                "tool_call_id": "call-transfer",
                "tool_name": "transfer",
                "tool_status": "success",
                "text": "transfer completed"
            }),
        ),
        (
            "dialogue-internal-projection",
            "tool_output",
            "context/projected_observation",
            json!({
                "context_id": "context-test",
                "session_id": "dialogue-tool-lifecycle-session",
                "tool_call_id": "internal-projection"
            }),
        ),
    ] {
        runtime
            .publish(Event::new(
                id.to_string(),
                "Dialogue-Tool-Lifecycle-Test".to_string(),
                event_type.to_string(),
                topic.to_string(),
                payload.as_object().unwrap().clone(),
            ))
            .await
            .unwrap();
    }

    let response = handle_get_session_events(
        State(state),
        Path("dialogue-tool-lifecycle-session".to_string()),
        HeaderMap::new(),
        Query(EventQuery {
            lane: None,
            head_only: false,
            principal_id: None,
            after_sequence: None,
            before_sequence: None,
            root_turn_id: None,
            attempt_id: None,
            conversation_only: true,
            limit: Some(10),
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![
            "dialogue-stream-publication",
            "dialogue-tool-selected",
            "dialogue-tool-output",
            "dialogue-transfer-output"
        ]
    );
}

#[tokio::test]
async fn agent_and_independent_session_endpoints_preserve_lifecycle_semantics() {
    let (_database, state, runtime) = test_state().await;
    let create_agent = handle_create_agent(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateAgentRequest {
            id: Some("agent-fresh".to_string()),
            title: Some("Fresh Agent".to_string()),
            root_context_id: Some("context-fresh".to_string()),
            root_context_title: Some("Fresh Root".to_string()),
            initial_session_id: Some("session-fresh".to_string()),
            initial_session_title: Some("Fresh Session".to_string()),
        }),
    )
    .await
    .into_response();
    assert_eq!(create_agent.status(), StatusCode::CREATED);
    let fresh_agent = runtime.get_agent("agent-fresh").await.unwrap().unwrap();
    assert_eq!(fresh_agent.root_context_id, "context-fresh");
    assert!(runtime
        .list_context_sessions("context-fresh", true)
        .await
        .unwrap()
        .iter()
        .any(|session| session.id == "session-fresh"));
    let initially_unconfigured = handle_get_agent_provider_bindings(
        State(Arc::clone(&state)),
        Path("agent-fresh".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(initially_unconfigured.status(), StatusCode::OK);
    let body = axum::body::to_bytes(initially_unconfigured.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["bindings"].as_array().unwrap().len(), 0);

    let account_id = "shared-test-account".to_string();
    let mut provider_catalog = runtime.provider_catalog_config().unwrap();
    provider_catalog.auth_accounts.insert(
        account_id.clone(),
        AuthAccountConfig {
            auth_adapter: "none".to_string(),
            ..AuthAccountConfig::default()
        },
    );
    runtime
        .replace_provider_catalog(provider_catalog)
        .await
        .unwrap();
    let associated = handle_bind_agent_provider_account(
        State(Arc::clone(&state)),
        Path(("agent-fresh".to_string(), account_id.clone())),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(associated.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .agent_provider_bindings("agent-fresh")
            .await
            .unwrap()
            .bindings[0]
            .account_id,
        account_id
    );
    let removed = handle_unbind_agent_provider_account(
        State(Arc::clone(&state)),
        Path(("agent-fresh".to_string(), account_id)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(removed.status(), StatusCode::OK);
    assert!(runtime
        .agent_provider_bindings("agent-fresh")
        .await
        .unwrap()
        .bindings
        .is_empty());

    let shared = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("source-session".to_string()),
            agent_id: Some("agent-test".to_string()),
            parent_session_id: None,
            title: Some("Source".to_string()),
            mount: Some(ContextMountRequest::ExistingContext {
                context_id: "context-test".to_string(),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(shared.status(), StatusCode::CREATED);

    let independent = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("session-independent".to_string()),
            agent_id: None,
            parent_session_id: None,
            title: Some("Independent".to_string()),
            mount: Some(ContextMountRequest::NewContextFromMind {
                source_context_id: "context-test".to_string(),
                source_version: Some(0),
                context_id: Some("context-independent".to_string()),
                context_title: Some("Inherited Mind".to_string()),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(independent.status(), StatusCode::CREATED);
    let target = runtime
        .get_context("context-independent")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(target.seed_context_id.as_deref(), Some("context-test"));
    assert_eq!(target.seed_context_version, Some(0));
    let target_sessions = runtime
        .list_context_sessions("context-independent", true)
        .await
        .unwrap();
    assert_eq!(target_sessions.len(), 1);
    assert_eq!(target_sessions[0].id, "session-independent");

    let mismatched_mount = handle_create_session(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(CreateSessionRequest {
            initial_evaluation: None,
            id: Some("wrong-agent-session".to_string()),
            agent_id: Some("agent-fresh".to_string()),
            parent_session_id: None,
            title: None,
            mount: Some(ContextMountRequest::ExistingContext {
                context_id: "context-test".to_string(),
            }),
            context_sharing: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(mismatched_mount.status(), StatusCode::CONFLICT);
}

#[test]
fn clean_slate_admin_namespace_and_query_token_invariants_hold() {
    let web_src = include_str!("../../web.rs");
    let admin_src = include_str!("../admin.rs");
    let auth_src = include_str!("../auth.rs");
    let coord_src = include_str!("../coordination.rs");
    let edge_src = include_str!("../edge.rs");
    let obj_src = include_str!("../objectives.rs");
    let prov_src = include_str!("../providers.rs");
    let recall_src = include_str!("../recall.rs");
    let sess_src = include_str!("../sessions.rs");
    let types_src = include_str!("../types.rs");
    let ws_src = include_str!("../ws.rs");
    let io_src = include_str!("../../web_session_io.rs");
    let traj_src = include_str!("../../web_trajectories.rs");
    let lanes_src = include_str!("../../web_session_lanes.rs");

    let all_web_sources = [
        ("web.rs", web_src),
        ("web/admin.rs", admin_src),
        ("web/auth.rs", auth_src),
        ("web/coordination.rs", coord_src),
        ("web/edge.rs", edge_src),
        ("web/objectives.rs", obj_src),
        ("web/providers.rs", prov_src),
        ("web/recall.rs", recall_src),
        ("web/sessions.rs", sess_src),
        ("web/types.rs", types_src),
        ("web/ws.rs", ws_src),
        ("web_session_io.rs", io_src),
        ("web_trajectories.rs", traj_src),
        ("web_session_lanes.rs", lanes_src),
    ];

    // 1. Zero structs declare a bare `token` or `query_token` field, zero Query structs
    //    declare any `*token*` field, and zero handlers/helpers take `query_token`.
    let mut checked_query_structs = 0usize;
    for (name, src) in all_web_sources {
        let prod_part = src.split("\n#[cfg(test)]").next().unwrap_or(src);
        assert!(
            !prod_part.contains("query_token"),
            "{name} still references legacy `query_token` parameter or field"
        );
        assert!(
            !prod_part.contains("AgentRom") && !prod_part.contains("agent_rom"),
            "{name} still references legacy AgentRom/agent_rom symbol"
        );

        let mut extracted_query_types = std::collections::BTreeSet::new();
        for chunk in prod_part.split("Query<").skip(1) {
            if let Some(ty) = chunk
                .split('>')
                .next()
                .and_then(|raw| raw.trim().rsplit("::").next())
            {
                extracted_query_types.insert(ty.trim().to_string());
            }
        }

        for chunk in prod_part.split("struct ").skip(1) {
            let struct_name = chunk
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or("");
            if struct_name.is_empty() {
                continue;
            }
            let Some(after_open) = chunk.split('{').nth(1) else {
                continue;
            };
            let Some(body) = after_open.split('}').next() else {
                continue;
            };
            let is_query_struct =
                struct_name.ends_with("Query") || extracted_query_types.contains(struct_name);
            if is_query_struct {
                checked_query_structs += 1;
            }
            for raw_line in body.lines() {
                let line = raw_line.split("//").next().unwrap_or("").trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let Some((lhs, _rhs)) = line.split_once(':') else {
                    continue;
                };
                let field_name = lhs.split_whitespace().last().unwrap_or("").trim();
                assert!(
                    field_name != "token" && field_name != "query_token",
                    "{name} struct `{struct_name}` still declares forbidden field `{field_name}`"
                );
                if is_query_struct {
                    assert!(
                        !field_name.to_ascii_lowercase().contains("token"),
                        "{name} Query struct `{struct_name}` declares URL token field `{field_name}`"
                    );
                }
            }
        }
    }
    assert!(
        checked_query_structs >= 20,
        "expected to inspect at least 20 Query structs, inspected {checked_query_structs}"
    );

    // 2. Every handler gated at entry by `if !is_operator_authorized(` (in web.rs or web_trajectories.rs)
    // must only be mounted under `/api/admin/*` (or `/metrics`).
    let mut operator_only_handlers = std::collections::BTreeSet::new();
    for (_name, src) in all_web_sources {
        let prod_part = src.split("\n#[cfg(test)]").next().unwrap_or(src);
        for chunk in prod_part.split("async fn ") {
            let Some(fn_name) = chunk
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .filter(|n| n.starts_with("handle_"))
            else {
                continue;
            };
            let body = chunk.split('{').nth(1).unwrap_or("");
            let head: String = body.lines().take(12).collect::<Vec<_>>().join("\n");
            if head.contains("if !is_operator_authorized(") {
                operator_only_handlers.insert(fn_name.to_string());
            }
        }
    }
    assert!(
        operator_only_handlers.len() >= 40,
        "expected at least 40 operator-only handlers, found {}",
        operator_only_handlers.len()
    );

    let router_section = web_src
        .split("let app = Router::new()")
        .nth(1)
        .and_then(|s| s.split(".fallback(").next())
        .expect("Router::new() section");
    let custom_section = web_src
        .split("fn custom_operator_routes()")
        .nth(1)
        .and_then(|s| s.split("\nfn ").next())
        .expect("custom_operator_routes section");
    let combined_routes = format!("{router_section}\n{custom_section}");
    for segment in combined_routes.split(".route(").skip(1) {
        let Some(first_quote) = segment.find('"') else {
            continue;
        };
        let rest = &segment[first_quote + 1..];
        let Some(end_quote) = rest.find('"') else {
            continue;
        };
        let path = &rest[..end_quote];
        let call_part = rest[end_quote + 1..]
            .split(".layer(")
            .next()
            .unwrap_or(&rest[end_quote + 1..]);
        for handler in &operator_only_handlers {
            let needle_plain = format!("({handler})");
            let needle_mod = format!("::{handler})");
            if call_part.contains(&needle_plain) || call_part.contains(&needle_mod) {
                assert!(
                    path == "/metrics" || path.starts_with("/api/admin/"),
                    "operator-only handler `{handler}` mounted outside /api/admin/* at `{path}`"
                );
            }
        }
    }
}

#[tokio::test]
async fn session_policy_split_context_merge_and_turn_cancel_routes_behave_cleanly() {
    let temp = tempfile::TempDir::new().unwrap();
    let (_state, runtime) =
        test_state_at_with_workers(&temp.path().join("clean_slate_routes.sqlite"), true).await;
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{addr}");
    let server = Server::new(
        runtime,
        ServerDefaults {
            agent_id: "agent-test".into(),
            context_id: "context-test".into(),
        },
    )
    .with_identity(ServerIdentityConfig {
        mode: ServerIdentityMode::TrustedGateway,
        provider_id: "clean-slate-gw".into(),
        service_token_env: "MORPHZ_CLEAN_SLATE_GW_TEST".into(),
    });
    server
        .start_with_auth_tokens(
            &addr,
            Some("dash-secret-token".into()),
            Some("gw-secret-token".into()),
        )
        .await
        .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Create session via gateway principal (defaults to shared; supports atomic isolated creation)
    let create_resp = client
        .post(format!("{base_url}/api/sessions"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"id":"sess-clean","title":"Initial"}))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let create_json: serde_json::Value = create_resp.json().await.unwrap();
    assert_eq!(create_json["context_sharing"], "shared");

    let create_isolated_resp = client
        .post(format!("{base_url}/api/sessions"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({
            "id": "sess-isolated",
            "title": "Private Initial",
            "context_sharing": "isolated",
            "mount": {
                "type": "existing_context",
                "context_id": "context-test"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_isolated_resp.status(), StatusCode::CREATED);
    let isolated_json: serde_json::Value = create_isolated_resp.json().await.unwrap();
    assert_eq!(isolated_json["context_sharing"], "isolated");

    let invalid_create_sharing = client
        .post(format!("{base_url}/api/sessions"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"id":"sess-bad-sharing","title":"Bad","context_sharing":"read_only"}))
        .send()
        .await
        .unwrap();
    assert!(matches!(
        invalid_create_sharing.status(),
        StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
    ));

    // 1. PATCH /api/sessions/:id rejects policy fields via deny_unknown_fields
    let bad_patch = client
        .patch(format!("{base_url}/api/sessions/sess-clean"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"permission_mode":"request_approval"}))
        .send()
        .await
        .unwrap();
    assert!(
        matches!(
            bad_patch.status(),
            StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
        ),
        "expected 400/422 for unknown field on PATCH /api/sessions/:id, got {}",
        bad_patch.status()
    );

    // 2. PATCH /api/sessions/:id/policy updates all public policy fields, rejects invalid enums,
    //    allows owning Principal & Operator on `context_sharing`, and forbids non-owning Principals.
    for mode in ["request_approval", "auto_review", "full_access"] {
        let set_policy = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"permission_mode": mode}))
            .send()
            .await
            .unwrap();
        assert_eq!(set_policy.status(), StatusCode::OK);
        let set_json: serde_json::Value = set_policy.json().await.unwrap();
        assert_eq!(set_json["permission_mode"], mode);
    }

    let reject_custom = client
        .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"permission_mode":"custom"}))
        .send()
        .await
        .unwrap();
    assert_eq!(reject_custom.status(), StatusCode::BAD_REQUEST);

    for sandbox in ["workspace-write", "danger-full-access"] {
        let set_sbx = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"sandbox_mode": sandbox}))
            .send()
            .await
            .unwrap();
        assert_eq!(set_sbx.status(), StatusCode::OK);
        let sbx_json: serde_json::Value = set_sbx.json().await.unwrap();
        assert_eq!(sbx_json["sandbox_mode"], sandbox);
    }

    for invalid_sbx in ["read_only", "workspace_write", "full_access"] {
        let bad_sbx = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"sandbox_mode": invalid_sbx}))
            .send()
            .await
            .unwrap();
        assert!(
            matches!(
                bad_sbx.status(),
                StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
            ),
            "expected 400/422 for invalid sandbox_mode `{invalid_sbx}`, got {}",
            bad_sbx.status()
        );
    }

    let inherit_policy = client
        .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"permission_mode":"inherit","default_target_id":"inherit"}))
        .send()
        .await
        .unwrap();
    assert_eq!(inherit_policy.status(), StatusCode::OK);
    let inherit_json: serde_json::Value = inherit_policy.json().await.unwrap();
    assert!(inherit_json["permission_mode"].is_null());
    assert!(inherit_json["default_target_id"].is_null());

    let foreign_sharing_forbidden = client
        .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "bob")
        .json(&json!({"context_sharing":"isolated"}))
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_sharing_forbidden.status(), StatusCode::FORBIDDEN);

    for sharing in ["isolated", "shared"] {
        let owner_sharing_ok = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"context_sharing": sharing}))
            .send()
            .await
            .unwrap();
        assert_eq!(owner_sharing_ok.status(), StatusCode::OK);
        let sharing_json: serde_json::Value = owner_sharing_ok.json().await.unwrap();
        assert_eq!(sharing_json["context_sharing"], sharing);
    }

    let invalid_sharing = client
        .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
        .bearer_auth("dash-secret-token")
        .json(&json!({"context_sharing":"read_only"}))
        .send()
        .await
        .unwrap();
    assert!(matches!(
        invalid_sharing.status(),
        StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
    ));

    for sharing in ["isolated", "shared"] {
        let sharing_ok = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("dash-secret-token")
            .json(&json!({"context_sharing": sharing}))
            .send()
            .await
            .unwrap();
        assert_eq!(sharing_ok.status(), StatusCode::OK);
        let sharing_json: serde_json::Value = sharing_ok.json().await.unwrap();
        assert_eq!(sharing_json["context_sharing"], sharing);
    }

    // 3. GET /api/sessions/:id/context returns structured projection; /context/projection is 404;
    //    /api/admin/sessions/:id/context-encoding requires operator token.
    let ctx_resp = client
        .get(format!("{base_url}/api/sessions/sess-clean/context"))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .send()
        .await
        .unwrap();
    assert_eq!(ctx_resp.status(), StatusCode::OK);
    let ctx_json: serde_json::Value = ctx_resp.json().await.unwrap();
    assert!(ctx_json["state"]["frames"].is_array());

    let old_proj = client
        .get(format!(
            "{base_url}/api/sessions/sess-clean/context/projection"
        ))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .send()
        .await
        .unwrap();
    assert_eq!(old_proj.status(), StatusCode::NOT_FOUND);

    let enc_denied = client
        .get(format!(
            "{base_url}/api/admin/sessions/sess-clean/context-encoding"
        ))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .send()
        .await
        .unwrap();
    assert_eq!(enc_denied.status(), StatusCode::UNAUTHORIZED);

    let enc_ok = client
        .get(format!(
            "{base_url}/api/admin/sessions/sess-clean/context-encoding"
        ))
        .bearer_auth("dash-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(enc_ok.status(), StatusCode::OK);
    let enc_json: serde_json::Value = enc_ok.json().await.unwrap();
    let encoding = enc_json["encoding"].as_str().unwrap();
    assert!(
        encoding.contains("(isolated 1)"),
        "isolated session `sess-isolated` created in the same context must be excluded from `sess-clean` working set: {encoding}"
    );
    assert!(
        !encoding.contains("sess-isolated"),
        "isolated session `sess-isolated` must not leak into `sess-clean` working set projection"
    );

    // 4. POST /api/sessions/:id/turns/:root/thread is 405 Method Not Allowed, while /cancel routes to cancel handler (404 for nonexistent turn).
    let old_turn_post = client
        .post(format!(
            "{base_url}/api/sessions/sess-clean/turns/nonexistent-root/thread"
        ))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"expected_revision":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(old_turn_post.status(), StatusCode::METHOD_NOT_ALLOWED);

    let new_turn_cancel = client
        .post(format!(
            "{base_url}/api/sessions/sess-clean/turns/nonexistent-root/cancel"
        ))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "alice")
        .json(&json!({"expected_revision":1}))
        .send()
        .await
        .unwrap();
    assert_eq!(new_turn_cancel.status(), StatusCode::NOT_FOUND);

    server.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn concurrent_session_title_patch_does_not_overwrite_isolated_policy() {
    let temp = tempfile::TempDir::new().unwrap();
    let (_state, runtime) =
        test_state_at_with_workers(&temp.path().join("concurrent_patch.sqlite"), true).await;
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{addr}");
    let server = Server::new(
        runtime,
        ServerDefaults {
            agent_id: "agent-test".into(),
            context_id: "context-test".into(),
        },
    )
    .with_identity(ServerIdentityConfig {
        mode: ServerIdentityMode::TrustedGateway,
        provider_id: "concurrent-gw".into(),
        service_token_env: "MORPHZ_CONCURRENT_GW_TEST".into(),
    });
    server
        .start_with_auth_tokens(
            &addr,
            Some("dash-secret-token".into()),
            Some("gw-secret-token".into()),
        )
        .await
        .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    for i in 0..10 {
        let sid = format!("sess-http-race-{i}");
        let create_resp = client
            .post(format!("{base_url}/api/sessions"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"id": sid, "title": format!("Initial-{i}")}))
            .send()
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);

        let patch_policy_req = client
            .patch(format!("{base_url}/api/sessions/{sid}/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"context_sharing": "isolated"}))
            .send();
        let patch_title_req = client
            .patch(format!("{base_url}/api/sessions/{sid}"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"title": "Renamed concurrently"}))
            .send();
        let (policy_resp, title_resp) = tokio::join!(patch_policy_req, patch_title_req);
        assert_eq!(policy_resp.unwrap().status(), StatusCode::OK);
        assert_eq!(title_resp.unwrap().status(), StatusCode::OK);

        let get_resp = client
            .get(format!("{base_url}/api/sessions/{sid}"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);
        let session_json: serde_json::Value = get_resp.json().await.unwrap();
        assert_eq!(
            session_json["title"], "Renamed concurrently",
            "title must reflect concurrent PATCH /api/sessions/{sid}"
        );
        assert_eq!(
            session_json["context_sharing"], "isolated",
            "concurrent title update must not overwrite isolated policy on {sid}"
        );
    }

    server.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn thread_inspection_records_http_accepts_numeric_limit_and_returns_jobs() {
    let temp = tempfile::TempDir::new().unwrap();
    let (_state, runtime) =
        test_state_at_with_workers(&temp.path().join("thread_inspection_http.sqlite"), false).await;
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{addr}");
    let server = Server::new(
        runtime.clone(),
        ServerDefaults {
            agent_id: "agent-test".into(),
            context_id: "context-test".into(),
        },
    )
    .with_identity(ServerIdentityConfig {
        mode: ServerIdentityMode::TrustedGateway,
        provider_id: "inspection-http-test".into(),
        service_token_env: "MORPHZ_INSPECTION_HTTP_TEST".into(),
    });
    server
        .start_with_auth_tokens(
            &addr,
            Some("dash-secret-token".into()),
            Some("gw-secret-token".into()),
        )
        .await
        .unwrap();

    let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
        .await
        .unwrap();
    runtime
        .ensure_agent(crate::memory::NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Inspection HTTP Test Agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(crate::memory::NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Inspection HTTP Test Context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "inspection-http-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Inspection HTTP Test".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "inspection-http-thread".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "inspection-http-session".to_string(),
            initiating_principal_id: Some(runtime.identity().principal_id.clone()),
            root_turn_id: "inspection-http-root".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation = crate::memory::ActivationStore::ensure_thread_activation(
        &store,
        crate::memory::NewThreadActivation {
            id: "inspection-http-activation".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "inspection-http-session".to_string(),
            initiating_principal_id: Some(runtime.identity().principal_id.clone()),
            trigger_event_id: "inspection-http-trigger".to_string(),
            trigger_sequence: 1,
            trigger_kind: "synthetic".to_string(),
            parent_activation_id: None,
            root_turn_id: "inspection-http-root".to_string(),
        },
    )
    .await
    .unwrap();
    crate::memory::ExecutionJobStore::create_execution_job(
        &store,
        crate::memory::NewExecutionJob {
            id: "inspection-http-job".to_string(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "inspection-http-session".to_string(),
            initiating_principal_id: Some(runtime.identity().principal_id.clone()),
            target_id: "target-default".to_string(),
            tool_call_id: "inspection-http-call".to_string(),
            tool_name: "read".to_string(),
            request: json!({"path": "/workspace/notes.md"}),
            retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for query_suffix in ["kind=jobs&limit=32", "kind=jobs"] {
        let resp = client
            .get(format!(
                "{base_url}/api/admin/contexts/{}/threads/{}/records?{query_suffix}",
                thread.context_id, thread.id
            ))
            .bearer_auth("dash-secret-token")
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "records route must accept {query_suffix} instead of failing with Invalid request"
        );
        let payload: serde_json::Value = resp.json().await.unwrap();
        let jobs = payload["jobs"].as_array().unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["job"]["tool_name"], json!("read"));
        assert_eq!(jobs[0]["job"]["target_id"], json!("target-default"));
        assert_eq!(jobs[0]["job"]["status"], json!("queued"));
    }

    server.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn cognitive_version_http_routes_paginate_inspect_and_rewind_idempotently() {
    let temp = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.storage.cognitive_versions = Some(true);
    let db_path = temp.path().join("cognitive_http.sqlite");
    config.storage.sqlite.path = db_path.to_string_lossy().into_owned();
    config.background_task.artifact_dir =
        temp.path().join("artifacts").to_string_lossy().into_owned();
    config.permissions.workspace_root = temp.path().to_string_lossy().into_owned();
    let (_state, runtime) =
        test_state_at_with_config_auth_and_secrets(&db_path, true, config, None, None).await;
    runtime.start().await.unwrap();

    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let addr = format!("127.0.0.1:{port}");
    let base_url = format!("http://{addr}");
    let server = Server::new(
        runtime.clone(),
        ServerDefaults {
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
        },
    )
    .with_identity(ServerIdentityConfig {
        mode: ServerIdentityMode::TrustedGateway,
        provider_id: "cog-http-test".into(),
        service_token_env: "MORPHZ_COG_HTTP_TEST".into(),
    });
    server
        .start_with_auth_tokens(
            &addr,
            Some("dash-secret-token".into()),
            Some("gw-secret-token".into()),
        )
        .await
        .unwrap();

    let sess = runtime
        .ensure_session(NewSession {
            id: "http-cog-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "HTTP Cognitive Version".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let turn1 = sess
        .send("http prompt one", "User", Some("http-c-1".into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(8), async {
        while runtime.cognitive_version_counts().unwrap().0 < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let _ = runtime
        .wait_for_turn_reply(sess.id(), &turn1.event_id, Duration::from_secs(8))
        .await
        .unwrap();
    let turn2 = sess
        .send("http prompt two", "User", Some("http-c-2".into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(8), async {
        while runtime.cognitive_version_counts().unwrap().0 < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Unauthenticated fails closed
    let unauth = client
        .get(format!(
            "{base_url}/api/sessions/{}/cognitive-versions",
            sess.id()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Mismatched principal header fails closed
    let bad_principal = client
        .get(format!(
            "{base_url}/api/sessions/{}/cognitive-versions",
            sess.id()
        ))
        .bearer_auth("gw-secret-token")
        .header("x-morphz-principal", "foreign-principal")
        .send()
        .await
        .unwrap();
    assert!(
        bad_principal.status() == StatusCode::FORBIDDEN
            || bad_principal.status() == StatusCode::NOT_FOUND
    );

    // Paginated list
    let list_res = client
        .get(format!(
            "{base_url}/api/sessions/{}/cognitive-versions?limit=1",
            sess.id()
        ))
        .bearer_auth("dash-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(list_res.status(), StatusCode::OK);
    let page1: serde_json::Value = list_res.json().await.unwrap();
    assert_eq!(page1["items"].as_array().unwrap().len(), 1);
    assert!(page1["next_before_created"].is_string());
    assert!(page1["next_before_event_id"].is_string());

    // Point inspection
    let inspect_res = client
        .get(format!(
            "{base_url}/api/sessions/{}/cognitive-versions/{}?client_message_id=http-c-2",
            sess.id(),
            turn2.event_id
        ))
        .bearer_auth("dash-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(inspect_res.status(), StatusCode::OK);
    let summary: serde_json::Value = inspect_res.json().await.unwrap();
    assert_eq!(summary["available"], json!(true));
    assert_eq!(summary["event_id"], json!(turn2.event_id));

    // Rewind + idempotent replay
    let body = json!({
        "client_message_id": "http-c-2",
        "event_id": turn2.event_id,
        "command_id": "cmd-http-rewind-1",
        "title": "HTTP Fork Title",
        "summarize_external_material": true
    });
    let rw1 = client
        .post(format!(
            "{base_url}/api/sessions/{}/cognitive-rewind",
            sess.id()
        ))
        .bearer_auth("dash-secret-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(rw1.status(), StatusCode::OK);
    let r1: serde_json::Value = rw1.json().await.unwrap();
    assert_eq!(r1["duplicate"], json!(false));

    let rw2 = client
        .post(format!(
            "{base_url}/api/sessions/{}/cognitive-rewind",
            sess.id()
        ))
        .bearer_auth("dash-secret-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(rw2.status(), StatusCode::OK);
    let r2: serde_json::Value = rw2.json().await.unwrap();
    assert_eq!(r2["duplicate"], json!(true));
    assert_eq!(r2["session_id"], r1["session_id"]);
    assert_eq!(r2["context_id"], r1["context_id"]);

    server.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn context_working_set_selects_most_recent_active_session_via_bounded_query() {
    let (_database, state, runtime) = test_state().await;
    runtime
        .ensure_agent(NewAgent {
            id: "agent-ws-bounded".into(),
            title: "Bounded".into(),
            root_context_id: "ctx-ws-bounded".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "ctx-ws-bounded".into(),
            agent_id: "agent-ws-bounded".into(),
            title: "Bounded".into(),
        })
        .await
        .unwrap();
    let older = runtime
        .ensure_session(NewSession {
            id: "sess-older".into(),
            agent_id: "agent-ws-bounded".into(),
            context_id: "ctx-ws-bounded".into(),
            parent_session_id: None,
            title: "Older".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let newer = runtime
        .ensure_session(NewSession {
            id: "sess-newer".into(),
            agent_id: "agent-ws-bounded".into(),
            context_id: "ctx-ws-bounded".into(),
            parent_session_id: None,
            title: "Newer".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let archived = runtime
        .ensure_session(NewSession {
            id: "sess-archived".into(),
            agent_id: "agent-ws-bounded".into(),
            context_id: "ctx-ws-bounded".into(),
            parent_session_id: None,
            title: "Archived".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let t0 = chrono::Utc::now();
    runtime
        .touch_session(older.id(), t0 - chrono::TimeDelta::seconds(30))
        .await
        .unwrap();
    runtime.touch_session(newer.id(), t0).await.unwrap();
    runtime
        .touch_session(archived.id(), t0 + chrono::TimeDelta::seconds(60))
        .await
        .unwrap();
    runtime
        .update_session(
            archived.id(),
            SessionUpdate {
                status: Some(SessionStatus::Archived),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Explicit archived session_id is rejected via point read.
    let rejected = handle_get_context_working_set(
        State(Arc::clone(&state)),
        Path("ctx-ws-bounded".to_string()),
        HeaderMap::new(),
        Query(AuthQuery {
            session_id: Some(archived.id().to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);

    // Omitting session_id selects the most recently active non-archived Session via bounded limit=1 query.
    let default_resp = handle_get_context_working_set(
        State(Arc::clone(&state)),
        Path("ctx-ws-bounded".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(default_resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(default_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["active_session_id"], json!(newer.id()));
}
