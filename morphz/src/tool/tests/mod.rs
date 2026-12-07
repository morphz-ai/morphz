pub(super) use super::*;
pub(super) use crate::approval::{ApprovalDecision, ApprovalRequest};
pub(super) use crate::memory::sqlite::SqliteStore;
pub(super) use crate::memory::{
    ActivationStore as _, NewAgent, NewCognitiveContext, NewPrincipal, NewSchedule, NewSession,
    NewThreadActivation, ScheduleStore as _, SessionDirectoryStore as _, SessionMountKind,
    SessionStore, ThreadGroupStore as _, ThreadLifecycle, ThreadMutation, ThreadSignalStatus,
    TimerStore,
};
pub(super) use crate::permission::PermissionMode;
pub(super) use crate::test_sqlite::TempSqliteDb;
pub(super) use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
pub(super) use std::sync::Weak;
pub(super) use tempfile::{NamedTempFile, TempDir};

mod filesystem_and_exec;
mod schedulers_and_messaging;

#[cfg(target_os = "macos")]
pub(super) static MACOS_SANDBOX_EXEC_TEST_LOCK: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());
pub(super) static SECRET_ENV_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) struct ReplacementDefinitionTool;

pub(super) fn build_test_scheduler(
    bus: Arc<InMemoryEventBus>,
    store: Arc<SqliteStore>,
) -> (Arc<ThreadScheduler>, Arc<TimerEngine>) {
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let scheduler = Arc::new(ThreadScheduler::new(
        bus,
        Arc::clone(&store) as Arc<dyn SessionStore>,
        store as Arc<dyn EventStore>,
        Arc::clone(&timers),
    ));
    scheduler.register_timer_handler().unwrap();
    (scheduler, timers)
}

pub(super) fn start_test_scheduler(
    bus: Arc<InMemoryEventBus>,
    store: Arc<SqliteStore>,
) -> Arc<ThreadScheduler> {
    let (scheduler, timers) = build_test_scheduler(bus, store);
    timers.start();
    scheduler
}

pub(super) async fn start_test_background_scheduler(
    bus: Arc<InMemoryEventBus>,
) -> (Arc<BackgroundTaskScheduler>, TempSqliteDb, Arc<SqliteStore>) {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new(
            bus,
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
        )
        .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
    );
    scheduler.register_timer_handler().unwrap();
    timers.start();
    (scheduler, database, store)
}

pub(super) fn start_test_durable_background_scheduler(
    bus: Arc<InMemoryEventBus>,
    store: Arc<SqliteStore>,
) -> Arc<BackgroundTaskScheduler> {
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let execution_jobs = Arc::new(ExecutionJobManager::new(
        Arc::clone(&store) as Arc<dyn ExecutionJobStore>
    ));
    let scheduler = Arc::new(
        BackgroundTaskScheduler::new_with_execution_jobs(
            bus,
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timers),
            execution_jobs,
        )
        .with_session_store(store as Arc<dyn SessionStore>),
    );
    scheduler.register_timer_handler().unwrap();
    timers.start();
    scheduler
}

pub(super) async fn seed_test_execution_route(
    store: &Arc<SqliteStore>,
    parent: &ToolExecutionJobContext,
    root_turn_id: &str,
    trigger_event_id: &str,
) {
    seed_test_execution_route_with(
        store,
        parent,
        root_turn_id,
        trigger_event_id,
        crate::memory::ThreadSupervision::legacy(),
    )
    .await;
}

pub(super) async fn seed_test_execution_route_with(
    store: &Arc<SqliteStore>,
    parent: &ToolExecutionJobContext,
    root_turn_id: &str,
    trigger_event_id: &str,
    supervision: crate::memory::ThreadSupervision,
) {
    store
        .ensure_agent(NewAgent {
            id: parent.agent_id.clone(),
            title: "Durable background agent".to_string(),
            root_context_id: parent.context_id.clone(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: parent.context_id.clone(),
            agent_id: parent.agent_id.clone(),
            title: "Durable background context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: parent.session_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            parent_session_id: None,
            title: "Durable background session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            root_turn_id: root_turn_id.to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision,
        })
        .await
        .unwrap();
    store
        .ensure_thread_activation(NewThreadActivation {
            id: parent.activation_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: trigger_event_id.to_string(),
            trigger_sequence: 7,
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: root_turn_id.to_string(),
        })
        .await
        .unwrap();

    let manager = ExecutionJobManager::new(Arc::clone(store) as Arc<dyn ExecutionJobStore>);
    let mut parent_job = manager
        .ensure(ExecutionJobSpec {
            activation_id: parent.activation_id.clone(),
            thread_id: parent.thread_id.clone(),
            agent_id: parent.agent_id.clone(),
            context_id: parent.context_id.clone(),
            session_id: parent.session_id.clone(),
            initiating_principal_id: None,
            target_id: parent.target_id.clone(),
            tool_call_id: parent.tool_call_id.clone(),
            tool_name: "exec".to_string(),
            request: serde_json::json!({"command": "test-parent-exec"}),
            retry_safety: ExecutionRetrySafety::ReconcileRequired,
            requires_approval: false,
        })
        .await
        .unwrap();
    assert_eq!(parent_job.id, parent.parent_job_id);
    let claim_token = format!("test-parent-claim-{}", parent.activation_id);
    parent_job = applied_background_job(
        manager
            .claim(
                &parent_job.id,
                parent_job.revision,
                JobClaim {
                    worker_id: "test-parent-executor",
                    claim_token: &claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    approval_ref: None,
                },
            )
            .await
            .unwrap(),
        "parent claim",
    )
    .unwrap();
    applied_background_job(
        manager
            .heartbeat(
                &parent_job.id,
                parent_job.revision,
                JobHeartbeat {
                    claim_token: &claim_token,
                    lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                    side_effect_started_at: Some(chrono::Utc::now()),
                    progress_ref: None,
                },
            )
            .await
            .unwrap(),
        "parent side-effect boundary",
    )
    .unwrap();
}
