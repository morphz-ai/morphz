use super::*;

#[tokio::test]
async fn objective_and_initialization_events_commit_or_rollback_together() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "objective-init-agent".to_string(),
                title: "Objective Init Agent".to_string(),
                root_context_id: "objective-init-context".to_string(),
            },
            NewCognitiveContext {
                id: "objective-init-context".to_string(),
                agent_id: "objective-init-agent".to_string(),
                title: "Objective Init Context".to_string(),
            },
            NewSession {
                id: "objective-init-session".to_string(),
                agent_id: "objective-init-agent".to_string(),
                context_id: "objective-init-context".to_string(),
                parent_session_id: None,
                title: "Objective Init Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let objective = |id: &str| NewObjective {
        model_alias: None,
        reasoning_effort: None,
        id: id.to_string(),
        agent_id: "objective-init-agent".to_string(),
        context_id: "objective-init-context".to_string(),
        coordinator_session_id: "objective-init-session".to_string(),
        delivery_session_id: "objective-init-session".to_string(),
        parent_objective_id: None,
        source_event_id: format!("{id}-source"),
        initiating_principal_id: None,
        stated_objective: "prove atomic initialization".to_string(),
        token_budget: None,
    };
    let initialization_event = |id: &str, objective_id: &str| {
        Event::new(
            id.to_string(),
            "runtime".to_string(),
            "harness_binding".to_string(),
            "runtime/harness_binding".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!("objective-init-context"),
                ),
                ("objective_id".to_string(), serde_json::json!(objective_id)),
            ]
            .into_iter()
            .collect(),
        )
    };

    store
        .append(initialization_event(
            "conflicting-initialization",
            "other-objective",
        ))
        .await
        .unwrap();
    assert!(store
        .create_objective_with_events(
            objective("objective-init-rollback"),
            vec![initialization_event(
                "conflicting-initialization",
                "objective-init-rollback",
            )],
        )
        .await
        .is_err());
    assert!(store
        .get_objective("objective-init-rollback")
        .await
        .unwrap()
        .is_none());

    let event = initialization_event("objective-init-event", "objective-init-success");
    store
        .create_objective_with_events(objective("objective-init-success"), vec![event.clone()])
        .await
        .unwrap();
    assert!(store
        .get_objective("objective-init-success")
        .await
        .unwrap()
        .is_some());
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(event.id),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn objective_claim_and_continuation_outbox_commit_atomically() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let db_path = tmp_file.path().to_path_buf();
    let store = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "objective-outbox-agent".to_string(),
                title: "Objective Outbox Agent".to_string(),
                root_context_id: "objective-outbox-context".to_string(),
            },
            NewCognitiveContext {
                id: "objective-outbox-context".to_string(),
                agent_id: "objective-outbox-agent".to_string(),
                title: "Objective Outbox Context".to_string(),
            },
            NewSession {
                id: "objective-outbox-session".to_string(),
                agent_id: "objective-outbox-agent".to_string(),
                context_id: "objective-outbox-context".to_string(),
                parent_session_id: None,
                title: "Objective Outbox Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-outbox".to_string(),
            agent_id: "objective-outbox-agent".to_string(),
            context_id: "objective-outbox-context".to_string(),
            coordinator_session_id: "objective-outbox-session".to_string(),
            delivery_session_id: "objective-outbox-session".to_string(),
            parent_objective_id: None,
            source_event_id: "objective-outbox-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "prove atomic continuation".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let continuation_root =
        crate::memory::objective_primary_execution_root_id("objective-outbox", 1);
    let event = |event_id: &str, evaluation_id: &str| {
        Event::new(
            event_id.to_string(),
            "objective-supervisor".to_string(),
            crate::event::TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!("objective-outbox-context"),
                ),
                (
                    "session_id".to_string(),
                    serde_json::json!("objective-outbox-session"),
                ),
                (
                    "objective_id".to_string(),
                    serde_json::json!("objective-outbox"),
                ),
                (
                    "objective_evaluation_id".to_string(),
                    serde_json::json!(evaluation_id),
                ),
                (
                    "root_turn_id".to_string(),
                    serde_json::json!(continuation_root),
                ),
            ]
            .into_iter()
            .collect(),
        )
    };
    let continuation = event("objective-continuation-event", "objective-evaluation");
    let continuation_thread = NewThread {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: stable_thread_id(&continuation_root),
        agent_id: "objective-outbox-agent".to_string(),
        context_id: "objective-outbox-context".to_string(),
        session_id: "objective-outbox-session".to_string(),
        initiating_principal_id: None,
        root_turn_id: continuation_root.clone(),
        kind: ThreadKind::Execution,
        executor_kind: "self".to_string(),
        executor_id: None,
        target_id: None,
        supervision: ThreadSupervision::objective_primary_execution("objective-outbox", 1),
    };
    let claimed = store
        .claim_objective_evaluation_with_signal(
            "objective-outbox",
            1,
            "objective-evaluation",
            Utc::now() + chrono::Duration::minutes(1),
            &continuation,
            &continuation_thread,
        )
        .await
        .unwrap();
    assert!(matches!(
        claimed,
        ObjectiveMutation::Updated(ObjectiveRecord { revision: 2, .. })
    ));
    let signals = store
        .list_context_thread_signals(
            "objective-outbox-context",
            Some(ThreadSignalStatus::Pending),
        )
        .await
        .unwrap();
    assert_eq!(signals.len(), 1);
    assert_eq!(signals[0].event_id, continuation.id);
    assert_eq!(signals[0].thread_id, continuation_thread.id);

    let stale = event("stale-objective-continuation", "stale-evaluation");
    let stale_thread = NewThread {
        response_annotations: crate::response_annotations::Protocol::Off,
        ..continuation_thread.clone()
    };
    assert!(matches!(
        store
            .claim_objective_evaluation_with_signal(
                "objective-outbox",
                1,
                "stale-evaluation",
                Utc::now() + chrono::Duration::minutes(1),
                &stale,
                &stale_thread,
            )
            .await
            .unwrap(),
        ObjectiveMutation::Conflict { .. }
    ));
    assert!(store
        .query(QueryFilter {
            event_id: Some(stale.id),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    let signal = signals[0].clone();
    let trigger_sequence = signal.sequence;
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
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
                id: "objective-finalization-activation".to_string(),
                agent_id: "objective-outbox-agent".to_string(),
                context_id: "objective-outbox-context".to_string(),
                session_id: "objective-outbox-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: continuation.id.clone(),
                trigger_sequence,
                trigger_kind: continuation.topic.clone(),
                parent_activation_id: None,
                root_turn_id: continuation_root.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let running = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("test-runtime"),
            Some(Utc::now() + chrono::Duration::minutes(1)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(running) => running,
        mutation => panic!("unexpected Activation mutation: {mutation:?}"),
    };
    let prepared = store
        .prepare_objective_completion(
            "objective-outbox",
            2,
            "objective-evaluation",
            &running.id,
            "全部验收条件已满足",
            &["objective-continuation-event".to_string()],
        )
        .await
        .unwrap();
    let ObjectiveMutation::Updated(prepared) = prepared else {
        panic!("completion intent should be prepared");
    };
    assert_eq!(prepared.status, ObjectiveStatus::Active);
    assert_eq!(prepared.revision, 3);
    assert_eq!(
        prepared.active_evaluation_id.as_deref(),
        Some("objective-evaluation")
    );
    assert_eq!(
        prepared
            .completion_intent
            .as_ref()
            .map(|intent| intent.activation_id.as_str()),
        Some(running.id.as_str())
    );
    let replayed = store
        .prepare_objective_completion(
            "objective-outbox",
            2,
            "objective-evaluation",
            &running.id,
            "全部验收条件已满足",
            &["objective-continuation-event".to_string()],
        )
        .await
        .unwrap();
    assert!(matches!(
        replayed,
        ObjectiveMutation::Updated(ObjectiveRecord { revision: 3, .. })
    ));
    store.pool.close().await;
    drop(store);
    let store = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    let recovered = store
        .get_objective("objective-outbox")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, ObjectiveStatus::Active);
    assert_eq!(recovered.completion_intent, prepared.completion_intent);
    assert_eq!(
        recovered.active_evaluation_id.as_deref(),
        Some("objective-evaluation")
    );

    let final_reply = Event::new(
        "objective-final-reply".to_string(),
        "Runtime-Orchestrator".to_string(),
        "assistant_message".to_string(),
        "chat/reply".to_string(),
        serde_json::json!({
            "context_id": "objective-outbox-context",
            "session_id": "objective-outbox-session",
            "root_turn_id": continuation_root,
            "thread_id": continuation_thread.id,
            "activation_id": running.id,
            "objective_id": "objective-outbox",
            "objective_evaluation_id": "objective-evaluation",
            "disposition": "deliver",
            "text": "完整最终交付"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .commit_activation_outcome(&running.id, &final_reply)
            .await
            .unwrap(),
        ActivationOutcomeCommit::Committed {
            ready_signal_event_ids: Vec::new(),
            ready_supervisor_event_ids: vec![format!(
                "thread_terminal_{}_g{}",
                continuation_thread.id, running.generation
            )]
        }
    );
    let completed = store
        .get_objective("objective-outbox")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(completed.status, ObjectiveStatus::Completed);
    assert!(completed.completion_intent.is_none());
    assert!(completed.active_evaluation_id.is_none());
    assert_eq!(
        store
            .get_thread(&continuation_thread.id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Completed
    );
    assert_eq!(
        store
            .get_thread_activation(&running.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadActivationStatus::Succeeded
    );
    assert_eq!(
        store
            .get_thread_outcome(&continuation_thread.id)
            .await
            .unwrap()
            .unwrap()
            .result_event_id,
        final_reply.id
    );
}

#[tokio::test]
async fn objectives_persist_wait_state_and_enforce_revisioned_lifecycle() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let db_path = tmp_file.path().to_path_buf();
    let store = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-objective".to_string(),
                title: "Objective Agent".to_string(),
                root_context_id: "context-objective".to_string(),
            },
            NewCognitiveContext {
                id: "context-objective".to_string(),
                agent_id: "agent-objective".to_string(),
                title: "Objective Context".to_string(),
            },
            NewSession {
                id: "session-objective".to_string(),
                agent_id: "agent-objective".to_string(),
                context_id: "context-objective".to_string(),
                parent_session_id: None,
                title: "Objective Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();

    let created = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-1".to_string(),
            agent_id: "agent-objective".to_string(),
            context_id: "context-objective".to_string(),
            coordinator_session_id: "session-objective".to_string(),
            delivery_session_id: "session-objective".to_string(),
            parent_objective_id: None,
            source_event_id: "user-event-1".to_string(),
            initiating_principal_id: None,
            stated_objective: "完成一项可恢复的长程工作".to_string(),
            token_budget: Some(256_000),
        })
        .await
        .unwrap();
    assert_eq!(created.status, ObjectiveStatus::Active);
    assert_eq!(created.revision, 1);

    let waiting = store
        .update_objective_state(
            "objective-1",
            1,
            ObjectiveStatus::Active,
            Some(ObjectiveWaitCondition::ToolTask {
                task_id: "task-1".to_string(),
            }),
            Some("等待后台任务完成"),
            None,
        )
        .await
        .unwrap();
    let ObjectiveMutation::Updated(waiting) = waiting else {
        panic!("expected an updated Objective");
    };
    assert_eq!(waiting.revision, 2);
    assert_eq!(waiting.status_reason.as_deref(), Some("等待后台任务完成"));
    assert_eq!(
        waiting.wait_condition,
        Some(ObjectiveWaitCondition::ToolTask {
            task_id: "task-1".to_string()
        })
    );
    let dependencies = store
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
            owner_id: Some("objective-1".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(dependencies.len(), 1);
    assert_eq!(dependencies[0].owner_generation, waiting.generation);
    assert_eq!(dependencies[0].dependency_generation, waiting.revision);
    assert_eq!(
        dependencies[0].dependency_kind,
        SchedulerDependencyKind::ToolTask
    );
    assert_eq!(dependencies[0].dependency_id, "task-1");
    assert_eq!(dependencies[0].status, SchedulerDependencyStatus::Pending);

    // The display projection is deliberately corrupted to prove that the
    // authoritative dependency, rather than wait_condition_json, fences
    // Evaluation admission.
    sqlx::query("UPDATE objectives SET wait_condition_json = NULL WHERE id = ?")
        .bind("objective-1")
        .execute(&store.pool)
        .await
        .unwrap();
    assert!(matches!(
        store
            .claim_objective_evaluation(
                "objective-1",
                2,
                "must-not-run",
                Utc::now() + chrono::Duration::minutes(1),
            )
            .await
            .unwrap(),
        ObjectiveMutation::Conflict { .. }
    ));

    let stale = store
        .edit_objective("objective-1", 1, "这个写入必须因修订号过期而失败")
        .await
        .unwrap();
    assert!(matches!(
        stale,
        ObjectiveMutation::Conflict {
            current: ObjectiveRecord { revision: 2, .. }
        }
    ));

    let paused = store
        .update_objective_state(
            "objective-1",
            2,
            ObjectiveStatus::Paused,
            None,
            Some("等待使用者决定"),
            None,
        )
        .await
        .unwrap();
    let ObjectiveMutation::Updated(paused) = paused else {
        panic!("expected a paused Objective");
    };
    assert_eq!(paused.status, ObjectiveStatus::Paused);
    assert_eq!(paused.status_reason.as_deref(), Some("等待使用者决定"));
    assert!(paused.wait_condition.is_none());
    assert_eq!(
        store
            .get_scheduler_dependency(&dependencies[0].id)
            .await
            .unwrap()
            .unwrap()
            .status,
        SchedulerDependencyStatus::Cancelled
    );
    assert!(store
        .update_objective_state(
            "objective-1",
            3,
            ObjectiveStatus::Completed,
            None,
            Some("不允许从暂停直接完成"),
            None,
        )
        .await
        .is_err());

    let resumed = store
        .update_objective_state(
            "objective-1",
            3,
            ObjectiveStatus::Active,
            None,
            Some("使用者要求继续"),
            None,
        )
        .await
        .unwrap();
    let ObjectiveMutation::Updated(resumed) = resumed else {
        panic!("expected a resumed Objective");
    };
    assert_eq!(resumed.revision, 4);
    let completed = store
        .update_objective_state(
            "objective-1",
            4,
            ObjectiveStatus::Completed,
            None,
            Some("验收完成"),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        completed,
        ObjectiveMutation::Updated(ObjectiveRecord {
            status: ObjectiveStatus::Completed,
            revision: 5,
            ..
        })
    ));
    assert!(store
        .update_objective_state(
            "objective-1",
            5,
            ObjectiveStatus::Active,
            None,
            Some("终态不可恢复"),
            None,
        )
        .await
        .is_err());
    assert!(store
        .list_context_objectives("context-objective", false)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .list_context_objectives("context-objective", true)
            .await
            .unwrap()
            .len(),
        1
    );

    store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-usage".to_string(),
            agent_id: "agent-objective".to_string(),
            context_id: "context-objective".to_string(),
            coordinator_session_id: "session-objective".to_string(),
            delivery_session_id: "session-objective".to_string(),
            parent_objective_id: None,
            source_event_id: "user-event-usage".to_string(),
            initiating_principal_id: None,
            stated_objective: "验证 Evaluation 成本按租约隔离记账".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    // Conversely, a stale display-only wait must not block a runnable
    // Objective when no authoritative dependency exists.
    sqlx::query("UPDATE objectives SET wait_condition_json = ? WHERE id = ?")
        .bind(
            serde_json::to_string(&ObjectiveWaitCondition::ToolTask {
                task_id: "display-only".to_string(),
            })
            .unwrap(),
        )
        .bind("objective-usage")
        .execute(&store.pool)
        .await
        .unwrap();
    let claimed = store
        .claim_objective_evaluation(
            "objective-usage",
            1,
            "evaluation-usage",
            Utc::now() + chrono::Duration::minutes(1),
        )
        .await
        .unwrap();
    assert!(matches!(claimed, ObjectiveMutation::Updated(_)));
    let accounted = store
        .record_objective_evaluation_usage("objective-usage", "evaluation-usage", 123)
        .await
        .unwrap();
    assert!(matches!(
        accounted,
        ObjectiveMutation::Updated(ObjectiveRecord {
            revision: 2,
            tokens_used: 123,
            ..
        })
    ));
    assert!(matches!(
        store
            .record_objective_evaluation_usage("objective-usage", "another-evaluation", 999)
            .await
            .unwrap(),
        ObjectiveMutation::Conflict { .. }
    ));
    let completed_with_lease = store
        .update_objective_state(
            "objective-usage",
            2,
            ObjectiveStatus::Completed,
            None,
            Some("usage 验收完成"),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        completed_with_lease,
        ObjectiveMutation::Updated(ObjectiveRecord {
            revision: 3,
            tokens_used: 123,
            status: ObjectiveStatus::Completed,
            active_evaluation_id: Some(_),
            ..
        })
    ));
    let finished = store
        .finish_objective_evaluation("objective-usage", "evaluation-usage", 0, 3)
        .await
        .unwrap();
    assert!(matches!(
        finished,
        ObjectiveMutation::Updated(ObjectiveRecord {
            revision: 4,
            tokens_used: 123,
            time_used_seconds: 3,
            status: ObjectiveStatus::Completed,
            active_evaluation_id: None,
            ..
        })
    ));

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    let recovered = restarted
        .get_objective("objective-1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, ObjectiveStatus::Completed);
    assert_eq!(recovered.status_reason.as_deref(), Some("验收完成"));
    assert_eq!(recovered.token_budget, Some(256_000));
    assert!(restarted
        .list_recoverable_objectives()
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn startup_backfills_legacy_objective_wait_as_authoritative_dependency() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-wait-backfill".to_string(),
                title: "Agent".to_string(),
                root_context_id: "context-wait-backfill".to_string(),
            },
            NewCognitiveContext {
                id: "context-wait-backfill".to_string(),
                agent_id: "agent-wait-backfill".to_string(),
                title: "Context".to_string(),
            },
            NewSession {
                id: "session-wait-backfill".to_string(),
                agent_id: "agent-wait-backfill".to_string(),
                context_id: "context-wait-backfill".to_string(),
                parent_session_id: None,
                title: "Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-wait-backfill".to_string(),
            agent_id: "agent-wait-backfill".to_string(),
            context_id: "context-wait-backfill".to_string(),
            coordinator_session_id: "session-wait-backfill".to_string(),
            delivery_session_id: "session-wait-backfill".to_string(),
            parent_objective_id: None,
            source_event_id: "source-wait-backfill".to_string(),
            initiating_principal_id: None,
            stated_objective: "验证旧 wait 启动迁移".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let wait = ObjectiveWaitCondition::UserInput {
        request_id: None,
        session_id: objective.coordinator_session_id.clone(),
    };
    sqlx::query(
        "UPDATE objectives SET wait_condition_json = ?, revision = revision + 1 WHERE id = ?",
    )
    .bind(serde_json::to_string(&wait).unwrap())
    .bind(&objective.id)
    .execute(&store.pool)
    .await
    .unwrap();
    assert!(store
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
            owner_id: Some(objective.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    store.pool.close().await;

    let reopened = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let dependencies = reopened
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
            owner_id: Some(objective.id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(dependencies.len(), 1);
    assert_eq!(
        dependencies[0].dependency_kind,
        SchedulerDependencyKind::UserInput
    );
    assert_eq!(dependencies[0].dependency_generation, 2);
    assert_eq!(dependencies[0].status, SchedulerDependencyStatus::Pending);
}

#[tokio::test]
async fn mind_projection_commit_is_atomic_and_cas_fenced() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "projection-context".to_string(),
            agent_id: "projection-agent".to_string(),
            title: "Projection Context".to_string(),
        })
        .await
        .unwrap();

    let initial_state = MindState::default();
    let initialized = store
        .initialize_context_state(
            "projection-context",
            &initial_state,
            &context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    assert_eq!(initialized.revision, 0);

    let next_state = MindState {
        version: 1,
        retired: BTreeSet::from(["r1".to_string()]),
        ..MindState::default()
    };
    let event = Event::new(
        "projection-event-1".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "projection-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let plan = ContextMutationPlan {
        context_id: "projection-context".to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: context_state_hash(&initial_state).unwrap(),
        next_state_hash: context_state_hash(&next_state).unwrap(),
        mutations: vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::Retired("r1".to_string()),
            order: None,
        }],
    };
    let committed = store
        .commit_context_mutation_transaction(
            &event,
            &[],
            &SessionProjectionMutation::default(),
            &plan,
            &next_state,
            &context_state_commitment(&next_state).unwrap(),
            &[],
        )
        .await
        .unwrap();
    assert!(matches!(
        committed,
        ContextStateCommit::Committed {
            head: ContextStateHead { revision: 1, .. }
        }
    ));

    let stale_state = MindState {
        version: 1,
        retired: BTreeSet::from(["stale".to_string()]),
        ..MindState::default()
    };
    let stale_event = Event::new(
        "projection-event-stale".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "projection-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let stale_plan = ContextMutationPlan {
        context_id: "projection-context".to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: context_state_hash(&initial_state).unwrap(),
        next_state_hash: context_state_hash(&stale_state).unwrap(),
        mutations: vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::Retired("stale".to_string()),
            order: None,
        }],
    };
    let stale = store
        .commit_context_mutation_transaction(
            &stale_event,
            &[],
            &SessionProjectionMutation::default(),
            &stale_plan,
            &stale_state,
            &context_state_commitment(&stale_state).unwrap(),
            &[],
        )
        .await
        .unwrap();
    assert_eq!(
        stale,
        ContextStateCommit::Conflict {
            current_revision: Some(1)
        }
    );
    let projection = store
        .get_context_state("projection-context")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        projection.state_hash,
        context_state_hash(&next_state).unwrap()
    );
    let events = store
        .query(QueryFilter {
            context_id: Some("projection-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].id, event.id);
}

#[tokio::test]
async fn context_db_is_authoritative_while_trajectory_and_control_commit_atomically() {
    use crate::orchestrator::context::{ContextFrame, FrameIdentityProvenance, MindState};
    fn state_hash(state: &MindState) -> String {
        crate::orchestrator::context::mind_state_hash(state).unwrap()
    }

    fn mutation_plan(
        current: &MindState,
        next: &MindState,
        mutations: Vec<crate::context_store::ContextStateMutation>,
    ) -> crate::context_store::ContextMutationPlan {
        crate::context_store::ContextMutationPlan {
            context_id: "context-db-runtime-context".to_string(),
            expected_revision: current.version,
            next_revision: next.version,
            expected_state_hash: state_hash(current),
            next_state_hash: state_hash(next),
            mutations,
        }
    }

    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new_with_config(
        tmp_file.path().to_str().unwrap(),
        &SqliteStorageConfig::default(),
    )
    .await
    .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-db-runtime-context".to_string(),
            agent_id: "context-db-runtime-agent".to_string(),
            title: "ContextDB Runtime Context".to_string(),
        })
        .await
        .unwrap();

    let initial_state = MindState::default();
    let initialized = store
        .initialize_context_state(
            "context-db-runtime-context",
            &initial_state,
            &crate::context_store::context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    assert_eq!(initialized.state, initial_state);

    // A syntactically valid plan may still be semantically incomplete.
    // The ContextDB Merkle commitment must reject it inside the same
    // transaction rather than advancing metadata to a state whose AST was
    // never persisted.
    let mut omitted_state = initial_state.clone();
    omitted_state.version = 1;
    omitted_state
        .protected
        .insert("omitted-protected-frame".to_string());
    let omitted_event = Event::new(
        "context-db-runtime-event-omitted".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "context-db-runtime-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let omitted_plan = mutation_plan(&initial_state, &omitted_state, Vec::new());
    let omitted = store
        .commit_context_mutation_transaction(
            &omitted_event,
            &[],
            &SessionProjectionMutation::default(),
            &omitted_plan,
            &omitted_state,
            &crate::context_store::context_state_commitment(&omitted_state).unwrap(),
            &[],
        )
        .await
        .unwrap_err();
    assert!(
        omitted
            .to_string()
            .contains("Context Mutation commits native state"),
        "unexpected incomplete-plan rejection: {omitted}"
    );
    assert_eq!(
        store
            .get_context_state("context-db-runtime-context")
            .await
            .unwrap()
            .unwrap()
            .state,
        initial_state
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(omitted_event.id),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());

    let observation = Event::new(
        "context-db-runtime-observation".to_string(),
        "User-Test".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "context-db-runtime-context",
            "session_id": "context-db-runtime-session",
            "text": "ContextDB must retain Session Projection semantics"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(observation.clone()).await.unwrap();
    let selected_sessions = vec!["context-db-runtime-session".to_string()];
    assert_eq!(
        store
            .query_session_projections("context-db-runtime-context", &selected_sessions, true,)
            .await
            .unwrap()
            .len(),
        1
    );

    let next_state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "durable-frame".to_string(),
            body: "(fact (source runtime-integration-test))".to_string(),
            sources: vec!["context-db-runtime-event-1".to_string()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        retired: BTreeSet::from([observation.id.clone()]),
        ..Default::default()
    };
    let event = Event::new(
        "context-db-runtime-event-1".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "context-db-runtime-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let first_plan = mutation_plan(
        &initial_state,
        &next_state,
        vec![
            crate::context_store::ContextStateMutation::Upsert {
                value: crate::context_store::ContextNodeValue::Frame(next_state.frames[0].clone()),
                order: Some(0),
            },
            crate::context_store::ContextStateMutation::Upsert {
                value: crate::context_store::ContextNodeValue::Retired(observation.id.clone()),
                order: None,
            },
        ],
    );
    let committed = store
        .commit_context_mutation_transaction(
            &event,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: vec![observation.id.clone()],
                restored_event_ids: Vec::new(),
            },
            &first_plan,
            &next_state,
            &crate::context_store::context_state_commitment(&next_state).unwrap(),
            &[],
        )
        .await
        .unwrap();
    assert!(matches!(
        committed,
        ContextStateCommit::Committed {
            head: crate::context_store::ContextStateHead { revision: 1, .. }
        }
    ));
    assert!(store
        .query_session_projections("context-db-runtime-context", &selected_sessions, true,)
        .await
        .unwrap()
        .is_empty());

    // ContextDB is mutated before the Agent Trajectory fact is appended
    // in the same SQLite transaction. Force that later append to fail and
    // prove every preceding AST/control mutation rolls back with it.
    let mut rejected_state = next_state.clone();
    rejected_state.version = 2;
    rejected_state.frames[0].body = "(fact rejected)".to_string();
    rejected_state.frames[0].revision = 2;
    rejected_state.frames[0].updated_version = 2;
    let rejected_event = Event::new(
        "context-db-runtime-event-rejected".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "context-db-runtime-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    store
        .append(Event::new(
            rejected_event.id.clone(),
            "conflicting-test-actor".to_string(),
            "test-conflict".to_string(),
            "test/conflict".to_string(),
            serde_json::Map::new(),
        ))
        .await
        .unwrap();
    let rejected_plan = mutation_plan(
        &next_state,
        &rejected_state,
        vec![
            crate::context_store::ContextStateMutation::Upsert {
                value: crate::context_store::ContextNodeValue::Frame(
                    rejected_state.frames[0].clone(),
                ),
                order: Some(0),
            },
            crate::context_store::ContextStateMutation::Remove {
                collection: crate::context_store::ContextCollection::Retired,
                logical_id: observation.id.clone(),
            },
        ],
    );
    let rejected = store
        .commit_context_mutation_transaction(
            &rejected_event,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: Vec::new(),
                restored_event_ids: vec![observation.id.clone()],
            },
            &rejected_plan,
            &rejected_state,
            &crate::context_store::context_state_commitment(&rejected_state).unwrap(),
            &[],
        )
        .await;
    assert!(rejected.is_err());
    assert_eq!(
        store
            .get_context_state("context-db-runtime-context")
            .await
            .unwrap()
            .unwrap()
            .state,
        next_state
    );
    assert!(
        store
            .query_session_projections("context-db-runtime-context", &selected_sessions, true,)
            .await
            .unwrap()
            .is_empty(),
        "a later Agent Trajectory failure must roll back Session Projection restoration"
    );

    let mut final_state = next_state.clone();
    final_state.version = 2;
    final_state.frames[0].body = "(fact accepted)".to_string();
    final_state.frames[0].revision = 2;
    final_state.frames[0].updated_version = 2;
    final_state.retired.clear();
    let final_state_hash = state_hash(&final_state);
    let second_event = Event::new(
        "context-db-runtime-event-2".to_string(),
        "Agent-Context".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "context-db-runtime-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let second_plan = mutation_plan(
        &next_state,
        &final_state,
        vec![
            crate::context_store::ContextStateMutation::Upsert {
                value: crate::context_store::ContextNodeValue::Frame(final_state.frames[0].clone()),
                order: Some(0),
            },
            crate::context_store::ContextStateMutation::Remove {
                collection: crate::context_store::ContextCollection::Retired,
                logical_id: observation.id.clone(),
            },
        ],
    );
    store
        .commit_context_mutation_transaction(
            &second_event,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: Vec::new(),
                restored_event_ids: vec![observation.id.clone()],
            },
            &second_plan,
            &final_state,
            &crate::context_store::context_state_commitment(&final_state).unwrap(),
            &[RecallDocument {
                context_id: "context-db-runtime-context".to_string(),
                document_kind: RecallDocumentKind::Frame,
                document_id: "durable-frame".to_string(),
                revision: 2,
                searchable_text: "accepted ContextDB Frame for Recall".to_string(),
                legacy_searchable_chunks: Vec::new(),
                preview: "accepted ContextDB Frame".to_string(),
                retired: false,
                updated_sequence: 2,
                state_hash: final_state_hash,
            }],
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .query_session_projections("context-db-runtime-context", &selected_sessions, true,)
            .await
            .unwrap()
            .iter()
            .filter(|event| event.id == observation.id)
            .count(),
        1,
        "restoring one Observation must restore its Session Projection exactly once"
    );
    loop {
        let batch = store
            .project_recall_outbox_batch("context-db-runtime-recall-worker", 32)
            .await
            .unwrap();
        if batch.claimed == 0 {
            break;
        }
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            r#"SELECT COUNT(*) FROM recall_documents
               WHERE context_id = ? AND document_kind = 'frame'
                 AND document_id = ?"#,
        )
        .bind("context-db-runtime-context")
        .bind("durable-frame")
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        1,
        "ContextDB commits must preserve the existing Recall projection path"
    );
    assert!(store
        .search_recall_documents("context-db-runtime-context", "accepted", 8)
        .await
        .unwrap()
        .iter()
        .any(|hit| hit.document_id == "durable-frame"));

    let repeated_initialization = store
        .initialize_context_state(
            "context-db-runtime-context",
            &initial_state,
            &crate::context_store::context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    assert_eq!(
        repeated_initialization.state, final_state,
        "initialization must never replace an existing authoritative ContextDB Mind"
    );
    let structural_rows = sqlx::query(
        r#"SELECT node_id, node_revision
           FROM contextdb_nodes
           WHERE context_id = ?
             AND (node_id = 'morphz/frames' OR parent_id = 'morphz/frames')
           ORDER BY node_id"#,
    )
    .bind("context-db-runtime-context")
    .fetch_all(&store.pool)
    .await
    .unwrap();
    assert_eq!(structural_rows.len(), 2);
    assert_eq!(
        structural_rows
            .iter()
            .find(|row| row.get::<String, _>("node_id") == "morphz/frames")
            .unwrap()
            .get::<i64, _>("node_revision"),
        1,
        "an unchanged parent Node must not be rewritten"
    );
    assert_eq!(
        structural_rows
            .iter()
            .find(|row| row.get::<String, _>("node_id") != "morphz/frames")
            .unwrap()
            .get::<i64, _>("node_revision"),
        2,
        "only the changed Frame leaf should advance"
    );

    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mind_snapshots WHERE context_id = ?",)
            .bind("context-db-runtime-context")
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        0,
        "ordinary native Context mutations must not materialize full-state JSON snapshots",
    );

    let authoritative = store
        .get_context_state("context-db-runtime-context")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(authoritative.state, final_state);
    assert_eq!(
        authoritative.head_event_id.as_deref(),
        Some(second_event.id.as_str())
    );
    let directory_request = ContextRuntimeDirectoryRequest {
        context_id: "context-db-runtime-context".to_string(),
        active_session_id: "no-session-required-for-this-read".to_string(),
        active_after: Utc::now() - chrono::Duration::hours(24),
        max_full_sessions: 50,
        max_metadata_sessions: 50,
        known_context_state_revision: None,
        session_filter: ContextRuntimeSessionFilter::default(),
    };
    let directory = store
        .read_context_runtime_directory_snapshot(&directory_request)
        .await
        .unwrap()
        .unwrap();
    let directory_revision = directory.revision.clone();
    let directory_head = directory
        .context_state_head
        .clone()
        .expect("ContextDB directory must expose its Runtime Mind head");
    assert_eq!(directory.context_state.unwrap().state, final_state);
    let mut resident_directory_request = directory_request;
    resident_directory_request.known_context_state_revision = Some(directory_head.revision);
    let resident_directory = store
        .read_context_runtime_directory_snapshot(&resident_directory_request)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resident_directory.context_state_head, Some(directory_head));
    assert!(resident_directory.context_state.is_none());
    assert_eq!(resident_directory.revision, directory_revision);
    let resident_encoding = store
        .read_context_encoding_state_snapshot(
            "context-db-runtime-context",
            &[],
            true,
            Some(final_state.version),
        )
        .await
        .unwrap();
    assert_eq!(
        resident_encoding
            .context_state_head
            .as_ref()
            .map(|head| head.revision),
        Some(final_state.version)
    );
    assert!(
        resident_encoding.context_state.is_none(),
        "a matching resident revision must not reconstruct ContextDB Nodes"
    );
    let heads = store
        .list_context_state_summaries(&["context-db-runtime-context".to_string()])
        .await
        .unwrap();
    assert_eq!(heads.len(), 1);
    assert_eq!(heads[0].revision, final_state.version);

    let trajectory = store
        .query(QueryFilter {
            context_id: Some("context-db-runtime-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(trajectory.len(), 3);
    assert_eq!(trajectory[0].id, observation.id);
    assert_eq!(trajectory[1].id, event.id);
    assert_eq!(trajectory[2].id, second_event.id);

    // The optimized Runtime loader skips the public full-tree rendering,
    // but it must still reject a physically altered stable Node identity.
    let frame_node_id = sqlx::query_scalar::<_, String>(
        r#"SELECT node_id FROM contextdb_nodes
           WHERE context_id = ? AND parent_id = 'morphz/frames'"#,
    )
    .bind("context-db-runtime-context")
    .fetch_one(&store.pool)
    .await
    .unwrap();
    let corrupted_frame_node_id = format!("{frame_node_id}-corrupt");
    sqlx::query(
        r#"UPDATE contextdb_nodes SET node_id = ?
           WHERE context_id = ? AND node_id = ?"#,
    )
    .bind(&corrupted_frame_node_id)
    .bind("context-db-runtime-context")
    .bind(&frame_node_id)
    .execute(&store.pool)
    .await
    .unwrap();
    let corruption = store
        .get_context_state("context-db-runtime-context")
        .await
        .unwrap_err();
    assert!(
        corruption.to_string().contains("Node identity")
            || corruption.to_string().contains("subtree hash is invalid"),
        "stable Node identity corruption must fail closed at identity or Merkle validation: {corruption}"
    );
    sqlx::query(
        r#"UPDATE contextdb_nodes SET node_id = ?
           WHERE context_id = ? AND node_id = ?"#,
    )
    .bind(&frame_node_id)
    .bind("context-db-runtime-context")
    .bind(&corrupted_frame_node_id)
    .execute(&store.pool)
    .await
    .unwrap();

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new_with_config(
        tmp_file.path().to_str().unwrap(),
        &SqliteStorageConfig::default(),
    )
    .await
    .unwrap();
    let after_restart = restarted
        .get_context_state("context-db-runtime-context")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_restart.state, final_state);
    assert_eq!(
        restarted
            .query(QueryFilter {
                context_id: Some("context-db-runtime-context".to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        3
    );
}

#[tokio::test]
async fn context_db_writer_reservation_prevents_busy_snapshot_and_preserves_cas() {
    use crate::context_store::{
        context_state_commitment, context_state_hash, ContextMutationPlan, ContextNodeValue,
        ContextStateMutation,
    };
    use crate::orchestrator::context::MindState;

    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let context_id = "context-db-writer-reservation";
    let store = SqliteStore::new_with_config(path, &SqliteStorageConfig::default())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "context-db-writer-agent".to_string(),
            title: "Context writer reservation".to_string(),
        })
        .await
        .unwrap();
    let initial = MindState::default();
    store
        .initialize_context_state(
            context_id,
            &initial,
            &context_state_commitment(&initial).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    let next = MindState {
        version: 1,
        retired: BTreeSet::from(["completed-old-observation".to_string()]),
        ..initial.clone()
    };
    let plan = ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: context_state_hash(&initial).unwrap(),
        next_state_hash: context_state_hash(&next).unwrap(),
        mutations: vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::Retired("completed-old-observation".to_string()),
            order: None,
        }],
    };
    let next_commitment = context_state_commitment(&next).unwrap();
    let adapter = &store.context_db;
    let mut writer = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::ZERO),
    )
    .await
    .unwrap();

    // Reproduce the original failure without timing: take a ContextDB
    // snapshot, commit another Runtime row, then try the actual mutation.
    let mut deferred = store.pool.begin().await.unwrap();
    assert_eq!(
        adapter
            .load_context_state_in_transaction(&mut deferred, context_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        initial
    );
    sqlx::query("UPDATE cognitive_contexts SET title = 'concurrent writer' WHERE id = ?")
        .bind(context_id)
        .execute(&mut writer)
        .await
        .unwrap();
    let error = adapter
        .apply_mutation_plan_in_transaction(
            &mut deferred,
            &plan,
            &next,
            &next_commitment,
            "context-db-stale-snapshot",
            Utc::now(),
        )
        .await
        .unwrap_err();
    let crate::context_db::ContextDbError::Storage(sqlx::Error::Database(error)) = error else {
        panic!("expected SQLite BUSY_SNAPSHOT from the stale read transaction");
    };
    assert_eq!(error.code().as_deref(), Some("517"));
    deferred.rollback().await.unwrap();

    // Exercise the same writer reservation used by both Runtime commit
    // entry points. A competing write cannot invalidate its read snapshot.
    let mut reserved = store.begin_context_write_transaction().await.unwrap();
    assert_eq!(
        adapter
            .load_context_state_in_transaction(&mut reserved, context_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        initial
    );
    let error = sqlx::query("UPDATE cognitive_contexts SET title = 'must wait' WHERE id = ?")
        .bind(context_id)
        .execute(&mut writer)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("5")
    );
    reserved.rollback().await.unwrap();

    let event = Event::new(
        "context-db-writer-committed".to_string(),
        "Agent-Context".to_string(),
        crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": context_id})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &event,
                &[],
                &SessionProjectionMutation::default(),
                &plan,
                &next,
                &next_commitment,
                &[],
            )
            .await
            .unwrap(),
        ContextStateCommit::Committed { .. }
    ));
    assert_eq!(
        store
            .get_context_state(context_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        next
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM events WHERE id = ?")
            .bind(&event.id)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1
    );
    let receipts = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM contextdb_receipts WHERE context_id = ?",
    )
    .bind(context_id)
    .fetch_one(&store.pool)
    .await
    .unwrap();

    let mut stale_event = event.clone();
    stale_event.id = "context-db-writer-stale-cas".to_string();
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &stale_event,
                &[],
                &SessionProjectionMutation::default(),
                &plan,
                &next,
                &next_commitment,
                &[],
            )
            .await
            .unwrap(),
        ContextStateCommit::Conflict {
            current_revision: Some(1)
        }
    ));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM events WHERE id = ?")
            .bind(&stale_event.id)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM contextdb_receipts WHERE context_id = ?",
        )
        .bind(context_id)
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        receipts,
        "a stale semantic revision must not become a receipt or retry a changed request"
    );
}

