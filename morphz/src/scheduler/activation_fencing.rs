use crate::memory::{
    NewAgent, NewCognitiveContext, NewSession, NewThread, NewThreadActivation, RuntimeStore,
    SessionMountKind, ThreadActivationMutation, ThreadActivationRecord, ThreadActivationStatus,
    ThreadKind, ThreadSupervision,
};
use chrono::{Duration, Utc};
use std::sync::Arc;

async fn queued(store: &dyn RuntimeStore, id: &str) -> ThreadActivationRecord {
    store
        .create_agent_bundle(
            NewAgent {
                id: format!("agent-{id}"),
                title: id.into(),
                root_context_id: format!("context-{id}"),
            },
            NewCognitiveContext {
                id: format!("context-{id}"),
                agent_id: format!("agent-{id}"),
                title: id.into(),
            },
            NewSession {
                id: format!("session-{id}"),
                agent_id: format!("agent-{id}"),
                context_id: format!("context-{id}"),
                parent_session_id: None,
                title: id.into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let thread = store
        .ensure_thread(NewThread {
            id: format!("thread-{id}"),
            agent_id: format!("agent-{id}"),
            context_id: format!("context-{id}"),
            session_id: format!("session-{id}"),
            root_turn_id: format!("root-{id}"),
            initiating_principal_id: None,
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    store
        .ensure_thread_activation(NewThreadActivation {
            id: id.into(),
            agent_id: thread.agent_id,
            context_id: thread.context_id,
            session_id: thread.session_id,
            initiating_principal_id: None,
            trigger_event_id: format!("trigger-{id}"),
            trigger_kind: "chat/schedule_due".into(),
            trigger_sequence: 1,
            parent_activation_id: None,
            root_turn_id: thread.root_turn_id,
        })
        .await
        .unwrap()
}

async fn claim(
    store: &dyn RuntimeStore,
    activation: &ThreadActivationRecord,
    owner: &str,
    lease: Duration,
) -> ThreadActivationMutation {
    store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            ThreadActivationStatus::Running,
            Some(owner),
            Some(Utc::now() + lease),
            None,
        )
        .await
        .unwrap()
}

fn updated(result: ThreadActivationMutation) -> ThreadActivationRecord {
    match result {
        ThreadActivationMutation::Updated(row) => row,
        other => panic!("expected an accepted transition, got {other:?}"),
    }
}

async fn live_lease(store: &dyn RuntimeStore) {
    let row = queued(store, "live-lease").await;
    let lease = Duration::minutes(5);
    let (left, right) = tokio::join!(
        claim(store, &row, "worker-a", lease),
        claim(store, &row, "worker-b", lease),
    );
    let (winner, loser) = match (left, right) {
        (ThreadActivationMutation::Updated(row), ThreadActivationMutation::Conflict { .. }) => {
            (row, "worker-b")
        }
        (ThreadActivationMutation::Conflict { .. }, ThreadActivationMutation::Updated(row)) => {
            (row, "worker-a")
        }
        other => panic!("expected one successful claim: {other:?}"),
    };
    // A losing worker can learn the winner's revision. This does not grant
    // ownership of its unexpired lease.
    let takeover = claim(store, &winner, loser, lease).await;
    assert!(
        matches!(&takeover, ThreadActivationMutation::Conflict { current } if current == &winner),
        "lost the live claim to {loser}: {takeover:?}"
    );
    let owner = winner.claimed_by.as_deref().unwrap();
    let heartbeat = updated(claim(store, &winner, owner, lease).await);
    assert_eq!(heartbeat.revision, winner.revision + 1);
    let expired = queued(store, "expired-lease").await;
    let expired = updated(claim(store, &expired, owner, Duration::seconds(-1)).await);
    let replacement = updated(claim(store, &expired, loser, lease).await);
    assert_eq!(replacement.claimed_by.as_deref(), Some(loser));
}

async fn terminal_is_final(store: &dyn RuntimeStore) {
    for status in [
        ThreadActivationStatus::Cancelled,
        ThreadActivationStatus::Failed,
        ThreadActivationStatus::Succeeded,
    ] {
        let row = queued(store, status.as_str()).await;
        let row = updated(claim(store, &row, "owner", Duration::minutes(1)).await);
        let terminal = updated(
            store
                .update_thread_activation(&row.id, row.revision, status, None, None, None)
                .await
                .unwrap(),
        );
        for next in [
            ThreadActivationStatus::Running,
            ThreadActivationStatus::Queued,
            ThreadActivationStatus::Succeeded,
        ] {
            let attempt = store
                .update_thread_activation(&row.id, terminal.revision, next, None, None, None)
                .await
                .unwrap();
            assert!(
                matches!(&attempt, ThreadActivationMutation::Conflict { current } if current == &terminal),
                "rewrote {status:?} to {next:?}: {attempt:?}"
            );
        }
    }
}

async fn late_outcome(store: Arc<dyn RuntimeStore>) {
    use super::{KernelResult, SchedulerKernel};
    use crate::controllers::DeliveryController;
    use crate::memory::ActivationOutcomeCommit;
    let kernel = SchedulerKernel::new(store.clone());
    let row = queued(store.as_ref(), "provider-wait").await;
    let expired = updated(claim(store.as_ref(), &row, "old", Duration::seconds(-1)).await);
    let replacement = updated(claim(store.as_ref(), &expired, "new", Duration::minutes(1)).await);
    let command = |owner: &str, disposition: &str| {
        let event = crate::event::Event::new(
            format!("outcome-{owner}-{disposition}"),
            "Runtime".into(),
            crate::event::TYPE_AGENT_CALL.into(),
            "runtime/thread_result".into(),
            serde_json::json!({
                "context_id": row.context_id, "session_id": row.session_id,
                "activation_id": row.id, "root_turn_id": row.root_turn_id,
                "thread_id": "thread-provider-wait", "disposition": disposition,
                "provider_resource": "resource:test", "provider_wait_generation": 1,
                "text": "wait"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        DeliveryController::commit_thread_outcome(&row.id, event, &row.context_id, owner)
    };
    for disposition in ["provider_wait", crate::user_input::DISPOSITION, "deliver"] {
        let response = kernel.execute(command("old", disposition)).await.unwrap();
        assert!(
            matches!(
                response,
                KernelResult::ThreadOutcomeCommitted(ActivationOutcomeCommit::StaleActivation)
            ),
            "accepted stale {disposition}: {response:?}"
        );
    }
    assert_eq!(
        store.get_thread_activation(&row.id).await.unwrap().unwrap(),
        replacement
    );
    let fresh = command("new", "provider_wait");
    assert!(matches!(
        kernel.execute(fresh.clone()).await.unwrap(),
        KernelResult::ThreadOutcomeCommitted(ActivationOutcomeCommit::Suspended { .. })
    ));
    assert!(
        matches!(kernel.execute(fresh).await.unwrap(), KernelResult::ThreadOutcomeCommitted(ActivationOutcomeCommit::Existing { event_id }) if event_id == "outcome-new-provider_wait")
    );
}

#[tokio::test]
async fn late_outcome_sqlite() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = crate::memory::sqlite::SqliteStore::new(db.path().to_str().unwrap())
        .await
        .unwrap();
    late_outcome(Arc::new(store)).await;
}

#[tokio::test]
async fn live_lease_sqlite() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = crate::memory::sqlite::SqliteStore::new(db.path().to_str().unwrap())
        .await
        .unwrap();
    live_lease(&store).await;
}

#[tokio::test]
async fn terminal_is_final_sqlite() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = crate::memory::sqlite::SqliteStore::new(db.path().to_str().unwrap())
        .await
        .unwrap();
    terminal_is_final(&store).await;
}

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL test database"]
async fn claims_and_terminal_postgres() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_activation_fence_{}_{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap().unsigned_abs()
    );
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
    let store = crate::memory::postgres::PostgresStore::new(&scoped, 4)
        .await
        .unwrap();
    // An existing installation may have callers bound to these exact
    // functions. A body-only upgrade must preserve both signatures and
    // object identities, even if a dependent view would block a DROP.
    let definition = "SELECT pg_get_functiondef('morphz_update_thread_activation_v1(text,bigint,text,text,text,bigint,text)'::regprocedure)";
    let fixed = sqlx::query_scalar::<_, String>(definition)
        .fetch_one(store.pool())
        .await
        .unwrap();
    let old = fixed.replace("AND status IN ('queued', 'running')", "AND TRUE");
    assert_ne!(old, fixed);
    sqlx::query(&old).execute(store.pool()).await.unwrap();
    sqlx::query("CREATE VIEW activation_update_signature AS SELECT * FROM morphz_update_thread_activation_v1('unused', 1, 'running', NULL, NULL, NULL, NULL) WHERE FALSE")
        .execute(store.pool()).await.unwrap();
    let identities = "SELECT oid::bigint FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND proname IN ('morphz_update_thread_activation_v1', 'morphz_try_claim_fresh_dialogue_activation_v1') ORDER BY proname";
    let previous = sqlx::query_scalar::<_, i64>(identities)
        .fetch_all(store.pool())
        .await
        .unwrap();
    assert_eq!(previous.len(), 2);
    sqlx::query("DELETE FROM schema_migrations WHERE version='20261212_01_activation_terminal_and_live_lease_fences'")
        .execute(store.pool()).await.unwrap();
    store.pool().close().await;
    let store = crate::memory::postgres::PostgresStore::new(&scoped, 4)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(definition)
            .fetch_one(store.pool())
            .await
            .unwrap(),
        fixed
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(identities)
            .fetch_all(store.pool())
            .await
            .unwrap(),
        previous
    );
    live_lease(&store).await;
    terminal_is_final(&store).await;
    late_outcome(Arc::new(store)).await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
}
