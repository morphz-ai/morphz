#[path = "support/temp_sqlite.rs"]
mod temp_sqlite;

use chrono::{Duration, Utc};
use morphz::event::Event;
use morphz::memory::sqlite::SqliteStore;
use morphz::memory::{
    ActivationOutcomeCommit, ActivationStore as _, EventStore as _, NewAgent, NewCognitiveContext,
    NewObjective, NewSession, NewThread, NewThreadActivation, NewThreadGroup, NewThreadGroupMember,
    NewThreadGroupPlan, ObjectiveStore as _, ScheduleStore as _, SessionDirectoryStore as _,
    SessionMountKind, ThreadActivationMutation, ThreadActivationStatus, ThreadGroupPolicy,
    ThreadKind, ThreadStore as _, ThreadSupervision, ThreadSupervisorKind,
};
use serde_json::json;
use std::sync::Arc;
use temp_sqlite::TempSqliteDb;

const GROUP: &str = "objective-handoff-group";
const CHILD: &str = "objective-handoff-child";
const CHILD_ROOT: &str = "objective-handoff-child-root";

async fn schedule_child(store: &SqliteStore) -> morphz::memory::ObjectiveRecord {
    store
        .create_agent_bundle(
            NewAgent {
                id: "objective-handoff-agent".to_string(),
                title: "Objective handoff".to_string(),
                root_context_id: "objective-handoff-context".to_string(),
            },
            NewCognitiveContext {
                id: "objective-handoff-context".to_string(),
                agent_id: "objective-handoff-agent".to_string(),
                title: "Objective handoff".to_string(),
            },
            NewSession {
                id: "objective-handoff-session".to_string(),
                agent_id: "objective-handoff-agent".to_string(),
                context_id: "objective-handoff-context".to_string(),
                parent_session_id: None,
                title: "Objective handoff".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-handoff".to_string(),
            agent_id: "objective-handoff-agent".to_string(),
            context_id: "objective-handoff-context".to_string(),
            coordinator_session_id: "objective-handoff-session".to_string(),
            delivery_session_id: "objective-handoff-session".to_string(),
            parent_objective_id: None,
            source_event_id: "objective-handoff-source".to_string(),
            initiating_principal_id: None,
            stated_objective: "resume after the group barrier".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let (group_id, thread_id, root_turn_id) = (GROUP, CHILD, CHILD_ROOT);
    let mut supervision = ThreadSupervision::objective(
        objective.id.clone(),
        "objective-handoff-evaluation".to_string(),
        objective.generation,
        None,
    );
    supervision.thread_group_id = Some(group_id.to_string());
    store
        .commit_schedule_transaction(
            &[],
            &[],
            &[NewThread {
                response_annotations: morphz::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: thread_id.to_string(),
                agent_id: objective.agent_id.clone(),
                context_id: objective.context_id.clone(),
                session_id: objective.coordinator_session_id.clone(),
                initiating_principal_id: None,
                root_turn_id: root_turn_id.to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision,
            }],
            &[],
            &[NewThreadGroupPlan {
                group: NewThreadGroup {
                    id: group_id.to_string(),
                    context_id: objective.context_id.clone(),
                    session_id: objective.coordinator_session_id.clone(),
                    supervisor_kind: ThreadSupervisorKind::Objective,
                    supervisor_id: objective.id.clone(),
                    generation: objective.generation,
                    policy: ThreadGroupPolicy::All,
                    completion_contract: json!({}),
                },
                members: vec![NewThreadGroupMember {
                    thread_id: thread_id.to_string(),
                    ordinal: 0,
                    required: true,
                }],
            }],
        )
        .await
        .unwrap();

    objective
}

#[tokio::test]
async fn private_work_and_group_results_stay_with_their_own_session() {
    use morphz::memory::{
        ContextRuntimeSnapshotStore,
        SessionContextSharing::{Isolated, Shared},
        ThreadControlAction,
    };
    use morphz::orchestrator::context::ContextEngine;
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let objective = schedule_child(&store).await;
    let ctx = &objective.context_id;
    let owner = &objective.coordinator_session_id;
    let reader = "neighbor";
    store
        .create_session(NewSession {
            id: reader.into(),
            agent_id: objective.agent_id.clone(),
            context_id: ctx.clone(),
            parent_session_id: Some(owner.clone()),
            title: "Reader".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let engine = || {
        ContextEngine::new(store.clone(), Default::default())
            .with_session_store(store.clone())
            .with_objective_store(store.clone())
    };
    let engines = [
        engine(),
        engine().with_runtime_snapshot_store(store.clone()),
    ];
    for settled in [false, true] {
        if settled {
            let child = store.get_thread(CHILD).await.unwrap().unwrap();
            store
                .control_thread(
                    CHILD,
                    child.revision,
                    ThreadControlAction::Cancel,
                    Some("private group result"),
                    None,
                )
                .await
                .unwrap();
        }
        // The explicit delivery list and the terminal page cannot opt back in.
        let scheduler = store
            .read_context_runtime_scheduler_snapshot(ctx, &[reader.into()], &[CHILD.into()], 1, 1)
            .await
            .unwrap();
        assert!(
            scheduler.threads.is_empty()
                && scheduler.thread_groups.is_empty()
                && scheduler.thread_group_members.is_empty()
                && scheduler.thread_outcomes.is_empty()
        );
        for (owner_mode, reader_mode) in [
            (Shared, Shared),
            (Isolated, Shared),
            (Shared, Isolated),
            (Isolated, Isolated),
        ] {
            store
                .set_session_context_sharing(owner, owner_mode)
                .await
                .unwrap();
            store
                .set_session_context_sharing(reader, reader_mode)
                .await
                .unwrap();
            for engine in &engines {
                for active in [reader, owner.as_str()] {
                    let view = engine
                        .build_context_encoding(ctx, active, &Default::default())
                        .await
                        .unwrap();
                    let allowed =
                        active == owner || (owner_mode == Shared && reader_mode == Shared);
                    assert_eq!(view.sexpr.contains(CHILD), allowed);
                    assert_eq!(view.sexpr.contains(GROUP), allowed);
                    assert_eq!(
                        view.sexpr.contains("resume after the group barrier"),
                        allowed
                    );
                    assert_eq!(view.sexpr.contains(owner), allowed);
                    assert_eq!(!view.thread_outcomes.is_empty(), allowed && settled);
                    if !allowed {
                        assert!(
                            view.threads.is_empty()
                                && view.thread_phases.is_empty()
                                && view.thread_groups.is_empty()
                                && view.thread_group_members.is_empty()
                                && view.objectives.is_empty()
                                && view.thread_signals.is_empty()
                        );
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn settled_group_no_longer_blocks_dialogue_after_its_supervisor_finishes() {
    use morphz::memory::{
        ContextRuntimeSnapshotStore, ObjectiveMutation, ObjectiveStatus, ThreadControlAction,
        ThreadGroupStatus, ThreadMutation,
    };
    use morphz::orchestrator::context::ContextEngine;
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let objective = schedule_child(&store).await;
    let child = store.get_thread(CHILD).await.unwrap().unwrap();
    let cancelled = store
        .control_thread(
            CHILD,
            child.revision,
            ThreadControlAction::Cancel,
            Some("cancel scheduled test"),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(cancelled, ThreadMutation::Updated(_)));

    let ctx = &objective.context_id;
    let session = &objective.coordinator_session_id;
    let engine = || {
        ContextEngine::new(store.clone(), Default::default())
            .with_session_store(store.clone())
            .with_objective_store(store.clone())
    };
    let engines = [
        engine(),
        engine().with_runtime_snapshot_store(store.clone()),
    ];
    for engine in &engines {
        let live = engine
            .build_context_encoding(ctx, session, &Default::default())
            .await
            .unwrap();
        assert_eq!(live.thread_groups[0].status, ThreadGroupStatus::Failed);
        assert!(
            live.sexpr.contains(GROUP),
            "the supervisor still needs its result"
        );
    }
    let owner = store.get_objective(&objective.id).await.unwrap().unwrap();
    let finished = store
        .update_objective_state(
            &owner.id,
            owner.revision,
            ObjectiveStatus::Completed,
            None,
            Some("all done"),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(finished, ObjectiveMutation::Updated(_)));
    for engine in &engines {
        let view = engine
            .build_context_encoding(ctx, session, &Default::default())
            .await
            .unwrap();
        assert!(
            view.thread_groups.is_empty(),
            "settled barriers must not veto cross-turn Delta"
        );
        assert!(view.thread_group_members.is_empty() && view.thread_outcomes.is_empty());
        assert!(!view.thread_phases.contains_key(CHILD));
        assert!(!view.sexpr.contains(GROUP) && !view.sexpr.contains(CHILD));
    }
    let raw = store
        .read_context_runtime_scheduler_snapshot(ctx, std::slice::from_ref(session), &[], 20, 32)
        .await
        .unwrap();
    assert_eq!(raw.thread_groups[0].id, GROUP);
    assert_eq!(raw.thread_group_members[0].thread_id, CHILD);
    assert_eq!(raw.thread_outcomes[0].thread_id, CHILD);
    assert!(raw.threads[0].result_event_id.is_some());
    assert_eq!(
        raw.threads[0].generation,
        raw.thread_outcomes[0].thread_generation + 1
    );

    // A missing handoff receipt must not look like a completed transfer on
    // either read path. Corrupt only the disposable test fixture.
    use sqlx::Connection as _;
    let mut connection = sqlx::SqliteConnection::connect_with(
        &sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE thread_groups SET barrier_event_id = NULL WHERE id = ?")
        .bind(GROUP)
        .execute(&mut connection)
        .await
        .unwrap();
    for engine in &engines {
        let incomplete = engine
            .build_context_encoding(ctx, session, &Default::default())
            .await
            .unwrap();
        assert_eq!(incomplete.thread_groups[0].id, GROUP);
        assert!(incomplete.sexpr.contains(CHILD));
    }
}

#[tokio::test]
async fn objective_group_terminal_commit_returns_its_durable_supervisor_wake() {
    let database = TempSqliteDb::new().unwrap();
    let store = SqliteStore::new(database.path().to_str().unwrap())
        .await
        .unwrap();
    let objective = schedule_child(&store).await;
    let (group_id, thread_id, root_turn_id) = (GROUP, CHILD, CHILD_ROOT);
    let trigger = Event::new(
        "objective-handoff-trigger".to_string(),
        "fixture".to_string(),
        "runtime_control".to_string(),
        "runtime/test".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(objective.context_id)),
            (
                "session_id".to_string(),
                json!(objective.coordinator_session_id),
            ),
            ("root_turn_id".to_string(), json!(root_turn_id)),
        ]),
    );
    store.append(trigger.clone()).await.unwrap();
    let trigger_sequence = store
        .query(morphz::memory::QueryFilter {
            event_id: Some(trigger.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "objective-handoff-activation".to_string(),
            agent_id: objective.agent_id.clone(),
            context_id: objective.context_id.clone(),
            session_id: objective.coordinator_session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: trigger.id,
            trigger_sequence,
            trigger_kind: trigger.topic,
            parent_activation_id: None,
            root_turn_id: root_turn_id.to_string(),
        })
        .await
        .unwrap();
    let running = match store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some("objective-handoff-worker"),
            Some(Utc::now() + Duration::minutes(5)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(running) => running,
        mutation => panic!("unexpected activation claim: {mutation:?}"),
    };
    let terminal = Event::new(
        "objective-handoff-terminal".to_string(),
        "fixture".to_string(),
        "agent_call".to_string(),
        "runtime/thread_result".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(objective.context_id)),
            (
                "session_id".to_string(),
                json!(objective.coordinator_session_id),
            ),
            ("thread_id".to_string(), json!(thread_id)),
            ("root_turn_id".to_string(), json!(root_turn_id)),
            ("activation_id".to_string(), json!(running.id)),
            ("disposition".to_string(), json!("no_reply")),
            ("terminal_kind".to_string(), json!("completed")),
            ("text".to_string(), json!("child complete")),
        ]),
    );
    let barrier_id = format!("thread_group_barrier_{group_id}_g1");
    assert_eq!(
        store
            .commit_activation_outcome(&running.id, &terminal)
            .await
            .unwrap(),
        ActivationOutcomeCommit::Committed {
            ready_signal_event_ids: Vec::new(),
            ready_supervisor_event_ids: vec![barrier_id.clone()],
        }
    );
    let stored = store
        .query(morphz::memory::QueryFilter {
            event_id: Some(barrier_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].topic, "runtime/thread_group_terminal");
    assert_eq!(stored[0].payload["objective_id"], objective.id);

    let direct_thread_id = "objective-handoff-direct-child";
    let direct_root_turn_id = "objective-handoff-direct-root";
    store
        .ensure_thread(NewThread {
            response_annotations: morphz::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: direct_thread_id.to_string(),
            agent_id: objective.agent_id.clone(),
            context_id: objective.context_id.clone(),
            session_id: objective.coordinator_session_id.clone(),
            initiating_principal_id: None,
            root_turn_id: direct_root_turn_id.to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::objective(
                objective.id.clone(),
                "objective-handoff-direct-evaluation",
                objective.generation,
                None,
            ),
        })
        .await
        .unwrap();
    let direct_trigger = Event::new(
        "objective-handoff-direct-trigger".to_string(),
        "fixture".to_string(),
        "runtime_control".to_string(),
        "runtime/test".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(objective.context_id)),
            (
                "session_id".to_string(),
                json!(objective.coordinator_session_id),
            ),
            ("root_turn_id".to_string(), json!(direct_root_turn_id)),
        ]),
    );
    store.append(direct_trigger.clone()).await.unwrap();
    let direct_trigger_sequence = store
        .query(morphz::memory::QueryFilter {
            event_id: Some(direct_trigger.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    let direct_activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "objective-handoff-direct-activation".to_string(),
            agent_id: objective.agent_id.clone(),
            context_id: objective.context_id.clone(),
            session_id: objective.coordinator_session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: direct_trigger.id,
            trigger_sequence: direct_trigger_sequence,
            trigger_kind: direct_trigger.topic,
            parent_activation_id: None,
            root_turn_id: direct_root_turn_id.to_string(),
        })
        .await
        .unwrap();
    let direct_running = match store
        .update_thread_activation(
            &direct_activation.id,
            direct_activation.revision,
            ThreadActivationStatus::Running,
            Some("objective-handoff-worker"),
            Some(Utc::now() + Duration::minutes(5)),
            None,
        )
        .await
        .unwrap()
    {
        ThreadActivationMutation::Updated(running) => running,
        mutation => panic!("unexpected direct activation claim: {mutation:?}"),
    };
    let direct_terminal = Event::new(
        "objective-handoff-direct-terminal".to_string(),
        "fixture".to_string(),
        "agent_call".to_string(),
        "runtime/thread_result".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(objective.context_id)),
            (
                "session_id".to_string(),
                json!(objective.coordinator_session_id),
            ),
            ("thread_id".to_string(), json!(direct_thread_id)),
            ("root_turn_id".to_string(), json!(direct_root_turn_id)),
            ("activation_id".to_string(), json!(direct_running.id)),
            ("disposition".to_string(), json!("no_reply")),
            ("terminal_kind".to_string(), json!("completed")),
            ("text".to_string(), json!("direct child complete")),
        ]),
    );
    let direct_barrier_id = format!("thread_terminal_{direct_thread_id}_g1");
    assert_eq!(
        store
            .commit_activation_outcome(&direct_running.id, &direct_terminal)
            .await
            .unwrap(),
        ActivationOutcomeCommit::Committed {
            ready_signal_event_ids: Vec::new(),
            ready_supervisor_event_ids: vec![direct_barrier_id.clone()],
        }
    );
    let direct_barrier = store
        .query(morphz::memory::QueryFilter {
            event_id: Some(direct_barrier_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(direct_barrier.len(), 1);
    assert_eq!(direct_barrier[0].topic, "runtime/thread_terminal");
    assert_eq!(direct_barrier[0].payload["objective_id"], objective.id);
}