#[tokio::test]
async fn context_db_periodic_snapshot_boundary_is_atomic_sparse_and_restartable() {
    use crate::context_store::{
        context_state_commitment, ContextMutationPlan, ContextNodeValue, ContextStateMutation,
    };
    use crate::orchestrator::context::{ContextMutationClocks, MindState};

    fn hash(state: &MindState) -> String {
        crate::context_store::context_state_hash(state).unwrap()
    }

    fn plan(context_id: &str, current: &MindState, next: &MindState) -> ContextMutationPlan {
        ContextMutationPlan {
            context_id: context_id.to_string(),
            expected_revision: current.version,
            next_revision: next.version,
            expected_state_hash: hash(current),
            next_state_hash: hash(next),
            mutations: vec![ContextStateMutation::Upsert {
                value: ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
                order: None,
            }],
        }
    }

    fn event(id: &str, context_id: &str) -> Event {
        Event::new(
            id.to_string(),
            "ContextDB-Snapshot-Test".to_string(),
            crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
            "chat/context_tx_committed".to_string(),
            serde_json::json!({"context_id": context_id})
                .as_object()
                .unwrap()
                .clone(),
        )
    }

    let tmp_file = TempSqliteDb::new().unwrap();
    let context_id = "context-db-snapshot-boundary";
    let store = SqliteStore::new_with_config(
        tmp_file.path().to_str().unwrap(),
        &SqliteStorageConfig::default(),
    )
    .await
    .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "context-db-snapshot-agent".to_string(),
            title: "ContextDB Snapshot Boundary".to_string(),
        })
        .await
        .unwrap();

    // Revision 63 represents an explicit imported state. The periodic
    // snapshot policy applies to the following native 63 -> 64 mutation,
    // not to initialization itself.
    let at_63 = MindState {
        version: 63,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 63,
            ..ContextMutationClocks::default()
        },
        ..MindState::default()
    };
    store
        .initialize_context_state(
            context_id,
            &at_63,
            &context_state_commitment(&at_63).unwrap(),
            Some("import-at-63"),
            &[],
        )
        .await
        .unwrap();

    let at_64 = MindState {
        version: 64,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 64,
            ..at_63.mutation_clocks.clone()
        },
        ..at_63.clone()
    };
    let rejected_event = event("context-db-snapshot-rejected-64", context_id);
    store
        .append(Event::new(
            rejected_event.id.clone(),
            "Conflicting-Actor".to_string(),
            "test-conflict".to_string(),
            "test/conflict".to_string(),
            serde_json::Map::new(),
        ))
        .await
        .unwrap();
    let rejected = store
        .commit_context_mutation_transaction(
            &rejected_event,
            &[],
            &SessionProjectionMutation::default(),
            &plan(context_id, &at_63, &at_64),
            &at_64,
            &context_state_commitment(&at_64).unwrap(),
            &[],
        )
        .await;
    assert!(rejected.is_err());
    assert_eq!(
        store
            .get_context_state(context_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        at_63,
        "a failure after the native AST mutation must roll the revision-64 boundary back",
    );
    assert!(store
        .get_latest_context_snapshot(context_id)
        .await
        .unwrap()
        .is_none());

    let event_64 = event("context-db-snapshot-event-64", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &event_64,
                &[],
                &SessionProjectionMutation::default(),
                &plan(context_id, &at_63, &at_64),
                &at_64,
                &context_state_commitment(&at_64).unwrap(),
                &[],
            )
            .await
            .unwrap(),
        ContextStateCommit::Committed { .. }
    ));
    let snapshot_64 = store
        .get_latest_context_snapshot(context_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snapshot_64.revision, 64);
    assert_eq!(snapshot_64.state, serde_json::to_value(&at_64).unwrap());
    assert_eq!(snapshot_64.state_hash, hash(&at_64));
    assert_eq!(snapshot_64.head_event_id, event_64.id);

    let at_65 = MindState {
        version: 65,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 65,
            ..at_64.mutation_clocks.clone()
        },
        ..at_64.clone()
    };
    let event_65 = event("context-db-snapshot-event-65", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &event_65,
                &[],
                &SessionProjectionMutation::default(),
                &plan(context_id, &at_64, &at_65),
                &at_65,
                &context_state_commitment(&at_65).unwrap(),
                &[],
            )
            .await
            .unwrap(),
        ContextStateCommit::Committed { .. }
    ));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mind_snapshots WHERE context_id = ?",)
            .bind(context_id)
            .fetch_one(&store.pool)
            .await
            .unwrap(),
        1,
        "the ordinary revision after a periodic boundary must not rewrite a full snapshot",
    );

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new_with_config(
        tmp_file.path().to_str().unwrap(),
        &SqliteStorageConfig::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        restarted
            .get_context_state(context_id)
            .await
            .unwrap()
            .unwrap()
            .state,
        at_65,
    );
    assert_eq!(
        restarted
            .get_latest_context_snapshot(context_id)
            .await
            .unwrap()
            .unwrap(),
        snapshot_64,
    );
}

