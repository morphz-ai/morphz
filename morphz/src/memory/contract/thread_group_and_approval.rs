use super::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

/// Completion policy for sibling Threads spawned by one Evaluation decision.
///
/// This is intentionally different from `ActionGroup`: an ActionGroup joins
/// tool calls from one model response, while a ThreadGroup joins independently
/// scheduled causal Threads which may contain many Activations and Attempts.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ThreadGroupPolicy {
    All,
    Any,
}

impl ThreadGroupPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Any => "any",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ThreadGroupStatus {
    Open,
    Satisfied,
    Failed,
    Cancelled,
}

impl ThreadGroupStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Satisfied => "satisfied",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Open)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadGroupContractEvaluation {
    pub status: ThreadGroupStatus,
    pub contract_results: JsonValue,
}

/// Evaluates the Runtime-owned, count-based part of a Thread Group contract.
///
/// A member only contributes to `successful_count` after its own Thread
/// completion contract has passed. The Group contract therefore composes
/// verified Thread outcomes instead of reinterpreting chat text.
pub fn evaluate_thread_group_contract(
    policy: ThreadGroupPolicy,
    required_count: u64,
    terminal_count: u64,
    successful_count: u64,
    contract: &JsonValue,
) -> ThreadGroupContractEvaluation {
    let object = contract.as_object();
    let default_minimum = match policy {
        ThreadGroupPolicy::All => required_count,
        ThreadGroupPolicy::Any => u64::from(required_count > 0),
    };
    let minimum_successful = object
        .and_then(|value| value.get("minimum_successful_members"))
        .and_then(JsonValue::as_u64)
        .unwrap_or(default_minimum);
    let default_maximum_failed = required_count.saturating_sub(minimum_successful);
    let maximum_failed = object
        .and_then(|value| value.get("maximum_failed_members"))
        .and_then(JsonValue::as_u64)
        .unwrap_or(default_maximum_failed);
    let failed_count = terminal_count.saturating_sub(successful_count);
    let pending_count = required_count.saturating_sub(terminal_count);
    let success_reachable = successful_count.saturating_add(pending_count) >= minimum_successful;
    let success_threshold_met = successful_count >= minimum_successful;
    let failure_budget_met = failed_count <= maximum_failed;
    let policy_ready = match policy {
        ThreadGroupPolicy::All => terminal_count >= required_count,
        ThreadGroupPolicy::Any => success_threshold_met,
    };
    let status = if !failure_budget_met || !success_reachable {
        ThreadGroupStatus::Failed
    } else if policy_ready && success_threshold_met {
        ThreadGroupStatus::Satisfied
    } else if terminal_count >= required_count {
        ThreadGroupStatus::Failed
    } else {
        ThreadGroupStatus::Open
    };
    ThreadGroupContractEvaluation {
        status,
        contract_results: serde_json::json!({
            "passed": status == ThreadGroupStatus::Satisfied,
            "minimum_successful_members": minimum_successful,
            "maximum_failed_members": maximum_failed,
            "successful_members": successful_count,
            "failed_members": failed_count,
            "pending_members": pending_count,
            "success_reachable": success_reachable,
            "success_threshold_met": success_threshold_met,
            "failure_budget_met": failure_budget_met,
        }),
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ThreadGroupMemberStatus {
    Pending,
    Completed,
    Failed,
    Cancelled,
}

impl ThreadGroupMemberStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Pending)
    }

    pub fn is_success(self) -> bool {
        matches!(self, Self::Completed)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadGroupRecord {
    pub id: String,
    pub revision: u64,
    pub context_id: String,
    pub session_id: String,
    pub supervisor_kind: ThreadSupervisorKind,
    pub supervisor_id: String,
    pub generation: u64,
    pub policy: ThreadGroupPolicy,
    pub required_count: u64,
    pub terminal_count: u64,
    pub successful_count: u64,
    pub status: ThreadGroupStatus,
    pub completion_contract: JsonValue,
    pub terminal_summary: JsonValue,
    pub barrier_event_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub satisfied_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewThreadGroup {
    pub id: String,
    pub context_id: String,
    pub session_id: String,
    pub supervisor_kind: ThreadSupervisorKind,
    pub supervisor_id: String,
    pub generation: u64,
    pub policy: ThreadGroupPolicy,
    pub completion_contract: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadGroupMemberRecord {
    pub group_id: String,
    pub thread_id: String,
    pub ordinal: u64,
    pub required: bool,
    pub status: ThreadGroupMemberStatus,
    pub outcome_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewThreadGroupMember {
    pub thread_id: String,
    pub ordinal: u64,
    pub required: bool,
}

#[derive(Debug, Clone)]
pub struct NewThreadGroupPlan {
    pub group: NewThreadGroup,
    pub members: Vec<NewThreadGroupMember>,
}

#[derive(Debug, Clone, Default)]
pub struct ThreadGroupFilter {
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    pub supervisor_kind: Option<ThreadSupervisorKind>,
    pub supervisor_id: Option<String>,
    /// Restrict the authoritative generation before applying `limit`.
    pub generation: Option<u64>,
    pub status: Option<ThreadGroupStatus>,
    pub include_terminal: bool,
    pub newest_first: bool,
    pub limit: Option<usize>,
}

/// Durable, structured result of one causal Thread.
///
/// Human-readable text remains optional; supervisors consume the typed
/// terminal state and references instead of scraping chat prose.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadOutcomeRecord {
    pub id: String,
    pub thread_id: String,
    pub thread_generation: u64,
    pub root_turn_id: String,
    pub activation_id: String,
    pub session_id: String,
    pub terminal_kind: ThreadLifecycle,
    pub disposition: String,
    pub summary: Option<String>,
    pub result_event_id: String,
    pub artifact_refs: Vec<String>,
    pub evidence_refs: Vec<String>,
    pub check_results: JsonValue,
    pub unresolved_failures: Vec<String>,
    pub terminal_event_sequence: Option<u64>,
    pub created_at: DateTime<Utc>,
    pub delivered_at: Option<DateTime<Utc>>,
}

/// Reconstructs the one generation-fenced wake Event represented by a
/// terminal Thread Group projection.
///
/// This is deliberately pure and shared by normal terminal commits and
/// recovery. A Reconciler must never invent a second payload for the same
/// deterministic Event id.
pub fn thread_group_barrier_event(
    group: &ThreadGroupRecord,
    parent: Option<&ThreadRecord>,
) -> Result<crate::event::Event, String> {
    if !group.status.is_terminal() {
        return Err(format!("Thread Group '{}' is not terminal", group.id));
    }
    let event_id = format!("thread_group_barrier_{}_g{}", group.id, group.generation);
    let mut payload = serde_json::Map::new();
    payload.insert(
        "context_id".to_string(),
        JsonValue::String(group.context_id.clone()),
    );
    payload.insert(
        "thread_group_id".to_string(),
        JsonValue::String(group.id.clone()),
    );
    payload.insert(
        "thread_group_status".to_string(),
        JsonValue::String(group.status.as_str().to_string()),
    );
    payload.insert(
        "wake_policy".to_string(),
        JsonValue::String("direct_signal".to_string()),
    );
    payload.insert(
        "terminal_summary".to_string(),
        group.terminal_summary.clone(),
    );
    let (topic, event_type) = match group.supervisor_kind {
        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
            let parent = parent.ok_or_else(|| {
                format!(
                    "attached Thread Group '{}' is missing its parent Thread projection",
                    group.id
                )
            })?;
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(parent.session_id.clone()),
            );
            payload.insert(
                "thread_id".to_string(),
                JsonValue::String(parent.id.clone()),
            );
            payload.insert(
                "root_turn_id".to_string(),
                JsonValue::String(parent.root_turn_id.clone()),
            );
            stamp_thread_event_visibility(&mut payload, parent);
            payload.insert(
                "tool_name".to_string(),
                JsonValue::String("thread_group".to_string()),
            );
            payload.insert(
                "tool_status".to_string(),
                JsonValue::String(
                    if group.status == ThreadGroupStatus::Satisfied {
                        "success"
                    } else {
                        "error"
                    }
                    .to_string(),
                ),
            );
            payload.insert(
                "text".to_string(),
                JsonValue::String(format!(
                    "Thread Group '{}' is terminal: {} ({}/{} succeeded)",
                    group.id,
                    group.status.as_str(),
                    group.successful_count,
                    group.required_count
                )),
            );
            (
                "chat/thread_group_terminal".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
            )
        }
        ThreadSupervisorKind::Objective => {
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(group.session_id.clone()),
            );
            payload.insert(
                "objective_id".to_string(),
                JsonValue::String(group.supervisor_id.clone()),
            );
            payload.insert(
                "correlation_id".to_string(),
                JsonValue::String(group.id.clone()),
            );
            (
                "runtime/thread_group_terminal".to_string(),
                "runtime_control".to_string(),
            )
        }
        ThreadSupervisorKind::Runtime => {
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(group.session_id.clone()),
            );
            payload.insert(
                "runtime_supervisor_id".to_string(),
                JsonValue::String(group.supervisor_id.clone()),
            );
            (
                "runtime/thread_group_terminal".to_string(),
                "runtime_control".to_string(),
            )
        }
        ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy => {
            return Err(format!(
                "Thread Group '{}' cannot be finalized by a {:?} supervisor",
                group.id, group.supervisor_kind
            ));
        }
    };
    let mut event =
        crate::event::Event::new(event_id, "Runtime".to_string(), event_type, topic, payload);
    // The barrier is a deterministic projection of the terminal Group. A
    // retried Kernel command must therefore reproduce the exact same immutable
    // Event, including its timestamp; the Reconciler never synthesizes a
    // missing barrier after the terminal transaction has committed.
    event.timestamp = group.satisfied_at.unwrap_or(group.updated_at);
    Ok(event)
}

