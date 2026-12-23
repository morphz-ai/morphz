use super::*;

#[tokio::test]
async fn event_batch_is_ordered_and_atomic() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let event = |id: &str, value: &str| {
        Event::new(
            id.to_string(),
            "batch-writer".to_string(),
            "user_message".to_string(),
            "chat/user_message".to_string(),
            [
                ("context_id".to_string(), serde_json::json!("batch-context")),
                ("session_id".to_string(), serde_json::json!("batch-session")),
                ("text".to_string(), serde_json::json!(value)),
            ]
            .into_iter()
            .collect(),
        )
    };
    store
        .append_batch(vec![
            EventAppend {
                event: event("batch-1", "one"),
            },
            EventAppend {
                event: event("batch-2", "two"),
            },
            EventAppend {
                event: event("batch-3", "three"),
            },
        ])
        .await
        .unwrap();
    let stored = store
        .query(QueryFilter {
            context_id: Some("batch-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        stored
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["batch-1", "batch-2", "batch-3"]
    );
    let conflicting = event("batch-2", "different");
    let error = store
        .append_batch(vec![
            EventAppend {
                event: event("batch-rollback", "must not survive"),
            },
            EventAppend { event: conflicting },
        ])
        .await
        .unwrap_err();
    assert!(error.to_string().contains("已被不同内容占用"));
    assert!(store
        .query(QueryFilter {
            event_id: Some("batch-rollback".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn user_message_commits_its_thread_signal_before_dispatch() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = Arc::new(SqliteStore::new(path).await.unwrap());
    store
        .create_test_context(NewCognitiveContext {
            id: "outbox-context".to_string(),
            agent_id: "outbox-agent".to_string(),
            title: "Outbox Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "outbox-session".to_string(),
            agent_id: "outbox-agent".to_string(),
            context_id: "outbox-context".to_string(),
            parent_session_id: None,
            title: "Outbox Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "outbox-session", "principal-outbox").await;
    let event = Event::new(
        "outbox-event".to_string(),
        "fixture".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        [
            (
                "context_id".to_string(),
                serde_json::json!("outbox-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("outbox-session"),
            ),
            (
                "client_message_id".to_string(),
                serde_json::json!("outbox-client-message"),
            ),
            (
                "principal_id".to_string(),
                serde_json::json!("principal-outbox"),
            ),
            ("text".to_string(), serde_json::json!("continue")),
        ]
        .into_iter()
        .collect(),
    );
    assert!(matches!(
        store
            .claim_message(
                "outbox-session",
                "outbox-client-message",
                &event,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::Accepted { .. }
    ));
    let thread = store.get_thread_by_root(&event.id).await.unwrap().unwrap();
    let pending = store
        .next_pending_thread_signal(&thread.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.event_id, event.id);

    // Simulate a process crash after the Event+Signal transaction
    // committed but before EventBus could invoke the Orchestrator.
    store.pool.close().await;
    drop(store);
    let store = Arc::new(SqliteStore::new(path).await.unwrap());
    let thread = store.get_thread_by_root(&event.id).await.unwrap().unwrap();
    assert!(store
        .next_pending_thread_signal(&thread.id)
        .await
        .unwrap()
        .is_some());
    let stored_event = store
        .query(QueryFilter {
            event_id: Some(event.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let sequence = stored_event.sequence.unwrap();
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&event.id),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: event.id.clone(),
                principal_id: None,
                sequence,
                kind: event.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "outbox-activation".to_string(),
                agent_id: "outbox-agent".to_string(),
                context_id: "outbox-context".to_string(),
                session_id: "outbox-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: event.id.clone(),
                trigger_sequence: sequence,
                trigger_kind: event.topic.clone(),
                parent_activation_id: None,
                root_turn_id: event.id.clone(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activation.id, "outbox-activation");
    assert!(store
        .next_pending_thread_signal(&thread.id)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn queued_activation_admission_query_is_bounded_reserved_and_restart_safe() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "admission-context".to_string(),
            agent_id: "admission-agent".to_string(),
            title: "Admission Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "admission-session".to_string(),
            agent_id: "admission-agent".to_string(),
            context_id: "admission-context".to_string(),
            parent_session_id: None,
            title: "Admission Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let fixtures = [
        (
            "interactive",
            crate::event::TYPE_USER_MESSAGE,
            "chat/user_message",
            serde_json::Map::new(),
            crate::admission::AdmissionClass::InteractiveControl,
        ),
        (
            "delivery",
            crate::event::TYPE_TOOL_OUTPUT,
            "chat/thread_completion_ready",
            serde_json::Map::new(),
            crate::admission::AdmissionClass::Delivery,
        ),
        (
            "objective",
            crate::event::TYPE_TOOL_OUTPUT,
            "objective/resume",
            serde_json::Map::new(),
            crate::admission::AdmissionClass::Objective,
        ),
        (
            "scheduled",
            crate::event::TYPE_TOOL_OUTPUT,
            "chat/schedule_due",
            serde_json::Map::new(),
            crate::admission::AdmissionClass::ScheduledBackground,
        ),
        (
            "maintenance",
            crate::event::TYPE_TOOL_OUTPUT,
            "runtime/context_maintenance",
            serde_json::Map::new(),
            crate::admission::AdmissionClass::Maintenance,
        ),
    ];

    for (name, event_type, topic, extra_payload, _) in &fixtures {
        let event_id = format!("admission-event-{name}");
        let root_turn_id = format!("admission-root-{name}");
        let mut payload = serde_json::Map::from_iter([
            (
                "context_id".to_string(),
                serde_json::json!("admission-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("admission-session"),
            ),
            ("root_turn_id".to_string(), serde_json::json!(root_turn_id)),
        ]);
        payload.extend(extra_payload.clone());
        store
            .append(Event::new(
                event_id.clone(),
                "fixture".to_string(),
                (*event_type).to_string(),
                (*topic).to_string(),
                payload,
            ))
            .await
            .unwrap();
        let sequence = store
            .query(QueryFilter {
                event_id: Some(event_id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap();
        let thread = store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("admission-thread-{name}"),
                agent_id: "admission-agent".to_string(),
                context_id: "admission-context".to_string(),
                session_id: "admission-session".to_string(),
                initiating_principal_id: None,
                root_turn_id: root_turn_id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let activation = store
            .claim_thread_signal_batch(
                NewThreadSignal {
                    id: format!("admission-signal-{name}"),
                    thread_id: thread.id,
                    thread_generation: thread.generation,
                    event_id: event_id.clone(),
                    principal_id: None,
                    sequence,
                    kind: (*topic).to_string(),
                    parent_activation_id: None,
                },
                NewThreadActivation {
                    id: format!("admission-activation-{name}"),
                    agent_id: "admission-agent".to_string(),
                    context_id: "admission-context".to_string(),
                    session_id: "admission-session".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: event_id,
                    trigger_sequence: sequence,
                    trigger_kind: (*topic).to_string(),
                    parent_activation_id: None,
                    root_turn_id,
                },
                32,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activation.status, ThreadActivationStatus::Queued);
    }

    let first_three = store
        .list_queued_thread_activations_for_admission(3, 1, 60_000)
        .await
        .unwrap();
    assert_eq!(first_three.len(), 3);
    assert_eq!(
        first_three
            .iter()
            .map(|(_, class)| *class)
            .collect::<Vec<_>>(),
        fixtures[..3]
            .iter()
            .map(|fixture| fixture.4)
            .collect::<Vec<_>>()
    );

    store.pool.close().await;
    drop(store);
    let restarted = SqliteStore::new(path).await.unwrap();
    let rebuilt = restarted
        .list_queued_thread_activations_for_admission(16, 4, 60_000)
        .await
        .unwrap();
    assert_eq!(rebuilt.len(), fixtures.len());
    assert_eq!(
        rebuilt.iter().map(|(_, class)| *class).collect::<Vec<_>>(),
        fixtures.iter().map(|fixture| fixture.4).collect::<Vec<_>>()
    );

    let old = (Utc::now() - chrono::Duration::minutes(5))
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        "UPDATE thread_activations SET created_at = ?, updated_at = ? WHERE id = 'admission-activation-maintenance'",
    )
    .bind(&old)
    .bind(&old)
    .execute(&restarted.pool)
    .await
    .unwrap();
    let aged = restarted
        .list_queued_thread_activations_for_admission(1, 0, 30_000)
        .await
        .unwrap();
    assert_eq!(aged.len(), 1);
    assert_eq!(aged[0].1, crate::admission::AdmissionClass::Maintenance);
    assert_eq!(aged[0].0.id, "admission-activation-maintenance");

    let much_older = (Utc::now() - chrono::Duration::minutes(10))
        .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    for index in 0..8 {
        let event_id = format!("aged-general-event-{index}");
        restarted
            .append(Event::new(
                event_id.clone(),
                "fixture".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                serde_json::Map::from_iter([
                    (
                        "context_id".to_string(),
                        serde_json::json!("admission-context"),
                    ),
                    (
                        "session_id".to_string(),
                        serde_json::json!("admission-session"),
                    ),
                ]),
            ))
            .await
            .unwrap();
        let sequence = restarted
            .query(QueryFilter {
                event_id: Some(event_id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()[0]
            .sequence
            .unwrap();
        sqlx::query(
            r#"INSERT INTO thread_activations
               (id, revision, agent_id, context_id, session_id,
                trigger_event_id, trigger_sequence, trigger_kind,
                root_turn_id, status, created_at, updated_at)
               VALUES (?, 1, 'admission-agent', 'admission-context',
                       'admission-session', ?, ?, 'chat/tool_output', ?,
                       'queued', ?, ?)"#,
        )
        .bind(format!("aged-general-activation-{index}"))
        .bind(event_id)
        .bind(i64::try_from(sequence).unwrap())
        .bind(format!("aged-general-root-{index}"))
        .bind(&much_older)
        .bind(&much_older)
        .execute(&restarted.pool)
        .await
        .unwrap();
    }
    let reserved_window = restarted
        .list_queued_thread_activations_for_admission(3, 1, 30_000)
        .await
        .unwrap();
    assert_eq!(reserved_window.len(), 3);
    assert!(reserved_window
        .iter()
        .any(|(activation, _)| activation.id == "admission-activation-interactive"));
    assert!(
        reserved_window
            .iter()
            .filter(|(_, class)| !class.uses_reserved_lane())
            .count()
            <= 2,
        "aged general rows must not consume the declared reserved queue seat"
    );

    // A bounded process-local window is not a durable queue bound. Rows
    // outside it stay queued in SQLite and become eligible after the
    // admitted row crosses to Running; no synthetic failed/cancelled state
    // is written for backpressure.
    let controller = crate::activation_admission::ActivationAdmissionController::new(
        crate::activation_admission::ActivationAdmissionLimits {
            total_slots: 1,
            dialogue_delivery_slots: 0,
            max_queued: 1,
            dialogue_delivery_queue_slots: 0,
            aging_promotion_interval_ms: 60_000,
        },
    );
    for (index, (activation, class)) in rebuilt.iter().enumerate() {
        let outcome = controller
            .restore_queued(crate::admission::AdmissionKey::new(
                activation.id.clone(),
                activation.agent_id.clone(),
                activation.context_id.clone(),
                activation.session_id.clone(),
                *class,
                activation.created_at.timestamp_millis(),
            ))
            .unwrap();
        assert_eq!(
            outcome,
            if index == 0 {
                crate::activation_admission::RestoreQueuedOutcome::Restored
            } else {
                crate::activation_admission::RestoreQueuedOutcome::DeferredWindowFull
            }
        );
        assert_eq!(
            restarted
                .get_thread_activation(&activation.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            ThreadActivationStatus::Queued
        );
    }
    let first = &rebuilt[0].0;
    let running = match restarted
        .update_thread_activation(
            &first.id,
            first.revision,
            ThreadActivationStatus::Running,
            Some("test-runtime"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected admission mutation: {other:?}"),
    };
    assert_eq!(running.status, ThreadActivationStatus::Running);
    assert!(controller.forget(&first.id));
    let next = restarted
        .list_queued_thread_activations_for_admission(1, 0, 60_000)
        .await
        .unwrap();
    assert_eq!(next.len(), 1);
    assert_ne!(next[0].0.id, first.id);
    assert_eq!(
        controller
            .restore_queued(crate::admission::AdmissionKey::new(
                next[0].0.id.clone(),
                next[0].0.agent_id.clone(),
                next[0].0.context_id.clone(),
                next[0].0.session_id.clone(),
                next[0].1,
                next[0].0.created_at.timestamp_millis(),
            ))
            .unwrap(),
        crate::activation_admission::RestoreQueuedOutcome::Restored
    );
}

#[tokio::test]
async fn thread_signals_are_claimed_in_one_bounded_ordered_activation_batch() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp_file.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "signal-context".to_string(),
            agent_id: "signal-agent".to_string(),
            title: "Signal Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "signal-session".to_string(),
            agent_id: "signal-agent".to_string(),
            context_id: "signal-context".to_string(),
            parent_session_id: None,
            title: "Signal Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "signal-thread".to_string(),
            agent_id: "signal-agent".to_string(),
            context_id: "signal-context".to_string(),
            session_id: "signal-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "signal-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    for event_id in ["signal-event-1", "signal-event-2", "signal-event-3"] {
        store
            .append(Event::new(
                event_id.to_string(),
                "fixture".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                [
                    (
                        "context_id".to_string(),
                        serde_json::json!("signal-context"),
                    ),
                    (
                        "session_id".to_string(),
                        serde_json::json!("signal-session"),
                    ),
                    ("root_turn_id".to_string(), serde_json::json!("signal-root")),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }
    let events = store
        .query(QueryFilter {
            context_id: Some("signal-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sequence = |event_id: &str| {
        events
            .iter()
            .find(|event| event.id == event_id)
            .and_then(|event| event.sequence)
            .unwrap()
    };
    let signal = |index: usize| NewThreadSignal {
        id: format!("signal-{index}"),
        thread_id: thread.id.clone(),
        thread_generation: thread.generation,
        event_id: format!("signal-event-{index}"),
        principal_id: None,
        sequence: sequence(&format!("signal-event-{index}")),
        kind: "chat/tool_output".to_string(),
        parent_activation_id: None,
    };
    let activation = |index: usize| NewThreadActivation {
        id: format!("activation-{index}"),
        agent_id: "signal-agent".to_string(),
        context_id: "signal-context".to_string(),
        session_id: "signal-session".to_string(),
        initiating_principal_id: None,
        trigger_event_id: format!("signal-event-{index}"),
        trigger_sequence: sequence(&format!("signal-event-{index}")),
        trigger_kind: "chat/tool_output".to_string(),
        parent_activation_id: None,
        root_turn_id: "signal-root".to_string(),
    };

    let first = store
        .claim_thread_signal_batch(signal(1), activation(1), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        store
            .get_context_cognitive_clock("signal-context")
            .await
            .unwrap()
            .tick,
        1
    );
    assert_eq!(first.trigger_event_id, "signal-event-1");
    let first_signals = store.list_activation_signals(&first.id).await.unwrap();
    assert_eq!(first_signals.len(), 1);
    assert_eq!(first_signals[0].id, "signal-1");
    assert_eq!(first_signals[0].status, ThreadSignalStatus::Claimed);

    assert!(store
        .claim_thread_signal_batch(signal(2), activation(2), 32)
        .await
        .unwrap()
        .is_none());
    assert!(store
        .claim_thread_signal_batch(signal(3), activation(3), 32)
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .list_context_thread_signals("signal-context", Some(ThreadSignalStatus::Pending))
            .await
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        store
            .get_context_cognitive_clock("signal-context")
            .await
            .unwrap()
            .tick,
        1,
        "pending Signals have not crossed the unique Activation claim boundary"
    );

    let completed = store
        .update_thread_activation(
            &first.id,
            first.revision,
            ThreadActivationStatus::Succeeded,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert!(matches!(completed, ThreadActivationMutation::Updated(_)));
    assert_eq!(
        store.list_activation_signals(&first.id).await.unwrap()[0].status,
        ThreadSignalStatus::Acknowledged
    );

    let batched = store
        .claim_thread_signal_batch(signal(2), activation(2), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batched.trigger_event_id, "signal-event-2");
    let claimed = store.list_activation_signals(&batched.id).await.unwrap();
    assert_eq!(
        claimed
            .iter()
            .map(|signal| signal.event_id.as_str())
            .collect::<Vec<_>>(),
        vec!["signal-event-2", "signal-event-3"]
    );
    assert!(claimed
        .iter()
        .all(|signal| signal.status == ThreadSignalStatus::Claimed));
    let clock = store
        .get_context_cognitive_clock("signal-context")
        .await
        .unwrap();
    assert_eq!(clock.tick, 2, "one multi-Signal batch advances one tick");
    assert_eq!(clock.last_signal_batch_id.as_deref(), Some("activation-2"));

    let duplicate = store
        .claim_thread_signal_batch(signal(2), activation(2), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(duplicate.id, "activation-2");
    assert_eq!(
        store
            .get_context_cognitive_clock("signal-context")
            .await
            .unwrap()
            .tick,
        2,
        "duplicate Signal delivery must be idempotent"
    );

    let batched = match store
        .update_thread_activation(
            &batched.id,
            batched.revision,
            ThreadActivationStatus::Succeeded,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(updated) => updated,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    assert!(batched.status.is_terminal());

    for event_id in ["signal-event-4", "signal-event-5"] {
        store
            .append_to_thread(
                Event::new(
                    event_id.to_string(),
                    "fixture".to_string(),
                    crate::event::TYPE_TOOL_OUTPUT.to_string(),
                    "chat/tool_output".to_string(),
                    [
                        (
                            "context_id".to_string(),
                            serde_json::json!("signal-context"),
                        ),
                        (
                            "session_id".to_string(),
                            serde_json::json!("signal-session"),
                        ),
                        ("root_turn_id".to_string(), serde_json::json!("signal-root")),
                    ]
                    .into_iter()
                    .collect(),
                ),
                "signal-thread",
            )
            .await
            .unwrap();
    }
    let later = store
        .query(QueryFilter {
            context_id: Some("signal-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let later_sequence = |event_id: &str| {
        later
            .iter()
            .find(|event| event.id == event_id)
            .and_then(|event| event.sequence)
            .unwrap()
    };
    let sequence_4 = later_sequence("signal-event-4");
    let sequence_5 = later_sequence("signal-event-5");
    let left_store = Arc::clone(&store);
    let right_store = Arc::clone(&store);
    let left = tokio::spawn(async move {
        left_store
            .claim_thread_signal_batch(
                NewThreadSignal {
                    id: "signal-4".to_string(),
                    thread_id: "signal-thread".to_string(),
                    thread_generation: 1,
                    event_id: "signal-event-4".to_string(),
                    principal_id: None,
                    sequence: sequence_4,
                    kind: "chat/tool_output".to_string(),
                    parent_activation_id: None,
                },
                NewThreadActivation {
                    id: "activation-4".to_string(),
                    agent_id: "signal-agent".to_string(),
                    context_id: "signal-context".to_string(),
                    session_id: "signal-session".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: "signal-event-4".to_string(),
                    trigger_sequence: sequence_4,
                    trigger_kind: "chat/tool_output".to_string(),
                    parent_activation_id: None,
                    root_turn_id: "signal-root".to_string(),
                },
                1,
            )
            .await
            .unwrap()
    });
    let right = tokio::spawn(async move {
        right_store
            .claim_thread_signal_batch(
                NewThreadSignal {
                    id: "signal-5".to_string(),
                    thread_id: "signal-thread".to_string(),
                    thread_generation: 1,
                    event_id: "signal-event-5".to_string(),
                    principal_id: None,
                    sequence: sequence_5,
                    kind: "chat/tool_output".to_string(),
                    parent_activation_id: None,
                },
                NewThreadActivation {
                    id: "activation-5".to_string(),
                    agent_id: "signal-agent".to_string(),
                    context_id: "signal-context".to_string(),
                    session_id: "signal-session".to_string(),
                    initiating_principal_id: None,
                    trigger_event_id: "signal-event-5".to_string(),
                    trigger_sequence: sequence_5,
                    trigger_kind: "chat/tool_output".to_string(),
                    parent_activation_id: None,
                    root_turn_id: "signal-root".to_string(),
                },
                1,
            )
            .await
            .unwrap()
    });
    let (left, right) = tokio::join!(left, right);
    let mut claimed_ids = [left.unwrap(), right.unwrap()]
        .into_iter()
        .flatten()
        .map(|activation| activation.id)
        .collect::<Vec<_>>();
    // Both claimants may legitimately receive the same Activation: one
    // creates the bounded batch, while the other observes that its Signal
    // was already linked and receives the idempotent existing result.
    // Single-flight is a property of durable Activation identity, not of
    // how many concurrent callers receive that identity.
    claimed_ids.sort();
    claimed_ids.dedup();
    assert_eq!(
        claimed_ids.len(),
        1,
        "Thread Activation 必须 single-flight; claimed={claimed_ids:?}"
    );
    let active = store
        .list_context_thread_activations("signal-context", false)
        .await
        .unwrap();
    assert_eq!(active.len(), 1, "数据库中只能保留一个活动 Activation");
    assert_eq!(active[0].id, claimed_ids[0]);
    assert_eq!(
        store
            .get_context_cognitive_clock("signal-context")
            .await
            .unwrap()
            .tick,
        3,
        "competing workers may create only one clock-advancing batch"
    );
}

#[tokio::test]
async fn direct_thread_signal_waits_out_sqlite_writer_contention() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = Arc::new(
        SqliteStore::new(path.to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "contention-context".to_string(),
            agent_id: "contention-agent".to_string(),
            title: "Contention Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "contention-session".to_string(),
            agent_id: "contention-agent".to_string(),
            context_id: "contention-context".to_string(),
            parent_session_id: None,
            title: "Contention Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "contention-thread".to_string(),
            agent_id: "contention-agent".to_string(),
            context_id: "contention-context".to_string(),
            session_id: "contention-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "contention-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("contention-test"),
        })
        .await
        .unwrap();
    let event = Event::new(
        "contention-event".to_string(),
        "fixture".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            (
                "context_id".to_string(),
                serde_json::json!("contention-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("contention-session"),
            ),
            (
                "root_turn_id".to_string(),
                serde_json::json!("contention-root"),
            ),
        ]
        .into_iter()
        .collect(),
    );

    let options = SqliteConnectOptions::new()
        .filename(&path)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::ZERO);
    let mut writer = SqliteConnection::connect_with(&options).await.unwrap();
    writer.execute("BEGIN IMMEDIATE").await.unwrap();

    let append_store = Arc::clone(&store);
    let append_event = event.clone();
    let append_thread_id = thread.id.clone();
    let append = tokio::spawn(async move {
        append_store
            .append_to_thread(append_event, &append_thread_id)
            .await
    });

    // SqliteStore's ordinary busy timeout is five seconds. Holding the
    // external Writer beyond that boundary proves append_to_thread does
    // not turn the first SQLITE_BUSY into a terminal Thread failure.
    tokio::time::sleep(Duration::from_millis(5_100)).await;
    assert!(
        !append.is_finished(),
        "Direct Thread Signal must remain pending while contention is transient"
    );
    writer.execute("COMMIT").await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), append)
        .await
        .expect("Direct Thread Signal should finish after the Writer is released")
        .unwrap()
        .unwrap();

    store
        .append_to_thread(event, &thread.id)
        .await
        .expect("retry/replay must preserve the same immutable Event and Signal");
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some("contention-event".to_string()),
                context_id: Some("contention-context".to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .list_context_thread_signals("contention-context", None)
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .get_thread(&thread.id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Open
    );
}

#[tokio::test]
async fn activation_signal_binding_waits_out_sqlite_writer_contention() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let store = Arc::new(
        SqliteStore::new(path.to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .create_test_context(NewCognitiveContext {
            id: "binding-contention-context".to_string(),
            agent_id: "binding-contention-agent".to_string(),
            title: "Binding contention Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "binding-contention-session".to_string(),
            agent_id: "binding-contention-agent".to_string(),
            context_id: "binding-contention-context".to_string(),
            parent_session_id: None,
            title: "Binding contention Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "binding-contention-thread".to_string(),
            agent_id: "binding-contention-agent".to_string(),
            context_id: "binding-contention-context".to_string(),
            session_id: "binding-contention-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "binding-contention-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("binding-contention-test"),
        })
        .await
        .unwrap();
    let trigger = Event::new(
        "binding-contention-trigger".to_string(),
        "fixture".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "binding-contention-context",
            "session_id": "binding-contention-session",
            "root_turn_id": "binding-contention-root"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(trigger.clone()).await.unwrap();
    let trigger_sequence = store
        .query(QueryFilter {
            event_id: Some(trigger.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: "binding-contention-trigger-signal".to_string(),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: trigger.id.clone(),
                principal_id: None,
                sequence: trigger_sequence,
                kind: trigger.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "binding-contention-activation".to_string(),
                agent_id: "binding-contention-agent".to_string(),
                context_id: "binding-contention-context".to_string(),
                session_id: "binding-contention-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: trigger.id,
                trigger_sequence,
                trigger_kind: trigger.topic,
                parent_activation_id: None,
                root_turn_id: "binding-contention-root".to_string(),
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
            Some("test-runtime"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(activation) => activation,
        mutation => panic!("unexpected Activation transition: {mutation:?}"),
    };
    let supplemental = Event::new(
        "binding-contention-supplemental".to_string(),
        "fixture".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        serde_json::json!({
            "context_id": "binding-contention-context",
            "session_id": "binding-contention-session",
            "root_turn_id": "binding-contention-root"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store
        .append_to_thread(supplemental.clone(), &thread.id)
        .await
        .unwrap();

    let options = SqliteConnectOptions::new()
        .filename(&path)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::ZERO);
    let mut writer = SqliteConnection::connect_with(&options).await.unwrap();
    writer.execute("BEGIN IMMEDIATE").await.unwrap();

    let binding_store = Arc::clone(&store);
    let activation_id = activation.id.clone();
    let supplemental_id = supplemental.id.clone();
    let binding = tokio::spawn(async move {
        binding_store
            .bind_activation_input_signals(&activation_id, &[supplemental_id])
            .await
    });

    // Crossing the connection busy timeout proves the Runtime-owned retry
    // keeps the Signal pending instead of failing its long-running Thread.
    tokio::time::sleep(Duration::from_millis(5_100)).await;
    assert!(!binding.is_finished());
    writer.execute("COMMIT").await.unwrap();
    let bound = tokio::time::timeout(Duration::from_secs(3), binding)
        .await
        .expect("Signal binding should finish after the Writer is released")
        .unwrap()
        .unwrap();
    assert_eq!(bound.len(), 1);
    assert_eq!(bound[0].event_id, supplemental.id);
    assert_eq!(bound[0].status, ThreadSignalStatus::Claimed);
    assert!(store
        .next_pending_thread_signal(&thread.id)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn exact_direct_signal_replay_is_idempotent_after_thread_termination() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "terminal-replay-context".to_string(),
            agent_id: "terminal-replay-agent".to_string(),
            title: "Terminal Replay Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "terminal-replay-session".to_string(),
            agent_id: "terminal-replay-agent".to_string(),
            context_id: "terminal-replay-context".to_string(),
            parent_session_id: None,
            title: "Terminal Replay Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "terminal-replay-thread".to_string(),
            agent_id: "terminal-replay-agent".to_string(),
            context_id: "terminal-replay-context".to_string(),
            session_id: "terminal-replay-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "terminal-replay-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let event = Event::new(
        "terminal-replay-event".to_string(),
        "fixture".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            (
                "context_id".to_string(),
                serde_json::json!("terminal-replay-context"),
            ),
            (
                "session_id".to_string(),
                serde_json::json!("terminal-replay-session"),
            ),
            (
                "root_turn_id".to_string(),
                serde_json::json!("terminal-replay-root"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    store
        .append_to_thread(event.clone(), &thread.id)
        .await
        .unwrap();
    let terminal = match store
        .update_thread(
            &thread.id,
            thread.revision,
            None,
            Some(ThreadLifecycle::Completed),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected Thread mutation: {other:?}"),
    };
    assert_eq!(terminal.lifecycle, ThreadLifecycle::Completed);

    store
        .append_to_thread(event, &terminal.id)
        .await
        .expect("an exact immutable Event/Signal replay must remain idempotent");
    assert_eq!(
        store
            .list_context_thread_signals("terminal-replay-context", None)
            .await
            .unwrap()
            .len(),
        1
    );

    let error = store
        .append_to_thread(
            Event::new(
                "terminal-replay-new-event".to_string(),
                "fixture".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                [
                    (
                        "context_id".to_string(),
                        serde_json::json!("terminal-replay-context"),
                    ),
                    (
                        "session_id".to_string(),
                        serde_json::json!("terminal-replay-session"),
                    ),
                ]
                .into_iter()
                .collect(),
            ),
            &terminal.id,
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("不能投递到已终结 Thread"));
}

#[tokio::test]
async fn response_annotations_are_frozen_and_isolate_ingress_batches() {
    use crate::response_annotations::Protocol;
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_str().unwrap();
    let store = SqliteStore::new(path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "annotations-context".into(),
            agent_id: "annotations-agent".into(),
            title: "annotations".into(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "annotations-session".into(),
            agent_id: "annotations-agent".into(),
            context_id: "annotations-context".into(),
            parent_session_id: None,
            title: "annotations".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "annotations-session", "annotations-principal").await;
    for (index, protocol) in [(1, Protocol::Off), (2, Protocol::On), (3, Protocol::On)] {
        let mut payload = serde_json::json!({
            "context_id": "annotations-context", "session_id": "annotations-session", "principal_id": "annotations-principal",
            "text": format!("message {index}"), "dispatch_mode": "interrupt"
        }).as_object().unwrap().clone();
        if !protocol.is_off() {
            payload.insert("response_annotations".into(), serde_json::json!(protocol));
        }
        let event = Event::new(
            format!("annotations-event-{index}"),
            "User".into(),
            crate::event::TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            payload,
        );
        assert!(matches!(
            store
                .claim_message(
                    "annotations-session",
                    &format!("annotations-client-{index}"),
                    &event,
                    MessageDispatchMode::Interrupt
                )
                .await
                .unwrap(),
            MessageClaim::Accepted { .. }
        ));
    }
    let signals = sqlx::query("SELECT event_id, thread_id FROM thread_signals WHERE event_id LIKE 'annotations-event-%' ORDER BY event_id")
        .fetch_all(&store.pool).await.unwrap();
    assert_eq!(signals.len(), 3);
    assert_ne!(
        signals[0].get::<String, _>("thread_id"),
        signals[1].get::<String, _>("thread_id")
    );
    assert_eq!(
        signals[1].get::<String, _>("thread_id"),
        signals[2].get::<String, _>("thread_id")
    );
    let thread = store
        .get_thread(&signals[1].get::<String, _>("thread_id"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.response_annotations, Protocol::On);
    let mut request = NewThread {
        response_annotations: Protocol::On,
        model_alias: thread.model_alias.clone(),
        reasoning_effort: thread.reasoning_effort.clone(),
        id: thread.id.clone(),
        agent_id: thread.agent_id.clone(),
        context_id: thread.context_id.clone(),
        session_id: thread.session_id.clone(),
        initiating_principal_id: thread.initiating_principal_id.clone(),
        root_turn_id: thread.root_turn_id.clone(),
        kind: thread.kind,
        executor_kind: thread.executor_kind.clone(),
        executor_id: thread.executor_id.clone(),
        target_id: thread.target_id.clone(),
        supervision: thread.supervision.clone(),
    };
    assert_eq!(
        store
            .ensure_thread(request.clone())
            .await
            .unwrap()
            .response_annotations,
        Protocol::On
    );
    request.response_annotations = Protocol::Off;
    assert!(
        store.ensure_thread(request).await.is_err(),
        "an existing root's protocol cannot be overwritten"
    );
    let mut disabled = thread.clone();
    disabled.response_annotations = Protocol::Off;
    assert!(serde_json::to_value(&disabled)
        .unwrap()
        .get("response_annotations")
        .is_none());
    let legacy: ThreadRecord =
        serde_json::from_value(serde_json::to_value(&disabled).unwrap()).unwrap();
    assert_eq!(legacy.response_annotations, Protocol::Off);
    drop(store);
    let reopened = SqliteStore::new(path).await.unwrap();
    assert_eq!(
        reopened
            .get_thread(&thread.id)
            .await
            .unwrap()
            .unwrap()
            .response_annotations,
        Protocol::On
    );
}

#[tokio::test]
async fn consecutive_unread_user_messages_share_the_next_dialogue_turn() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "dialogue-batch-context".to_string(),
            agent_id: "dialogue-batch-agent".to_string(),
            title: "Dialogue Batch Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "dialogue-batch-session".to_string(),
            agent_id: "dialogue-batch-agent".to_string(),
            context_id: "dialogue-batch-context".to_string(),
            parent_session_id: None,
            title: "Dialogue Batch Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    for index in 1..=3 {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("dialogue-batch-thread-{index}"),
                agent_id: "dialogue-batch-agent".to_string(),
                context_id: "dialogue-batch-context".to_string(),
                session_id: "dialogue-batch-session".to_string(),
                initiating_principal_id: Some("principal-reader".to_string()),
                root_turn_id: format!("dialogue-batch-event-{index}"),
                kind: ThreadKind::DialogueTurn,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .append(Event::new(
                format!("dialogue-batch-event-{index}"),
                "fixture".to_string(),
                crate::event::TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                [
                    (
                        "context_id".to_string(),
                        serde_json::json!("dialogue-batch-context"),
                    ),
                    (
                        "session_id".to_string(),
                        serde_json::json!("dialogue-batch-session"),
                    ),
                    (
                        "root_turn_id".to_string(),
                        serde_json::json!(format!("dialogue-batch-event-{index}")),
                    ),
                    (
                        "principal_id".to_string(),
                        serde_json::json!("principal-reader"),
                    ),
                    (
                        "text".to_string(),
                        serde_json::json!(format!("message {index}")),
                    ),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();
    }
    let events = store
        .query(QueryFilter {
            context_id: Some("dialogue-batch-context".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sequence = |index: usize| {
        events
            .iter()
            .find(|event| event.id == format!("dialogue-batch-event-{index}"))
            .and_then(|event| event.sequence)
            .unwrap()
    };
    let signal = |index: usize| NewThreadSignal {
        id: format!("dialogue-batch-signal-{index}"),
        thread_id: format!("dialogue-batch-thread-{index}"),
        thread_generation: 1,
        event_id: format!("dialogue-batch-event-{index}"),
        principal_id: Some("principal-reader".to_string()),
        sequence: sequence(index),
        kind: "chat/user_message".to_string(),
        parent_activation_id: None,
    };
    let activation = |index: usize| NewThreadActivation {
        id: format!("dialogue-batch-activation-{index}"),
        agent_id: "dialogue-batch-agent".to_string(),
        context_id: "dialogue-batch-context".to_string(),
        session_id: "dialogue-batch-session".to_string(),
        initiating_principal_id: Some("principal-reader".to_string()),
        trigger_event_id: format!("dialogue-batch-event-{index}"),
        trigger_sequence: sequence(index),
        trigger_kind: "chat/user_message".to_string(),
        parent_activation_id: None,
        root_turn_id: format!("dialogue-batch-event-{index}"),
    };

    let first = store
        .claim_thread_signal_batch(signal(1), activation(1), 32)
        .await
        .unwrap()
        .unwrap();
    let first = match store
        .update_thread_activation(
            &first.id,
            first.revision,
            ThreadActivationStatus::Running,
            Some("worker-a"),
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(updated) => updated,
        other => panic!("unexpected first activation mutation: {other:?}"),
    };

    let next = store
        .claim_thread_signal_batch(signal(2), activation(2), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.id, "dialogue-batch-activation-2");
    let first = match store
        .update_thread_activation(
            &first.id,
            first.revision,
            ThreadActivationStatus::Running,
            Some("worker-a"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(updated) => updated,
        other => panic!("running DialogueTurn heartbeat was rejected: {other:?}"),
    };
    assert!(matches!(
        store
            .update_thread_activation(
                &next.id,
                next.revision,
                ThreadActivationStatus::Running,
                Some("worker-b"),
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Conflict { .. }
    ));
    assert!(
        !store
            .dialogue_turn_activation_runnable(&next.id)
            .await
            .unwrap(),
        "the next DialogueTurn must stay outside admission while the current turn runs",
    );
    assert!(
        store
            .list_queued_thread_activations_for_admission(32, 8, 60_000)
            .await
            .unwrap()
            .iter()
            .all(|(activation, _)| activation.id != next.id),
        "a blocked DialogueTurn must not busy-loop through the admission refill window",
    );
    assert!(store
        .release_dialogue_turn_activation(&first.id, Utc::now())
        .await
        .unwrap());
    let first = store
        .get_thread_activation(&first.id)
        .await
        .unwrap()
        .unwrap();
    assert!(
        store
            .dialogue_turn_activation_runnable(&next.id)
            .await
            .unwrap(),
        "a DialogueTurn that handed physical work to its Execution phase must release the durable lane before that work reaches terminal state",
    );
    assert!(
        store
            .list_queued_thread_activations_for_admission(32, 8, 60_000)
            .await
            .unwrap()
            .iter()
            .any(|(activation, _)| activation.id == next.id),
        "the refill source must expose the next turn after durable lane release",
    );

    let joined = store
        .claim_thread_signal_batch(signal(3), activation(3), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(joined.id, next.id);
    assert_eq!(
        store
            .list_activation_signals(&next.id)
            .await
            .unwrap()
            .iter()
            .map(|signal| signal.event_id.as_str())
            .collect::<Vec<_>>(),
        vec!["dialogue-batch-event-2", "dialogue-batch-event-3"],
        "all unread messages must retain event-sequence order in one next DialogueTurn",
    );
    assert!(
        store
            .get_thread("dialogue-batch-thread-3")
            .await
            .unwrap()
            .is_none(),
        "the unused candidate Thread must not leak into the scheduler",
    );

    let duplicate = store
        .claim_thread_signal_batch(signal(3), activation(3), 32)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(duplicate.id, next.id);
    assert_eq!(
        store.list_activation_signals(&next.id).await.unwrap().len(),
        2,
        "redelivery must not duplicate a batched input",
    );
    let next = match store
        .update_thread_activation(
            &next.id,
            next.revision,
            ThreadActivationStatus::Running,
            Some("worker-b"),
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(updated) => updated,
        other => panic!(
            "the next DialogueTurn must run while released physical work remains active: {other:?}"
        ),
    };
    assert_eq!(next.status, ThreadActivationStatus::Running);

    let first = match store
        .update_thread_activation(
            &first.id,
            first.revision,
            ThreadActivationStatus::Succeeded,
            None,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(updated) => updated,
        other => panic!("unexpected first completion mutation: {other:?}"),
    };
    assert!(first.status.is_terminal());
}

#[tokio::test]
async fn thread_control_is_revision_checked_and_persisted() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "control-context".to_string(),
            agent_id: "control-agent".to_string(),
            title: "Control Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "control-session".to_string(),
            agent_id: "control-agent".to_string(),
            context_id: "control-context".to_string(),
            parent_session_id: None,
            title: "Control Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "control-thread".to_string(),
            agent_id: "control-agent".to_string(),
            context_id: "control-context".to_string(),
            session_id: "control-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "control-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let paused = match store
        .control_thread(
            &thread.id,
            thread.revision,
            ThreadControlAction::Pause,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected pause mutation: {other:?}"),
    };
    assert_eq!(paused.control_state, ThreadControlState::Paused);
    assert_eq!(paused.lifecycle, ThreadLifecycle::Open);

    assert!(matches!(
        store
            .control_thread(
                &paused.id,
                thread.revision,
                ThreadControlAction::Resume,
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadMutation::Conflict { .. }
    ));

    let resumed = match store
        .control_thread(
            &paused.id,
            paused.revision,
            ThreadControlAction::Resume,
            None,
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected resume mutation: {other:?}"),
    };
    assert_eq!(resumed.control_state, ThreadControlState::Active);
    assert_eq!(resumed.lifecycle, ThreadLifecycle::Open);

    let closed = match store
        .control_thread(
            &resumed.id,
            resumed.revision,
            ThreadControlAction::Cancel,
            Some("test close"),
            Some("test"),
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected close mutation: {other:?}"),
    };
    assert_eq!(closed.lifecycle, ThreadLifecycle::Cancelled);
    assert_eq!(closed.generation, resumed.generation + 1);
    assert_eq!(closed.control_state, ThreadControlState::Active);
    let outcome = store
        .get_thread_outcome(&closed.id)
        .await
        .unwrap()
        .expect("closing a Thread must atomically persist its terminal Outcome");
    assert_eq!(outcome.thread_generation, resumed.generation);
    assert_eq!(outcome.terminal_kind, ThreadLifecycle::Cancelled);
    assert_eq!(outcome.summary.as_deref(), Some("test close"));
    assert!(
        store
            .query(QueryFilter {
                event_id: Some(format!(
                    "thread_cancelled_{}_g{}",
                    resumed.id, resumed.generation
                )),
                ..Default::default()
            })
            .await
            .unwrap()
            .len()
            == 1,
        "the immutable cancellation fact must commit with the control mutation",
    );
}

#[tokio::test]
async fn terminal_thread_group_barrier_is_atomic_and_not_repaired_afterward() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "group-control-context".to_string(),
            agent_id: "group-control-agent".to_string(),
            title: "Group Control Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "group-control-session".to_string(),
            agent_id: "group-control-agent".to_string(),
            context_id: "group-control-context".to_string(),
            parent_session_id: None,
            title: "Group Control Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let mut supervision = crate::memory::ThreadSupervision::runtime("runtime-supervisor");
    supervision.thread_group_id = Some("group-control".to_string());
    let thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "group-control-thread".to_string(),
            agent_id: "group-control-agent".to_string(),
            context_id: "group-control-context".to_string(),
            session_id: "group-control-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "group-control-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision,
        })
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json,
            created_at, updated_at)
           VALUES (?, 1, ?, ?, 'runtime', ?, 1, 'all', 1, 0, 0,
                   'open', '{}', '{}', ?, ?)"#,
    )
    .bind("group-control")
    .bind("group-control-context")
    .bind("group-control-session")
    .bind("runtime-supervisor")
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO thread_group_members
           (group_id, thread_id, ordinal, required, status, created_at, updated_at)
           VALUES (?, ?, 0, 1, 'pending', ?, ?)"#,
    )
    .bind("group-control")
    .bind(&thread.id)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    let closed = match store
        .control_thread(
            &thread.id,
            thread.revision,
            ThreadControlAction::Cancel,
            Some("cancel required member"),
            Some("test"),
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected close mutation: {other:?}"),
    };
    assert_eq!(closed.lifecycle, ThreadLifecycle::Cancelled);
    let group = store
        .get_thread_group("group-control")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(group.status, ThreadGroupStatus::Failed);
    assert_eq!(group.terminal_count, 1);
    assert_eq!(group.successful_count, 0);
    let barrier_id = "thread_group_barrier_group-control_g1";
    assert_eq!(group.barrier_event_id.as_deref(), Some(barrier_id));
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(barrier_id.to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1,
    );
    assert!(matches!(
        store
            .control_thread(
                &thread.id,
                thread.revision,
                ThreadControlAction::Cancel,
                Some("duplicate close"),
                Some("test"),
            )
            .await
            .unwrap(),
        ThreadMutation::Conflict { .. }
    ));
}

#[tokio::test]
async fn attached_group_barrier_wakes_its_parent_thread_after_origin_activation_ends() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "attached-barrier-context".to_string(),
            agent_id: "attached-barrier-agent".to_string(),
            title: "Attached barrier".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "attached-barrier-session".to_string(),
            agent_id: "attached-barrier-agent".to_string(),
            context_id: "attached-barrier-context".to_string(),
            parent_session_id: None,
            title: "Attached barrier".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let parent = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "attached-barrier-parent".to_string(),
            agent_id: "attached-barrier-agent".to_string(),
            context_id: "attached-barrier-context".to_string(),
            session_id: "attached-barrier-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "attached-barrier-parent-root".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let mut child_supervision = ThreadSupervision::attached(
        parent.id.clone(),
        parent.generation,
        "already-finished-origin-activation",
    );
    child_supervision.thread_group_id = Some("attached-barrier-group".to_string());
    let child = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "attached-barrier-child".to_string(),
            agent_id: "attached-barrier-agent".to_string(),
            context_id: "attached-barrier-context".to_string(),
            session_id: "attached-barrier-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "attached-barrier-child-root".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: child_supervision,
        })
        .await
        .unwrap();
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES (?, 1, ?, ?, 'thread', ?, ?, 'all', 1, 0, 0,
                   'open', '{}', '{}', ?, ?)"#,
    )
    .bind("attached-barrier-group")
    .bind("attached-barrier-context")
    .bind("attached-barrier-session")
    .bind(&parent.id)
    .bind(i64::try_from(parent.generation).unwrap())
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO thread_group_members
           (group_id, thread_id, ordinal, required, status, created_at, updated_at)
           VALUES (?, ?, 0, 1, 'pending', ?, ?)"#,
    )
    .bind("attached-barrier-group")
    .bind(&child.id)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    let closed = match store
        .control_thread(
            &child.id,
            child.revision,
            ThreadControlAction::Cancel,
            Some("test barrier wake"),
            Some("test"),
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected close mutation: {other:?}"),
    };
    assert_eq!(closed.lifecycle, ThreadLifecycle::Cancelled);
    let group = store
        .get_thread_group("attached-barrier-group")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(group.status, ThreadGroupStatus::Failed);
    let barrier_id = group.barrier_event_id.expect("terminal barrier event");
    let signal = store
        .next_pending_thread_signal(&parent.id)
        .await
        .unwrap()
        .expect("barrier must wake the parent Thread");
    assert_eq!(signal.event_id, barrier_id);
    assert_eq!(signal.thread_generation, parent.generation);
}

#[tokio::test]
async fn attached_group_can_close_after_its_parent_is_terminal() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "orphaned-group-context".to_string(),
            agent_id: "orphaned-group-agent".to_string(),
            title: "Orphaned attached group".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "orphaned-group-session".to_string(),
            agent_id: "orphaned-group-agent".to_string(),
            context_id: "orphaned-group-context".to_string(),
            parent_session_id: None,
            title: "Orphaned attached group".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let parent = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "orphaned-group-parent".to_string(),
            agent_id: "orphaned-group-agent".to_string(),
            context_id: "orphaned-group-context".to_string(),
            session_id: "orphaned-group-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "orphaned-group-parent-root".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    sqlx::query("UPDATE threads SET status = 'completed' WHERE id = ?")
        .bind(&parent.id)
        .execute(&store.pool)
        .await
        .unwrap();

    let mut children = Vec::new();
    for ordinal in 0..2 {
        let mut supervision = ThreadSupervision::attached(
            parent.id.clone(),
            parent.generation,
            "already-finished-origin-activation",
        );
        supervision.thread_group_id = Some("orphaned-group".to_string());
        children.push(
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: format!("orphaned-group-child-{ordinal}"),
                    agent_id: "orphaned-group-agent".to_string(),
                    context_id: "orphaned-group-context".to_string(),
                    session_id: "orphaned-group-session".to_string(),
                    initiating_principal_id: None,
                    root_turn_id: format!("orphaned-group-child-root-{ordinal}"),
                    kind: ThreadKind::Execution,
                    executor_kind: "self".to_string(),
                    executor_id: None,
                    target_id: None,
                    supervision,
                })
                .await
                .unwrap(),
        );
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES (?, 1, ?, ?, 'thread', ?, ?, 'all', 2, 0, 0,
                   'open', '{}', '{}', ?, ?)"#,
    )
    .bind("orphaned-group")
    .bind("orphaned-group-context")
    .bind("orphaned-group-session")
    .bind(&parent.id)
    .bind(i64::try_from(parent.generation).unwrap())
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    for (ordinal, child) in children.iter().enumerate() {
        sqlx::query(
            r#"INSERT INTO thread_group_members
               (group_id, thread_id, ordinal, required, status, created_at, updated_at)
               VALUES (?, ?, ?, 1, 'pending', ?, ?)"#,
        )
        .bind("orphaned-group")
        .bind(&child.id)
        .bind(i64::try_from(ordinal).unwrap())
        .bind(&now)
        .bind(&now)
        .execute(&store.pool)
        .await
        .unwrap();
    }
    sqlx::query(
        r#"INSERT INTO schedules
           (id, revision, thread_id, source_turn_id, intent, status,
            dependency_thread_ids_json, created_at, updated_at)
           VALUES (?, 1, ?, ?, ?, 'queued', '[]', ?, ?)"#,
    )
    .bind("orphaned-group-queued-schedule")
    .bind(&children[1].id)
    .bind("orphaned-group-source-turn")
    .bind("orphaned group work that must not dispatch after close")
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    for child in &children {
        let closed = store
            .control_thread(
                &child.id,
                child.revision,
                ThreadControlAction::Cancel,
                Some("close orphaned attached work"),
                Some("test"),
            )
            .await
            .unwrap();
        assert!(matches!(
            closed,
            ThreadMutation::Updated(ThreadRecord {
                response_annotations: crate::response_annotations::Protocol::Off,
                lifecycle: ThreadLifecycle::Cancelled,
                ..
            })
        ));
    }

    let group = store
        .get_thread_group("orphaned-group")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(group.status, ThreadGroupStatus::Failed);
    assert_eq!(group.terminal_count, 2);
    assert_eq!(group.successful_count, 0);
    let barrier_id = "thread_group_barrier_orphaned-group_g1";
    assert_eq!(group.barrier_event_id.as_deref(), Some(barrier_id));
    assert_eq!(
        store
            .query(QueryFilter {
                event_id: Some(barrier_id.to_string()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1,
    );
    let parent_signal_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM thread_signals WHERE thread_id = ?")
            .bind(&parent.id)
            .fetch_one(&store.pool)
            .await
            .unwrap();
    assert_eq!(parent_signal_count, 0);
    let queued_schedule_status: String =
        sqlx::query_scalar("SELECT status FROM schedules WHERE id = ?")
            .bind("orphaned-group-queued-schedule")
            .fetch_one(&store.pool)
            .await
            .unwrap();
    assert_eq!(queued_schedule_status, "cancelled");
}

#[tokio::test]
async fn event_queries_bound_tail_incremental_reads_and_exclusions_in_sql() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let base = Utc::now();
    for (index, topic) in [
        "chat/user_message",
        "chat/context_inspect",
        "chat/tool_output",
        "chat/reply",
    ]
    .into_iter()
    .enumerate()
    {
        let mut event = Event::new(
            format!("bounded-{index}"),
            "fixture".to_string(),
            "fixture".to_string(),
            topic.to_string(),
            [(
                "session_id".to_string(),
                serde_json::json!("bounded-session"),
            )]
            .into_iter()
            .collect(),
        );
        event.timestamp = base + chrono::Duration::seconds(index as i64);
        store.append(event).await.unwrap();
    }

    let cognitive = store
        .query(QueryFilter {
            session_id: Some("bounded-session".to_string()),
            topic: Some("chat/*".to_string()),
            excluded_topics: vec!["chat/context_inspect".to_string()],
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        cognitive
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["bounded-0", "bounded-2", "bounded-3"]
    );

    let tail = store
        .query(QueryFilter {
            session_id: Some("bounded-session".to_string()),
            latest_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        tail.iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["bounded-2", "bounded-3"]
    );

    let second_sequence = cognitive[1].sequence.unwrap();
    let incremental = store
        .query(QueryFilter {
            session_id: Some("bounded-session".to_string()),
            after_sequence: Some(second_sequence),
            top_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(incremental.len(), 1);
    assert_eq!(incremental[0].id, "bounded-3");

    let mut late_timestamp = Event::new(
        "bounded-4".to_string(),
        "fixture".to_string(),
        "fixture".to_string(),
        "chat/reply".to_string(),
        [(
            "session_id".to_string(),
            serde_json::json!("bounded-session"),
        )]
        .into_iter()
        .collect(),
    );
    late_timestamp.timestamp = base - chrono::Duration::hours(1);
    store.append(late_timestamp).await.unwrap();
    let mut current_timestamp = Event::new(
        "bounded-5".to_string(),
        "fixture".to_string(),
        "fixture".to_string(),
        "chat/reply".to_string(),
        [(
            "session_id".to_string(),
            serde_json::json!("bounded-session"),
        )]
        .into_iter()
        .collect(),
    );
    current_timestamp.timestamp = base + chrono::Duration::hours(1);
    store.append(current_timestamp).await.unwrap();

    let first_page = store
        .query(QueryFilter {
            session_id: Some("bounded-session".to_string()),
            after_sequence: Some(second_sequence),
            top_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        first_page
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["bounded-3", "bounded-4"],
        "forward paging must follow append sequence, not producer time"
    );
    let second_page = store
        .query(QueryFilter {
            session_id: Some("bounded-session".to_string()),
            after_sequence: first_page.last().and_then(|event| event.sequence),
            top_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        second_page
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        vec!["bounded-5"]
    );
}

#[tokio::test]
async fn bounded_read_model_hot_queries_use_ordered_indexes() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for (sql, expected_index) in [
        (
            "EXPLAIN QUERY PLAN SELECT id FROM thread_activations WHERE status = 'queued' AND admission_rank = 3 ORDER BY created_at, id LIMIT 32",
            "idx_thread_activations_admission_queue",
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id FROM action_groups WHERE status = 'running' ORDER BY created_at, id LIMIT 128",
            "idx_action_groups_running_recovery",
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id FROM delegations INDEXED BY idx_delegations_active_updated WHERE status IN ('queued', 'running') ORDER BY updated_at, id LIMIT 128",
            "idx_delegations_active_updated",
        ),
        (
            "EXPLAIN QUERY PLAN SELECT key FROM attention_acknowledgements WHERE context_id = 'context' AND event_sequence > 10 ORDER BY event_sequence, key LIMIT 250",
            "idx_attention_ack_context_sequence",
        ),
    ] {
        let details = sqlx::query(sql)
            .fetch_all(&store.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>();
        assert!(
            details.iter().any(|detail| detail.contains(expected_index)),
            "expected {expected_index} in query plan: {details:?}"
        );
        assert!(
            details
                .iter()
                .all(|detail| !detail.contains("USE TEMP B-TREE FOR ORDER BY")),
            "bounded hot query must not sort the complete candidate set: {details:?}"
        );
    }
}

#[tokio::test]
async fn incomplete_event_schema_is_rejected() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let url = format!("sqlite://{}", tmp_file.path().display());
    let incomplete_pool = SqlitePool::connect(&url).await.unwrap();
    sqlx::query(
        "CREATE TABLE events (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, actor TEXT NOT NULL, type TEXT NOT NULL, topic TEXT NOT NULL, payload TEXT NOT NULL)",
    )
    .execute(&incomplete_pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO events (id, timestamp, actor, type, topic, payload) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind("incomplete-event")
    .bind(Utc::now().to_rfc3339())
    .bind("fixture")
    .bind("user_message")
    .bind("chat/user_message")
    .bind(r#"{"session_id":"incomplete-session","text":"hello"}"#)
    .execute(&incomplete_pool)
    .await
    .unwrap();
    incomplete_pool.close().await;

    let result = SqliteStore::new(tmp_file.path().to_str().unwrap()).await;
    assert!(result.is_err());
}

#[tokio::test]
async fn events_do_not_implicitly_create_session_registry_entries() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .append(Event::new(
            "routed-event".to_string(),
            "eval".to_string(),
            "tool_output".to_string(),
            "chat/tool_output".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!("shared-context"),
                ),
                (
                    "session_id".to_string(),
                    serde_json::json!("mounted-session"),
                ),
                ("text".to_string(), serde_json::json!("seed")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();
    store.pool.close().await;
    drop(store);

    let reopened = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    let session = reopened.get_session("mounted-session").await.unwrap();
    assert!(session.is_none());
}

#[tokio::test]
async fn new_message_interrupts_only_pre_execution_dialogue_and_replays_its_input_batch() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "interrupt-context".to_string(),
            agent_id: "interrupt-agent".to_string(),
            title: "Interrupt Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "interrupt-session".to_string(),
            agent_id: "interrupt-agent".to_string(),
            context_id: "interrupt-context".to_string(),
            parent_session_id: None,
            title: "Interrupt Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "interrupt-session", "principal-interrupt").await;

    let message = |id: &str, text: &str| {
        Event::new(
            id.to_string(),
            "user".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "interrupt-context",
                "session_id": "interrupt-session",
                "principal_id": "principal-interrupt",
                "text": text
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    let first = message("interrupt-event-a", "first thought");
    assert!(matches!(
        store
            .claim_message(
                "interrupt-session",
                "interrupt-client-a",
                &first,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::Accepted {
            interrupted: None,
            ..
        }
    ));
    let first_thread = store.get_thread_by_root(&first.id).await.unwrap().unwrap();
    let first_signal = store
        .next_pending_thread_signal(&first_thread.id)
        .await
        .unwrap()
        .unwrap();
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&first.id),
                thread_id: first_thread.id.clone(),
                thread_generation: first_thread.generation,
                event_id: first.id.clone(),
                principal_id: None,
                sequence: first_signal.sequence,
                kind: first.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "interrupt-activation-a".to_string(),
                agent_id: "interrupt-agent".to_string(),
                context_id: "interrupt-context".to_string(),
                session_id: "interrupt-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: first.id.clone(),
                trigger_sequence: first_signal.sequence,
                trigger_kind: first.topic.clone(),
                parent_activation_id: None,
                root_turn_id: first.id.clone(),
            },
            DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .unwrap()
        .unwrap();
    let running = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("interrupt-test-worker"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected activation mutation: {other:?}"),
    };

    let second = message("interrupt-event-b", "additional constraint");
    let interrupted = store
        .claim_message(
            "interrupt-session",
            "interrupt-client-b",
            &second,
            MessageDispatchMode::Interrupt,
        )
        .await
        .unwrap();
    assert!(matches!(
        interrupted,
        MessageClaim::Accepted {
            interrupted: Some(InterruptedDialogueTurn {
                reply_event_id: None,
                ref activation_id,
                ref thread_id,
                ..
            }),
            ..
        } if activation_id.as_deref() == Some(running.id.as_str()) && thread_id == &first_thread.id
    ));
    assert_eq!(
        store
            .get_thread_activation(&running.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadActivationStatus::Cancelled
    );
    assert_eq!(
        store
            .get_thread(&first_thread.id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Cancelled
    );

    let replacement = store.get_thread_by_root(&second.id).await.unwrap().unwrap();
    let pending = store
        .list_context_thread_signals("interrupt-context", Some(ThreadSignalStatus::Pending))
        .await
        .unwrap()
        .into_iter()
        .filter(|signal| signal.thread_id == replacement.id)
        .collect::<Vec<_>>();
    assert_eq!(
        pending
            .iter()
            .map(|signal| signal.event_id.as_str())
            .collect::<Vec<_>>(),
        vec![first.id.as_str(), second.id.as_str()]
    );

    let replacement_activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&second.id),
                thread_id: replacement.id.clone(),
                thread_generation: replacement.generation,
                event_id: second.id.clone(),
                principal_id: None,
                sequence: pending[1].sequence,
                kind: second.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "interrupt-activation-b".to_string(),
                agent_id: "interrupt-agent".to_string(),
                context_id: "interrupt-context".to_string(),
                session_id: "interrupt-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: second.id.clone(),
                trigger_sequence: pending[1].sequence,
                trigger_kind: second.topic.clone(),
                parent_activation_id: None,
                root_turn_id: second.id.clone(),
            },
            DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .unwrap()
        .unwrap();
    let claimed = store
        .list_activation_signals(&replacement_activation.id)
        .await
        .unwrap();
    assert_eq!(
        claimed
            .iter()
            .map(|signal| signal.event_id.as_str())
            .collect::<Vec<_>>(),
        vec![first.id.as_str(), second.id.as_str()]
    );

    let batched = message("interrupt-event-c", "one more correction");
    assert!(matches!(
        store
            .claim_message(
                "interrupt-session",
                "interrupt-client-c",
                &batched,
                MessageDispatchMode::Interrupt,
            )
            .await
            .unwrap(),
        MessageClaim::Accepted {
            interrupted: None,
            ..
        }
    ));
    assert!(store
        .get_thread_by_root(&batched.id)
        .await
        .unwrap()
        .is_none());

    let follow_up = message("interrupt-event-d", "answer after those corrections");
    let routed_follow_up = match store
        .claim_message(
            "interrupt-session",
            "interrupt-client-d",
            &follow_up,
            MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap()
    {
        MessageClaim::Accepted { event, .. } => event,
        other => panic!("unexpected follow-up claim: {other:?}"),
    };
    assert_eq!(
        routed_follow_up
            .payload
            .get("after_thread_id")
            .and_then(JsonValue::as_str),
        Some(replacement.id.as_str()),
        "follow-up routing must resolve the preceding message through its durable Signal when that message was batched into an older Thread",
    );
}

#[tokio::test]
async fn follow_up_waits_for_preceding_delivery() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "fifo-context".to_string(),
            agent_id: "fifo-agent".to_string(),
            title: "FIFO Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "fifo-session".to_string(),
            agent_id: "fifo-agent".to_string(),
            context_id: "fifo-context".to_string(),
            parent_session_id: None,
            title: "FIFO Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    bind_message_test_principal(&store, "fifo-session", "principal-fifo").await;
    let first = Event::new(
        "fifo-event-a".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "fifo-context",
            "session_id": "fifo-session",
            "principal_id": "principal-fifo",
            "text": "first"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store
        .claim_message(
            "fifo-session",
            "fifo-client-a",
            &first,
            MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    let thread = store.get_thread_by_root(&first.id).await.unwrap().unwrap();
    let signal = store
        .next_pending_thread_signal(&thread.id)
        .await
        .unwrap()
        .unwrap();
    let activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&first.id),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                event_id: first.id.clone(),
                principal_id: None,
                sequence: signal.sequence,
                kind: first.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "fifo-activation-a".to_string(),
                agent_id: "fifo-agent".to_string(),
                context_id: "fifo-context".to_string(),
                session_id: "fifo-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: first.id.clone(),
                trigger_sequence: signal.sequence,
                trigger_kind: first.topic.clone(),
                parent_activation_id: None,
                root_turn_id: first.id.clone(),
            },
            DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .unwrap()
        .unwrap();
    let running = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("fifo-test-worker"),
            Some(Utc::now() + chrono::Duration::seconds(30)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(record) => record,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    let second = Event::new(
        "fifo-event-b".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "fifo-context",
            "session_id": "fifo-session",
            "principal_id": "principal-fifo",
            "text": "second"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert!(matches!(
        store
            .claim_message(
                "fifo-session",
                "fifo-client-b",
                &second,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::Accepted {
            interrupted: None,
            ..
        }
    ));
    assert_eq!(
        store
            .get_thread_activation(&running.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    assert_eq!(
        store
            .get_thread(&thread.id)
            .await
            .unwrap()
            .unwrap()
            .lifecycle,
        ThreadLifecycle::Open
    );
    let routed_second = store
        .query(QueryFilter {
            event_id: Some(second.id.clone()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(
        routed_second
            .payload
            .get("after_thread_id")
            .and_then(JsonValue::as_str),
        Some(thread.id.as_str())
    );
    let follow_up_thread = store.get_thread_by_root(&second.id).await.unwrap().unwrap();
    let follow_up_signal = store
        .next_pending_thread_signal(&follow_up_thread.id)
        .await
        .unwrap()
        .unwrap();
    let follow_up_activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&second.id),
                thread_id: follow_up_thread.id.clone(),
                thread_generation: follow_up_thread.generation,
                event_id: second.id.clone(),
                principal_id: None,
                sequence: follow_up_signal.sequence,
                kind: second.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "fifo-activation-b".to_string(),
                agent_id: "fifo-agent".to_string(),
                context_id: "fifo-context".to_string(),
                session_id: "fifo-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: second.id.clone(),
                trigger_sequence: follow_up_signal.sequence,
                trigger_kind: second.topic.clone(),
                parent_activation_id: None,
                root_turn_id: second.id.clone(),
            },
            DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(!store
        .dialogue_turn_activation_runnable(&follow_up_activation.id)
        .await
        .unwrap());

    let first_activation = store
        .get_thread_activation(&running.id)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .update_thread_activation(
                &first_activation.id,
                first_activation.revision,
                ThreadActivationStatus::Succeeded,
                None,
                None,
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));
    let first_thread = store.get_thread(&thread.id).await.unwrap().unwrap();
    assert!(matches!(
        store
            .update_thread(
                &first_thread.id,
                first_thread.revision,
                None,
                Some(ThreadLifecycle::Completed),
                Some("first reply"),
                Some("reply-first"),
                Some(DeliveryStatus::Delivered),
                Some("reply-first"),
            )
            .await
            .unwrap(),
        ThreadMutation::Updated(_)
    ));
    assert!(store
        .dialogue_turn_activation_runnable(&follow_up_activation.id)
        .await
        .unwrap());
    assert!(matches!(
        store
            .update_thread_activation(
                &follow_up_activation.id,
                follow_up_activation.revision,
                ThreadActivationStatus::Running,
                Some("fifo-test-worker-b"),
                Some(Utc::now() + chrono::Duration::seconds(30)),
                None,
            )
            .await
            .unwrap(),
        ThreadActivationMutation::Updated(_)
    ));

    let parallel = Event::new(
        "fifo-event-parallel".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "fifo-context",
            "session_id": "fifo-session",
            "principal_id": "principal-fifo",
            "text": "parallel"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store
        .claim_message(
            "fifo-session",
            "fifo-client-parallel",
            &parallel,
            MessageDispatchMode::Parallel,
        )
        .await
        .unwrap();
    let parallel_thread = store
        .get_thread_by_root(&parallel.id)
        .await
        .unwrap()
        .unwrap();
    let parallel_signal = store
        .next_pending_thread_signal(&parallel_thread.id)
        .await
        .unwrap()
        .unwrap();
    let parallel_activation = store
        .claim_thread_signal_batch(
            NewThreadSignal {
                id: stable_thread_signal_id(&parallel.id),
                thread_id: parallel_thread.id.clone(),
                thread_generation: parallel_thread.generation,
                event_id: parallel.id.clone(),
                principal_id: None,
                sequence: parallel_signal.sequence,
                kind: parallel.topic.clone(),
                parent_activation_id: None,
            },
            NewThreadActivation {
                id: "fifo-activation-parallel".to_string(),
                agent_id: "fifo-agent".to_string(),
                context_id: "fifo-context".to_string(),
                session_id: "fifo-session".to_string(),
                initiating_principal_id: None,
                trigger_event_id: parallel.id.clone(),
                trigger_sequence: parallel_signal.sequence,
                trigger_kind: parallel.topic.clone(),
                parent_activation_id: None,
                root_turn_id: parallel.id.clone(),
            },
            DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(store
        .dialogue_turn_activation_runnable(&parallel_activation.id)
        .await
        .unwrap());
}

#[tokio::test]
async fn session_registry_persists_lifecycle_and_message_idempotency() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-api-1".to_string(),
            agent_id: "agent-main".to_string(),
            title: "共享认知 Context".to_string(),
        })
        .await
        .unwrap();

    let created = store
        .create_session(NewSession {
            id: "session-api-1".to_string(),
            agent_id: "agent-main".to_string(),
            context_id: "context-api-1".to_string(),
            parent_session_id: None,
            title: "第一条会话".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    assert_eq!(created.context_id, "context-api-1");
    assert_eq!(created.status, SessionStatus::Active);
    bind_message_test_principal(&store, "session-api-1", "principal-api-1").await;

    let event_1 = Event::new(
        "event-1".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        vec![
            ("context_id".to_string(), serde_json::json!("context-api-1")),
            ("session_id".to_string(), serde_json::json!("session-api-1")),
            (
                "principal_id".to_string(),
                serde_json::json!("principal-api-1"),
            ),
            ("text".to_string(), serde_json::json!("first")),
        ]
        .into_iter()
        .collect(),
    );
    let event_2 = Event::new(
        "event-2".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        vec![
            ("context_id".to_string(), serde_json::json!("context-api-1")),
            ("session_id".to_string(), serde_json::json!("session-api-1")),
            (
                "principal_id".to_string(),
                serde_json::json!("principal-api-1"),
            ),
            ("text".to_string(), serde_json::json!("duplicate")),
        ]
        .into_iter()
        .collect(),
    );
    let first = store
        .claim_message(
            "session-api-1",
            "client-1",
            &event_1,
            MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    sqlx::query(
        "UPDATE session_message_requests SET request_fingerprint = NULL WHERE session_id = ? AND client_message_id = ?",
    )
    .bind("session-api-1")
    .bind("client-1")
    .execute(&store.pool)
    .await
    .unwrap();
    let replay = store
        .claim_message(
            "session-api-1",
            "client-1",
            &event_1,
            MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    let conflict = store
        .claim_message(
            "session-api-1",
            "client-1",
            &event_2,
            MessageDispatchMode::FollowUp,
        )
        .await
        .unwrap();
    assert!(matches!(first, MessageClaim::Accepted { .. }));
    assert_eq!(
        replay,
        MessageClaim::Existing {
            event_id: "event-1".to_string()
        }
    );
    assert_eq!(
        conflict,
        MessageClaim::Conflict {
            event_id: "event-1".to_string()
        }
    );
    assert!(sqlx::query_scalar::<_, Option<String>>(
        "SELECT request_fingerprint FROM session_message_requests WHERE session_id = ? AND client_message_id = ?",
    )
    .bind("session-api-1")
    .bind("client-1")
    .fetch_one(&store.pool)
    .await
    .unwrap()
    .is_some());
    assert_eq!(
        store
            .query(QueryFilter {
                session_id: Some("session-api-1".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );

    store
        .create_session(NewSession {
            id: "session-api-unbound".to_string(),
            agent_id: "agent-main".to_string(),
            context_id: "context-api-1".to_string(),
            parent_session_id: None,
            title: "Unbound".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let unbound_event = Event::new(
        "event-unbound".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "context-api-1",
            "session_id": "session-api-unbound",
            "principal_id": "principal-api-1",
            "text": "must not enter"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .claim_message(
                "session-api-unbound",
                "client-unbound",
                &unbound_event,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::ForbiddenPrincipal {
            principal_id: "principal-api-1".to_string()
        }
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(unbound_event.id),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());
    store
        .update_session(
            "session-api-unbound",
            SessionUpdate {
                title: None,
                status: Some(SessionStatus::Archived),
                model_alias: None,
                reasoning_effort: None,
                permission_mode: None,
                sandbox_mode: None,
                default_target_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();

    let archived = store
        .update_session(
            "session-api-1",
            SessionUpdate {
                title: Some("已完成".to_string()),
                status: Some(SessionStatus::Archived),
                model_alias: None,
                reasoning_effort: None,
                permission_mode: None,
                sandbox_mode: None,
                default_target_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(archived.title, "已完成");
    assert_eq!(archived.status, SessionStatus::Archived);
    let archived_event = Event::new(
        "event-archived".to_string(),
        "user".to_string(),
        crate::event::TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::json!({
            "context_id": "context-api-1",
            "session_id": "session-api-1",
            "principal_id": "principal-api-1",
            "text": "too late"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert_eq!(
        store
            .claim_message(
                "session-api-1",
                "client-after-archive",
                &archived_event,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::InactiveSession
    );
    assert!(store.list_sessions(false).await.unwrap().is_empty());
    assert_eq!(store.list_sessions(true).await.unwrap().len(), 2);

    drop(store);
    let restarted = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        restarted
            .get_session("session-api-1")
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::Archived
    );
}

#[tokio::test]
async fn archiving_context_atomically_archives_its_sessions_without_deleting_history() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-archive-1".to_string(),
            agent_id: "agent-main".to_string(),
            title: "可归档 Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "session-archive-1".to_string(),
            agent_id: "agent-main".to_string(),
            context_id: "context-archive-1".to_string(),
            parent_session_id: None,
            title: "仍有历史的会话".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "event-archive-1".to_string(),
            "user".to_string(),
            crate::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!("context-archive-1"),
                ),
                (
                    "session_id".to_string(),
                    serde_json::json!("session-archive-1"),
                ),
                ("text".to_string(), serde_json::json!("保留我")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();

    let archived = store
        .update_context(
            "context-archive-1",
            ContextUpdate {
                title: Some("已归档 Context".to_string()),
                status: Some(SessionStatus::Archived),
            },
        )
        .await
        .unwrap()
        .unwrap();

    assert_eq!(archived.title, "已归档 Context");
    assert_eq!(archived.status, SessionStatus::Archived);
    assert!(store.list_contexts(false).await.unwrap().is_empty());
    assert_eq!(
        store
            .get_session("session-archive-1")
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::Archived
    );
    assert_eq!(
        store
            .query(QueryFilter {
                session_id: Some("session-archive-1".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn context_token_budget_update_is_revision_checked_and_persistent() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_string_lossy().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-budget-cas".to_string(),
            agent_id: "agent-main".to_string(),
            title: "Budget CAS".to_string(),
        })
        .await
        .unwrap();

    let initial = store
        .get_context("context-budget-cas")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(initial.requested_hard_token_limit, None);
    assert_eq!(initial.token_budget_revision, 0);

    let updated = store
        .update_context_token_budget("context-budget-cas", Some(128_000), 0)
        .await
        .unwrap();
    let ContextTokenBudgetMutation::Updated(updated) = updated else {
        panic!("expected updated token budget");
    };
    assert_eq!(updated.requested_hard_token_limit, Some(128_000));
    assert_eq!(updated.token_budget_revision, 1);

    let stale = store
        .update_context_token_budget("context-budget-cas", Some(64_000), 0)
        .await
        .unwrap();
    let ContextTokenBudgetMutation::Conflict(current) = stale else {
        panic!("expected revision conflict");
    };
    assert_eq!(current.requested_hard_token_limit, Some(128_000));
    assert_eq!(current.token_budget_revision, 1);

    let automatic = store
        .update_context_token_budget("context-budget-cas", None, 1)
        .await
        .unwrap();
    let ContextTokenBudgetMutation::Updated(automatic) = automatic else {
        panic!("expected update back to automatic mode");
    };
    assert_eq!(automatic.requested_hard_token_limit, None);
    assert_eq!(automatic.token_budget_revision, 2);

    drop(store);
    let reopened = SqliteStore::new(&path).await.unwrap();
    let persisted = reopened
        .get_context("context-budget-cas")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.requested_hard_token_limit, None);
    assert_eq!(persisted.token_budget_revision, 2);
}

#[tokio::test]
async fn context_capability_binding_is_revision_checked_and_persistent() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_string_lossy().to_string();
    let store = SqliteStore::new(&path).await.unwrap();
    store
        .create_test_context(NewCognitiveContext {
            id: "context-capability-cas".to_string(),
            agent_id: "agent-main".to_string(),
            title: "Capability CAS".to_string(),
        })
        .await
        .unwrap();

    assert!(store
        .get_context_capability_binding("context-capability-cas", "cognitive-coordination",)
        .await
        .unwrap()
        .is_none());

    let created = store
        .update_context_capability_binding(
            "context-capability-cas",
            "cognitive-coordination",
            true,
            0,
        )
        .await
        .unwrap();
    let ContextCapabilityBindingMutation::Updated(created) = created else {
        panic!("expected a created capability binding");
    };
    assert!(created.enabled);
    assert_eq!(created.revision, 1);

    let stale = store
        .update_context_capability_binding(
            "context-capability-cas",
            "cognitive-coordination",
            false,
            0,
        )
        .await
        .unwrap();
    let ContextCapabilityBindingMutation::Conflict(current) = stale else {
        panic!("expected a capability revision conflict");
    };
    assert!(current.enabled);
    assert_eq!(current.revision, 1);

    let disabled = store
        .update_context_capability_binding(
            "context-capability-cas",
            "cognitive-coordination",
            false,
            1,
        )
        .await
        .unwrap();
    let ContextCapabilityBindingMutation::Updated(disabled) = disabled else {
        panic!("expected the capability binding to be disabled");
    };
    assert!(!disabled.enabled);
    assert_eq!(disabled.revision, 2);

    drop(store);
    let reopened = SqliteStore::new(&path).await.unwrap();
    let persisted = reopened
        .get_context_capability_binding("context-capability-cas", "cognitive-coordination")
        .await
        .unwrap()
        .unwrap();
    assert!(!persisted.enabled);
    assert_eq!(persisted.revision, 2);
}

#[tokio::test]
async fn startup_migrates_existing_context_table_with_token_budget_columns() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let path = tmp_file.path().to_path_buf();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(&path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::query(
        r#"CREATE TABLE agents (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
            root_context_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES ('agent-main', 'agent-main', 'active', 'legacy-context', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"CREATE TABLE cognitive_contexts (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            seed_context_id TEXT,
            seed_context_version INTEGER,
            seed_snapshot_hash TEXT,
            seed_projection TEXT
        )"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES ('legacy-context', 'agent-main', 'Legacy', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let migrated = store.get_context("legacy-context").await.unwrap().unwrap();
    assert_eq!(migrated.requested_hard_token_limit, None);
    assert_eq!(migrated.token_budget_revision, 0);
    assert!(matches!(
        store
            .update_context_token_budget("legacy-context", Some(96_000), 0)
            .await
            .unwrap(),
        ContextTokenBudgetMutation::Updated(_)
    ));
}

#[tokio::test]
async fn agent_bootstrap_mounts_and_delegations_are_persistent_and_auditable() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let db_path = tmp_file.path().to_path_buf();
    let store = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();

    let bootstrap = store
        .create_agent_bundle(
            NewAgent {
                id: "agent-lifecycle".to_string(),
                title: "Lifecycle Agent".to_string(),
                root_context_id: "context-root".to_string(),
            },
            NewCognitiveContext {
                id: "context-root".to_string(),
                agent_id: "agent-lifecycle".to_string(),
                title: "Root".to_string(),
            },
            NewSession {
                id: "session-root".to_string(),
                agent_id: "agent-lifecycle".to_string(),
                context_id: "context-root".to_string(),
                parent_session_id: None,
                title: "Initial".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    assert_eq!(bootstrap.agent.root_context_id, "context-root");

    let collision = store
        .create_agent_bundle(
            NewAgent {
                id: "agent-lifecycle".to_string(),
                title: "Duplicate".to_string(),
                root_context_id: "context-should-not-exist".to_string(),
            },
            NewCognitiveContext {
                id: "context-should-not-exist".to_string(),
                agent_id: "agent-lifecycle".to_string(),
                title: "Never committed".to_string(),
            },
            NewSession {
                id: "session-should-not-exist".to_string(),
                agent_id: "agent-lifecycle".to_string(),
                context_id: "context-should-not-exist".to_string(),
                parent_session_id: None,
                title: "Never committed".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await;
    assert!(collision.is_err());
    assert!(store
        .get_context("context-should-not-exist")
        .await
        .unwrap()
        .is_none());
    assert!(store
        .get_session("session-should-not-exist")
        .await
        .unwrap()
        .is_none());

    store
        .create_test_context(NewCognitiveContext {
            id: "context-child".to_string(),
            agent_id: "agent-lifecycle".to_string(),
            title: "Delegated".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "session-child".to_string(),
            agent_id: "agent-lifecycle".to_string(),
            context_id: "context-child".to_string(),
            parent_session_id: None,
            title: "Sub Agent".to_string(),
            mount_kind: SessionMountKind::DelegationProjection,
        })
        .await
        .unwrap();
    let delegation = store
        .create_delegation(NewDelegation {
            id: "delegation-1".to_string(),
            agent_id: "agent-lifecycle".to_string(),
            parent_context_id: "context-root".to_string(),
            parent_session_id: "session-root".to_string(),
            child_context_id: "context-child".to_string(),
            child_session_id: "session-child".to_string(),
            initiating_principal_id: Some("principal:delegator".to_string()),
            task: "verify lifecycle".to_string(),
            success_when: Some("done".to_string()),
            context_scope: "current_session".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(delegation.status, DelegationStatus::Queued);
    assert_eq!(
        delegation.initiating_principal_id.as_deref(),
        Some("principal:delegator")
    );
    let misrouted_result = Event::new(
        "misrouted-result-event".to_string(),
        "sub-agent".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            ("context_id".to_string(), serde_json::json!("context-child")),
            ("session_id".to_string(), serde_json::json!("session-child")),
        ]
        .into_iter()
        .collect(),
    );
    assert!(store
        .commit_delegation_result("delegation-1", &misrouted_result)
        .await
        .is_err());
    assert_eq!(
        store
            .get_delegation("delegation-1")
            .await
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Queued
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(misrouted_result.id),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    let result_event = Event::new(
        "result-event".to_string(),
        "sub-agent".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            ("context_id".to_string(), serde_json::json!("context-root")),
            ("session_id".to_string(), serde_json::json!("session-root")),
            (
                "delegation_id".to_string(),
                serde_json::json!("delegation-1"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    assert!(store
        .commit_delegation_result("delegation-1", &result_event)
        .await
        .unwrap());
    assert!(!store
        .commit_delegation_result("delegation-1", &result_event)
        .await
        .unwrap());
    let completed = store.get_delegation("delegation-1").await.unwrap().unwrap();
    assert_eq!(completed.result_event_id.as_deref(), Some("result-event"));
    assert_eq!(
        store
            .list_context_thread_signals("context-root", None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == "result-event")
            .count(),
        1,
        "Delegation 结果属于同库内部调度边界，必须直接形成唯一持久 Signal"
    );

    let mounts =
        sqlx::query("SELECT session_id, mount_kind FROM session_mounts ORDER BY session_id")
            .fetch_all(&store.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| {
                (
                    row.get::<String, _>("session_id"),
                    row.get::<String, _>("mount_kind"),
                )
            })
            .collect::<HashMap<_, _>>();
    assert_eq!(
        mounts.get("session-root").map(String::as_str),
        Some("new_blank_context")
    );
    assert_eq!(
        mounts.get("session-child").map(String::as_str),
        Some("delegation_projection")
    );

    drop(store);
    let restarted = SqliteStore::new(db_path.to_str().unwrap()).await.unwrap();
    assert_eq!(restarted.list_agents(false).await.unwrap().len(), 1);
    assert_eq!(
        restarted
            .get_delegation("delegation-1")
            .await
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Completed
    );
}

#[tokio::test]
async fn thread_wait_heads_and_flags_cover_owned_thread_groups_and_wait_timers() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();
    for (ctx, sess, tid) in [
        ("wait-ctx-a", "wait-sess-a", "wait-thread-a"),
        ("wait-ctx-a", "wait-sess-a", "wait-thread-timer"),
        ("wait-ctx-b", "wait-sess-b", "wait-thread-b"),
    ] {
        if ctx == "wait-ctx-a" && tid != "wait-thread-a" {
            // context/session already created for wait-ctx-a
        } else {
            store
                .create_test_context(NewCognitiveContext {
                    id: ctx.to_string(),
                    agent_id: "wait-agent".to_string(),
                    title: "Wait test".to_string(),
                })
                .await
                .unwrap();
            store
                .create_session(NewSession {
                    id: sess.to_string(),
                    agent_id: "wait-agent".to_string(),
                    context_id: ctx.to_string(),
                    parent_session_id: None,
                    title: "Wait test".to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                })
                .await
                .unwrap();
        }
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::On,
                model_alias: None,
                reasoning_effort: None,
                id: tid.to_string(),
                agent_id: "wait-agent".to_string(),
                context_id: ctx.to_string(),
                session_id: sess.to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{tid}"),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }

    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let due_a = "2026-12-20T09:00:00Z";
    let due_timer = "2026-12-20T09:05:00Z";

    // Case 1: open thread_group owned by wait-thread-a + pending thread-wait fallback timer.
    // Specific thread_group reason must win without leaking fallback "timer".
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES ('wait-group-a', 1, 'wait-ctx-a', 'wait-sess-a', 'thread', 'wait-thread-a',
                   1, 'all', 1, 0, 0, 'open', '{}', '{}', ?, ?)"#,
    )
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO runtime_timers
           (id, generation, kind, owner_id, due_at, status, payload_json, created_at, updated_at)
           VALUES ('thread-wait:wait-thread-a', 1, 'thread_wait', 'wait-thread-a', ?, 'pending',
                   '{"context_id":"wait-ctx-a","session_id":"wait-sess-a","thread_generation":1}', ?, ?)"#,
    )
    .bind(due_a)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    // Case 2: only pending thread-wait fallback timer on wait-thread-timer.
    sqlx::query(
        r#"INSERT INTO runtime_timers
           (id, generation, kind, owner_id, due_at, status, payload_json, created_at, updated_at)
           VALUES ('thread-wait:wait-thread-timer', 2, 'thread_wait', 'wait-thread-timer', ?, 'pending',
                   '{"context_id":"wait-ctx-a","session_id":"wait-sess-a","thread_generation":1}', ?, ?)"#,
    )
    .bind(due_timer)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    // Case 3: stale-generation thread_group & wrong-context/cancelled timer on wait-thread-b must not report waiting.
    sqlx::query(
        r#"INSERT INTO thread_groups
           (id, revision, context_id, session_id, supervisor_kind, supervisor_id,
            generation, policy, required_count, terminal_count, successful_count,
            status, completion_contract_json, terminal_summary_json, created_at, updated_at)
           VALUES ('wait-group-b-stale', 1, 'wait-ctx-b', 'wait-sess-b', 'thread', 'wait-thread-b',
                   2, 'all', 1, 0, 0, 'open', '{}', '{}', ?, ?)"#,
    )
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO runtime_timers
           (id, generation, kind, owner_id, due_at, status, payload_json, created_at, updated_at)
           VALUES ('thread-wait:wait-thread-b', 3, 'thread_wait', 'wait-thread-b', ?, 'pending',
                   '{"context_id":"wait-ctx-other","session_id":"wait-sess-b","thread_generation":1}', ?, ?)"#,
    )
    .bind(due_timer)
    .bind(&now)
    .bind(&now)
    .execute(&store.pool)
    .await
    .unwrap();

    let flags_a = store
        .thread_activity_flags(
            "wait-ctx-a",
            &["wait-thread-a".to_string(), "wait-thread-timer".to_string()],
        )
        .await
        .unwrap();
    assert_eq!(flags_a.len(), 2);
    assert!(flags_a.iter().all(|flag| flag.waiting));

    let heads_a = store
        .thread_wait_heads(
            "wait-ctx-a",
            &[
                ("wait-thread-a".to_string(), 1, 1),
                ("wait-thread-timer".to_string(), 1, 1),
            ],
        )
        .await
        .unwrap();
    let head_group = heads_a
        .iter()
        .find(|h| h.thread_id == "wait-thread-a")
        .unwrap();
    assert_eq!(head_group.kinds, vec!["thread_group"]);
    assert_eq!(head_group.until, None);

    let head_timer = heads_a
        .iter()
        .find(|h| h.thread_id == "wait-thread-timer")
        .unwrap();
    assert_eq!(head_timer.kinds, vec!["timer"]);
    assert_eq!(head_timer.until.as_deref(), Some(due_timer));

    // Once wait-group-a settles to 'satisfied', only pending fallback timer applies (if still pending),
    // and once timer is cancelled, neither reports waiting or kinds.
    sqlx::query("UPDATE thread_groups SET status = 'satisfied' WHERE id = 'wait-group-a'")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE runtime_timers SET status = 'cancelled' WHERE id = 'thread-wait:wait-thread-a'",
    )
    .execute(&store.pool)
    .await
    .unwrap();

    let settled_flags = store
        .thread_activity_flags("wait-ctx-a", &["wait-thread-a".to_string()])
        .await
        .unwrap();
    assert!(!settled_flags[0].waiting);
    let settled_heads = store
        .thread_wait_heads("wait-ctx-a", &[("wait-thread-a".to_string(), 1, 1)])
        .await
        .unwrap();
    assert!(settled_heads[0].kinds.is_empty());
    assert_eq!(settled_heads[0].until, None);

    let flags_b = store
        .thread_activity_flags("wait-ctx-b", &["wait-thread-b".to_string()])
        .await
        .unwrap();
    assert!(!flags_b[0].waiting);
    let heads_b = store
        .thread_wait_heads("wait-ctx-b", &[("wait-thread-b".to_string(), 1, 1)])
        .await
        .unwrap();
    assert!(heads_b[0].kinds.is_empty());
}

#[tokio::test]
async fn thread_wait_heads_uses_indexes_for_thread_groups_and_runtime_timers() {
    let tmp_file = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(tmp_file.path().to_str().unwrap())
        .await
        .unwrap();

    for (branch_sql, expected_idx) in [
        (
            "EXPLAIN QUERY PLAN SELECT 1 FROM threads t WHERE t.context_id='plan-ctx' AND t.id='thread-plan' AND t.generation=1 AND t.revision=1 AND t.status='open' AND t.control_state='active' AND EXISTS(SELECT 1 FROM thread_groups g WHERE g.supervisor_kind='thread' AND g.supervisor_id=t.id AND g.status='open' AND g.context_id=t.context_id AND g.session_id=t.session_id AND g.generation=t.generation)",
            "idx_thread_groups_supervisor",
        ),
        (
            "EXPLAIN QUERY PLAN SELECT t.id,(SELECT rt.due_at FROM runtime_timers rt WHERE rt.id='thread-wait:'||t.id AND rt.kind='thread_wait' AND rt.owner_id=t.id AND rt.status='pending' AND rt.due_at IS NOT NULL AND COALESCE(json_extract(rt.payload_json,'$.context_id'),'')=t.context_id AND COALESCE(json_extract(rt.payload_json,'$.session_id'),'')=t.session_id AND (json_extract(rt.payload_json,'$.thread_generation') IS NULL OR CAST(json_extract(rt.payload_json,'$.thread_generation') AS INTEGER)=t.generation) LIMIT 1) FROM threads t WHERE t.context_id='plan-ctx' AND t.id='thread-plan' AND t.generation=1 AND t.revision=1 AND t.status='open' AND t.control_state='active' AND EXISTS(SELECT 1 FROM runtime_timers rt WHERE rt.id='thread-wait:'||t.id AND rt.kind='thread_wait' AND rt.owner_id=t.id AND rt.status='pending' AND rt.due_at IS NOT NULL AND COALESCE(json_extract(rt.payload_json,'$.context_id'),'')=t.context_id AND COALESCE(json_extract(rt.payload_json,'$.session_id'),'')=t.session_id AND (json_extract(rt.payload_json,'$.thread_generation') IS NULL OR CAST(json_extract(rt.payload_json,'$.thread_generation') AS INTEGER)=t.generation))",
            "sqlite_autoindex_runtime_timers_1",
        ),
    ] {
        let details = sqlx::query(branch_sql)
            .fetch_all(&store.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>();
        assert!(
            details.iter().any(|d| d.contains(expected_idx)),
            "expected {expected_idx} in {details:?}"
        );
        assert!(
            details.iter().all(|d| !d.starts_with("SCAN ")),
            "wait head branch must not table-scan: {details:?}"
        );
    }
}