#[tokio::test]
async fn session_projection_tracks_append_retire_restore_atomically() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "session-projection-context".to_string(),
            agent_id: "session-projection-agent".to_string(),
            title: "Session Projection Context".to_string(),
        })
        .await
        .unwrap();
    let context_db_initial = crate::orchestrator::context::MindState::default();
    store
        .initialize_context_state(
            "session-projection-context",
            &context_db_initial,
            &crate::context_store::context_state_commitment(&context_db_initial).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();

    let observation = Event::new(
        "session-observation-1".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        [
            (
                "context_id".to_string(),
                serde_json::json!("session-projection-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("session-projection-session"),
            ),
            ("text".to_string(), serde_json::json!("keep me")),
        ]
        .into_iter()
        .collect(),
    );
    let other_observation = Event::new(
        "session-observation-other-context".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        [
            (
                "context_id".to_string(),
                serde_json::json!("session-projection-other-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("session-projection-other-session"),
            ),
            ("text".to_string(), serde_json::json!("other context")),
        ]
        .into_iter()
        .collect(),
    );
    store.append(observation.clone()).await.unwrap();
    store.append(other_observation.clone()).await.unwrap();
    let selected = vec!["session-projection-session".to_string()];
    assert_eq!(
        store
            .query_session_projections("session-projection-context", &selected, true,)
            .await
            .unwrap()
            .len(),
        1
    );

    let retire = Event::new(
        "session-projection-retire".to_string(),
        "Agent-Context".to_string(),
        crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "session-projection-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let retired_state = crate::orchestrator::context::MindState {
        version: 1,
        retired: [observation.id.clone()].into_iter().collect(),
        ..Default::default()
    };
    let retire_plan = crate::context_store::ContextMutationPlan {
        context_id: "session-projection-context".to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: crate::context_store::context_state_hash(&context_db_initial).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&retired_state).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Upsert {
            value: crate::context_store::ContextNodeValue::Retired(observation.id.clone()),
            order: None,
        }],
    };
    store
        .commit_context_mutation_transaction(
            &retire,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: vec![observation.id.clone(), other_observation.id.clone()],
                restored_event_ids: vec![],
            },
            &retire_plan,
            &retired_state,
            &crate::context_store::context_state_commitment(&retired_state).unwrap(),
            &[],
        )
        .await
        .unwrap();
    assert!(store
        .query_session_projections("session-projection-context", &selected, true)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .query_session_projections(
                "session-projection-other-context",
                &["session-projection-other-session".to_string()],
                true,
            )
            .await
            .unwrap()
            .iter()
            .filter(|event| event.id == other_observation.id)
            .count(),
        1,
        "one Context transaction must not mutate another Context's Projection",
    );

    // Idempotently writing an already committed persisted Event must not
    // implicitly restore an Observation which the Agent retired later.
    store.append(observation.clone()).await.unwrap();
    assert!(store
        .query_session_projections("session-projection-context", &selected, true)
        .await
        .unwrap()
        .is_empty());

    let restore = Event::new(
        "session-projection-restore".to_string(),
        "Agent-Context".to_string(),
        crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": "session-projection-context"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let restored_state = crate::orchestrator::context::MindState {
        version: 2,
        ..Default::default()
    };
    let restore_plan = crate::context_store::ContextMutationPlan {
        context_id: "session-projection-context".to_string(),
        expected_revision: 1,
        next_revision: 2,
        expected_state_hash: crate::context_store::context_state_hash(&retired_state).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&restored_state).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Remove {
            collection: crate::context_store::ContextCollection::Retired,
            logical_id: observation.id.clone(),
        }],
    };
    store
        .commit_context_mutation_transaction(
            &restore,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: vec![],
                restored_event_ids: vec![observation.id.clone()],
            },
            &restore_plan,
            &restored_state,
            &crate::context_store::context_state_commitment(&restored_state).unwrap(),
            &[],
        )
        .await
        .unwrap();
    let restored = store
        .query_session_projections("session-projection-context", &selected, true)
        .await
        .unwrap();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].id, observation.id);
}