pub fn stamp_thread_event_visibility(
    payload: &mut serde_json::Map<String, JsonValue>,
    thread: &ThreadRecord,
) {
    payload.insert(
        "thread_kind".to_string(),
        JsonValue::String(thread.kind.as_str().to_string()),
    );
    if thread.executor_kind == "plan_infer"
        || thread.supervision.supervisor_kind.returns_to_parent()
    {
        payload.insert(
            "model_output_visibility".to_string(),
            JsonValue::String("internal".to_string()),
        );
    }
}

/// Builds the immutable result fact for an operator/runtime cancellation.
///
/// The result fact itself never wakes a supervisor. The same transaction
/// which stores it must either settle the owning Thread Group or append the
/// direct supervisor barrier returned by `thread_terminal_barrier_event`.
pub fn thread_cancellation_event(
    thread: &ThreadRecord,
    reason: &str,
    actor: &str,
) -> crate::event::Event {
    let mut payload = serde_json::json!({
        "agent_id": thread.agent_id,
        "context_id": thread.context_id,
        "session_id": thread.session_id,
        "thread_id": thread.id,
        "root_turn_id": thread.root_turn_id,
        "thread_generation": thread.generation,
        "terminal_kind": ThreadLifecycle::Cancelled.as_str(),
        "disposition": "no_reply",
        "runtime_failure_kind": "thread_cancelled",
        "wake_policy": "none",
        "text": reason,
    })
    .as_object()
    .cloned()
    .unwrap_or_default();
    stamp_thread_event_visibility(&mut payload, thread);
    crate::event::Event::new(
        format!("thread_cancelled_{}_g{}", thread.id, thread.generation),
        actor.to_string(),
        "runtime_control".to_string(),
        "runtime/thread_cancelled".to_string(),
        payload,
    )
}

