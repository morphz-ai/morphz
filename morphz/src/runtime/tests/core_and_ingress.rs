use super::*;

#[tokio::test]
async fn provider_policy_defaults_follow_live_catalog_and_preserve_restrictions() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.auth_accounts.insert(
        "legacy-account".to_string(),
        AuthAccountConfig {
            auth_adapter: "none".to_string(),
            ..AuthAccountConfig::default()
        },
    );
    config.provider_instances.insert(
        "policy-provider".into(),
        crate::config::ProviderInstanceConfig {
            adapter: "openai-compatible".into(),
            base_url: "https://models.example.test/v1".into(),
            accounts: vec!["legacy-account".into()],
            ..Default::default()
        },
    );
    config.model_routes.insert(
        "policy-model".into(),
        crate::config::ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "policy-provider".into(),
                model: "policy-model".into(),
                ..Default::default()
            }],
            ..Default::default()
        },
    );
    let client = Arc::new(
        crate::provider::routing::RoutedClient::new(&config, "policy-model".into()).unwrap(),
    );
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime
        .inner
        .store
        .ensure_agent(NewAgent {
            id: "legacy-agent".to_string(),
            title: "Legacy Agent".to_string(),
            root_context_id: "legacy-context".to_string(),
        })
        .await
        .unwrap();

    runtime.start().await.unwrap();
    let adopted = runtime
        .agent_provider_bindings("legacy-agent")
        .await
        .unwrap();
    assert_eq!(adopted.bindings.len(), 1);
    assert_eq!(adopted.bindings[0].account_id, "legacy-account");
    assert_eq!(adopted.mode, AgentProviderPolicyMode::Inherit);

    let created = runtime
        .create_agent_bundle(
            NewAgent {
                id: "new-agent".to_string(),
                title: "New Agent".to_string(),
                root_context_id: "new-context".to_string(),
            },
            NewCognitiveContext {
                id: "new-context".to_string(),
                agent_id: "new-agent".to_string(),
                title: "New Context".to_string(),
            },
            NewSession {
                id: "new-session".to_string(),
                agent_id: "new-agent".to_string(),
                context_id: "new-context".to_string(),
                parent_session_id: None,
                title: "New Session".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    assert_eq!(created.agent.id, "new-agent");
    assert_eq!(
        runtime
            .agent_provider_bindings("new-agent")
            .await
            .unwrap()
            .bindings
            .len(),
        1
    );
    // The default is dynamic, not a copied startup snapshot.
    let mut catalog = runtime.provider_catalog_config().unwrap();
    catalog.auth_accounts.insert(
        "later-account".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            ..Default::default()
        },
    );
    catalog.auth_accounts.insert(
        "disabled-account".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            enabled: false,
            ..Default::default()
        },
    );
    runtime.replace_provider_catalog(catalog).await.unwrap();
    for agent in ["new-agent", "legacy-agent"] {
        assert_eq!(
            runtime
                .agent_provider_bindings(agent)
                .await
                .unwrap()
                .bindings
                .len(),
            2
        );
    }
    runtime
        .set_agent_provider_policy(
            "new-agent",
            AgentProviderPolicyMode::Restricted,
            &[],
            Some(1),
        )
        .await
        .unwrap();

    // Explicit policy edits publish the same durable configuration epoch
    // as route edits, so waiting Objectives can resume without probing an
    // unrelated healthy account. Idempotent saves do not create new epochs.
    for _ in 0..2 {
        runtime
            .bind_agent_provider_account("new-agent", "legacy-account")
            .await
            .unwrap();
    }
    for _ in 0..2 {
        runtime
            .unbind_agent_provider_account("new-agent", "legacy-account")
            .await
            .unwrap();
    }
    let changes = runtime
        .inner
        .store
        .query(QueryFilter {
            topic: Some(TYPE_MODEL_CONFIGURATION_CHANGED.to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    for reason in [
        "agent_provider_account_bound",
        "agent_provider_account_unbound",
    ] {
        assert_eq!(
            changes
                .iter()
                .filter(|event| event.payload.get("reason").and_then(Value::as_str) == Some(reason))
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn provider_policy_empty_startup_and_restart_preserve_explicit_denials() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let agent_id = runtime.inner.identity.agent_id.clone();
    assert_eq!(
        runtime
            .inner
            .store
            .get_agent_provider_bindings(&agent_id)
            .await
            .unwrap()
            .unwrap()
            .mode,
        AgentProviderPolicyMode::Inherit
    );
    runtime
        .inner
        .store
        .ensure_agent(NewAgent {
            id: "explicit-empty-agent".into(),
            title: "Explicit empty policy".into(),
            root_context_id: "explicit-empty-context".into(),
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .initialize_agent_provider_bindings("explicit-empty-agent", &[])
        .await
        .unwrap();

    let mut config = AppConfig::default();
    config.auth_accounts.insert(
        "restored-account".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            ..AuthAccountConfig::default()
        },
    );
    let restored = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    restored.start().await.unwrap();
    let adopted = restored.agent_provider_bindings(&agent_id).await.unwrap();
    assert_eq!(adopted.bindings.len(), 1);
    assert_eq!(adopted.bindings[0].account_id, "restored-account");
    assert!(restored
        .agent_provider_bindings("explicit-empty-agent")
        .await
        .unwrap()
        .bindings
        .is_empty());
    // Removing the last granted account remains an explicit decision.
    restored
        .unbind_agent_provider_account(&agent_id, "restored-account")
        .await
        .unwrap();
    restored
        .inner
        .store
        .initialize_agent_provider_bindings(&agent_id, &["restored-account".into()])
        .await
        .unwrap();
    assert!(restored
        .agent_provider_bindings(&agent_id)
        .await
        .unwrap()
        .bindings
        .is_empty());
}

#[test]
fn runtime_overview_keeps_a_background_job_live_after_its_thread_is_terminal() {
    let now = chrono::Utc::now();
    let session = SessionRecord {
        id: "session-background".to_string(),
        agent_id: "agent-default".to_string(),
        context_id: "context-default".to_string(),
        parent_session_id: None,
        title: "Background work".to_string(),
        status: crate::memory::SessionStatus::Active,
        model_alias: None,
        reasoning_effort: None,
        permission_mode: None,
        sandbox_mode: None,
        default_target_id: None,
        context_sharing: crate::memory::SessionContextSharing::Shared,
        created_at: now,
        updated_at: now,
        last_activity_at: now,
        attention_state: crate::memory::SessionAttentionState::Active,
        attention_revision: 0,
        attention_reason: None,
        attention_changed_at: None,
        attention_event_id: None,
    };
    let job = ExecutionJobMonitorRecord {
        id: "job-background".to_string(),
        activation_id: "activation-background".to_string(),
        thread_id: "thread-completed".to_string(),
        context_id: "context-default".to_string(),
        session_id: "session-background".to_string(),
        status: ExecutionJobStatus::Running,
        tool_name: "exec/background".to_string(),
        target_id: "target-default".to_string(),
        progress_ref: None,
        error: None,
        updated_at: now,
        checkpoint_generation: None,
        checkpoint_due_at: None,
    };
    let overview =
        runtime_overview_session(session, Vec::new(), &[], &[], &[job], &[], &HashMap::new());

    assert_eq!(overview.state, RuntimeSessionState::Running);
    assert_eq!(overview.open_thread_count, 0);
    assert_eq!(overview.active_execution_job_count, 1);
    assert_eq!(overview.execution_jobs[0].id, "job-background");
    assert!(overview.threads.is_empty());
}

#[test]
fn model_context_capacity_uses_exact_provider_model_profile_and_falls_back() {
    let mut config = AppConfig::default();
    config.llm.provider = Some("proxy".to_string());
    config.orchestrator.context_hard_token_limit = 262_144;
    let mut provider = ProviderConfig::default();
    provider.models.insert(
        "model-a".to_string(),
        ProviderModelConfig {
            context_window_tokens: Some(1_000_000),
            max_input_tokens: None,
            max_output_tokens: Some(32_000),
            ..ProviderModelConfig::default()
        },
    );
    config.providers.insert("proxy".to_string(), provider);

    let configured = resolve_model_context_capacity(&config, "model-a");
    assert_eq!(configured.prompt_token_limit, 968_000);
    assert_eq!(configured.context_window_tokens, Some(1_000_000));
    assert_eq!(configured.max_output_tokens, Some(32_000));
    assert_eq!(configured.source, "provider-model-config");

    let fallback = resolve_model_context_capacity(&config, "MODEL-A");
    assert_eq!(fallback.prompt_token_limit, 262_144);
    assert_eq!(fallback.context_window_tokens, None);
    assert_eq!(fallback.source, "runtime-default");
}

#[test]
fn physical_output_budget_matches_request_override_for_legacy_and_routed_models() {
    let mut config = AppConfig::default();
    config.llm.provider = Some("proxy".into());
    let profile = ProviderModelConfig {
        context_window_tokens: Some(262_144),
        max_output_tokens: Some(131_072),
        ..Default::default()
    };
    config.providers.insert(
        "proxy".into(),
        ProviderConfig {
            base_url: "https://legacy-provider.invalid/v1".into(),
            models: BTreeMap::from([("physical".into(), profile.clone())]),
            ..Default::default()
        },
    );
    config.auth_accounts.insert(
        "test-account".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            ..Default::default()
        },
    );
    config.provider_instances.insert(
        "routed-provider".into(),
        crate::config::ProviderInstanceConfig {
            adapter: "protocol-compatible".into(),
            base_url: "https://provider.invalid/v1".into(),
            accounts: vec!["test-account".into()],
            models: BTreeMap::from([("physical".into(), profile)]),
            ..Default::default()
        },
    );
    config.model_routes.insert(
        "route".into(),
        crate::config::ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "routed-provider".into(),
                model: "physical".into(),
                ..Default::default()
            }],
            ..Default::default()
        },
    );
    EffectiveProviderCatalog::from_config(&config).expect("valid physical-output-budget fixture");
    for override_limit in [None, Some(32_768)] {
        config.llm.max_output_tokens = override_limit;
        for model in ["physical", "route"] {
            let budget = resolve_model_context_capacity(&config, model);
            let output = override_limit.unwrap_or(131_072) as usize;
            assert_eq!(budget.max_output_tokens, Some(output));
            assert_eq!(budget.prompt_token_limit, 262_144 - output, "{model}");
        }
    }
}

#[tokio::test]
async fn model_configuration_change_wakes_configuration_objectives_and_provider_threads() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime
        .inner
        .store
        .create_agent_bundle(
            NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Configuration wake agent".to_string(),
                root_context_id: runtime.identity().context_id.clone(),
            },
            NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Configuration wake context".to_string(),
            },
            NewSession {
                id: "session-model-configuration-wake".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Configuration wake session".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let objective = runtime
        .inner
        .store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-model-configuration-wake".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-model-configuration-wake".to_string(),
            delivery_session_id: "session-model-configuration-wake".to_string(),
            parent_objective_id: None,
            source_event_id: "source-model-configuration-wake".to_string(),
            initiating_principal_id: None,
            stated_objective: "Resume after an explicit model configuration change".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    match runtime
        .inner
        .store
        .update_objective_state(
            &objective.id,
            objective.revision,
            ObjectiveStatus::Active,
            Some(ObjectiveWaitCondition::ResourceAvailable {
                resource: MODEL_CONFIGURATION_RESOURCE.to_string(),
            }),
            Some("test configuration wait"),
            None,
        )
        .await
        .unwrap()
    {
        ObjectiveMutation::Updated(_) => {}
        mutation => panic!("unexpected objective wait mutation: {mutation:?}"),
    }
    let dependencies = runtime
        .inner
        .store
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
            owner_id: Some(objective.id.clone()),
            dependency_kind: Some(SchedulerDependencyKind::Resource),
            dependency_id: Some(MODEL_CONFIGURATION_RESOURCE.to_string()),
            status: Some(SchedulerDependencyStatus::Pending),
            required_only: true,
        })
        .await
        .unwrap();
    assert_eq!(dependencies.len(), 1);

    let thread = runtime
        .inner
        .store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-model-configuration-provider-wake".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-model-configuration-wake".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-model-configuration-provider-wake".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let provider_resource = "model-route:route-that-operator-replaced";
    let thread_dependency_id = crate::scheduler::stable_scheduler_dependency_id(
        SchedulerDependencyOwnerKind::Thread,
        &thread.id,
        thread.generation,
        SchedulerDependencyKind::Resource,
        provider_resource,
        1,
    );
    runtime
        .inner
        .store
        .register_scheduler_dependency(crate::scheduler::NewSchedulerDependency {
            id: thread_dependency_id.clone(),
            owner_kind: SchedulerDependencyOwnerKind::Thread,
            owner_id: thread.id.clone(),
            owner_generation: thread.generation,
            dependency_kind: SchedulerDependencyKind::Resource,
            dependency_id: provider_resource.to_string(),
            dependency_generation: 1,
            required: true,
            metadata: json!({"source": "provider_wait"}),
        })
        .await
        .unwrap();
    let unrelated_dependency_id = crate::scheduler::stable_scheduler_dependency_id(
        SchedulerDependencyOwnerKind::Thread,
        &thread.id,
        thread.generation,
        SchedulerDependencyKind::Resource,
        "external-capacity:test",
        1,
    );
    runtime
        .inner
        .store
        .register_scheduler_dependency(crate::scheduler::NewSchedulerDependency {
            id: unrelated_dependency_id.clone(),
            owner_kind: SchedulerDependencyOwnerKind::Thread,
            owner_id: thread.id.clone(),
            owner_generation: thread.generation,
            dependency_kind: SchedulerDependencyKind::Resource,
            dependency_id: "external-capacity:test".to_string(),
            dependency_generation: 1,
            required: true,
            metadata: json!({"fixture": "must remain pending"}),
        })
        .await
        .unwrap();

    // Runtime::start installs the durable Event writer before publishing
    // the startup configuration epoch. This focused test starts the same
    // persistence boundary without starting unrelated Runtime workers.
    Arc::clone(&runtime.inner.orchestrator)
        .start()
        .await
        .unwrap();

    let mut available = runtime.subscribe("runtime/resource_available", 8);
    runtime
        .publish_model_configuration_changed("test_catalog_change")
        .await
        .unwrap();
    let mut events = Vec::new();
    for _ in 0..2 {
        events.push(
            tokio::time::timeout(std::time::Duration::from_secs(1), available.recv())
                .await
                .unwrap()
                .unwrap(),
        );
    }
    let event = events
        .iter()
        .find(|event| {
            event.payload.get("resource").and_then(Value::as_str)
                == Some(MODEL_CONFIGURATION_RESOURCE)
        })
        .unwrap();
    assert_eq!(
        event.payload.get("context_id").and_then(Value::as_str),
        Some(runtime.identity().context_id.as_str())
    );
    assert_eq!(
        event.payload.get("resource").and_then(Value::as_str),
        Some(MODEL_CONFIGURATION_RESOURCE)
    );
    assert_eq!(event.payload["objective_ids"], json!([objective.id]));

    let provider_event = events
        .iter()
        .find(|event| {
            event.payload.get("resource").and_then(Value::as_str) == Some(provider_resource)
        })
        .unwrap();
    assert_eq!(provider_event.payload["thread_ids"], json!([thread.id]));
    assert_eq!(
        provider_event
            .payload
            .get("recovery_phase")
            .and_then(Value::as_str),
        Some("explicit_model_configuration_changed")
    );

    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            let dependency = runtime
                .inner
                .store
                .get_scheduler_dependency(&thread_dependency_id)
                .await
                .unwrap()
                .unwrap();
            if dependency.status == SchedulerDependencyStatus::Satisfied {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("an explicit model configuration change must release the stale route wait");
    assert_eq!(
        runtime
            .inner
            .store
            .get_scheduler_dependency(&unrelated_dependency_id)
            .await
            .unwrap()
            .unwrap()
            .status,
        SchedulerDependencyStatus::Pending,
        "model configuration changes must not satisfy unrelated external resources"
    );

    let epochs = runtime
        .query_events(QueryFilter {
            topic: Some(TYPE_MODEL_CONFIGURATION_CHANGED.to_string()),
            top_k: Some(4),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(epochs.len(), 1);
    assert_eq!(
        epochs[0].payload.get("resource").and_then(Value::as_str),
        Some(MODEL_CONFIGURATION_RESOURCE)
    );
}

#[tokio::test]
async fn session_model_change_wakes_only_that_sessions_provider_waiters() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let session_a = "session-model-switch-a";
    let session_b = "session-model-switch-b";
    runtime
        .inner
        .store
        .create_agent_bundle(
            NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Session model switch agent".to_string(),
                root_context_id: runtime.identity().context_id.clone(),
            },
            NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Session model switch context".to_string(),
            },
            NewSession {
                id: session_a.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Session A".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    runtime
        .inner
        .store
        .create_session(NewSession {
            id: session_b.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Session B".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let resource = "model-route:exhausted-session-a-route";
    let mut dependency_ids = Vec::new();
    let mut thread_ids = Vec::new();
    for (suffix, session_id, inherits_model, inherits_effort) in [
        ("a", session_a, true, true),
        ("b", session_b, true, true),
        ("explicit", session_a, false, false),
        ("effort-only", session_a, false, true),
        ("model-only", session_a, true, false),
        ("legacy", session_a, true, true),
        ("malformed", session_a, true, true),
        ("stale-generation", session_a, true, true),
    ] {
        let thread = runtime
            .inner
            .store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: (!inherits_model).then(|| "explicit-route".into()),
                reasoning_effort: (!inherits_effort).then(|| "high".into()),
                id: format!("thread-model-switch-{suffix}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: session_id.to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-model-switch-{suffix}"),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let activation_id = format!("activation-model-switch-{suffix}");
        let mut wait = Event::new(format!("wait-model-switch-{suffix}"),
            "Runtime-Orchestrator".into(), "agent_call".into(), "runtime/provider_wait".into(),
            json!({
                "context_id": thread.context_id, "session_id": thread.session_id,
                "thread_id": thread.id, "thread_generation": thread.generation,
                "activation_id": activation_id, "disposition": "provider_wait",
                "provider_resource": resource,
                "session_evaluation_policy": crate::model_selection::SessionEvaluationSnapshot::new(None, None, inherits_model, inherits_effort),
            }).as_object().unwrap().clone());
        match suffix {
            "legacy" => {
                wait.payload.remove("session_evaluation_policy");
            }
            "malformed" => {
                wait.payload.get_mut("session_evaluation_policy").unwrap()["model_default_hash"] =
                    json!("not-a-fingerprint");
            }
            "stale-generation" => {
                wait.payload
                    .insert("thread_generation".into(), json!(thread.generation + 1));
            }
            _ => {}
        }
        runtime.inner.store.append(wait.clone()).await.unwrap();
        let dependency_id = crate::scheduler::stable_scheduler_dependency_id(
            SchedulerDependencyOwnerKind::Thread,
            &thread.id,
            thread.generation,
            SchedulerDependencyKind::Resource,
            resource,
            1,
        );
        runtime
            .inner
            .store
            .register_scheduler_dependency(crate::scheduler::NewSchedulerDependency {
                id: dependency_id.clone(),
                owner_kind: SchedulerDependencyOwnerKind::Thread,
                owner_id: thread.id.clone(),
                owner_generation: thread.generation,
                dependency_kind: SchedulerDependencyKind::Resource,
                dependency_id: resource.to_string(),
                dependency_generation: 1,
                required: true,
                metadata: json!({"source": "provider_wait", "activation_id": activation_id, "wait_event_id": wait.id}),
            })
            .await
            .unwrap();
        dependency_ids.push(dependency_id);
        thread_ids.push(thread.id);
    }

    Arc::clone(&runtime.inner.orchestrator)
        .start()
        .await
        .unwrap();
    let mut available = runtime.subscribe("runtime/resource_available", 4);
    runtime
        .update_session(
            session_a,
            SessionUpdate {
                model_alias: Some(Some(runtime.model())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap()
        .unwrap();

    let event = tokio::time::timeout(std::time::Duration::from_secs(1), available.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["resource"], json!(resource));
    assert_eq!(event.payload["session_id"], json!(session_a));
    let selected_threads = event.payload["thread_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        selected_threads,
        [thread_ids[0].as_str(), thread_ids[4].as_str()]
            .into_iter()
            .collect()
    );
    let selected_dependencies = event.payload["scheduler_dependency_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        selected_dependencies,
        [dependency_ids[0].as_str(), dependency_ids[4].as_str()]
            .into_iter()
            .collect()
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if runtime
                .inner
                .store
                .get_scheduler_dependency(&dependency_ids[0])
                .await
                .unwrap()
                .unwrap()
                .status
                == SchedulerDependencyStatus::Satisfied
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the selected Session's stale route dependency must be satisfied");
    for (index, dependency_id) in dependency_ids.iter().enumerate() {
        if index == 0 || index == 4 {
            continue;
        }
        assert_eq!(runtime.inner.store.get_scheduler_dependency(dependency_id).await.unwrap().unwrap().status,
            SchedulerDependencyStatus::Pending,
            "other Session, explicit/unchanged inherited fields, and unproven old requests must remain waiting: {}", thread_ids[index]);
    }
}

#[test]
fn transport_neutral_client_message_id_contract_is_bounded() {
    assert!(validate_client_message_id("wechat:message_123-4.5").is_ok());
    for invalid in ["", "contains whitespace", "包含中文"] {
        let error = validate_client_message_id(invalid).unwrap_err();
        assert_eq!(error.kind, MessageIngressErrorKind::InvalidArgument);
    }
    let oversized = "a".repeat(129);
    let error = validate_client_message_id(&oversized).unwrap_err();
    assert_eq!(error.kind, MessageIngressErrorKind::InvalidArgument);
}

#[tokio::test]
async fn message_attachments_store_bytes_outside_events_by_digest() {
    let artifact_root = tempfile::tempdir().unwrap();
    let input = MessageAttachmentInput {
        name: "../diagram.png".to_string(),
        media_type: "image/png".to_string(),
        data: b"image-bytes".to_vec(),
    };
    let prepared = prepare_message_attachments(
        artifact_root.path().to_str().unwrap(),
        None,
        &AppConfig::default().model_input,
        "session-attachment-test",
        "event-attachment-test",
        vec![input.clone(), input],
    )
    .await
    .unwrap();
    let metadata = prepared.metadata();

    assert_eq!(metadata.len(), 2);
    assert_eq!(metadata[0]["name"], "diagram.png");
    assert_eq!(metadata[0]["media_type"], "image/png");
    assert_eq!(metadata[0]["size_bytes"], 11);
    assert_eq!(metadata[0]["sha256"], metadata[1]["sha256"]);
    assert_eq!(metadata[0]["storage_path"], metadata[1]["storage_path"]);
    let stored_path = metadata[0]["storage_path"].as_str().unwrap();
    assert_eq!(tokio::fs::read(stored_path).await.unwrap(), b"image-bytes");

    let metadata_json = serde_json::to_vec(&metadata).unwrap();
    assert!(!metadata_json
        .windows(b"image-bytes".len())
        .any(|window| window == b"image-bytes"));
    prepared.commit().await.unwrap();
}

#[tokio::test]
async fn running_runtime_reclaims_an_import_deferred_during_startup() {
    let database = TempSqliteDb::new().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    config.model_input.pending_import_grace = crate::config::HumanDuration::from_secs(2);
    let prepared = prepare_message_attachments(
        &config.background_task.artifact_dir,
        None,
        &config.model_input,
        "session-periodic-recovery",
        "event-periodic-orphan",
        vec![MessageAttachmentInput {
            name: "orphan.png".to_string(),
            media_type: "image/png".to_string(),
            data: b"periodic-orphan".to_vec(),
        }],
    )
    .await
    .unwrap();
    let path = PathBuf::from(prepared.metadata()[0]["storage_path"].as_str().unwrap());
    drop(prepared);

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while tokio::fs::try_exists(&path).await.unwrap() {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("periodic recovery must reclaim an import deferred at startup");
}

#[test]
fn model_usage_cost_requires_explicit_versioned_rates() {
    use crate::runtime::types::calculate_model_usage_cost;
    let usage = ModelUsage {
        input_tokens: Some(1_000_000),
        uncached_input_tokens: Some(600_000),
        cached_input_tokens: Some(300_000),
        cache_write_input_tokens: Some(100_000),
        output_tokens: Some(200_000),
        ..Default::default()
    };
    let mut pricing = crate::config::UsagePricingConfig::default();
    assert!(calculate_model_usage_cost(&pricing, Some("model-a"), &usage).is_none());
    pricing.models.insert(
        "model-a".to_string(),
        crate::config::ModelUsagePrice {
            version: "2026-07".to_string(),
            input_per_million: Some(2.0),
            cached_input_per_million: Some(0.5),
            cache_write_input_per_million: Some(2.5),
            output_per_million: Some(8.0),
        },
    );
    let cost = calculate_model_usage_cost(&pricing, Some("model-a"), &usage).unwrap();
    assert_eq!(cost.currency, "USD");
    assert_eq!(cost.pricing_version, "2026-07");
    assert!((cost.amount - 3.2).abs() < f64::EPSILON);
}

#[tokio::test]
async fn steering_supersedes_uncommitted_response_without_a_second_dialogue() {
    assert_steering_boundary(false, true, SteeringTestBoundary::Response).await;
}

#[tokio::test]
async fn steering_resumes_before_the_follow_up_waiting_for_its_thread() {
    assert_steering_boundary(true, true, SteeringTestBoundary::Response).await;
}

#[tokio::test]
async fn steering_preserves_text_only_reply_and_continues_the_original_thread() {
    assert_steering_boundary(false, false, SteeringTestBoundary::Response).await;
}

#[tokio::test]
async fn steering_arriving_at_terminal_commit_preserves_the_reply_as_a_draft() {
    assert_steering_boundary(false, false, SteeringTestBoundary::TerminalCommit).await;
}

#[tokio::test]
async fn steering_preserves_public_text_from_an_incomplete_model_response() {
    assert_steering_boundary(false, false, SteeringTestBoundary::PartialResponse).await;
}

#[tokio::test]
async fn embedding_host_can_register_a_physical_tool_before_target_materialization() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .extra_tool(Arc::new(EmbeddedProbeTool))
        .build()
        .await
        .unwrap();

    assert!(runtime
        .tool_names()
        .iter()
        .any(|name| name == "embedded_probe"));
    assert!(runtime
        .physical_tool_names()
        .iter()
        .any(|name| name == "embedded_probe"));
}
#[tokio::test]
async fn one_shot_schedule_due_executes_through_the_live_runtime() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-live-schedule".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Live schedule".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-live-schedule".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-live-schedule".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-live-schedule".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("schedule-test"),
        })
        .await
        .unwrap();
    let schedule = runtime
        .inner
        .store
        .ensure_schedule(crate::memory::NewSchedule {
            reasoning_effort: None,
            id: "schedule-live-once".to_string(),
            thread_id: "thread-live-schedule".to_string(),
            source_turn_id: "root-live-schedule".to_string(),
            intent: "execute the persisted one-shot timer".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::milliseconds(30)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.inner.thread_scheduler.arm(schedule).await.unwrap();

    let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .expect("one-shot schedule must reach a live model Activation")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    assert_eq!(
        runtime
            .inner
            .store
            .get_schedule("schedule-live-once")
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::ScheduleStatus::Dispatched
    );
}

#[tokio::test]
async fn recurring_schedule_due_executes_on_an_independent_occurrence_thread() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-live-recurring-schedule".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Live recurring schedule".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-live-recurring-template".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-live-recurring-schedule".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-live-recurring-template".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("schedule-template-test"),
        })
        .await
        .unwrap();
    let schedule = runtime
        .inner
        .store
        .ensure_schedule(crate::memory::NewSchedule {
            reasoning_effort: None,
            id: "schedule-live-recurring".to_string(),
            thread_id: "thread-live-recurring-template".to_string(),
            source_turn_id: "root-live-recurring-template".to_string(),
            intent: "execute one recurring occurrence".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::milliseconds(30)),
            interval_seconds: Some(60),
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    let first_revision = schedule.revision;
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.inner.thread_scheduler.arm(schedule).await.unwrap();

    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .expect("recurring schedule must reach a live model Activation")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    let occurrence_root =
        crate::tool::scheduled_occurrence_root("schedule-live-recurring", first_revision);
    let occurrence = runtime
        .inner
        .store
        .get_thread_by_root(&occurrence_root)
        .await
        .unwrap()
        .expect("recurring occurrence Thread must be durable");
    assert_ne!(occurrence.id, "thread-live-recurring-template");
    let current = runtime
        .inner
        .store
        .get_schedule("schedule-live-recurring")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.status, crate::memory::ScheduleStatus::Queued);
    assert_eq!(current.revision, first_revision + 1);
}

#[tokio::test]
async fn dropping_runtime_does_not_remove_a_live_reply_observer() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 1);
    let bus = runtime.inner.bus.clone();
    drop(runtime);
    let event = Event::new(
        "late-reply".into(),
        "Runtime".into(),
        "agent_call".into(),
        "chat/reply".into(),
        json!({"text":"final reply"}).as_object().unwrap().clone(),
    );
    bus.dispatch_persisted(event.clone()).await.unwrap();
    let observed = tokio::time::timeout(std::time::Duration::from_secs(2), replies.recv())
        .await
        .unwrap();
    assert_eq!(observed, Some(event));
}

#[tokio::test]
async fn dropped_runtime_releases_scheduler_workers_and_event_writer() {
    let database = TempSqliteDb::new().unwrap();
    for _ in 0..3 {
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
            .database_path(database.path().to_string_lossy())
            .tool_policy(RuntimeToolPolicy {
                context_only: true,
                coding_eval: true,
            })
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let inner = Arc::downgrade(&runtime.inner);
        let orchestrator = Arc::downgrade(&runtime.inner.orchestrator);
        let objective = Arc::downgrade(&runtime.inner.objective_supervisor);
        let timers = Arc::downgrade(&runtime.inner.timer_engine);
        let bus = Arc::downgrade(&runtime.inner.bus);
        let store = Arc::downgrade(&runtime.inner.store);
        let registry = Arc::downgrade(&runtime.inner.registry);
        let last = runtime.clone();
        drop(runtime);
        assert!(orchestrator.upgrade().is_some());
        drop(last);
        let counts = || {
            [
                inner.strong_count(),
                orchestrator.strong_count(),
                objective.strong_count(),
                timers.strong_count(),
                bus.strong_count(),
                store.strong_count(),
                registry.strong_count(),
            ]
        };
        // The signal listener can own one final Store reference while
        // waiting for a commit notification (the recovery timeout is 30s).
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !matches!(counts(), [0, 0, 0, 0, 0, 0 | 1, 0]) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "dropped Runtime retains inner, orchestrator, objective, timers, bus, store, registry: {:?}",
                counts()
            )
        });
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(31)).await;
        tokio::time::resume();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while store.strong_count() > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("even the final notification listener must drop its Store");
    }
}

