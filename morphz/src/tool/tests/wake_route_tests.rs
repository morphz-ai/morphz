use super::*;
use crate::memory::{DeliveryStatus, ThreadControlState};

fn thread(lifecycle: ThreadLifecycle, supervision: ThreadSupervision) -> ThreadRecord {
    ThreadRecord {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: "thread-wake".into(),
        revision: 1,
        generation: 1,
        agent_id: "agent-wake".into(),
        context_id: "context-wake".into(),
        session_id: "session-wake".into(),
        initiating_principal_id: None,
        root_turn_id: "root-wake".into(),
        kind: ThreadKind::Execution,
        lifecycle,
        control_state: ThreadControlState::Active,
        executor_kind: "self".into(),
        executor_id: None,
        target_id: None,
        supervision,
        result_text: None,
        result_event_id: None,
        delivery_status: DeliveryStatus::None,
        delivery_event_id: None,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    }
}

fn evaluation_attached() -> ThreadSupervision {
    let mut supervision = ThreadSupervision::attached("parent-thread", 1, "eval-wake");
    supervision.supervisor_kind = ThreadSupervisorKind::Evaluation;
    supervision
}

#[test]
fn open_owner_always_takes_the_direct_thread() {
    let owner = thread(
        ThreadLifecycle::Open,
        ThreadSupervision::attached("parent-thread", 1, "eval-wake"),
    );
    for kind in [
        BackgroundWakeKind::TerminalResult,
        BackgroundWakeKind::Checkpoint,
    ] {
        assert_eq!(
            resolve_wake_route(kind, false, "session-job", Some(&owner)),
            WakeRoute::DirectThread {
                thread_id: owner.id.clone(),
            },
        );
    }
}

#[test]
fn terminal_supervisor_owned_child_is_suppressed() {
    for supervision in [
        ThreadSupervision::attached("parent-thread", 1, "eval-wake"),
        evaluation_attached(),
    ] {
        let owner = thread(ThreadLifecycle::Completed, supervision);
        for kind in [
            BackgroundWakeKind::TerminalResult,
            BackgroundWakeKind::Checkpoint,
        ] {
            assert_eq!(
                resolve_wake_route(kind, false, "session-job", Some(&owner)),
                WakeRoute::Suppress {
                    reason: WakeSuppression::SupervisorOwnedChild,
                },
            );
        }
    }
}

#[test]
fn terminal_non_child_owner_escalates_to_session() {
    let owner = thread(ThreadLifecycle::Completed, ThreadSupervision::legacy());
    assert_eq!(
        resolve_wake_route(
            BackgroundWakeKind::TerminalResult,
            false,
            "session-job",
            Some(&owner),
        ),
        WakeRoute::SessionEscalation {
            session_id: "session-job".into(),
        },
    );
    assert_eq!(
        resolve_wake_route(BackgroundWakeKind::Checkpoint, false, "", Some(&owner),),
        WakeRoute::SessionEscalation {
            session_id: owner.session_id.clone(),
        },
    );
}

#[test]
fn missing_owner_escalates_to_the_job_session() {
    assert_eq!(
        resolve_wake_route(
            BackgroundWakeKind::TerminalResult,
            false,
            "session-job",
            None,
        ),
        WakeRoute::SessionEscalation {
            session_id: "session-job".into(),
        },
    );
}

#[test]
fn terminal_job_suppresses_only_stale_checkpoints() {
    let owner = thread(ThreadLifecycle::Open, ThreadSupervision::legacy());
    assert_eq!(
        resolve_wake_route(
            BackgroundWakeKind::Checkpoint,
            true,
            "session-job",
            Some(&owner),
        ),
        WakeRoute::Suppress {
            reason: WakeSuppression::JobAlreadyTerminal,
        },
    );
    assert_eq!(
        resolve_wake_route(
            BackgroundWakeKind::TerminalResult,
            true,
            "session-job",
            Some(&owner),
        ),
        WakeRoute::DirectThread {
            thread_id: owner.id.clone(),
        },
    );
}