/// Builds the immutable operator correction that starts a new physical
/// generation of the same logical Thread.
///
/// Supersede is deliberately not a terminal Thread outcome. The old
/// generation is fenced and cancelled, while this Event becomes the first
/// durable mailbox input for the next generation. Keeping the logical Thread
/// identity preserves its Thread Group membership and Supervisor barrier.
pub fn thread_supersede_event(
    thread: &ThreadRecord,
    intent: &str,
    reason: &str,
    actor: &str,
) -> crate::event::Event {
    let mut payload = serde_json::json!({
        "agent_id": thread.agent_id,
        "context_id": thread.context_id,
        "session_id": thread.session_id,
        "thread_id": thread.id,
        "root_turn_id": thread.root_turn_id,
        "previous_generation": thread.generation,
        "thread_generation": thread.generation.saturating_add(1),
        "intent": intent,
        "reason": reason,
        "disposition": "continue",
        "wake_policy": "direct_thread",
        "text": format!(
            "The operator superseded the previous generation of this Thread. Stop the old plan and continue under this corrected intent:\n\n{intent}\n\nReason: {reason}"
        ),
    })
    .as_object()
    .cloned()
    .unwrap_or_default();
    stamp_thread_event_visibility(&mut payload, thread);
    crate::event::Event::new(
        format!(
            "thread_superseded_{}_r{}_g{}",
            thread.id, thread.revision, thread.generation
        ),
        actor.to_string(),
        "runtime_control".to_string(),
        "runtime/thread_superseded".to_string(),
        payload,
    )
}