#[tokio::test]
async fn session_projection_migration_backfills_active_and_preserves_retired() {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let context_id = "session-projection-migration-context";
    let session_id = "session-projection-migration-session";
    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "session-projection-migration-agent".to_string(),
            title: "Session Projection Migration".to_string(),
        })
        .await
        .unwrap();
    let initial_state = crate::orchestrator::context::MindState::default();
    store
        .initialize_context_state(
            context_id,
            &initial_state,
            &crate::context_store::context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    let observation = |id: &str, text: &str| {
        Event::new(
            id.to_string(),
            "User".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": context_id,
                "session_id": session_id,
                "text": text
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    let retired = observation("projection-migration-retired", "retired");
    let active = observation("projection-migration-active", "active");
    store.append(retired.clone()).await.unwrap();
    store.append(active.clone()).await.unwrap();
    let transaction = Event::new(
        "projection-migration-tx".to_string(),
        "Agent-Context".to_string(),
        crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": context_id})
            .as_object()
            .unwrap()
            .clone(),
    );
    let next_state = crate::orchestrator::context::MindState {
        version: 1,
        retired: [retired.id.clone()].into_iter().collect(),
        ..Default::default()
    };
    let plan = crate::context_store::ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: crate::context_store::context_state_hash(&initial_state).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&next_state).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Upsert {
            value: crate::context_store::ContextNodeValue::Retired(retired.id.clone()),
            order: None,
        }],
    };
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &transaction,
                &[],
                &SessionProjectionMutation {
                    retired_event_ids: vec![retired.id.clone()],
                    restored_event_ids: Vec::new(),
                },
                &plan,
                &next_state,
                &crate::context_store::context_state_commitment(&next_state).unwrap(),
                &[],
            )
            .await
            .unwrap(),
        ContextStateCommit::Committed { .. }
    ));

    // Simulate a pre-migration database: immutable Events and current
    // Mind Projection exist, while the derived Session Projection does not.
    sqlx::query("DELETE FROM session_projections")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(SESSION_PROJECTION_MIGRATION)
        .execute(&store.pool)
        .await
        .unwrap();
    store.pool.close().await;

    let reopened = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let projected = reopened
        .query_session_projections(context_id, &[session_id.to_string()], true)
        .await
        .unwrap();
    assert!(projected.iter().any(|event| event.id == active.id));
    assert!(projected.iter().all(|event| event.id != retired.id));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?",)
            .bind(SESSION_PROJECTION_MIGRATION)
            .fetch_one(&reopened.pool)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn tool_call_history_migration_backfills_active_calls_and_preserves_retirement() {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let context_id = "tool-history-migration-context";
    let session_id = "tool-history-migration-session";
    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.to_string(),
            agent_id: "tool-history-migration-agent".to_string(),
            title: "Tool History Migration".to_string(),
        })
        .await
        .unwrap();
    let initial_state = crate::orchestrator::context::MindState::default();
    store
        .initialize_context_state(
            context_id,
            &initial_state,
            &crate::context_store::context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    let call = |id: &str, tool_name: &str| {
        Event::new(
            id.to_string(),
            "Agent-Morphz".to_string(),
            crate::event::TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            serde_json::json!({
                "context_id": context_id,
                "session_id": session_id,
                "attempt_id": format!("attempt-{id}"),
                "text": "",
                "tool_calls": [{
                    "id": format!("tool-{id}"),
                    "function": {"name": tool_name, "arguments": "{}"}
                }]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    let retired = call("tool-history-retired", "search");
    let active = call("tool-history-active", "read");
    store.append(retired.clone()).await.unwrap();
    store.append(active.clone()).await.unwrap();

    let transaction = Event::new(
        "tool-history-retire-tx".to_string(),
        "Agent-Context".to_string(),
        crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        serde_json::json!({"context_id": context_id})
            .as_object()
            .unwrap()
            .clone(),
    );
    let next_state = crate::orchestrator::context::MindState {
        version: 1,
        retired: [retired.id.clone()].into_iter().collect(),
        ..Default::default()
    };
    let plan = crate::context_store::ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: crate::context_store::context_state_hash(&initial_state).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&next_state).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Upsert {
            value: crate::context_store::ContextNodeValue::Retired(retired.id.clone()),
            order: None,
        }],
    };
    store
        .commit_context_mutation_transaction(
            &transaction,
            &[],
            &SessionProjectionMutation {
                retired_event_ids: vec![retired.id.clone()],
                restored_event_ids: Vec::new(),
            },
            &plan,
            &next_state,
            &crate::context_store::context_state_commitment(&next_state).unwrap(),
            &[],
        )
        .await
        .unwrap();

    sqlx::query("DELETE FROM session_projections WHERE event_id IN (?, ?)")
        .bind(&retired.id)
        .bind(&active.id)
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM recall_projection_outbox WHERE document_id IN (?, ?)")
        .bind(&retired.id)
        .bind(&active.id)
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(TOOL_CALL_HISTORY_MIGRATION)
        .execute(&store.pool)
        .await
        .unwrap();
    store.pool.close().await;

    let reopened = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let projected = reopened
        .query_session_projections(context_id, &[session_id.to_string()], true)
        .await
        .unwrap();
    assert!(projected.iter().any(|event| event.id == active.id));
    assert!(projected.iter().all(|event| event.id != retired.id));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_projection_outbox WHERE document_id = ?",
        )
        .bind(&active.id)
        .fetch_one(&reopened.pool)
        .await
        .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM recall_projection_outbox WHERE document_id = ?",
        )
        .bind(&retired.id)
        .fetch_one(&reopened.pool)
        .await
        .unwrap(),
        0
    );
}

#[tokio::test]
async fn principal_encounter_migration_prevents_returning_principal_from_becoming_first_seen() {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "encounter-migration-agent".to_string(),
                title: "Encounter Migration Agent".to_string(),
                root_context_id: "encounter-migration-context".to_string(),
            },
            NewCognitiveContext {
                id: "encounter-migration-context".to_string(),
                agent_id: "encounter-migration-agent".to_string(),
                title: "Encounter Migration Context".to_string(),
            },
            NewSession {
                id: "encounter-migration-session".to_string(),
                agent_id: "encounter-migration-agent".to_string(),
                context_id: "encounter-migration-context".to_string(),
                parent_session_id: None,
                title: "Encounter Migration Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .ensure_principal(NewPrincipal {
            id: "encounter-migration-principal".to_string(),
            provider_id: "test".to_string(),
            assurance: "verified".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal(
            "encounter-migration-session",
            "encounter-migration-principal",
        )
        .await
        .unwrap();
    let legacy = Event::new(
        "encounter-migration-legacy-event".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "encounter-migration-context",
            "session_id": "encounter-migration-session",
            "principal_id": "encounter-migration-principal",
            "text": "legacy authenticated interaction"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(legacy.clone()).await.unwrap();

    sqlx::query("DELETE FROM principal_context_encounters")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(PRINCIPAL_CONTEXT_ENCOUNTERS_MIGRATION)
        .execute(&store.pool)
        .await
        .unwrap();
    store.pool.close().await;

    let reopened = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let returning = Event::new(
        "encounter-migration-returning-event".to_string(),
        "User".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "encounter-migration-context",
            "session_id": "encounter-migration-session",
            "principal_id": "encounter-migration-principal",
            "text": "returning after upgrade"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let claimed = reopened
        .claim_message(
            "encounter-migration-session",
            "encounter-migration-returning-client",
            &returning,
            MessageDispatchMode::Parallel,
        )
        .await
        .unwrap();
    let returning = match claimed {
        MessageClaim::Accepted { event, .. } => event,
        other => panic!("unexpected returning message claim: {other:?}"),
    };
    assert!(!returning
        .payload
        .contains_key("principal_first_seen_in_context"));
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT first_event_id FROM principal_context_encounters WHERE context_id = ? AND principal_id = ?",
        )
        .bind("encounter-migration-context")
        .bind("encounter-migration-principal")
        .fetch_one(&reopened.pool)
        .await
        .unwrap(),
        legacy.id
    );
}

#[tokio::test]
async fn independent_sqlite_stores_share_leases_and_context_cas() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap().to_string();
    let bootstrap = SqliteStore::new(&path).await.unwrap();
    bootstrap
        .create_test_context(NewCognitiveContext {
            id: "sqlite-shared-context".to_string(),
            agent_id: "sqlite-shared-agent".to_string(),
            title: "SQLite Shared Context".to_string(),
        })
        .await
        .unwrap();
    let initial_state = crate::orchestrator::context::MindState::default();
    bootstrap
        .initialize_context_state(
            "sqlite-shared-context",
            &initial_state,
            &crate::context_store::context_state_commitment(&initial_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    bootstrap.pool.close().await;

    let (first, second) = tokio::join!(SqliteStore::new(&path), SqliteStore::new(&path));
    let first = first.unwrap();
    let second = second.unwrap();
    assert_eq!(
        crate::memory::RuntimeStore::worker_coordination_mode(&first),
        crate::memory::WorkerCoordinationMode::SharedHostLeases
    );

    let event = |id: &str| {
        Event::new(
            id.to_string(),
            "Agent-Context".to_string(),
            crate::event::TYPE_CONTEXT_TRANSACTION.to_string(),
            "chat/context_tx_committed".to_string(),
            serde_json::json!({"context_id": "sqlite-shared-context"})
                .as_object()
                .unwrap()
                .clone(),
        )
    };
    let event_a = event("sqlite-shared-a");
    let event_b = event("sqlite-shared-b");
    let mutation_a = SessionProjectionMutation::default();
    let mutation_b = SessionProjectionMutation::default();
    let state_a = crate::orchestrator::context::MindState {
        version: 1,
        retired: ["worker-a".to_string()].into_iter().collect(),
        ..Default::default()
    };
    let state_b = crate::orchestrator::context::MindState {
        version: 1,
        retired: ["worker-b".to_string()].into_iter().collect(),
        ..Default::default()
    };
    let plan_a = crate::context_store::ContextMutationPlan {
        context_id: "sqlite-shared-context".to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: crate::context_store::context_state_hash(&initial_state).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&state_a).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Upsert {
            value: crate::context_store::ContextNodeValue::Retired("worker-a".to_string()),
            order: None,
        }],
    };
    let plan_b = crate::context_store::ContextMutationPlan {
        context_id: "sqlite-shared-context".to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: crate::context_store::context_state_hash(&initial_state).unwrap(),
        next_state_hash: crate::context_store::context_state_hash(&state_b).unwrap(),
        mutations: vec![crate::context_store::ContextStateMutation::Upsert {
            value: crate::context_store::ContextNodeValue::Retired("worker-b".to_string()),
            order: None,
        }],
    };
    let commit_a = crate::context_store::context_state_commitment(&state_a).unwrap();
    let commit_b = crate::context_store::context_state_commitment(&state_b).unwrap();
    let (first_result, second_result) = tokio::join!(
        first.commit_context_mutation_transaction(
            &event_a,
            &[],
            &mutation_a,
            &plan_a,
            &state_a,
            &commit_a,
            &[],
        ),
        second.commit_context_mutation_transaction(
            &event_b,
            &[],
            &mutation_b,
            &plan_b,
            &state_b,
            &commit_b,
            &[],
        )
    );
    let results = [first_result.unwrap(), second_result.unwrap()];
    assert_eq!(
        results
            .iter()
            .filter(|result| matches!(result, ContextStateCommit::Committed { .. }))
            .count(),
        1
    );
    assert_eq!(
        results
            .iter()
            .filter(|result| matches!(result, ContextStateCommit::Conflict { .. }))
            .count(),
        1
    );
}

#[tokio::test]
async fn provider_account_state_affinity_and_refresh_fencing_are_durable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let state = store
        .put_provider_account_state(
            "account-a",
            None,
            ProviderAccountStatus::Ready,
            None,
            None,
            true,
        )
        .await
        .unwrap();
    assert_eq!(state.revision, 1);
    assert!(state.last_used_at.is_some());

    let affinity = store
        .put_provider_account_affinity("coding", "context-a", "account-a")
        .await
        .unwrap();
    assert_eq!(affinity.account_id, "account-a");
    assert_eq!(
        store
            .get_provider_account_affinity("coding", "context-a")
            .await
            .unwrap()
            .unwrap()
            .account_id,
        "account-a"
    );

    let first = store
        .claim_provider_refresh_lease(
            "account-a",
            "worker-a",
            Utc::now() + chrono::Duration::seconds(30),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(store
        .claim_provider_refresh_lease(
            "account-a",
            "worker-b",
            Utc::now() + chrono::Duration::seconds(30),
        )
        .await
        .unwrap()
        .is_none());
    assert!(!store
        .release_provider_refresh_lease("account-a", first.generation + 1, "worker-a")
        .await
        .unwrap());
    assert!(store
        .release_provider_refresh_lease("account-a", first.generation, "worker-a")
        .await
        .unwrap());
}