#[tokio::test]
async fn live_runtime_reconciles_a_persisted_signal_after_notify_is_lost() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-live-signal-recovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Live signal recovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-live-signal-recovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-live-signal-recovery".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-live-signal-recovery".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("signal-recovery-test"),
        })
        .await
        .unwrap();
    let event = Event::new(
        "event-live-signal-recovery".to_string(),
        "Runtime-Test".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/schedule_due".to_string(),
        json!({
            "agent_id": runtime.identity().agent_id,
            "context_id": runtime.identity().context_id,
            "session_id": "session-live-signal-recovery",
            "root_turn_id": "root-live-signal-recovery",
            "intent": "recover this committed Signal without restarting",
            "text": "SCHEDULE_DUE: recover live signal"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime
        .inner
        .store
        .append_to_thread(event, "thread-live-signal-recovery")
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);

    assert_eq!(
        runtime
            .inner
            .orchestrator
            .reconcile_runnable_pending_thread_signals()
            .await
            .unwrap(),
        1
    );
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .expect("runtime rescan must execute a Signal after its notify was lost")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
}

#[tokio::test]
async fn live_runtime_routes_background_session_wake_through_the_dialogue_router() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session_id = "session-live-background-wake";
    runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Live background wake".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let event = Event::new(
        "event-live-background-wake".to_string(),
        "System-TaskMonitor".to_string(),
        crate::event::TYPE_RUNTIME_WAKE.to_string(),
        "runtime/background_wake".to_string(),
        json!({
            "agent_id": runtime.identity().agent_id,
            "context_id": runtime.identity().context_id,
            "session_id": session_id,
            "wake_kind": "terminal_result",
            "event": "background_task_terminal",
            "text": "deliver this terminal background result"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: crate::memory::stable_thread_id(&event.id),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            root_turn_id: event.id.clone(),
            kind: crate::memory::ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("dialogue-router"),
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .append_to_thread(event.clone(), &thread.id)
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);

    runtime
        .inner
        .bus
        .dispatch_persisted(event.clone())
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .expect("a live Runtime Wake must enter the production dialogue router")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    let signals = runtime
        .inner
        .store
        .list_context_thread_signals(
            &runtime.identity().context_id,
            Some(ThreadSignalStatus::Acknowledged),
        )
        .await
        .unwrap();
    assert!(signals.iter().any(|signal| signal.event_id == event.id));
}

#[tokio::test]
async fn restart_recovers_background_wake_before_following_user_signal_without_starvation() {
    let database = TempSqliteDb::new().unwrap();
    let config = AppConfig::default();
    let tool_policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };
    let crashed_runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    crashed_runtime
        .ensure_agent(NewAgent {
            id: crashed_runtime.identity().agent_id.clone(),
            title: "Restart background wake agent".to_string(),
            root_context_id: crashed_runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_context(NewCognitiveContext {
            id: crashed_runtime.identity().context_id.clone(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            title: "Restart background wake context".to_string(),
        })
        .await
        .unwrap();
    let session_id = "session-restart-background-wake";
    crashed_runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            context_id: crashed_runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Restart background wake".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let wake = Event::new(
        "event-restart-background-wake".to_string(),
        "System-TaskMonitor".to_string(),
        crate::event::TYPE_RUNTIME_WAKE.to_string(),
        "runtime/background_wake".to_string(),
        json!({
            "agent_id": crashed_runtime.identity().agent_id,
            "context_id": crashed_runtime.identity().context_id,
            "session_id": session_id,
            "wake_kind": "terminal_result",
            "event": "background_task_terminal",
            "text": "recover this terminal background result"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let thread = crashed_runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: crate::memory::stable_thread_id(&wake.id),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            context_id: crashed_runtime.identity().context_id.clone(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            root_turn_id: wake.id.clone(),
            kind: crate::memory::ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("dialogue-router"),
        })
        .await
        .unwrap();
    crashed_runtime
        .inner
        .store
        .append_to_thread(wake.clone(), &thread.id)
        .await
        .unwrap();
    let user_message = Event::new(
        "event-after-restart-background-wake".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        json!({
            "agent_id": crashed_runtime.identity().agent_id,
            "context_id": crashed_runtime.identity().context_id,
            "session_id": session_id,
            "text": "this later message must not stay behind the Runtime Wake"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    crashed_runtime
        .inner
        .store
        .append_to_thread(user_message.clone(), &thread.id)
        .await
        .unwrap();
    drop(crashed_runtime);

    let recovered_runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered_runtime.subscribe("chat/reply", 4);
    recovered_runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .expect("startup recovery must consume the oldest Runtime Wake")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");

    let acknowledged = recovered_runtime
        .inner
        .store
        .list_context_thread_signals(
            &recovered_runtime.identity().context_id,
            Some(ThreadSignalStatus::Acknowledged),
        )
        .await
        .unwrap();
    assert!(acknowledged.iter().any(|signal| signal.event_id == wake.id));
    assert!(
        acknowledged
            .iter()
            .any(|signal| signal.event_id == user_message.id),
        "the wake Activation must consume the later mailbox Signal instead of leaving it starved"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), replies.recv())
            .await
            .is_err(),
        "the recovered Signal batch must produce exactly one reply"
    );
}

#[tokio::test]
async fn runtime_builder_accepts_one_injected_complete_store() {
    let database = TempSqliteDb::new().unwrap();
    let sqlite = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .store(
            "sqlite:injected-test",
            Arc::clone(&sqlite) as Arc<dyn RuntimeStore>,
        )
        .build()
        .await
        .unwrap();

    assert_eq!(runtime.storage_label(), "sqlite:injected-test");
    assert_eq!(runtime.sqlite_database_path(), None);
    assert!(runtime.cognitive_version_counts().is_none());
    assert!(runtime.inner.registry.get("context_snapshot").is_none());
    let mut required = AppConfig::default();
    required.storage.cognitive_versions = Some(true);
    let result = MorphzRuntime::builder(required, Arc::new(ReplyClient))
        .store("sqlite:injected-test", sqlite.clone())
        .build()
        .await;
    assert!(result
        .err()
        .unwrap()
        .to_string()
        .contains("native file-backed"));
    runtime
        .ensure_agent(NewAgent {
            id: "injected-agent".to_string(),
            title: "Injected Agent".to_string(),
            root_context_id: "injected-context".to_string(),
        })
        .await
        .unwrap();
    assert!(sqlite.get_agent("injected-agent").await.unwrap().is_some());
}

#[cfg(feature = "experimental-cognitive-coordination")]
#[tokio::test]
async fn optional_coordination_keychain_failure_does_not_block_local_runtime_startup() {
    struct UnavailableNativeSecretBackend;

    impl crate::secret_store::SecretValueBackend for UnavailableNativeSecretBackend {
        fn backend_id(&self) -> &'static str {
            "unavailable_native_test"
        }

        fn storage_kind(&self) -> &'static str {
            "native_keyring"
        }

        fn put(&self, _locator: &str, _value: &str) -> Result<(), String> {
            Ok(())
        }

        fn get(&self, _locator: &str) -> Result<Option<String>, String> {
            Err("native authorization was not completed".to_string())
        }

        fn delete(&self, _locator: &str) -> Result<bool, String> {
            Ok(true)
        }
    }

    let directory = tempfile::tempdir().unwrap();
    let secret_store = Arc::new(
        SecretStore::new(
            directory.path().join("managed-secrets.json"),
            Arc::new(UnavailableNativeSecretBackend),
        )
        .unwrap(),
    );
    secret_store
        .put(
            crate::experimental::cognitive_coordination_identity::NODE_IDENTITY_SECRET_ALIAS,
            "opaque-test-identity",
            crate::secret_store::SecretScopeKind::Runtime,
            None,
        )
        .unwrap();

    let database = TempSqliteDb::new().unwrap();
    let sqlite = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let mut config = AppConfig::default();
    config
        .experimental
        .enabled
        .insert(crate::experimental::COGNITIVE_COORDINATION.to_string());
    config.experimental.cognitive_coordination.mesh = Some("static:http://127.0.0.1:9".to_string());
    config.experimental.cognitive_coordination.participant = Some(Default::default());

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .store(
            "sqlite:optional-coordination-secret-test",
            sqlite as Arc<dyn RuntimeStore>,
        )
        .secret_store(secret_store)
        .build()
        .await
        .unwrap();

    assert!(runtime.cognitive_coordination_network().is_none());
}

#[tokio::test]
async fn trajectory_verifier_and_reward_facts_are_durable_idempotent_and_exportable() {
    let database = TempSqliteDb::new().unwrap();
    let sqlite = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .store(
            "sqlite:trajectory-loop-test",
            Arc::clone(&sqlite) as Arc<dyn RuntimeStore>,
        )
        .build()
        .await
        .unwrap();
    let context_id = "trajectory-loop-context";
    runtime
        .ensure_agent(NewAgent {
            id: "trajectory-loop-agent".to_string(),
            title: "Trajectory Loop Agent".to_string(),
            root_context_id: context_id.to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "trajectory-loop-agent".to_string(),
            title: "Trajectory Loop Context".to_string(),
        })
        .await
        .unwrap();
    let evidence = Event::new(
        "trajectory-loop-evidence".to_string(),
        "Runtime-Test".to_string(),
        "evidence".to_string(),
        "runtime/yao/evidence".to_string(),
        serde_json::json!({"context_id": context_id})
            .as_object()
            .unwrap()
            .clone(),
    );
    sqlite.append(evidence.clone()).await.unwrap();
    let input = crate::trajectory::CommitVerifierResult {
        context_id: context_id.to_string(),
        session_id: None,
        objective_id: None,
        verifier: "runtime-test".to_string(),
        verifier_version: "1".to_string(),
        checked_property: "evidence exists".to_string(),
        evidence_refs: vec![evidence.id.clone()],
        status: "pass".to_string(),
        output: serde_json::json!({"checked": true}),
        producer: "Verifier-RuntimeTest".to_string(),
    };
    let first = runtime
        .commit_trajectory_verifier_result(input.clone())
        .await
        .unwrap();
    let replayed = runtime
        .commit_trajectory_verifier_result(input)
        .await
        .unwrap();
    assert_eq!(first.id, replayed.id);

    let reward = runtime
        .commit_trajectory_reward_record(crate::trajectory::CommitRewardRecord {
            context_id: context_id.to_string(),
            session_id: None,
            objective_id: None,
            policy: "binary-verifier".to_string(),
            policy_version: "1".to_string(),
            sources: vec![first.id.clone()],
            scope: context_id.to_string(),
            attribution_target: evidence.id.clone(),
            signal_type: "scalar".to_string(),
            value: serde_json::json!(1.0),
            aggregation: "identity".to_string(),
            producer: "RewardPolicy-RuntimeTest".to_string(),
            timing: "retrospective".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(reward.topic, "runtime/trajectory/reward");
    let bundle = crate::trajectory::AgentTrajectoryExporter::export(
        &runtime,
        crate::trajectory::TrajectoryExportRequest {
            context_id: context_id.to_string(),
            max_events: 100,
            profiles: vec!["AT-Core".to_string(), "AT-Evaluation".to_string()],
            include_payloads: true,
            include_user_content: false,
            ..crate::trajectory::TrajectoryExportRequest::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(bundle.verifier_results.len(), 1);
    assert_eq!(bundle.reward_records.len(), 1);
    assert!(bundle.verify().valid);
}

#[tokio::test]
async fn production_tool_contracts_are_english_only() {
    let database = TempSqliteDb::new().unwrap();
    let sqlite = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .store(
            "sqlite:english-tool-contract-test",
            sqlite as Arc<dyn RuntimeStore>,
        )
        .build()
        .await
        .unwrap();

    let mut violations = Vec::new();
    for definition in runtime.inner.registry.definitions() {
        if contains_cjk(&definition.description) {
            violations.push(format!(
                "tool '{}' description: {}",
                definition.name, definition.description
            ));
        }
        let schema = definition.parameters.to_string();
        if contains_cjk(&schema) {
            violations.push(format!("tool '{}' schema: {}", definition.name, schema));
        }
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}

fn contains_projected_schema_keyword(
    value: &serde_json::Value,
    keyword: &str,
    in_properties: bool,
) -> bool {
    match value {
        serde_json::Value::Array(values) => values
            .iter()
            .any(|value| contains_projected_schema_keyword(value, keyword, false)),
        serde_json::Value::Object(object) => object.iter().any(|(key, value)| {
            (!in_properties && key == keyword)
                || contains_projected_schema_keyword(value, keyword, key == "properties")
        }),
        _ => false,
    }
}

#[tokio::test]
async fn every_production_tool_schema_projects_to_gemini_and_antigravity() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let definitions = runtime.inner.registry.definitions();
    let canonical = serde_json::json!({
        "tools": [{
            "functionDeclarations": definitions.iter().map(|definition| serde_json::json!({
                "name": definition.name,
                "description": definition.description,
                "parametersJsonSchema": definition.parameters,
            })).collect::<Vec<_>>()
        }]
    });

    for (dialect, schema_key, unsupported) in [
        (
            crate::provider::gemini_schema::GeminiToolSchemaDialect::PublicApi,
            "parametersJsonSchema",
            &["const", "oneOf", "anyOf", "allOf", "$ref", "$defs"][..],
        ),
        (
            crate::provider::gemini_schema::GeminiToolSchemaDialect::Antigravity,
            "parameters",
            &["const", "enum", "oneOf", "anyOf", "allOf", "$ref", "$defs"][..],
        ),
    ] {
        let projected = crate::provider::gemini_schema::project_request_tool_schemas(
            canonical.clone(),
            dialect,
        );
        let declarations = projected["tools"][0]["functionDeclarations"]
            .as_array()
            .unwrap();
        assert_eq!(declarations.len(), definitions.len());
        for declaration in declarations {
            let name = declaration["name"].as_str().unwrap();
            let schema = &declaration[schema_key];
            assert!(schema.is_object(), "{name} is missing {schema_key}");
            for keyword in unsupported {
                assert!(
                    !contains_projected_schema_keyword(schema, keyword, false),
                    "{name} retained unsupported Gemini schema keyword {keyword}: {schema}"
                );
            }
        }

        let schedule = declarations
            .iter()
            .find(|declaration| declaration["name"] == "schedule_tx")
            .expect("production Registry must expose schedule_tx");
        let fields = &schedule[schema_key]["properties"]["operations"]["items"]["properties"];
        let operation = &fields["op"];
        let lifetime = &fields["lifetime"];
        assert!(!lifetime.to_string().contains("disposable"));
        assert!(lifetime["description"]
            .as_str()
            .unwrap()
            .contains("objective.mode"));
        match dialect {
            crate::provider::gemini_schema::GeminiToolSchemaDialect::PublicApi => {
                assert_eq!(
                    lifetime["enum"],
                    serde_json::json!(["attached", "detached", "durable"])
                );
                let values = operation["enum"].as_array().unwrap();
                for expected in ["enqueue", "spawn", "inspect", "pause", "cancel"] {
                    assert!(values.iter().any(|value| value == expected));
                }
            }
            crate::provider::gemini_schema::GeminiToolSchemaDialect::Antigravity => {
                for choice in ["attached", "detached", "durable"] {
                    assert!(lifetime["description"].as_str().unwrap().contains(choice));
                }
                let description = operation["description"].as_str().unwrap();
                for expected in ["enqueue", "spawn", "inspect", "pause", "cancel"] {
                    assert!(description.contains(expected));
                }
            }
        }
    }
}

#[tokio::test]
async fn read_only_context_configuration_omits_context_tx_from_production_registry() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.orchestrator.context_transactions_enabled = false;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();

    assert!(!runtime
        .inner
        .registry
        .definitions()
        .iter()
        .any(|definition| definition.name == "context_tx"));
}

#[tokio::test]
async fn automatic_review_uses_the_independent_reviewer_client() {
    let database = TempSqliteDb::new().unwrap();
    let reviewer = Arc::new(ReviewerDecisionClient {
        calls: AtomicU64::new(0),
        requested_models: std::sync::Mutex::new(Vec::new()),
    });
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .reviewer_client(reviewer.clone())
        .build()
        .await
        .unwrap();
    let decision = runtime
        .review_edge_tool_permission(&ApprovalRequest {
            approval_id: "approval-independent-reviewer".to_string(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-independent-reviewer".to_string(),
            attempt_id: "attempt-independent-reviewer".to_string(),
            thread_id: "thread-independent-reviewer".to_string(),
            root_turn_id: "turn-independent-reviewer".to_string(),
            trigger_event_id: "event-independent-reviewer".to_string(),
            trigger_sequence: 1,
            model_alias: None,
            action: crate::approval::ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "read".to_string(),
                target: Some(PathBuf::from("/outside/workspace")),
            },
            requested: crate::approval::CapabilityDelta {
                read_roots: vec![PathBuf::from("/outside")],
                ..Default::default()
            },
            justification: "verify the independent reviewer route".to_string(),
            secret_request: None,
            lease_offer: None,
        })
        .await
        .unwrap();
    assert!(matches!(decision, ApprovalDecision::AllowOnce { .. }));
    assert_eq!(reviewer.calls.load(Ordering::SeqCst), 1);
    assert!(reviewer.requested_models.lock().unwrap().is_empty());
}

#[tokio::test]
async fn automatic_review_without_an_override_follows_the_request_session_model() {
    let database = TempSqliteDb::new().unwrap();
    let shared_client = Arc::new(ReviewerDecisionClient {
        calls: AtomicU64::new(0),
        requested_models: std::sync::Mutex::new(Vec::new()),
    });
    let runtime = MorphzRuntime::builder(AppConfig::default(), shared_client.clone())
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let decision = runtime
        .review_edge_tool_permission(&ApprovalRequest {
            approval_id: "approval-session-reviewer".to_string(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-gemini".to_string(),
            attempt_id: "attempt-session-reviewer".to_string(),
            thread_id: "thread-session-reviewer".to_string(),
            root_turn_id: "turn-session-reviewer".to_string(),
            trigger_event_id: "event-session-reviewer".to_string(),
            trigger_sequence: 1,
            model_alias: Some("gemini-3.7-flash-high".to_string()),
            action: crate::approval::ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "read".to_string(),
                target: Some(PathBuf::from("/outside/workspace")),
            },
            requested: crate::approval::CapabilityDelta {
                read_roots: vec![PathBuf::from("/outside")],
                ..Default::default()
            },
            justification: "follow the causal Session model".to_string(),
            secret_request: None,
            lease_offer: None,
        })
        .await
        .unwrap();

    assert!(matches!(decision, ApprovalDecision::AllowOnce { .. }));
    assert_eq!(shared_client.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        *shared_client.requested_models.lock().unwrap(),
        vec![Some("gemini-3.7-flash-high".to_string())]
    );
}

#[tokio::test]
async fn new_message_interrupts_a_thinking_dialogue_and_replays_both_inputs() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    assert_dialogue_interrupt_replays_inputs(store, false).await;
}

#[tokio::test]
async fn new_message_interrupts_context_maintenance_continuation_and_replays_inputs() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    assert_dialogue_interrupt_replays_inputs(store, true).await;
}

#[tokio::test]
#[ignore = "requires MORPHZ_TEST_POSTGRES_URL; uses a fresh isolated schema"]
async fn postgres_dialogue_interrupt_retains_exact_input_handoff() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("isolated test database URL");
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    let schema = format!(
        "input_handoff_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let store = Arc::new(
        crate::memory::postgres::PostgresStore::new(
            &format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic"),
            8,
        )
        .await
        .unwrap(),
    );
    assert_dialogue_interrupt_replays_inputs(store.clone(), false).await;
    // The mock Runtime starts asynchronous event / scheduler writers.
    // Quiesce its fixture pool before DDL: an in-flight transaction can
    // otherwise acquire another table after DROP owns its first lock.
    tokio::time::timeout(std::time::Duration::from_secs(5), store.pool().close())
        .await
        .expect("isolated Runtime pool did not drain before schema teardown");
    assert!(store.pool().is_closed());
    assert!(matches!(
        store.pool().acquire().await,
        Err(sqlx::Error::PoolClosed)
    ));
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

async fn assert_dialogue_interrupt_replays_inputs<S: RuntimeStore + 'static>(
    store: Arc<S>,
    maintenance_before_interrupt: bool,
) {
    const IO_GUARD: std::time::Duration = std::time::Duration::from_secs(15);
    let artifacts = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first_entered = Arc::new(tokio::sync::Notify::new());
    let observed_combined_input = Arc::new(AtomicBool::new(false));
    let observed_unrequested_attachment = Arc::new(AtomicBool::new(false));
    let observed_attachment_workspace_path = Arc::new(AtomicBool::new(false));
    let client = Arc::new(InterruptibleDialogueClient {
        calls: AtomicU64::new(0),
        maintenance_before_interrupt,
        first_entered: first_entered.clone(),
        observed_combined_input: observed_combined_input.clone(),
        observed_unrequested_attachment: observed_unrequested_attachment.clone(),
        observed_attachment_workspace_path: observed_attachment_workspace_path.clone(),
    });
    let mut config = AppConfig::default();
    config.orchestrator.interrupt_dialogue_on_new_message = true;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, client.clone())
        .store("isolated-input-handoff", store)
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-dialogue-interruption-e2e".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Dialogue interruption E2E".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let first = session
        .send_as_principal_with_options(
            "first unfinished message",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("client-dialogue-interruption-a".to_string()),
            SessionMessageOptions {
                response_annotations: None,
                attachments: vec![MessageAttachmentInput {
                    name: "interrupted-image.png".to_string(),
                    media_type: "image/png".to_string(),
                    data: b"interrupted-image-bytes".to_vec(),
                }],
                dispatch_mode: Some(MessageDispatchMode::Interrupt),
                ..SessionMessageOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(!first.interrupted);
    // The model signals this barrier only after the real maintenance commit
    // and next model request (or on the first request without maintenance).
    // Allow one SQLite busy window in addition to the normal durable work.
    tokio::time::timeout(IO_GUARD, first_entered.notified())
        .await
        .unwrap_or_else(|_| {
            panic!(
                "interruptible model request did not start (after maintenance: {maintenance_before_interrupt}, calls: {})",
                client.calls.load(Ordering::SeqCst)
            )
        });

    let second = session
        .send(
            "second clarifying message",
            "User-Test",
            Some("client-dialogue-interruption-b".to_string()),
        )
        .await
        .unwrap();
    assert!(second.interrupted);
    let reply = tokio::time::timeout(IO_GUARD, replies.recv())
        .await
        .expect("replacement DialogueTurn did not reply")
        .unwrap();
    assert_eq!(reply.payload["text"], "combined-dialogue-reply");
    assert!(observed_combined_input.load(Ordering::SeqCst));
    assert!(
        !observed_unrequested_attachment.load(Ordering::SeqCst),
        "interruption may carry resource metadata but cannot implicitly read native media"
    );
    assert!(observed_attachment_workspace_path.load(Ordering::SeqCst));
    let attachment_event = runtime
        .query_events(QueryFilter {
            event_id: Some(first.event_id.clone()),
            top_k: Some(1),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let workspace_path = PathBuf::from(
        attachment_event.payload["attachments"][0]["workspace_path"]
            .as_str()
            .unwrap(),
    );
    assert!(workspace_path.starts_with(tokio::fs::canonicalize(workspace.path()).await.unwrap()));
    assert_eq!(
        tokio::fs::read(workspace_path).await.unwrap(),
        b"interrupted-image-bytes"
    );
    assert_eq!(
        client.calls.load(Ordering::SeqCst),
        2 + u64::from(maintenance_before_interrupt)
    );

    let attempt_states = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id.clone()),
            topic: Some("runtime/model_attempt_state".to_string()),
            top_k: Some(100),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert!(attempt_states.iter().any(|event| {
        event.payload["state"] == "cancelled"
            && event.payload["terminal"] == true
            && event.payload["thread_kind"] == "dialogue_turn"
    }));
    let sdk = crate::sdk::MorphzSdk::new(runtime.clone());
    let handoff = sdk
        .session_input_handoff(
            &runtime.identity().principal_id,
            &session.id,
            &first.event_id,
        )
        .await
        .unwrap()
        .expect("the interrupted input must retain its durable batch owner");
    let old_thread = runtime
        .session_thread_by_root(&session.id, &first.event_id)
        .await
        .unwrap()
        .unwrap();
    let new_thread = runtime
        .session_thread_by_root(&session.id, &second.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        old_thread.lifecycle,
        crate::memory::ThreadLifecycle::Cancelled
    );
    assert_eq!(handoff["input_event_id"], first.event_id);
    assert_eq!(handoff["source_thread_id"], old_thread.id);
    assert_eq!(handoff["destination_thread_id"], new_thread.id);
    assert_eq!(handoff["destination_root_turn_id"], second.event_id);
    assert_eq!(handoff["destination_generation"], new_thread.generation);
    assert!(sdk
        .session_input_handoff(
            &runtime.identity().principal_id,
            &session.id,
            &second.event_id
        )
        .await
        .unwrap()
        .is_none());
    assert!(
        sdk.session_input_handoff("unrelated-human", &session.id, &first.event_id)
            .await
            .is_err(),
        "handoff diagnostics must not bypass Session membership"
    );
    assert!(
        runtime
            .inner
            .store
            .thread_signal_for_event("unrelated-context", &first.event_id)
            .await
            .unwrap()
            .is_none(),
        "the exact indexed read must retain its Context fence"
    );
}

#[tokio::test]
async fn unconfigured_runtime_exposes_no_invented_models() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();

    assert!(runtime.model().is_empty());
    assert!(runtime.configured_models().is_empty());
    assert!(runtime.inference_model_options().await.unwrap().is_empty());
}

#[tokio::test]
async fn explicit_routes_are_selectable_without_duplicate_service_model_entries() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.llm.model = "configured-route".to_string();
    config.provider_instances.insert(
        "configured-service".to_string(),
        crate::config::ProviderInstanceConfig {
            adapter: "protocol-compatible".to_string(),
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "https://models.example.test/v1".to_string(),
            accounts: vec!["configured-account".to_string()],
            ..crate::config::ProviderInstanceConfig::default()
        },
    );
    config.auth_accounts.insert(
        "configured-account".to_string(),
        AuthAccountConfig {
            auth_adapter: "none".to_string(),
            provider: Some("configured-service".to_string()),
            ..AuthAccountConfig::default()
        },
    );
    config.model_routes.insert(
        "configured-route".to_string(),
        crate::config::ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "configured-service".to_string(),
                account: Some("configured-account".to_string()),
                model: "physical-model".to_string(),
                ..crate::config::ModelRouteCandidateConfig::default()
            }],
            ..crate::config::ModelRouteConfig::default()
        },
    );

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let options = runtime.inference_model_options().await.unwrap();

    assert_eq!(options.len(), 1);
    assert_eq!(options[0].id, "configured-route");
    assert_eq!(options[0].label, "physical-model");
    assert_eq!(options[0].physical_models, ["physical-model"]);
    assert_eq!(options[0].source, "configured");
}