pub fn validate_thread_supersede_event(
    thread: &ThreadRecord,
    event: &crate::event::Event,
) -> Result<(), String> {
    let required = |key: &str| {
        event
            .payload
            .get(key)
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| format!("Thread supersede Event is missing '{key}'"))
    };
    if event.topic != "runtime/thread_superseded"
        || event.event_type != "runtime_control"
        || required("context_id")? != thread.context_id
        || required("session_id")? != thread.session_id
        || required("thread_id")? != thread.id
        || required("root_turn_id")? != thread.root_turn_id
        || event
            .payload
            .get("previous_generation")
            .and_then(serde_json::Value::as_u64)
            != Some(thread.generation)
        || event
            .payload
            .get("thread_generation")
            .and_then(serde_json::Value::as_u64)
            != Some(thread.generation.saturating_add(1))
        || event
            .payload
            .get("intent")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|intent| intent.trim().is_empty())
    {
        return Err(format!(
            "Thread supersede Event '{}' is inconsistent with the fenced route of Thread '{}'",
            event.id, thread.id
        ));
    }
    Ok(())
}

/// Builds the one direct supervisor wake for a terminal Thread which is not
/// joined by a Thread Group.
pub fn thread_terminal_barrier_event(
    thread: &ThreadRecord,
    outcome: &ThreadOutcomeRecord,
    parent: Option<&ThreadRecord>,
) -> Result<Option<crate::event::Event>, String> {
    let mut payload = serde_json::Map::new();
    payload.insert(
        "context_id".to_string(),
        JsonValue::String(thread.context_id.clone()),
    );
    payload.insert(
        "thread_id".to_string(),
        JsonValue::String(thread.id.clone()),
    );
    payload.insert(
        "thread_generation".to_string(),
        JsonValue::from(outcome.thread_generation),
    );
    payload.insert(
        "outcome_id".to_string(),
        JsonValue::String(outcome.id.clone()),
    );
    payload.insert(
        "terminal_kind".to_string(),
        JsonValue::String(outcome.terminal_kind.as_str().to_string()),
    );
    payload.insert(
        "wake_policy".to_string(),
        JsonValue::String("direct_signal".to_string()),
    );
    payload.insert(
        "terminal_summary".to_string(),
        serde_json::json!({
            "thread_id": thread.id,
            "outcome_id": outcome.id,
            "terminal_kind": outcome.terminal_kind.as_str(),
            "summary": outcome.summary,
            "artifact_refs": outcome.artifact_refs,
            "evidence_refs": outcome.evidence_refs,
            "check_results": outcome.check_results,
            "unresolved_failures": outcome.unresolved_failures,
        }),
    );
    let (topic, event_type) = match thread.supervision.supervisor_kind {
        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
            let parent = parent.ok_or_else(|| {
                format!(
                    "attached Thread '{}' is missing its parent Thread projection",
                    thread.id
                )
            })?;
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(parent.session_id.clone()),
            );
            payload.insert(
                "thread_id".to_string(),
                JsonValue::String(parent.id.clone()),
            );
            payload.insert(
                "root_turn_id".to_string(),
                JsonValue::String(parent.root_turn_id.clone()),
            );
            stamp_thread_event_visibility(&mut payload, parent);
            payload.insert(
                "tool_name".to_string(),
                JsonValue::String("thread".to_string()),
            );
            stamp_thread_event_visibility(&mut payload, parent);
            payload.insert(
                "tool_status".to_string(),
                JsonValue::String("error".to_string()),
            );
            payload.insert(
                "text".to_string(),
                JsonValue::String(format!(
                    "Thread '{}' is terminal: {}",
                    thread.id,
                    outcome.terminal_kind.as_str()
                )),
            );
            (
                "chat/thread_terminal".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
            )
        }
        ThreadSupervisorKind::Objective => {
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(thread.session_id.clone()),
            );
            payload.insert(
                "objective_id".to_string(),
                JsonValue::String(thread.supervision.supervisor_id.clone().ok_or_else(|| {
                    format!("durable Thread '{}' is missing its Objective", thread.id)
                })?),
            );
            (
                "runtime/thread_terminal".to_string(),
                "runtime_control".to_string(),
            )
        }
        ThreadSupervisorKind::Runtime => {
            payload.insert(
                "session_id".to_string(),
                JsonValue::String(thread.session_id.clone()),
            );
            payload.insert(
                "runtime_supervisor_id".to_string(),
                JsonValue::String(thread.supervision.supervisor_id.clone().ok_or_else(|| {
                    format!("Runtime Thread '{}' is missing its supervisor", thread.id)
                })?),
            );
            (
                "runtime/thread_terminal".to_string(),
                "runtime_control".to_string(),
            )
        }
        ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy => return Ok(None),
    };
    Ok(Some(crate::event::Event::new(
        format!(
            "thread_terminal_{}_g{}",
            thread.id, outcome.thread_generation
        ),
        "Runtime".to_string(),
        event_type,
        topic,
        payload,
    )))
}