#[tokio::test]
async fn startup_migrates_legacy_global_throttling_without_reviving_disabled_accounts() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    {
        let store = SqliteStore::new(path).await.unwrap();
        store
            .put_provider_account_state(
                "legacy-rate-limited",
                None,
                ProviderAccountStatus::RateLimited,
                Some(Utc::now() + chrono::Duration::hours(1)),
                Some("rate_limit"),
                false,
            )
            .await
            .unwrap();
        store
            .put_provider_account_state(
                "operator-disabled",
                None,
                ProviderAccountStatus::Disabled,
                None,
                Some("operator_disabled"),
                false,
            )
            .await
            .unwrap();
    }

    let reopened = SqliteStore::new(path).await.unwrap();
    let migrated = reopened
        .get_provider_account_state("legacy-rate-limited")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(migrated.status, ProviderAccountStatus::Ready);
    assert!(migrated.cooldown_until.is_none());
    assert!(migrated.last_error_kind.is_none());

    let disabled = reopened
        .get_provider_account_state("operator-disabled")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(disabled.status, ProviderAccountStatus::Disabled);
    assert_eq!(
        disabled.last_error_kind.as_deref(),
        Some("operator_disabled")
    );
}

#[tokio::test]
async fn remote_model_catalog_replaces_one_account_without_touching_another() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let observed_at = Utc::now();
    store
        .replace_provider_model_catalog(
            "codex",
            "account-a",
            "openai-codex",
            "1",
            "openai-responses",
            "remote_provider",
            &["model-alpha".into(), "model-beta".into()],
            observed_at,
        )
        .await
        .unwrap();
    store
        .replace_provider_model_catalog(
            "codex",
            "account-b",
            "openai-codex",
            "1",
            "openai-responses",
            "remote_provider",
            &["model-alpha".into()],
            observed_at,
        )
        .await
        .unwrap();
    store
        .replace_provider_model_catalog(
            "codex",
            "account-a",
            "openai-codex",
            "2",
            "openai-responses",
            "remote_provider",
            &["gpt-5.7".into(), "gpt-5.7".into()],
            observed_at + chrono::Duration::seconds(1),
        )
        .await
        .unwrap();

    let records = store.list_provider_model_catalog().await.unwrap();
    assert_eq!(records.len(), 2);
    assert!(records.iter().any(|record| {
        record.auth_account_id == "account-a"
            && record.physical_model == "gpt-5.7"
            && record.adapter_version == "2"
    }));
    assert!(records.iter().any(|record| {
        record.auth_account_id == "account-b" && record.physical_model == "model-alpha"
    }));
}
#[tokio::test]
async fn scheduler_history_is_bounded_per_root_without_dropping_live_work() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    create_sql_performance_fixture(&store, "activation-page").await;
    let now = Utc::now();
    for index in 0..40 {
        let timestamp = (now + chrono::Duration::milliseconds(index))
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO thread_activations
               (id, revision, generation, agent_id, context_id, session_id,
                trigger_event_id, trigger_sequence, trigger_kind, root_turn_id,
                status, created_at, updated_at)
               VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'test', ?, 'completed', ?, ?)"#,
        )
        .bind(format!("terminal-activation-{index}"))
        .bind("perf-agent-activation-page")
        .bind("perf-context-activation-page")
        .bind("perf-session-activation-page")
        .bind(format!("terminal-trigger-{index}"))
        .bind(index)
        .bind("root-activation-page")
        .bind(&timestamp)
        .bind(&timestamp)
        .execute(&store.pool)
        .await
        .unwrap();
    }
    let timestamp =
        (now - chrono::Duration::seconds(1)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO thread_activations
           (id, revision, generation, agent_id, context_id, session_id,
            trigger_event_id, trigger_sequence, trigger_kind, root_turn_id,
            status, created_at, updated_at)
           VALUES ('live-activation', 1, 1, ?, ?, ?, 'live-trigger', 41,
                   'test', 'root-activation-page', 'running', ?, ?)"#,
    )
    .bind("perf-agent-activation-page")
    .bind("perf-context-activation-page")
    .bind("perf-session-activation-page")
    .bind(&timestamp)
    .bind(&timestamp)
    .execute(&store.pool)
    .await
    .unwrap();

    let activations = store
        .list_scheduler_thread_activations_by_roots(
            "perf-context-activation-page",
            &["root-activation-page".to_string()],
            32,
        )
        .await
        .unwrap();
    assert_eq!(activations.len(), 33);
    assert!(activations
        .iter()
        .any(|activation| activation.id == "live-activation"));
    assert_eq!(
        activations
            .iter()
            .filter(|activation| activation.status.is_terminal())
            .count(),
        32
    );
}

#[tokio::test]
async fn plan_wait_kind_filter_cannot_be_starved_by_irrelevant_rows() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    create_sql_performance_fixture(&store, "plan-kind").await;
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "perf-thread-plan-kind".to_string(),
            agent_id: "perf-agent-plan-kind".to_string(),
            context_id: "perf-context-plan-kind".to_string(),
            session_id: "perf-session-plan-kind".to_string(),
            initiating_principal_id: None,
            root_turn_id: "perf-root-plan-kind".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    store
        .ensure_thread_activation(NewThreadActivation {
            id: "perf-activation-plan-kind".to_string(),
            agent_id: "perf-agent-plan-kind".to_string(),
            context_id: "perf-context-plan-kind".to_string(),
            session_id: "perf-session-plan-kind".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "perf-trigger-plan-kind".to_string(),
            trigger_sequence: 1,
            trigger_kind: "test".to_string(),
            parent_activation_id: None,
            root_turn_id: "perf-root-plan-kind".to_string(),
        })
        .await
        .unwrap();
    let now = Utc::now();
    for index in 0..160 {
        let timestamp = (now + chrono::Duration::milliseconds(index))
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO plan_executions
               (id, revision, activation_id, thread_id, agent_id, context_id,
                session_id, tool_call_id, source_artifact_hash, ir_schema_version,
                program_json, state_json, budget_json, status, pending_kind,
                pending_id, created_at, updated_at)
               VALUES (?, 1, 'perf-activation-plan-kind', 'perf-thread-plan-kind',
                       'perf-agent-plan-kind', 'perf-context-plan-kind',
                       'perf-session-plan-kind', ?, 'hash', 1, '{}', '{}', '{}',
                       'waiting', 'execution_job', ?, ?, ?)"#,
        )
        .bind(format!("irrelevant-plan-{index}"))
        .bind(format!("irrelevant-call-{index}"))
        .bind(format!("irrelevant-job-{index}"))
        .bind(&timestamp)
        .bind(&timestamp)
        .execute(&store.pool)
        .await
        .unwrap();
    }
    let old_timestamp =
        (now - chrono::Duration::hours(1)).to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO plan_executions
           (id, revision, activation_id, thread_id, agent_id, context_id,
            session_id, tool_call_id, source_artifact_hash, ir_schema_version,
            program_json, state_json, budget_json, status, pending_kind,
            pending_id, created_at, updated_at)
           VALUES ('evaluation-plan', 1, 'perf-activation-plan-kind',
                   'perf-thread-plan-kind', 'perf-agent-plan-kind',
                   'perf-context-plan-kind', 'perf-session-plan-kind',
                   'evaluation-call', 'hash', 1, '{}', '{}', '{}', 'waiting',
                   'evaluation', 'child-activation', ?, ?)"#,
    )
    .bind(&old_timestamp)
    .bind(&old_timestamp)
    .execute(&store.pool)
    .await
    .unwrap();

    let plans = PlanExecutionStore::list_plan_executions(
        &store,
        PlanExecutionFilter {
            context_id: Some("perf-context-plan-kind".to_string()),
            status: Some(PlanExecutionStatus::Waiting),
            pending_kind: Some(PlanExecutionWaitKind::Evaluation),
            include_terminal: false,
            limit: Some(128),
            ..PlanExecutionFilter::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(plans.len(), 1);
    assert_eq!(plans[0].id, "evaluation-plan");
}

#[tokio::test]
async fn scheduler_and_projection_hot_paths_have_indexed_query_plans() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let cases = [
        (
            "active threads",
            "EXPLAIN QUERY PLAN SELECT * FROM threads WHERE context_id = 'ctx' AND status = 'open' ORDER BY created_at, id",
            "idx_threads_context_open_created",
            false,
        ),
        (
            "active activations",
            "EXPLAIN QUERY PLAN SELECT * FROM thread_activations WHERE context_id = 'ctx' AND status IN ('queued', 'running') ORDER BY created_at, id",
            "idx_thread_activations_context_active_created",
            false,
        ),
        (
            "active jobs",
            "EXPLAIN QUERY PLAN SELECT * FROM execution_jobs WHERE context_id = 'ctx' AND status IN ('queued', 'waiting_approval', 'running') ORDER BY created_at, id",
            "idx_execution_jobs_context_active_created",
            false,
        ),
        (
            "runtime monitor active jobs",
            "EXPLAIN QUERY PLAN SELECT id, activation_id, thread_id, context_id, session_id, target_id, tool_name, status, progress_ref, error, updated_at FROM execution_jobs WHERE status IN ('queued', 'waiting_approval', 'running') AND context_id IN ('ctx', 'other') ORDER BY updated_at DESC, id LIMIT 4000",
            "idx_execution_jobs_context_status",
            true,
        ),
        (
            "waiting plan kind",
            "EXPLAIN QUERY PLAN SELECT * FROM plan_executions WHERE status = 'waiting' AND pending_kind = 'evaluation' ORDER BY updated_at DESC, id LIMIT 128",
            "idx_plan_executions_wait_kind",
            false,
        ),
        (
            "recoverable objectives",
            "EXPLAIN QUERY PLAN SELECT * FROM objectives WHERE (status IN ('active', 'paused', 'blocked') OR active_evaluation_id IS NOT NULL) ORDER BY created_at, id LIMIT 128",
            "idx_objectives_recoverable_created",
            false,
        ),
        (
            "session projection sequence",
            "EXPLAIN QUERY PLAN SELECT projection.event_sequence, e.id FROM session_projections projection JOIN events e ON e.id = projection.event_id WHERE projection.context_id = 'ctx' AND projection.session_id = 'session' ORDER BY projection.event_sequence",
            "idx_session_projections_context_session_sequence",
            false,
        ),
        (
            "background recovery candidates",
            "EXPLAIN QUERY PLAN SELECT j.* FROM execution_jobs j JOIN threads t ON t.id = j.thread_id AND t.status = 'open' WHERE j.tool_name = 'exec/background' AND j.status IN ('succeeded', 'failed', 'cancelled', 'lost') AND j.result_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread_signals s WHERE s.event_id = j.result_event_id) ORDER BY j.finished_at, j.id",
            "idx_execution_jobs_tool_status",
            true,
        ),
        (
            "thread activity job count",
            "EXPLAIN QUERY PLAN SELECT t.id, (SELECT COUNT(*) FROM execution_jobs j WHERE j.context_id=t.context_id AND j.thread_id=t.id) AS job_count FROM threads t WHERE t.context_id = 'ctx' AND t.id IN ('t1', 't2')",
            "idx_inspection_job_thread",
            false,
        ),
    ];
    for (name, sql, expected_index, permits_result_sort) in cases {
        let rows = sqlx::query(sql).fetch_all(&store.pool).await.unwrap();
        let plan = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            plan.contains(expected_index),
            "{name} did not use {expected_index}: {plan}"
        );
        if !permits_result_sort {
            assert!(
                !plan.contains("USE TEMP B-TREE"),
                "{name} unexpectedly sorts a complete work set: {plan}"
            );
        }
    }
    use sqlx::Execute;
    let mut query =
        crate::memory::approval_page::scoped_query!(sqlx::Sqlite, Some("ctx"), None, None, 51usize)
            .unwrap();
    let mut built = query.build();
    let args = built.take_arguments().unwrap().unwrap();
    let rows = sqlx::query_with(&format!("EXPLAIN QUERY PLAN {}", built.sql()), args)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        plan.matches("SEARCH a USING INDEX idx_approval_context_page")
            .count(),
        2,
        "each status owns a Context-leading range: {plan}"
    );
    assert!(
        !plan.contains("SCAN a"),
        "a retained Approval lifetime must never feed this page: {plan}"
    );
}

#[tokio::test]
async fn recent_contexts_use_per_context_session_index_instead_of_global_session_aggregation() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .ensure_agent(crate::memory::NewAgent {
            id: "clock-agent".into(),
            title: "TEST clock".into(),
            root_context_id: "clock-c0".into(),
        })
        .await
        .unwrap();
    store
        .ensure_context(crate::memory::NewCognitiveContext {
            id: "clock-c0".into(),
            agent_id: "clock-agent".into(),
            title: "TEST current".into(),
        })
        .await
        .unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO cognitive_contexts(id,agent_id,title,status,created_at,updated_at) SELECT 'clock-old-'||i,'clock-agent','TEST old','active','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z' FROM n").execute(&store.pool).await.unwrap();
    assert_eq!(
        store.list_recent_contexts(false, 41).await.unwrap()[0].id,
        "clock-c0"
    );
    use sqlx::Execute;
    let mut query = crate::memory::directory::recent_contexts_query!(sqlx::Sqlite, false, 41usize);
    let plan_sql = format!("EXPLAIN QUERY PLAN {}", query.sql());
    let args = query.build().take_arguments().unwrap().unwrap();
    let rows = sqlx::query_with(&plan_sql, args)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_context_status_activity") && !plan.contains("TEMP B-TREE"),
        "recent Context lookup must seek the maintained activity index without a lifetime sort: {plan}"
    );
    assert!(
        !plan.contains("SCAN sessions") && !plan.contains("SCAN s"),
        "recent Context lookup must not aggregate the complete Session table: {plan}"
    );
}

#[tokio::test]
async fn empty_scheduler_claims_do_not_append_sqlite_wal_frames() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .fetch_one(&store.pool)
        .await
        .unwrap();

    for attempt in 0..8 {
        assert!(store
            .claim_edge_command(
                "missing-node",
                "idle-worker",
                &format!("idle-edge-{attempt}"),
                Utc::now() + chrono::Duration::seconds(30),
                4,
            )
            .await
            .unwrap()
            .is_none());
        assert!(store
            .claim_due_runtime_timers(
                Utc::now(),
                &format!("idle-timer-{attempt}"),
                Utc::now() + chrono::Duration::seconds(30),
                64,
            )
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .project_recall_outbox_batch("idle-recall", 4)
                .await
                .unwrap()
                .claimed,
            0
        );
    }

    let checkpoint = sqlx::query("PRAGMA wal_checkpoint(PASSIVE)")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    assert_eq!(
        checkpoint.get::<i64, _>(1),
        0,
        "empty queue probes must remain read-only"
    );
}

