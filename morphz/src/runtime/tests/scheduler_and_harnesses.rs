use super::*;

#[tokio::test]
async fn durable_turn_reply_waiter_bypasses_business_saturation_and_fences_root() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.orchestrator.event_bus.max_in_flight = 1;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();

    let blocker_started = Arc::new(tokio::sync::Notify::new());
    let blocker_release = Arc::new(tokio::sync::Notify::new());
    let started = Arc::clone(&blocker_started);
    let release = Arc::clone(&blocker_release);
    runtime.inner.bus.subscribe(
        "runtime/test_reply_blocker".to_string(),
        Arc::new(move |_event| {
            let started = Arc::clone(&started);
            let release = Arc::clone(&release);
            Box::pin(async move {
                started.notify_one();
                release.notified().await;
                Ok(())
            })
        }),
    );
    runtime
        .publish(Event::new(
            "reply-blocker".to_string(),
            "Runtime-Test".to_string(),
            "runtime_control".to_string(),
            "runtime/test_reply_blocker".to_string(),
            serde_json::Map::new(),
        ))
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        blocker_started.notified(),
    )
    .await
    .expect("the only asynchronous business permit should be occupied");

    let stale_reply = Event::new(
        "reply-stale-root".to_string(),
        "Agent-Test".to_string(),
        "agent_call".to_string(),
        "chat/reply".to_string(),
        vec![
            ("context_id".to_string(), json!("context-reply-wait")),
            ("session_id".to_string(), json!("session-reply-wait")),
            ("root_turn_id".to_string(), json!("root-stale")),
            ("text".to_string(), json!("stale")),
        ]
        .into_iter()
        .collect(),
    );
    runtime.publish(stale_reply).await.unwrap();

    let wait_runtime = runtime.clone();
    let waiter = tokio::spawn(async move {
        wait_runtime
            .wait_for_turn_reply(
                "session-reply-wait",
                "root-target",
                std::time::Duration::from_secs(2),
            )
            .await
    });
    // Let the waiter install its synchronous observation boundary and
    // finish the durable preflight before the target commit.
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    let target_reply = Event::new(
        "reply-target-root".to_string(),
        "Agent-Test".to_string(),
        "agent_call".to_string(),
        "chat/reply".to_string(),
        vec![
            ("context_id".to_string(), json!("context-reply-wait")),
            ("session_id".to_string(), json!("session-reply-wait")),
            ("root_turn_id".to_string(), json!("root-target")),
            ("text".to_string(), json!("target")),
        ]
        .into_iter()
        .collect(),
    );
    tokio::time::timeout(
        std::time::Duration::from_millis(250),
        runtime.publish(target_reply),
    )
    .await
    .expect("a reply observer must not queue behind business admission")
    .unwrap();

    let reply = waiter.await.unwrap().unwrap();
    assert_eq!(reply.id, "reply-target-root");
    assert_eq!(reply.payload["text"], "target");
    blocker_release.notify_waiters();
}

#[tokio::test]
async fn runtime_builder_handles_message_event_and_context_through_one_api() {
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
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-runtime".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Runtime test".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    let receipt = session
        .send("hello", "User-Test", Some("client-runtime".to_string()))
        .await
        .unwrap();
    assert!(!receipt.duplicate);
    let reply = tokio::time::timeout(std::time::Duration::from_secs(2), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("runtime-ok")
    );
    assert_eq!(
        session.record().await.unwrap().unwrap().id,
        "session-runtime"
    );
    assert!(session.inspect_context().await.is_ok());
}

#[tokio::test]
async fn context_db_runtime_completes_a_real_dialogue_turn() {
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
    let session = runtime
        .ensure_session(NewSession {
            id: "session-context-db-runtime-e2e".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "ContextDB Runtime E2E".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    let receipt = session
        .send(
            "exercise the ContextDB runtime path",
            "User-Test",
            Some("client-context-db-runtime-e2e".to_string()),
        )
        .await
        .unwrap();
    assert!(!receipt.duplicate);
    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    assert!(session.inspect_context().await.is_ok());
    let trajectory = crate::trajectory::AgentTrajectoryExporter::export(
        &runtime,
        crate::trajectory::TrajectoryExportRequest {
            context_id: runtime.identity().context_id.clone(),
            max_events: 1_000,
            profiles: vec!["AT-Core".to_string()],
            include_payloads: true,
            include_user_content: true,
            ..crate::trajectory::TrajectoryExportRequest::default()
        },
    )
    .await
    .unwrap();
    assert!(trajectory
        .nodes
        .iter()
        .any(|node| node.source_event_id == receipt.event_id));
    assert!(trajectory.verify().valid);

    let verifier = sqlx::SqlitePool::connect(database.path().to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM contextdb_contexts WHERE context_id = ?",
        )
        .bind(&runtime.identity().context_id)
        .fetch_one(&verifier)
        .await
        .unwrap(),
        1
    );
    assert!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM contextdb_nodes WHERE context_id = ?",)
            .bind(&runtime.identity().context_id)
            .fetch_one(&verifier)
            .await
            .unwrap()
            >= 9
    );
}