/// Durable authorization state for one exact Execution Job capability request.
/// Pending human approval has no Runtime timeout and survives process restart.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    PendingAuto,
    PendingHuman,
    Allowed,
    Denied,
    Cancelled,
}

impl ApprovalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PendingAuto => "pending_auto",
            Self::PendingHuman => "pending_human",
            Self::Allowed => "allowed",
            Self::Denied => "denied",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_pending(self) -> bool {
        matches!(self, Self::PendingAuto | Self::PendingHuman)
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Denied | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum ApprovalResolution {
    Allow {
        rationale: String,
        #[serde(default)]
        risk_tags: Vec<String>,
    },
    Deny {
        rationale: String,
        #[serde(default)]
        risk_tags: Vec<String>,
    },
}

impl ApprovalResolution {
    pub fn status(&self) -> ApprovalStatus {
        match self {
            Self::Allow { .. } => ApprovalStatus::Allowed,
            Self::Deny { .. } => ApprovalStatus::Denied,
        }
    }

    pub fn rationale(&self) -> &str {
        match self {
            Self::Allow { rationale, .. } | Self::Deny { rationale, .. } => rationale,
        }
    }

    pub fn risk_tags(&self) -> &[String] {
        match self {
            Self::Allow { risk_tags, .. } | Self::Deny { risk_tags, .. } => risk_tags,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApprovalRecord {
    pub id: String,
    pub revision: u64,
    pub job_id: String,
    pub request_digest: String,
    pub policy_digest: String,
    pub action: serde_json::Value,
    pub requested: serde_json::Value,
    pub justification: String,
    pub status: ApprovalStatus,
    pub rationale: Option<String>,
    pub risk_tags: Vec<String>,
    /// Stable one-use capability identity. `ExecutionApprovalStore` consumes
    /// it atomically with Job claim.
    pub grant_id: Option<String>,
    pub grant_consumed_at: Option<DateTime<Utc>>,
    pub consumed_by_claim_token: Option<String>,
    pub cancel_reason: Option<String>,
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
    pub cancelled_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewApprovalRequest {
    pub id: String,
    pub job_id: String,
    pub request_digest: String,
    pub policy_digest: String,
    pub action: serde_json::Value,
    pub requested: serde_json::Value,
    pub justification: String,
    /// Only a pending status is accepted when the authority is first created.
    pub pending_status: ApprovalStatus,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityLeaseStatus {
    Active,
    Revoked,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityLeaseScope {
    Thread,
    Objective,
    Session,
    Principal,
}

impl CapabilityLeaseScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Thread => "thread",
            Self::Objective => "objective",
            Self::Session => "session",
            Self::Principal => "principal",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "thread" => Some(Self::Thread),
            "objective" => Some(Self::Objective),
            "session" => Some(Self::Session),
            "principal" => Some(Self::Principal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrincipalPolicyRecord {
    pub agent_id: String,
    pub principal_id: String,
    pub permission_mode: Option<crate::permission::PermissionMode>,
    pub sandbox_mode: Option<crate::permission::SandboxMode>,
    pub revision: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrincipalPolicyUpdate {
    /// `None` leaves the stored column unchanged, `Some(None)` clears it to
    /// inherit startup defaults, and `Some(Some(mode))` stores `mode` while
    /// clearing `sandbox_mode`.
    pub permission_mode: Option<Option<crate::permission::PermissionMode>>,
    /// Legacy sandbox override: `None` leaves unchanged, `Some(None)` clears,
    /// and `Some(Some(mode))` stores `mode` while clearing `permission_mode`.
    pub sandbox_mode: Option<Option<crate::permission::SandboxMode>>,
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum PrincipalPolicyMutation {
    Updated(PrincipalPolicyRecord),
    Conflict {
        current: Option<PrincipalPolicyRecord>,
    },
}

impl CapabilityLeaseStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Revoked => "revoked",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "active" => Some(Self::Active),
            "revoked" => Some(Self::Revoked),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CapabilityLeaseRecord {
    pub id: String,
    pub revision: u64,
    pub principal_id: String,
    pub agent_id: String,
    pub scope: CapabilityLeaseScope,
    pub session_id: String,
    /// Origin Thread retained for audit. Thread-scoped rules match this exact
    /// value; Session-scoped rules match `session_id` instead.
    pub thread_id: String,
    /// Stable scheduler identity selected by `scope`: Thread ID, Objective
    /// ID, or Session ID. Origin Thread/Session remain separately available
    /// for audit and cascading cleanup.
    pub scope_id: String,
    pub target_id: String,
    pub capabilities: Vec<String>,
    pub requested: serde_json::Value,
    pub policy_digest: String,
    pub status: CapabilityLeaseStatus,
    pub issued_by_approval_id: Option<String>,
    pub issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub revoke_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewCapabilityLease {
    pub id: String,
    pub principal_id: String,
    pub agent_id: String,
    pub scope: CapabilityLeaseScope,
    pub session_id: String,
    pub thread_id: String,
    pub scope_id: String,
    pub target_id: String,
    pub capabilities: Vec<String>,
    pub requested: serde_json::Value,
    pub policy_digest: String,
    pub issued_by_approval_id: Option<String>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct CapabilityLeaseRestriction {
    pub requested: serde_json::Value,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct CapabilityLeaseFilter {
    pub principal_id: Option<String>,
    pub agent_id: Option<String>,
    pub scope: Option<CapabilityLeaseScope>,
    pub session_id: Option<String>,
    pub thread_id: Option<String>,
    pub scope_id: Option<String>,
    pub target_id: Option<String>,
    /// Require an exact capability element rather than scanning unrelated
    /// leases in the same execution scope.
    pub capability: Option<String>,
    pub active_at: Option<DateTime<Utc>>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum CapabilityLeaseMutation {
    Created(CapabilityLeaseRecord),
    Existing(CapabilityLeaseRecord),
    Updated(CapabilityLeaseRecord),
    Conflict { current: CapabilityLeaseRecord },
    NotFound,
}

#[derive(Debug, Clone, Default)]
pub struct ApprovalFilter {
    pub job_id: Option<String>,
    pub status: Option<ApprovalStatus>,
    pub pending_only: bool,
    pub limit: Option<usize>,
}

/// Public approval decisions must be fenced to both the immutable initiating
/// Principal and the Session's current participation, inside the commit.
#[derive(Debug, Clone)]
pub struct ApprovalDecisionAuthority {
    pub principal_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ApprovalMutation {
    Created(ApprovalRecord),
    Updated(ApprovalRecord),
    /// Exact idempotent replay of an already persisted request or decision.
    Existing(ApprovalRecord),
    Conflict {
        current: ApprovalRecord,
        reason: String,
    },
    Rejected {
        current: ApprovalRecord,
        reason: String,
    },
    NotFound,
}

/// Result of atomically committing an Approval authority transition and its
/// immutable audit Event. `event_created` is true both for a new transition
/// and when an exact replay repairs an Event that was missing from data
/// written by an older Runtime.
#[derive(Debug, Clone)]
pub struct ApprovalAuditCommit {
    pub mutation: ApprovalMutation,
    pub event_created: bool,
    /// Exact immutable Event projection committed in the same transaction.
    /// Callers must dispatch this value rather than reconstructing it from a
    /// later, potentially changed authority read.
    pub event: Option<crate::event::Event>,
}

/// Result of a transaction which crosses the Execution Job and Approval
/// authorities. Returning both records keeps callers from making a second,
/// racy read before deciding what to do next.
#[derive(Debug, Clone, PartialEq)]
pub enum ExecutionApprovalMutation {
    Created {
        job: ExecutionJobRecord,
        approval: ApprovalRecord,
    },
    Updated {
        job: ExecutionJobRecord,
        approval: ApprovalRecord,
    },
    /// Exact replay of a transaction which was already committed.
    Existing {
        job: ExecutionJobRecord,
        approval: ApprovalRecord,
    },
    Conflict {
        job: Option<ExecutionJobRecord>,
        approval: Option<ApprovalRecord>,
        reason: String,
    },
    Rejected {
        job: Option<ExecutionJobRecord>,
        approval: Option<ApprovalRecord>,
        reason: String,
    },
    NotFound,
}