#[tokio::test]
async fn target_authorization_existence_is_not_truncated_by_history_size() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .register_execution_target(ExecutionTargetRegistration {
            id: "large-auth-target".to_string(),
            owner_principal_id: Some("principal:owner".to_string()),
            provider_node_id: None,
            kind: ExecutionTargetKind::ManagedCloudWorker,
            name: "Large authorization target".to_string(),
            status: ExecutionTargetStatus::Online,
            platform: None,
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: serde_json::json!({}),
            policy_digest: "policy:test".to_string(),
            last_seen_at: None,
        })
        .await
        .unwrap();
    let mut tx = store.pool.begin().await.unwrap();
    for index in 0..=1_000i64 {
        let scope_id = if index == 0 {
            "thread:wanted".to_string()
        } else {
            format!("thread:decoy:{index}")
        };
        sqlx::query(
            r#"INSERT INTO execution_target_authorizations
               (id, revision, target_id, owner_principal_id, scope, scope_id,
                status, created_at, updated_at)
               VALUES (?, 1, 'large-auth-target', 'principal:owner', 'thread', ?,
                       'active', ?, ?)"#,
        )
        .bind(format!("auth-{index:04}"))
        .bind(scope_id)
        .bind(format!(
            "2026-08-16T00:00:{:02}.{:09}Z",
            index / 1_000,
            index
        ))
        .bind(format!(
            "2026-08-16T00:00:{:02}.{:09}Z",
            index / 1_000,
            index
        ))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    assert!(store
        .has_active_execution_target_authorization(
            "large-auth-target",
            "principal:owner",
            "agent:other",
            "context:other",
            "thread:wanted",
        )
        .await
        .unwrap());
}
#[tokio::test]
async fn runtime_directory_snapshot_seeks_survive_unrelated_growth() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    seed_identity_directory(&store).await;
    bind_message_test_principal(&store, "identity-session-a1", "dir-alice").await;
    bind_message_test_principal(&store, "identity-session-a2", "dir-bob").await;
    store
        .ensure_context(NewCognitiveContext {
            id: "outside".to_owned(),
            agent_id: "identity-agent".to_owned(),
            title: "outside".to_owned(),
        })
        .await
        .unwrap();
    let mut request = ContextRuntimeDirectoryRequest {
        context_id: "identity-context".into(),
        active_session_id: "identity-session-a1".into(),
        active_after: Utc::now() - chrono::Duration::days(1),
        max_full_sessions: 1,
        max_metadata_sessions: 1,
        known_context_state_revision: None,
        session_filter: ContextRuntimeSessionFilter::default(),
    };
    let read = async |req: &ContextRuntimeDirectoryRequest| {
        store
            .read_context_runtime_directory_snapshot(req)
            .await
            .unwrap()
            .unwrap()
    };
    let before = read(&request).await;
    assert_eq!(before.sessions.len(), 1);
    assert_eq!(before.principal_bindings.len(), 1);
    assert_eq!(before.principal_bindings[0].principal_id, "dir-alice");
    let mut conn = store.pool.acquire().await.unwrap();
    // Preserve the statistics of a tiny directory as unrelated Contexts grow.
    sqlx::query("ANALYZE").execute(&mut *conn).await.unwrap();
    sqlx::query("WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
      INSERT INTO sessions(id,agent_id,context_id,title,status,context_sharing,created_at,updated_at,last_activity_at)
      SELECT 'noise-'||n,'identity-agent','outside','noise','active','shared',created_at,updated_at,last_activity_at
      FROM counter CROSS JOIN sessions WHERE id='identity-session-a1'").execute(&mut *conn).await.unwrap();
    sqlx::query("INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at)
      SELECT id,1,context_id,'existing_context',created_at FROM sessions WHERE context_id='outside'").execute(&mut *conn).await.unwrap();
    sqlx::query(
        "INSERT INTO session_principal_bindings(session_id,principal_id,bound_at)
      SELECT id,'dir-alice',created_at FROM sessions WHERE context_id='outside'",
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    let explain = format!(
        "EXPLAIN QUERY PLAN {}",
        SqliteStore::runtime_directory_sql()
    );
    for fresh_stats in [false, true] {
        if fresh_stats {
            sqlx::query("ANALYZE").execute(&mut *conn).await.unwrap();
        }
        let rows = sqlx::query(&explain)
            .bind(&request.context_id)
            .bind(&request.active_session_id)
            .bind(request.active_after.to_rfc3339())
            .bind(1_i64)
            .bind(1_i64)
            .bind(None::<String>)
            .bind(None::<i64>)
            .fetch_all(&mut *conn)
            .await
            .unwrap();
        let plan = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>();
        for table in ["s", "b", "context_db", "runtime_head"] {
            assert!(
                plan.iter()
                    .any(|step| step.starts_with(&format!("SEARCH {table} ")))
                    && !plan
                        .iter()
                        .any(|step| step.split_whitespace().take(2).eq(["SCAN", table])),
                "fresh={fresh_stats}, {table}: {plan:?}"
            );
        }
        assert!(
            plan.iter()
                .any(|step| step.starts_with("SEARCH b ") && step.contains("session_id=?")),
            "{plan:?}"
        );
    }
    drop(conn);
    assert_eq!(read(&request).await, before);
    request.max_full_sessions = 2;
    let both = read(&request).await;
    assert_eq!(both.sessions.len(), 2);
    assert_eq!(both.principal_bindings.len(), 2);
    request.active_session_id = "identity-session-a2".into();
    request.session_filter.principal_ids = Some(vec!["dir-bob".into()]);
    let bob = read(&request).await;
    assert_eq!(bob.sessions.len(), 1);
    assert_eq!(bob.sessions[0].id, "identity-session-a2");
    assert_eq!(bob.principal_bindings.len(), 1);
    assert_eq!(bob.principal_bindings[0].principal_id, "dir-bob");
    request.session_filter.principal_ids = Some(vec![]);
    let denied = read(&request).await;
    assert!(denied.sessions.is_empty() && denied.principal_bindings.is_empty());
}

#[tokio::test]
async fn runtime_directory_keyset_pages_sqlite() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();

    use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryQuery, SessionDirectoryStore};
    store
        .ensure_agent(crate::memory::NewAgent {
            id: "dir-agent".into(),
            title: "TEST directory".into(),
            root_context_id: "dir-a".into(),
        })
        .await
        .unwrap();
    for id in ["dir-a", "dir-b"] {
        store
            .ensure_context(crate::memory::NewCognitiveContext {
                id: id.into(),
                agent_id: "dir-agent".into(),
                title: id.into(),
            })
            .await
            .unwrap();
    }
    for id in ["dir-human-a", "dir-human-b"] {
        store
            .ensure_principal(crate::memory::NewPrincipal {
                id: id.into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
    }
    let mut expected = Vec::new();
    for i in 0..105 {
        let id = format!("s-{i:04}");
        let context = if i % 3 == 0 { "dir-b" } else { "dir-a" };
        let principal = if i % 2 == 0 {
            "dir-human-a"
        } else {
            "dir-human-b"
        };
        store
            .create_session_for_principal(
                crate::memory::NewSession {
                    id: id.clone(),
                    agent_id: "dir-agent".into(),
                    context_id: context.into(),
                    parent_session_id: None,
                    title: id.clone(),
                    mount_kind: crate::memory::SessionMountKind::ExistingContext,
                },
                principal,
            )
            .await
            .unwrap();
        if i % 7 == 0 {
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
                "UPDATE sessions SET status='archived' WHERE id=",
            );
            query
                .push_bind(&id)
                .build()
                .execute(&store.pool)
                .await
                .unwrap();
        } else if principal == "dir-human-a" && context == "dir-a" {
            expected.push(id);
        }
    }
    sqlx::query("WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000) INSERT INTO sessions(id,agent_id,context_id,title,status,context_sharing,created_at,updated_at,last_activity_at) SELECT 'a-noise-'||n,'dir-agent','dir-a','noise','archived','shared','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_mounts(session_id,generation,context_id,mount_kind,mounted_at) SELECT id,1,context_id,'existing_context',created_at FROM sessions WHERE id LIKE 'a-noise-%'").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) SELECT id,'dir-human-b','2026-11-01T00:00:00Z' FROM sessions WHERE id LIKE 'a-noise-%'").execute(&store.pool).await.unwrap();
    sqlx::query(
        "UPDATE sessions SET last_activity_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 's-%'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE cognitive_contexts SET updated_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 'dir-%'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    let seed = "x".repeat(1024 * 1024);
    let mut update =
        sqlx::QueryBuilder::<sqlx::Sqlite>::new("UPDATE cognitive_contexts SET seed_projection=");
    update
        .push_bind(&seed)
        .push(" WHERE id='dir-a'")
        .build()
        .execute(&store.pool)
        .await
        .unwrap();
    let mut request = RuntimeDirectoryQuery {
        kind: RuntimeDirectoryKind::Sessions,
        include_archived: false,
        identity_order: false,
        cursor: None,
        limit: 7,
        principal_id: Some("dir-human-a".into()),
        context_id: Some("dir-a".into()),
        agent_id: None,
        ids: None,
    };
    let mut seen = Vec::new();
    loop {
        let page = store
            .read_runtime_directory_page(request.clone())
            .await
            .unwrap();
        assert!(page.sessions.len() <= 7);
        assert!(page
            .sessions
            .iter()
            .all(|row| row.context_id == "dir-a"
                && row.status == crate::memory::SessionStatus::Active));
        seen.extend(page.sessions.iter().map(|row| row.id.clone()));
        if !page.has_more {
            assert!(page.next_cursor.is_none());
            break;
        }
        let cursor = page.next_cursor.unwrap();
        assert!(request
            .cursor
            .as_ref()
            .is_none_or(|previous| previous != &cursor));
        request.cursor = Some(cursor);
    }
    assert_eq!(seen,expected,"complete authorized continuation, no duplicates, archived/foreign rows never consume the page");
    let first = store
        .read_runtime_directory_page(RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Contexts,
            include_archived: true,
            limit: 1,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(first.contexts.len(), 1);
    assert!(first.has_more);
    assert!(
        first.contexts[0].seed_projection.is_none(),
        "directory does not transfer large seed bodies"
    );
    let second = store
        .read_runtime_directory_page(RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Contexts,
            include_archived: true,
            limit: 1,
            cursor: first.next_cursor,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(second.contexts[0].id, "dir-b");
    assert!(!second.has_more);
    assert_eq!(
        store
            .get_context("dir-a")
            .await
            .unwrap()
            .unwrap()
            .seed_projection
            .as_deref(),
        Some(seed.as_str()),
        "full exact object retained"
    );
    let forbidden = RuntimeDirectoryQuery {
        kind: RuntimeDirectoryKind::Contexts,
        principal_id: Some("dir-human-a".into()),
        limit: 5,
        ..Default::default()
    };
    assert!(store.read_runtime_directory_page(forbidden).await.is_err());
    request.cursor = Some(String::new());
    assert!(store
        .read_runtime_directory_page(request.clone())
        .await
        .is_err());
    request.cursor = Some(
        crate::memory::directory::DirectoryCursor {
            sort_at: "1900-01-01T00:00:00Z".into(),
            id: "zzzz".into(),
        }
        .encode(),
    );
    let empty = store
        .read_runtime_directory_page(request.clone())
        .await
        .unwrap();
    assert!(empty.sessions.is_empty() && !empty.has_more);
    request.cursor = Some(
        crate::memory::directory::DirectoryCursor {
            sort_at: "2026-11-01T01:02:03.100Z".into(),
            id: "s-0020".into(),
        }
        .encode(),
    );

    use sqlx::Execute;
    let mut query =
        crate::memory::directory::directory_query!(sqlx::Sqlite, &request, false).unwrap();
    let plan_sql = format!("EXPLAIN QUERY PLAN {}", query.sql());
    let args = query.build().take_arguments().unwrap().unwrap();
    let rows = sqlx::query_with(&plan_sql, args)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("SEARCH b")
            && !plan.contains("SCAN d")
            && plan.contains("directory_activity_at=? AND session_id>?")
            && plan.contains("directory_activity_at<?"),
        "{plan}"
    );
    crate::memory::directory::tests::lifecycle!(&store);
    crate::memory::directory::tests::related_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::approval_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::scoped_pending_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::session_priority!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::inspection_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::schedule_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::activity_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::delegation_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::job_header_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::scalar_authority_heads!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::terminal_catalog_pages!(sqlx::Sqlite, &store);
    crate::memory::directory::tests::identity_recovery!(sqlx::Sqlite, &store, false);
    crate::memory::directory::tests::transfer_recovery!(sqlx::Sqlite, &store, false);
    crate::memory::directory::tests::scheduler_recovery_pages!(
        sqlx::Sqlite,
        &store,
        crate::memory::recovery::sqlite_scheduler_indexes
    );
    for (name, mut query) in crate::memory::directory::tests::plan_cases!(sqlx::Sqlite) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let operations = std::sync::Arc::new(AtomicUsize::new(0));
        let observed = operations.clone();
        let mut connection = store.pool.acquire().await.unwrap();
        connection
            .lock_handle()
            .await
            .unwrap()
            .set_progress_handler(100, move || {
                observed.fetch_add(100, Ordering::Relaxed) < 20000
            });
        let rows = query.build().fetch_all(&mut *connection).await;
        connection
            .lock_handle()
            .await
            .unwrap()
            .remove_progress_handler();
        assert!(
            rows.is_ok(),
            "{name} exceeded its fixed instruction budget against retained history: {:?}",
            rows.as_ref().err()
        );
        assert!(rows.unwrap().len() <= 8, "{name}");
        assert!(operations.load(Ordering::Relaxed) < 20000, "{name}");
    }
    {
        use sqlx::Execute;
        let key = crate::memory::directory::DirectoryCursor {
            sort_at: "2026-11-01T01:02:03.100Z".into(),
            id: "approval-zz".into(),
        }
        .encode();
        let mut query =
            crate::memory::approval_page::pending_query!(sqlx::Sqlite, Some(key.as_str()), 7usize)
                .unwrap();
        let mut built = query.build();
        let arguments = built.take_arguments().unwrap().unwrap();
        let explain = format!("EXPLAIN QUERY PLAN {}", built.sql());
        let rows = sqlx::query_with(&explain, arguments)
            .fetch_all(&store.pool)
            .await
            .unwrap();
        let plan = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(plan.contains("idx_pending_approval_page"), "{plan}");
        assert!(
            plan.matches("SEARCH approval_requests").count() >= 2,
            "each status must seek its own capped range: {plan}"
        );
        // A bounded merge may use a tiny temporary sort. Test the actual
        // execution cost against 10000 live plus 10000 terminal rows,
        // rather than rejecting that merge or trusting estimated rows.
        for cursor in [
            None,
            Some(
                crate::memory::directory::DirectoryCursor {
                    sort_at: "2026-11-02T00:00:00.100Z".into(),
                    id: "large-pending-5000".into(),
                }
                .encode(),
            ),
        ] {
            use std::sync::atomic::{AtomicUsize, Ordering};
            let operations = Arc::new(AtomicUsize::new(0));
            let observed = Arc::clone(&operations);
            let mut connection = store.pool.acquire().await.unwrap();
            connection
                .lock_handle()
                .await
                .unwrap()
                .set_progress_handler(100, move || {
                    observed.fetch_add(100, Ordering::Relaxed) < 20_000
                });
            let mut query = crate::memory::approval_page::pending_query!(
                sqlx::Sqlite,
                cursor.as_deref(),
                7usize
            )
            .unwrap();
            let result = query.build().fetch_all(&mut *connection).await;
            connection
                .lock_handle()
                .await
                .unwrap()
                .remove_progress_handler();
            assert!(
                result.is_ok(),
                "a pending page exceeded its 20000-instruction budget: {:?}",
                result.as_ref().err()
            );
            assert_eq!(result.unwrap().len(), 8);
            assert!(operations.load(Ordering::Relaxed) < 20_000);
        }
    }
}
#[tokio::test]
async fn file_event_tail_uses_sqlite_rowids_and_reopens_from_bounded_cursor() {
    use crate::memory::EventStore;
    let file = TempSqliteDb::new().unwrap();
    let path = file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    assert_eq!(store.event_tail_checkpoint().await.unwrap().sequence, 0);
    sqlx::query(
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000) \
         INSERT INTO events(id,timestamp,actor,type,topic,payload) \
         SELECT printf('old-%05d',x),'2026-11-01T00:00:00Z','TEST','fixture','test/tail','{}' FROM n",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    let checkpoint = store.event_tail_checkpoint().await.unwrap();
    assert_eq!(checkpoint.sequence, 10000);
    // IDs and wall clocks deliberately disagree with append order. The tail
    // must use the existing SQLite rowid, without opening Event bodies.
    for (id, timestamp) in [
        ("z-new", "2026-11-01T00:00:03Z"),
        ("a-new", "2026-11-01T00:00:02Z"),
        ("m-new", "2026-11-01T00:00:01Z"),
    ] {
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES (?,?,'TEST','fixture','test/tail',?)")
            .bind(id)
            .bind(timestamp)
            .bind(serde_json::json!({"text":"x".repeat(1024*1024)}).to_string())
            .execute(&store.pool).await.unwrap();
    }
    let first = store.read_event_tail_page(&checkpoint, 2).await.unwrap();
    assert_eq!(
        first
            .records
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["z-new", "a-new"]
    );
    assert!(first.has_more);
    assert_eq!(first.next.sequence, 10002);
    let plan = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT id,rowid AS sequence FROM events WHERE rowid>? ORDER BY rowid LIMIT ?",
    )
    .bind(10000i64)
    .bind(3i64)
    .fetch_all(&store.pool)
    .await
    .unwrap()
    .iter()
    .map(|row| row.get::<String, _>("detail"))
    .collect::<Vec<_>>();
    assert!(
        plan.iter()
            .any(|line| line.contains("INTEGER PRIMARY KEY (rowid>?)")),
        "{plan:?}"
    );
    assert!(
        plan.iter()
            .all(|line| !line.contains("SCAN ") && !line.contains("TEMP B-TREE")),
        "{plan:?}"
    );
    store.pool.close().await;
    let reopened = SqliteStore::new(path).await.unwrap();
    let second = reopened.read_event_tail_page(&first.next, 2).await.unwrap();
    assert_eq!(second.records.len(), 1);
    assert_eq!(second.records[0].id, "m-new");
    assert_eq!(second.next.sequence, 10003);
    assert!(!second.has_more);
    let empty = reopened
        .read_event_tail_page(&second.next, 2)
        .await
        .unwrap();
    assert!(empty.records.is_empty());
    assert_eq!(empty.next.sequence, second.next.sequence);
}

