pub(super) use super::*;
pub(super) use crate::approval_authority::stable_approval_identity;
pub(super) use crate::context_state::MindState;
pub(super) use crate::context_store::{
    context_state_commitment, context_state_hash, ContextMutationPlan, ContextNodeValue,
    ContextStateMutation,
};
pub(super) use crate::memory::ContextRuntimeSessionFilter;
pub(super) use crate::memory::{
    PlanExecutionFilter, PlanExecutionStatus, PlanExecutionStore, PlanExecutionWaitKind,
    QueryFilter,
};
pub(super) use crate::test_sqlite::TempSqliteDb;
pub(super) use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
pub(super) use sqlx::{Connection, Executor, SqliteConnection};
pub(super) use std::collections::{BTreeSet, HashMap};
pub(super) use std::sync::Arc;
pub(super) use std::time::Duration;

mod execution_and_approvals;
mod message_admission;
mod migrations_and_recall;
mod objectives_and_projections;
mod threads_and_sessions;

pub(super) async fn bind_message_test_principal(
    store: &SqliteStore,
    session_id: &str,
    principal_id: &str,
) {
    store
        .ensure_principal(NewPrincipal {
            id: principal_id.to_string(),
            provider_id: "store-test".to_string(),
            assurance: "test".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal(session_id, principal_id)
        .await
        .unwrap();
}

pub(super) fn node_pairing_request(code_hash: &str, index: usize) -> PairExecutionNode {
    PairExecutionNode {
        code_hash: code_hash.to_string(),
        node_id: format!("pairing-node-{index}"),
        name: format!("Pairing Node {index}"),
        device_key_fingerprint: format!("sha256:pairing-{index}"),
        device_public_key: format!("pairing-public-key-{index}"),
        protocol_version: 1,
        platform: Some("test".to_string()),
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({"index": index}),
    }
}

pub(super) async fn seed_identity_directory(store: &SqliteStore) {
    store
        .create_agent_bundle(
            NewAgent {
                id: "identity-agent".to_string(),
                title: "Identity Agent".to_string(),
                root_context_id: "identity-context".to_string(),
            },
            NewCognitiveContext {
                id: "identity-context".to_string(),
                agent_id: "identity-agent".to_string(),
                title: "Identity Context".to_string(),
            },
            NewSession {
                id: "identity-session-a1".to_string(),
                agent_id: "identity-agent".to_string(),
                context_id: "identity-context".to_string(),
                parent_session_id: None,
                title: "A1".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "identity-session-a2".to_string(),
            agent_id: "identity-agent".to_string(),
            context_id: "identity-context".to_string(),
            parent_session_id: None,
            title: "A2".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
}

pub(super) async fn seed_schedule(store: &SqliteStore, suffix: &str) -> ScheduleRecord {
    let context_id = format!("schedule-context-{suffix}");
    let session_id = format!("schedule-session-{suffix}");
    let target_thread_id = format!("schedule-thread-{suffix}");
    let dependency_thread_id = format!("schedule-dependency-{suffix}");
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.clone(),
            agent_id: "schedule-agent".to_string(),
            title: "Schedule Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: session_id.clone(),
            agent_id: "schedule-agent".to_string(),
            context_id: context_id.clone(),
            parent_session_id: None,
            title: "Schedule Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (thread_id, root_turn_id) in [
        (&target_thread_id, format!("schedule-root-{suffix}")),
        (
            &dependency_thread_id,
            format!("schedule-dependency-root-{suffix}"),
        ),
    ] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: thread_id.clone(),
                agent_id: "schedule-agent".to_string(),
                context_id: context_id.clone(),
                session_id: session_id.clone(),
                initiating_principal_id: None,
                root_turn_id,
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }
    store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: format!("schedule-{suffix}"),
            thread_id: target_thread_id,
            source_turn_id: format!("schedule-source-{suffix}"),
            intent: format!("run schedule {suffix}"),
            model_alias: None,
            not_before: Some(Utc::now() + chrono::Duration::hours(1)),
            interval_seconds: Some(60),
            dependency_thread_ids: vec![dependency_thread_id],
        })
        .await
        .unwrap()
}

pub(super) async fn seed_delivery_fixture(
    store: &SqliteStore,
    suffix: &str,
    thread_count: usize,
) -> (String, String, Vec<ThreadRecord>) {
    let context_id = format!("delivery-context-{suffix}");
    let session_id = format!("delivery-session-{suffix}");
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.clone(),
            agent_id: "delivery-agent".to_string(),
            title: "Delivery Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: session_id.clone(),
            agent_id: "delivery-agent".to_string(),
            context_id: context_id.clone(),
            parent_session_id: None,
            title: "Delivery Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut threads = Vec::new();
    for index in 0..thread_count {
        threads.push(
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: format!("delivery-thread-{suffix}-{index}"),
                    agent_id: "delivery-agent".to_string(),
                    context_id: context_id.clone(),
                    session_id: session_id.clone(),
                    initiating_principal_id: None,
                    root_turn_id: format!("delivery-root-{suffix}-{index}"),
                    kind: ThreadKind::Execution,
                    executor_kind: "self".to_string(),
                    executor_id: None,
                    target_id: None,
                    supervision: crate::memory::ThreadSupervision::legacy(),
                })
                .await
                .unwrap(),
        );
    }
    (context_id, session_id, threads)
}

