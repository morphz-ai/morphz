use super::*;

#[tokio::test]
async fn objective_supervisor_continues_without_fake_user_message_and_stops_after_commit() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ObjectiveCompletingClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-objective-runtime".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Objective runtime test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-runtime".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-objective-runtime".to_string(),
            delivery_session_id: "session-objective-runtime".to_string(),
            parent_objective_id: None,
            source_event_id: "runtime-test-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "完成 Supervisor 确定性回归测试".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("objective-complete")
    );
    assert_eq!(
        reply
            .payload
            .get("objective_id")
            .and_then(|value| value.as_str()),
        Some("objective-runtime")
    );
    let objective = objective_after_evaluation_release(&runtime, "objective-runtime").await;
    assert_eq!(objective.status, ObjectiveStatus::Completed);
    assert!(objective.active_evaluation_id.is_none());
    assert!(
        objective.tokens_used > 0,
        "Objective 应累计每次 Evaluation 的完整 Prompt 本地计量"
    );
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);

    let events = runtime
        .query_events(QueryFilter {
            session_id: Some("session-objective-runtime".to_string()),
            top_k: Some(100),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(events
        .iter()
        .any(|event| event.topic == "objective/evaluation_started"));
    let continuation = events
        .iter()
        .find(|event| {
            event.topic == "chat/tool_output"
                && event
                    .payload
                    .get("tool_name")
                    .and_then(|value| value.as_str())
                    == Some("objective_supervisor")
        })
        .expect("Supervisor should persist an internal continuation event");
    assert_ne!(continuation.event_type, TYPE_USER_MESSAGE);
}

#[tokio::test]
async fn concurrent_user_reply_cannot_steal_an_active_objective_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ConcurrentObjectiveRouteClient {
        objective_started: tokio::sync::Notify::new(),
        release_objective: tokio::sync::Notify::new(),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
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
            id: "session-objective-concurrent".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Concurrent Objective route test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-concurrent-route".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: session.id().to_string(),
            delivery_session_id: session.id().to_string(),
            parent_objective_id: None,
            source_event_id: "objective-concurrent-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "保持一个尚未结束的 Objective Evaluation".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.objective_started.notified(),
    )
    .await
    .expect("Objective Evaluation should enter the model before the user message");

    session
        .send(
            "unrelated concurrent message",
            "User-Test",
            Some("objective-concurrent-user-message".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(2), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text"),
        Some(&json!("unrelated-user-reply"))
    );
    assert!(reply.payload.get("objective_id").is_none());
    assert!(reply.payload.get("objective_evaluation_id").is_none());

    let active = runtime
        .get_objective("objective-concurrent-route")
        .await
        .unwrap()
        .unwrap();
    assert!(active.active_evaluation_id.is_some());
    let lease_timer = runtime
        .inner
        .store
        .get_runtime_timer("objective-lease:objective-concurrent-route")
        .await
        .unwrap()
        .expect("active Objective Evaluation must have a persistent lease timer");
    assert_eq!(lease_timer.generation, active.revision);
    assert_eq!(
        lease_timer.kind,
        crate::memory::RuntimeTimerKind::ObjectiveLease
    );
    assert_eq!(
        lease_timer.status,
        crate::memory::RuntimeTimerStatus::Pending
    );
    runtime
        .cancel_objective(&active.id, active.revision, "结束并发路由确定性测试")
        .await
        .unwrap();
    assert_eq!(
        runtime
            .inner
            .store
            .get_runtime_timer("objective-lease:objective-concurrent-route")
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::RuntimeTimerStatus::Cancelled
    );
    client.release_objective.notify_one();
}

#[tokio::test]
async fn same_session_objectives_run_concurrently_and_pause_is_scoped() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.orchestrator.activation_admission.max_in_flight = 8;
    let client = Arc::new(ObjectiveScopedCancellationClient {
        objective_a_started: tokio::sync::Notify::new(),
        objective_a_cancelled: tokio::sync::Notify::new(),
        objective_b_started: tokio::sync::Notify::new(),
        objective_b_cancelled: tokio::sync::Notify::new(),
        objective_b_calls: AtomicU64::new(0),
        dialogue_started: tokio::sync::Notify::new(),
        release_dialogue: tokio::sync::Notify::new(),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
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
            id: "session-objective-scoped-cancel".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Objective scoped cancellation".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-scoped-a".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: session.id().to_string(),
            delivery_session_id: session.id().to_string(),
            parent_objective_id: None,
            source_event_id: "objective-scoped-a-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "保持 Objective A 运行直到被暂停".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.objective_a_started.notified(),
    )
    .await
    .expect("Objective A should start");

    let activation = runtime
        .active_thread_activations(runtime.identity().context_id.as_str())
        .await
        .unwrap()
        .into_iter()
        .find(|activation| {
            activation.session_id == session.id()
                && activation.status == crate::memory::ThreadActivationStatus::Running
        })
        .expect("Objective A should own one running Activation");
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&activation.root_turn_id)
        .await
        .unwrap()
        .expect("Objective Activation should have a Thread");
    assert_eq!(
        runtime
            .inner
            .objective_supervisor
            .evaluations()
            .get_for_activation(&activation.id)
            .as_ref()
            .map(|evaluation| evaluation.objective_id.as_str()),
        Some("objective-scoped-a")
    );
    let execution_spec = crate::execution::ExecutionJobSpec {
        activation_id: activation.id.clone(),
        thread_id: thread.id,
        agent_id: runtime.identity().agent_id.clone(),
        context_id: runtime.identity().context_id.clone(),
        session_id: session.id().to_string(),
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: "objective-scoped-physical-call".to_string(),
        tool_name: "test-physical-tool".to_string(),
        request: json!({"probe": true}),
        retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
        requires_approval: false,
    };
    let execution_job = {
        let mut last_error = None;
        let mut created = None;
        for _ in 0..20 {
            match runtime
                .inner
                .execution_jobs
                .ensure(execution_spec.clone())
                .await
            {
                Ok(job) => {
                    created = Some(job);
                    break;
                }
                Err(error) if error.to_string().contains("database is locked") => {
                    last_error = Some(error);
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Err(error) => panic!("failed to create Execution Job: {error}"),
            }
        }
        created.unwrap_or_else(|| panic!("Execution Job remained locked: {last_error:?}"))
    };

    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-scoped-b".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: session.id().to_string(),
            delivery_session_id: session.id().to_string(),
            parent_objective_id: None,
            source_event_id: "objective-scoped-b-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "Objective B 必须在 A 暂停后继续".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.objective_b_started.notified(),
    )
    .await
    .expect("Objective B should start while same-Session Objective A is still running");
    let objective_b_active = runtime
        .get_objective("objective-scoped-b")
        .await
        .unwrap()
        .unwrap();
    assert!(objective_b_active.active_evaluation_id.is_some());
    assert!(runtime
        .inner
        .objective_supervisor
        .evaluations()
        .get_for_objective("objective-scoped-a")
        .is_some());
    assert!(runtime
        .inner
        .objective_supervisor
        .evaluations()
        .get_for_objective("objective-scoped-b")
        .is_some());
    session
        .send(
            "dialogue survives scoped objective cancellation",
            "User-Test",
            Some("objective-scoped-dialogue".to_string()),
        )
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.dialogue_started.notified(),
    )
    .await
    .expect("same-Session dialogue should run alongside Objective A");

    let objective_a = runtime
        .get_objective("objective-scoped-a")
        .await
        .unwrap()
        .unwrap();
    runtime
        .pause_objective(
            &objective_a.id,
            objective_a.revision,
            "验证 Objective 作用域暂停",
        )
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.objective_a_cancelled.notified(),
    )
    .await
    .expect("Objective A model future should be dropped");
    let cancelled_activation = {
        let mut observed = None;
        for _ in 0..50 {
            let current = runtime
                .inner
                .store
                .get_thread_activation(&activation.id)
                .await
                .unwrap()
                .unwrap();
            if current.status == crate::memory::ThreadActivationStatus::Cancelled {
                observed = Some(current);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        observed.expect("Objective A Activation should commit a cancelled terminal fact")
    };
    assert_eq!(cancelled_activation.id, activation.id);
    let execution_job = {
        let mut observed = None;
        for _ in 0..50 {
            let current = runtime
                .inner
                .store
                .get_execution_job(&execution_job.id)
                .await
                .unwrap()
                .unwrap();
            if current.status == crate::memory::ExecutionJobStatus::Cancelled {
                observed = Some(current);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        observed.expect("Objective cancellation should persist physical Job intent")
    };
    assert!(execution_job.cancel_requested_at.is_some());
    assert_eq!(
        execution_job.status,
        crate::memory::ExecutionJobStatus::Cancelled
    );
    assert!(execution_job.side_effect_started_at.is_none());
    let cancellation_event = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: execution_job.result_event_id.clone(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(cancellation_event.len(), 1);
    assert_eq!(cancellation_event[0].payload["tool_status"], "cancelled");
    assert_eq!(cancellation_event[0].payload["executed"], false);
    assert_eq!(
        runtime
            .get_objective("objective-scoped-a")
            .await
            .unwrap()
            .unwrap()
            .status,
        ObjectiveStatus::Paused
    );
    assert!(
        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            client.objective_b_cancelled.notified(),
        )
        .await
        .is_err(),
        "pausing Objective A must not cancel concurrent sibling Objective B"
    );
    assert!(runtime
        .get_objective("objective-scoped-b")
        .await
        .unwrap()
        .unwrap()
        .active_evaluation_id
        .is_some());

    client.release_dialogue.notify_one();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "dialogue-still-alive");
    let objective_b = runtime
        .get_objective("objective-scoped-b")
        .await
        .unwrap()
        .unwrap();
    let objective_b_evaluation_id = objective_b
        .active_evaluation_id
        .clone()
        .expect("Objective B should still own its exact Evaluation before cancellation");
    runtime
        .cancel_objective(
            &objective_b.id,
            objective_b.revision,
            "结束 Objective B 验收",
        )
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client.objective_b_cancelled.notified(),
    )
    .await
    .expect("Objective B should receive its own scoped cancellation");
    for _ in 0..50 {
        if runtime
            .inner
            .objective_supervisor
            .evaluations()
            .activation_ids_for_evaluation("objective-scoped-b", &objective_b_evaluation_id)
            .is_empty()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(runtime
        .inner
        .objective_supervisor
        .evaluations()
        .activation_ids_for_evaluation("objective-scoped-b", &objective_b_evaluation_id)
        .is_empty());

    // A continuation persisted or delivered after the control commit must
    // be rejected against durable Objective state, even after the local
    // cancellation tombstone has been cleaned with the original Activation.
    let stale_event = Event::new(
        "objective-scoped-b-stale-continuation".to_string(),
        "Runtime-Test".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            (
                "context_id".to_string(),
                json!(runtime.identity().context_id),
            ),
            ("session_id".to_string(), json!(session.id())),
            ("objective_id".to_string(), json!(objective_b.id)),
            (
                "objective_evaluation_id".to_string(),
                json!(objective_b_evaluation_id),
            ),
            ("runtime_force_evaluation".to_string(), json!(true)),
            ("tool_name".to_string(), json!("objective_supervisor")),
            ("tool_status".to_string(), json!("success")),
            (
                "text".to_string(),
                json!("stale Objective continuation after cancellation"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    runtime.publish(stale_event).await.unwrap();
    let stale_audit = {
        let mut observed = None;
        for _ in 0..100 {
            let current = runtime
                .inner
                .store
                .query(QueryFilter {
                    event_id: Some(
                        "objective_event_rejected_objective-scoped-b-stale-continuation"
                            .to_string(),
                    ),
                    ..Default::default()
                })
                .await
                .unwrap();
            if let Some(current) = current.into_iter().next() {
                observed = Some(current);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        observed
            .expect("late Objective continuation must be durably audited before materialization")
    };
    assert_eq!(
        stale_audit.payload["reason"],
        "stale_objective_evaluation_or_generation"
    );
    assert!(runtime
        .inner
        .store
        .get_thread_by_root("objective-scoped-b-stale-continuation")
        .await
        .unwrap()
        .is_none());
    assert!(runtime
        .inner
        .store
        .list_context_thread_activations(runtime.identity().context_id.as_str(), true)
        .await
        .unwrap()
        .iter()
        .all(|activation| activation.trigger_event_id != "objective-scoped-b-stale-continuation"));
    assert!(runtime
        .inner
        .store
        .list_context_thread_signals(runtime.identity().context_id.as_str(), None)
        .await
        .unwrap()
        .iter()
        .all(|signal| signal.event_id != "objective-scoped-b-stale-continuation"));
    assert_eq!(client.objective_b_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn blocked_objective_keeps_final_reply_routing_then_releases_its_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ObjectiveBlockedClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-objective-blocked".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Objective blocked test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-blocked".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-objective-blocked".to_string(),
            delivery_session_id: "session-objective-blocked".to_string(),
            parent_objective_id: None,
            source_event_id: "runtime-test-blocked-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "验证真实阻塞会交付说明并停止自动续跑".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("objective-needs-user-decision")
    );
    assert_eq!(
        reply
            .payload
            .get("objective_id")
            .and_then(|value| value.as_str()),
        Some("objective-blocked")
    );
    let objective = objective_after_evaluation_release(&runtime, "objective-blocked").await;
    assert_eq!(objective.status, ObjectiveStatus::Blocked);
    assert!(objective.active_evaluation_id.is_none());
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn active_objective_survives_more_than_one_hundred_model_evaluations() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    // Keep the production lease. A process/SQLite stall longer than a
    // three-second lease correctly reclaims an Evaluation before its next
    // model call, so lease claims are not then a model-evaluation count.
    // short_activation_chains_renew_one_ordinary_evaluation tests the
    // near-expiry admission branch without a machine-speed assumption.
    let client = Arc::new(ObjectiveLongRunClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-objective-long-run".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Objective long-run test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-long-run".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-objective-long-run".to_string(),
            delivery_session_id: "session-objective-long-run".to_string(),
            parent_objective_id: None,
            source_event_id: "runtime-test-long-run-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "持续求值超过一百次后再显式完成".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    // Over a hundred model evaluations, so this needs more headroom than a
    // wait for a single reply. The whole workspace runs many SQLite-heavy
    // tests concurrently; this timeout is a deadlock guard, not a latency
    // contract for one isolated Objective.
    let reply = tokio::time::timeout(std::time::Duration::from_secs(120), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("long-objective-complete")
    );
    let objective = objective_after_evaluation_release(&runtime, "objective-long-run").await;
    assert_eq!(objective.status, ObjectiveStatus::Completed);
    assert_eq!(objective.continuation_sequence, 101);
    assert_eq!(client.calls.load(Ordering::SeqCst), 102);
}

#[tokio::test]
async fn llm_can_create_one_idempotent_objective_and_current_evaluation_is_adopted() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    // White-box fixture asserts objective_create is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let client = Arc::new(ObjectiveAutonomousCreateClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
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
            id: "session-objective-autonomous".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Autonomous Objective test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    session
        .send(
            "请自主建立一个需要跨 Evaluation 完成的持久目标并完成它",
            "User-Test",
            Some("autonomous-objective-message".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("autonomous-objective-complete")
    );
    let objective_id = reply
        .payload
        .get("objective_id")
        .and_then(|value| value.as_str())
        .expect("final reply should retain autonomous Objective routing")
        .to_string();
    assert!(objective_id.starts_with("objective-auto-"));
    let objective = objective_after_evaluation_release(&runtime, &objective_id).await;
    assert_eq!(objective.status, ObjectiveStatus::Completed);
    assert_eq!(objective.continuation_sequence, 2);
    assert_eq!(client.calls.load(Ordering::SeqCst), 5);

    let assistant_calls = runtime
        .query_events(QueryFilter {
            topic: Some("chat/assistant_call".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .filter(|event| {
            event
                .payload
                .get("objective_id")
                .and_then(|value| value.as_str())
                == Some(objective_id.as_str())
        })
        .collect::<Vec<_>>();
    let completion_call = assistant_calls
        .iter()
        .find(|event| {
            event
                .payload
                .get("tool_calls")
                .and_then(|value| value.as_array())
                .is_some_and(|calls| {
                    calls.iter().any(|call| {
                        call.pointer("/function/name")
                            .and_then(|value| value.as_str())
                            == Some("objective_update")
                    })
                })
        })
        .expect("completed control call should be durable");
    let final_call = assistant_calls
        .iter()
        .find(|event| {
            event.payload.get("phase").and_then(|value| value.as_str())
                == Some("objective-finalization")
        })
        .expect("final report should have its own durable call boundary");
    assert!(final_call.id.ends_with("_final"));
    assert_eq!(
        completion_call
            .payload
            .get("activation_id")
            .and_then(|value| value.as_str()),
        final_call
            .payload
            .get("activation_id")
            .and_then(|value| value.as_str()),
        "completion decision and final report must stay in one Activation"
    );
    let completion_outputs = runtime
        .query_events(QueryFilter {
            topic: Some("chat/tool_output".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(completion_outputs.iter().any(|event| {
        event
            .payload
            .get("tool_name")
            .and_then(|value| value.as_str())
            == Some("objective_update")
            && event
                .payload
                .get("wake_policy")
                .and_then(|value| value.as_str())
                == Some("none")
            && event
                .payload
                .get("activation_id")
                .and_then(|value| value.as_str())
                == completion_call
                    .payload
                    .get("activation_id")
                    .and_then(|value| value.as_str())
    }));

    let matching = runtime
        .list_context_objectives(&runtime.identity().context_id, true)
        .await
        .unwrap()
        .into_iter()
        .filter(|objective| {
            objective.stated_objective == "自主创建并完成一个跨 Evaluation 的持久目标"
        })
        .collect::<Vec<_>>();
    assert_eq!(matching.len(), 1, "重复 objective_create 必须幂等");

    let autonomous_requests = runtime
        .query_events(QueryFilter {
            topic: Some("objective/autonomous_requested".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(autonomous_requests.len(), 1);
    assert_eq!(
        autonomous_requests[0]
            .payload
            .get("requested_objective_id")
            .and_then(|value| value.as_str()),
        Some(objective_id.as_str())
    );

    let snapshot = runtime
        .scheduler_snapshot(
            &runtime.identity().context_id,
            SchedulerQuery {
                include_terminal: true,
                limit: 200,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let goal = snapshot
        .objectives
        .iter()
        .find(|value| value.objective.id == objective_id)
        .unwrap();
    let source = goal
        .source
        .as_ref()
        .expect("autonomous creation must resolve its original authenticated input");
    assert_eq!(source.event_id, autonomous_requests[0].id);
    assert_eq!(source.session_id, session.id());
    assert_eq!(source.context_id, runtime.identity().context_id);
    assert_eq!(
        source.activation_id.as_deref(),
        autonomous_requests[0].payload["attempt_id"].as_str()
    );
    let original = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("chat/user_message".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(source.root_turn_id, original[0].id);
    assert_ne!(source.root_turn_id, source.event_id);

    let primary = snapshot
        .threads
        .iter()
        .find(|value| {
            value.thread.supervision.supervisor_id.as_deref() == Some(objective_id.as_str())
                && value.thread.supervision.origin_evaluation_id.is_none()
        })
        .expect("Goal has its actual primary Execution Thread");
    assert_eq!(
        primary.source.as_ref().unwrap().root_turn_id,
        original[0].id
    );
    let timeline = runtime
        .query_session_timeline(session.id(), None, 100)
        .await
        .unwrap();
    let final_entry = timeline
        .iter()
        .find(|entry| entry.event.id == reply.id)
        .expect("Goal final reply stays in its Runtime timeline");
    assert_eq!(final_entry.root_turn_id, primary.thread.root_turn_id);
    assert!(
        final_entry.root_event.is_none(),
        "a synthetic execution root is not a fabricated input Event"
    );
    assert_eq!(final_entry.input_event.as_ref().unwrap().id, original[0].id);
    assert_eq!(
        runtime
            .session_root_input(session.id(), &primary.thread.root_turn_id)
            .await
            .unwrap()
            .as_ref()
            .map(|input| input.id.as_str()),
        Some(original[0].id.as_str())
    );
    assert!(runtime
        .session_root_input(session.id(), "unknown-root")
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        runtime
            .session_timeline_entry(session.id(), &final_entry.entry_id)
            .await
            .unwrap()
            .as_ref(),
        Some(final_entry)
    );
    for mutation in ["principal_id", "context_id", "session_id", "thread_id"] {
        let mut foreign = reply.clone();
        foreign.payload.insert(mutation.into(), json!("foreign"));
        assert!(
            runtime
                .session_event_input(session.id(), &foreign)
                .await
                .unwrap()
                .is_none(),
            "{mutation} cannot attribute Goal output to the Human input"
        );
    }
    let progress = Event::new(
        "goal-timeline-progress".into(),
        "Agent-Morphz".into(),
        "agent_call".into(),
        "chat/progress".into(),
        serde_json::from_value(json!({
            "context_id": runtime.identity().context_id,
            "session_id": session.id(),
            "root_turn_id": primary.thread.root_turn_id,
            "thread_id": primary.thread.id,
            "text": "actual Goal progress"
        }))
        .unwrap(),
    );
    runtime.publish(progress.clone()).await.unwrap();
    let progress_entry = runtime
        .session_timeline_entry(session.id(), &progress.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        progress_entry.input_event.as_ref().unwrap().id,
        original[0].id
    );
    assert_eq!(progress_entry.display_kind, "progress");
    // Restore the same durable ownership without starting another model
    // Evaluation, replaying input, or relying on the current history page.
    let restored = MorphzRuntime::builder(AppConfig::default(), client.clone())
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    assert_eq!(
        restored
            .session_timeline_entry(session.id(), &final_entry.entry_id)
            .await
            .unwrap()
            .as_ref(),
        Some(final_entry)
    );
    let mut children = Vec::new();
    for label in ["D", "E", "F"] {
        let root = format!("scheduled-source-child-{label}");
        let child = runtime
            .inner
            .store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: crate::memory::stable_thread_id(&root),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: session.id().into(),
                initiating_principal_id: objective.initiating_principal_id.clone(),
                root_turn_id: root,
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::objective(
                    &objective_id,
                    "source-child-evaluation",
                    objective.generation,
                    Some(primary.thread.id.clone()),
                ),
            })
            .await
            .unwrap();
        let detail = runtime
            .thread_detail(&child.context_id, &child.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            detail.snapshot.source.as_ref().unwrap().root_turn_id,
            original[0].id
        );
        assert_ne!(detail.snapshot.thread.root_turn_id, original[0].id);
        children.push(child);
    }
    // Provenance does not depend on the Goal or its creating/parent Thread
    // fitting into the selected activity history page.
    let bounded = runtime
        .scheduler_snapshot(
            &runtime.identity().context_id,
            SchedulerQuery {
                include_terminal: false,
                limit: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(bounded.threads.len(), 1);
    assert_eq!(
        bounded.threads[0].source.as_ref().unwrap().root_turn_id,
        original[0].id
    );
    for mutation in ["principal", "session", "context", "missing-parent", "cycle"] {
        let mut child = children[0].clone();
        match mutation {
            "principal" => child.initiating_principal_id = Some("foreign".into()),
            "session" => child.session_id = "foreign-session".into(),
            "context" => child.context_id = "foreign-context".into(),
            "missing-parent" => child.supervision.parent_thread_id = Some("missing-thread".into()),
            "cycle" => child.supervision.parent_thread_id = Some(child.id.clone()),
            _ => unreachable!(),
        }
        assert!(
            runtime
                .scheduler_thread_sources(&runtime.identity().context_id, &[child])
                .await
                .unwrap()
                .is_empty(),
            "{mutation} cannot invent input provenance"
        );
    }

    let continuations = runtime
        .query_events(QueryFilter {
            session_id: Some("session-objective-autonomous".to_string()),
            topic: Some("chat/tool_output".to_string()),
            top_k: Some(100),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .filter(|event| {
            event
                .payload
                .get("tool_name")
                .and_then(|value| value.as_str())
                == Some("objective_supervisor")
        })
        .count();
    assert_eq!(
        continuations, 1,
        "创建时应收编当前 Evaluation，只在第一次 reply 后续跑一次"
    );
}

#[tokio::test]
async fn one_activation_can_create_multiple_objectives_that_start_concurrently() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.orchestrator.activation_admission.max_in_flight = 8;
    // White-box fixture asserts objective_create is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let client = Arc::new(MultipleObjectiveAutonomousCreateClient {
        calls: AtomicU64::new(0),
        objective_phases: std::sync::Mutex::new(std::collections::HashMap::new()),
        both_objectives_started: tokio::sync::Barrier::new(2),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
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
            id: "session-multiple-objectives".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Multiple concurrent Objectives".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    session
        .send(
            "请在本次 Activation 中创建两个需要同时推进的持久目标",
            "User-Test",
            Some("multiple-objectives-message".to_string()),
        )
        .await
        .unwrap();

    let mut delivered = std::collections::HashMap::new();
    while delivered.len() < 2 {
        let reply = match tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
            .await
        {
            Ok(Some(reply)) => reply,
            outcome => {
                let objectives = runtime
                    .list_context_objectives(&runtime.identity().context_id, true)
                    .await
                    .unwrap();
                let phases = client.objective_phases.lock().unwrap().clone();
                let events = runtime
                    .query_events(QueryFilter {
                        session_id: Some(session.id().to_string()),
                        top_k: Some(100),
                        ..Default::default()
                    })
                    .await
                    .unwrap();
                panic!(
                    "same-Session sibling Objectives should both finish without queuing: outcome={outcome:?} calls={} phases={phases:?} objectives={objectives:?} events={events:?}",
                    client.calls.load(Ordering::SeqCst)
                );
            }
        };
        assert_eq!(reply.payload["session_id"], session.id());
        let objective_id = reply.payload["objective_id"]
            .as_str()
            .expect("reply must retain its Objective route")
            .to_string();
        delivered.insert(
            objective_id,
            reply.payload["text"].as_str().unwrap().to_string(),
        );
    }
    assert_eq!(delivered.len(), 2);
    for (objective_id, text) in &delivered {
        assert_eq!(text, &format!("{objective_id}-complete"));
        let objective = objective_after_evaluation_release(&runtime, objective_id).await;
        assert_eq!(objective.status, ObjectiveStatus::Completed);
        assert_eq!(objective.coordinator_session_id, session.id());
    }
    assert_eq!(client.calls.load(Ordering::SeqCst), 5);
    assert!(client
        .objective_phases
        .lock()
        .unwrap()
        .values()
        .all(|phase| *phase == 2));

    let create_receipts = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().to_string()),
            topic: Some("chat/tool_output".to_string()),
            top_k: Some(100),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .filter(|event| event.payload["tool_name"] == "objective_create")
        .map(|event| {
            let receipt: serde_json::Value =
                serde_json::from_str(event.payload["text"].as_str().unwrap()).unwrap();
            receipt["activation_adoption"].as_str().unwrap().to_owned()
        })
        .collect::<Vec<_>>();
    assert_eq!(create_receipts.len(), 2);
    assert!(create_receipts
        .iter()
        .any(|kind| kind == "current-activation"));
    assert!(create_receipts
        .iter()
        .any(|kind| kind == "independent-continuation"));
}

#[tokio::test]
async fn abandoned_execution_jobs_reconcile_after_startup_without_replaying_unsafe_work() {
    use crate::memory::{ExecutionJobMutation, ExecutionRetrySafety, NewExecutionJob};
    use sqlx::{sqlite::SqliteConnectOptions, Connection as _, SqliteConnection};
    use tracing_subscriber::prelude::*;

    #[derive(Default)]
    struct RecoveryRetry {
        armed: AtomicBool,
        observed: tokio::sync::Notify,
    }

    struct ObserveRecoveryRetry(Arc<RecoveryRetry>);
    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for ObserveRecoveryRetry {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _context: tracing_subscriber::layer::Context<'_, S>,
        ) {
            if !self.0.armed.load(Ordering::SeqCst) {
                return;
            }
            #[derive(Default)]
            struct RetryEvent {
                recovery_retry: bool,
                writer_busy: bool,
            }
            impl tracing::field::Visit for RetryEvent {
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    if field.name() == "error" {
                        self.writer_busy = format!("{value:?}").contains("database is locked");
                    }
                }

                fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                    if field.name() == "event_code" {
                        self.recovery_retry =
                            value == "runtime.execution_jobs.abandoned_owner_recovery_failed";
                    }
                }
            }
            let mut retry = RetryEvent::default();
            event.record(&mut retry);
            if retry.recovery_retry && retry.writer_busy {
                self.0.observed.notify_one();
            }
        }
    }

    let retry = Arc::new(RecoveryRetry::default());
    let _subscriber = tracing::subscriber::set_default(
        tracing_subscriber::registry().with(ObserveRecoveryRetry(retry.clone())),
    );
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.edge_execution.reconcile_interval = crate::config::HumanDuration::from_secs(1);
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let mut writer = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(database.path())
            .busy_timeout(std::time::Duration::from_secs(5)),
    )
    .await
    .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-periodic-job-recovery".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Periodic recovery".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let store = &runtime.inner.store;
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-periodic-job-recovery".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-periodic-job-recovery".into(),
            initiating_principal_id: None,
            root_turn_id: "root-periodic-job-recovery".into(),
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation-periodic-job-recovery".into(),
            agent_id: thread.agent_id.clone(),
            context_id: thread.context_id.clone(),
            session_id: thread.session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: thread.root_turn_id.clone(),
            trigger_sequence: 1,
            trigger_kind: "chat/tool_output".into(),
            parent_activation_id: None,
            root_turn_id: thread.root_turn_id.clone(),
        })
        .await
        .unwrap();
    // Seed only AFTER start(): these Jobs cannot be repaired by startup recovery.
    // A healthy owner is never touched, unsafe actions are closed as unknown,
    // and an unresolvable owner's lease must eventually be reconsidered.
    let cases = [
        (
            "dead-safe",
            format!("runtime:{}:dead:0", i32::MAX),
            ExecutionRetrySafety::Idempotent,
            90,
            ExecutionJobStatus::Queued,
        ),
        (
            "dead-unsafe",
            format!("runtime:{}:dead:0", i32::MAX),
            ExecutionRetrySafety::AtMostOnce,
            90,
            ExecutionJobStatus::Lost,
        ),
        (
            "live",
            format!("runtime:{}:live:0", std::process::id()),
            ExecutionRetrySafety::Idempotent,
            90,
            ExecutionJobStatus::Running,
        ),
        (
            "background",
            "background-worker:test".into(),
            ExecutionRetrySafety::ReconcileRequired,
            1,
            ExecutionJobStatus::Running,
        ),
        (
            "unknown-expiring",
            "runtime:unknown:0".into(),
            ExecutionRetrySafety::Idempotent,
            4,
            ExecutionJobStatus::Queued,
        ),
    ];
    for (id, owner, safety, seconds, _) in &cases {
        let job = store
            .create_execution_job(NewExecutionJob {
                id: (*id).into(),
                activation_id: activation.id.clone(),
                thread_id: thread.id.clone(),
                agent_id: thread.agent_id.clone(),
                context_id: thread.context_id.clone(),
                session_id: thread.session_id.clone(),
                initiating_principal_id: None,
                target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.into(),
                tool_call_id: format!("call-{id}"),
                tool_name: "test/host".into(),
                request: json!({"_morphz_wake_thread": false}),
                retry_safety: *safety,
                requires_approval: false,
            })
            .await
            .unwrap();
        let lease = chrono::Utc::now() + chrono::Duration::seconds(*seconds);
        let token = format!("claim-{id}");
        let claimed = match store
            .claim_execution_job(id, job.revision, owner, &token, lease, None)
            .await
            .unwrap()
        {
            ExecutionJobMutation::Updated(job) => job,
            other => panic!("unexpected claim: {other:?}"),
        };
        assert!(matches!(
            store
                .heartbeat_execution_job(
                    id,
                    claimed.revision,
                    &token,
                    lease,
                    Some(chrono::Utc::now()),
                    None
                )
                .await
                .unwrap(),
            ExecutionJobMutation::Updated(_)
        ));
    }
    // The last job cannot be classified before its lease expires. Keep the
    // isolated WAL writer across that expiry and a full busy timeout, and
    // observe the retry from the actual background reconciler before release.
    let writer_lock = writer.begin_with("BEGIN IMMEDIATE").await.unwrap();
    retry.armed.store(true, Ordering::SeqCst);
    assert_eq!(
        store
            .get_execution_job("unknown-expiring")
            .await
            .unwrap()
            .unwrap()
            .status,
        ExecutionJobStatus::Running
    );
    tokio::time::timeout(
        std::time::Duration::from_secs(18),
        retry.observed.notified(),
    )
    .await
    .expect("periodic recovery must report a retry while the SQLite writer is held");
    writer_lock.rollback().await.unwrap();

    let mut remaining = Vec::new();
    let reconciled = tokio::time::timeout(std::time::Duration::from_secs(18), async {
        loop {
            remaining.clear();
            for (id, _, _, _, expected) in &cases {
                let status = store.get_execution_job(id).await.unwrap().unwrap().status;
                if status != *expected {
                    remaining.push((*id, status, *expected));
                }
            }
            if remaining.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await;
    assert!(
        reconciled.is_ok(),
        "periodic recovery must reconcile without restarting after the SQLite writer is released; (Job, actual, expected): {remaining:?}"
    );
    let lost = store
        .get_execution_job("dead-unsafe")
        .await
        .unwrap()
        .unwrap();
    let event_id = lost
        .result_event_id
        .expect("unknown result must be durable");
    assert_eq!(
        runtime
            .query_events(QueryFilter {
                event_id: Some(event_id),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    let safe = store.get_execution_job("dead-safe").await.unwrap().unwrap();
    assert!(
        !matches!(
            store
                .heartbeat_execution_job(
                    &safe.id,
                    safe.revision,
                    "claim-dead-safe",
                    chrono::Utc::now() + chrono::Duration::seconds(90),
                    None,
                    None
                )
                .await
                .unwrap(),
            ExecutionJobMutation::Updated(_)
        ),
        "old worker claim must remain fenced after requeue"
    );
}

#[tokio::test]
async fn objective_wait_is_event_driven_and_the_matching_task_event_resumes_it_once() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ObjectiveWaitingClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-objective-wait".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Objective wait test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let wait_thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-objective-wait-task".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-objective-wait".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-objective-wait-task".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let wait_activation = runtime
        .inner
        .store
        .ensure_thread_activation(crate::memory::NewThreadActivation {
            id: "activation-objective-wait-task".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-objective-wait".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "trigger-objective-wait-task".to_string(),
            trigger_sequence: 1,
            trigger_kind: "chat/tool_output".to_string(),
            parent_activation_id: None,
            root_turn_id: wait_thread.root_turn_id.clone(),
        })
        .await
        .unwrap();
    let wait_job = runtime
        .inner
        .store
        .create_execution_job(crate::memory::NewExecutionJob {
            id: "task-wait-42".to_string(),
            activation_id: wait_activation.id,
            thread_id: wait_thread.id,
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-objective-wait".to_string(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: "call-objective-wait-task".to_string(),
            tool_name: "exec/background".to_string(),
            request: json!({"kind":"background_exec","command":"test fixture"}),
            retry_safety: crate::memory::ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    let wait_job = match runtime
        .inner
        .store
        .claim_execution_job(
            &wait_job.id,
            wait_job.revision,
            "objective-wait-test-worker",
            "objective-wait-test-claim",
            chrono::Utc::now() + chrono::Duration::minutes(5),
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ExecutionJobMutation::Updated(job) => job,
        mutation => panic!("unexpected wait job claim: {mutation:?}"),
    };
    let mut no_reply = runtime.subscribe("chat/no_reply", 8);
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-wait".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-objective-wait".to_string(),
            delivery_session_id: "session-objective-wait".to_string(),
            parent_objective_id: None,
            source_event_id: "runtime-wait-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "等待后台任务后完成".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), no_reply.recv())
        .await
        .unwrap()
        .unwrap();
    let mut waiting = runtime
        .get_objective("objective-wait")
        .await
        .unwrap()
        .unwrap();
    for _ in 0..50 {
        if waiting.active_evaluation_id.is_none() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        waiting = runtime
            .get_objective("objective-wait")
            .await
            .unwrap()
            .unwrap();
    }
    assert_eq!(
        waiting.wait_condition,
        Some(ObjectiveWaitCondition::ToolTask {
            task_id: "task-wait-42".to_string()
        })
    );
    assert!(waiting.active_evaluation_id.is_none());
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);

    let terminal_event_id = "task-wait-42-completed";
    let terminal = runtime
        .inner
        .store
        .finish_execution_job(
            &wait_job.id,
            wait_job.revision,
            Some("objective-wait-test-claim"),
            crate::memory::ExecutionJobTerminal {
                status: ExecutionJobStatus::Succeeded,
                result_event_id: Some(terminal_event_id.to_string()),
                result_refs: Vec::new(),
                error: None,
                exit_code: Some(0),
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        terminal,
        crate::memory::ExecutionJobMutation::Updated(_)
    ));
    runtime
        .publish(Event::new(
            terminal_event_id.to_string(),
            "System-TaskMonitor".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            vec![
                (
                    "context_id".to_string(),
                    json!(runtime.identity().context_id),
                ),
                ("session_id".to_string(), json!("session-objective-wait")),
                ("task_id".to_string(), json!("task-wait-42")),
                ("task_status".to_string(), json!("succeeded")),
                ("tool_name".to_string(), json!("exec/background")),
                ("text".to_string(), json!("background task succeeded")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("wait-objective-complete")
    );
    let objective = runtime
        .get_objective("objective-wait")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(objective.status, ObjectiveStatus::Completed);
    assert_eq!(client.calls.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn runtime_restart_recovers_an_expired_objective_evaluation_lease_once() {
    let database = TempSqliteDb::new().unwrap();
    let database_path = database.path().to_string_lossy().into_owned();
    let store = SqliteStore::new(&database_path).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "default-agent".to_string(),
                title: "Recovery Agent".to_string(),
                root_context_id: "context-default".to_string(),
            },
            NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "default-agent".to_string(),
                title: "Recovery Context".to_string(),
            },
            NewSession {
                id: "session-objective-recover".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Recovery Session".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-recover".to_string(),
            agent_id: "default-agent".to_string(),
            context_id: "context-default".to_string(),
            coordinator_session_id: "session-objective-recover".to_string(),
            delivery_session_id: "session-objective-recover".to_string(),
            parent_objective_id: None,
            source_event_id: "recovery-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "验证 Runtime 重启恢复".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let stale = store
        .claim_objective_evaluation(
            "objective-recover",
            1,
            "evaluation-from-dead-process",
            chrono::Utc::now() - chrono::Duration::seconds(1),
        )
        .await
        .unwrap();
    assert!(matches!(stale, ObjectiveMutation::Updated(_)));
    drop(store);

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ObjectiveRecoveryClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(&database_path)
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("recovered-objective-complete")
    );
    let recovered = runtime
        .get_objective("objective-recover")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, ObjectiveStatus::Completed);
    assert_eq!(recovered.continuation_sequence, 2);
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    assert!(runtime
        .query_events(QueryFilter {
            topic: Some("objective/recovered".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .iter()
        .any(|event| {
            event
                .payload
                .get("objective_id")
                .and_then(|value| value.as_str())
                == Some("objective-recover")
        }));
}

fn anthropic_fixture_block(index: usize, block: Value) -> [Value; 2] {
    [
        json!({"type":"content_block_start","index":index,"content_block":block}),
        json!({"type":"content_block_stop","index":index}),
    ]
}

fn anthropic_fixture_stream(
    blocks: impl IntoIterator<Item = Value>,
    stop: &str,
) -> axum::response::Response {
    let body = blocks.into_iter().chain([
        json!({"type":"message_delta","delta":{"stop_reason":stop},"usage":{"output_tokens":20}}),
        json!({"type":"message_stop"}),
    ]).map(|event| format!("data: {event}\n\n")).collect::<String>();
    axum::response::Response::builder()
        .header("content-type", "text/event-stream")
        .body(axum::body::Body::from(body))
        .unwrap()
}

async fn anthropic_fixture_provider(
    config: &mut AppConfig,
    strategy: Option<crate::config::PromptCacheStrategy>,
    respond: impl Fn(usize, &Value) -> axum::response::Response + Send + Sync + 'static,
) -> (
    Arc<dyn Client>,
    Arc<std::sync::Mutex<Vec<Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured = requests.clone();
    let respond = Arc::new(respond);
    let app = axum::Router::new().route(
        "/messages",
        axum::routing::post(move |axum::Json(packet): axum::Json<Value>| {
            let captured = captured.clone();
            let respond = respond.clone();
            async move {
                let index = {
                    let mut requests = captured.lock().unwrap();
                    let index = requests.len();
                    requests.push(packet.clone());
                    index
                };
                respond(index, &packet)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    config.llm.model = "fixture-claude".into();
    config.llm.provider = Some("fixture-claude-api".into());
    config.orchestrator.reasoning_continuation_safety_limit = Some(4);
    config.providers.insert(
        "fixture-claude-api".into(),
        ProviderConfig {
            protocol: crate::config::ModelProtocol::AnthropicMessages,
            base_url: format!("http://{address}"),
            models: strategy
                .into_iter()
                .map(|prompt_cache_strategy| {
                    (
                        config.llm.model.clone(),
                        ProviderModelConfig {
                            prompt_cache_strategy,
                            ..Default::default()
                        },
                    )
                })
                .collect(),
            ..Default::default()
        },
    );
    let (client, _) = crate::provider::build_configured_client(config, None, None).unwrap();
    (client, requests, server)
}

#[tokio::test]
async fn runtime_anthropic_tool_roundtrip_preserves_text_signature_and_zero_args() {
    check_anthropic_tool_roundtrip(Some(crate::config::PromptCacheStrategy::Full)).await;
}

#[tokio::test]
async fn default_delta_keeps_anthropic_probe_receipt_with_cognitive_versions() {
    check_anthropic_tool_roundtrip(None).await;
}

async fn check_anthropic_tool_roundtrip(strategy: Option<crate::config::PromptCacheStrategy>) {
    use axum::response::IntoResponse as _;

    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    // White-box fixture asserts embedded_probe is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let blocks = json!([
        {"type":"thinking","thinking":"","signature":"roundtrip-signature"},
        {"type":"text","text":"Checking now."},
        {"type":"tool_use","id":"fixture-zero-args","name":"embedded_probe","input":{}}
    ]);
    let expected = blocks.clone();
    let (client, requests, server) = anthropic_fixture_provider(&mut config, strategy, move |index, request| {
        match index {
            0 if request["tools"].as_array().unwrap().iter().any(|tool| tool["name"] == "embedded_probe") => {
                anthropic_fixture_stream(
                    anthropic_fixture_block(0, blocks[0].clone()).into_iter()
                        .chain(anthropic_fixture_block(1, blocks[1].clone()))
                        .chain([
                            json!({"type":"content_block_start","index":2,"content_block":blocks[2]}),
                            json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":""}}),
                            json!({"type":"content_block_stop","index":2}),
                        ]),
                    "tool_use",
                )
            }
            1 => anthropic_fixture_stream(anthropic_fixture_block(0, json!({"type":"text","text":"Fixture tool loop complete."})), "end_turn"),
            _ => (axum::http::StatusCode::BAD_REQUEST, "unexpected model call").into_response(),
        }
    }).await;
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .extra_tool(Arc::new(EmbeddedProbeTool))
        .build()
        .await
        .unwrap();
    let session_id = "native-anthropic-work-fixture";
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: session_id.into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Native Anthropic tool fixture".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    session
        .send(
            "Use the fixture tool once.",
            "User-Test",
            Some("native-anthropic-fixture-message".into()),
        )
        .await
        .unwrap();
    let received = tokio::time::timeout(std::time::Duration::from_secs(12), replies.recv()).await;
    let packets = requests.lock().unwrap();
    assert_eq!(
        packets.len(),
        2,
        "expected one work call and one provider continuation: {received:?}"
    );
    let messages = packets[1]["messages"].as_array().unwrap();
    if strategy.is_none() {
        let wire = serde_json::to_string(messages).unwrap();
        assert!(wire.contains("(context-delta "));
        assert!(wire.contains("fixture-zero-args"));
        assert!(wire.contains("Checking now."));
        assert!(wire.contains("embedded-probe-ok"));
    } else {
        let pair = messages
            .windows(2)
            .find(|pair| pair[0]["role"] == "assistant")
            .expect("native assistant/result pair");
        assert_eq!(pair[0]["content"], expected);
        assert_eq!(pair[1]["content"][0]["tool_use_id"], "fixture-zero-args");
        assert!(
            pair[1]["content"][0]["content"]
                .as_str()
                .unwrap()
                .contains("embedded-probe-ok"),
            "expected the actual work receipt"
        );
    }
    assert_eq!(
        received.unwrap().unwrap().payload["text"],
        "Fixture tool loop complete."
    );
    server.abort();
}

#[tokio::test]
async fn native_read_help_is_on_demand_in_provider_wire_and_creates_no_execution_job() {
    check_read_help_wire(Some(crate::config::PromptCacheStrategy::Full)).await;
}

#[tokio::test]
async fn default_delta_keeps_read_help_receipt_with_cognitive_versions() {
    check_read_help_wire(None).await;
}

async fn check_read_help_wire(strategy: Option<crate::config::PromptCacheStrategy>) {
    use axum::response::IntoResponse as _;

    let artifacts = tempfile::tempdir().unwrap();
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.orchestrator.session_posture.enabled = false;
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let args = r#"{"help":true}"#;
    let (client, requests, server) = anthropic_fixture_provider(&mut config, strategy, move |index, _| {
        match index {
            0 => anthropic_fixture_stream(
                [
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"fixture-read-help","name":"read","input":{}}}),
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":args}}),
                    json!({"type":"content_block_stop","index":0}),
                ],
                "tool_use",
            ),
            1 => anthropic_fixture_stream(
                anthropic_fixture_block(0, json!({"type":"text","text":"Read help received."})),
                "end_turn",
            ),
            _ => (axum::http::StatusCode::BAD_REQUEST, "unexpected model call").into_response(),
        }
    })
    .await;
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "native-read-help-fixture".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Native Read help".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let sent = session
        .send("How does Read work?", "User-Test", None)
        .await
        .unwrap();
    let received = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv()).await;
    server.abort();
    {
        let packets = requests.lock().unwrap();
        assert_eq!(
            packets.len(),
            2,
            "expected one help call and one reply: {received:?}"
        );
        let get_read = |packet: &Value| {
            packet["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "read")
                .unwrap()
                .clone()
        };
        let read = get_read(&packets[0]);
        assert_eq!(get_read(&packets[1]), read);
        assert_eq!(
            read["input_schema"]["properties"]["help"]["type"],
            "boolean"
        );
        assert!(read["description"].as_str().unwrap().contains(args));
        assert!(packets[0]["system"]
            .to_string()
            .contains("public URLs, Session attachments"));
        assert!(!packets[0].to_string().contains("at most 10 seconds"));
        let messages = packets[1]["messages"].as_array().unwrap();
        if strategy.is_none() {
            let wire = serde_json::to_string(messages).unwrap();
            assert!(wire.contains("(context-delta "));
            assert!(wire.contains("fixture-read-help"));
            assert!(wire.contains("at most 10 seconds"));
            assert!(wire.contains("pass next unchanged"));
        } else {
            let (call, outcome) = messages
                .windows(2)
                .find_map(|pair| {
                    let call = pair[0]["content"]
                        .as_array()?
                        .iter()
                        .find(|block| block["id"] == "fixture-read-help")?;
                    let outcome = pair[1]["content"]
                        .as_array()?
                        .iter()
                        .find(|block| block["tool_use_id"] == "fixture-read-help")?;
                    Some((call, outcome))
                })
                .expect("help receipt must follow its native tool call");
            assert_eq!(call["input"], json!({"help":true}));
            let output: Value = serde_json::from_str(outcome["content"].as_str().unwrap()).unwrap();
            assert_eq!(output["status"], "success");
            assert_eq!(output["truncated"], false);
            let usage = output["result"].as_str().unwrap();
            assert!(usage.contains("at most 10 seconds"));
            assert!(usage.contains("pass next unchanged"));
        }
    }
    assert_eq!(
        received.unwrap().unwrap().payload["text"],
        "Read help received."
    );
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&sent.event_id)
        .await
        .unwrap()
        .unwrap();
    assert!(thread.target_id.is_none(), "help must not bind a node");
    assert!(runtime
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            thread_id: Some(thread.id),
            include_terminal: true,
            limit: Some(4),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn native_search_uses_one_host_job_with_no_local_workspace_target() {
    use crate::tool::resource_search::{
        SearchError, SearchHit, SearchSource, SearchSourceReply, SearchSourceRequest, SearchStatus,
    };
    use axum::response::IntoResponse as _;

    #[derive(Default)]
    struct PublicSource(
        std::sync::Mutex<Vec<(crate::tool::ToolExecutionJobContext, SearchSourceRequest)>>,
    );
    #[async_trait::async_trait]
    impl SearchSource for PublicSource {
        fn namespace(&self) -> &str {
            "host:public-fixture"
        }
        async fn search(
            &self,
            route: &crate::tool::ToolExecutionJobContext,
            request: SearchSourceRequest,
        ) -> Result<SearchSourceReply, SearchError> {
            self.0.lock().unwrap().push((route.clone(), request));
            Ok(SearchSourceReply {
                protocol: 1,
                source: self.namespace().into(),
                status: SearchStatus::Ok,
                hits: vec![SearchHit {
                    title: "Public document".into(),
                    url: "https://example.org/official".into(),
                    snippet: "Short preview".into(),
                }],
                retry_after_seconds: None,
            })
        }
    }

    let database = TempSqliteDb::new().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.orchestrator.session_posture.enabled = false;
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.network = true;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let query = "公共文档";
    let (client, requests, server) = anthropic_fixture_provider(&mut config, None, move |index, _| {
        let (id, args) = match index {
            0 => ("search-help", json!({"help":true})),
            1 => ("search-web", json!({"source":"host:public-fixture","query":query})),
            2 => return anthropic_fixture_stream(
                anthropic_fixture_block(0, json!({"type":"text","text":"Search complete."})),
                "end_turn",
            ),
            _ => return (axum::http::StatusCode::BAD_REQUEST, "unexpected model call").into_response(),
        };
        anthropic_fixture_stream([
            json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":id,"name":"search","input":{}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":args.to_string()}}),
            json!({"type":"content_block_stop","index":0}),
        ],"tool_use")
    }).await;
    let source = Arc::new(PublicSource::default());
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .search_source(source.clone())
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "native-search-fixture".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Native Search".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let sent = session
        .send("Find the public document.", "User-Test", None)
        .await
        .unwrap();
    let received = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv()).await;
    server.abort();
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&sent.event_id)
        .await
        .unwrap()
        .unwrap();
    assert!(
        thread.target_id.is_none(),
        "source search must not bind the workspace thread"
    );
    let jobs = runtime
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            thread_id: Some(thread.id),
            include_terminal: true,
            limit: Some(4),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        jobs.len(),
        1,
        "help is inline and search is a single Job: {received:?}"
    );
    assert_eq!(jobs[0].tool_name, "search");
    assert_eq!(
        jobs[0].target_id,
        crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
    );
    assert_eq!(
        jobs[0].status,
        crate::memory::ExecutionJobStatus::Succeeded,
        "{:?}",
        jobs[0].error
    );
    assert_eq!(
        jobs[0].retry_safety,
        crate::memory::ExecutionRetrySafety::AtMostOnce
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    // Enabled public sources are projected into the search tool definition on
    // request 0 while the search result itself is not present yet.
    assert!(requests[0].to_string().contains("host:public-fixture"));
    assert!(!requests[0]
        .to_string()
        .contains("https://example.org/official"));
    assert!(requests[1].to_string().contains("host:public-fixture"));
    assert!(requests[2]
        .to_string()
        .contains("https://example.org/official"));
    let calls = source.0.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0.parent_job_id, jobs[0].id);
    assert_eq!(calls[0].1.query, query);
    assert_eq!(calls[0].1.limit, 5);
    assert_eq!(
        received.unwrap().unwrap().payload["text"],
        "Search complete."
    );
}

#[tokio::test]
async fn runtime_anthropic_output_limit_continues_without_executing_partial_tool() {
    use axum::response::IntoResponse as _;

    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let (client, requests, server) = anthropic_fixture_provider(&mut config, None, |index, _| {
        match index {
            0 => anthropic_fixture_stream(
                anthropic_fixture_block(0, json!({"type":"thinking","thinking":"","signature":"first-boundary"})).into_iter()
                    .chain(anthropic_fixture_block(1, json!({"type":"text","text":"Saved prefix. "})))
                    .chain([
                        json!({"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"incomplete-call","name":"embedded_probe","input":{}}}),
                        json!({"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"partial\":"}}),
                        json!({"type":"content_block_stop","index":2}),
                    ]),
                "max_tokens",
            ),
            // A second, thinking-only physical boundary verifies that
            // rebuilding the suffix does not rewrite the first retry.
            1 => anthropic_fixture_stream(anthropic_fixture_block(0, json!({"type":"thinking","thinking":"","signature":"second-boundary"})), "end_turn"),
            2 => anthropic_fixture_stream(anthropic_fixture_block(0, json!({"type":"text","text":"Completed."})), "end_turn"),
            _ => (axum::http::StatusCode::BAD_REQUEST, "unexpected model call").into_response(),
        }
    }).await;
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .extra_tool(Arc::new(EmbeddedProbeTool))
        .build()
        .await
        .unwrap();
    let session_id = "native-anthropic-truncated-fixture";
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: session_id.into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Native Anthropic truncation fixture".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    session
        .send(
            "Finish the fixture reply.",
            "User-Test",
            Some("native-anthropic-limit-message".into()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(12), replies.recv()).await;
    {
        let packets = requests.lock().unwrap();
        assert_eq!(
            packets.len(),
            3,
            "expected two continuations and one final reply: {reply:?}"
        );
        let second = packets[1]["messages"].as_array().unwrap();
        let third = packets[2]["messages"].as_array().unwrap();
        assert!(
            third.starts_with(second),
            "second continuation must retain the exact first continuation's prefix"
        );
        assert_eq!(
            second[second.len() - 2]["content"],
            json!([
                {"type":"thinking","thinking":"","signature":"first-boundary"},
                {"type":"text","text":"Saved prefix. "}
            ])
        );
        assert_eq!(
            third[third.len() - 2]["content"],
            json!([
                {"type":"thinking","thinking":"","signature":"second-boundary"}
            ])
        );
        assert!(packets[1..]
            .iter()
            .all(|packet| !packet.to_string().contains("incomplete-call")));
    }
    assert_eq!(
        reply.unwrap().unwrap().payload["text"],
        "Saved prefix. Completed."
    );
    let checkpoints = runtime
        .query_events(QueryFilter {
            session_id: Some(session_id.into()),
            topic: Some("runtime/reasoning_continuation".into()),
            latest_k: Some(3),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(checkpoints.len(), 2);
    assert_eq!(
        checkpoints[0].payload["provider_boundary_kind"],
        "output_limit"
    );
    assert_eq!(
        checkpoints[1].payload["provider_boundary_kind"],
        "empty_response"
    );
    let tool_outputs = runtime
        .query_events(QueryFilter {
            session_id: Some(session_id.into()),
            topic: Some("chat/tool_output".into()),
            latest_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(tool_outputs.is_empty());
    server.abort();
}

#[tokio::test]
async fn runtime_restart_repairs_completion_receipt_and_finishes_original_activation() {
    let database = TempSqliteDb::new().unwrap();
    let database_path = database.path().to_string_lossy().into_owned();
    let store = SqliteStore::new(&database_path).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "default-agent".to_string(),
                title: "Completion Recovery Agent".to_string(),
                root_context_id: "context-default".to_string(),
            },
            NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "default-agent".to_string(),
                title: "Completion Recovery Context".to_string(),
            },
            NewSession {
                id: "session-completion-recover".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Completion Recovery Session".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-completion-recover".to_string(),
            agent_id: "default-agent".to_string(),
            context_id: "context-default".to_string(),
            coordinator_session_id: "session-completion-recover".to_string(),
            delivery_session_id: "session-completion-recover".to_string(),
            parent_objective_id: None,
            source_event_id: "completion-recovery-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "恢复已准备但尚未交付的完成决定".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let root_turn_id =
        crate::memory::objective_primary_execution_root_id("objective-completion-recover", 1);
    let continuation = Event::new(
        "completion-recovery-continuation".to_string(),
        "ObjectiveSupervisor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!("context-default")),
            (
                "session_id".to_string(),
                json!("session-completion-recover"),
            ),
            (
                "objective_id".to_string(),
                json!("objective-completion-recover"),
            ),
            (
                "objective_evaluation_id".to_string(),
                json!("completion-recovery-evaluation"),
            ),
            ("root_turn_id".to_string(), json!(root_turn_id)),
        ]),
    );
    let thread = NewThread {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: crate::memory::stable_thread_id(&root_turn_id),
        agent_id: "default-agent".to_string(),
        context_id: "context-default".to_string(),
        session_id: "session-completion-recover".to_string(),
        initiating_principal_id: None,
        root_turn_id: root_turn_id.clone(),
        kind: ThreadKind::Execution,
        executor_kind: "self".to_string(),
        executor_id: None,
        target_id: None,
        supervision: ThreadSupervision::objective_primary_execution(
            "objective-completion-recover",
            1,
        ),
    };
    assert!(matches!(
        store
            .claim_objective_evaluation_with_signal(
                "objective-completion-recover",
                1,
                "completion-recovery-evaluation",
                chrono::Utc::now() + chrono::Duration::minutes(1),
                &continuation,
                &thread,
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));
    let signal = store
        .list_context_thread_signals("context-default", Some(ThreadSignalStatus::Pending))
        .await
        .unwrap()
        .into_iter()
        .find(|signal| signal.event_id == continuation.id)
        .unwrap();
    let trigger_sequence = signal.sequence;
    let activation = store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: signal.id,
                thread_id: signal.thread_id,
                thread_generation: signal.thread_generation,
                event_id: signal.event_id,
                principal_id: signal.principal_id,
                sequence: signal.sequence,
                kind: signal.kind,
                parent_activation_id: signal.parent_activation_id,
            },
            NewThreadActivation {
                id: "completion-recovery-activation".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                session_id: "session-completion-recover".to_string(),
                initiating_principal_id: None,
                trigger_event_id: continuation.id.clone(),
                trigger_sequence,
                trigger_kind: continuation.topic.clone(),
                parent_activation_id: None,
                root_turn_id: root_turn_id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let activation = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("dead-runtime"),
            Some(chrono::Utc::now() + chrono::Duration::milliseconds(1)),
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(activation) => activation,
        mutation => panic!("unexpected Activation mutation: {mutation:?}"),
    };
    let completion_call_id = "completion-recovery-call";
    let completion_input = json!({
        "objective_id": "objective-completion-recover",
        "base_revision": 2,
        "status": "completed",
        "reason": "完成条件与证据均已审计",
        "evidence_refs": []
    });
    let signed_blocks = vec![
        json!({"type":"thinking","thinking":"","signature":"persisted-objective-signature"}),
        json!({"type":"tool_use","id":completion_call_id,"name":"objective_update","input":completion_input}),
    ];
    store
        .append(Event::new(
            format!("call_{}", activation.id),
            "Agent-Morphz".to_string(),
            crate::event::TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!("context-default")),
                (
                    "session_id".to_string(),
                    json!("session-completion-recover"),
                ),
                ("attempt_id".to_string(), json!(activation.id)),
                ("activation_id".to_string(), json!(activation.id)),
                ("thread_id".to_string(), json!(thread.id)),
                ("root_turn_id".to_string(), json!(root_turn_id)),
                ("phase".to_string(), json!("work")),
                ("text".to_string(), json!("")),
                (
                    "provider_continuation".into(),
                    json!(crate::llm::ProviderContinuation::AnthropicMessages {
                        blocks: signed_blocks.clone()
                    }),
                ),
                (
                    "tool_calls".to_string(),
                    json!([{
                        "id": completion_call_id,
                        "type": "function",
                        "function": {
                            "name": "objective_update",
                            "arguments": completion_input.to_string()
                        }
                    }]),
                ),
            ]),
        ))
        .await
        .unwrap();
    assert!(matches!(
        store
            .prepare_objective_completion(
                "objective-completion-recover",
                2,
                "completion-recovery-evaluation",
                &activation.id,
                "完成条件与证据均已审计",
                &[],
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    drop(store);

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let (client, requests, server) = anthropic_fixture_provider(&mut config, None, |_, _| {
        anthropic_fixture_stream(
            anthropic_fixture_block(
                0,
                json!({"type":"text","text":"recovered-completion-final-report"}),
            ),
            "end_turn",
        )
    })
    .await;
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(&database_path)
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(12), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(Value::as_str),
        Some("recovered-completion-final-report")
    );
    assert_eq!(
        runtime
            .get_objective("objective-completion-recover")
            .await
            .unwrap()
            .unwrap()
            .status,
        ObjectiveStatus::Completed
    );
    {
        let packets = requests.lock().unwrap();
        assert_eq!(
            packets.len(),
            1,
            "restart must not re-ask the completion decision"
        );
        let request = &packets[0];
        let messages = request["messages"].as_array().unwrap();
        let pair = messages
            .windows(2)
            .find(|pair| pair[0]["role"] == "assistant")
            .expect("recovered assistant/result pair");
        assert_eq!(pair[0]["content"], json!(signed_blocks));
        assert_eq!(pair[1]["content"][0]["tool_use_id"], completion_call_id);
        let receipt = pair[1]["content"][0]["content"].as_str().unwrap();
        assert!(receipt.contains("completion_prepared"));
        assert!(pair[1]["content"]
            .to_string()
            .contains("The Runtime persisted your Objective completion decision"));
        let tools = request["tools"].as_array().unwrap();
        assert!(["no_reply", "deliver_message", "objective_update"]
            .iter()
            .all(|name| tools
                .iter()
                .any(|tool| tool["name"].as_str() == Some(*name))));
    }
    let repaired = runtime
        .query_events(QueryFilter {
            event_id: Some(format!("output_{}_{}", activation.id, completion_call_id)),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(repaired.len(), 1);
    assert_eq!(repaired[0].payload.get("recovered"), Some(&json!(true)));
    server.abort();
}

#[tokio::test]
async fn shared_context_objectives_keep_two_session_evaluations_and_replies_isolated() {
    let database = TempSqliteDb::new().unwrap();
    let database_path = database.path().to_string_lossy().into_owned();
    let store = SqliteStore::new(&database_path).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "default-agent".to_string(),
                title: "Shared Objective Agent".to_string(),
                root_context_id: "context-default".to_string(),
            },
            NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "default-agent".to_string(),
                title: "Shared Objective Context".to_string(),
            },
            NewSession {
                id: "session-a".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Session A".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "session-b".to_string(),
            agent_id: "default-agent".to_string(),
            context_id: "context-default".to_string(),
            parent_session_id: None,
            title: "Session B".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (objective_id, session_id) in [("objective-a", "session-a"), ("objective-b", "session-b")] {
        store
            .create_objective(NewObjective {
                model_alias: None,
                reasoning_effort: None,
                id: objective_id.to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                coordinator_session_id: session_id.to_string(),
                delivery_session_id: session_id.to_string(),
                parent_objective_id: None,
                source_event_id: format!("source-{objective_id}"),
                initiating_principal_id: None,
                stated_objective: format!("完成 {session_id} 的独立目标"),
                token_budget: None,
            })
            .await
            .unwrap();
    }
    drop(store);

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(SharedContextObjectiveClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(&database_path)
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    let mut delivered = std::collections::HashMap::new();
    while delivered.len() < 2 {
        let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
            .await
            .unwrap()
            .unwrap();
        delivered.insert(
            reply
                .payload
                .get("session_id")
                .and_then(|value| value.as_str())
                .unwrap()
                .to_string(),
            (
                reply
                    .payload
                    .get("objective_id")
                    .and_then(|value| value.as_str())
                    .unwrap()
                    .to_string(),
                reply
                    .payload
                    .get("text")
                    .and_then(|value| value.as_str())
                    .unwrap()
                    .to_string(),
            ),
        );
    }
    assert_eq!(
        delivered.get("session-a"),
        Some(&("objective-a".to_string(), "session-a-complete".to_string()))
    );
    assert_eq!(
        delivered.get("session-b"),
        Some(&("objective-b".to_string(), "session-b-complete".to_string()))
    );
    for objective_id in ["objective-a", "objective-b"] {
        assert_eq!(
            runtime
                .get_objective(objective_id)
                .await
                .unwrap()
                .unwrap()
                .status,
            ObjectiveStatus::Completed
        );
    }
    assert_eq!(client.calls.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn persisted_objective_timer_wakes_after_restart_without_polling() {
    let database = TempSqliteDb::new().unwrap();
    let database_path = database.path().to_string_lossy().into_owned();
    let store = SqliteStore::new(&database_path).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "default-agent".to_string(),
                title: "Timer Agent".to_string(),
                root_context_id: "context-default".to_string(),
            },
            NewCognitiveContext {
                id: "context-default".to_string(),
                agent_id: "default-agent".to_string(),
                title: "Timer Context".to_string(),
            },
            NewSession {
                id: "session-objective-recover".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                parent_session_id: None,
                title: "Timer Session".to_string(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-recover".to_string(),
            agent_id: "default-agent".to_string(),
            context_id: "context-default".to_string(),
            coordinator_session_id: "session-objective-recover".to_string(),
            delivery_session_id: "session-objective-recover".to_string(),
            parent_objective_id: None,
            source_event_id: "timer-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "计时器到达后继续".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    // Keep the pre-deadline assertion deterministic under a fully parallel
    // workspace test run. Runtime construction can legitimately take more
    // than a second while hundreds of SQLite-backed tests are competing;
    // if the deadline expires before `start`, a correctly claimed timer
    // would look like a persistence failure. This test exercises restart
    // recovery, not sub-second timer precision.
    let deadline = chrono::Utc::now() + chrono::Duration::seconds(10);
    assert!(matches!(
        store
            .update_objective_state(
                "objective-recover",
                1,
                ObjectiveStatus::Active,
                Some(ObjectiveWaitCondition::Timer { deadline }),
                Some("等待计时器到期"),
                None,
            )
            .await
            .unwrap(),
        ObjectiveMutation::Updated(_)
    ));
    drop(store);

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(ObjectiveRecoveryClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(&database_path)
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    runtime.start().await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
    // Startup recovery first reconciles the durable dependency graph and
    // may briefly cancel the legacy display timer before rescheduling the
    // authoritative generation. Observe the settled pending timer rather
    // than racing that internal transition under a parallel test run.
    let wait_timer = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Some(timer) = runtime
                .inner
                .store
                .get_runtime_timer("objective-wait:objective-recover")
                .await
                .unwrap()
            {
                if timer.status == crate::memory::RuntimeTimerStatus::Pending {
                    break timer;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("recoverable timer wait must settle as pending before it fires");
    assert_eq!(
        wait_timer.kind,
        crate::memory::RuntimeTimerKind::ObjectiveWait
    );
    assert_eq!(
        wait_timer.status,
        crate::memory::RuntimeTimerStatus::Pending
    );
    let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("recovered-objective-complete")
    );
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    let objective = runtime
        .get_objective("objective-recover")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(objective.status, ObjectiveStatus::Completed);
    assert_eq!(
        runtime
            .inner
            .store
            .get_runtime_timer("objective-wait:objective-recover")
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::RuntimeTimerStatus::Fired
    );
    let timer_dependencies = runtime
        .inner
        .store
        .list_scheduler_dependencies(crate::scheduler::SchedulerDependencyFilter {
            owner_kind: Some(crate::scheduler::SchedulerDependencyOwnerKind::Objective),
            owner_id: Some("objective-recover".to_string()),
            dependency_kind: Some(crate::scheduler::SchedulerDependencyKind::Timer),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(timer_dependencies.len(), 1);
    assert_eq!(
        timer_dependencies[0].status,
        crate::scheduler::SchedulerDependencyStatus::Satisfied
    );
    assert!(timer_dependencies[0].satisfied_by_event_id.is_some());
}

#[tokio::test]
async fn inspect_session_context_uses_persisted_mount_before_first_message() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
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
        .ensure_context(NewCognitiveContext {
            id: "persisted-context".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Persisted".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "persisted-session".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: "persisted-context".to_string(),
            parent_session_id: None,
            title: "Persisted".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let view = runtime
        .inspect_session_context_view("persisted-session")
        .await
        .unwrap();
    assert_eq!(view.context_id, "persisted-context");
    assert!(runtime
        .inspect_session_context_view("unknown-session")
        .await
        .unwrap_err()
        .to_string()
        .contains("does not exist"));
}

#[tokio::test]
async fn cancelling_delegation_recursively_cancels_descendants() {
    exercise_tree_cancellation(false).await;
}

#[tokio::test]
async fn cancelling_attached_delegation_returns_only_to_its_original_parent() {
    exercise_tree_cancellation(true).await;
}

async fn exercise_tree_cancellation(attached: bool) {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    for context_id in ["cancel-child-context", "cancel-grand-context"] {
        runtime
            .create_context(NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                title: context_id.to_string(),
            })
            .await
            .unwrap();
    }
    for (session_id, context_id) in [
        ("cancel-root", runtime.identity().context_id.as_str()),
        ("cancel-child", "cancel-child-context"),
        ("cancel-grand", "cancel-grand-context"),
    ] {
        runtime
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    let root_id = if attached {
        "delegation_cancel"
    } else {
        "cancel-delegation-root"
    };
    if attached {
        let store = &runtime.inner.store;
        let parent = store
            .ensure_thread(NewThread {
                id: "return-owner".into(),
                root_turn_id: "return-root".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "cancel-root".into(),
                initiating_principal_id: None,
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                model_alias: None,
                reasoning_effort: None,
                response_annotations: crate::response_annotations::Protocol::Off,
                supervision: ThreadSupervision::runtime("test"),
            })
            .await
            .unwrap();
        let activation = store
            .ensure_thread_activation(NewThreadActivation {
                id: "return-activation".into(),
                root_turn_id: parent.root_turn_id.clone(),
                agent_id: parent.agent_id.clone(),
                context_id: parent.context_id.clone(),
                session_id: parent.session_id.clone(),
                initiating_principal_id: None,
                trigger_event_id: "return-trigger".into(),
                trigger_sequence: 1,
                trigger_kind: "chat/schedule_due".into(),
                parent_activation_id: None,
            })
            .await
            .unwrap();
        store.append(Event::new(
            "delegate_request_cancel".into(), "Parent-Agent".into(),
            crate::event::TYPE_AGENT_CALL.into(), "chat/delegate".into(),
            json!({
                "context_id":parent.context_id, "session_id":parent.session_id,
                "parent_context_id":parent.context_id, "parent_session_id":parent.session_id,
                "mode":"attached", "delegation_id":root_id,
                "thread_id":parent.id, "root_turn_id":parent.root_turn_id, "activation_id":activation.id
            }).as_object().unwrap().clone(),
        )).await.unwrap();
    }
    for delegation in [
        NewDelegation {
            id: root_id.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            parent_context_id: runtime.identity().context_id.clone(),
            parent_session_id: "cancel-root".to_string(),
            child_context_id: "cancel-child-context".to_string(),
            child_session_id: "cancel-child".to_string(),
            initiating_principal_id: None,
            task: "child".to_string(),
            success_when: None,
            context_scope: "mind_only".to_string(),
        },
        NewDelegation {
            id: "cancel-delegation-child".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            parent_context_id: "cancel-child-context".to_string(),
            parent_session_id: "cancel-child".to_string(),
            child_context_id: "cancel-grand-context".to_string(),
            child_session_id: "cancel-grand".to_string(),
            initiating_principal_id: None,
            task: "grand".to_string(),
            success_when: None,
            context_scope: "mind_only".to_string(),
        },
    ] {
        let id = delegation.id.clone();
        runtime.create_delegation(delegation).await.unwrap();
        runtime
            .update_delegation_status(&id, DelegationStatus::Running, None)
            .await
            .unwrap();
    }

    let cancelled = runtime.cancel_delegation_tree(root_id).await.unwrap();
    assert_eq!(cancelled.len(), 2);
    for id in [root_id, "cancel-delegation-child"] {
        assert_eq!(
            runtime.get_delegation(id).await.unwrap().unwrap().status,
            DelegationStatus::Cancelled
        );
    }
    let root = runtime.get_delegation(root_id).await.unwrap().unwrap();
    let receipt = root
        .result_event_id
        .expect("a cancelled root must retain its return Event");
    let receipts = runtime
        .query_events(QueryFilter {
            event_id: Some(receipt.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].payload["tool_status"], "cancelled");
    assert_eq!(receipts[0].payload["delegation_id"], root.id);
    if attached {
        assert_eq!(receipts[0].payload["thread_id"], "return-owner");
        assert_eq!(
            receipts[0].payload["parent_activation_id"],
            "return-activation"
        );
        assert!(runtime
            .inner
            .store
            .get_thread_by_root(&receipt)
            .await
            .unwrap()
            .is_none());
        let signal = runtime
            .inner
            .store
            .thread_signal_for_event(&root.parent_context_id, &receipt)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(signal.thread_id, "return-owner");
    }
    assert!(runtime
        .cancel_delegation_tree(&root.id)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        runtime
            .get_delegation(&root.id)
            .await
            .unwrap()
            .unwrap()
            .result_event_id
            .as_ref(),
        Some(&receipt)
    );
}

#[tokio::test]
async fn slow_runtime_subscriber_drops_only_model_drafts_and_preserves_durable_correction() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let mut events = runtime.subscribe("*", 1);

    let draft = |id: &str, text: &str| {
        Event::new(
            id.to_string(),
            "Model-Provider".to_string(),
            "runtime_ephemeral".to_string(),
            "runtime/model_stream".to_string(),
            vec![(
                "stream".to_string(),
                json!({"kind":"text_delta","text":text}),
            )]
            .into_iter()
            .collect(),
        )
    };
    runtime
        .inner
        .bus
        .publish_ephemeral(draft("draft-1", "first"))
        .await
        .unwrap();

    // Capacity is already exhausted. The next transient chunk must be
    // dropped immediately instead of making the synchronous wildcard
    // EventBus handler wait for this deliberately stalled observer.
    tokio::time::timeout(
        std::time::Duration::from_millis(100),
        runtime
            .inner
            .bus
            .publish_ephemeral(draft("draft-2", "second")),
    )
    .await
    .expect("a full draft queue must not backpressure the provider stream")
    .unwrap();

    // Durable facts keep their reliable await semantics. Once the stalled
    // observer consumes the old draft, the complete committed reply is
    // delivered and becomes the authoritative UI correction.
    let publish_runtime = runtime.clone();
    let durable = tokio::spawn(async move {
        publish_runtime
            .publish(Event::new(
                "durable-reply".to_string(),
                "Agent-Morphz".to_string(),
                "agent_call".to_string(),
                "chat/reply".to_string(),
                vec![("text".to_string(), json!("firstsecond"))]
                    .into_iter()
                    .collect(),
            ))
            .await
    });
    tokio::task::yield_now().await;
    assert!(!durable.is_finished());
    assert_eq!(events.recv().await.unwrap().id, "draft-1");
    durable.await.unwrap().unwrap();
    let correction = events.recv().await.unwrap();
    assert_eq!(correction.id, "durable-reply");
    assert_eq!(correction.topic, "chat/reply");
    assert_eq!(
        correction
            .payload
            .get("text")
            .and_then(serde_json::Value::as_str),
        Some("firstsecond")
    );
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn exact_model_stream_observation_preserves_publication_order_without_business_tasks() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    let text = r#"{"_annotations":{"business":true},"reply":"普通资料","annotations":7}"#;
    let mut stream = runtime.subscribe("runtime/model_stream", text.chars().count());
    for (index, character) in text.chars().enumerate() {
        runtime
            .inner
            .bus
            .publish_ephemeral(Event::new(
                format!("ordered-draft-{index}"),
                "Model-Provider".into(),
                "runtime_ephemeral".into(),
                "runtime/model_stream".into(),
                json!({"stream":{"kind":"text_delta","text":character.to_string()}})
                    .as_object()
                    .unwrap()
                    .clone(),
            ))
            .await
            .unwrap();
        // This is deliberately a current-thread test with no scheduler
        // yield. A spawned per-chunk handler cannot satisfy the contract.
        let observed = stream
            .try_recv()
            .expect("a model-stream observer is inline, not a queued business task");
        assert_eq!(observed.id, format!("ordered-draft-{index}"));
        assert_eq!(observed.payload["stream"]["text"], character.to_string());
    }
    runtime
        .inner
        .bus
        .publish_ephemeral(Event::new(
            "unrelated".into(),
            "Runtime".into(),
            "runtime_ephemeral".into(),
            "runtime/other".into(),
            Default::default(),
        ))
        .await
        .unwrap();
    assert!(
        stream.try_recv().is_err(),
        "an exact observer never acquires unrelated topics"
    );
    let mut bounded = runtime.subscribe("runtime/model_stream", 1);
    for index in 0..2 {
        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            runtime.inner.bus.publish_ephemeral(Event::new(
                format!("bounded-draft-{index}"),
                "Model-Provider".into(),
                "runtime_ephemeral".into(),
                "runtime/model_stream".into(),
                json!({"stream":{"kind":"text_delta","text":"draft"}})
                    .as_object()
                    .unwrap()
                    .clone(),
            )),
        )
        .await
        .expect("a full exact stream observer must not backpressure the provider")
        .unwrap();
    }
    assert_eq!(bounded.try_recv().unwrap().id, "bounded-draft-0");
    assert!(bounded.try_recv().is_err());
}

#[tokio::test]
async fn artifact_transfer_runtime_moves_local_bytes_and_is_idempotent() {
    let root = tempfile::tempdir().unwrap();
    let database_path = root.path().join("morphz.db");
    let source_path = root.path().join("source.bin");
    let destination_path = root.path().join("nested/destination.bin");
    let source_bytes = b"morphz-artifact-transfer\0binary\n";
    tokio::fs::write(&source_path, source_bytes).await.unwrap();

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.workspace_root = root.path().to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database_path.to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .create_session(NewSession {
            id: "session-artifact-transfer".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Artifact transfer".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let request = ArtifactTransferRequest {
        transfer_id: "transfer-local-idempotent".to_string(),
        source: crate::artifact::ArtifactLocation {
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            workspace_identity: None,
            path: source_path.to_string_lossy().into_owned(),
        },
        destination: crate::artifact::ArtifactLocation {
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            workspace_identity: None,
            path: destination_path.to_string_lossy().into_owned(),
        },
        overwrite: crate::artifact::ArtifactOverwritePolicy::Deny,
        expected_source_digest: None,
        media_type: Some("application/octet-stream".to_string()),
        origin: Some(crate::artifact::ArtifactOrigin {
            kind: crate::artifact::ArtifactOriginKind::User,
            principal_id: Some(runtime.identity().principal_id.clone()),
            session_id: Some(session.id.clone()),
            producer: Some("runtime-test".to_string()),
        }),
    };

    let first = runtime
        .submit_artifact_transfer(
            &runtime.identity().principal_id,
            &session.id,
            request.clone(),
        )
        .await
        .unwrap();
    let terminal = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let job = runtime
                .get_execution_job(&first.job.id)
                .await
                .unwrap()
                .unwrap();
            if job.status.is_terminal() {
                break job;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("local Artifact Transfer should reach a durable terminal state");
    assert_eq!(
        terminal.status,
        ExecutionJobStatus::Succeeded,
        "unexpected terminal Artifact Transfer Job: {terminal:#?}"
    );
    assert!(
        terminal.side_effect_started_at.is_some(),
        "the destination must not become visible before the durable publication boundary"
    );
    assert_eq!(
        tokio::fs::read(&destination_path).await.unwrap(),
        source_bytes
    );

    let output_event_id = format!("output_{}", first.job.id);
    let output = runtime
        .query_events(QueryFilter {
            event_id: Some(output_event_id),
            top_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(output.len(), 1);
    assert_eq!(
        output[0].payload.get("tool_status").and_then(Value::as_str),
        Some("success")
    );
    let progress = runtime
        .query_events(QueryFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            session_id: Some(session.id.clone()),
            topic: Some(ARTIFACT_TRANSFER_PROGRESS_TOPIC.to_string()),
            latest_k: Some(10),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        progress.iter().any(|event| {
            event.payload.get("job_id").and_then(Value::as_str) == Some(first.job.id.as_str())
                && event
                    .payload
                    .get("progress")
                    .and_then(|value| value.get("bytes_transferred"))
                    .and_then(Value::as_u64)
                    == Some(source_bytes.len() as u64)
        }),
        "even a short transfer must persist its final progress snapshot"
    );

    let original_routes =
        crate::execution_target::artifact_transfer_routes_from_job(&first.job).unwrap();
    let mut target = runtime
        .get_execution_target(&request.destination.target_id)
        .await
        .unwrap()
        .unwrap();
    for status in [
        ExecutionTargetStatus::Offline,
        ExecutionTargetStatus::Online,
    ] {
        target = match runtime
            .set_execution_target_status(&target.id, target.revision, status)
            .await
            .unwrap()
        {
            ExecutionTargetMutation::Updated(target) => target,
            outcome => panic!("the isolated Target status change must commit: {outcome:?}"),
        };
    }
    assert!(target.revision > original_routes.destination.target_revision);
    let published = tokio::fs::metadata(&destination_path)
        .await
        .unwrap()
        .modified()
        .unwrap();
    let replay = runtime
        .submit_artifact_transfer(
            &runtime.identity().principal_id,
            &session.id,
            request.clone(),
        )
        .await
        .unwrap();
    assert_eq!(replay.job.id, first.job.id);
    assert_eq!(replay.thread.id, first.thread.id);
    assert_eq!(replay.activation.id, first.activation.id);
    assert_eq!(replay.request_event_sequence, first.request_event_sequence);
    assert_eq!(replay.job.request, first.job.request);
    assert_eq!(
        crate::execution_target::artifact_transfer_routes_from_job(&replay.job).unwrap(),
        original_routes
    );
    assert_eq!(
        tokio::fs::metadata(&destination_path)
            .await
            .unwrap()
            .modified()
            .unwrap(),
        published
    );
    for changed in [
        ArtifactTransferRequest {
            media_type: Some("text/plain".into()),
            ..request.clone()
        },
        ArtifactTransferRequest {
            expected_source_digest: Some(format!("sha256:{}", "a".repeat(64))),
            ..request.clone()
        },
        ArtifactTransferRequest {
            destination: crate::artifact::ArtifactLocation {
                path: root
                    .path()
                    .join("different.bin")
                    .to_string_lossy()
                    .into_owned(),
                ..request.destination.clone()
            },
            ..request.clone()
        },
    ] {
        let error = runtime
            .submit_artifact_transfer(&runtime.identity().principal_id, &session.id, changed)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("因果键"), "{error}");
    }
    assert_eq!(
        runtime
            .get_execution_job(&first.job.id)
            .await
            .unwrap()
            .unwrap()
            .request,
        first.job.request
    );
    assert_eq!(
        tokio::fs::read(&destination_path).await.unwrap(),
        source_bytes
    );
    assert!(!root.path().join("different.bin").exists());
    assert!(runtime
        .submit_artifact_transfer("foreign-principal", &session.id, request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("is not a participant"));
    assert!(matches!(
        runtime
            .set_execution_target_status(
                &target.id,
                target.revision,
                ExecutionTargetStatus::Disabled,
            )
            .await
            .unwrap(),
        ExecutionTargetMutation::Updated(_)
    ));
    assert!(runtime
        .submit_artifact_transfer(&runtime.identity().principal_id, &session.id, request)
        .await
        .is_err());
    assert_eq!(
        runtime
            .list_execution_jobs(ExecutionJobFilter {
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn artifact_transfer_cancellation_drops_physical_work_and_closes_durable_lineage() {
    let root = tempfile::tempdir().unwrap();
    let database_path = root.path().join("morphz.db");
    let source_path = root.path().join("source.bin");
    let destination_path = root.path().join("destination.bin");
    tokio::fs::write(&source_path, b"cancel-me").await.unwrap();

    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.workspace_root = root.path().to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database_path.to_string_lossy())
        .build()
        .await
        .unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let dropped = Arc::new(AtomicBool::new(false));
    runtime
        .inner
        .execution_targets
        .register_artifact_transfer_backend(Arc::new(BlockingArtifactTransferBackend {
            entered: entered.clone(),
            dropped: dropped.clone(),
        }));
    runtime.start().await.unwrap();
    let session = runtime
        .create_session(NewSession {
            id: "session-artifact-cancel".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Artifact cancellation".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let submitted = runtime
        .submit_artifact_transfer(
            &runtime.identity().principal_id,
            &session.id,
            ArtifactTransferRequest {
                transfer_id: "transfer-cancel-before-publication".to_string(),
                source: crate::artifact::ArtifactLocation {
                    target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                    workspace_identity: None,
                    path: source_path.to_string_lossy().into_owned(),
                },
                destination: crate::artifact::ArtifactLocation {
                    target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                    workspace_identity: None,
                    path: destination_path.to_string_lossy().into_owned(),
                },
                overwrite: crate::artifact::ArtifactOverwritePolicy::Deny,
                expected_source_digest: None,
                media_type: Some("application/octet-stream".to_string()),
                origin: None,
            },
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), entered.notified())
        .await
        .expect("custom Artifact backend should start");
    let running = runtime
        .get_execution_job(&submitted.job.id)
        .await
        .unwrap()
        .unwrap();
    let cancelled = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        let mut expected = running.clone();
        loop {
            match runtime
                .request_execution_job_cancel(
                    &expected.id,
                    expected.revision,
                    Some("test cancellation"),
                )
                .await
                .unwrap()
            {
                JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => {
                    break job;
                }
                JobReceipt::Conflict { current, .. } => {
                    // The worker heartbeat is allowed to win the optimistic
                    // revision fence. Retry the operator command against the
                    // returned authoritative revision instead of pretending
                    // the stale cancellation was accepted.
                    expected = current;
                }
                JobReceipt::Rejected {
                    current, reason, ..
                } => panic!("Artifact Transfer cancellation was rejected: {reason}; {current:#?}"),
                JobReceipt::NotFound { .. } => {
                    panic!("Artifact Transfer disappeared before cancellation")
                }
            }
        }
    })
    .await
    .expect("Artifact Transfer cancellation CAS should converge");
    assert!(cancelled.cancel_requested_at.is_some());
    let terminal = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let current = runtime
                .get_execution_job(&running.id)
                .await
                .unwrap()
                .unwrap();
            if current.status.is_terminal() {
                break current;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    let terminal = match terminal {
        Ok(terminal) => terminal,
        Err(_) => {
            let current = runtime
                .get_execution_job(&running.id)
                .await
                .unwrap()
                .unwrap();
            panic!("cancelled Artifact Transfer should durably close: {current:#?}");
        }
    };
    assert_eq!(terminal.status, ExecutionJobStatus::Cancelled);
    assert!(terminal.cancel_requested_at.is_some());
    assert!(terminal.side_effect_started_at.is_none());
    assert!(dropped.load(Ordering::SeqCst));
    assert!(!tokio::fs::try_exists(&destination_path).await.unwrap());

    let (activation, thread) = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let activation = runtime
                .inner
                .store
                .get_thread_activation(&submitted.activation.id)
                .await
                .unwrap()
                .unwrap();
            let thread = runtime
                .inner
                .store
                .get_thread(&submitted.thread.id)
                .await
                .unwrap()
                .unwrap();
            if activation.status == ThreadActivationStatus::Cancelled
                && thread.lifecycle == ThreadLifecycle::Cancelled
            {
                break (activation, thread);
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("cancelled Artifact Transfer should close its scheduler lineage");
    assert_eq!(activation.status, ThreadActivationStatus::Cancelled);
    assert_eq!(thread.lifecycle, ThreadLifecycle::Cancelled);
    let event = runtime
        .query_events(QueryFilter {
            event_id: terminal.result_event_id.clone(),
            top_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(event.len(), 1);
    assert_eq!(event[0].topic, ARTIFACT_TRANSFER_CANCELLED_TOPIC);
    assert_eq!(event[0].payload["tool_status"], "cancelled");
}

#[tokio::test]
async fn artifact_transfer_startup_repair_closes_terminal_scheduler_projection() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .create_session(NewSession {
            id: "session-artifact-projection-recovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Artifact projection recovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let identity = artifact_transfer_execution_identity(
        &runtime.identity().principal_id,
        &session.id,
        "transfer-projection-recovery",
    );
    let request_event = Event::new(
        identity.event_id.clone(),
        "Runtime-ArtifactTransfer".to_string(),
        "runtime_control".to_string(),
        ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(session.context_id)),
            ("session_id".to_string(), json!(session.id)),
            ("thread_id".to_string(), json!(identity.thread_id)),
            ("activation_id".to_string(), json!(identity.activation_id)),
            ("job_id".to_string(), json!(identity.job_id)),
            ("tool_call_id".to_string(), json!(identity.tool_call_id)),
            ("tool_name".to_string(), json!(ARTIFACT_TRANSFER_TOOL_NAME)),
            ("wake_policy".to_string(), json!("none")),
        ]),
    );
    let seeded = runtime
        .inner
        .store
        .ensure_artifact_transfer_execution(NewArtifactTransferExecution {
            request_event,
            thread: NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: identity.thread_id.clone(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                root_turn_id: identity.event_id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: ARTIFACT_TRANSFER_EXECUTOR_KIND.to_string(),
                executor_id: Some(identity.job_id.clone()),
                target_id: Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()),
                supervision: ThreadSupervision::runtime("artifact-transfer-ingress"),
            },
            activation: NewThreadActivation {
                id: identity.activation_id.clone(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                trigger_event_id: identity.event_id.clone(),
                trigger_sequence: 0,
                trigger_kind: ARTIFACT_TRANSFER_REQUEST_TOPIC.to_string(),
                parent_activation_id: None,
                root_turn_id: identity.event_id.clone(),
            },
            job: crate::memory::NewExecutionJob {
                id: identity.job_id.clone(),
                activation_id: identity.activation_id.clone(),
                thread_id: identity.thread_id.clone(),
                agent_id: session.agent_id.clone(),
                context_id: session.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                tool_call_id: identity.tool_call_id.clone(),
                tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                request: json!({"_morphz_wake_thread": false}),
                retry_safety: crate::memory::ExecutionRetrySafety::ReconcileRequired,
                requires_approval: false,
            },
        })
        .await
        .unwrap();
    let claimed = match runtime
        .inner
        .store
        .claim_execution_job(
            &seeded.job.id,
            seeded.job.revision,
            "projection-recovery-worker",
            "projection-recovery-claim",
            chrono::Utc::now() + chrono::Duration::minutes(1),
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ExecutionJobMutation::Updated(job) => job,
        mutation => panic!("unexpected Artifact Transfer claim: {mutation:?}"),
    };
    let result_event = Event::new(
        format!("output_{}", claimed.id),
        "Runtime-ArtifactTransfer".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        ARTIFACT_TRANSFER_FAILED_TOPIC.to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(claimed.context_id)),
            ("session_id".to_string(), json!(claimed.session_id)),
            ("thread_id".to_string(), json!(claimed.thread_id)),
            ("activation_id".to_string(), json!(claimed.activation_id)),
            ("job_id".to_string(), json!(claimed.id)),
            ("tool_call_id".to_string(), json!(claimed.tool_call_id)),
            ("tool_name".to_string(), json!(claimed.tool_name)),
            ("tool_status".to_string(), json!("lost")),
            ("text".to_string(), json!("transfer outcome is unknown")),
            ("wake_policy".to_string(), json!("none")),
        ]),
    );
    let receipt = runtime
        .inner
        .execution_jobs
        .finish_with_event(
            &claimed.id,
            claimed.revision,
            Some("projection-recovery-claim"),
            JobOutcome::Lost {
                result_event_id: Some(result_event.id.clone()),
                reason: "transfer outcome is unknown".to_string(),
            },
            &result_event,
            false,
        )
        .await
        .unwrap();
    assert!(matches!(receipt, JobReceipt::Applied { .. }));

    assert_eq!(
        runtime
            .reconcile_artifact_transfer_scheduler_projections()
            .await
            .unwrap(),
        1
    );
    let activation = runtime
        .inner
        .store
        .get_thread_activation(&identity.activation_id)
        .await
        .unwrap()
        .unwrap();
    let thread = runtime
        .inner
        .store
        .get_thread(&identity.thread_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activation.status, ThreadActivationStatus::Failed);
    assert_eq!(thread.lifecycle, ThreadLifecycle::Failed);
    assert!(activation.revision > seeded.activation.revision);
    assert_eq!(thread.result_event_id, Some(result_event.id));
}