#[tokio::test]
async fn one_shot_message_model_is_persisted_on_its_root_event_without_mutating_session() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.llm.model = "primary-route".to_string();
    config.provider_instances.insert(
        "configured-service".to_string(),
        crate::config::ProviderInstanceConfig {
            adapter: "protocol-compatible".to_string(),
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "https://models.example.test/v1".to_string(),
            accounts: vec!["configured-account".to_string()],
            ..crate::config::ProviderInstanceConfig::default()
        },
    );
    config.auth_accounts.insert(
        "configured-account".to_string(),
        AuthAccountConfig {
            auth_adapter: "none".to_string(),
            provider: Some("configured-service".to_string()),
            ..AuthAccountConfig::default()
        },
    );
    for (alias, physical_model) in [
        ("primary-route", "physical-primary"),
        ("one-shot-route", "physical-one-shot"),
    ] {
        config.model_routes.insert(
            alias.to_string(),
            crate::config::ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "configured-service".to_string(),
                    account: Some("configured-account".to_string()),
                    model: physical_model.to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..crate::config::ModelRouteConfig::default()
            },
        );
    }

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-one-shot-model".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "One-shot model".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    let receipt = session
        .send_as_principal_with_options(
            "evaluate once with another route",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("client-one-shot-model".to_string()),
            SessionMessageOptions {
                response_annotations: None,
                model_alias: Some("one-shot-route".to_string()),
                reasoning_effort: Some("high".to_string()),
                ..SessionMessageOptions::default()
            },
        )
        .await
        .unwrap();
    let events = runtime
        .query_events(QueryFilter {
            event_id: Some(receipt.event_id),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].payload["model_alias"], "one-shot-route");
    assert_eq!(events[0].payload["reasoning_effort"], "high");
    assert_eq!(
        runtime
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .model_alias,
        None,
        "a one-shot Evaluation model must not mutate the Session default"
    );
    assert_eq!(
        runtime
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .reasoning_effort,
        None,
        "a one-shot reasoning effort must not mutate the Session default"
    );

    let error = session
        .send_as_principal_with_options(
            "reject an unknown route",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("client-unknown-one-shot-model".to_string()),
            SessionMessageOptions {
                response_annotations: None,
                model_alias: Some("missing-route".to_string()),
                ..SessionMessageOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(error
        .to_string()
        .contains("is not present in the discovered and enabled model catalog"));
}

#[tokio::test]
async fn concurrent_sessions_freeze_distinct_persisted_default_targets_at_message_ingress() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    for target_id in ["edge-session-a", "edge-session-b"] {
        runtime
            .register_execution_target(crate::memory::ExecutionTargetRegistration {
                id: target_id.to_string(),
                owner_principal_id: Some(principal_id.clone()),
                provider_node_id: None,
                kind: crate::memory::ExecutionTargetKind::EdgeNode,
                name: target_id.to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".to_string()),
                workspace_root: None,
                capabilities: vec!["exec".to_string()],
                metadata: json!({"test": "message_ingress_target_affinity"}),
                policy_digest: format!("policy-{target_id}"),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();
    }
    let session_a = runtime
        .ensure_session(NewSession {
            id: "session-target-a".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Target A".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let session_b = runtime
        .ensure_session(NewSession {
            id: "session-target-b".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Target B".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session_a.id).await.unwrap();
    runtime.bind_default_principal(&session_b.id).await.unwrap();
    runtime
        .update_session(
            &session_a.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-session-a".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    runtime
        .update_session(
            &session_b.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-session-b".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();

    let (receipt_a, receipt_b) = tokio::join!(
        session_a.send_as_principal_with_options(
            "work only on target A",
            "User-Test",
            principal_id.clone(),
            Some("client-target-a".to_string()),
            SessionMessageOptions::default(),
        ),
        session_b.send_as_principal_with_options(
            "work only on target B",
            "User-Test",
            principal_id.clone(),
            Some("client-target-b".to_string()),
            SessionMessageOptions::default(),
        )
    );
    let receipt_a = receipt_a.unwrap();
    let receipt_b = receipt_b.unwrap();
    runtime
        .update_session(
            &session_a.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-session-b".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let (thread_a, thread_b) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let thread_a = runtime
                .inner
                .store
                .get_thread_by_root(&receipt_a.event_id)
                .await
                .unwrap();
            let thread_b = runtime
                .inner
                .store
                .get_thread_by_root(&receipt_b.event_id)
                .await
                .unwrap();
            if let (Some(thread_a), Some(thread_b)) = (thread_a, thread_b) {
                break (thread_a, thread_b);
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both Dialogue Threads were not persisted");
    assert_eq!(thread_a.target_id.as_deref(), Some("edge-session-a"));
    assert_eq!(thread_b.target_id.as_deref(), Some("edge-session-b"));
    assert_ne!(thread_a.target_id, thread_b.target_id);

    for (event_id, target_id) in [
        (&receipt_a.event_id, "edge-session-a"),
        (&receipt_b.event_id, "edge-session-b"),
    ] {
        let event = runtime
            .query_events(QueryFilter {
                event_id: Some(event_id.clone()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(event.payload["target_id"], target_id);
    }
}

#[tokio::test]
async fn cloud_config_removes_local_execution_fallback_with_machine_readable_boundary() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let local = runtime
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(local.status, crate::memory::ExecutionTargetStatus::Online);
    assert_eq!(
        local.capabilities,
        [
            crate::tool::resource_read::HOST_CAPABILITY,
            crate::tool::web_read::CAPABILITY,
            crate::approval::REQUEST_SECRET_TOOL_NAME,
        ]
    );
    assert_eq!(local.metadata["availability"], "runtime_host_only");

    let error = runtime
        .inner
        .execution_targets
        .validate_for_tool(
            crate::execution_target::DEFAULT_EXECUTION_TARGET_ID,
            "exec",
            r#"{"command":"pwd"}"#,
            Some(&runtime.identity().principal_id),
            &runtime.identity().agent_id,
            &runtime.identity().context_id,
            "thread-cloud-no-target",
        )
        .await
        .unwrap_err();
    assert!(error
        .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
        .is_some());
}

#[tokio::test]
async fn public_url_read_keeps_an_offline_session_target_and_returns_one_runtime_observation() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_max_level(tracing::Level::WARN)
        .try_init();

    struct WebReadClient(std::sync::atomic::AtomicBool);

    #[async_trait::async_trait]
    impl Client for WebReadClient {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            if !self.0.swap(true, std::sync::atomic::Ordering::SeqCst) {
                let read = tools
                    .iter()
                    .find(|tool| tool.name == "read")
                    .expect("read tool was not advertised");
                assert!(read.parameters["properties"]["url"].is_object());
                return Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "read-public-url".into(),
                        r#type: "function".into(),
                        func_name: "read".into(),
                        arguments: json!({"url":"http://public-read.example.com/article"})
                            .to_string(),
                    }],
                });
            }
            assert!(
                messages
                    .iter()
                    .any(|message| message.content.contains("public evidence")
                        && message.content.contains("final_url")),
                "the next inference did not receive the structured web observation"
            );
            Ok(Response {
                content: "read confirmed".into(),
                tool_calls: Vec::new(),
            })
        }
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut received = Vec::new();
        while !received.ends_with(b"\r\n\r\n") {
            let mut buffer = [0; 1024];
            let count = socket.read(&mut buffer).await.unwrap();
            assert!(count > 0 && received.len() < 8192);
            received.extend_from_slice(&buffer[..count]);
        }
        assert!(received.starts_with(b"GET /article "));
        let response = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 15\r\nConnection: close\r\n\r\npublic evidence";
        socket.write_all(response).await.unwrap();
    });

    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.permissions.mode = PermissionMode::FullAccess;
    config.orchestrator.session_posture.enabled = false;
    let tool = Arc::new(
        crate::tool::ReadFileTool::new(Arc::new(config.permissions.clone()))
            .with_http_fixture(address),
    );
    let runtime = MorphzRuntime::builder(config, Arc::new(WebReadClient(false.into())))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .extra_tool(tool)
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "public-web-read-offline-session".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Public URL with an offline execution node".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let edge = "edge-web-read-offline";
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: edge.into(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: Some("edge-web-reader-test".into()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Offline user computer".into(),
            status: crate::memory::ExecutionTargetStatus::Offline,
            platform: None,
            workspace_root: None,
            capabilities: vec!["read".into()],
            metadata: json!({}),
            policy_digest: "edge-web-reader-test".into(),
            last_seen_at: None,
        })
        .await
        .unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some(edge.into())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let sent = session
        .send("Read the public page", "User-Test", None)
        .await
        .unwrap();
    let response = tokio::time::timeout(std::time::Duration::from_secs(20), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.payload["text"], "read confirmed");
    server.await.unwrap();
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&sent.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        thread.target_id.as_deref(),
        Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
    );
    assert_eq!(
        runtime
            .inner
            .store
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .default_target_id
            .as_deref(),
        Some(edge),
    );
    let jobs = runtime
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            thread_id: Some(thread.id),
            tool_name: Some("read".into()),
            include_terminal: true,
            limit: Some(4),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(
        jobs[0].target_id,
        crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
    );
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
}

#[tokio::test]
async fn cloud_config_transfer_and_public_read_keep_workspace_tools_disabled() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.execution_targets.local_artifact_transfer_enabled = true;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let local = runtime
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(local.status, crate::memory::ExecutionTargetStatus::Online);
    assert_eq!(
        local.capabilities,
        [
            crate::tool::resource_read::HOST_CAPABILITY,
            crate::tool::web_read::CAPABILITY,
            crate::approval::REQUEST_SECRET_TOOL_NAME,
            "transfer"
        ]
    );
    assert_eq!(
        local.metadata["availability"],
        "runtime_host_and_artifact_transfer"
    );
    let dispatcher = &runtime.inner.execution_targets;
    for tool in [
        "exec",
        "read",
        "write",
        "edit",
        "list_files",
        "search",
        "list_skills",
    ] {
        let error = dispatcher
            .validate_for_tool(
                &local.id,
                tool,
                r#"{"command":"pwd"}"#,
                Some(&runtime.identity().principal_id),
                &runtime.identity().agent_id,
                &runtime.identity().context_id,
                "thread-cloud-transfer-only",
            )
            .await
            .unwrap_err();
        assert!(
            error
                .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
                .is_some(),
            "{tool} must still require a real execution Target"
        );
    }
    dispatcher
        .validate_for_tool(
            &local.id,
            "transfer",
            "{}",
            Some(&runtime.identity().principal_id),
            &runtime.identity().agent_id,
            &runtime.identity().context_id,
            "thread-cloud-transfer-only",
        )
        .await
        .unwrap();
    // A previously frozen local exec must also fail at physical dispatch,
    // not only at today's model/API admission check.
    let now = chrono::Utc::now();
    let old_job: ExecutionJobRecord = serde_json::from_value(json!({
        "id": "old-local-exec", "revision": 1, "activation_id": "old-activation",
        "thread_id": "old-thread", "agent_id": runtime.identity().agent_id,
        "context_id": runtime.identity().context_id, "session_id": "old-session",
        "target_id": local.id, "tool_call_id": "old-call", "tool_name": "exec",
        "request": { crate::execution_target::EXECUTION_ROUTE_REQUEST_KEY:
            crate::execution_target::ExecutionRouteSnapshot::freeze(&local) },
        "status": crate::memory::ExecutionJobStatus::Queued,
        "retry_safety": crate::memory::ExecutionRetrySafety::AtMostOnce,
        "result_refs": [], "created_at": now, "updated_at": now
    }))
    .unwrap();
    let error = dispatcher
        .execute(
            &old_job,
            runtime.inner.registry.get("exec").unwrap(),
            r#"{"command":"exit 0"}"#,
        )
        .await
        .unwrap_err();
    assert!(error
        .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
        .is_some());
}

#[tokio::test]
async fn native_attachment_read_uses_one_runtime_job_and_delivers_real_pixels_to_model_input() {
    struct FixtureClient(tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<String>>>);
    #[async_trait::async_trait]
    impl Client for FixtureClient {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            let first = self.0.lock().await.take();
            if let Some(first) = first {
                let uri = first.await?;
                return Ok(Response{content:String::new(),tool_calls:vec![ToolCallRepr{id:"native-attachment-crop".into(),r#type:"function".into(),func_name:"read".into(),
                    arguments:json!({"ref":{"source":"attachment","id":uri},"view":"image","select":{"crop":[1,1,2,2]}}).to_string()
                }]});
            }
            let attachment = messages
                .iter()
                .filter_map(crate::llm::model_attachments)
                .flatten()
                .find(|value| value.name == "image-preview.png")
                .expect("derived pixels did not reach the next inference");
            use base64::Engine as _;
            let loaded =
                base64::engine::general_purpose::STANDARD.decode(attachment.data_base64)?;
            let pixels = image::load_from_memory(&loaded)?.to_rgb8();
            assert_eq!(pixels.dimensions(), (2, 2));
            assert_eq!(pixels.get_pixel(1, 1).0, [18, 97, 202]);
            Ok(Response {
                content: "verified original attachment pixels".into(),
                tool_calls: Vec::new(),
            })
        }
    }
    let artifacts = tempfile::tempdir().unwrap();
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.orchestrator.session_posture.enabled = false;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let (reference, bound) = tokio::sync::oneshot::channel();
    let runtime = MorphzRuntime::builder(
        config,
        Arc::new(FixtureClient(tokio::sync::Mutex::new(Some(bound)))),
    )
    .database_path(database.path().to_string_lossy())
    .tool_policy(RuntimeToolPolicy {
        context_only: false,
        coding_eval: true,
    })
    .build()
    .await
    .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "native-attachment-scope".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Native attachment fixture".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(4, 4, image::Rgb([18, 97, 202])))
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let sent = session
        .send_as_principal_with_options(
            "Read the enclosed original",
            "User-Test",
            runtime.identity().principal_id.clone(),
            None,
            SessionMessageOptions {
                attachments: vec![MessageAttachmentInput {
                    name: "original.png".into(),
                    media_type: "image/png".into(),
                    data: bytes.into_inner(),
                }],
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let event = runtime
        .query_events(QueryFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            event_id: Some(sent.event_id.clone()),
            latest_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let refs = crate::model_input::public_attachment_references(
        event.payload["attachments"].as_array().unwrap(),
        &event.id,
    );
    let uri = refs[0]["uri"].as_str().unwrap().to_owned();
    assert!(crate::model_input::context_attachment_metadata(
        runtime.inner.store.as_ref(),
        &runtime.identity().context_id,
        Some("different-session"),
        None,
        &uri
    )
    .await
    .is_err());
    reference.send(uri).unwrap();
    let response = tokio::time::timeout(std::time::Duration::from_secs(20), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        response.payload["text"],
        "verified original attachment pixels"
    );
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&sent.event_id)
        .await
        .unwrap()
        .unwrap();
    let jobs = runtime
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            thread_id: Some(thread.id),
            tool_name: Some("read".into()),
            include_terminal: true,
            limit: Some(4),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].target_id, "target-default");
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
}

#[tokio::test]
async fn cloud_physical_preflight_terminalizes_without_binding_the_missing_local_target() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.permissions.mode = PermissionMode::FullAccess;
    // White-box fixture asserts exec is offered on Turn 1 before returning its mock call.
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, Arc::new(MissingTargetExecClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-cloud-target-preflight".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Cloud target preflight".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send(
            "inspect my computer",
            "User-Test",
            Some("client-cloud-target-preflight".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("missing target must close the turn instead of looping")
        .unwrap();
    assert_eq!(
        reply.payload["runtime_failure_kind"],
        "execution_target_required"
    );
    assert_eq!(reply.payload["recovery_action"], "connect_execution_target");
    assert_eq!(reply.payload["physical_action_started"], false);
    assert_eq!(reply.payload["terminal_kind"], "failed");
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&receipt.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.lifecycle, crate::memory::ThreadLifecycle::Failed);
    assert!(
        thread.target_id.is_none(),
        "a failed preflight must not bind the disabled local fallback"
    );
    assert_eq!(thread.result_event_id.as_deref(), Some(reply.id.as_str()));

    let edge_target_id = "edge-cloud-target-preflight";
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: edge_target_id.to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: Some("edge-cloud-node".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "User computer".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("linux".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "edge-cloud-target-policy".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some(edge_target_id.to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let retry = session
        .retry_dialogue_turn(
            &receipt.event_id,
            thread.revision,
            &reply.id,
            "retry-cloud-target-preflight",
        )
        .await
        .unwrap();
    assert_eq!(retry.generation, 2);
    let recovered = runtime
        .inner
        .store
        .get_thread(&thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.target_id.as_deref(), Some(edge_target_id));
    assert_eq!(recovered.generation, 2);
    runtime
        .cancel_session_durable(&session.id, "target recovery test complete")
        .await
        .unwrap();
}

#[tokio::test]
async fn message_ingress_rejects_missing_and_foreign_targets_before_commit() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    // Offline explicit targets are intentionally deferred to physical tool
    // preflight so plain dialogue is never blocked with HTTP 409.
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-foreign".to_string(),
            owner_principal_id: Some("principal-foreign".to_string()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "edge-foreign".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: None,
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-foreign".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-target-rejections".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Target rejections".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();

    for (index, target_id, expected) in [
        (1, "edge-missing", "does not exist"),
        (2, "edge-foreign", "cannot route"),
    ] {
        let error = session
            .send_as_principal_with_options(
                "this message must not commit",
                "User-Test",
                principal_id.clone(),
                Some(format!("client-target-rejection-{index}")),
                SessionMessageOptions {
                    response_annotations: None,
                    target_id: Some(target_id.to_string()),
                    ..SessionMessageOptions::default()
                },
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains(expected), "{error}");
    }
    let events = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id.clone()),
            topic: Some(TYPE_USER_MESSAGE.to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert!(events.is_empty());
}

#[tokio::test]
async fn offline_session_default_target_allows_plain_dialogue_without_409() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();

    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-session-offline".to_string(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some("node-session-offline".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Offline Computer".to_string(),
            status: crate::memory::ExecutionTargetStatus::Offline,
            platform: Some("darwin".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-session-offline".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let session = runtime
        .ensure_session(NewSession {
            id: "session-offline-dialogue".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Offline dialogue".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-session-offline".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();

    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send_as_principal_with_options(
            "我现在困了",
            "User-Test",
            principal_id,
            Some("client-offline-dialogue".to_string()),
            SessionMessageOptions::default(),
        )
        .await
        .expect("plain dialogue must succeed even when session default target is offline");
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("plain dialogue must emit an assistant reply")
        .unwrap();
    assert!(reply.payload.get("runtime_failure_kind").is_none());

    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&receipt.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.lifecycle, crate::memory::ThreadLifecycle::Completed);
    assert!(
        thread.target_id.is_none(),
        "plain dialogue must not bind an offline session default target"
    );
}

#[tokio::test]
async fn offline_session_default_target_defers_error_until_physical_tool_without_local_fallback_and_recovers(
) {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    // Prove local_enabled = true does NOT silently fall back to target-default
    // when the user's selected session default target is offline.
    config.execution_targets.local_enabled = true;
    config.permissions.mode = PermissionMode::FullAccess;
    // White-box fixture asserts exec is offered on Turn 1 before returning its mock call.
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, Arc::new(MissingTargetExecClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();

    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-deferred-offline".to_string(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some("node-deferred-offline".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "mbp-offline".to_string(),
            status: crate::memory::ExecutionTargetStatus::Offline,
            platform: Some("darwin".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-deferred-offline".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let session = runtime
        .ensure_session(NewSession {
            id: "session-deferred-offline-physical".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Deferred offline physical".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-deferred-offline".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();

    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send_as_principal_with_options(
            "run a command",
            "User-Test",
            principal_id,
            Some("client-deferred-offline-exec".to_string()),
            SessionMessageOptions::default(),
        )
        .await
        .expect("ingress must accept the turn and fail only when physical execution starts");
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("physical preflight failure must close the turn cleanly")
        .unwrap();
    assert_eq!(
        reply.payload["runtime_failure_kind"],
        "execution_target_required"
    );
    assert_eq!(reply.payload["recovery_action"], "connect_execution_target");
    assert_eq!(reply.payload["physical_action_started"], false);
    assert_eq!(reply.payload["selected_target_id"], "edge-deferred-offline");
    assert_eq!(reply.payload["selected_target_status"], "offline");

    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&receipt.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.lifecycle, crate::memory::ThreadLifecycle::Failed);
    assert!(
        thread.target_id.is_none(),
        "failed physical preflight must not bind target-default or offline target"
    );
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        jobs.is_empty(),
        "no ExecutionJob must be created on target-default or edge-deferred-offline: {jobs:?}"
    );

    // A Session participant does not inherit another Principal's access to
    // the selected execution node, even when the node is offline.
    let second_principal = "principal-other-target-participant";
    runtime
        .bind_session_principal(
            &session.id,
            crate::identity::PrincipalAssertion {
                principal_id: second_principal.to_string(),
                provider_id: "runtime-test".to_string(),
                assurance: "test".to_string(),
                display_name: None,
            },
        )
        .await
        .unwrap();
    session
        .send_as_principal_with_options(
            "run a command",
            "User-Test",
            second_principal.to_string(),
            Some("client-other-principal-offline-exec".to_string()),
            SessionMessageOptions::default(),
        )
        .await
        .unwrap();
    let denied = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("unauthorized physical execution must close the turn")
        .unwrap();
    assert_eq!(denied.payload["runtime_failure_kind"], "runtime_internal");
    assert!(denied.payload.get("selected_target_status").is_none());
    assert!(!denied.payload["text"]
        .as_str()
        .unwrap()
        .contains("mbp-offline"));

    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-deferred-online".to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: Some("node-deferred-online".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "mbp-online".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("darwin".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-deferred-online".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some("edge-deferred-online".to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let retry = session
        .retry_dialogue_turn(
            &receipt.event_id,
            thread.revision,
            &reply.id,
            "retry-deferred-offline-exec",
        )
        .await
        .unwrap();
    assert_eq!(retry.generation, 2);
    let recovered = runtime
        .inner
        .store
        .get_thread(&thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.target_id.as_deref(), Some("edge-deferred-online"));
    assert_eq!(recovered.generation, 2);
    runtime
        .cancel_session_durable(&session.id, "deferred target recovery test complete")
        .await
        .unwrap();
}

#[tokio::test]
async fn explicit_offline_target_allows_plain_dialogue_without_409() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = true;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();

    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-explicit-offline".to_string(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some("node-explicit-offline".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "iPhone".to_string(),
            status: crate::memory::ExecutionTargetStatus::Offline,
            platform: Some("ios".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-explicit-offline".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let session = runtime
        .ensure_session(NewSession {
            id: "session-explicit-offline-dialogue".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Explicit offline dialogue".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    assert!(session
        .record()
        .await
        .unwrap()
        .unwrap()
        .default_target_id
        .is_none());

    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send_as_principal_with_options(
            "好吧，它现在已经显示离线了。",
            "User-Test",
            principal_id,
            Some("client-explicit-offline-dialogue".to_string()),
            SessionMessageOptions {
                target_id: Some("edge-explicit-offline".to_string()),
                ..SessionMessageOptions::default()
            },
        )
        .await
        .expect("plain dialogue must succeed even when explicit target_id is offline");
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("plain dialogue must emit an assistant reply")
        .unwrap();
    assert!(reply.payload.get("runtime_failure_kind").is_none());

    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&receipt.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.lifecycle, crate::memory::ThreadLifecycle::Completed);
    assert!(
        thread.target_id.is_none(),
        "plain dialogue must not bind an offline explicit target"
    );
}

#[tokio::test]
async fn explicit_offline_target_defers_error_until_physical_tool_without_local_fallback() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = true;
    config.permissions.mode = PermissionMode::FullAccess;
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, Arc::new(MissingTargetExecClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();

    let registered = runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: "edge-explicit-deferred-offline".to_string(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some("node-explicit-deferred-offline".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "iPhone-offline".to_string(),
            status: crate::memory::ExecutionTargetStatus::Offline,
            platform: Some("ios".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "policy-edge-explicit-deferred-offline".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let session = runtime
        .ensure_session(NewSession {
            id: "session-explicit-deferred-offline-physical".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Explicit deferred offline physical".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(&session.id).await.unwrap();
    assert!(session
        .record()
        .await
        .unwrap()
        .unwrap()
        .default_target_id
        .is_none());

    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send_as_principal_with_options(
            "run a command",
            "User-Test",
            principal_id,
            Some("client-explicit-deferred-offline-exec".to_string()),
            SessionMessageOptions {
                target_id: Some("edge-explicit-deferred-offline".to_string()),
                ..SessionMessageOptions::default()
            },
        )
        .await
        .expect("ingress must accept the turn and defer offline target check to physical tool");
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("physical preflight failure must close the turn cleanly")
        .unwrap();
    assert_eq!(
        reply.payload["runtime_failure_kind"],
        "execution_target_required"
    );
    assert_eq!(reply.payload["recovery_action"], "connect_execution_target");
    assert_eq!(reply.payload["physical_action_started"], false);
    assert_eq!(
        reply.payload["selected_target_id"],
        "edge-explicit-deferred-offline"
    );
    assert_eq!(reply.payload["selected_target_status"], "offline");

    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&receipt.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.lifecycle, crate::memory::ThreadLifecycle::Failed);
    assert!(
        thread.target_id.is_none(),
        "failed physical preflight must not bind target-default or offline target"
    );
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        jobs.is_empty(),
        "no ExecutionJob must be created on target-default or offline explicit target: {jobs:?}"
    );

    // Bringing the originally selected target back online allows retrying the
    // turn even while session.default_target_id remains None.
    runtime
        .inner
        .store
        .set_execution_target_status(
            "edge-explicit-deferred-offline",
            registered.revision,
            crate::memory::ExecutionTargetStatus::Online,
        )
        .await
        .unwrap();
    let retry = session
        .retry_dialogue_turn(
            &receipt.event_id,
            thread.revision,
            &reply.id,
            "retry-explicit-deferred-offline-exec",
        )
        .await
        .unwrap();
    assert_eq!(retry.generation, 2);
    let recovered = runtime
        .inner
        .store
        .get_thread(&thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        recovered.target_id.as_deref(),
        Some("edge-explicit-deferred-offline")
    );
    assert_eq!(recovered.generation, 2);
    runtime
        .cancel_session_durable(
            &session.id,
            "explicit deferred target recovery test complete",
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn attention_acknowledgement_is_durable_audit_not_scheduler_work() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let context_id = runtime.identity().context_id.clone();
    let before = runtime
        .scheduler_snapshot(&context_id, SchedulerQuery::default())
        .await
        .unwrap();

    let acknowledged = runtime
        .acknowledge_attention(
            &context_id,
            AcknowledgeAttentionCommand {
                key: "execution_job:job-1:r4:failed".to_string(),
                source_kind: "execution_job".to_string(),
                source_id: "job-1".to_string(),
                source_revision: 4,
                rationale: Some("operator reviewed failure".to_string()),
            },
        )
        .await
        .unwrap();
    let records = runtime
        .attention_acknowledgements(&context_id)
        .await
        .unwrap();
    assert!(acknowledged.event_sequence > 0);
    assert_eq!(records, vec![acknowledged.clone()]);
    let empty_delta = runtime
        .attention_acknowledgements_page(&context_id, Some(acknowledged.event_sequence), 10)
        .await
        .unwrap();
    assert!(empty_delta.acknowledgements.is_empty());
    assert_eq!(empty_delta.latest_sequence, acknowledged.event_sequence);

    let second = runtime
        .acknowledge_attention(
            &context_id,
            AcknowledgeAttentionCommand {
                key: "thread:thread-2:r1:failed".to_string(),
                source_kind: "thread".to_string(),
                source_id: "thread-2".to_string(),
                source_revision: 1,
                rationale: None,
            },
        )
        .await
        .unwrap();
    let delta = runtime
        .attention_acknowledgements_page(&context_id, Some(acknowledged.event_sequence), 10)
        .await
        .unwrap();
    assert_eq!(delta.acknowledgements, vec![second.clone()]);
    assert_eq!(delta.latest_sequence, second.event_sequence);
    assert!(!delta.has_more);
    let initial_page = runtime
        .attention_acknowledgements_page(&context_id, None, 1)
        .await
        .unwrap();
    assert_eq!(initial_page.acknowledgements, vec![second]);
    assert!(initial_page.has_more);

    let after = runtime
        .scheduler_snapshot(&context_id, SchedulerQuery::default())
        .await
        .unwrap();
    assert_eq!(after.summary.open_threads, before.summary.open_threads);
    assert_eq!(
        after.summary.pending_signals,
        before.summary.pending_signals
    );
    assert_eq!(
        after.summary.queued_activations,
        before.summary.queued_activations
    );
    assert_eq!(
        after.summary.running_activations,
        before.summary.running_activations
    );
}

#[tokio::test]
async fn pluggable_identity_provider_anchors_authenticated_messages_without_owning_runtime_default()
{
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .identity_provider(Arc::new(ExternalIdentityProvider))
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();

    let default_principal = runtime
        .inner
        .store
        .get_principal(&runtime.identity().principal_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        default_principal.provider_id,
        RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID
    );

    let assertion = runtime
        .authenticate_identity(IdentityEvidence {
            channel: "dashboard".to_string(),
            credential: Some(Arc::from(b"opaque-test-token".as_slice())),
        })
        .await
        .unwrap();
    let session = runtime
        .create_session_for_principal(
            NewSession {
                id: "external-identity-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "External identity".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            },
            assertion,
        )
        .await
        .unwrap();
    let receipt = runtime
        .session(session.id)
        .send_authenticated(
            "hello from authenticated ingress",
            "External User",
            IdentityEvidence {
                channel: "dashboard".to_string(),
                credential: Some(Arc::from(b"opaque-test-token".as_slice())),
            },
            Some("external-message-1".to_string()),
        )
        .await
        .unwrap();
    let event = runtime
        .query_events(QueryFilter {
            event_id: Some(receipt.event_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(
        event
            .payload
            .get("principal_id")
            .and_then(|value| value.as_str()),
        Some("principal-external")
    );

    let forged_event_id = "forged-cross-session-principal";
    let forged = Event::new(
        forged_event_id.to_string(),
        "Untrusted Adapter".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        [
            (
                "context_id".to_string(),
                json!(runtime.identity().context_id),
            ),
            ("session_id".to_string(), json!("external-identity-session")),
            (
                "principal_id".to_string(),
                json!(runtime.identity().principal_id),
            ),
            ("text".to_string(), json!("I claim another identity")),
        ]
        .into_iter()
        .collect(),
    );
    let _ = runtime.publish(forged).await;
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert!(runtime
        .inner
        .store
        .get_thread_by_root(forged_event_id)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn postgres_storage_requires_an_explicit_named_environment_credential() {
    let mut config = AppConfig::default();
    config.storage.backend = StorageBackend::Postgres;
    config.storage.postgres.url_env =
        "MORPHZ_TEST_INTENTIONALLY_MISSING_POSTGRES_URL_7E6C5F".to_string();
    let error = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .build()
        .await
        .err()
        .expect("missing named PostgreSQL credential must fail closed");
    assert!(error
        .to_string()
        .contains("MORPHZ_TEST_INTENTIONALLY_MISSING_POSTGRES_URL_7E6C5F"));
}

#[test]
fn storage_builder_diagnostics_redact_encoded_credentials() {
    let original =
        "postgres://user%2Bname:secret%2Bwith%40sign@127.0.0.1/db?password=query%2Bsecret%40value"
            .to_string();
    let scoped = format!("{original}&options=-csearch_path%3Dbuilder_123");
    let diagnostics = format!(
        "execution: {original}; cleanup: {scoped}; user%2Bname user+name \
         secret%2Bwith%40sign secret+with@sign query%2Bsecret%40value query+secret@value"
    );
    let redacted = redact_storage_builder_diagnostics(diagnostics, &[original, scoped]);
    for secret in ["user", "secret", "postgres://", "search_path"] {
        assert!(!redacted.contains(secret), "{redacted}");
    }
    assert!(redacted.contains("execution:"));
    assert!(redacted.contains("cleanup:"));
}

struct CloudHostToolTestClient {
    calls: std::sync::atomic::AtomicUsize,
    target_probe_issued: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl Client for CloudHostToolTestClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let idx = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let Some(host_def) = tools.iter().find(|tool| tool.name == "host_morphz") else {
            assert!(
                tools.iter().any(|tool| tool.name == "morph"),
                "The work request must advertise host_morphz; only Chat offers morph"
            );
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("call-morph-{idx}"),
                    r#type: "function".to_string(),
                    func_name: "morph".to_string(),
                    arguments: json!({"to": "work", "reason": "Use the Host task tool"})
                        .to_string(),
                }],
            });
        };
        assert!(
            host_def
                .parameters
                .get("properties")
                .and_then(|props| props.get("target"))
                .is_none(),
            "host_morphz must not receive synthetic target parameter"
        );
        let last_user = messages
            .iter()
            .rev()
            .find(|msg| msg.role == "user")
            .map(|msg| msg.content.clone())
            .unwrap_or_default();
        // The explicit posture handoff inserts a tool-role control receipt
        // before the first Work evaluation. Only a real physical tool result
        // is evidence that this fixture's task call has returned.
        let last_tool = messages
            .iter()
            .rev()
            .take_while(|msg| msg.role != "user")
            .find(|msg| {
                msg.role == "tool"
                    && !msg
                        .tool_call_id
                        .as_deref()
                        .is_some_and(|id| id.starts_with("call-morph-"))
            });
        if let Some(last_tool) = last_tool {
            return Ok(Response {
                content: format!("done:{}", last_tool.content),
                tool_calls: Vec::new(),
            });
        }
        if last_user.contains("need-exec-first")
            && !self
                .target_probe_issued
                .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("call-exec-{idx}"),
                    r#type: "function".to_string(),
                    func_name: "exec".to_string(),
                    arguments: json!({ "command": "pwd" }).to_string(),
                }],
            });
        }
        if last_user.contains("explicit-remote") {
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("call-host-{idx}"),
                    r#type: "function".to_string(),
                    func_name: "host_morphz".to_string(),
                    arguments: json!({
                        "action": "task.create",
                        "target": "edge-cloud-host-tool",
                        "title": "bad target",
                    })
                    .to_string(),
                }],
            });
        }
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("call-host-{idx}"),
                r#type: "function".to_string(),
                func_name: "host_morphz".to_string(),
                arguments: json!({
                    "action": "task.create",
                    "title": "Buy milk",
                })
                .to_string(),
            }],
        })
    }
}

#[tokio::test]
async fn cloud_host_tool_executes_on_target_default_without_target_or_edge_conflict() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let database = TempSqliteDb::new().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let manifest_path = dir.path().join("host-tools.json");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let received_calls = Arc::new(tokio::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let recorded = Arc::clone(&received_calls);
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut header_end = None;
                let mut buf = [0u8; 4096];
                while header_end.is_none() {
                    let n = match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                    }
                }
                let head_end = header_end.unwrap();
                let headers_str = String::from_utf8_lossy(&raw[..head_end]);
                let content_len = headers_str
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < head_end + content_len {
                    let n = match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    raw.extend_from_slice(&buf[..n]);
                }
                let body: serde_json::Value =
                    serde_json::from_slice(&raw[head_end..head_end + content_len]).unwrap();
                recorded.lock().await.push(body);
                let resp_json = json!({ "ok": true, "taskId": "task_123" }).to_string();
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_json.len(),
                    resp_json
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
            });
        }
    });

    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.execution_targets.local_artifact_transfer_enabled = true;
    config.permissions.mode = PermissionMode::RequestApproval;

    let temp_runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(dir.path().join("probe.sqlite").to_string_lossy())
        .build()
        .await
        .unwrap();
    let context_id = temp_runtime.identity().context_id.clone();
    drop(temp_runtime);

    let token = "a".repeat(64);
    let manifest = json!({
        "protocol": 1,
        "tools": [{
            "endpoint": format!("http://{addr}/api/host-tools/call"),
            "token": token,
            "context_ids": [context_id],
            "definition": {
                "name": "host_morphz",
                "description": "Manage Morphz todos and objects",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string" },
                        "title": { "type": "string" }
                    },
                    "required": ["action"]
                }
            }
        }]
    });
    std::fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&manifest_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let extensions = crate::host_tools::load_extensions(&manifest_path).unwrap();

    let mut builder = MorphzRuntime::builder(
        config,
        Arc::new(CloudHostToolTestClient {
            calls: std::sync::atomic::AtomicUsize::new(0),
            target_probe_issued: std::sync::atomic::AtomicBool::new(false),
        }),
    )
    .database_path(database.path().to_string_lossy())
    .tool_policy(RuntimeToolPolicy {
        context_only: false,
        coding_eval: true,
    });
    for tool in extensions.tools {
        builder = builder.extra_tool(tool);
    }
    let runtime = builder.build().await.unwrap();
    runtime.start().await.unwrap();

    let local = runtime
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(local.status, crate::memory::ExecutionTargetStatus::Online);
    assert_eq!(
        local.capabilities,
        vec![
            "host_morphz".to_string(),
            crate::tool::resource_read::HOST_CAPABILITY.to_string(),
            crate::tool::web_read::CAPABILITY.to_string(),
            crate::approval::REQUEST_SECRET_TOOL_NAME.to_string(),
            "transfer".to_string(),
        ]
    );
    assert_eq!(
        local.metadata["availability"],
        "runtime_host_and_artifact_transfer"
    );

    // Physical tools such as exec/read/list_skills still require a real execution target.
    for tool in ["exec", "read", "list_skills"] {
        let error = runtime
            .inner
            .execution_targets
            .validate_for_tool(
                &local.id,
                tool,
                "{}",
                Some(&runtime.identity().principal_id),
                &runtime.identity().agent_id,
                &runtime.identity().context_id,
                "thread-host-tool-check",
            )
            .await
            .unwrap_err();
        assert!(error
            .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
            .is_some());
    }

    let session = runtime
        .ensure_session(NewSession {
            id: "session-cloud-host-tool".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Cloud host tool session".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);

    // 1. No execution target selected on session -> host_morphz succeeds via target-default
    // without triggering ExecutionTargetRequired or approval, and leaves thread.target_id unbound.
    let first = session
        .send(
            "create todo without computer",
            "User-Test",
            Some("client-host-tool-1".to_string()),
        )
        .await
        .unwrap();
    let reply1 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        reply1.payload["text"]
            .as_str()
            .unwrap()
            .contains("task_123"),
        "expected the physical Host receipt, got {:?}",
        reply1.payload
    );
    let thread1 = runtime
        .inner
        .store
        .get_thread_by_root(&first.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread1.lifecycle, crate::memory::ThreadLifecycle::Completed);
    assert!(
        thread1.target_id.is_none(),
        "RuntimeHost tools must not pin an unbound Thread to target-default"
    );

    // 2. Register an Online Edge Target (WITHOUT host_morphz capability) and set it on a Thread
    // as well as Session.default_target_id. host_morphz must still route to target-default
    // and never touch or conflict with the Edge Target binding.
    let second = session
        .send(
            "need-exec-first",
            "User-Test",
            Some("client-host-tool-exec-fail".to_string()),
        )
        .await
        .unwrap();
    let reply2_err = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply2_err.payload["runtime_failure_kind"],
        "execution_target_required"
    );
    let thread2 = runtime
        .inner
        .store
        .get_thread_by_root(&second.event_id)
        .await
        .unwrap()
        .unwrap();
    let edge_target_id = "edge-cloud-host-tool";
    runtime
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: edge_target_id.to_string(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: Some("node-cloud-host-tool".to_string()),
            kind: crate::memory::ExecutionTargetKind::EdgeNode,
            name: "Edge Workspace".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("linux".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: json!({}),
            policy_digest: "edge-cloud-host-tool-policy".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    runtime
        .update_session(
            &session.id,
            SessionUpdate {
                default_target_id: Some(Some(edge_target_id.to_string())),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let bound_thread = match runtime
        .inner
        .store
        .bind_thread_target(&thread2.id, thread2.revision, edge_target_id)
        .await
        .unwrap()
    {
        crate::memory::ThreadMutation::Updated(updated) => updated,
        other => panic!("unexpected thread bind mutation: {other:?}"),
    };
    session
        .retry_dialogue_turn(
            &second.event_id,
            bound_thread.revision,
            &reply2_err.id,
            "retry-bound-host-tool",
        )
        .await
        .unwrap();
    let reply2 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        reply2.payload["text"]
            .as_str()
            .unwrap()
            .contains("task_123"),
        "the bound Edge must not intercept the Host receipt: {:?}",
        reply2.payload
    );
    let thread_after = runtime
        .inner
        .store
        .get_thread(&bound_thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread_after.target_id.as_deref(), Some(edge_target_id));

    let recorded = received_calls.lock().await;
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0]["invocation"]["target_id"], "target-default");
    assert_eq!(recorded[1]["invocation"]["target_id"], "target-default");
    drop(recorded);

    // 3. Explicit remote target on host_morphz is rejected at preflight before dispatch.
    session
        .send(
            "explicit-remote",
            "User-Test",
            Some("client-host-tool-3".to_string()),
        )
        .await
        .unwrap();
    let reply3 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        reply3.payload["text"]
            .as_str()
            .unwrap()
            .contains("cannot target"),
        "expected preflight to reject the explicit Edge target: {:?}",
        reply3.payload
    );
    assert_eq!(received_calls.lock().await.len(), 2);

    server.abort();
}