pub(super) async fn mark_delivery_pending(
    store: &SqliteStore,
    thread: &ThreadRecord,
    text: &str,
    event_id: &str,
    at: DateTime<Utc>,
) -> ThreadRecord {
    let updated = match store
        .update_thread(
            &thread.id,
            thread.revision,
            None,
            Some(ThreadLifecycle::Completed),
            Some(text),
            Some(event_id),
            Some(DeliveryStatus::Pending),
            None,
        )
        .await
        .unwrap()
    {
        ThreadMutation::Updated(thread) => thread,
        other => panic!("unexpected Thread mutation: {other:?}"),
    };
    sqlx::query("UPDATE threads SET updated_at = ? WHERE id = ?")
        .bind(at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .bind(&thread.id)
        .execute(&store.pool)
        .await
        .unwrap();
    store.get_thread(&updated.id).await.unwrap().unwrap()
}

pub(super) async fn seed_execution_job_input(
    store: &SqliteStore,
    suffix: &str,
    requires_approval: bool,
    retry_safety: ExecutionRetrySafety,
) -> NewExecutionJob {
    let context_id = format!("job-context-{suffix}");
    let session_id = format!("job-session-{suffix}");
    let thread_id = format!("job-thread-{suffix}");
    let activation_id = format!("job-activation-{suffix}");
    let root_turn_id = format!("job-root-{suffix}");
    store
        .create_test_context(NewCognitiveContext {
            id: context_id.clone(),
            agent_id: "job-agent".to_string(),
            title: "Job Context".to_string(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: session_id.clone(),
            agent_id: "job-agent".to_string(),
            context_id: context_id.clone(),
            parent_session_id: None,
            title: "Job Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.clone(),
            agent_id: "job-agent".to_string(),
            context_id: context_id.clone(),
            session_id: session_id.clone(),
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
    store
        .ensure_thread_activation(NewThreadActivation {
            id: activation_id.clone(),
            agent_id: "job-agent".to_string(),
            context_id: context_id.clone(),
            session_id: session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: format!("job-trigger-{suffix}"),
            trigger_sequence: 1,
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id,
        })
        .await
        .unwrap();
    NewExecutionJob {
        id: format!("job-{suffix}"),
        activation_id,
        thread_id,
        agent_id: "job-agent".to_string(),
        context_id,
        session_id,
        initiating_principal_id: None,
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: format!("call-{suffix}"),
        tool_name: "exec".to_string(),
        request: serde_json::json!({"command": "printf ok"}),
        retry_safety,
        requires_approval,
    }
}

pub(super) async fn seed_execution_job(
    store: &SqliteStore,
    suffix: &str,
    requires_approval: bool,
    retry_safety: ExecutionRetrySafety,
) -> ExecutionJobRecord {
    let job = seed_execution_job_input(store, suffix, requires_approval, retry_safety).await;
    store.create_execution_job(job).await.unwrap()
}

pub(super) fn new_approval_request_for_job(
    job_id: &str,
    pending_status: ApprovalStatus,
) -> NewApprovalRequest {
    let action = serde_json::json!({
        "kind": "shell",
        "command": "cargo test",
        "cwd": "/workspace",
    });
    let requested = serde_json::json!({
        "network": true,
        "read_roots": ["/outside/read"],
    });
    let identity =
        stable_approval_identity(job_id, &action, &requested, "permission-profile-v1").unwrap();
    NewApprovalRequest {
        id: identity.approval_id,
        job_id: job_id.to_string(),
        request_digest: identity.request_digest,
        policy_digest: identity.policy_digest,
        action,
        requested,
        justification: "测试需要读取工作区外 fixture".to_string(),
        pending_status,
    }
}

pub(super) fn new_approval_request(
    job: &ExecutionJobRecord,
    pending_status: ApprovalStatus,
) -> NewApprovalRequest {
    new_approval_request_for_job(&job.id, pending_status)
}

pub(super) fn approval_request_event(
    job: &NewExecutionJob,
    approval: &NewApprovalRequest,
) -> Event {
    Event::new(
        format!("approval-requested-{}", approval.id),
        "System-PermissionBroker".to_string(),
        "approval_requested".to_string(),
        "runtime/approval_requested".to_string(),
        serde_json::json!({
            "approval_id": approval.id,
            "job_id": job.id,
            "request_digest": approval.request_digest,
            "policy_digest": approval.policy_digest,
            "activation_id": job.activation_id,
            "thread_id": job.thread_id,
            "context_id": job.context_id,
            "session_id": job.session_id,
            "tool_call_id": job.tool_call_id,
            "action": approval.action,
            "requested": approval.requested,
            "justification": approval.justification,
        })
        .as_object()
        .expect("approval Event payload must be an object")
        .clone(),
    )
}

pub(super) async fn create_sql_performance_fixture(store: &SqliteStore, suffix: &str) {
    store
        .create_agent_bundle(
            NewAgent {
                id: format!("perf-agent-{suffix}"),
                title: "SQL performance agent".to_string(),
                root_context_id: format!("perf-context-{suffix}"),
            },
            NewCognitiveContext {
                id: format!("perf-context-{suffix}"),
                agent_id: format!("perf-agent-{suffix}"),
                title: "SQL performance context".to_string(),
            },
            NewSession {
                id: format!("perf-session-{suffix}"),
                agent_id: format!("perf-agent-{suffix}"),
                context_id: format!("perf-context-{suffix}"),
                parent_session_id: None,
                title: "SQL performance session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
}