#[tokio::test]
async fn context_db_model_learning_survives_restart_and_remains_recallable() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let observed_committed_context = Arc::new(AtomicBool::new(false));
    let runtime = MorphzRuntime::builder(
        config.clone(),
        Arc::new(ContextDbLearningClient {
            calls: AtomicU64::new(0),
            observed_committed_context: Arc::clone(&observed_committed_context),
        }),
    )
    .database_path(database.path().to_string_lossy())
    .tool_policy(RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    })
    .build()
    .await
    .unwrap();
    runtime.start().await.unwrap();
    let session_id = "session-context-db-learning-e2e";
    let session = runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "ContextDB Learning E2E".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .append(Event::new(
            "contextdb-learning-evidence".to_string(),
            "Tool-Fixture".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            serde_json::json!({
                "agent_id": runtime.identity().agent_id,
                "context_id": runtime.identity().context_id,
                "session_id": session_id,
                "text": "CONTEXTDB-LEARNING-EVIDENCE verified durable fact"
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();

    let mut replies = runtime.subscribe("chat/reply", 8);
    let receipt = session
        .send(
            "learn the supplied evidence and retain the result",
            "User-Test",
            Some("client-context-db-learning-e2e".to_string()),
        )
        .await
        .unwrap();
    assert!(!receipt.duplicate);
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "learning-committed");
    assert!(observed_committed_context.load(Ordering::SeqCst));

    let view = session.inspect_context_view().await.unwrap();
    assert_eq!(view.state.version, 1);
    let learned = view
        .state
        .frames
        .iter()
        .find(|frame| frame.id == "learned")
        .expect("the derived learned Frame must be resident");
    assert!(learned.body.contains("(fact verified)"));
    assert!(learned.body.contains("(confidence high)"));
    assert_eq!(
        learned.sources,
        vec!["contextdb-learning-evidence".to_string()]
    );
    let scratch = view
        .state
        .frames
        .iter()
        .find(|frame| frame.id == "scratch")
        .expect("the created and revised Frame must be resident");
    assert!(scratch.body.contains("(hypothesis revised)"));
    assert!(!scratch.body.contains("(hypothesis initial)"));
    assert!(view.state.retired.contains("contextdb-learning-evidence"));
    assert!(view
        .observations
        .iter()
        .all(|observation| observation.id != "contextdb-learning-evidence"));

    let trajectory = crate::trajectory::AgentTrajectoryExporter::export(
        &runtime,
        crate::trajectory::TrajectoryExportRequest {
            context_id: runtime.identity().context_id.clone(),
            max_events: 1_000,
            profiles: vec!["AT-Core".to_string()],
            include_payloads: true,
            include_user_content: true,
            ..crate::trajectory::TrajectoryExportRequest::default()
        },
    )
    .await
    .unwrap();
    assert!(trajectory
        .nodes
        .iter()
        .any(|node| node.kind == "state_transaction"));
    assert!(trajectory.verify().valid);

    drop(replies);
    drop(session);
    drop(runtime);

    let recovered = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let recovered_view = recovered
        .context_encoding(&recovered.identity().context_id, session_id)
        .await
        .unwrap();
    assert_eq!(recovered_view.state, view.state);
    recovered
        .rebuild_recall_index(&recovered.identity().context_id)
        .await
        .unwrap();
    let recalled = recovered
        .search_recall(crate::orchestrator::context::RecallSearchRequest {
            context_id: recovered.identity().context_id.clone(),
            query: "CONTEXTDB-LEARNING-EVIDENCE".to_string(),
            start_time: None,
            end_time: None,
            limit: 10,
            cursor: None,
            view_manifest: Some(
                crate::orchestrator::context::ContextViewManifest::from_view(
                    &recovered_view,
                    std::iter::empty(),
                ),
            ),
        })
        .await
        .unwrap();
    let evidence = recalled
        .matches
        .iter()
        .find(|entry| entry.document_id == "contextdb-learning-evidence")
        .expect("the retired source evidence must remain recallable after restart");
    assert!(evidence.retired);
}

#[tokio::test]
async fn scheduler_snapshot_joins_the_durable_causal_chain_and_controls() {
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
    runtime
        .ensure_agent(NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Scheduler snapshot agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Scheduler snapshot context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-scheduler-snapshot".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Scheduler snapshot".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let objective = runtime
        .inner
        .store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-scheduler-snapshot".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            coordinator_session_id: "session-scheduler-snapshot".to_string(),
            delivery_session_id: "session-scheduler-snapshot".to_string(),
            parent_objective_id: None,
            source_event_id: "source-scheduler-snapshot".to_string(),
            initiating_principal_id: None,
            stated_objective: "验证统一 SchedulerSnapshot".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let dependency_id = crate::scheduler::stable_scheduler_dependency_id(
        crate::scheduler::SchedulerDependencyOwnerKind::Objective,
        &objective.id,
        objective.generation,
        crate::scheduler::SchedulerDependencyKind::Resource,
        "snapshot-fixture",
        1,
    );
    runtime
        .inner
        .store
        .register_scheduler_dependency(crate::scheduler::NewSchedulerDependency {
            id: dependency_id.clone(),
            owner_kind: crate::scheduler::SchedulerDependencyOwnerKind::Objective,
            owner_id: objective.id.clone(),
            owner_generation: objective.generation,
            dependency_kind: crate::scheduler::SchedulerDependencyKind::Resource,
            dependency_id: "snapshot-fixture".to_string(),
            dependency_generation: 1,
            required: true,
            metadata: json!({"fixture": true}),
        })
        .await
        .unwrap();

    let root_turn_id = "root-scheduler-snapshot";
    let thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-scheduler-snapshot".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-scheduler-snapshot".to_string(),
            initiating_principal_id: None,
            root_turn_id: root_turn_id.to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let signal_event = Event::new(
        "event-scheduler-snapshot".to_string(),
        "User-Test".to_string(),
        "user_message".to_string(),
        "chat/user_message".to_string(),
        json!({
            "context_id": runtime.identity().context_id,
            "session_id": "session-scheduler-snapshot",
            "text": "run a protected command",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime
        .inner
        .store
        .append(signal_event.clone())
        .await
        .unwrap();
    let trigger_sequence = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(signal_event.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let activation = runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-scheduler-snapshot".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: signal_event.id.clone(),
                principal_id: None,
                sequence: trigger_sequence,
                kind: signal_event.topic.clone(),
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-scheduler-snapshot".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-scheduler-snapshot".to_string(),
                initiating_principal_id: None,
                trigger_event_id: signal_event.id,
                trigger_sequence,
                trigger_kind: "chat/user_message".to_string(),
                parent_activation_id: None,
                root_turn_id: root_turn_id.to_string(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let job = runtime
        .inner
        .store
        .create_execution_job(crate::memory::NewExecutionJob {
            id: "job-scheduler-snapshot".to_string(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-scheduler-snapshot".to_string(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: "call-scheduler-snapshot".to_string(),
            tool_name: "exec".to_string(),
            request: json!({"command": "cargo test", "TEST_LARGE_REQUEST_BODY": "x".repeat(2 * 1024 * 1024)}),
            retry_safety: crate::memory::ExecutionRetrySafety::AtMostOnce,
            requires_approval: true,
        })
        .await
        .unwrap();
    let action = json!({"kind": "shell", "command": "cargo test"});
    let requested = json!({"network": true});
    let identity = crate::approval_authority::stable_approval_identity(
        &job.id,
        &action,
        &requested,
        "permission-profile-v1",
    )
    .unwrap();
    runtime
        .inner
        .store
        .ensure_approval_request(crate::memory::NewApprovalRequest {
            id: identity.approval_id.clone(),
            job_id: job.id.clone(),
            request_digest: identity.request_digest,
            policy_digest: identity.policy_digest,
            action,
            requested,
            justification: "network access is required".to_string(),
            pending_status: crate::memory::ApprovalStatus::PendingHuman,
        })
        .await
        .unwrap();
    let schedule = runtime
        .inner
        .store
        .ensure_schedule(crate::memory::NewSchedule {
            reasoning_effort: None,
            id: "schedule-scheduler-snapshot".to_string(),
            thread_id: thread.id.clone(),
            source_turn_id: root_turn_id.to_string(),
            intent: "retry after the dependency is ready".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::minutes(5)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .append(Event::new(
            "attempt-state-scheduler-snapshot".to_string(),
            "Runtime-Orchestrator".to_string(),
            "runtime_control".to_string(),
            "runtime/model_attempt_state".to_string(),
            [
                (
                    "context_id".to_string(),
                    json!(runtime.identity().context_id),
                ),
                (
                    "session_id".to_string(),
                    json!("session-scheduler-snapshot"),
                ),
                ("thread_id".to_string(), json!(thread.id.clone())),
                ("activation_id".to_string(), json!(activation.id.clone())),
                (
                    "attempt_id".to_string(),
                    json!("attempt-scheduler-snapshot"),
                ),
                ("state".to_string(), json!("running")),
                ("terminal".to_string(), json!(false)),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();

    let thread_dependency_id = "dependency-scheduler-snapshot-thread-resource";
    for (id, generation, required) in [
        (thread_dependency_id, thread.generation, true),
        (
            "dependency-scheduler-snapshot-other-generation",
            thread.generation + 1,
            true,
        ),
        (
            "dependency-scheduler-snapshot-optional",
            thread.generation,
            false,
        ),
    ] {
        runtime
            .inner
            .store
            .register_scheduler_dependency(crate::scheduler::NewSchedulerDependency {
                id: id.to_string(),
                owner_kind: crate::scheduler::SchedulerDependencyOwnerKind::Thread,
                owner_id: thread.id.clone(),
                owner_generation: generation,
                dependency_kind: crate::scheduler::SchedulerDependencyKind::Resource,
                dependency_id: format!("model-route:{id}"),
                dependency_generation: 1,
                required,
                metadata: json!({"fixture": true}),
            })
            .await
            .unwrap();
    }
    let snapshot = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_terminal: true,
                limit: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let causal_thread = snapshot
        .threads
        .iter()
        .find(|item| item.thread.id == thread.id)
        .unwrap();
    let projected_dependencies = causal_thread.dependencies.as_ref().unwrap();
    assert_eq!(projected_dependencies.len(), 1);
    assert_eq!(projected_dependencies[0].id, thread_dependency_id);
    assert_eq!(causal_thread.activations.len(), 1);
    assert_eq!(causal_thread.activations[0].signals.len(), 1);
    assert_eq!(causal_thread.activations[0].jobs.len(), 1);
    assert_eq!(
        causal_thread.activations[0].jobs[0]
            .approval
            .as_ref()
            .map(|approval| approval.id.as_str()),
        Some(identity.approval_id.as_str())
    );
    assert_eq!(causal_thread.schedules[0].id, schedule.id);
    assert_eq!(snapshot.summary.waiting_approval_jobs, 1);
    assert_eq!(snapshot.summary.pending_approvals, 1);
    assert_eq!(snapshot.summary.active_schedules, 1);
    assert_eq!(snapshot.contexts.len(), 1);
    assert!(snapshot
        .sessions
        .iter()
        .any(|session| session.id == "session-scheduler-snapshot"));
    let objective_snapshot = snapshot
        .objectives
        .iter()
        .find(|item| item.objective.id == objective.id)
        .unwrap();
    assert_eq!(objective_snapshot.dependencies[0].id, dependency_id);
    assert!(matches!(
        objective_snapshot.readiness,
        crate::scheduler::ObjectiveReadiness::Waiting { .. }
    ));
    assert_eq!(snapshot.summary.waiting_objectives, 1);
    let collapsed = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_terminal: true,
                include_job_details: false,
                limit: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        collapsed.summary.waiting_approval_jobs,
        snapshot.summary.waiting_approval_jobs
    );
    assert_eq!(
        collapsed.summary.pending_approvals,
        snapshot.summary.pending_approvals
    );
    assert!(
        collapsed.detail_bounds.has_more_jobs,
        "omitted children are explicitly disclosed"
    );
    assert!(collapsed.orphan_jobs.is_empty());
    assert!(
        collapsed.orphan_approvals.is_empty(),
        "a healthy off-page approval is never an orphan"
    );
    let collapsed_thread = collapsed
        .threads
        .iter()
        .find(|value| value.thread.id == thread.id)
        .unwrap();
    assert_eq!(
        collapsed_thread.phase, causal_thread.phase,
        "phase comes from complete native activity flags"
    );
    assert_eq!(
        collapsed_thread.job_count, 1,
        "collapsed scheduler snapshots retain indexed per-thread job_count"
    );
    assert!(collapsed_thread
        .activations
        .iter()
        .all(|activation| activation.jobs.is_empty()));
    assert_eq!(collapsed.pending_approvals.len(), 1);
    assert_eq!(
        collapsed.pending_approvals[0].approval.id,
        identity.approval_id
    );
    assert_eq!(
        collapsed.pending_approvals[0].session_id,
        "session-scheduler-snapshot"
    );
    assert_eq!(
        collapsed.pending_approvals[0].tool_name.as_deref(),
        Some("exec")
    );
    let encoded = serde_json::to_string(&collapsed).unwrap();
    assert!(!encoded.contains("TEST_LARGE_REQUEST_BODY"));
    assert!(
        encoded.len() < 256 * 1024,
        "the collapsed page must not serialize a multi-MiB physical request"
    );
    assert_eq!(
        runtime
            .inner
            .store
            .get_execution_job(&job.id)
            .await
            .unwrap()
            .unwrap()
            .request["TEST_LARGE_REQUEST_BODY"]
            .as_str()
            .unwrap()
            .len(),
        2 * 1024 * 1024,
        "the original request remains unchanged and independently readable"
    );
    let contract = serde_json::to_value(&snapshot).unwrap();
    let contract_thread = contract["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["thread"]["id"] == thread.id)
        .unwrap();
    assert_eq!(contract_thread["thread"]["kind"], json!("execution"));
    assert_eq!(
        contract_thread["activations"][0]["activation"]["id"],
        json!(activation.id)
    );
    let encoded = serde_json::to_string(&contract).unwrap();
    assert!(!encoded.contains("work_thread"));
    assert!(!encoded.contains("work_item"));
    assert!(!encoded.contains("scheduled_intent"));

    let detail = runtime
        .thread_detail(runtime.identity().context_id.as_str(), &thread.id)
        .await
        .unwrap()
        .expect("exact Thread aggregate must be addressable independently of list limits");
    assert_eq!(detail.snapshot.thread.id, thread.id);
    assert_eq!(
        detail.snapshot.job_count, 1,
        "thread detail retains indexed per-thread job_count"
    );
    assert_eq!(
        detail.snapshot.dependencies.as_ref().unwrap()[0].id,
        thread_dependency_id
    );
    assert_eq!(detail.snapshot.activations.len(), 1);
    assert_eq!(
        detail.snapshot.activations[0].jobs.len(),
        0,
        "opening the Thread must not recursively open Job payloads"
    );
    let job_cursor = detail
        .continuations
        .iter()
        .find(|page| {
            page.kind == crate::memory::inspection_page::ThreadInspectionKind::Jobs
                && page.activation_id.as_deref() == Some(activation.id.as_str())
        })
        .expect("the actual Job collection remains explicitly readable");
    let job_page = runtime
        .thread_inspection_page(
            runtime.identity().context_id.as_str(),
            &thread.id,
            crate::memory::inspection_page::ThreadInspectionQuery {
                kind: crate::memory::inspection_page::ThreadInspectionKind::Jobs,
                activation_id: Some(activation.id.clone()),
                cursor: Some(job_cursor.next_cursor.clone()),
                limit: Some(1),
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job_page.jobs.len(), 1);
    assert_eq!(job_page.jobs[0].job.id, job.id);
    assert_eq!(detail.snapshot.schedules[0].id, schedule.id);
    assert_eq!(detail.model_attempt_events.len(), 1);
    assert_eq!(
        detail.model_attempt_events[0].payload["attempt_id"],
        json!("attempt-scheduler-snapshot")
    );

    let paused = runtime
        .pause_schedule(&schedule.id, schedule.revision)
        .await
        .unwrap();
    assert!(matches!(
        paused,
        ScheduleMutation::Updated(ref record)
            if record.status == ScheduleStatus::Paused
    ));
    assert!(matches!(
        runtime
            .pause_schedule(&schedule.id, schedule.revision)
            .await
            .unwrap(),
        ScheduleMutation::Conflict { .. }
    ));
}

#[tokio::test]
async fn scheduler_snapshot_pages_complete_thread_aggregates_without_false_orphans() {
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
            id: "session-scheduler-pagination".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Scheduler pagination".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let root_turn_id = "root-scheduler-pagination";
    let thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-scheduler-pagination".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-scheduler-pagination".to_string(),
            initiating_principal_id: None,
            root_turn_id: root_turn_id.to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    // The history limit pages Thread roots. Once this Thread is selected,
    // all of its durable children belong to the same causal aggregate;
    // independently truncating Activations or Jobs would either lose the
    // fifth result or require point queries to repair its parent edge.
    for index in 0..5 {
        let event = Event::new(
            format!("event-scheduler-pagination-{index}"),
            "User-Test".to_string(),
            "user_message".to_string(),
            "chat/user_message".to_string(),
            json!({
                "context_id": runtime.identity().context_id,
                "session_id": "session-scheduler-pagination",
                "text": format!("message {index}"),
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        runtime.inner.store.append(event.clone()).await.unwrap();
        let sequence = runtime
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event.id.clone()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap();
        let activation = runtime
            .inner
            .store
            .claim_thread_signal_batch(
                crate::memory::NewThreadSignal {
                    id: format!("signal-scheduler-pagination-{index}"),
                    thread_id: thread.id.clone(),
                    thread_generation: thread.generation,
                    event_id: event.id.clone(),
                    principal_id: None,
                    sequence,
                    kind: event.topic,
                    parent_activation_id: None,
                },
                crate::memory::NewThreadActivation {
                    id: format!("activation-scheduler-pagination-{index}"),
                    agent_id: runtime.identity().agent_id.clone(),
                    context_id: runtime.identity().context_id.clone(),
                    session_id: "session-scheduler-pagination".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: event.id,
                    trigger_sequence: sequence,
                    trigger_kind: "chat/user_message".to_string(),
                    parent_activation_id: None,
                    root_turn_id: root_turn_id.to_string(),
                },
                32,
            )
            .await
            .unwrap()
            .unwrap();
        runtime
            .inner
            .store
            .update_thread_activation(
                &activation.id,
                activation.revision,
                crate::memory::ThreadActivationStatus::Failed,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        runtime
            .inner
            .store
            .create_execution_job(crate::memory::NewExecutionJob {
                id: format!("job-scheduler-pagination-{index}"),
                activation_id: activation.id,
                thread_id: thread.id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-scheduler-pagination".to_string(),
                initiating_principal_id: None,
                target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                tool_call_id: format!("call-scheduler-pagination-{index}"),
                tool_name: "read".to_string(),
                request: json!({"path": format!("file-{index}.txt")}),
                retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
                requires_approval: false,
            })
            .await
            .unwrap();
    }

    let snapshot = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_terminal: true,
                limit: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(snapshot.threads.len(), 1);
    assert_eq!(snapshot.threads[0].activations.len(), 5);
    assert!(snapshot.threads[0].pending_signals.is_empty());
    assert_eq!(snapshot.summary.pending_signals, 0);
    assert!(snapshot.orphan_activations.is_empty());
    assert!(snapshot.orphan_jobs.is_empty());
}

#[tokio::test]
async fn scheduler_snapshot_keeps_exact_counts_when_detail_is_bounded() {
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
            id: "session-scheduler-bounds".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Scheduler bounds".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut created_threads = Vec::new();
    for index in 0..3 {
        let thread = runtime
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-scheduler-bounds-{index}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-scheduler-bounds".to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-scheduler-bounds-{index}"),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        created_threads.push(thread);
    }
    let quiet_owner = &created_threads[0];
    let schedule = runtime
        .inner
        .store
        .ensure_schedule(crate::memory::NewSchedule {
            reasoning_effort: None,
            id: "schedule-scheduler-bounds".to_string(),
            thread_id: quiet_owner.id.clone(),
            source_turn_id: quiet_owner.root_turn_id.clone(),
            intent: "remain visible outside the bounded Thread page".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::hours(1)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .update_thread(
            &quiet_owner.id,
            quiet_owner.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Completed),
            Some("template Thread completed while its timer remains active"),
            None,
            None,
            None,
        )
        .await
        .unwrap();

    let snapshot = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_terminal: false,
                limit: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(snapshot.summary.open_threads, 2);
    assert_eq!(snapshot.threads.len(), 1);
    assert_eq!(snapshot.detail_bounds.limit, 1);
    assert!(snapshot.detail_bounds.has_more_threads);
    assert_eq!(snapshot.summary.active_schedules, 1);
    assert_eq!(snapshot.schedules.len(), 1);
    assert_eq!(snapshot.schedules[0].id, schedule.id);
    assert_eq!(
        snapshot.schedules[0].status,
        crate::memory::ScheduleStatus::Queued
    );
    assert!(snapshot
        .threads
        .iter()
        .all(|thread| thread.thread.id != quiet_owner.id));
}

#[tokio::test]
async fn scheduler_snapshot_counts_live_rows_whose_terminal_parent_route_disappeared() {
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
            id: "session-scheduler-orphan".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Scheduler orphan audit".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-scheduler-orphan".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-scheduler-orphan".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-scheduler-orphan".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let first = Event::new(
        "event-scheduler-orphan-first".to_string(),
        "User-Test".to_string(),
        "user_message".to_string(),
        "chat/user_message".to_string(),
        json!({
            "context_id": runtime.identity().context_id,
            "session_id": "session-scheduler-orphan",
            "text": "first",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime.inner.store.append(first.clone()).await.unwrap();
    let first_sequence = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(first.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let activation = runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-scheduler-orphan-first".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: first.id.clone(),
                principal_id: None,
                sequence: first_sequence,
                kind: first.topic,
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-scheduler-orphan".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-scheduler-orphan".to_string(),
                initiating_principal_id: None,
                trigger_event_id: first.id,
                trigger_sequence: first_sequence,
                trigger_kind: "chat/user_message".to_string(),
                parent_activation_id: None,
                root_turn_id: thread.root_turn_id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();

    let second = Event::new(
        "event-scheduler-orphan-second".to_string(),
        "User-Test".to_string(),
        "user_message".to_string(),
        "chat/user_message".to_string(),
        json!({
            "context_id": runtime.identity().context_id,
            "session_id": "session-scheduler-orphan",
            "text": "second",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime.inner.store.append(second.clone()).await.unwrap();
    let second_sequence = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(second.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    assert!(runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-scheduler-orphan-pending".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: second.id.clone(),
                principal_id: None,
                sequence: second_sequence,
                kind: second.topic,
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-scheduler-orphan-unused".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-scheduler-orphan".to_string(),
                initiating_principal_id: None,
                trigger_event_id: second.id,
                trigger_sequence: second_sequence,
                trigger_kind: "chat/user_message".to_string(),
                parent_activation_id: None,
                root_turn_id: thread.root_turn_id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .is_none());
    runtime
        .inner
        .store
        .update_thread(
            &thread.id,
            thread.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Completed),
            Some("intentionally inconsistent fixture"),
            Some("missing-terminal-event"),
            None,
            None,
        )
        .await
        .unwrap();

    let snapshot = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery::default(),
        )
        .await
        .unwrap();
    assert_eq!(snapshot.orphan_activations.len(), 1);
    assert_eq!(snapshot.orphan_activations[0].activation.id, activation.id);
    assert_eq!(snapshot.orphan_signals.len(), 1);
    assert_eq!(
        snapshot.orphan_signals[0].id,
        "signal-scheduler-orphan-pending"
    );
    assert_eq!(snapshot.summary.pending_signals, 1);
    assert_eq!(snapshot.summary.invariant_violations, 2);
    assert!(snapshot.invariant_violations.iter().any(|violation| {
        violation.code == crate::scheduler::SchedulerInvariantCode::OrphanActivation
    }));
    assert!(snapshot.invariant_violations.iter().any(|violation| {
        violation.code == crate::scheduler::SchedulerInvariantCode::OrphanSignal
    }));
}

#[tokio::test]
async fn startup_closes_approved_job_whose_causal_owner_is_terminal() {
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
    runtime
        .ensure_agent(NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Recovery agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Recovery context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-orphaned-approved-job".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Orphaned approved Job".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-orphaned-approved-job".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-orphaned-approved-job".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-orphaned-approved-job".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let event = Event::new(
        "event-orphaned-approved-job".to_string(),
        "User-Test".to_string(),
        "user_message".to_string(),
        "chat/user_message".to_string(),
        json!({
            "context_id": runtime.identity().context_id,
            "session_id": "session-orphaned-approved-job",
            "text": "run protected action",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    runtime.inner.store.append(event.clone()).await.unwrap();
    let sequence = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(event.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let activation = runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-orphaned-approved-job".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: event.id.clone(),
                principal_id: None,
                sequence,
                kind: event.topic,
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-orphaned-approved-job".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-orphaned-approved-job".to_string(),
                initiating_principal_id: None,
                trigger_event_id: event.id,
                trigger_sequence: sequence,
                trigger_kind: "chat/user_message".to_string(),
                parent_activation_id: None,
                root_turn_id: "root-orphaned-approved-job".to_string(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    runtime
        .inner
        .store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            crate::memory::ThreadActivationStatus::Failed,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    runtime
        .inner
        .store
        .update_thread(
            &thread.id,
            thread.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Cancelled),
            Some("seed terminal owner"),
            Some("thread-terminal-orphaned-approved-job"),
            None,
            None,
        )
        .await
        .unwrap();
    let job = runtime
        .inner
        .store
        .create_execution_job(crate::memory::NewExecutionJob {
            id: "job-orphaned-approved-job".to_string(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-orphaned-approved-job".to_string(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: "call-orphaned-approved-job".to_string(),
            tool_name: "exec".to_string(),
            request: json!({"command": "echo must-not-run"}),
            retry_safety: crate::memory::ExecutionRetrySafety::AtMostOnce,
            requires_approval: true,
        })
        .await
        .unwrap();
    let action = json!({"kind": "shell", "command": "echo must-not-run"});
    let requested = json!({"network": false});
    let identity = crate::approval_authority::stable_approval_identity(
        &job.id,
        &action,
        &requested,
        "permission-profile-v1",
    )
    .unwrap();
    runtime
        .inner
        .store
        .ensure_approval_request(crate::memory::NewApprovalRequest {
            id: identity.approval_id.clone(),
            job_id: job.id.clone(),
            request_digest: identity.request_digest,
            policy_digest: identity.policy_digest,
            action,
            requested,
            justification: "seed an allowed but unconsumed grant".to_string(),
            pending_status: crate::memory::ApprovalStatus::PendingHuman,
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .commit_approval_decision(
            &identity.approval_id,
            1,
            crate::memory::ApprovalResolution::Allow {
                rationale: "approved before the Activation failed".to_string(),
                risk_tags: vec!["fixture".to_string()],
            },
        )
        .await
        .unwrap();

    let collapsed = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_job_details: false,
                include_terminal: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(collapsed.orphan_jobs.len(), 1);
    assert_eq!(collapsed.orphan_jobs[0].job.id, job.id);
    assert!(collapsed.orphan_jobs[0].job.request.is_null());
    assert!(collapsed
        .threads
        .iter()
        .flat_map(|thread| &thread.activations)
        .all(|activation| activation.jobs.is_empty()));
    assert!(collapsed.invariant_violations.iter().any(|violation| {
        violation.code == crate::scheduler::SchedulerInvariantCode::OrphanExecutionJob
            && violation.entity_id == job.id
    }));

    runtime.start().await.unwrap();

    let recovered_job = runtime
        .inner
        .store
        .get_execution_job(&job.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        recovered_job.status,
        crate::memory::ExecutionJobStatus::Cancelled
    );
    let recovered_approval = runtime
        .inner
        .store
        .get_approval(&identity.approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        recovered_approval.status,
        crate::memory::ApprovalStatus::Cancelled
    );
    let snapshot = runtime
        .scheduler_snapshot(
            runtime.identity().context_id.as_str(),
            SchedulerQuery {
                include_terminal: true,
                limit: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(snapshot.summary.active_jobs, 0);
    assert_eq!(snapshot.summary.waiting_approval_jobs, 0);
    assert_eq!(snapshot.summary.pending_approvals, 0);
}

#[tokio::test]
async fn interactive_physical_tool_batch_delivers_its_execution_terminal_directly() {
    check_physical_batch(false).await;
}

#[tokio::test]
async fn delta_physical_batch_delivers_its_execution_terminal_directly() {
    check_physical_batch(true).await;
}

async fn check_physical_batch(delta: bool) {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    // White-box fixture asserts list_files is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let observed_complete_batch = Arc::new(AtomicBool::new(false));
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let client = Arc::new(PhysicalBatchClient {
        delta,
        calls: AtomicU64::new(0),
        observed_complete_batch: Arc::clone(&observed_complete_batch),
        requests: Arc::clone(&requests),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-physical-batch".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Physical batch".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "run both probes",
            "User-Test",
            Some("client-physical-batch".to_string()),
        )
        .await
        .unwrap();
    // Event-driven, so the bound only decides how fast a hang is reported:
    // enough headroom to survive a loaded parallel run, short enough that a
    // real hang does not stall the suite for a minute.
    let reply = match tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv()).await
    {
        Ok(reply) => reply.unwrap(),
        Err(error) => {
            let request_roles = requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .map(|request| {
                    request
                        .iter()
                        .map(|message| message.role.clone())
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>();
            panic!(
                "physical batch reply timed out after {} model calls; request roles: {request_roles:?}; {error}",
                client.calls.load(Ordering::SeqCst)
            );
        }
    };
    assert_eq!(reply.payload["text"], "physical-batch-complete");
    assert_eq!(reply.payload["thread_kind"], "execution");
    assert_eq!(reply.payload["delivery_kind"], "turn_reply");
    assert!(observed_complete_batch.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 3);
    {
        let requests = requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0].len(), 2);
        if delta {
            assert_eq!(requests[1].len(), 2);
            assert_eq!(requests[2].len(), 2);
            assert_eq!(requests[1][0], requests[2][0]);
            assert_eq!(requests[1][1].role, "user");
            assert_eq!(requests[2][1].role, "user");
            let second = crate::llm::segmented_model_text(&requests[1][1]).unwrap();
            let third = crate::llm::segmented_model_text(&requests[2][1]).unwrap();
            assert_eq!(second.parts.len(), 4);
            assert_eq!(third.parts.len(), 6);
            assert_eq!(second.parts, third.parts[..second.parts.len()]);
            assert!(!third.parts[0].cache_boundary_candidate_after);
            assert_eq!(
                third
                    .visible_text()
                    .matches("Append inbox entries in order")
                    .count(),
                1
            );
            for state in [&second, &third] {
                let last = crate::sexpr::parse(state.parts.last().unwrap().text.trim()).unwrap();
                assert!(last.get_path(&["kernel", "context-pressure"]).is_none());
                assert!(last
                    .get_path(&["evaluation-environment", "session-io-return"])
                    .is_some());
                assert!(last.get_path(&["evaluate"]).is_some());
            }
            assert!(third.parts[1..]
                .iter()
                .all(|part| part.text.contains("context-delta")));
        } else {
            assert_eq!(requests[1].len(), 5);
            assert_eq!(requests[2].len(), 4);
            assert_eq!(requests[1][0], requests[2][0]);
            assert_eq!(requests[1][2].role, "assistant");
            assert_eq!(requests[1][2].tool_calls.as_ref().map(Vec::len), Some(2));
            assert_eq!(requests[1][3].role, "tool");
            assert_eq!(requests[1][4].role, "tool");
            assert_eq!(requests[2][2].role, "assistant");
            assert_eq!(requests[2][2].tool_calls.as_ref().map(Vec::len), Some(1));
            assert_eq!(requests[2][3].role, "tool");
        }
    }

    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some("session-physical-batch".to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 3);
    assert!(jobs
        .iter()
        .all(|job| job.status == crate::memory::ExecutionJobStatus::Succeeded));
    assert!(jobs.iter().all(|job| job.result_event_id.is_some()));
}

#[tokio::test]
async fn eval_context_proposal_respects_model_read_only_mind() {
    struct ProposeClient {
        writable: bool,
    }

    #[async_trait::async_trait]
    impl Client for ProposeClient {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            if messages.iter().any(|message| message.role == "tool") {
                return Ok(text_response("proposal-complete"));
            }
            assert!(tools.iter().any(|tool| tool.name == "eval"));
            assert_eq!(
                tools.iter().any(|tool| tool.name == "context_tx"),
                self.writable
            );
            Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "proposal".into(),
                    r#type: "function".into(),
                    func_name: "eval".into(),
                    arguments: json!({
                        "program": "(eval (context.propose (context-transaction (context runtime.context) (transaction (context-tx (base-version 0) (create yao-fact (fact durable)))))))"
                    })
                    .to_string(),
                }],
            })
        }
    }

    for writable in [true, false] {
        let directory = tempfile::tempdir().unwrap();
        let mut config = AppConfig::default();
        config.permissions.workspace_root = directory.path().to_string_lossy().into_owned();
        config.background_task.artifact_dir = directory
            .path()
            .join("artifacts")
            .to_string_lossy()
            .into_owned();
        config.orchestrator.session_posture.enabled = false;
        config.orchestrator.context_transactions_enabled = writable;
        let secrets = Arc::new(
            SecretStore::new(
                directory.path().join("secrets.json"),
                Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                    directory.path().join("secrets.env"),
                )),
            )
            .unwrap(),
        );
        let runtime = MorphzRuntime::builder(config, Arc::new(ProposeClient { writable }))
            .secret_store(secrets)
            .database_path(directory.path().join("runtime.sqlite").to_string_lossy())
            .tool_policy(RuntimeToolPolicy {
                context_only: false,
                coding_eval: true,
            })
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let context_id = &runtime.identity().context_id;
        let session = runtime
            .ensure_session(NewSession {
                id: "session-proposal".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: context_id.clone(),
                parent_session_id: None,
                title: "Context proposal".into(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut replies = runtime.subscribe("chat/reply", 4);
        session
            .send("propose via eval", "User-Test", None)
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply.payload["text"], "proposal-complete");
        assert_eq!(
            runtime.mind_version(context_id).await.unwrap(),
            u64::from(writable)
        );
        let plans = runtime
            .inner
            .store
            .list_plan_executions(crate::memory::PlanExecutionFilter {
                context_id: Some(context_id.clone()),
                session_id: Some(session.id().to_string()),
                include_terminal: true,
                limit: Some(2),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(plans.len(), 1);
        let result = plans[0].result_json.as_ref().unwrap();
        let expected = if writable { "committed" } else { "rejected" };
        assert_eq!(
            crate::yao::structural_record_field(result, "status"),
            Some(&json!(expected)),
            "{result}"
        );
    }
}

#[tokio::test]
async fn eval_runs_through_durable_plan_and_physical_execution_job_before_replying() {
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let fixture_path = workspace.path().join("durable-plan.txt");
    std::fs::write(&fixture_path, "durable-plan-fixture").unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    config.permissions.reviewer = ReviewerKind::Deny;
    // White-box fixture asserts eval is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let observed_plan_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(DurableEvalClient {
        calls: AtomicU64::new(0),
        path: fixture_path.to_string_lossy().into_owned(),
        observed_plan_result: Arc::clone(&observed_plan_result),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-durable-eval".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Durable eval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);

    session
        .send(
            "read the fixture through eval",
            "User-Test",
            Some("client-durable-eval".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(reply.payload["text"], "durable-eval-complete");
    assert!(observed_plan_result.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    let plans = runtime
        .inner
        .store
        .list_plan_executions(crate::memory::PlanExecutionFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(plans.len(), 1);
    assert_eq!(
        plans[0].status,
        crate::memory::PlanExecutionStatus::Succeeded
    );
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
}

#[tokio::test]
async fn eval_write_and_exec_use_durable_jobs_end_to_end() {
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let output_path = workspace.path().join("created-by-yao.txt");
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    // White-box fixture asserts eval is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let observed_plan_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(DurableMutatingEvalClient {
        calls: AtomicU64::new(0),
        write_path: output_path.to_string_lossy().into_owned(),
        observed_plan_result: Arc::clone(&observed_plan_result),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-durable-mutating-eval".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Durable mutating eval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);

    session
        .send(
            "write a fixture and run a command through eval",
            "User-Test",
            Some("client-durable-mutating-eval".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(reply.payload["text"], "durable-mutating-eval-complete");
    assert!(observed_plan_result.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        std::fs::read_to_string(&output_path).unwrap(),
        "created-by-yao"
    );
    let plans = runtime
        .inner
        .store
        .list_plan_executions(crate::memory::PlanExecutionFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(plans.len(), 1);
    assert_eq!(
        plans[0].status,
        crate::memory::PlanExecutionStatus::Succeeded
    );
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 2);
    assert_eq!(
        jobs.iter()
            .map(|job| job.tool_name.as_str())
            .collect::<Vec<_>>(),
        ["write", "exec"]
    );
    assert!(jobs
        .iter()
        .all(|job| job.status == crate::memory::ExecutionJobStatus::Succeeded));
    assert!(jobs.iter().all(|job| job.result_event_id.is_some()));
}

#[tokio::test]
async fn eval_write_outside_workspace_waits_for_the_normal_approval_boundary() {
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let external = tempfile::tempdir().unwrap();
    let output_path = external.path().join("approved-by-yao.txt");
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::AutoReview;
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    // White-box fixture asserts eval is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let observed_plan_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(DurableApprovalEvalClient {
        calls: AtomicU64::new(0),
        write_path: output_path.to_string_lossy().into_owned(),
        observed_plan_result: Arc::clone(&observed_plan_result),
    });
    let provider = Arc::new(StaticApprovalProvider {
        decision: ApprovalDecision::AllowOnce {
            rationale: "approve the exact external Yao write".to_string(),
            risk_tags: vec!["test-yao-write".to_string()],
        },
        delay: std::time::Duration::ZERO,
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .approval_provider(provider.clone())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-durable-approval-eval".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Durable approval eval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);

    session
        .send(
            "write outside the workspace through an approved eval",
            "User-Test",
            Some("client-durable-approval-eval".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(reply.payload["text"], "durable-approval-eval-complete");
    assert!(observed_plan_result.load(Ordering::SeqCst));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        std::fs::read_to_string(&output_path).unwrap(),
        "approved-by-yao"
    );
    let approvals = runtime
        .inner
        .store
        .list_approvals(crate::memory::ApprovalFilter::default())
        .await
        .unwrap();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, crate::memory::ApprovalStatus::Allowed);
    assert!(approvals[0].grant_consumed_at.is_some());
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].tool_name, "write");
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
    assert!(jobs[0].result_event_id.is_some());
}

#[tokio::test]
async fn bound_runtime_harness_returns_without_a_model_rewrite_or_goal_completion() {
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let fixture_path = workspace.path().join("automatic-harness-entry.txt");
    std::fs::write(&fixture_path, "automatic-harness-entry-fixture").unwrap();
    let quoted_path = serde_json::to_string(&fixture_path.to_string_lossy().into_owned()).unwrap();
    let package = HarnessPackage::from_source(
        "automatic.hns",
        &format!(
            r#"
                (manifest
                  (id automatic)
                  (version "1.0.0")
                  (title "Automatic Harness")
                  (capabilities (tools read)))
                (contract (identity "automatic"))
                (mind (frame (id automatic/evidence)))
                (eval
                  (requires (tools read))
                  (seq
                    (bind evidence (call read (path {quoted_path})))
                    "automatic-harness-entry-complete"))
            "#
        ),
    )
    .unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(NoDeliveryModelClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .harness_package(package)
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();

    runtime
        .ensure_agent(NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Harness entry agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Harness entry context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-harness-entry".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Harness entry".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .create_objective_with_harness(
            NewObjective {
                model_alias: None,
                reasoning_effort: None,
                id: "objective-harness-entry".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                coordinator_session_id: "session-harness-entry".to_string(),
                delivery_session_id: "session-harness-entry".to_string(),
                parent_objective_id: None,
                source_event_id: "source-harness-entry".to_string(),
                initiating_principal_id: None,
                stated_objective: "执行绑定 Harness 的顶层入口".to_string(),
                token_budget: None,
            },
            "automatic",
            "1.0.0",
        )
        .await
        .unwrap();

    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        reply.payload.get("text").and_then(Value::as_str),
        Some("automatic-harness-entry-complete")
    );
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        runtime
            .get_objective("objective-harness-entry")
            .await
            .unwrap()
            .unwrap()
            .status,
        ObjectiveStatus::Active,
        "returning a reply settles an Evaluation, never implicitly completes its Objective"
    );
    let plans = runtime
        .inner
        .store
        .list_plan_executions(crate::memory::PlanExecutionFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            session_id: Some("session-harness-entry".to_string()),
            objective_id: Some("objective-harness-entry".to_string()),
            harness_id: Some("automatic".to_string()),
            harness_version: Some("1.0.0".to_string()),
            activation_id: reply.payload["activation_id"].as_str().map(str::to_owned),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(plans.len(), 1);
    assert_eq!(
        plans[0].status,
        crate::memory::PlanExecutionStatus::Succeeded
    );
    assert!(plans[0].tool_call_id.starts_with("harness_entry_"));
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some("session-harness-entry".to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].tool_name, "read");
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
}

#[tokio::test]
async fn ordinary_message_can_bind_exact_harness_to_its_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let fixture_path = workspace.path().join("ordinary-harness-entry.txt");
    std::fs::write(&fixture_path, "ordinary-harness-entry-fixture").unwrap();
    let quoted_path = serde_json::to_string(&fixture_path.to_string_lossy().into_owned()).unwrap();
    let package = HarnessPackage::from_source(
        "ordinary.hns",
        &format!(
            r#"
                (manifest
                  (id ordinary)
                  (version "1.0.0")
                  (title "Ordinary Harness")
                  (capabilities (tools read)))
                (contract (identity "ordinary"))
                (eval
                  (requires (tools read))
                  (seq
                    (bind evidence (call read (path {quoted_path})))
                    "ordinary-harness-entry-complete"))
            "#
        ),
    )
    .unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(NoDeliveryModelClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .harness_package(package)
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
            id: "session-ordinary-harness".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Ordinary Harness".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send_as_principal_with_harness(
            "use the exact harness",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("client-ordinary-harness".to_string()),
            Some(crate::harness::ExactHarnessRef {
                id: "ordinary".to_string(),
                version: "1.0.0".to_string(),
            }),
        )
        .await
        .unwrap();

    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(Value::as_str),
        Some("ordinary-harness-entry-complete")
    );
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
    let bindings = runtime
        .query_events(QueryFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            topic: Some(crate::harness_package::EVALUATION_HARNESS_BINDING_TOPIC.to_string()),
            top_k: Some(10),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!bindings.is_empty());
    assert!(bindings
        .iter()
        .all(|event| event.payload["scope"] == "evaluation"));
}

#[tokio::test]
async fn ordinary_harness_reply_publishes_once_without_a_second_model_call() {
    let database = TempSqliteDb::new().unwrap();
    let package = HarnessPackage::from_source("single-reply.hns", r#"
      (manifest (id single-reply) (version "1.0.0") (title "TEST single reply") (capabilities (tools)))
      (contract (identity "TEST internal intent with authored reply"))
      (eval (requires (tools))
        (types (record Decision (execute Bool) (reply String)))
        (seq (bind decision (infer (returns Decision) "Discuss only; do not write.")) decision.reply))
    "#).unwrap();
    let client = Arc::new(SingleHarnessReplyClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(AppConfig::default(), client.clone())
        .database_path(database.path().to_string_lossy())
        .harness_package(package)
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "test-single-harness-reply".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "TEST single reply".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    let send = || {
        session.send_as_principal_with_harness(
            "Just discuss",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("test-single-input".into()),
            Some(crate::harness::ExactHarnessRef {
                id: "single-reply".into(),
                version: "1.0.0".into(),
            }),
        )
    };
    let original = send().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "TEST Harness 一次求值的最终回复");
    assert!(reply.payload["program_execution_id"].is_string());
    assert_eq!(reply.payload["result_source"]["path"], json!(["reply"]));
    let finished = runtime
        .session_thread_by_root(session.id(), &original.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        finished.lifecycle,
        crate::memory::ThreadLifecycle::Completed,
        "publishing the authored reply must finish the original thread, not leave it waiting"
    );
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
    assert_eq!(send().await.unwrap().event_id, original.event_id);
    let outputs = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("runtime/model_public_output".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        outputs.len(),
        1,
        "the proven reply leaf, not the internal JSON, has one public snapshot"
    );
    assert_eq!(outputs[0].payload["text"], reply.payload["text"]);
    assert_eq!(
        outputs[0].payload["result_source"],
        reply.payload["result_source"]
    );
    assert_eq!(
        outputs[0].payload["publication_key"],
        reply.payload["publication_key"]
    );
    assert_eq!(outputs[0].payload["root_turn_id"], original.event_id);
    assert!(!outputs[0].payload["text"]
        .as_str()
        .unwrap()
        .contains("\"execute\""));
    let validations = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("runtime/inference_value".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(validations.len(), 1);
    assert_eq!(validations[0].payload["validation"], "accepted");
    assert_eq!(
        validations[0].payload["inference_source"]["plan_execution_id"],
        reply.payload["program_execution_id"]
    );
    assert_eq!(
        runtime
            .session_event_input(session.id(), &validations[0])
            .await
            .unwrap()
            .unwrap()
            .id,
        original.event_id
    );
    let internal = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("plan/infer_result".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        internal.len(),
        1,
        "internal evaluation evidence remains inspectable"
    );
    let timeline = runtime
        .query_session_timeline(session.id(), None, 100)
        .await
        .unwrap();
    assert_eq!(
        timeline
            .iter()
            .filter(|item| item.display_kind == "reply")
            .count(),
        1
    );
}

#[tokio::test]
async fn both_harness_root_owners_return_one_typed_string_without_a_model_relay() {
    for source in [
        r#"(eval (requires (tools)) (infer (returns String) "Return the test string"))"#,
        r#"(infer (requires (tools)) (returns String) "Return the test string")"#,
    ] {
        let database = TempSqliteDb::new().unwrap();
        let package = HarnessPackage::from_source("typed-root.hns", &format!(
            "(manifest (id typed-root) (version \"1\") (title \"TEST typed root\") (capabilities (tools))) (contract (identity \"TEST\")) {source}"
        )).unwrap();
        let client = Arc::new(TypedHarnessStringClient {
            calls: AtomicU64::new(0),
        });
        let runtime = MorphzRuntime::builder(AppConfig::default(), client.clone())
            .database_path(database.path().to_string_lossy())
            .harness_package(package)
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "test-typed-root".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "TEST typed root".into(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        runtime.bind_default_principal(session.id()).await.unwrap();
        let mut replies = runtime.subscribe("chat/reply", 8);
        let receipt = session
            .send_as_principal_with_harness(
                "TEST",
                "User-Test",
                runtime.identity().principal_id.clone(),
                Some("test-typed-root-input".into()),
                Some(crate::harness::ExactHarnessRef {
                    id: "typed-root".into(),
                    version: "1".into(),
                }),
            )
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            reply.payload["text"], "TEST typed root result",
            "root source: {source}"
        );
        assert_eq!(reply.payload["result_source"]["path"], json!([]));
        assert_eq!(client.calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            runtime
                .session_thread_by_root(session.id(), &receipt.event_id)
                .await
                .unwrap()
                .unwrap()
                .lifecycle,
            crate::memory::ThreadLifecycle::Completed
        );
        let values = runtime
            .query_events(QueryFilter {
                session_id: Some(session.id().into()),
                topic: Some("runtime/inference_value".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(values.len(), 1);
        assert_eq!(values[0].payload["validation"], "accepted");
    }
}

#[tokio::test]
async fn model_can_discover_and_select_harness_for_ordinary_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let package = HarnessPackage::from_source(
        "discovery-test.hns",
        r#"
            (manifest
              (id discovery-test)
              (version "1.0.0")
              (title "Discovery Test")
              (capabilities (tools read)))
            (contract (identity "discovery-contract"))
            (infer
              (requires (tools))
              "complete the current evaluation")
        "#,
    )
    .unwrap();
    let observed_mount = Arc::new(AtomicBool::new(false));
    let client = Arc::new(HarnessDiscoveryClient {
        calls: AtomicU64::new(0),
        observed_mount: Arc::clone(&observed_mount),
    });
    let mut config = AppConfig::default();
    // White-box fixture asserts harness_list is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .harness_package(package)
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-harness-discovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Harness discovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let receipt = session
        .send_as_principal(
            "choose a suitable harness",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("client-harness-discovery".to_string()),
        )
        .await
        .unwrap();
    let rooted = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().to_string()),
            root_turn_id: Some(receipt.event_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(rooted.iter().any(|event| {
        event.id == receipt.event_id
            && event.topic == "chat/user_message"
            && event.payload["root_turn_id"] == receipt.event_id
    }));

    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(Value::as_str),
        Some("discovered-harness-complete")
    );
    assert!(observed_mount.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn detached_execution_delivers_exactly_once_after_completion_inbox_wake() {
    detached_execution_delivery(false).await;
}

#[tokio::test]
async fn no_reply_progress_waits_and_resumes_the_same_background_job_without_retry() {
    detached_execution_delivery(true).await;
}

async fn detached_execution_delivery(progress_wait: bool) {
    let database = TempSqliteDb::new().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    // This test exercises detached execution and delivery, not sandbox
    // policy. Linux deliberately fails closed when no validated native
    // sandbox is available, so use the same explicit FullAccess boundary
    // as the Terminal-Bench protocol on every platform.
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    // White-box fixture asserts exec is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let client = Arc::new(DetachedExecClient {
        calls: AtomicU64::new(0),
        completion_gate: progress_wait.then(|| artifacts.path().join("complete-background")),
    });
    struct ReleaseCompletionGate(Option<std::path::PathBuf>);
    impl Drop for ReleaseCompletionGate {
        fn drop(&mut self) {
            if let Some(path) = &self.0 {
                let _ = std::fs::write(path, "release even if an assertion fails");
            }
        }
    }
    let _gate_cleanup = ReleaseCompletionGate(client.completion_gate.clone());
    let runtime = MorphzRuntime::builder(config, client.clone())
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
            id: "session-detached-delivery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Detached delivery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    let mut progress = runtime.subscribe("chat/progress", 4);
    let mut waiting = runtime.subscribe("runtime/thread_waiting", 4);
    session
        .send(
            "run this past the synchronous budget",
            "User-Test",
            Some("client-detached-delivery".to_string()),
        )
        .await
        .unwrap();
    if let Some(gate) = &client.completion_gate {
        let note = tokio::time::timeout(std::time::Duration::from_secs(15), progress.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            note.payload["text"],
            "读取任务转入后台执行，等待其完成事件。"
        );
        let wait = tokio::time::timeout(std::time::Duration::from_secs(15), waiting.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(wait.payload["model_disposition"], "wait");
        assert_eq!(client.calls.load(Ordering::SeqCst), 2);
        std::fs::write(gate, "complete").unwrap();
    }
    let reply = match tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv()).await
    {
        Ok(Some(reply)) => reply,
        outcome => {
            let events = runtime
                .inner
                .store
                .query(QueryFilter {
                    session_id: Some(session.id().to_string()),
                    ..Default::default()
                })
                .await
                .unwrap();
            panic!(
                "detached reply timeout: outcome={outcome:?}, calls={}, events={:?}",
                client.calls.load(Ordering::SeqCst),
                events
                    .iter()
                    .map(|event| (
                        event.topic.as_str(),
                        event.payload.get("text"),
                        event.payload.get("tool_status")
                    ))
                    .collect::<Vec<_>>()
            );
        }
    };
    assert_eq!(reply.payload["text"], "detached execution complete");
    let delivery = (
        reply.payload.get("delivery_kind").and_then(Value::as_str),
        reply.payload.get("thread_kind").and_then(Value::as_str),
        reply
            .payload
            .get("delivery_strategy")
            .and_then(Value::as_str),
    );
    assert!(
        matches!(
            delivery,
            (Some("turn_reply"), Some("execution"), None)
                | (
                    Some("thread_delivery"),
                    Some("delivery"),
                    Some("passthrough")
                )
        ),
        "detached completion used an unsupported delivery envelope: {delivery:?}"
    );
    // The background Job completion and its final model answer can cross:
    // either the still-interactive Execution publishes the answer directly,
    // or the already-terminal result reaches the singleton Delivery fast
    // path. Both consume the same immutable Activation outcome, so neither
    // may be followed by a second user-visible copy.
    match tokio::time::timeout(std::time::Duration::from_millis(1_500), replies.recv()).await {
        Err(_) | Ok(None) => {}
        Ok(Some(duplicate)) => panic!(
            "detached execution produced a duplicate reply after {delivery:?}: {:?}",
            duplicate.payload
        ),
    }
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id().to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        jobs.iter().any(|job| job.tool_name == "exec/background"),
        "detached execution jobs: {:?}",
        jobs.iter()
            .map(|job| {
                (
                    &job.tool_name,
                    &job.status,
                    &job.result_event_id,
                    &job.error,
                )
            })
            .collect::<Vec<_>>()
    );
    let events = runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id().to_string()),
            topic: Some("chat/reply".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        events.len(),
        1,
        "the durable Agent Trajectory must contain exactly one detached completion reply"
    );
    assert_eq!(client.calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn a_finished_answer_is_a_reply_even_while_a_server_keeps_running() {
    // The model called reply(deliver), so the turn is answered. Reporting
    // that as progress because the Thread still owed background work made
    // a finished answer look interim for good: a server the user asked to
    // keep running never exits, so the follow-up reply implied by the
    // downgrade could never arrive.
    let database = TempSqliteDb::new().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    // This test exercises reply/background lifecycle, not filesystem
    // sandbox setup. On Windows, applying ACLs to the repository-sized
    // default workspace can synchronously dominate the ten-second turn
    // deadline and hide the lifecycle behavior under test.
    config.permissions.mode = PermissionMode::FullAccess;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let client = Arc::new(LongLivedProcessReplyClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        // The background task registry is process-wide, so this test needs
        // its own Context: the server it deliberately leaves running would
        // otherwise be counted against every other test that takes the
        // default identity.
        .identity(RuntimeIdentity {
            agent_id: "agent-long-lived-reply".to_string(),
            context_id: "context-long-lived-reply".to_string(),
            ..Default::default()
        })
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
            id: "session-long-lived-reply".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Long lived reply".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "restart the dev server",
            "User-Test",
            Some("client-long-lived-reply".to_string()),
        )
        .await
        .unwrap();
    let reply = match tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv()).await
    {
        Ok(Some(reply)) => reply,
        outcome => {
            let events = runtime
                .inner
                .store
                .query(QueryFilter {
                    session_id: Some(session.id().to_string()),
                    ..Default::default()
                })
                .await
                .unwrap();
            panic!(
                    "a finished answer never reached the user as a reply: outcome={outcome:?}, events={:?}",
                    events
                        .iter()
                        .map(|event| (event.topic.as_str(), event.payload.get("text")))
                        .collect::<Vec<_>>()
                );
        }
    };
    assert_eq!(
        reply.payload.get("text").and_then(Value::as_str),
        Some("dev server is listening on 3001")
    );
    let events = runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id().to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    // The answer reaches the user as an answer, and is not also filed as
    // interim progress.
    assert!(
        !events.iter().any(|event| event.topic == "chat/progress"
            && event.payload.get("text").and_then(Value::as_str)
                == Some("dev server is listening on 3001")),
        "the answer must not also be published as progress"
    );
    kill_tasks_for_context("context-long-lived-reply");
}

#[tokio::test]
async fn a_declared_service_does_not_hold_its_turn_open() {
    // A process the Agent declares it means to leave running is not work
    // the turn is waiting on. Counting it kept the Thread from ever
    // closing, because such a process never exits and the condition could
    // never clear.
    let database = TempSqliteDb::new().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    // Keep the lifecycle test independent from native sandbox setup; the
    // Windows sandbox has its own fail-closed and attack regressions.
    config.permissions.mode = PermissionMode::FullAccess;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let client = Arc::new(DeclaredServiceClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .identity(RuntimeIdentity {
            agent_id: "agent-declared-service".to_string(),
            context_id: "context-declared-service".to_string(),
            ..Default::default()
        })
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
            id: "session-declared-service".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Declared service".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "start the dev server and leave it running",
            "User-Test",
            Some("client-declared-service".to_string()),
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("declared service turn never produced a reply")
        .expect("reply stream closed");
    let events = runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id().to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let root_turn_id = events
        .iter()
        .find(|event| event.topic == "chat/user_message")
        .map(|event| event.id.clone())
        .expect("the turn has a root user message");
    // This count is what gates closing the turn, and the service is still
    // running as it is taken: it must not be owed work.
    assert_eq!(
        crate::tool::active_background_task_count_for_root(
            session.id(),
            runtime.identity().context_id.as_str(),
            &root_turn_id,
        ),
        0,
        "a service the Agent declared it would leave running was counted \
         as work the turn is waiting on"
    );
    kill_tasks_for_context("context-declared-service");
}

type ScriptedDeltaHandler = dyn Fn(u64, &[Message], &[ToolDefinition]) -> Response + Send + Sync;

#[derive(Clone, Copy)]
enum DeltaCounter {
    Full,
    Normal,
    Responses,
    RejectSecondStep,
    Unavailable,
}

struct ScriptedDeltaCacheClient {
    counter: DeltaCounter,
    calls: AtomicU64,
    requests: Arc<std::sync::Mutex<Vec<Vec<Message>>>>,
    handler: Arc<ScriptedDeltaHandler>,
}

#[async_trait::async_trait]
impl Client for ScriptedDeltaCacheClient {
    fn separates_delta_state(&self, _requested_model: &str) -> bool {
        matches!(self.counter, DeltaCounter::Responses)
    }

    fn prefers_structured_delta_cache_transport(&self, _requested_model: Option<&str>) -> bool {
        !matches!(self.counter, DeltaCounter::Full)
    }

    async fn count_prompt_tokens(
        &self,
        _scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<crate::llm::PromptTokenCount>, Box<dyn std::error::Error + Send + Sync>>
    {
        let chars: usize = messages
            .iter()
            .map(|message| crate::llm::model_visible_message_text(message).len())
            .sum::<usize>()
            + serde_json::to_string(tools).map(|s| s.len()).unwrap_or(0);
        let tokens = match self.counter {
            DeltaCounter::Unavailable => return Ok(None),
            DeltaCounter::RejectSecondStep
                if self.calls.load(Ordering::SeqCst) == 1
                    && messages.get(1).is_some_and(|m| {
                        crate::llm::model_visible_message_text(m).contains("(context-delta ")
                    }) =>
            {
                10_000_000
            }
            _ => (chars / 4).max(1),
        };
        Ok(Some(crate::llm::PromptTokenCount {
            tokens,
            source: "scripted-counter".into(),
            model: "mock".into(),
            accuracy: crate::llm::PromptTokenAccuracy::LocalTokenizerEstimate,
            base_estimate_tokens: tokens,
            calibration_key: None,
            calibration_shape: None,
        }))
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(messages.clone());
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        Ok((self.handler)(call, &messages, &tools))
    }
}

async fn build_delta_test_runtime(
    database: &TempSqliteDb,
    session_posture_enabled: bool,
    handler: Arc<ScriptedDeltaHandler>,
) -> (MorphzRuntime, Arc<std::sync::Mutex<Vec<Vec<Message>>>>) {
    build_delta_counter_runtime(
        database,
        session_posture_enabled,
        handler,
        DeltaCounter::Normal,
    )
    .await
}

async fn build_delta_counter_runtime(
    database: &TempSqliteDb,
    session_posture_enabled: bool,
    handler: Arc<ScriptedDeltaHandler>,
    counter: DeltaCounter,
) -> (MorphzRuntime, Arc<std::sync::Mutex<Vec<Vec<Message>>>>) {
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.orchestrator.session_posture.enabled = session_posture_enabled;
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let client = Arc::new(ScriptedDeltaCacheClient {
        counter,
        calls: AtomicU64::new(0),
        requests: Arc::clone(&requests),
        handler,
    });
    let runtime = MorphzRuntime::builder(config, client)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    (runtime, requests)
}

#[tokio::test]
async fn structured_context_delta_reuses_chat_facts_and_replaces_only_the_evaluation() {
    check_chat_delta(DeltaCounter::Normal).await;
}

#[tokio::test]
async fn structured_context_delta_rebases_oversize_then_reuses_and_skips_unmeasured() {
    check_chat_delta(DeltaCounter::RejectSecondStep).await;
    check_chat_delta(DeltaCounter::Unavailable).await;
}

async fn check_chat_delta(counter: DeltaCounter) {
    let database = TempSqliteDb::new().unwrap();
    let (runtime, requests) = build_delta_counter_runtime(
        &database,
        true,
        Arc::new(|call, _messages, _tools| text_response(format!("turn-reply-{}", call + 1))),
        counter,
    )
    .await;
    let session = runtime
        .ensure_session(NewSession {
            id: "session-multi-turn-chat-delta".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Multi-turn delta".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);

    for (index, prompt) in [
        "Turn one greeting",
        "Turn two follow-up",
        "Turn three continuation",
    ]
    .iter()
    .enumerate()
    {
        session
            .send(
                *prompt,
                "User-Test",
                Some(format!("client-multi-turn-{index}")),
            )
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
            .await
            .expect("multi-turn chat reply timed out")
            .unwrap();
        assert_eq!(reply.payload["text"], format!("turn-reply-{}", index + 1));
    }

    let captured = requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert_eq!(captured.len(), 3);
    {
        assert_eq!(captured[0][0], captured[1][0]);
        assert_eq!(captured[1][0], captured[2][0]);
        let t1 = crate::llm::segmented_model_text(&captured[0][1]).unwrap();
        let t2 = crate::llm::segmented_model_text(&captured[1][1]).unwrap();
        let t3 = crate::llm::segmented_model_text(&captured[2][1]).unwrap();
        if matches!(counter, DeltaCounter::Unavailable) {
            for request in captured.iter() {
                assert!(!crate::llm::model_visible_message_text(&request[1])
                    .contains("(context-delta "));
            }
            return;
        }
        assert_eq!(t1.parts.len(), 1);
        if matches!(counter, DeltaCounter::RejectSecondStep) {
            assert_eq!(t2.parts.len(), 1);
            assert_ne!(t1.parts[0], t2.parts[0]);
            assert!(t2.parts[0].text.contains("Turn two follow-up"));
            assert_eq!(t2.parts[0], t3.parts[0]);
            assert!(t3.parts.len() >= 4);
            return;
        }
        assert!(
            t2.parts.len() >= 4,
            "expected seed + reply + user + turn-entry: {:?}",
            t2.parts.len()
        );
        assert_eq!(t2.parts[..t1.parts.len()], t1.parts[..]);
        assert!(t3.parts.len() > t2.parts.len());
        // The previous evaluation was relative to the seed. Preserve all
        // prior facts byte-for-byte, then append the reply and the next input.
        let (old_evaluation, stable) = t2.parts.split_last().unwrap();
        assert!(t3.parts.starts_with(stable));
        assert!(!t3.parts.contains(old_evaluation));
        let added = &t3.parts[stable.len()..t3.parts.len() - 1];
        assert_eq!(added.len(), 2);
        assert!(added[0].text.contains("turn-reply-2"));
        assert!(added[1].text.contains("Turn three continuation"));
        for turn in [&t2, &t3] {
            assert_eq!(
                turn.visible_text()
                    .matches("(operation set-active-evaluation)")
                    .count(),
                1
            );
        }
        assert!(t2
            .parts
            .last()
            .unwrap()
            .text
            .contains("set-active-evaluation"));
        assert!(t3
            .parts
            .last()
            .unwrap()
            .text
            .contains("set-active-evaluation"));
        for part in t3.parts.iter().skip(1) {
            assert!(
                !part.text.contains("application-format-definitions"),
                "multi-turn chat delta must not repeat format definitions: {}",
                part.text
            );
        }
    }
}

#[tokio::test]
async fn structured_context_delta_morph_escalation_establishes_clean_work_seed_and_reuses_on_next_tool_step(
) {
    let database = TempSqliteDb::new().unwrap();
    let (runtime, requests) = build_delta_test_runtime(
        &database,
        true,
        Arc::new(|call, _messages, tools| match call {
            0 => Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "morph-1".into(),
                    r#type: "function".into(),
                    func_name: "morph".into(),
                    arguments: json!({"to": "work", "reason": "need file probe"}).to_string(),
                }],
            },
            1 => {
                assert!(tools.iter().any(|t| t.name == "list_files"));
                Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "list-1".into(),
                        r#type: "function".into(),
                        func_name: "list_files".into(),
                        arguments: json!({"path": ".", "glob": "Cargo.toml", "max_results": 5})
                            .to_string(),
                    }],
                }
            }
            2 => text_response("morph-work-turn-1-done"),
            _ => text_response("morph-work-turn-2-done"),
        }),
    )
    .await;
    let session = runtime
        .ensure_session(NewSession {
            id: "session-morph-delta".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Morph delta".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);

    session
        .send(
            "inspect workspace files",
            "User-Test",
            Some("morph-t1".into()),
        )
        .await
        .unwrap();
    let r1 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("morph turn 1 timed out")
        .unwrap();
    assert_eq!(r1.payload["text"], "morph-work-turn-1-done");

    session
        .send(
            "follow up in work posture",
            "User-Test",
            Some("morph-t2".into()),
        )
        .await
        .unwrap();
    let r2 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("morph turn 2 timed out")
        .unwrap();
    assert_eq!(r2.payload["text"], "morph-work-turn-2-done");

    let chat_context_message = {
        let captured = requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(captured.len(), 4);
        {
            // Call 0 is Chat posture; Call 1 is Work posture right after morph;
            // Call 2 is Attempt 2 after list_files; Call 3 is Turn 2 follow-up in Work posture.
            assert_ne!(captured[0][0], captured[1][0]);
            assert_eq!(captured[1][0], captured[2][0]);
            assert_eq!(captured[2][0], captured[3][0]);
            let post_morph = crate::llm::segmented_model_text(&captured[1][1]).unwrap();
            let attempt_2 = crate::llm::segmented_model_text(&captured[2][1]).unwrap();
            let turn_2 = crate::llm::segmented_model_text(&captured[3][1]).unwrap();
            assert_eq!(post_morph.parts.len(), 1);
            assert_eq!(
                attempt_2.parts[0], post_morph.parts[0],
                "Attempt 2 must reuse the clean Work seed established on morph escalation"
            );
            assert_eq!(attempt_2.parts.len(), 3);
            assert_eq!(turn_2.parts[..attempt_2.parts.len()], attempt_2.parts[..]);
            for part in turn_2.parts.iter().skip(1) {
                assert!(
                    !part.text.contains("application-format-definitions"),
                    "morph escalation work delta must not repeat morphz.chat definitions: {}",
                    part.text
                );
            }
            captured[0][1].content.clone()
        }
    };

    {
        // Verify persisted assistant_call event for list-1 carries a Work seed, never Chat.
        let calls = runtime
            .query_events(QueryFilter {
                session_id: Some(session.id().to_string()),
                topic: Some("chat/assistant_call".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let work_seed_event = calls
            .iter()
            .find(|ev| ev.payload.get("prompt_cache_transport_seed").is_some())
            .expect("expected persisted prompt_cache_transport_seed on post-morph Work call");
        let seed_json = &work_seed_event.payload["prompt_cache_transport_seed"];
        assert_ne!(seed_json["context_message"], chat_context_message);
    }
}

#[tokio::test]
async fn structured_context_delta_isolates_principals_in_shared_context() {
    let database = TempSqliteDb::new().unwrap();
    let (runtime, requests) = build_delta_test_runtime(
        &database,
        true,
        Arc::new(|call, _messages, _tools| text_response(format!("principal-reply-{}", call + 1))),
    )
    .await;
    let session = runtime
        .ensure_session(NewSession {
            id: "session-principal-isolation".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Principal isolation".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    for principal in ["principal-alice", "principal-bob"] {
        runtime
            .bind_session_principal(
                session.id(),
                crate::runtime::PrincipalAssertion {
                    principal_id: principal.into(),
                    provider_id: "test".into(),
                    assurance: "test".into(),
                    display_name: None,
                },
            )
            .await
            .unwrap();
    }

    session
        .send_as_principal(
            "Alice private turn",
            "Alice",
            "principal-alice",
            Some("alice-1".into()),
        )
        .await
        .unwrap();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();

    session
        .send_as_principal(
            "Bob next turn",
            "Bob",
            "principal-bob",
            Some("bob-1".into()),
        )
        .await
        .unwrap();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();

    let captured = requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert_eq!(captured.len(), 2);
    {
        let alice_ctx = crate::llm::segmented_model_text(&captured[0][1]).unwrap();
        let bob_ctx = crate::llm::segmented_model_text(&captured[1][1]).unwrap();
        assert_eq!(alice_ctx.parts.len(), 1);
        assert_eq!(
            bob_ctx.parts.len(),
            1,
            "Different principal must rebase to a fresh seed and never reuse Alice's Block 0"
        );
    }
}

#[tokio::test]
async fn structured_context_delta_preserves_block_zero_with_response_annotations_enabled() {
    check_annotated_turns(DeltaCounter::Normal).await;
}

#[tokio::test]
async fn responses_delta_preserves_every_tool_item_across_user_followups() {
    check_annotated_turns(DeltaCounter::Responses).await;
}

async fn check_annotated_turns(counter: DeltaCounter) {
    let database = TempSqliteDb::new().unwrap();
    let (runtime, requests) = build_delta_counter_runtime(
        &database,
        false,
        Arc::new(|call, _messages, _tools| match call {
            0 => Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "ann-list-1".into(),
                    r#type: "function".into(),
                    func_name: "list_files".into(),
                    arguments: json!({
                        "path": ".",
                        "glob": "Cargo.toml",
                        "max_results": 5,
                        "_morphz": {"intent": "first probe"}
                    })
                    .to_string(),
                }],
            },
            1 => Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "ann-list-2".into(),
                    r#type: "function".into(),
                    func_name: "list_files".into(),
                    arguments: json!({
                        "path": ".",
                        "glob": "morphz/Cargo.toml",
                        "max_results": 5,
                        "_morphz": {"intent": "second probe"}
                    })
                    .to_string(),
                }],
            },
            2 => text_response("annotated-turn-1-done"),
            _ => text_response("annotated-turn-2-done"),
        }),
        counter,
    )
    .await;
    let session = runtime
        .ensure_session(NewSession {
            id: "session-annotations-delta".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Annotations delta".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);

    session
        .send_as_principal_with_options(
            "run two annotated probes",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("ann-t1".into()),
            SessionMessageOptions {
                response_annotations: Some(crate::response_annotations::Protocol::On),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let r1 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("annotated turn 1 timed out")
        .unwrap();
    assert_eq!(r1.payload["text"], "annotated-turn-1-done");

    session
        .send_as_principal_with_options(
            "annotated follow up",
            "User-Test",
            runtime.identity().principal_id.clone(),
            Some("ann-t2".into()),
            SessionMessageOptions {
                response_annotations: Some(crate::response_annotations::Protocol::On),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let r2 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("annotated turn 2 timed out")
        .unwrap();
    assert_eq!(r2.payload["text"], "annotated-turn-2-done");

    if matches!(counter, DeltaCounter::Responses) {
        session
            .send_as_principal_with_options(
                "another follow up",
                "User-Test",
                runtime.identity().principal_id.clone(),
                Some("ann-t3".into()),
                SessionMessageOptions {
                    response_annotations: Some(crate::response_annotations::Protocol::On),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let r3 = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
            .await
            .expect("annotated turn 3 timed out")
            .unwrap();
        assert_eq!(r3.payload["text"], "annotated-turn-2-done");
        let captured = requests.lock().unwrap();
        assert_eq!(captured.len(), 5);
        let mut prior = Vec::new();
        for (i, request) in captured.iter().enumerate() {
            let view = crate::llm::segmented_model_text(&request[1]).unwrap();
            assert!(view.parts.starts_with(&prior), "lost prefix at request {i}");
            assert_eq!(view.parts.len() - prior.len(), if i < 3 { 1 } else { 2 });
            if i > 0 {
                let last = &view.parts.last().unwrap().text;
                assert!(last.contains(if i < 3 { "(tool-step " } else { "(input-step " }));
                assert!(!last.contains("(current-response-annotations "));
                assert!(!last.contains("(delivery_id "));
            }
            prior = view.parts;
        }
        return;
    }

    let captured = requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert_eq!(captured.len(), 4);
    {
        let a1 = crate::llm::segmented_model_text(&captured[0][1]).unwrap();
        let a2 = crate::llm::segmented_model_text(&captured[1][1]).unwrap();
        let a3 = crate::llm::segmented_model_text(&captured[2][1]).unwrap();
        let t2 = crate::llm::segmented_model_text(&captured[3][1]).unwrap();
        assert_eq!(a1.parts[0], a2.parts[0], "Block 0 mutated on Attempt 2!");
        assert_eq!(a2.parts[0], a3.parts[0], "Block 0 mutated on Attempt 3!");
        assert_eq!(a3.parts[0], t2.parts[0], "Block 0 mutated on Turn 2!");
        // Only the execution-scoped receipt tail can change. Everything
        // through the current evaluation remains a literal wire prefix.
        for (current, next) in [(&a2, &a3), (&a3, &t2)] {
            let (tail, stable) = current.parts.split_last().unwrap();
            assert!(tail.text.contains("(response-annotation-receipt "));
            assert!(stable
                .iter()
                .all(|p| !p.text.contains("(response-annotation-receipt ")));
            assert!(next.parts.starts_with(stable));
        }
        assert!(!t2.visible_text().contains("(response-annotation-receipt "));
    }
}

#[tokio::test]
async fn structured_context_delta_rebases_on_mixed_commit() {
    check_delta_commit(
        "(revise note (summary corrected-fact)) (checkpoint saved)",
        false,
        DeltaCounter::Normal,
    )
    .await;
}

#[tokio::test]
async fn structured_context_delta_appends_checkpoint_and_new_frame_protection() {
    check_delta_commit("(checkpoint saved)", true, DeltaCounter::Normal).await;
    check_delta_commit(
        "(protect fact) (checkpoint saved)",
        true,
        DeltaCounter::Normal,
    )
    .await;
}

#[tokio::test]
async fn structured_context_delta_appends_mind_and_expires_only_the_receipt() {
    check_delta_commit("", true, DeltaCounter::Normal).await;
}

#[tokio::test]
async fn structured_context_delta_keeps_canonical_receipts_and_mind_in_full() {
    check_delta_commit("", true, DeltaCounter::Full).await;
    check_delta_commit("", true, DeltaCounter::Unavailable).await;
}

async fn check_delta_commit(extra: &'static str, add_only: bool, counter: DeltaCounter) {
    let database = TempSqliteDb::new().unwrap();
    let (runtime, requests) = build_delta_counter_runtime(
        &database,
        false,
        Arc::new(move |call, messages, _tools| {
            let tx = |transaction: String| Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("tx-{call}"),
                    r#type: "function".into(),
                    func_name: "context_tx".into(),
                    arguments: json!({"transaction":transaction}).to_string(),
                }],
            };
            match call {
                0 => text_response("before-context-tx"),
                1 => {
                    let text = crate::llm::model_visible_message_text(&messages[1]);
                    let source = text.split("(observation (ref ").nth(1).unwrap().split(')').next().unwrap();
                    tx(format!(
                        "(context-tx (base-version 0) (create note (summary committed-fact)) \
                         (derive fact (from {source}) (fact derived)) (relate fact supports note) {extra})"
                    ))
                }
                // Normal-pressure maintenance has one step of cooldown. Run a
                // real read-only action before the next additive transaction.
                // Otherwise the fixture tests rejection and a stale base version
                // without ever creating the reference it intends to verify.
                2 | 4 if add_only => Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: format!("probe-{call}"),
                        r#type: "function".into(),
                        func_name: "list_files".into(),
                        arguments: json!({
                            "path": ".", "max_results": 5,
                            "glob": if call == 2 { "Cargo.toml" } else { "morphz/Cargo.toml" },
                            "_morphz": {"intent": "check the next manifest"}
                        }).to_string(),
                    }],
                },
                3 if add_only => tx("(context-tx (base-version 1) (derive next (from note) (fact next)))".into()),
                5 if add_only => tx("(context-tx (base-version 2) (relate next extends fact))".into()),
                _ => text_response("committed"),
            }
        }),
        counter,
    )
    .await;
    let session = runtime
        .ensure_session(NewSession {
            id: "session-context-tx-rebase".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "ContextTx rebase".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime.bind_default_principal(session.id()).await.unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);

    for (index, prompt) in ["turn 1", "commit frame now", "turn 3 after commit"]
        .iter()
        .enumerate()
    {
        session
            .send_as_principal_with_options(
                *prompt,
                "User-Test",
                runtime.identity().principal_id.clone(),
                Some(format!("tx-rebase-{index}")),
                SessionMessageOptions {
                    response_annotations: Some(crate::response_annotations::Protocol::On),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
            .await
            .unwrap()
            .unwrap();
    }

    let canonical = session.inspect_context().await.unwrap().to_string();
    // Only the additive scenario later derives "next" from "note".
    if add_only {
        assert!(canonical.contains("(frame (id note) (revision 1)"));
    }
    let events = session.events(None).await.unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.topic == "chat/context_tx_committed")
            .count(),
        if add_only { 3 } else { 1 }
    );
    assert!(!events.iter().any(|e| e
        .payload
        .get("tool_status")
        .is_some_and(|status| status == "rejected")));
    assert_eq!(
        canonical.contains("(referenced-by-active-frames 1)"),
        add_only
    );
    let captured = requests
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert_eq!(captured.len(), if add_only { 8 } else { 4 });
    let wire = captured
        .iter()
        .map(|req| crate::llm::segmented_model_text(&req[1]).unwrap())
        .collect::<Vec<_>>();
    let after_first = wire[2].visible_text();
    assert!(after_first.contains("(frame (id note)"));
    assert!(canonical
        .contains("(relation (subject fact) (type supports) (object note) (created-version 1))"));
    assert!(after_first.contains("(relation fact supports note 1)"));
    // The reference graph remains authoritative in Runtime. Neither Full
    // nor Delta should send the redundant counter along with its edges.
    assert!(!after_first.contains("(referenced-by-active-frames "));
    assert!(after_first.contains("(frame (id fact)"));
    assert!(after_first.contains("(sources @e"));
    let followup = wire.last().unwrap().visible_text();
    if extra.contains("(checkpoint ") {
        for text in [&after_first, &followup] {
            assert_eq!(text.matches("(checkpoint (id saved)").count(), 1);
            if extra.contains("(protect ") {
                assert_eq!(text.matches("(protected true)").count(), 1);
            }
        }
    }
    assert!(!followup.contains("(response-annotation-receipt "));
    if !matches!(counter, DeltaCounter::Normal) {
        for msg in &wire {
            assert!(!msg.visible_text().contains("(context-delta "));
            assert!(!msg
                .visible_text()
                .contains("(current-response-annotations "));
        }
        assert!(wire[2]
            .parts
            .iter()
            .any(|p| p.text.starts_with(" (observation ")
                && p.text.contains("(response-annotation-receipt ")));
        assert!(followup.contains("(mind (frame (id note)"));
        assert!(followup.contains("(relation next extends fact 3)"));
        return;
    }
    assert!(wire[1].parts.starts_with(&wire[0].parts));
    if add_only {
        assert!(
            wire[2].parts.starts_with(&wire[1].parts),
            "commit lost prior prefix"
        );
        for (version, request) in wire[2..7].iter().step_by(2).enumerate() {
            let text = request.visible_text();
            assert_eq!(text.matches("(operation append-mind)").count(), version + 1);
            assert!(text.contains(&format!("(to-version {})", version + 1)));
        }
        assert!(!followup.contains("(frame-usage "));
        assert!(followup.contains("(sources note)"));
        assert_eq!(followup.matches("(frame (id note) (v1 1)").count(), 1);
        assert_eq!(followup.matches("(frame (id next) (v1 2)").count(), 1);
        assert_eq!(
            followup.matches("(relation next extends fact 3)").count(),
            1
        );
        let latest =
            crate::sexpr::parse(wire.last().unwrap().parts.last().unwrap().text.trim()).unwrap();
        assert_eq!(
            latest.get_path(&["kernel", "version"]),
            Some(&crate::sexpr::SExpr::Atom("3".into()))
        );
    } else {
        // The call observation can quote the original transaction. Inspect the
        // actual Mind, not a substring of the request or of its evidence.
        let block = &wire[2].parts[0].text;
        let context = crate::sexpr::parse(&block[block.find("\n(context ").unwrap()..]).unwrap();
        let mind = context.get_path(&["mind"]).unwrap().to_string();
        assert!(mind.contains("(summary corrected-fact)"));
        assert!(!mind.contains("(summary committed-fact)"));
        assert!(!after_first.contains("(operation append-mind)"));
    }
    for pair in wire[2..].windows(2) {
        let (tail, stable) = pair[0].parts.split_last().unwrap();
        assert!(tail.text.contains("(response-annotation-receipt "));
        assert!(stable
            .iter()
            .all(|p| !p.text.contains("(response-annotation-receipt ")));
        assert!(
            pair[1].parts.starts_with(stable),
            "lost prefix on append or receipt expiry"
        );
    }
}

#[tokio::test]
async fn running_background_exec_job_with_completed_activation_is_not_an_orphan() {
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
    runtime
        .ensure_agent(NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Background route agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Background route context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-bg-route".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Background route".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let mut cases = Vec::new();
    for (label, thread_status, activation_status, tool_name, expect_orphan) in [
        (
            "bg-completed-open",
            crate::memory::ThreadLifecycle::Open,
            crate::memory::ThreadActivationStatus::Succeeded,
            "exec/background",
            false,
        ),
        (
            "bg-completed-keep-running",
            crate::memory::ThreadLifecycle::Completed,
            crate::memory::ThreadActivationStatus::Succeeded,
            "exec/background",
            false,
        ),
        (
            "bg-cancelled-thread",
            crate::memory::ThreadLifecycle::Cancelled,
            crate::memory::ThreadActivationStatus::Succeeded,
            "exec/background",
            true,
        ),
        (
            "bg-failed-activation",
            crate::memory::ThreadLifecycle::Open,
            crate::memory::ThreadActivationStatus::Failed,
            "exec/background",
            true,
        ),
        (
            "fg-completed-activation",
            crate::memory::ThreadLifecycle::Open,
            crate::memory::ThreadActivationStatus::Succeeded,
            "exec",
            true,
        ),
    ] {
        let root_turn_id = format!("root-{label}");
        let event = Event::new(
            format!("event-{label}"),
            "User-Test".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": runtime.identity().context_id,
                "session_id": "session-bg-route",
                "root_turn_id": root_turn_id,
                "text": label,
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        runtime.inner.store.append(event.clone()).await.unwrap();
        let sequence = runtime
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap();
        let thread = runtime
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-{label}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-bg-route".to_string(),
                initiating_principal_id: None,
                root_turn_id: root_turn_id.clone(),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()),
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let activation = runtime
            .inner
            .store
            .claim_thread_signal_batch(
                crate::memory::NewThreadSignal {
                    id: format!("signal-{label}"),
                    thread_id: thread.id.clone(),
                    thread_generation: thread.generation,
                    event_id: event.id.clone(),
                    principal_id: None,
                    sequence,
                    kind: event.topic,
                    parent_activation_id: None,
                },
                crate::memory::NewThreadActivation {
                    id: format!("activation-{label}"),
                    agent_id: runtime.identity().agent_id.clone(),
                    context_id: runtime.identity().context_id.clone(),
                    session_id: "session-bg-route".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: event.id,
                    trigger_sequence: sequence,
                    trigger_kind: "chat/user_message".to_string(),
                    parent_activation_id: None,
                    root_turn_id,
                },
                32,
            )
            .await
            .unwrap()
            .unwrap();
        let job = runtime
            .inner
            .store
            .create_execution_job(crate::memory::NewExecutionJob {
                id: format!("job-{label}"),
                activation_id: activation.id.clone(),
                thread_id: thread.id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-bg-route".to_string(),
                initiating_principal_id: None,
                target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                tool_call_id: format!("call-{label}"),
                tool_name: tool_name.to_string(),
                request: json!({"command": "echo background"}),
                retry_safety: crate::memory::ExecutionRetrySafety::AtMostOnce,
                requires_approval: false,
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .update_thread_activation(
                &activation.id,
                activation.revision,
                activation_status,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        if thread_status != crate::memory::ThreadLifecycle::Open {
            runtime
                .inner
                .store
                .update_thread(
                    &thread.id,
                    thread.revision,
                    None,
                    Some(thread_status),
                    Some("bg route fixture"),
                    Some(&format!("outcome-{label}")),
                    None,
                    None,
                )
                .await
                .unwrap();
        }
        cases.push((label, job.id, expect_orphan));
    }

    for include_job_details in [false, true] {
        for include_terminal in [false, true] {
            let snapshot = runtime
                .scheduler_snapshot(
                    runtime.identity().context_id.as_str(),
                    SchedulerQuery {
                        include_job_details,
                        include_terminal,
                        limit: 100,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            for (label, job_id, expect_orphan) in &cases {
                if include_job_details && include_terminal && *expect_orphan {
                    // When terminal activations are loaded into the Thread tree,
                    // jobs attached to an already-loaded activation belong to that subtree.
                    continue;
                }
                let is_orphan_job = snapshot
                    .orphan_jobs
                    .iter()
                    .any(|entry| &entry.job.id == job_id);
                let has_violation = snapshot.invariant_violations.iter().any(|violation| {
                    violation.code == crate::scheduler::SchedulerInvariantCode::OrphanExecutionJob
                        && &violation.entity_id == job_id
                });
                assert_eq!(
                    is_orphan_job, *expect_orphan,
                    "include_job_details={include_job_details}, include_terminal={include_terminal}, case={label}, orphan_jobs={is_orphan_job}"
                );
                assert_eq!(
                    has_violation, *expect_orphan,
                    "include_job_details={include_job_details}, include_terminal={include_terminal}, case={label}, violation={has_violation}"
                );
            }
        }
    }
}

#[tokio::test]
async fn scheduler_snapshot_pages_terminal_execution_threads_past_newer_dialogue_turns() {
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
    let context_id = runtime.identity().context_id.clone();
    let agent_id = runtime.identity().agent_id.clone();
    runtime
        .ensure_agent(NewAgent {
            id: agent_id.clone(),
            title: "Execution paging agent".to_string(),
            root_context_id: context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: context_id.clone(),
            agent_id: agent_id.clone(),
            title: "Execution paging context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-exec-page".to_string(),
            agent_id: agent_id.clone(),
            context_id: context_id.clone(),
            parent_session_id: None,
            title: "Execution paging session".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    for index in 0..25usize {
        let id = format!("exec-thread-{index:02}");
        let thread = runtime
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: id.clone(),
                agent_id: agent_id.clone(),
                context_id: context_id.clone(),
                session_id: "session-exec-page".to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{id}"),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()),
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .update_thread(
                &thread.id,
                thread.revision,
                None,
                Some(crate::memory::ThreadLifecycle::Completed),
                Some("done"),
                None,
                None,
                None,
            )
            .await
            .unwrap();
    }

    for index in 0..60usize {
        let id = format!("dialogue-thread-{index:02}");
        let thread = runtime
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: id.clone(),
                agent_id: agent_id.clone(),
                context_id: context_id.clone(),
                session_id: "session-exec-page".to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{id}"),
                kind: crate::memory::ThreadKind::DialogueTurn,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .update_thread(
                &thread.id,
                thread.revision,
                None,
                Some(crate::memory::ThreadLifecycle::Completed),
                Some("chat"),
                None,
                None,
                None,
            )
            .await
            .unwrap();
    }

    let mut seen_exec_ids = Vec::new();
    let mut cursor = None;
    for page_index in 0..3usize {
        let page = runtime
            .scheduler_snapshot(
                &context_id,
                SchedulerQuery {
                    include_job_details: false,
                    include_terminal: true,
                    history_only: true,
                    history_cursor: cursor.clone(),
                    thread_kind: Some(crate::memory::ThreadKind::Execution),
                    limit: 10,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert!(
            page.threads
                .iter()
                .all(|item| item.thread.kind == crate::memory::ThreadKind::Execution),
            "page {page_index} leaked non-execution threads"
        );
        if page_index < 2 {
            assert_eq!(page.threads.len(), 10);
            assert!(page.detail_bounds.has_more_threads);
            assert!(page.detail_bounds.next_history_cursor.is_some());
        } else {
            assert_eq!(page.threads.len(), 5);
            assert!(!page.detail_bounds.has_more_threads);
            assert!(page.detail_bounds.next_history_cursor.is_none());
        }
        for item in &page.threads {
            seen_exec_ids.push(item.thread.id.clone());
        }
        cursor = page.detail_bounds.next_history_cursor;
    }
    seen_exec_ids.sort();
    seen_exec_ids.dedup();
    assert_eq!(seen_exec_ids.len(), 25);

    // Omitting thread_kind preserves mixed terminal thread history compatibility.
    let mixed = runtime
        .scheduler_snapshot(
            &context_id,
            SchedulerQuery {
                include_job_details: false,
                include_terminal: true,
                history_only: true,
                limit: 10,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(mixed.threads.len(), 10);
    assert!(mixed
        .threads
        .iter()
        .all(|item| item.thread.kind == crate::memory::ThreadKind::DialogueTurn));
}
