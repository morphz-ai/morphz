use super::*;

#[tokio::test]
async fn dashboard_reasoning_control_persists_for_restart_and_changes_subsequent_requests() {
    let (_database, state, runtime) = test_state().await;
    let managed_config_path = state.managed_config_path.clone().unwrap();
    let response = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: None,
            reasoning_effort: Some("none".to_string()),
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();

    if response.status() != StatusCode::OK {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        panic!(
            "unexpected inference response {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    assert_eq!(runtime.reasoning_effort(), Some(ReasoningEffort::Off));
    assert_eq!(runtime.config().llm.reasoning_effort, None);
    let managed = std::fs::read_to_string(managed_config_path).unwrap();
    assert!(managed.contains("reasoning_effort = \"none\""));
}

#[tokio::test]
async fn dashboard_exposes_only_native_grok_45_effort_levels_and_rejects_max() {
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let mut config = AppConfig::default();
    config.llm.model = "grok-route".to_string();
    config.provider_instances.insert(
        "xai-subscription".to_string(),
        ProviderInstanceConfig {
            adapter: "xai-subscription".to_string(),
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
            accounts: vec!["xai-account".to_string()],
            ..ProviderInstanceConfig::default()
        },
    );
    config.auth_accounts.insert(
        "xai-account".to_string(),
        AuthAccountConfig {
            auth_adapter: "none".to_string(),
            provider: Some("xai-subscription".to_string()),
            ..AuthAccountConfig::default()
        },
    );
    config.model_routes.insert(
        "grok-route".to_string(),
        crate::config::ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "xai-subscription".to_string(),
                account: Some("xai-account".to_string()),
                model: "grok-4.5".to_string(),
                ..crate::config::ModelRouteCandidateConfig::default()
            }],
            ..crate::config::ModelRouteConfig::default()
        },
    );
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&database_path, false, config, None, None).await;

    let options = runtime.inference_model_options().await.unwrap();
    assert_eq!(
        options[0].supported_reasoning_efforts.as_deref(),
        Some(["low".to_string(), "medium".to_string(), "high".to_string()].as_slice())
    );

    let response = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("grok-route".to_string()),
            reasoning_effort: Some("max".to_string()),
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body = String::from_utf8_lossy(&body);
    assert!(body.contains("supports only: low, medium, high"));
    assert_eq!(runtime.reasoning_effort(), None);
}