#[tokio::test]
async fn in_memory_control_commit_wakes_the_bounded_tail_after_commit_without_polling() {
    use crate::memory::{EventStore, ThreadControlAction, ThreadGroupStore, ThreadStore};
    use crate::scheduler::SchedulerKernel;
    use std::time::Duration;
    let store = Arc::new(
        SqliteStore::new_with_config(
            ":memory:",
            &SqliteStorageConfig {
                max_connections: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap(),
    );
    sqlx::query("INSERT INTO agents(id,title,status,root_context_id,created_at,updated_at) VALUES ('tail-agent','TEST','active','tail-context','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO cognitive_contexts(id,agent_id,title,status,created_at,updated_at) VALUES ('tail-context','tail-agent','TEST','active','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO sessions(id,agent_id,context_id,title,status,created_at,updated_at,last_activity_at) VALUES ('tail-session','tail-agent','tail-context','TEST','active','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO threads(id,agent_id,context_id,session_id,root_turn_id,kind,status,executor_kind,created_at,updated_at) VALUES ('tail-thread','tail-agent','tail-context','tail-session','tail-root','execution','open','TEST','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')").execute(&store.pool).await.unwrap();
    let mut changes = store.subscribe_event_changes().unwrap();
    let checkpoint = store.event_tail_checkpoint().await.unwrap();
    let thread = store.get_thread("tail-thread").await.unwrap().unwrap();
    let command = crate::controllers::DialogueController::control_thread(
        &thread,
        "tail-context",
        // Cancellation commits both a control mutation and a durable Event.
        // Pause only updates the native row, so it cannot supply a tail row.
        ThreadControlAction::Cancel,
        "TEST",
        "TEST",
    );
    let kernel = SchedulerKernel::new(store.clone());
    kernel.execute(command).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), changes.changed())
        .await
        .expect("a native committed control must wake an in-memory observer")
        .unwrap();
    let page = store.read_event_tail_page(&checkpoint, 7).await.unwrap();
    assert_eq!(page.records.len(), 1);
    assert!(!page.has_more);
    let cancelled = store.get_thread("tail-thread").await.unwrap().unwrap();
    assert_eq!(
        store.thread_terminal_sequence(&cancelled).await.unwrap(),
        Some(page.records[0].sequence)
    );
    let mut foreign = cancelled.clone();
    foreign.context_id = "foreign".into();
    assert_eq!(
        store.thread_terminal_sequence(&foreign).await.unwrap(),
        None
    );
    assert_eq!(
        store
            .get_thread("tail-thread")
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        crate::memory::ThreadLifecycle::Cancelled
    );
    changes.borrow_and_update();
    assert!(!changes.has_changed().unwrap());
    assert!(store
        .read_event_tail_page(&page.next, 7)
        .await
        .unwrap()
        .records
        .is_empty());
}
#[tokio::test]
async fn session_text_timeline_pages_seek_past_metadata_and_backfill_in_batches() {
    use crate::memory::SessionTimelineStore;
    let database = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(database.path().to_str().unwrap())
        .await
        .unwrap();
    // Simulate the previous projection's flags, with over four complete
    // Host scan budgets of metadata between readable message pages.
    sqlx::query("WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<4095) INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'text-page-status-'||i,'2026-11-01T01:00:00Z','Runtime-ProviderRecovery','tool_output','runtime/provider_recovered',json_object('session_id','text-page-session','root_turn_id','root','runtime_force_evaluation',json('true'),'dependency_id','dependency','recovery_event_id','recovery') FROM n").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('text-page-one','2026-10-31T01:00:00Z','Human','session_message','chat/user_message','{}'),('text-page-two','2026-10-31T01:01:00Z','Model','session_message','chat/reply','{\"text\":\"readable\"}')").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final) SELECT 'text-page-session',id,id,rowid,'root',CASE WHEN topic='runtime/provider_recovered' THEN 1000000+rowid ELSE rowid END,'progress',1 FROM events WHERE id LIKE 'text-page-%'").execute(&store.pool).await.unwrap();
    sqlx::query(
        "DELETE FROM schema_migrations WHERE version='20261102_01_session_timeline_text_pages'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query("DROP INDEX idx_session_message_timeline_text_page")
        .execute(&store.pool)
        .await
        .unwrap();
    migrate_session_timeline_text_pages(&store.pool)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM session_message_timeline WHERE metadata_only=1"
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        4096
    );
    let page = store
        .query_session_text_timeline("text-page-session", None, 2)
        .await
        .unwrap();
    assert_eq!(
        page.iter()
            .map(|item| item.entry_id.as_str())
            .collect::<Vec<_>>(),
        ["text-page-one", "text-page-two"]
    );
    let before = crate::memory::SessionTimelineCursor {
        visible_at_micros: page[0].visible_at_micros,
        entry_id: page[0].entry_id.clone(),
    };
    assert!(store
        .query_session_text_timeline("text-page-session", Some(&before), 2)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .query_session_timeline("text-page-session", None, 2)
        .await
        .unwrap()
        .iter()
        .all(|item| item.entry_id.starts_with("text-page-status-")));
    assert!(store
        .session_timeline_entry("text-page-session", "text-page-status-4095")
        .await
        .unwrap()
        .is_some());
    for has_before in [false, true] {
        let statement = session_timeline_page_statement(false, has_before, true);
        let explain = format!("EXPLAIN QUERY PLAN {statement}");
        let mut query = sqlx::query(&explain).bind("text-page-session");
        if has_before {
            query = query.bind(before.visible_at_micros).bind(&before.entry_id);
        }
        let plan = query
            .bind(2_i64)
            .fetch_all(&store.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            plan.contains("SEARCH t USING INDEX idx_session_message_timeline_text_page"),
            "{plan}"
        );
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }
    // Exercise the real append path as well as the historical backfill.
    // These rows belong only to this test's isolated database.
    for (id, text) in [
        ("text-page-new-status", None),
        (
            "text-page-readable-status",
            Some("Service resumed; continuing work."),
        ),
    ] {
        let mut payload = serde_json::json!({"session_id":"text-page-session","root_turn_id":"root","runtime_force_evaluation":true,"dependency_id":"dependency","recovery_event_id":"recovery"});
        if let Some(text) = text {
            payload["text"] = serde_json::json!(text);
        }
        store
            .append(Event::new(
                id.into(),
                "Runtime-ProviderRecovery".into(),
                "tool_output".into(),
                "runtime/provider_recovered".into(),
                serde_json::from_value(payload).unwrap(),
            ))
            .await
            .unwrap();
    }
    assert!(sqlx::query_scalar::<_, bool>(
        "SELECT metadata_only FROM session_message_timeline WHERE session_id=? AND entry_id=?"
    )
    .bind("text-page-session")
    .bind("text-page-new-status")
    .fetch_one(&store.pool)
    .await
    .unwrap());
    let readable_page = store
        .query_session_text_timeline("text-page-session", None, 3)
        .await
        .unwrap();
    assert_eq!(
        readable_page
            .iter()
            .map(|item| item.entry_id.as_str())
            .collect::<Vec<_>>(),
        [
            "text-page-one",
            "text-page-two",
            "text-page-readable-status"
        ]
    );
    let newest_page = store
        .query_session_text_timeline("text-page-session", None, 2)
        .await
        .unwrap();
    assert_eq!(newest_page, readable_page[1..]);
    let cursor = crate::memory::SessionTimelineCursor {
        visible_at_micros: newest_page[0].visible_at_micros,
        entry_id: newest_page[0].entry_id.clone(),
    };
    assert_eq!(
        store
            .query_session_text_timeline("text-page-session", Some(&cursor), 2)
            .await
            .unwrap(),
        readable_page[..1]
    );
    // A repeated migration is a no-op and exact metadata remains readable.
    migrate_session_timeline_text_pages(&store.pool)
        .await
        .unwrap();
    assert_eq!(
        store
            .query_session_text_timeline("text-page-session", None, 3)
            .await
            .unwrap(),
        readable_page
    );
}