#[tokio::test]
async fn provider_catalog_http_mutations_compose_before_runtime_restart() {
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let (state, _runtime) = test_state_at_with_workers(&database_path, false).await;
    let managed_config_path = state.managed_config_path.clone().unwrap();
    let provider = ProviderInstanceConfig {
        adapter: "openai-compatible".to_string(),
        protocol: crate::config::ModelProtocol::OpenaiResponses,
        base_url: "http://localhost:9911/v1".to_string(),
        ..ProviderInstanceConfig::default()
    };
    let response = handle_put_provider_instance_config(
        State(Arc::clone(&state)),
        Path("secondary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(provider.clone()),
    )
    .await
    .into_response();
    if response.status() != StatusCode::OK {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        panic!(
            "unexpected provider mutation response {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }

    let account = AuthAccountConfig {
        auth_adapter: "none".to_string(),
        provider: Some("secondary".to_string()),
        label: Some("Local anonymous".to_string()),
        ..AuthAccountConfig::default()
    };
    let response = handle_put_auth_account_config(
        State(Arc::clone(&state)),
        Path("secondary-local".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(account),
    )
    .await
    .into_response();
    if response.status() != StatusCode::OK {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        panic!(
            "unexpected account mutation response {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }

    let response = handle_put_provider_instance_config(
        State(Arc::clone(&state)),
        Path("secondary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ProviderInstanceConfig {
            accounts: vec!["secondary-local".to_string()],
            ..provider
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);

    let response = handle_put_model_route_config(
        State(state),
        Path("coding-secondary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ModelRouteConfig {
            aliases: vec!["secondary/coding".to_string()],
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "secondary".to_string(),
                model: "coding-model".to_string(),
                ..crate::config::ModelRouteCandidateConfig::default()
            }],
            ..ModelRouteConfig::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);

    let managed: AppConfig =
        toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
    assert_eq!(
        managed.provider_instances["secondary"].accounts,
        ["secondary-local"]
    );
    assert_eq!(
        managed.auth_accounts["secondary-local"].provider.as_deref(),
        Some("secondary")
    );
    assert_eq!(
        managed.model_routes["coding-secondary"].aliases,
        ["secondary/coding"]
    );
}

#[tokio::test]
async fn dashboard_auto_review_model_is_hot_applied_persisted_and_removable() {
    let (_database, state, runtime) = test_state().await;
    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    assert_eq!(
        snapshot.reviewer,
        crate::permission::ReviewerKind::AutoReview
    );
    assert_eq!(snapshot.auto_review_model, None);
    let route_id = snapshot
        .model_routes
        .keys()
        .next()
        .cloned()
        .expect("fixture provider must expose one route");

    let response = handle_update_auto_review_model(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateAutoReviewModelRequest {
            model: Some(route_id.clone()),
        }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        runtime.auto_review_model().as_deref(),
        Some(route_id.as_str())
    );
    assert_eq!(
        runtime
            .provider_control_snapshot()
            .await
            .unwrap()
            .auto_review_model
            .as_deref(),
        Some(route_id.as_str())
    );
    let managed_path = state.managed_config_path.as_deref().unwrap();
    let persisted: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
    assert_eq!(
        persisted.permissions.auto_review_model.as_deref(),
        Some(route_id.as_str())
    );

    let response = handle_update_auto_review_model(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateAutoReviewModelRequest { model: None }),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(runtime.auto_review_model(), None);
    let restored: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
    assert_eq!(restored.permissions.auto_review_model, None);
}

#[tokio::test]
async fn agent_provider_policy_operator_api_and_catalog_saves_preserve_exclusions() {
    let temp = tempfile::tempdir().unwrap();
    let (mut state, runtime) =
        test_state_at_with_workers(&temp.path().join("runtime.db"), false).await;
    Arc::get_mut(&mut state).unwrap().auth_token = Some("dashboard-secret".into());
    runtime.start().await.unwrap();
    let mut config = runtime.provider_catalog_config().unwrap();
    for id in ["account-a", "account-b"] {
        config.auth_accounts.insert(
            id.into(),
            AuthAccountConfig {
                auth_adapter: "none".into(),
                ..Default::default()
            },
        );
    }
    runtime
        .replace_provider_catalog(config.clone())
        .await
        .unwrap();
    let mode = crate::memory::AgentProviderPolicyMode::Restricted;
    let unauthorized = handle_set_agent_provider_policy(
        State(state.clone()),
        Path("agent-test".into()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutAgentProviderPolicyRequest {
            mode,
            accounts: vec![],
            expected_revision: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let restricted = handle_set_agent_provider_policy(
        State(state.clone()),
        Path("agent-test".into()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(PutAgentProviderPolicyRequest {
            mode,
            accounts: vec!["account-a".into()],
            expected_revision: Some(1),
        }),
    )
    .await
    .into_response();
    assert_eq!(restricted.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .agent_provider_bindings("agent-test")
            .await
            .unwrap()
            .bindings
            .len(),
        1
    );
    let inherit = crate::memory::AgentProviderPolicyMode::Inherit;
    let stale = handle_set_agent_provider_policy(
        State(state.clone()),
        Path("agent-test".into()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(PutAgentProviderPolicyRequest {
            mode: inherit,
            accounts: vec![],
            expected_revision: Some(1),
        }),
    )
    .await
    .into_response();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    for (mode, accounts) in [
        (inherit, vec!["account-a".into()]),
        (mode, vec!["missing".into()]),
    ] {
        let invalid = handle_set_agent_provider_policy(
            State(state.clone()),
            Path("agent-test".into()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(PutAgentProviderPolicyRequest {
                mode,
                accounts,
                expected_revision: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }
    let restored = handle_set_agent_provider_policy(
        State(state.clone()),
        Path("agent-test".into()),
        dashboard_headers(),
        Query(AuthQuery::default()),
        Json(PutAgentProviderPolicyRequest {
            mode: inherit,
            accounts: vec![],
            expected_revision: Some(2),
        }),
    )
    .await
    .into_response();
    assert_eq!(restored.status(), StatusCode::OK);
    runtime
        .unbind_agent_provider_account("agent-test", "account-a")
        .await
        .unwrap();
    bind_dashboard_default_agent_provider_account(&state, "account-a")
        .await
        .unwrap();
    config.auth_accounts.insert(
        "account-c".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            ..Default::default()
        },
    );
    runtime.replace_provider_catalog(config).await.unwrap();
    let policy = runtime.agent_provider_bindings("agent-test").await.unwrap();
    assert_eq!(policy.mode, inherit);
    assert_eq!(policy.revision, 4);
    assert_eq!(policy.excluded_accounts, vec!["account-a"]);
    assert_eq!(
        policy
            .bindings
            .iter()
            .map(|binding| binding.account_id.as_str())
            .collect::<Vec<_>>(),
        vec!["account-b", "account-c"]
    );
}

#[tokio::test]
async fn dashboard_can_delete_an_account_bound_only_to_its_default_agent() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let (state, runtime) = test_state_at_with_config_auth_and_secrets(
        &database_path,
        true,
        AppConfig::default(),
        None,
        None,
    )
    .await;

    let account_id = "dashboard-default-account";
    let created = handle_put_auth_account_config(
        State(Arc::clone(&state)),
        Path(account_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(AuthAccountConfig {
            auth_adapter: "none".to_string(),
            ..AuthAccountConfig::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(created.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .agent_provider_bindings("agent-test")
            .await
            .unwrap()
            .bindings
            .iter()
            .map(|binding| binding.account_id.as_str())
            .collect::<Vec<_>>(),
        vec![account_id]
    );

    let deleted = handle_delete_provider_account(
        State(Arc::clone(&state)),
        Path(account_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(deleted.status(), StatusCode::OK);
    assert!(!runtime
        .provider_catalog_config()
        .unwrap()
        .auth_accounts
        .contains_key(account_id));
    assert!(runtime
        .agent_provider_bindings("agent-test")
        .await
        .unwrap()
        .bindings
        .is_empty());
}

#[tokio::test]
async fn api_connection_read_and_update_require_operator_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let (mut state, _) = test_state_at_with_workers(&dir.path().join("store.sqlite"), false).await;
    let config = Arc::get_mut(&mut state).unwrap();
    config.auth_token = Some("dashboard-secret".into());
    config.gateway_token = Some("gateway-secret".into());
    config.identity.mode = ServerIdentityMode::TrustedGateway;
    for headers in [HeaderMap::new(), gateway_headers(Some("site-user"))] {
        let read = handle_get_api_connection(
            State(Arc::clone(&state)),
            Path("missing-account".into()),
            headers.clone(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(read.status(), StatusCode::UNAUTHORIZED);
        let write = handle_update_api_connection(
            State(Arc::clone(&state)),
            Path("missing-account".into()),
            headers,
            Query(AuthQuery::default()),
            Json(crate::sdk::ApiConnectionUpdate::Credential {
                expected_version: "unknown".into(),
                api_key: "must-not-save".into(),
            }),
        )
        .await
        .into_response();
        assert_eq!(write.status(), StatusCode::UNAUTHORIZED);
    }
    assert!(state
        .sdk
        .list_managed_secrets(None, 100)
        .unwrap()
        .items
        .is_empty());
    let authorized = handle_get_api_connection(
        State(state),
        Path("missing-account".into()),
        dashboard_headers(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(authorized.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn dashboard_provider_setup_atomically_persists_a_complete_catalog() {
    let api = axum::Router::new().route(
        "/v1/models",
        get(|| async {
            Json(json!({"data":[{"id":"physical-model","input_modalities":["text","audio"]}]}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, api).await.unwrap() });
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let (state, _runtime) = test_state_at_with_config_auth_and_secrets(
        &database_path,
        false,
        AppConfig::default(),
        None,
        None,
    )
    .await;
    let managed_config_path = state.managed_config_path.clone().unwrap();

    let protocol = crate::config::ModelProtocol::OpenaiResponses;
    let ids = state
        .sdk
        .discover_provider_models(protocol, &endpoint, "dashboard-secret-value")
        .await
        .unwrap();
    assert_eq!(ids, ["physical-model"]);
    assert!(state
        .sdk
        .setup_discovery(protocol, &endpoint, "different-key")
        .is_none());
    assert!(state
        .sdk
        .setup_discovery(protocol, &endpoint, "dashboard-secret-value")
        .is_some());
    server.abort();

    let response = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "dashboard-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: endpoint.clone(),
                accounts: vec!["dashboard-account".to_string()],
                ..ProviderInstanceConfig::default()
            },
            account_id: "dashboard-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "dashboard-credential".to_string(),
                provider: Some("dashboard-provider".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: Some("dashboard-credential".to_string()),
            credential: Some(crate::config::CredentialConfig {
                source: crate::config::CredentialSource::Env,
                name: Some("MORPHZ_PROVIDER_DASHBOARD_API_KEY".to_string()),
                ..crate::config::CredentialConfig::default()
            }),
            managed_secret: Some(PutManagedSecretRequest {
                name: "MORPHZ_PROVIDER_DASHBOARD_API_KEY".to_string(),
                value: "dashboard-secret-value".to_string(),
                scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                scope_id: None,
                value_backend: None,
            }),
            route_id: "dashboard-model".to_string(),
            route: ModelRouteConfig {
                aliases: vec!["dashboard/model".to_string()],
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "dashboard-provider".to_string(),
                    account: Some("dashboard-account".to_string()),
                    model: "physical-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    let response_status = response.status();
    let response_body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(
        response_status,
        StatusCode::OK,
        "Provider setup failed: {}",
        String::from_utf8_lossy(&response_body)
    );

    let managed: AppConfig =
        toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
    assert_eq!(
        managed.provider_instances["dashboard-provider"].accounts,
        ["dashboard-account"]
    );
    assert_eq!(
        managed.auth_accounts["dashboard-account"].credential_ref,
        "dashboard-credential"
    );
    assert_eq!(
        managed.credentials["dashboard-credential"].name.as_deref(),
        Some("MORPHZ_PROVIDER_DASHBOARD_API_KEY")
    );
    assert_eq!(
        managed.model_routes["dashboard-model"].aliases,
        ["dashboard/model"]
    );
    assert_eq!(managed.llm.model, "dashboard-model");
    assert!(state
        .sdk
        .setup_discovery(protocol, &endpoint, "dashboard-secret-value")
        .is_none());
    let store = crate::memory::sqlite::SqliteStore::new(database_path.to_str().unwrap())
        .await
        .unwrap();
    let modalities:String=sqlx::query_scalar("SELECT input_modalities_json FROM provider_model_catalog WHERE provider_instance_id='dashboard-provider' AND auth_account_id='dashboard-account' AND physical_model='physical-model'").fetch_one(store.pool()).await.unwrap();
    assert_eq!(modalities, r#"["audio"]"#);
    assert!(!std::fs::read_to_string(&managed_config_path)
        .unwrap()
        .contains("dashboard-secret-value"));
    let secrets = state.sdk.list_managed_secrets(None, 100).unwrap().items;
    assert_eq!(secrets.len(), 1);
    assert_eq!(secrets[0].name, "MORPHZ_PROVIDER_DASHBOARD_API_KEY");

    // Editing reuses this account, route and secret; it is not onboarding.
    let original = state
        .sdk
        .api_connection_settings("dashboard-account")
        .unwrap();
    assert!(original.key_editable);
    let read = handle_get_api_connection(
        State(Arc::clone(&state)),
        Path("dashboard-account".into()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(read.status(), StatusCode::OK);
    let body = axum::body::to_bytes(read.into_body(), usize::MAX)
        .await
        .unwrap();
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(!text.contains("dashboard-secret-value"));
    assert!(!text.contains("credential_ref"));
    assert!(!text.contains("MORPHZ_PROVIDER_DASHBOARD_API_KEY"));
    for url in [
        "http://example.com/v1",
        "https://user:password@example.com",
        "https://example.com?api_key=secret",
        "https://example.com/#secret",
    ] {
        let error = state
            .sdk
            .update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Endpoint {
                    expected_version: original.version.clone(),
                    base_url: url.into(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, SdkErrorCode::InvalidArgument);
    }
    let changed = state
        .sdk
        .update_api_connection(
            &managed_config_path,
            "dashboard-account",
            crate::sdk::ApiConnectionUpdate::Endpoint {
                expected_version: original.version.clone(),
                base_url: "http://localhost:9913/v1/".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.base_url, "http://localhost:9913/v1");
    assert_ne!(changed.version, original.version);
    let mut expected = managed.clone();
    expected
        .provider_instances
        .get_mut("dashboard-provider")
        .unwrap()
        .base_url = changed.base_url.clone();
    let saved: AppConfig =
        toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(saved).unwrap(),
        serde_json::to_value(expected).unwrap()
    );
    assert_eq!(
        state.sdk.list_managed_secrets(None, 100).unwrap().items,
        secrets
    );
    let stale = state
        .sdk
        .update_api_connection(
            &managed_config_path,
            "dashboard-account",
            crate::sdk::ApiConnectionUpdate::Credential {
                expected_version: original.version,
                api_key: "must-not-save".into(),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(stale.code, SdkErrorCode::Conflict);
    assert_eq!(
        state.sdk.list_managed_secrets(None, 100).unwrap().items,
        secrets
    );
    let rotated = state
        .sdk
        .update_api_connection(
            &managed_config_path,
            "dashboard-account",
            crate::sdk::ApiConnectionUpdate::Credential {
                expected_version: changed.version.clone(),
                api_key: "rotated-test-secret".into(),
            },
        )
        .await
        .unwrap();
    assert_ne!(rotated.version, changed.version);
    let updated_secrets = state.sdk.list_managed_secrets(None, 100).unwrap().items;
    assert_eq!(
        updated_secrets.len(),
        1,
        "rotation must not leak orphan credentials"
    );
    assert_eq!(updated_secrets[0].name, secrets[0].name);
    assert_eq!(updated_secrets[0].value_backend, secrets[0].value_backend);
    assert_eq!(updated_secrets[0].created_at, secrets[0].created_at);
    assert!(!serde_json::to_string(&rotated)
        .unwrap()
        .contains("rotated-test-secret"));
    let (one, two) = tokio::join!(
        state.sdk.update_api_connection(
            &managed_config_path,
            "dashboard-account",
            crate::sdk::ApiConnectionUpdate::Endpoint {
                expected_version: rotated.version.clone(),
                base_url: "http://localhost:9914/v1".into()
            }
        ),
        state.sdk.update_api_connection(
            &managed_config_path,
            "dashboard-account",
            crate::sdk::ApiConnectionUpdate::Endpoint {
                expected_version: rotated.version,
                base_url: "http://localhost:9915/v1".into()
            }
        )
    );
    assert_eq!(
        usize::from(one.is_ok()) + usize::from(two.is_ok()),
        1,
        "concurrent stale edits must not overwrite one another"
    );
    let mut shared = managed.auth_accounts["dashboard-account"].clone();
    shared.label = Some("Shared API account".into());
    state
        .sdk
        .put_auth_account_config(&managed_config_path, "shared-account", shared)
        .await
        .unwrap();
    let shared = state
        .sdk
        .api_connection_settings("dashboard-account")
        .unwrap();
    assert_eq!(shared.endpoint_accounts.len(), 2);
    assert_eq!(shared.key_accounts.len(), 2);
    assert!(shared
        .endpoint_accounts
        .contains(&"Shared API account".to_string()));
    assert!(shared
        .key_accounts
        .contains(&"Shared API account".to_string()));
}

#[tokio::test]
async fn dashboard_api_key_account_lifecycle_is_hot_and_cascading() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let (state, runtime) = test_state_at_with_config_auth_and_secrets(
        &database_path,
        false,
        AppConfig::default(),
        None,
        None,
    )
    .await;
    let setup = |suffix: &str, with_secret: bool| {
        let env_suffix = suffix.to_ascii_uppercase();
        PutProviderCatalogSetupRequest {
            provider_id: format!("provider-{suffix}"),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: format!("http://{suffix}.example.test/v1"),
                accounts: vec![format!("account-{suffix}")],
                ..ProviderInstanceConfig::default()
            },
            account_id: format!("account-{suffix}"),
            account: AuthAccountConfig {
                auth_adapter: if with_secret { "credential" } else { "none" }.to_string(),
                credential_ref: if with_secret {
                    format!("credential-{suffix}")
                } else {
                    String::new()
                },
                provider: Some(format!("provider-{suffix}")),
                label: Some(format!("Account {suffix}")),
                ..AuthAccountConfig::default()
            },
            credential_id: with_secret.then(|| format!("credential-{suffix}")),
            credential: with_secret.then(|| crate::config::CredentialConfig {
                source: crate::config::CredentialSource::Env,
                name: Some(format!("MORPHZ_PROVIDER_{env_suffix}_API_KEY")),
                ..crate::config::CredentialConfig::default()
            }),
            managed_secret: with_secret.then(|| PutManagedSecretRequest {
                name: format!("MORPHZ_PROVIDER_{env_suffix}_API_KEY"),
                value: format!("secret-{suffix}"),
                scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                scope_id: None,
                value_backend: None,
            }),
            route_id: format!("route-{suffix}"),
            route: ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: format!("provider-{suffix}"),
                    account: Some(format!("account-{suffix}")),
                    model: format!("model-{suffix}"),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }
    };

    for request in [setup("primary", true), setup("backup", false)] {
        let response = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
    }

    let disabled = handle_control_provider_account(
        State(Arc::clone(&state)),
        Path("account-primary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ControlProviderAccountRequest {
            action: ProviderAccountControlAction::Disable,
            expected_revision: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(disabled.status(), StatusCode::OK);
    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    let disabled_account = &snapshot.auth_accounts["account-primary"];
    assert!(!disabled_account.effective_enabled);

    let enabled = handle_control_provider_account(
        State(Arc::clone(&state)),
        Path("account-primary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ControlProviderAccountRequest {
            action: ProviderAccountControlAction::Enable,
            expected_revision: disabled_account.state.as_ref().map(|state| state.revision),
        }),
    )
    .await
    .into_response();
    assert_eq!(enabled.status(), StatusCode::OK);

    let mut renamed =
        runtime.provider_catalog_config().unwrap().auth_accounts["account-primary"].clone();
    renamed.label = Some("Renamed account".to_string());
    let renamed_response = handle_put_auth_account_config(
        State(Arc::clone(&state)),
        Path("account-primary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(renamed),
    )
    .await
    .into_response();
    assert_eq!(renamed_response.status(), StatusCode::OK);
    assert_eq!(
        runtime.provider_catalog_config().unwrap().auth_accounts["account-primary"]
            .label
            .as_deref(),
        Some("Renamed account")
    );

    let deleted = handle_delete_provider_account(
        State(Arc::clone(&state)),
        Path("account-primary".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(deleted.status(), StatusCode::OK);

    let live = runtime.provider_catalog_config().unwrap();
    assert!(!live.auth_accounts.contains_key("account-primary"));
    assert!(!live.provider_instances.contains_key("provider-primary"));
    assert!(!live.model_routes.contains_key("route-primary"));
    assert!(!live.credentials.contains_key("credential-primary"));
    assert_eq!(live.llm.model, "route-backup");
    assert!(live.auth_accounts.contains_key("account-backup"));
    assert!(state
        .sdk
        .list_managed_secrets(None, 100)
        .unwrap()
        .items
        .is_empty());

    let managed_path = state.managed_config_path.as_deref().unwrap();
    let managed: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
    assert!(!managed.auth_accounts.contains_key("account-primary"));
    assert!(!managed.provider_instances.contains_key("provider-primary"));
    assert!(!managed.model_routes.contains_key("route-primary"));
    assert!(!managed.credentials.contains_key("credential-primary"));
    assert_eq!(managed.llm.model, "route-backup");
}

#[tokio::test]
async fn dashboard_provider_setup_rolls_back_new_secret_when_catalog_is_invalid() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let (state, _runtime) = test_state_at_with_workers(&database_path, false).await;

    let response = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "invalid-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "http://localhost:9912/v1".to_string(),
                accounts: vec!["invalid-account".to_string()],
                ..ProviderInstanceConfig::default()
            },
            account_id: "invalid-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "invalid-credential".to_string(),
                provider: Some("invalid-provider".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: Some("invalid-credential".to_string()),
            credential: Some(crate::config::CredentialConfig {
                source: crate::config::CredentialSource::Env,
                name: Some("MORPHZ_PROVIDER_ROLLBACK_API_KEY".to_string()),
                ..crate::config::CredentialConfig::default()
            }),
            managed_secret: Some(PutManagedSecretRequest {
                name: "MORPHZ_PROVIDER_ROLLBACK_API_KEY".to_string(),
                value: "must-not-remain".to_string(),
                scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                scope_id: None,
                value_backend: None,
            }),
            route_id: "invalid-route".to_string(),
            route: ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "missing-provider".to_string(),
                    account: Some("invalid-account".to_string()),
                    model: "physical-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(state
        .sdk
        .list_managed_secrets(None, 100)
        .unwrap()
        .items
        .is_empty());
    assert!(!state.managed_config_path.as_ref().unwrap().exists());
}

// All cases start with the current configuration schema and a real router.
// No legacy provider normalization or network/model request is involved.
async fn account_model_hot_reload_case(scenario: &str) {
    let temp = tempfile::tempdir().unwrap();
    let database_path = temp.path().join("runtime.db");
    let config = AppConfig::default();
    let client = Arc::new(crate::provider::routing::RoutedClient::empty(
        config.llm.clone(),
    ));
    let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
        &database_path,
        false,
        config,
        client.clone(),
        None,
        None,
    )
    .await;
    let path = state.managed_config_path.as_deref().unwrap();
    let provider = ProviderInstanceConfig {
        adapter: "openai-compatible".into(),
        protocol: crate::config::ModelProtocol::OpenaiResponses,
        base_url: "https://models.example.test/v1".into(),
        accounts: vec!["model-account".into()],
        ..Default::default()
    };
    let account = AuthAccountConfig {
        auth_adapter: "none".into(),
        provider: Some("model-service".into()),
        ..Default::default()
    };
    let route_for = |model: &str| ModelRouteConfig {
        candidates: vec![crate::config::ModelRouteCandidateConfig {
            provider: "model-service".into(),
            account: Some("model-account".into()),
            model: model.into(),
            ..Default::default()
        }],
        ..Default::default()
    };
    state
        .sdk
        .put_provider_catalog_config(
            path,
            "model-service",
            provider,
            "model-account",
            account,
            None,
            "baseline",
            route_for("baseline"),
        )
        .await
        .unwrap();
    assert!(runtime
        .provider_catalog_config()
        .unwrap()
        .providers
        .is_empty());

    for agent_id in ["agent-test", "agent-unconfigured"] {
        runtime
            .ensure_agent(NewAgent {
                id: agent_id.into(),
                title: agent_id.into(),
                root_context_id: format!("context-{agent_id}"),
            })
            .await
            .unwrap();
        runtime
            .set_agent_provider_policy(
                agent_id,
                crate::memory::AgentProviderPolicyMode::Restricted,
                &[],
                Some(1),
            )
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: format!("context-{agent_id}"),
                agent_id: agent_id.into(),
                title: agent_id.into(),
            })
            .await
            .unwrap();
    }
    let authorized = runtime
        .bind_agent_provider_account("agent-test", "model-account")
        .await
        .unwrap();
    let unconfigured = runtime
        .agent_provider_bindings("agent-unconfigured")
        .await
        .unwrap();

    let store = SqliteStore::new(database_path.to_str().unwrap())
        .await
        .unwrap();
    store
        .replace_provider_model_catalog(
            "model-service",
            "model-account",
            "openai-compatible",
            "test",
            "openai-responses",
            "remote_provider",
            &["baseline".into(), "new-model".into()],
            Utc::now(),
        )
        .await
        .unwrap();
    drop(store);
    if scenario == "old-cache-on-disk" {
        let mut doc = std::fs::read_to_string(path)
            .unwrap()
            .parse::<toml::Value>()
            .unwrap();
        doc["services"]["model-service"]
            .as_table_mut()
            .unwrap()
            .insert(
                "models".into(),
                toml::from_str::<toml::Value>("[baseline]\nprompt_cache_strategy = 'auto'")
                    .unwrap(),
            );
        std::fs::write(path, toml::to_string(&doc).unwrap()).unwrap();
    }
    if scenario == "new-route-on-disk" {
        crate::config::save_managed_model_route_at(path, "new-model", &route_for("new-model"))
            .unwrap();
    }
    assert!(!runtime
        .provider_control_snapshot()
        .await
        .unwrap()
        .model_routes
        .contains_key("new-model"));

    for _ in 0..2 {
        let request = serde_json::from_value::<PutProviderAccountModelsRequest>(json!({
            "models": [{"id": "baseline"}, {"id": "new-model"}]
        }))
        .unwrap();
        let response = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("model-account".into()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request),
        )
        .await
        .into_response();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

        let reopened = runtime.provider_control_snapshot().await.unwrap();
        assert_eq!(
            reopened.context_encodings,
            vec![
                crate::config::PromptCacheStrategy::Delta,
                crate::config::PromptCacheStrategy::Full,
            ]
        );
        let persisted: AppConfig = toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(persisted.providers.is_empty());
        for providers in [&reopened.provider_instances, &persisted.provider_instances] {
            assert_eq!(
                providers["model-service"].models["baseline"].prompt_cache_strategy,
                crate::config::PromptCacheStrategy::Delta
            );
            assert_eq!(
                providers["model-service"].models["new-model"].prompt_cache_strategy,
                crate::config::PromptCacheStrategy::Delta
            );
        }
        assert_eq!(
            reopened.model_routes, persisted.model_routes,
            "reopening model management must reflect every persisted route"
        );
        assert!(reopened.model_routes.contains_key("new-model"));
        let response = handle_status(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(status["model_options"]
            .as_array()
            .unwrap()
            .iter()
            .any(|option| option["id"] == "new-model"));
        // Exercise the actual request router, not only the Dashboard projection.
        runtime.set_model("new-model").await.unwrap();
        assert_eq!(
            runtime.provider_catalog_config().unwrap().llm.model,
            "new-model"
        );
        let request_for = |agent_id: &str| ModelRequestContext {
            context_id: format!("context-{agent_id}"),
            session_id: format!("session-{agent_id}"),
            attempt_id: format!("attempt-{agent_id}"),
            objective_id: None,
            required_capabilities: Vec::new(),
        };
        let binding = client
            .bind_model_attempt(&request_for("agent-test"))
            .await
            .unwrap();
        assert_eq!(binding.physical_model, "new-model");
        assert_eq!(binding.auth_account_id, "model-account");
        assert!(client
            .bind_model_attempt(&request_for("agent-unconfigured"))
            .await
            .unwrap_err()
            .to_string()
            .contains("has no Provider Account binding"));
        assert_eq!(
            runtime.agent_provider_bindings("agent-test").await.unwrap(),
            authorized
        );
        assert_eq!(
            runtime
                .agent_provider_bindings("agent-unconfigured")
                .await
                .unwrap(),
            unconfigured
        );
        runtime.set_model("baseline").await.unwrap();
    }

    if scenario == "alias-on-disk" {
        // A disk-side alias edit must also be applied by an otherwise identical save.
        let mut renamed = route_for("new-model");
        renamed.display_alias = Some("New model label".into());
        renamed.aliases = vec!["New model label".into()];
        crate::config::save_managed_model_route_at(path, "new-model", &renamed).unwrap();
        let request = serde_json::from_value::<PutProviderAccountModelsRequest>(json!({
            "models": [{"id": "baseline"}, {"id": "new-model", "alias": "New model label"}]
        }))
        .unwrap();
        let response = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("model-account".into()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .inference_model_options()
                .await
                .unwrap()
                .iter()
                .find(|option| option.id == "new-model")
                .unwrap()
                .label,
            "New model label"
        );
    }

    let persisted: AppConfig = toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let client = Arc::new(
        crate::provider::routing::RoutedClient::new(&persisted, "baseline".into()).unwrap(),
    );
    let (_, restarted) = test_state_at_with_config_client_auth_and_secrets(
        &database_path,
        false,
        persisted,
        client,
        None,
        None,
    )
    .await;
    assert_eq!(
        restarted
            .agent_provider_bindings("agent-test")
            .await
            .unwrap(),
        authorized
    );
    assert_eq!(
        restarted
            .agent_provider_bindings("agent-unconfigured")
            .await
            .unwrap(),
        unconfigured
    );
    assert_eq!(
        runtime
            .inference_model_options()
            .await
            .unwrap()
            .iter()
            .map(|o| (&o.id, &o.label))
            .collect::<Vec<_>>(),
        restarted
            .inference_model_options()
            .await
            .unwrap()
            .iter()
            .map(|o| (&o.id, &o.label))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn account_model_hot_reload_fresh_install_and_repeat_save() {
    account_model_hot_reload_case("fresh").await;
}

#[tokio::test]
async fn account_model_hot_reload_replaces_retired_strategy_before_first_edit() {
    account_model_hot_reload_case("old-cache-on-disk").await;
}

#[tokio::test]
async fn account_model_hot_reload_applies_routes_already_on_disk() {
    account_model_hot_reload_case("new-route-on-disk").await;
}

#[tokio::test]
async fn account_model_hot_reload_applies_alias_already_on_disk() {
    account_model_hot_reload_case("alias-on-disk").await;
}

#[tokio::test]
async fn enabled_account_models_remain_visible_without_discovery_cache() {
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let (state, runtime) = test_state_at_with_workers(&database_path, false).await;
    let managed_config_path = state.managed_config_path.clone().unwrap();

    let setup = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "subscription-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "https://models.example.test/v1".to_string(),
                accounts: vec!["subscription-account".to_string()],
                models: BTreeMap::from([(
                    "physical-subscription-model".to_string(),
                    crate::config::ProviderModelConfig::default(),
                )]),
                ..ProviderInstanceConfig::default()
            },
            account_id: "subscription-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "none".to_string(),
                provider: Some("subscription-provider".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: None,
            credential: None,
            managed_secret: None,
            route_id: "subscription-model".to_string(),
            route: ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "subscription-provider".to_string(),
                    account: Some("subscription-account".to_string()),
                    model: "physical-subscription-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    assert_eq!(setup.status(), StatusCode::OK);
    assert!(runtime
        .configured_models()
        .contains(&"subscription-model".to_string()));

    let before_discovery = runtime.inference_model_options().await.unwrap();
    let configured = before_discovery
        .iter()
        .find(|option| option.id == "subscription-model")
        .expect("explicitly enabled model must not depend on discovery cache");
    assert_eq!(configured.label, "physical-subscription-model");
    assert_eq!(configured.physical_models, ["physical-subscription-model"]);
    assert_eq!(configured.source, "configured");

    let projection = SqliteStore::new(database_path.to_str().unwrap())
        .await
        .unwrap();
    projection
        .replace_provider_model_catalog(
            "subscription-provider",
            "subscription-account",
            "openai-compatible",
            "test",
            "openai-responses",
            "remote_provider",
            &["physical-subscription-model".to_string()],
            Utc::now(),
        )
        .await
        .unwrap();
    drop(projection);

    let saved = handle_put_provider_account_models(
        State(Arc::clone(&state)),
        Path("subscription-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderAccountModelsRequest {
            models: vec![ProviderAccountModelSelection {
                input_modalities: Some(vec![crate::config::InputModality::Audio]),
                supported_reasoning_efforts: Some(vec![
                    ReasoningEffort::High,
                    ReasoningEffort::XHigh,
                ]),
                anthropic_thinking: None,
                prompt_cache_strategy: None,
                id: "physical-subscription-model".to_string(),
                alias: None,
                context_window_tokens: Some(200_000),
                max_input_tokens: None,
                max_output_tokens: Some(4_000),
                max_input_attachments: None,
                max_input_attachment_bytes: None,
                max_input_attachment_total_bytes: None,
            }],
        }),
    )
    .await
    .into_response();
    assert_eq!(saved.status(), StatusCode::OK);

    let after_enablement = runtime.inference_model_options().await.unwrap();
    assert_eq!(
        after_enablement
            .iter()
            .find(|option| option
                .physical_models
                .iter()
                .any(|model| model == "physical-subscription-model"))
            .unwrap()
            .supported_reasoning_efforts,
        Some(vec!["high".to_string(), "xhigh".to_string()]),
    );
    let physical = after_enablement
        .iter()
        .find(|option| option.label == "physical-subscription-model")
        .unwrap();
    assert_eq!(physical.id, "subscription-model");
    assert_eq!(physical.physical_models, ["physical-subscription-model"]);
    assert!(after_enablement
        .iter()
        .all(|option| option.label != "subscription-model"));

    let aliased = handle_put_provider_account_models(
        State(Arc::clone(&state)),
        Path("subscription-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderAccountModelsRequest {
            models: vec![ProviderAccountModelSelection {
                input_modalities: None,
                supported_reasoning_efforts: None,
                anthropic_thinking: None,
                prompt_cache_strategy: None,
                id: "physical-subscription-model".to_string(),
                alias: Some("fast-subscription".to_string()),
                context_window_tokens: Some(200_000),
                max_input_tokens: None,
                max_output_tokens: Some(4_000),
                max_input_attachments: None,
                max_input_attachment_bytes: None,
                max_input_attachment_total_bytes: None,
            }],
        }),
    )
    .await
    .into_response();
    assert_eq!(aliased.status(), StatusCode::OK);
    let after_alias = runtime.inference_model_options().await.unwrap();
    let alias = after_alias
        .iter()
        .find(|option| option.id == "subscription-model")
        .unwrap();
    assert_eq!(alias.label, "fast-subscription");
    assert_eq!(alias.physical_models, ["physical-subscription-model"]);

    let managed_before_rejection =
        std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap();
    assert!(managed_before_rejection.contains("input_modalities = [\"audio\"]"));
    let parsed_managed: toml::Value = toml::from_str(&managed_before_rejection).unwrap();
    assert_eq!(
        parsed_managed
            .get("services")
            .and_then(|v| v.get("subscription-provider"))
            .and_then(|v| v.get("models"))
            .and_then(|v| v.get("physical-subscription-model"))
            .and_then(|v| v.get("supported_reasoning_efforts")),
        Some(&toml::Value::Array(vec![
            toml::Value::String("high".to_string()),
            toml::Value::String("xhigh".to_string()),
        ])),
        "managed config was:\n{managed_before_rejection}"
    );
    let rejected = handle_put_provider_account_models(
        State(Arc::clone(&state)),
        Path("subscription-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderAccountModelsRequest { models: Vec::new() }),
    )
    .await
    .into_response();
    let rejected_status = rejected.status();
    let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(rejected_status, StatusCode::BAD_REQUEST);
    assert!(String::from_utf8_lossy(&rejected_body).contains("at least one model"));
    assert_eq!(
        std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
        managed_before_rejection
    );
    let zero_capacity = handle_put_provider_account_models(
        State(Arc::clone(&state)),
        Path("subscription-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderAccountModelsRequest {
            models: vec![ProviderAccountModelSelection {
                input_modalities: None,
                supported_reasoning_efforts: None,
                anthropic_thinking: None,
                prompt_cache_strategy: None,
                id: "physical-subscription-model".to_string(),
                alias: None,
                context_window_tokens: Some(0),
                max_input_tokens: None,
                max_output_tokens: None,
                max_input_attachments: None,
                max_input_attachment_bytes: None,
                max_input_attachment_total_bytes: None,
            }],
        }),
    )
    .await
    .into_response();
    assert_eq!(zero_capacity.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
        managed_before_rejection
    );
    let options_after_rejection = runtime.inference_model_options().await.unwrap();
    assert!(options_after_rejection
        .iter()
        .any(|option| option.id == "subscription-model" && option.label == "fast-subscription"));

    let status_response = handle_status(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(status_response.status(), StatusCode::OK);
    let status_body = axum::body::to_bytes(status_response.into_body(), usize::MAX)
        .await
        .unwrap();
    let status_json: serde_json::Value = serde_json::from_slice(&status_body).unwrap();
    assert_eq!(status_json["identity_mode"], "default");
    assert_eq!(status_json["identity_provider_id"], "morphz-site");
    let status: crate::runtime::RuntimeStatus = serde_json::from_value(status_json).unwrap();
    assert!(status.models.contains(&"subscription-model".to_string()));
    assert!(status
        .model_options
        .iter()
        .any(|option| option.label == "fast-subscription"));
    assert!(!status
        .model_options
        .iter()
        .any(|option| option.label == "subscription-model"));

    let switched = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("subscription-model".to_string()),
            reasoning_effort: None,
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(switched.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "subscription-model");
    assert_eq!(runtime.model_context_capacity().prompt_token_limit, 196_000);
    assert_eq!(
        runtime.model_context_capacity().source,
        "provider-route-model-config"
    );

    let managed: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
    assert_eq!(
        managed.provider_instances["subscription-provider"].models["physical-subscription-model"]
            .context_window_tokens,
        Some(200_000)
    );
    assert_eq!(managed.llm.model, "subscription-model");
    assert_eq!(
        managed.model_routes["subscription-model"]
            .display_alias
            .as_deref(),
        Some("fast-subscription")
    );
}

#[tokio::test]
async fn public_runtime_oauth_callback_accepts_only_live_opaque_state() {
    let unknown = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
        state: "unknown-state".to_string(),
        code: Some("unknown-code".to_string()),
        ..OAuthCallbackQuery::default()
    }))
    .await;
    assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);

    let state = "runtime-callback-state";
    crate::provider::auth::register_oauth_callback(state, Utc::now() + ChronoDuration::minutes(5))
        .unwrap();
    let accepted = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
        state: state.to_string(),
        code: Some("authorization-code".to_string()),
        ..OAuthCallbackQuery::default()
    }))
    .await;
    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(
        accepted
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );

    let replay = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
        state: state.to_string(),
        code: Some("replacement-code".to_string()),
        ..OAuthCallbackQuery::default()
    }))
    .await;
    assert_eq!(replay.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn dashboard_oauth_bootstrap_catalog_and_start_cover_all_supported_services() {
    assert_oauth_bootstrap_backend("morphz_env_file").await;
}

#[tokio::test]
async fn dashboard_oauth_bootstrap_uses_runtime_backend_without_env_backend() {
    assert_oauth_bootstrap_backend("web_test_memory").await;
}

async fn assert_oauth_bootstrap_backend(backend_id: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let env_path = tmp.path().join(".env");
    let backend: Arc<dyn SecretValueBackend> = if backend_id == "morphz_env_file" {
        Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
            &env_path,
        ))
    } else {
        Arc::new(WebTestSecretBackend::default())
    };
    let secret_store = Arc::new(
        SecretStore::with_backends(
            tmp.path().join("managed-secrets.json"),
            backend_id,
            vec![backend],
        )
        .unwrap(),
    );
    let expected = [
        ("codex", "codex-oauth", OAuthFlowKind::AuthorizationCodePkce),
        ("kimi", "kimi-oauth", OAuthFlowKind::DeviceCode),
        ("kimi-ai", "kimi-ai-oauth", OAuthFlowKind::DeviceCode),
        (
            "anthropic",
            "claude-oauth",
            OAuthFlowKind::AuthorizationCodePkce,
        ),
        (
            "antigravity",
            "antigravity-oauth",
            OAuthFlowKind::AuthorizationCodePkce,
        ),
        ("xai", "xai-oauth", OAuthFlowKind::DeviceCode),
    ];
    let mut registry = AuthAdapterRegistry::default();
    for (_, adapter_id, flow) in expected {
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: adapter_id,
            flow,
        }));
    }
    registry.register(Arc::new(WebTestOAuthAdapter {
        id: "codex-device-oauth",
        flow: OAuthFlowKind::DeviceCode,
    }));
    let config = AppConfig::default();
    let client = Arc::new(crate::provider::routing::RoutedClient::empty(
        config.llm.clone(),
    ));
    let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
        &database_path,
        false,
        config,
        client,
        Some(registry),
        Some(secret_store),
    )
    .await;

    let catalog = handle_oauth_provider_setup_services(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(catalog.status(), StatusCode::OK);
    let body = axum::body::to_bytes(catalog.into_body(), usize::MAX)
        .await
        .unwrap();
    let payload: Value = serde_json::from_slice(&body).unwrap();
    let services = payload["services"].as_array().unwrap();
    assert_eq!(services.len(), expected.len());
    assert!(!services
        .iter()
        .any(|service| service["id"] == "codex-device"));
    let mut authenticated_accounts = Vec::new();
    for (service_id, adapter_id, flow) in expected {
        assert!(services.iter().any(|service| {
            service["id"] == service_id && service["auth_adapter"] == adapter_id
        }));

        let started = handle_start_oauth_provider_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(StartOAuthProviderSetupRequest {
                service: service_id.to_string(),
            }),
        )
        .await
        .into_response();
        let status = started.status();
        let body = axum::body::to_bytes(started.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            status,
            StatusCode::CREATED,
            "{service_id} OAuth bootstrap failed: {}",
            String::from_utf8_lossy(&body)
        );
        let challenge: crate::provider::auth::OAuthLoginChallenge =
            serde_json::from_slice(&body).unwrap();
        assert_eq!(challenge.adapter_id, adapter_id);
        assert_eq!(challenge.flow, flow);
        let before_completion = runtime.provider_control_snapshot().await.unwrap();
        assert!(
            !before_completion
                .auth_accounts
                .contains_key(&challenge.account_id),
            "{service_id} created an account before authentication completed"
        );
        if let Some(path) = state.managed_config_path.as_deref() {
            let managed = std::fs::read_to_string(path).unwrap_or_default();
            assert!(
                !managed.contains(&challenge.account_id),
                "{service_id} wrote an unfinished account to managed config"
            );
        }
        match flow {
            OAuthFlowKind::DeviceCode => {
                assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));
            }
            OAuthFlowKind::AuthorizationCodePkce => {
                assert!(challenge.authorization_url.is_some());
                assert!(challenge.user_code.is_none());
                assert_eq!(challenge.callback_state.as_deref(), Some("morphz-test"));
            }
        }

        if service_id == "codex" {
            let device_started = handle_start_oauth_provider_setup(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(StartOAuthProviderSetupRequest {
                    service: "codex-device".to_string(),
                }),
            )
            .await
            .into_response();
            assert_eq!(device_started.status(), StatusCode::CREATED);
            let device_body = axum::body::to_bytes(device_started.into_body(), usize::MAX)
                .await
                .unwrap();
            let device_challenge: crate::provider::auth::OAuthLoginChallenge =
                serde_json::from_slice(&device_body).unwrap();
            assert_ne!(device_challenge.account_id, challenge.account_id);
            assert_eq!(device_challenge.adapter_id, "codex-device-oauth");
            assert_eq!(device_challenge.user_code.as_deref(), Some("MORPHZ-TEST"));

            let device_cancelled = handle_cancel_provider_oauth_login(
                State(Arc::clone(&state)),
                Path(device_challenge.login_id),
                HeaderMap::new(),
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            assert_eq!(device_cancelled.status(), StatusCode::NO_CONTENT);
            assert!(!runtime
                .provider_control_snapshot()
                .await
                .unwrap()
                .auth_accounts
                .contains_key(&device_challenge.account_id));
        }

        let manual_callback = service_id == "codex";
        let completed = if manual_callback {
            handle_submit_provider_oauth_callback(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(SubmitOAuthCallbackRequest {
                    redirect_url: "http://localhost/callback?code=web-code&state=morphz-test"
                        .to_string(),
                }),
            )
            .await
        } else {
            handle_continue_provider_oauth_login(
                State(Arc::clone(&state)),
                Path(challenge.login_id.clone()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(OAuthLoginCompletion::Poll),
            )
            .await
            .into_response()
        };
        let completed_status = completed.status();
        let completed_body = axum::body::to_bytes(completed.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            completed_status,
            StatusCode::OK,
            "{service_id} OAuth completion failed: {}",
            String::from_utf8_lossy(&completed_body)
        );
        let progress: OAuthLoginProgress = if manual_callback {
            let submission: SubmitOAuthCallbackResponse =
                serde_json::from_slice(&completed_body).unwrap();
            assert_eq!(submission.login_id, challenge.login_id);
            submission.progress
        } else {
            serde_json::from_slice(&completed_body).unwrap()
        };
        let OAuthLoginProgress::Complete { account } = progress else {
            panic!("{service_id} OAuth login did not complete")
        };
        assert_eq!(account.account_id, challenge.account_id);
        authenticated_accounts.push(challenge.account_id);
    }

    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    assert_eq!(
        snapshot.provider_instances["antigravity-subscription"].base_url,
        crate::provider::ANTIGRAVITY_DAILY_BASE_URL
    );
    for account_id in authenticated_accounts {
        let account = snapshot.auth_accounts.get(&account_id).unwrap();
        assert_eq!(account.config.secret_backend.as_deref(), Some(backend_id));
        assert!(account.authenticated, "{account_id} was not authenticated");
    }
    if backend_id != "morphz_env_file" {
        assert!(
            !env_path.exists(),
            "OAuth must not create an unconfigured env backend"
        );
    }
}

#[tokio::test]
async fn dashboard_oauth_bootstrap_preserves_multiple_accounts_per_service() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let env_path = tmp.path().join(".env");
    let secret_store = Arc::new(
        SecretStore::with_backends(
            tmp.path().join("managed-secrets.json"),
            "morphz_env_file",
            vec![Arc::new(
                crate::secret_store::HostEnvFileSecretBackend::new(&env_path),
            )],
        )
        .unwrap(),
    );
    let mut registry = AuthAdapterRegistry::default();
    registry.register(Arc::new(WebTestOAuthAdapter {
        id: "codex-oauth",
        flow: OAuthFlowKind::DeviceCode,
    }));
    let (state, runtime) = test_state_at_with_workers_auth_and_secrets(
        &database_path,
        false,
        Some(registry),
        Some(secret_store),
    )
    .await;

    let mut account_ids = Vec::new();
    for _ in 0..2 {
        let started = handle_start_oauth_provider_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(StartOAuthProviderSetupRequest {
                service: "codex".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(started.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(started.into_body(), usize::MAX)
            .await
            .unwrap();
        let challenge: crate::provider::auth::OAuthLoginChallenge =
            serde_json::from_slice(&body).unwrap();
        account_ids.push(challenge.account_id.clone());

        let completed = handle_continue_provider_oauth_login(
            State(Arc::clone(&state)),
            Path(challenge.login_id),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(OAuthLoginCompletion::Poll),
        )
        .await
        .into_response();
        assert_eq!(completed.status(), StatusCode::OK);
    }

    assert_ne!(account_ids[0], account_ids[1]);
    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    let provider = &snapshot.provider_instances["codex-subscription"];
    assert_eq!(provider.accounts.len(), 2);
    assert!(account_ids.iter().all(|id| provider.accounts.contains(id)));
    assert!(provider.models.is_empty());
    assert!(snapshot
        .model_routes
        .values()
        .all(|route| account_ids.iter().all(|account_id| route
            .candidates
            .iter()
            .all(|candidate| candidate.account.as_deref() != Some(account_id.as_str())))));
    let managed: AppConfig = toml::from_str(
        &std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
    )
    .unwrap();
    assert!(account_ids
        .iter()
        .all(|account_id| managed.auth_accounts.contains_key(account_id)));
    assert!(account_ids.iter().all(
        |account_id| managed.provider_instances["codex-subscription"]
            .accounts
            .contains(account_id)
    ));
    assert!(managed
        .model_routes
        .values()
        .all(|route| account_ids.iter().all(|account_id| route
            .candidates
            .iter()
            .all(|candidate| candidate.account.as_deref() != Some(account_id.as_str())))));
}

#[tokio::test]
async fn provider_snapshot_is_read_only_for_unfinished_oauth_accounts() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let mut registry = AuthAdapterRegistry::default();
    registry.register(Arc::new(WebTestOAuthAdapter {
        id: "codex-oauth",
        flow: OAuthFlowKind::DeviceCode,
    }));
    let (state, runtime) =
        test_state_at_with_workers_and_auth(&database_path, false, Some(registry)).await;
    let managed_path = state.managed_config_path.clone().unwrap();
    let setup = oauth_provider_setup("codex", state.sdk.secret_backend_id()).unwrap();
    let legacy_model = "invented-default-model";
    let legacy_route_id = "invented-default-route";
    let mut provider = ProviderInstanceConfig {
        adapter: setup.provider_adapter.clone(),
        protocol: setup.protocol,
        base_url: setup.base_url.clone(),
        accounts: vec![setup.account_id.clone()],
        ..ProviderInstanceConfig::default()
    };
    provider.models.insert(
        legacy_model.to_string(),
        crate::config::ProviderModelConfig::default(),
    );
    let account = AuthAccountConfig {
        auth_adapter: setup.auth_adapter.clone(),
        credential_ref: setup.credential_ref.clone(),
        provider: Some(setup.provider_id.clone()),
        enabled: true,
        ..AuthAccountConfig::default()
    };
    let route = ModelRouteConfig {
        candidates: vec![crate::config::ModelRouteCandidateConfig {
            provider: setup.provider_id.clone(),
            model: legacy_model.to_string(),
            account: Some(setup.account_id.clone()),
            ..crate::config::ModelRouteCandidateConfig::default()
        }],
        ..ModelRouteConfig::default()
    };
    state
        .sdk
        .put_provider_catalog_config(
            &managed_path,
            &setup.provider_id,
            provider,
            &setup.account_id,
            account,
            None,
            legacy_route_id,
            route,
        )
        .await
        .unwrap();
    let legacy = runtime.provider_control_snapshot().await.unwrap();
    let legacy_account = legacy.auth_accounts.get(&setup.account_id).unwrap();
    assert!(!legacy_account.authenticated);
    assert!(legacy_account.state.is_none());

    let projection = SqliteStore::new(database_path.to_str().unwrap())
        .await
        .unwrap();
    projection
        .replace_provider_model_catalog(
            &setup.provider_id,
            &setup.account_id,
            &setup.provider_adapter,
            "test",
            setup.protocol.as_str(),
            "remote_provider",
            &[legacy_model.to_string()],
            Utc::now(),
        )
        .await
        .unwrap();
    drop(projection);
    assert!(runtime
        .inference_model_options()
        .await
        .unwrap()
        .iter()
        .all(|option| option.id != legacy_route_id));

    let snapshot_before_get = runtime.provider_control_snapshot().await.unwrap();
    let config_before_get = std::fs::read(&managed_path).unwrap();
    let response = handle_provider_control_snapshot(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(response.status(), StatusCode::OK);
    let observed = runtime.provider_control_snapshot().await.unwrap();
    assert!(observed.auth_accounts.contains_key(&setup.account_id));
    assert!(observed.provider_instances.contains_key(&setup.provider_id));
    assert!(observed.model_routes.contains_key(legacy_route_id));
    assert_eq!(std::fs::read(&managed_path).unwrap(), config_before_get);
    let mut before = serde_json::to_value(&snapshot_before_get).unwrap();
    let mut after = serde_json::to_value(&observed).unwrap();
    // The sampling clock is presentation metadata, not persisted state.
    before.as_object_mut().unwrap().remove("generated_at");
    after.as_object_mut().unwrap().remove("generated_at");
    assert_eq!(before, after);
}

#[tokio::test]
async fn dashboard_oauth_setup_can_start_login_without_runtime_restart() {
    // SecretStore intentionally tightens its own directory permissions.
    // Give it a test-owned directory instead of placing the catalog next
    // to a NamedTempFile in macOS' shared temporary directory.
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let mut registry = AuthAdapterRegistry::default();
    registry.register(Arc::new(WebTestOAuthAdapter {
        id: "web-test-oauth",
        flow: OAuthFlowKind::DeviceCode,
    }));
    let (state, runtime) =
        test_state_at_with_workers_and_auth(&database_path, false, Some(registry)).await;

    let setup = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "oauth-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "oauth-test".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.example.test/v1".to_string(),
                accounts: vec!["oauth-account".to_string()],
                ..ProviderInstanceConfig::default()
            },
            account_id: "oauth-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "web-test-oauth".to_string(),
                credential_ref: "MORPHZ_OAUTH_TEST_TOKEN".to_string(),
                provider: Some("oauth-provider".to_string()),
                label: Some("OAuth test".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: None,
            credential: None,
            managed_secret: None,
            route_id: "oauth-model".to_string(),
            route: ModelRouteConfig {
                aliases: vec!["oauth/model".to_string()],
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "oauth-provider".to_string(),
                    account: Some("oauth-account".to_string()),
                    model: "physical-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    assert_eq!(setup.status(), StatusCode::OK);

    let start = handle_start_provider_oauth_login(
        State(Arc::clone(&state)),
        Path("oauth-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    let start_status = start.status();
    let body = axum::body::to_bytes(start.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(
        start_status,
        StatusCode::CREATED,
        "OAuth start failed: {}",
        String::from_utf8_lossy(&body)
    );
    let challenge: crate::provider::auth::OAuthLoginChallenge =
        serde_json::from_slice(&body).unwrap();
    assert_eq!(challenge.account_id, "oauth-account");
    assert_eq!(challenge.adapter_id, "web-test-oauth");
    assert_eq!(challenge.flow, OAuthFlowKind::DeviceCode);
    assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));
    assert_eq!(
        challenge.verification_uri_complete.as_deref(),
        Some("https://auth.example.test/device?code=MORPHZ-TEST")
    );

    let login_id = challenge.login_id.clone();
    let completed = handle_continue_provider_oauth_login(
        State(Arc::clone(&state)),
        Path(login_id),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(OAuthLoginCompletion::Poll),
    )
    .await
    .into_response();
    let completed_status = completed.status();
    let completed_body = axum::body::to_bytes(completed.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(
        completed_status,
        StatusCode::OK,
        "OAuth completion failed: {}",
        String::from_utf8_lossy(&completed_body)
    );
    let progress: OAuthLoginProgress = serde_json::from_slice(&completed_body).unwrap();
    let OAuthLoginProgress::Complete { account } = progress else {
        panic!("OAuth login did not reach a terminal authenticated state")
    };
    assert_eq!(account.account_id, "oauth-account");
    assert_eq!(account.email.as_deref(), Some("oauth@example.test"));

    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    let account = &snapshot.auth_accounts["oauth-account"];
    let diagnostics = snapshot.oauth_refresh.as_ref().unwrap();
    assert!(diagnostics.instance_id.is_some());
    assert_eq!(diagnostics.requests_started, 0); // Login is not a refresh.
    assert!(!diagnostics.incomplete);
    let mut older_snapshot = serde_json::to_value(&snapshot).unwrap();
    older_snapshot
        .as_object_mut()
        .unwrap()
        .remove("oauth_refresh");
    let older: crate::provider::control::ProviderControlSnapshot =
        serde_json::from_value(older_snapshot).unwrap();
    assert!(older.oauth_refresh.is_none()); // Missing must not mean zero.
    assert!(account.authenticated);
    assert_eq!(
        account
            .oauth_metadata
            .as_ref()
            .and_then(|metadata| metadata.email.as_deref()),
        Some("oauth@example.test")
    );
    assert!(snapshot.provider_instances.contains_key("oauth-provider"));
    assert!(snapshot.model_routes.contains_key("oauth-model"));

    // An operator routing switch preserves the established OAuth login.
    let disabled = runtime
        .control_provider_account(
            "oauth-account",
            account.state.as_ref().map(|state| state.revision),
            ProviderAccountControlAction::Disable,
        )
        .await
        .unwrap();
    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    let account = &snapshot.auth_accounts["oauth-account"];
    assert!(!account.effective_enabled);
    assert!(account.authenticated);
    assert_eq!(
        account.oauth_metadata.as_ref().unwrap().email.as_deref(),
        Some("oauth@example.test")
    );
    assert_eq!(
        account.state.as_ref().unwrap().status,
        crate::memory::ProviderAccountStatus::Disabled
    );
    runtime
        .control_provider_account(
            "oauth-account",
            Some(disabled.revision),
            ProviderAccountControlAction::Enable,
        )
        .await
        .unwrap();
    let enabled = runtime.provider_control_snapshot().await.unwrap();
    assert!(enabled.auth_accounts["oauth-account"].effective_enabled);
    assert!(enabled.auth_accounts["oauth-account"].authenticated);

    let logout = handle_logout_provider_oauth_account(
        State(Arc::clone(&state)),
        Path("oauth-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(logout.status(), StatusCode::OK);
    let logged_out = runtime.provider_control_snapshot().await.unwrap();
    let account = &logged_out.auth_accounts["oauth-account"];
    assert!(!account.authenticated);
    let state = account.state.as_ref().unwrap();
    assert_eq!(state.status, crate::memory::ProviderAccountStatus::Revoked);
    assert_eq!(state.last_error_kind, None);
}

#[tokio::test]
async fn dashboard_oauth_setup_uses_headless_env_secret_backend() {
    let tmp = tempfile::tempdir().unwrap();
    let database_path = tmp.path().join("morphz.db");
    let env_path = tmp.path().join(".env");
    let secret_store = Arc::new(
        SecretStore::with_backends(
            tmp.path().join("managed-secrets.json"),
            "morphz_env_file",
            vec![Arc::new(
                crate::secret_store::HostEnvFileSecretBackend::new(&env_path),
            )],
        )
        .unwrap(),
    );
    let mut registry = AuthAdapterRegistry::default();
    registry.register(Arc::new(WebTestOAuthAdapter {
        id: "web-test-oauth",
        flow: OAuthFlowKind::DeviceCode,
    }));
    let (state, _runtime) = test_state_at_with_workers_auth_and_secrets(
        &database_path,
        false,
        Some(registry),
        Some(secret_store),
    )
    .await;

    let setup = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "oauth-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "oauth-test".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.example.test/v1".to_string(),
                accounts: vec!["oauth-account".to_string()],
                ..ProviderInstanceConfig::default()
            },
            account_id: "oauth-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "web-test-oauth".to_string(),
                credential_ref: "MORPHZ_OAUTH_TEST_TOKEN".to_string(),
                secret_backend: Some("morphz_env_file".to_string()),
                provider: Some("oauth-provider".to_string()),
                label: Some("OAuth test".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: None,
            credential: None,
            managed_secret: None,
            route_id: "oauth-model".to_string(),
            route: ModelRouteConfig {
                aliases: vec!["oauth/model".to_string()],
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "oauth-provider".to_string(),
                    account: Some("oauth-account".to_string()),
                    model: "physical-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    assert_eq!(setup.status(), StatusCode::OK);

    let start = handle_start_provider_oauth_login(
        State(Arc::clone(&state)),
        Path("oauth-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    let start_status = start.status();
    let body = axum::body::to_bytes(start.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(
        start_status,
        StatusCode::CREATED,
        "OAuth start failed: {}",
        String::from_utf8_lossy(&body)
    );
    let challenge: crate::provider::auth::OAuthLoginChallenge =
        serde_json::from_slice(&body).unwrap();
    assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));

    // An unfinished login is process-local transaction state. It must not
    // create a Secret Backend record or even an empty env file.
    assert!(!env_path.exists());

    let completed = handle_continue_provider_oauth_login(
        State(state),
        Path(challenge.login_id),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(OAuthLoginCompletion::Poll),
    )
    .await
    .into_response();
    assert_eq!(completed.status(), StatusCode::OK);

    let env = std::fs::read_to_string(env_path).unwrap();
    assert!(!env.contains("MORPHZ_OAUTH_LOGIN_"));
    assert!(env.contains("MORPHZ_OAUTH_TEST_TOKEN="));
}

#[tokio::test]
async fn dashboard_model_capacity_is_persistent_and_immediately_updates_context_budget() {
    let (_database, state, runtime) = test_state().await;
    let managed_config_path = state.managed_config_path.clone().unwrap();
    let response = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: None,
            reasoning_effort: None,
            prompt_token_limit: Some(1_000_000),
        }),
    )
    .await
    .into_response();

    if response.status() != StatusCode::OK {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        panic!(
            "unexpected capacity response {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    assert_eq!(
        runtime.model_context_capacity().prompt_token_limit,
        1_000_000
    );
    let budget = runtime.context_token_budget("context-test").await.unwrap();
    assert_eq!(budget.physical_prompt_token_limit, 1_000_000);
    let managed = std::fs::read_to_string(managed_config_path).unwrap();
    assert!(managed.contains("max_input_tokens = 1000000"));
}

#[tokio::test]
async fn dashboard_model_capacity_follows_modern_route_without_legacy_provider() {
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let managed_config_path = database_path.with_extension("managed").join("managed.toml");
    std::fs::create_dir_all(managed_config_path.parent().unwrap()).unwrap();
    let managed = r#"
[llm]
model = "grok-route"

[services.xai-subscription]
adapter = "xai-grok"
protocol = "openai-responses"
base_url = "https://api.x.ai/v1"
accounts = ["xai-account"]

[services.xai-subscription.models."grok-4.5"]
max_input_tokens = 262144

[accounts.xai-account]
auth_adapter = "none"
provider = "xai-subscription"

[models.grok-route]
service = "xai-subscription"
physical_model = "grok-4.5"
account = "xai-account"
"#;
    std::fs::write(&managed_config_path, managed).unwrap();
    let config: AppConfig = toml::from_str(managed).unwrap();
    assert_eq!(config.llm.provider, None);
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&database_path, true, config, None, None).await;

    let response = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: None,
            reasoning_effort: None,
            prompt_token_limit: Some(1_000_000),
        }),
    )
    .await
    .into_response();

    if response.status() != StatusCode::OK {
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        panic!(
            "unexpected routed capacity response {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    assert_eq!(
        runtime.model_context_capacity().prompt_token_limit,
        1_000_000
    );
    let budget = runtime.context_token_budget("context-test").await.unwrap();
    assert_eq!(budget.physical_prompt_token_limit, 1_000_000);

    let persisted: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
    assert_eq!(persisted.llm.provider, None);
    assert_eq!(persisted.llm.model, "grok-route");
    assert_eq!(
        persisted.provider_instances["xai-subscription"].models["grok-4.5"].max_input_tokens,
        Some(1_000_000)
    );
}

#[tokio::test]
async fn local_provider_setup_discovery_enablement_switch_probe_capacity_and_restart() {
    let provider_app = axum::Router::new()
        .route(
            "/models",
            get(|headers: HeaderMap| async move {
                let authorized = headers
                    .get(header::AUTHORIZATION)
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| {
                        matches!(
                            value,
                            "Bearer ephemeral-test-key" | "Bearer durable-test-key"
                        )
                    });
                if !authorized {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                Json(json!({
                    "data": [
                        {
                            "id": "model-a",
                            "input_modalities": ["text", "audio"],
                            "context_window_tokens": 200_000,
                            "max_input_tokens": 190_000,
                            "max_output_tokens": 10_000
                        },
                        { "id": "model-b" }
                    ]
                }))
                .into_response()
            }),
        )
        .route(
            "/responses",
            post(|headers: HeaderMap, Json(request): Json<Value>| async move {
                if headers
                    .get(header::AUTHORIZATION)
                    .and_then(|value| value.to_str().ok())
                    != Some("Bearer durable-test-key")
                {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                if request.get("stream").and_then(Value::as_bool) == Some(true) {
                    return (
                        [(header::CONTENT_TYPE, "text/event-stream")],
                        concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"E2E_OK\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"output_tokens\":1}}}\n\n"
                        ),
                    )
                        .into_response();
                }
                Json(json!({
                    "status": "completed",
                    "output": [{
                        "type": "message",
                        "content": [{ "type": "output_text", "text": "E2E_OK" }]
                    }]
                }))
                .into_response()
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, provider_app).await.unwrap();
    });
    let base_url = format!("http://{address}");

    let temp = tempfile::tempdir().unwrap();
    let database_path = temp.path().join("morphz.db");
    let secret_store = Arc::new(
        SecretStore::new(
            temp.path().join("managed-secrets.json"),
            Arc::new(WebTestSecretBackend::default()),
        )
        .unwrap(),
    );
    let initial_config = AppConfig::default();
    let routed_client = Arc::new(crate::provider::routing::RoutedClient::empty(
        initial_config.llm.clone(),
    ));
    let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
        &database_path,
        true,
        initial_config,
        routed_client.clone(),
        None,
        Some(Arc::clone(&secret_store)),
    )
    .await;

    let discovered = handle_discover_provider_models(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(DiscoverProviderModelsRequest {
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: base_url.clone(),
            api_key: "ephemeral-test-key".to_string(),
        }),
    )
    .await
    .into_response();
    assert_eq!(discovered.status(), StatusCode::OK);
    let discovered_body = axum::body::to_bytes(discovered.into_body(), usize::MAX)
        .await
        .unwrap();
    let discovered: Value = serde_json::from_slice(&discovered_body).unwrap();
    assert_eq!(discovered["models"], json!(["model-a", "model-b"]));

    let setup = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "local-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: base_url.clone(),
                accounts: vec!["local-account".to_string()],
                models: BTreeMap::from([(
                    "model-a".to_string(),
                    crate::config::ProviderModelConfig::default(),
                )]),
                ..ProviderInstanceConfig::default()
            },
            account_id: "local-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "local-provider-api-key".to_string(),
                provider: Some("local-provider".to_string()),
                label: Some("Local test".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: Some("local-provider-api-key".to_string()),
            credential: Some(crate::config::CredentialConfig {
                source: crate::config::CredentialSource::Env,
                name: Some("MORPHZ_WEB_TEST_LOCAL_PROVIDER_API_KEY".to_string()),
                ..crate::config::CredentialConfig::default()
            }),
            managed_secret: None,
            route_id: "route-a".to_string(),
            route: ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "local-provider".to_string(),
                    model: "model-a".to_string(),
                    account: Some("local-account".to_string()),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    assert_eq!(setup.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "route-a");
    assert_eq!(
        runtime.provider_catalog_config().unwrap().llm.model,
        "route-a"
    );

    // An environment-only connection can outlive the process that supplied
    // its key. Report the missing credential, not an opaque server error;
    // recovery uses the normal revision-fenced credential API.
    let missing = handle_refresh_provider_account_catalog(
        State(Arc::clone(&state)),
        Path("local-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ProviderAccountDiagnosticRequest { model: None }),
    )
    .await
    .into_response();
    assert_eq!(missing.status(), StatusCode::FAILED_DEPENDENCY);
    let body = axum::body::to_bytes(missing.into_body(), usize::MAX)
        .await
        .unwrap();
    let failure: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(failure["error"]["code"], "credential_missing");
    assert_eq!(
        failure["error"]["message"],
        "Provider credential is missing"
    );
    assert!(runtime
        .provider_control_snapshot()
        .await
        .unwrap()
        .discovered_models
        .is_empty());
    let connection = state.sdk.api_connection_settings("local-account").unwrap();
    let restored = handle_update_api_connection(
        State(Arc::clone(&state)),
        Path("local-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(crate::sdk::ApiConnectionUpdate::Credential {
            expected_version: connection.version,
            api_key: "durable-test-key".to_string(),
        }),
    )
    .await
    .into_response();
    assert_eq!(restored.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "route-a");

    let second_setup = handle_put_provider_catalog_setup(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderCatalogSetupRequest {
            provider_id: "second-provider".to_string(),
            provider: ProviderInstanceConfig {
                adapter: "openai-compatible".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: base_url.clone(),
                accounts: vec!["second-account".to_string()],
                models: BTreeMap::from([(
                    "model-a".to_string(),
                    crate::config::ProviderModelConfig::default(),
                )]),
                ..ProviderInstanceConfig::default()
            },
            account_id: "second-account".to_string(),
            account: AuthAccountConfig {
                auth_adapter: "none".to_string(),
                provider: Some("second-provider".to_string()),
                ..AuthAccountConfig::default()
            },
            credential_id: None,
            credential: None,
            managed_secret: None,
            route_id: "route-z".to_string(),
            route: ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "second-provider".to_string(),
                    model: "model-a".to_string(),
                    account: Some("second-account".to_string()),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            },
        }),
    )
    .await
    .into_response();
    assert_eq!(second_setup.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "route-a");
    assert_eq!(
        runtime.provider_catalog_config().unwrap().llm.model,
        "route-a"
    );
    let after_second_setup: AppConfig = toml::from_str(
        &std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(after_second_setup.llm.model, "route-a");

    let refreshed = handle_refresh_provider_account_catalog(
        State(Arc::clone(&state)),
        Path("local-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(ProviderAccountDiagnosticRequest { model: None }),
    )
    .await
    .into_response();
    assert_eq!(refreshed.status(), StatusCode::OK);
    let refreshed_body = axum::body::to_bytes(refreshed.into_body(), usize::MAX)
        .await
        .unwrap();
    let refreshed: Value = serde_json::from_slice(&refreshed_body).unwrap();
    assert_eq!(
        refreshed["discovered_models"],
        json!(["model-a", "model-b"])
    );
    assert_eq!(
        refreshed["discovered_model_profiles"]["model-a"]["max_input_tokens"],
        190_000
    );
    assert_eq!(refreshed["health_verified"], true);
    let mut bound = routed_client.primary_binding().unwrap();
    crate::llm::Client::bind_media_inputs(routed_client.as_ref(), &mut bound)
        .await
        .unwrap();
    assert_eq!(
        bound.observed_input_modalities,
        Some(vec![crate::config::InputModality::Audio])
    );

    let enabled = handle_put_provider_account_models(
        State(Arc::clone(&state)),
        Path("local-account".to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(PutProviderAccountModelsRequest {
            models: vec![
                ProviderAccountModelSelection {
                    input_modalities: None,
                    supported_reasoning_efforts: None,
                    anthropic_thinking: None,
                    prompt_cache_strategy: None,
                    id: "model-a".to_string(),
                    alias: Some("primary-local".to_string()),
                    context_window_tokens: Some(200_000),
                    max_input_tokens: Some(190_000),
                    max_output_tokens: Some(10_000),
                    max_input_attachments: Some(64),
                    max_input_attachment_bytes: Some(64 * 1024 * 1024),
                    max_input_attachment_total_bytes: Some(192 * 1024 * 1024),
                },
                ProviderAccountModelSelection {
                    input_modalities: None,
                    supported_reasoning_efforts: None,
                    anthropic_thinking: None,
                    prompt_cache_strategy: None,
                    id: "model-b".to_string(),
                    alias: None,
                    context_window_tokens: None,
                    max_input_tokens: None,
                    max_output_tokens: None,
                    max_input_attachments: None,
                    max_input_attachment_bytes: None,
                    max_input_attachment_total_bytes: None,
                },
            ],
        }),
    )
    .await
    .into_response();
    assert_eq!(enabled.status(), StatusCode::OK);
    let options = runtime.inference_model_options().await.unwrap();
    assert!(options
        .iter()
        .any(|option| option.id == "route-a" && option.label == "primary-local"));
    assert!(options
        .iter()
        .any(|option| option.id == "model-b" && option.label == "model-b"));

    let switched = handle_update_inference(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("model-b".to_string()),
            reasoning_effort: None,
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(switched.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "model-b");

    let completion = routed_completion_for_session(
        &runtime,
        routed_client.as_ref(),
        "session-local-provider",
        "health",
    )
    .await;
    assert_eq!(completion.content, "E2E_OK");
    // The unscoped Client API and process health probe are explicit
    // operator operations. Neither may invent a fake `operator` Context,
    // while ordinary Runtime Evaluations remain Agent-account fenced.
    routed_client.probe_health().await.unwrap();

    let capacity = handle_update_inference(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: None,
            reasoning_effort: None,
            prompt_token_limit: Some(300_000),
        }),
    )
    .await
    .into_response();
    assert_eq!(capacity.status(), StatusCode::OK);
    assert_eq!(runtime.model_context_capacity().prompt_token_limit, 300_000);

    let managed_config_path = state.managed_config_path.as_deref().unwrap();
    let persisted: AppConfig =
        toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
    assert_eq!(persisted.llm.provider, None);
    assert_eq!(persisted.llm.model, "model-b");
    assert_eq!(
        persisted.provider_instances["local-provider"].models["model-a"].input_modalities,
        None
    );
    assert_eq!(
        persisted.provider_instances["local-provider"].models["model-a"].max_input_attachments,
        Some(64)
    );
    assert_eq!(
        persisted.provider_instances["local-provider"].models["model-a"]
            .max_input_attachment_total_bytes,
        Some(192 * 1024 * 1024)
    );
    assert_eq!(
        persisted.provider_instances["local-provider"].models["model-b"].max_input_tokens,
        Some(300_000)
    );

    let restarted_client = Arc::new(
        crate::provider::routing::RoutedClient::new(&persisted, persisted.llm.model.clone())
            .unwrap(),
    );
    let restart_database_path = temp.path().join("restarted.db");
    let (_restarted_state, restarted_runtime) = test_state_at_with_config_client_auth_and_secrets(
        &restart_database_path,
        true,
        persisted,
        restarted_client.clone(),
        None,
        Some(secret_store),
    )
    .await;
    let restarted_completion = routed_completion_for_session(
        &restarted_runtime,
        restarted_client.as_ref(),
        "session-local-provider-restarted",
        "after restart",
    )
    .await;
    assert_eq!(restarted_completion.content, "E2E_OK");
}

#[tokio::test]
async fn dashboard_model_control_switches_only_to_the_configured_catalog() {
    let (_database, state, runtime) = test_state().await;
    let response = handle_update_inference(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("fixture-model".to_string()),
            reasoning_effort: None,
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "fixture-model");

    let rejected = handle_update_inference(
        State(state),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateInferenceRequest {
            model: Some("unlisted-model".to_string()),
            reasoning_effort: None,
            prompt_token_limit: None,
        }),
    )
    .await
    .into_response();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    assert_eq!(runtime.model(), "fixture-model");
}

#[tokio::test]
async fn response_annotation_setting_is_operator_only_persistent_and_revision_fenced() {
    use crate::response_annotations::Protocol;
    let (_database, state, runtime) = test_state().await;
    let mut state = Arc::try_unwrap(state).ok().unwrap();
    state.auth_token = Some("test-operator".into());
    state.gateway_token = Some("test-gateway".into());
    let path = state.core_config_path.clone().unwrap();
    let state = Arc::new(state);
    let mut gateway = HeaderMap::new();
    gateway.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer test-gateway"),
    );
    assert_eq!(
        handle_get_response_annotations(
            State(state.clone()),
            gateway.clone(),
            Query(AuthQuery::default())
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        handle_update_response_annotations(
            State(state.clone()),
            gateway,
            Query(AuthQuery::default()),
            Json(UpdateResponseAnnotationsRequest {
                mode: Protocol::On,
                expected_mode: Protocol::Off
            })
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(runtime.default_response_annotations(), Protocol::Off);
    let mut operator = HeaderMap::new();
    operator.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer test-operator"),
    );
    let response = handle_update_response_annotations(
        State(state.clone()),
        operator.clone(),
        Query(AuthQuery::default()),
        Json(UpdateResponseAnnotationsRequest {
            mode: Protocol::On,
            expected_mode: Protocol::Off,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(runtime.default_response_annotations(), Protocol::On);
    let persisted: AppConfig = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(persisted.orchestrator.response_annotations, Protocol::On);
    let restarted = MorphzRuntime::builder(persisted, Arc::new(ReplyClient::default()))
        .database_path(path.with_extension("restart.sqlite").to_str().unwrap())
        .build()
        .await
        .unwrap();
    assert_eq!(restarted.default_response_annotations(), Protocol::On);
    assert!(serde_json::from_value::<UpdateResponseAnnotationsRequest>(
        json!({"mode":"auto","expected_mode":"on"})
    )
    .is_err());
    assert_eq!(
        handle_update_response_annotations(
            State(state.clone()),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(UpdateResponseAnnotationsRequest {
                mode: Protocol::Off,
                expected_mode: Protocol::Off
            })
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(runtime.default_response_annotations(), Protocol::On);
    assert_eq!(
        handle_update_response_annotations(
            State(state),
            operator,
            Query(AuthQuery::default()),
            Json(UpdateResponseAnnotationsRequest {
                mode: Protocol::Off,
                expected_mode: Protocol::On
            })
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert_eq!(runtime.default_response_annotations(), Protocol::Off);
    let persisted: AppConfig = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(persisted.orchestrator.response_annotations, Protocol::Off);
    let invalid = path.join("not-a-file.toml");
    assert!(runtime
        .set_default_response_annotations(Protocol::On, Protocol::Off, &invalid)
        .is_err());
    assert_eq!(
        runtime.default_response_annotations(),
        Protocol::Off,
        "failed persistence must not change live admission"
    );
}

#[tokio::test]
async fn dashboard_evaluation_model_policy_updates_runtime_and_managed_config_atomically() {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "primary-model".to_string();
    config.llm.models = vec!["primary-model".to_string(), "worker-model".to_string()];
    let mut provider = crate::config::ProviderConfig {
        protocol: crate::config::ModelProtocol::OpenaiResponses,
        base_url: "http://localhost:8317/v1".to_string(),
        ..crate::config::ProviderConfig::default()
    };
    provider.models.insert(
        "primary-model".to_string(),
        crate::config::ProviderModelConfig::default(),
    );
    provider.models.insert(
        "worker-model".to_string(),
        crate::config::ProviderModelConfig::default(),
    );
    config
        .providers
        .insert("fixture-provider".to_string(), provider);
    let (state, runtime) =
        test_state_at_with_config_auth_and_secrets(&path, true, config, None, None).await;

    let response = handle_update_evaluation_model_policy(
        State(Arc::clone(&state)),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateEvaluationModelPolicyRequest {
            primary_model: "worker-model".to_string(),
            expected_policy: Some(ExpectedEvaluationModelPolicy {
                primary_model: "primary-model".to_string(),
                allowed_evaluation_models: vec![],
            }),
            allowed_evaluation_models: vec![
                "primary-model".to_string(),
                "worker-model".to_string(),
                "primary-model".to_string(),
            ],
        }),
    )
    .await
    .into_response();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(runtime.model(), "worker-model");
    let snapshot = runtime.provider_control_snapshot().await.unwrap();
    assert_eq!(snapshot.selected_model_alias, "worker-model");
    for (primary, extra) in [
        ("primary-model", vec!["primary-model".into()]),
        ("worker-model", vec![]),
    ] {
        let stale = handle_update_evaluation_model_policy(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateEvaluationModelPolicyRequest {
                primary_model: "primary-model".into(),
                allowed_evaluation_models: vec![],
                expected_policy: Some(ExpectedEvaluationModelPolicy {
                    primary_model: primary.into(),
                    allowed_evaluation_models: extra,
                }),
            }),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        assert_eq!(runtime.model(), "worker-model");
    }
    assert_eq!(
        snapshot.allowed_evaluation_models,
        vec!["primary-model".to_string()]
    );
    let managed_path = state.managed_config_path.as_ref().unwrap();
    let persisted: toml::Value = toml::from_str(
        &std::fs::read_to_string(managed_path)
            .expect("evaluation model policy should be persisted"),
    )
    .unwrap();
    assert_eq!(persisted["llm"]["model"].as_str(), Some("worker-model"));
    assert_eq!(
        persisted["llm"]["allowed_evaluation_models"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(toml::Value::as_str)
            .collect::<Vec<_>>(),
        vec!["primary-model"]
    );
}

#[tokio::test]
async fn dashboard_session_policy_controls_are_scoped_persistent_and_catalog_validated() {
    let (_database, state, runtime) = test_state().await;
    let session_id = "session-model-scope";
    runtime
        .ensure_session(crate::memory::NewSession {
            id: session_id.to_string(),
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            parent_session_id: None,
            title: "Session model scope".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .register_execution_target(ExecutionTargetRegistration {
            id: "edge-dashboard-session".to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Dashboard laptop".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("linux-x86_64".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({"test": "session_default_target"}),
            policy_digest: "dashboard-session-target-policy".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let selected = handle_update_session(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            model_alias: Some("fixture-model".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(selected.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .model_alias
            .as_deref(),
        Some("fixture-model")
    );
    assert_eq!(runtime.model(), "fixture-model");

    let reasoning = handle_update_session(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            reasoning_effort: Some("high".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(reasoning.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .reasoning_effort
            .as_deref(),
        Some("high")
    );

    let permissions = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            permission_mode: Some(SessionPermissionModePatch::FullAccess),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(permissions.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .permission_mode,
        Some(crate::permission::PermissionMode::FullAccess)
    );
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .sandbox_mode,
        None
    );

    let target = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            default_target_id: Some("edge-dashboard-session".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(target.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .default_target_id
            .as_deref(),
        Some("edge-dashboard-session")
    );
    let availability = handle_get_session_execution_targets(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
    )
    .await
    .into_response();
    assert_eq!(availability.status(), StatusCode::OK);
    let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
        .await
        .unwrap();
    let availability: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(availability["selected_target_id"], "edge-dashboard-session");
    assert_eq!(
        availability["effective_target_id"],
        "edge-dashboard-session"
    );
    assert_eq!(availability["selection_source"], "session");
    assert_eq!(availability["ready"], true);
    assert_eq!(availability["onboarding"]["required"], false);

    let inherit_target = handle_update_session_policy(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionPolicyRequest {
            default_target_id: Some("inherit".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(inherit_target.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .default_target_id,
        None
    );

    let rejected = handle_update_session(
        State(Arc::clone(&state)),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            model_alias: Some("missing-model".to_string()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .model_alias
            .as_deref(),
        Some("fixture-model")
    );

    for ambiguous in ["default", "provider_default"] {
        let rejected_session = handle_update_session(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                reasoning_effort: Some(ambiguous.to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected_session.status(), StatusCode::BAD_REQUEST);

        let rejected_inference = handle_update_inference(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: None,
                reasoning_effort: Some(ambiguous.to_string()),
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected_inference.status(), StatusCode::BAD_REQUEST);
    }

    let inherited = handle_update_session(
        State(state),
        Path(session_id.to_string()),
        HeaderMap::new(),
        Query(AuthQuery::default()),
        Json(UpdateSessionRequest {
            model_alias: Some(String::new()),
            reasoning_effort: Some(String::new()),
            ..Default::default()
        }),
    )
    .await
    .into_response();
    assert_eq!(inherited.status(), StatusCode::OK);
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .model_alias,
        None
    );
    assert_eq!(
        runtime
            .get_session(session_id)
            .await
            .unwrap()
            .unwrap()
            .reasoning_effort,
        None
    );
}

struct FailingStartOAuthAdapter {
    id: &'static str,
    flow: OAuthFlowKind,
    error: Arc<Mutex<String>>,
}

#[async_trait::async_trait]
impl AuthAdapter for FailingStartOAuthAdapter {
    fn id(&self) -> &'static str {
        self.id
    }

    fn version(&self) -> &'static str {
        "1"
    }

    fn flow(&self) -> OAuthFlowKind {
        self.flow
    }

    async fn start_login(&self) -> Result<AdapterLoginStart, String> {
        Err(self.error.lock().unwrap().clone())
    }

    async fn continue_login(
        &self,
        _state: &Value,
        _completion: OAuthLoginCompletion,
    ) -> Result<AdapterLoginResult, String> {
        unreachable!("failing start_login test adapter never continues")
    }

    async fn refresh(&self, _current: &OAuthTokenSet) -> Result<OAuthTokenSet, String> {
        unreachable!("failing start_login test adapter never refreshes")
    }

    fn materialize(&self, _token: &OAuthTokenSet) -> Result<RequestAuthorization, String> {
        unreachable!("failing start_login test adapter never materializes")
    }
}

#[tokio::test]
async fn oauth_provider_setup_surfaces_safe_classified_start_errors_and_redacts_internal_failures()
{
    let tmp = TempSqliteDb::new().unwrap();
    let database_path = tmp.path().to_path_buf();
    let error = Arc::new(Mutex::new(
        "OpenAI rejected Codex device-code login because the Runtime server's region is not supported (unsupported_country_region_territory)."
            .to_string(),
    ));
    let mut registry = AuthAdapterRegistry::default();
    registry.register(Arc::new(FailingStartOAuthAdapter {
        id: "codex-oauth",
        flow: OAuthFlowKind::AuthorizationCodePkce,
        error: Arc::clone(&error),
    }));
    registry.register(Arc::new(FailingStartOAuthAdapter {
        id: "codex-device-oauth",
        flow: OAuthFlowKind::DeviceCode,
        error: Arc::clone(&error),
    }));
    let (state, runtime) =
        test_state_at_with_workers_and_auth(&database_path, false, Some(registry)).await;
    let initial_accounts: std::collections::BTreeSet<String> = runtime
        .provider_control_snapshot()
        .await
        .unwrap()
        .auth_accounts
        .into_keys()
        .collect();

    let call_start = |service: &str| {
        let state = Arc::clone(&state);
        let service = service.to_string();
        async move {
            let response = handle_start_oauth_provider_setup(
                State(state),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(StartOAuthProviderSetupRequest { service }),
            )
            .await
            .into_response();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: Value = serde_json::from_slice(&body).unwrap();
            (status, json)
        }
    };

    let (status, json) = call_start("codex-device").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json["error"]["code"], "unavailable");
    assert!(json["error"]["message"]
        .as_str()
        .unwrap()
        .contains("unsupported_country_region_territory"));
    let after_accounts: std::collections::BTreeSet<String> = runtime
        .provider_control_snapshot()
        .await
        .unwrap()
        .auth_accounts
        .into_keys()
        .collect();
    assert_eq!(after_accounts, initial_accounts);

    *error.lock().unwrap() =
        "the current ChatGPT account or workspace has not enabled Codex device-code login"
            .to_string();
    let (status, json) = call_start("codex-device").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"]["code"], "invalid_argument");
    assert!(json["error"]["message"]
        .as_str()
        .unwrap()
        .contains("device-code login"));

    *error.lock().unwrap() =
        "Codex Device Authorization returned HTTP 403 Forbidden: secret-body-token".to_string();
    let (status, json) = call_start("codex-device").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json["error"]["code"], "unavailable");
    let message = json["error"]["message"].as_str().unwrap();
    assert!(message.contains("rejected the login request (HTTP 403)"));
    assert!(!message.contains("secret-body-token"));

    *error.lock().unwrap() = "unexpected internal crash: secret-body-token".to_string();
    let (status, json) = call_start("codex").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(json["error"]["code"], "internal");
    assert_eq!(
        json["error"]["message"],
        "The server could not complete the request"
    );
}