#[tokio::test]
async fn update_session_only_writes_requested_columns_and_preserves_concurrent_isolation() {
    use sqlx::Execute;
    use std::sync::Arc;

    let mut query = build_update_session_query(
        "sess-sql-check",
        SessionUpdate {
            title: Some("Renamed".into()),
            ..Default::default()
        },
        "2026-12-06T00:00:00Z".into(),
    );
    let sql = query.build().sql().to_string();
    assert_eq!(
        sql,
        "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?"
    );
    for omitted in [
        "context_sharing",
        "status",
        "model_alias",
        "reasoning_effort",
        "permission_mode",
        "sandbox_mode",
        "default_target_id",
    ] {
        assert!(
            !sql.contains(omitted),
            "title-only update must not touch `{omitted}`: {sql}"
        );
    }

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("partial_session_update.sqlite");
    let store = Arc::new(SqliteStore::new(db_path.to_str().unwrap()).await.unwrap());
    store
        .create_agent(NewAgent {
            id: "agent-partial".into(),
            title: "Agent".into(),
            root_context_id: "ctx-partial".into(),
        })
        .await
        .unwrap();
    store
        .create_context(NewCognitiveContext {
            id: "ctx-partial".into(),
            agent_id: "agent-partial".into(),
            title: "Context".into(),
        })
        .await
        .unwrap();

    // Missing session returns Ok(None) rather than creating or failing.
    assert!(store
        .update_session(
            "missing-session",
            SessionUpdate {
                title: Some("Nope".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .is_none());

    // Trigger fails if a title-only update attempts to write `context_sharing`.
    store
        .ensure_principal(crate::memory::NewPrincipal {
            id: "p-partial".into(),
            provider_id: "test".into(),
            assurance: "verified".into(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .create_session_for_principal_with_options(
            NewSession {
                id: "sess-isolated-trigger".into(),
                agent_id: "agent-partial".into(),
                context_id: "ctx-partial".into(),
                parent_session_id: None,
                title: "Initial".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
            "p-partial",
            crate::memory::InitialSessionOptions {
                evaluation: crate::memory::InitialSessionEvaluation {
                    model_alias: Some("model-a".into()),
                    reasoning_effort: None,
                },
                context_sharing: SessionContextSharing::Isolated,
            },
        )
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER forbid_context_sharing_rewrite
         BEFORE UPDATE OF context_sharing ON sessions
         WHEN NEW.id = 'sess-isolated-trigger'
         BEGIN
             SELECT RAISE(ABORT, 'unexpected context_sharing write');
         END;",
    )
    .execute(&store.pool)
    .await
    .unwrap();

    let renamed = store
        .update_session(
            "sess-isolated-trigger",
            SessionUpdate {
                title: Some("Renamed Title".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .expect("session exists");
    assert_eq!(renamed.title, "Renamed Title");
    assert_eq!(renamed.context_sharing, SessionContextSharing::Isolated);
    assert_eq!(renamed.model_alias.as_deref(), Some("model-a"));

    // Nullable clear `Some(None)` clears `model_alias` while preserving `title` and `context_sharing`.
    let cleared = store
        .update_session(
            "sess-isolated-trigger",
            SessionUpdate {
                model_alias: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .expect("session exists");
    assert_eq!(cleared.title, "Renamed Title");
    assert_eq!(cleared.model_alias, None);
    assert_eq!(cleared.context_sharing, SessionContextSharing::Isolated);

    // Concurrent title updates and isolation updates across 20 sessions must never overwrite each other.
    for i in 0..20 {
        let sid = format!("sess-race-{i}");
        store
            .create_session(NewSession {
                id: sid,
                agent_id: "agent-partial".into(),
                context_id: "ctx-partial".into(),
                parent_session_id: None,
                title: format!("Initial-{i}"),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let s_iso = Arc::clone(&store);
        let s_title = Arc::clone(&store);
        let sid_iso = format!("sess-race-{i}");
        let sid_title = format!("sess-race-{i}");
        let expected_title = format!("Concurrent-{i}");
        let (res_iso, res_title) = tokio::join!(
            async move {
                s_iso
                    .update_session(
                        &sid_iso,
                        SessionUpdate {
                            context_sharing: Some(SessionContextSharing::Isolated),
                            ..Default::default()
                        },
                    )
                    .await
            },
            async move {
                s_title
                    .update_session(
                        &sid_title,
                        SessionUpdate {
                            title: Some(expected_title),
                            ..Default::default()
                        },
                    )
                    .await
            }
        );
        assert!(res_iso.unwrap().is_some());
        assert!(res_title.unwrap().is_some());
        let final_session = store
            .get_session(&format!("sess-race-{i}"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            final_session.title,
            format!("Concurrent-{i}"),
            "concurrent isolation update must preserve title for sess-race-{i}"
        );
        assert_eq!(
            final_session.context_sharing,
            SessionContextSharing::Isolated,
            "concurrent title update must not revert isolated context_sharing for sess-race-{i}"
        );
    }
}

#[tokio::test]
async fn batch2_startup_renames_experimental_contextdb_and_retires_legacy_tables_idempotently() {
    use crate::context_store::{context_state_commitment, context_state_hash};
    use crate::orchestrator::context::{ContextFrame, FrameIdentityProvenance, MindState};

    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "ctx-upgrade".to_string(),
            agent_id: "agent-upgrade".to_string(),
            title: "Batch 2 Upgrade".to_string(),
        })
        .await
        .unwrap();
    let state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-upgrade".to_string(),
            body: "(fact survived-rename)".to_string(),
            sources: vec!["evt-1".to_string()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..Default::default()
    };
    let state_hash = context_state_hash(&state).unwrap();
    store
        .initialize_context_state(
            "ctx-upgrade",
            &state,
            &context_state_commitment(&state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    store.pool.close().await;

    let mut conn = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(false),
    )
    .await
    .unwrap();
    for (new_name, old_name) in [
        ("contextdb_receipts", "experimental_contextdb_receipts"),
        ("contextdb_nodes", "experimental_contextdb_nodes"),
        (
            "contextdb_runtime_heads",
            "experimental_contextdb_runtime_heads",
        ),
        ("contextdb_contexts", "experimental_contextdb_contexts"),
    ] {
        sqlx::query(&format!("ALTER TABLE {new_name} RENAME TO {old_name}"))
            .execute(&mut conn)
            .await
            .unwrap();
    }
    sqlx::query("DROP INDEX IF EXISTS idx_contextdb_nodes_parent")
        .execute(&mut conn)
        .await
        .unwrap();
    sqlx::query(
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_store_control (singleton, active_store, updated_at) VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    let state_json = serde_json::to_string(&state).unwrap();
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-upgrade', 1, ?, ?, '2026-01-01T00:00:00Z')",
    )
    .bind(&state_json)
    .bind(&state_hash)
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO context_heads VALUES ('ctx-upgrade', 1, ?, NULL, '2026-01-01T00:00:00Z')",
    )
    .bind(&state_hash)
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, signal_id TEXT, created_at TEXT NOT NULL, resolved_at TEXT)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO signal_outbox VALUES ('evt-resolved', 'discarded', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z')",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    conn.close().await.unwrap();

    let refusal = SqliteStore::new(path)
        .await
        .err()
        .expect("unfenced writer must not migrate");
    assert!(
        refusal.to_string().contains("fence-aware Runtime writer"),
        "{refusal}"
    );
    let check = SqlitePool::connect_with(SqliteConnectOptions::new().filename(path))
        .await
        .unwrap();
    assert!(sqlite_table_exists(&check, "mind_projections")
        .await
        .unwrap());
    assert!(sqlite_table_exists(&check, "experimental_contextdb_nodes")
        .await
        .unwrap());
    assert!(!sqlite_table_exists(&check, "contextdb_nodes")
        .await
        .unwrap());
    assert!(!sqlite_table_exists(&check, "morphz_session_io_guard")
        .await
        .unwrap());
    check.close().await;
    let upgraded = SqliteStore::new_for_runtime(path, &SqliteStorageConfig::default(), true)
        .await
        .unwrap();
    for absent in [
        "experimental_contextdb_contexts",
        "experimental_contextdb_runtime_heads",
        "experimental_contextdb_nodes",
        "experimental_contextdb_receipts",
        "signal_outbox",
        "mind_projections",
        "context_heads",
        "cognitive_store_control",
    ] {
        assert!(
            !sqlite_table_exists(&upgraded.pool, absent).await.unwrap(),
            "{absent}"
        );
    }
    for present in [
        "contextdb_contexts",
        "contextdb_runtime_heads",
        "contextdb_nodes",
        "contextdb_receipts",
    ] {
        assert!(
            sqlite_table_exists(&upgraded.pool, present).await.unwrap(),
            "{present}"
        );
    }
    let idx_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_contextdb_nodes_parent'",
    )
    .fetch_one(&upgraded.pool)
    .await
    .unwrap();
    assert_eq!(idx_count, 1);
    assert_eq!(
        upgraded
            .get_context_state("ctx-upgrade")
            .await
            .unwrap()
            .unwrap()
            .state,
        state
    );
    upgraded.pool.close().await;

    let second_boot = SqliteStore::new_for_runtime(path, &SqliteStorageConfig::default(), true)
        .await
        .unwrap();
    assert_eq!(
        second_boot
            .get_context_state("ctx-upgrade")
            .await
            .unwrap()
            .unwrap()
            .state,
        state
    );
}

#[tokio::test]
async fn batch2_startup_migration_fails_closed_on_unmigrated_pending_or_dual_tables() {
    use crate::context_store::{context_state_commitment, context_state_hash};
    use crate::orchestrator::context::MindState;

    for case in [
        "legacy_control",
        "unsupported_control",
        "unmigrated_mind_projections",
        "stale_contextdb_behind_mind_projections",
        "divergent_equal_revision_mind_projections",
        "unmigrated_context_heads",
        "divergent_equal_revision_context_heads_head_event_id",
        "pending_signal_outbox",
        "unknown_signal_outbox_status",
        "dual_contextdb_tables",
        "mixed_contextdb_family",
    ] {
        let tmp_file = TempSqliteDb::new().unwrap();
        let path = tmp_file.path().to_str().unwrap();
        let store = SqliteStore::new(path).await.unwrap();
        let mut base_hash = String::new();
        if matches!(
            case,
            "stale_contextdb_behind_mind_projections"
                | "divergent_equal_revision_mind_projections"
                | "divergent_equal_revision_context_heads_head_event_id"
        ) {
            store
                .create_test_context(NewCognitiveContext {
                    id: "ctx-existing".to_string(),
                    agent_id: "agent-existing".to_string(),
                    title: "Existing Context".to_string(),
                })
                .await
                .unwrap();
            let state = MindState {
                version: 1,
                ..Default::default()
            };
            base_hash = context_state_hash(&state).unwrap();
            store
                .initialize_context_state(
                    "ctx-existing",
                    &state,
                    &context_state_commitment(&state).unwrap(),
                    None,
                    &[],
                )
                .await
                .unwrap();
        }
        store.pool.close().await;

        let mut conn = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(false),
        )
        .await
        .unwrap();
        match case {
            "legacy_control" | "unsupported_control" => {
                let value = if case == "legacy_control" {
                    "legacy"
                } else {
                    "unknown_engine"
                };
                sqlx::query(
                    "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO cognitive_store_control VALUES (1, ?, '2026-01-01T00:00:00Z')",
                )
                .bind(value)
                .execute(&mut conn)
                .await
                .unwrap();
            }
            "unmigrated_mind_projections"
            | "stale_contextdb_behind_mind_projections"
            | "divergent_equal_revision_mind_projections" => {
                sqlx::query(
                    "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await
                .unwrap();
                let (ctx_id, rev, hash) = match case {
                    "unmigrated_mind_projections" => ("ctx-missing", 0_i64, "h".to_string()),
                    "stale_contextdb_behind_mind_projections" => ("ctx-existing", 2_i64, base_hash),
                    "divergent_equal_revision_mind_projections" => {
                        ("ctx-existing", 1_i64, "different-hash".to_string())
                    }
                    _ => unreachable!(),
                };
                sqlx::query(
                    "INSERT INTO mind_projections VALUES (?, ?, '{}', ?, '2026-01-01T00:00:00Z')",
                )
                .bind(ctx_id)
                .bind(rev)
                .bind(hash)
                .execute(&mut conn)
                .await
                .unwrap();
            }
            "unmigrated_context_heads" | "divergent_equal_revision_context_heads_head_event_id" => {
                sqlx::query(
                    "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await
                .unwrap();
                if case == "unmigrated_context_heads" {
                    sqlx::query(
                        "INSERT INTO context_heads VALUES ('ctx-missing', 0, 'h', NULL, '2026-01-01T00:00:00Z')",
                    )
                    .execute(&mut conn)
                    .await
                    .unwrap();
                } else {
                    sqlx::query(
                        "INSERT INTO context_heads VALUES ('ctx-existing', 1, ?, 'evt-seed', '2026-01-01T00:00:00Z')",
                    )
                    .bind(&base_hash)
                    .execute(&mut conn)
                    .await
                    .unwrap();
                }
            }
            "pending_signal_outbox" | "unknown_signal_outbox_status" => {
                let status = if case == "pending_signal_outbox" {
                    "pending"
                } else {
                    "unknown"
                };
                sqlx::query(
                    "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO signal_outbox VALUES ('evt-unresolved', ?, '2026-01-01T00:00:00Z')",
                )
                .bind(status)
                .execute(&mut conn)
                .await
                .unwrap();
            }
            "dual_contextdb_tables" => {
                sqlx::query(
                    "CREATE TABLE experimental_contextdb_contexts (context_id TEXT PRIMARY KEY)",
                )
                .execute(&mut conn)
                .await
                .unwrap();
            }
            "mixed_contextdb_family" => {
                sqlx::query("DROP TABLE contextdb_receipts")
                    .execute(&mut conn)
                    .await
                    .unwrap();
                sqlx::query(
                    "CREATE TABLE experimental_contextdb_receipts (context_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, receipt_json TEXT NOT NULL, committed_at TEXT NOT NULL, PRIMARY KEY(context_id, idempotency_key))",
                )
                .execute(&mut conn)
                .await
                .unwrap();
            }
            _ => unreachable!(),
        }
        conn.close().await.unwrap();

        let err = SqliteStore::new(path)
            .await
            .err()
            .unwrap_or_else(|| panic!("{case} must fail closed"));
        let msg = err.to_string();
        match case {
            "legacy_control" => assert!(msg.contains("retired 'legacy'"), "{msg}"),
            "unsupported_control" => assert!(msg.contains("unsupported store"), "{msg}"),
            "unmigrated_mind_projections"
            | "stale_contextdb_behind_mind_projections"
            | "unmigrated_context_heads"
            | "divergent_equal_revision_context_heads_head_event_id" => {
                assert!(msg.contains("unmigrated"), "{msg}")
            }
            "divergent_equal_revision_mind_projections" => {
                assert!(msg.contains("corrupt") || msg.contains("diverges"), "{msg}")
            }
            "pending_signal_outbox" | "unknown_signal_outbox_status" => {
                assert!(msg.contains("still contains pending"), "{msg}")
            }
            "dual_contextdb_tables" | "mixed_contextdb_family" => {
                assert!(msg.contains("simultaneously contains"), "{msg}")
            }
            _ => unreachable!(),
        }
    }
}

#[tokio::test]
async fn batch2_startup_accepts_v20_legacy_migrated_hashes_and_rejects_true_divergence() {
    use crate::context_store::{context_state_commitment, context_state_hash};
    use crate::orchestrator::context::{
        mind_state_hash_v20, ContextFrame, FrameIdentityProvenance, MindState,
    };

    let build_pre_batch2_v20_db = |db_path: &str,
                                   state: &MindState,
                                   head_event: &str,
                                   mp_state: &MindState,
                                   mp_hash: &str,
                                   ch_hash: &str,
                                   ch_head_event: &str| {
        let db_path = db_path.to_string();
        let state = state.clone();
        let head_event = head_event.to_string();
        let mp_state = mp_state.clone();
        let mp_hash = mp_hash.to_string();
        let ch_hash = ch_hash.to_string();
        let ch_head_event = ch_head_event.to_string();
        async move {
            let store = SqliteStore::new(&db_path).await.unwrap();
            store
                .append(crate::event::Event::new(
                    head_event.clone(),
                    "agent-v20".into(),
                    "context".into(),
                    "test/v20".into(),
                    serde_json::Map::new(),
                ))
                .await
                .unwrap();
            store
                .create_test_context(NewCognitiveContext {
                    id: "ctx-v20".into(),
                    agent_id: "agent-v20".into(),
                    title: "Historical v20 Migrated Context".into(),
                })
                .await
                .unwrap();
            store
                .initialize_context_state(
                    "ctx-v20",
                    &state,
                    &context_state_commitment(&state).unwrap(),
                    Some(&head_event),
                    &[],
                )
                .await
                .unwrap();
            store.pool.close().await;

            let mut conn = sqlx::SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&db_path)
                    .create_if_missing(false),
            )
            .await
            .unwrap();
            for (new_name, old_name) in [
                ("contextdb_receipts", "experimental_contextdb_receipts"),
                ("contextdb_nodes", "experimental_contextdb_nodes"),
                (
                    "contextdb_runtime_heads",
                    "experimental_contextdb_runtime_heads",
                ),
                ("contextdb_contexts", "experimental_contextdb_contexts"),
            ] {
                sqlx::query(&format!("ALTER TABLE {new_name} RENAME TO {old_name}"))
                    .execute(&mut conn)
                    .await
                    .unwrap();
            }
            sqlx::query(
                "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
            )
            .execute(&mut conn)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO mind_projections VALUES ('ctx-v20', ?, ?, ?, '2026-01-01T00:00:00Z')",
            )
            .bind(i64::try_from(mp_state.version).unwrap())
            .bind(serde_json::to_string(&mp_state).unwrap())
            .bind(&mp_hash)
            .execute(&mut conn)
            .await
            .unwrap();
            sqlx::query(
                "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
            )
            .execute(&mut conn)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO context_heads VALUES ('ctx-v20', ?, ?, ?, '2026-01-01T00:00:00Z')",
            )
            .bind(i64::try_from(state.version).unwrap())
            .bind(&ch_hash)
            .bind(&ch_head_event)
            .execute(&mut conn)
            .await
            .unwrap();
            conn.close().await.unwrap();
        }
    };

    let state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-v20".into(),
            body: "(fact legacy-v20)".into(),
            sources: vec!["evt-v20".into()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..Default::default()
    };
    let canonical_hash = context_state_hash(&state).unwrap();
    let v20_hash = mind_state_hash_v20(&state).unwrap().unwrap();
    assert_ne!(
        v20_hash, canonical_hash,
        "v20 historical hash must differ from canonical hash to reproduce false-divergence bug"
    );

    // 1. Equivalent v20 hashes migrated by HEAD migrate-cognitive-store MUST succeed.
    let ok_db = TempSqliteDb::new().unwrap();
    let ok_path = ok_db.path().to_str().unwrap();
    build_pre_batch2_v20_db(
        ok_path, &state, "evt-v20", &state, &v20_hash, &v20_hash, "evt-v20",
    )
    .await;
    let upgraded = SqliteStore::new_for_runtime(ok_path, &SqliteStorageConfig::default(), true)
        .await
        .unwrap();
    assert_eq!(
        upgraded
            .get_context_state("ctx-v20")
            .await
            .unwrap()
            .unwrap()
            .state,
        state
    );
    assert!(!sqlite_table_exists(&upgraded.pool, "mind_projections")
        .await
        .unwrap());
    assert!(!sqlite_table_exists(&upgraded.pool, "context_heads")
        .await
        .unwrap());
    upgraded.pool.close().await;

    // 2. Modified state JSON even with matching self-consistent v20 hash MUST fail closed.
    let mut other_state = state.clone();
    other_state.frames[0].body = "(fact tampered)".into();
    let other_v20_hash = mind_state_hash_v20(&other_state).unwrap().unwrap();
    let bad_mp_db = TempSqliteDb::new().unwrap();
    let bad_mp_path = bad_mp_db.path().to_str().unwrap();
    build_pre_batch2_v20_db(
        bad_mp_path,
        &state,
        "evt-v20",
        &other_state,
        &other_v20_hash,
        &v20_hash,
        "evt-v20",
    )
    .await;
    assert!(SqliteStore::new(bad_mp_path).await.is_err());

    // 3. Valid v20 hash for a different state in context_heads MUST fail closed.
    let bad_ch_db = TempSqliteDb::new().unwrap();
    let bad_ch_path = bad_ch_db.path().to_str().unwrap();
    build_pre_batch2_v20_db(
        bad_ch_path,
        &state,
        "evt-v20",
        &state,
        &v20_hash,
        &other_v20_hash,
        "evt-v20",
    )
    .await;
    assert!(SqliteStore::new(bad_ch_path).await.is_err());

    // 4. Mismatched head_event_id with matching v20 hash MUST fail closed.
    let bad_evt_db = TempSqliteDb::new().unwrap();
    let bad_evt_path = bad_evt_db.path().to_str().unwrap();
    build_pre_batch2_v20_db(
        bad_evt_path,
        &state,
        "evt-v20",
        &state,
        &v20_hash,
        &v20_hash,
        "evt-other",
    )
    .await;
    assert!(SqliteStore::new(bad_evt_path).await.is_err());
}
