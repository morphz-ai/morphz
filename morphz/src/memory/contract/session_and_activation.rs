use super::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use sha2::Digest;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Active,
    Archived,
}

#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum SessionAttentionState {
    #[default]
    Active,
    Retired,
}

impl SessionAttentionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Retired => "retired",
        }
    }
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Archived => "archived",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
pub struct SessionRecord {
    pub id: String,
    pub agent_id: String,
    /// Immutable attachment to the Cognitive Context that owns the shared Mind.
    pub context_id: String,
    pub parent_session_id: Option<String>,
    pub title: String,
    pub status: SessionStatus,
    /// Optional model route selected for future Evaluations in this Session.
    /// `None` inherits the Runtime primary model at Evaluation binding time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
    /// Optional reasoning-effort override selected for future Evaluations in
    /// this Session. `None` inherits the Runtime/service default. The value is
    /// validated at the Runtime boundary before it reaches persistent state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// Optional complete permission preset selected for this Session. `None`
    /// inherits the Runtime startup Profile. The preset is consulted before
    /// each subsequently-started tool operation, including work started by an
    /// already-running Evaluation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<crate::permission::PermissionMode>,
    /// Optional Sandbox override selected for this Session. `None` inherits
    /// the Runtime startup Profile. This legacy field remains readable for
    /// older clients; new control surfaces persist `permission_mode` instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_mode: Option<crate::permission::SandboxMode>,
    /// Optional physical destination selected for subsequently-created
    /// Dialogue Threads in this Session. `None` inherits the Runtime-local
    /// default when that capability is enabled. A concrete Target is resolved
    /// and frozen at message ingress; changing this field never migrates work
    /// which has already started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target_id: Option<String>,
    /// Whether this Session's conversation history may enter another
    /// Session's automatic Context working set. The current Session always
    /// sees its own history; shared Mind and explicit Recall remain
    /// Context-scoped.
    #[serde(default)]
    pub context_sharing: SessionContextSharing,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_activity_at: DateTime<Utc>,
    /// Attention belongs to the active Context mount, not to the IO lifecycle.
    #[serde(default)]
    pub attention_state: SessionAttentionState,
    #[serde(default)]
    pub attention_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_changed_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_event_id: Option<String>,
}

#[derive(
    Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum SessionContextSharing {
    #[default]
    Shared,
    Isolated,
}

impl SessionContextSharing {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Isolated => "isolated",
        }
    }
}

/// Runtime-authoritative identity. A Principal is stable across Sessions and
/// is never inferred from message text or an LLM-generated Frame.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
pub struct PrincipalRecord {
    pub id: String,
    pub provider_id: String,
    pub assurance: String,
    pub display_name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// A bounded row in the operator-facing Principal directory.
///
/// The directory is deliberately a search API rather than a complete list:
/// a public Runtime may contain millions of Principals, while an operator only
/// needs enough identity and activity metadata to choose an observation scope.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrincipalDirectoryEntry {
    pub principal: PrincipalRecord,
    pub session_count: u64,
    pub active_session_count: u64,
    pub context_count: u64,
    pub last_activity_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrincipalDirectoryPage {
    pub entries: Vec<PrincipalDirectoryEntry>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewPrincipal {
    pub id: String,
    pub provider_id: String,
    pub assurance: String,
    pub display_name: Option<String>,
}

/// Participation is orthogonal to the Agent -> Context -> Session ownership
/// hierarchy. One Principal may participate in several Sessions and one
/// Session may eventually contain several Principals (for example a group
/// conversation). The exact sender still belongs to each immutable message
/// Event rather than to this directory record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionPrincipalBinding {
    pub session_id: String,
    pub principal_id: String,
    pub bound_at: DateTime<Utc>,
    pub unbound_at: Option<DateTime<Utc>>,
}

/// Aggregate Session directory metadata used by bounded Runtime overview
/// projections.  Counts remain separate from the displayed Session window so
/// an operator can see that more Sessions exist without loading them all.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextSessionCount {
    pub context_id: String,
    pub active_sessions: u64,
    pub total_sessions: u64,
    pub last_activity_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionMountKind {
    ExistingContext,
    NewBlankContext,
    NewContextFromMind,
    DelegationProjection,
}

impl SessionMountKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ExistingContext => "existing_context",
            Self::NewBlankContext => "new_blank_context",
            Self::NewContextFromMind => "new_context_from_mind",
            Self::DelegationProjection => "delegation_projection",
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewSession {
    pub id: String,
    pub agent_id: String,
    pub context_id: String,
    pub parent_session_id: Option<String>,
    pub title: String,
    pub mount_kind: SessionMountKind,
}

/// Initial Session defaults, committed with its first Principal binding.
/// These are not per-Thread overrides or an instruction to update an existing
/// Session when a creation receipt is retried.
#[derive(
    Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq, schemars::JsonSchema,
)]
#[serde(deny_unknown_fields)]
pub struct InitialSessionEvaluation {
    pub model_alias: Option<String>,
    pub reasoning_effort: Option<crate::llm::ReasoningEffort>,
}

/// Initial Session policy and evaluation defaults committed atomically
/// with the Session's first Principal binding. Never updates an existing
/// Session on duplicate ID.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InitialSessionOptions {
    pub evaluation: InitialSessionEvaluation,
    pub context_sharing: SessionContextSharing,
}

#[derive(Debug, Clone, Default)]
pub struct SessionUpdate {
    pub title: Option<String>,
    pub status: Option<SessionStatus>,
    /// `None` leaves the binding unchanged. `Some(None)` restores Runtime
    /// inheritance; `Some(Some(alias))` selects a concrete enabled route.
    pub model_alias: Option<Option<String>>,
    /// `None` leaves the override unchanged. `Some(None)` restores service
    /// inheritance; `Some(Some(level))` freezes a Session-specific level.
    pub reasoning_effort: Option<Option<String>>,
    /// `None` leaves the preset unchanged. `Some(None)` restores Runtime
    /// inheritance; `Some(Some(mode))` selects a complete Session permission
    /// preset. `Custom` is not valid without a full custom policy and is
    /// rejected at the Runtime boundary.
    pub permission_mode: Option<Option<crate::permission::PermissionMode>>,
    /// `None` leaves the policy unchanged. `Some(None)` restores Runtime
    /// inheritance; `Some(Some(mode))` persists a Session-specific Sandbox.
    pub sandbox_mode: Option<Option<crate::permission::SandboxMode>>,
    /// `None` leaves the destination unchanged. `Some(None)` restores Runtime
    /// inheritance; `Some(Some(id))` selects one exact Execution Target for
    /// future Dialogue Threads without redirecting already-running work.
    pub default_target_id: Option<Option<String>>,
    /// An automatic default must preserve a selection made concurrently.
    pub default_target_if_unset: bool,
    /// `None` leaves the sharing policy unchanged. `Some(sharing)` updates
    /// whether this Session's conversation history participates in sibling
    /// Sessions' automatic Context working sets.
    pub context_sharing: Option<SessionContextSharing>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionAttentionUpdate {
    pub session_id: String,
    pub context_id: String,
    pub expected_revision: u64,
    pub state: SessionAttentionState,
    pub reason: Option<String>,
    pub changed_at: DateTime<Utc>,
    pub event_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadActivationStatus {
    Queued,
    Running,
    Succeeded,
    Cancelled,
    Failed,
}

impl ThreadActivationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Cancelled | Self::Failed)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadActivationRecord {
    pub id: String,
    pub revision: u64,
    /// Fences this physical Evaluation against restarts of the same logical
    /// Thread. A restarted DialogueTurn keeps its causal root but increments
    /// the Thread generation; outcomes from older generations are ignored.
    pub generation: u64,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub trigger_event_id: String,
    pub trigger_sequence: u64,
    pub trigger_kind: String,
    pub parent_activation_id: Option<String>,
    pub root_turn_id: String,
    pub context_snapshot_version: Option<u64>,
    /// Logical model route used to compile the Evaluation's initial Context
    /// Projection. Each physical request may use newer mutable Session policy;
    /// its exact binding is recorded in the corresponding Model Attempt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
    /// Initial reasoning-policy snapshot for the Evaluation. Physical requests
    /// resolve current Session policy and persist their effective value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub status: ThreadActivationStatus,
    pub claimed_by: Option<String>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    /// The DialogueTurn has finished its conversational decision and handed
    /// physical work to the execution layer. The Activation may remain
    /// running, but it no longer serializes later DialogueTurns in the same
    /// Session. Persisting this boundary makes the queue crash-safe and keeps
    /// Thread kind/supervision immutable.
    pub dialogue_lane_released_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewThreadActivation {
    pub id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub trigger_event_id: String,
    pub trigger_sequence: u64,
    pub trigger_kind: String,
    pub parent_activation_id: Option<String>,
    pub root_turn_id: String,
}

/// Strictly validates the durable causal graph of one Plan-owned infer
/// Evaluation. The two optional parent columns are the only fields allowed to
/// be absent for rows written before direct Signals carried explicit parent
/// routes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_plan_evaluation_activation_route(
    plan: &PlanExecutionRecord,
    event: &crate::event::Event,
    child_thread: &ThreadRecord,
    signal: &ThreadSignalRecord,
    activation: &ThreadActivationRecord,
    parent_thread: &ThreadRecord,
    parent_activation: &ThreadActivationRecord,
    child_outcome: Option<&ThreadOutcomeRecord>,
) -> Result<(), String> {
    let payload_string = |key: &str| event.payload.get(key).and_then(JsonValue::as_str);
    let event_sequence = event
        .sequence
        .ok_or_else(|| format!("infer Event '{}' is missing a durable sequence", event.id))?;
    let expected_activation_id = stable_thread_activation_id(&event.id);
    let expected_signal_id = stable_thread_signal_id(&event.id);
    let expected_thread_id = stable_thread_id(&event.id);
    let expected_parent = Some(plan.activation_id.as_str());

    if plan.status != PlanExecutionStatus::Waiting
        || plan.pending_kind != Some(PlanExecutionWaitKind::Evaluation)
        || plan.pending_id.as_deref() != Some(activation.id.as_str())
        || activation.id != expected_activation_id
        || event.event_type != crate::event::TYPE_INFER_REQUEST
        || event.topic != "chat/infer_request"
        || payload_string("plan_execution_id") != Some(plan.id.as_str())
        || payload_string("agent_id") != Some(plan.agent_id.as_str())
        || payload_string("context_id") != Some(plan.context_id.as_str())
        || payload_string("session_id") != Some(plan.session_id.as_str())
        || payload_string("root_turn_id") != Some(event.id.as_str())
        || payload_string("parent_activation_id") != expected_parent
        || payload_string("principal_id") != plan.initiating_principal_id.as_deref()
    {
        return Err(
            "PlanExecution route is inconsistent with deterministic infer Event".to_string(),
        );
    }

    if child_thread.id != expected_thread_id
        || child_thread.agent_id != plan.agent_id
        || child_thread.context_id != plan.context_id
        || child_thread.session_id != plan.session_id
        || child_thread.initiating_principal_id != plan.initiating_principal_id
        || child_thread.root_turn_id != event.id
        || child_thread.kind != ThreadKind::Execution
        || child_thread.executor_kind != "plan_infer"
        || child_thread.executor_id.as_deref() != Some(plan.id.as_str())
    {
        return Err(
            "PlanExecution route is inconsistent with deterministic infer Thread".to_string(),
        );
    }

    // Cancellation advances the live generation to revoke execution. Refilling
    // a parent is historical result consumption, not execution admission. Only
    // the exact durable cancellation Outcome can witness that closed generation.
    // Live admission callers pass no Outcome and retain the strict current fence.
    let child_generation = if child_thread.lifecycle == ThreadLifecycle::Cancelled {
        let outcome = child_outcome
            .ok_or("Cancelled infer Thread is missing its durable cancellation Outcome")?;
        if !activation.status.is_terminal()
            || outcome.thread_id != child_thread.id
            || outcome.root_turn_id != child_thread.root_turn_id
            || outcome.session_id != child_thread.session_id
            || outcome.terminal_kind != ThreadLifecycle::Cancelled
            || child_thread.result_event_id.as_deref() != Some(outcome.result_event_id.as_str())
            || outcome.thread_generation != activation.generation
            || outcome.thread_generation.checked_add(1) != Some(child_thread.generation)
        {
            return Err(
                "Cancelled infer Thread has an inconsistent cancellation Outcome".to_string(),
            );
        }
        outcome.thread_generation
    } else {
        child_thread.generation
    };

    if signal.id != expected_signal_id
        || signal.thread_id != child_thread.id
        || signal.thread_generation != child_generation
        || signal.event_id != event.id
        || signal.principal_id != plan.initiating_principal_id
        || signal.sequence != event_sequence
        || signal.kind != event.topic
        || signal
            .parent_activation_id
            .as_deref()
            .is_some_and(|parent| Some(parent) != expected_parent)
    {
        return Err(
            "PlanExecution route is inconsistent with deterministic infer Signal".to_string(),
        );
    }

    if activation.agent_id != plan.agent_id
        || activation.context_id != plan.context_id
        || activation.session_id != plan.session_id
        || activation.initiating_principal_id != plan.initiating_principal_id
        || activation.trigger_event_id != event.id
        || activation.trigger_sequence != event_sequence
        || activation.trigger_kind != event.topic
        || activation.root_turn_id != child_thread.root_turn_id
        || activation.generation != child_generation
        || activation
            .parent_activation_id
            .as_deref()
            .is_some_and(|parent| Some(parent) != expected_parent)
    {
        return Err(
            "PlanExecution route is inconsistent with deterministic infer Activation".to_string(),
        );
    }

    if parent_thread.id != plan.thread_id
        || parent_thread.agent_id != plan.agent_id
        || parent_thread.context_id != plan.context_id
        || parent_thread.session_id != plan.session_id
        || parent_thread.initiating_principal_id != plan.initiating_principal_id
        || parent_activation.id != plan.activation_id
        || parent_activation.agent_id != plan.agent_id
        || parent_activation.context_id != plan.context_id
        || parent_activation.session_id != plan.session_id
        || parent_activation.initiating_principal_id != plan.initiating_principal_id
        || parent_activation.root_turn_id != parent_thread.root_turn_id
        || parent_activation.generation != parent_thread.generation
    {
        return Err(
            "PlanExecution route is inconsistent with the existing parent Activation".to_string(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadActivationMutation {
    Updated(ThreadActivationRecord),
    Conflict { current: ThreadActivationRecord },
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActivationOutcomeCommit {
    /// Human input won the same transactional boundary as terminal commit.
    /// Keep the Thread open so the pending Signal can be evaluated next.
    DeferredByDirectedInput,
    /// A result arrived while the owner was evaluating. Do not expose the
    /// obsolete terminal draft as progress or start a competing callback.
    DeferredByDelegationReturn,
    Committed {
        /// Persisted Events whose authoritative Thread Signals were created in
        /// the same transaction. The Runtime only has to notify the live
        /// executor; it must not infer or materialize another route.
        ready_signal_event_ids: Vec<String>,
        /// Durable control-plane Events whose projection transition completed
        /// in the same transaction. They do not route through a Thread Signal,
        /// but their process-local supervisors still need an idempotent wake
        /// notification after the commit point.
        ready_supervisor_event_ids: Vec<String>,
    },
    /// The physical Activation reached a durable Provider-recovery boundary,
    /// but its logical Thread remains open. The same transaction appends the
    /// nonterminal notice, acknowledges the claimed Signal batch and registers
    /// one required Thread -> Resource dependency.
    Suspended {
        dependency_id: String,
    },
    Existing {
        event_id: String,
    },
    /// The Evaluation tried to publish a terminal reply while it still owns
    /// required attached work. The reply is not appended as a Thread outcome;
    /// the durable Thread Group barrier will wake a successor Activation once
    /// the children have reached terminal states.
    DeferredByOpenThreadGroups {
        group_ids: Vec<String>,
    },
    StaleGeneration,
    /// The physical Activation was already cancelled or otherwise reached a
    /// terminal state before it claimed an outcome. This durably fences an
    /// expired Objective Evaluation from its replacement.
    StaleActivation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompletionContractEvaluation {
    pub passed: bool,
    pub check_results: JsonValue,
    pub unresolved_failures: Vec<String>,
}

/// Applies the Runtime-owned, deterministic part of a Thread completion
/// contract. Domain or semantic checks remain Harness/Supervisor work; their
/// reported results are preserved under `reported`.
pub fn evaluate_thread_completion_contract(
    contract: &JsonValue,
    terminal_kind: ThreadLifecycle,
    summary: Option<&str>,
    artifact_refs: &[JsonValue],
    evidence_refs: &[JsonValue],
    reported_checks: &JsonValue,
    reported_failures: &[JsonValue],
) -> CompletionContractEvaluation {
    let object = contract.as_object();
    let allow_unresolved = object
        .and_then(|value| value.get("allow_unresolved_failures"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let require_summary = object
        .and_then(|value| value.get("require_summary"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let min_artifacts = object
        .and_then(|value| value.get("min_artifacts"))
        .and_then(JsonValue::as_u64)
        .unwrap_or_else(|| {
            u64::from(
                object
                    .and_then(|value| value.get("require_artifacts"))
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
            )
        });
    let min_evidence = object
        .and_then(|value| value.get("min_evidence"))
        .and_then(JsonValue::as_u64)
        .unwrap_or_else(|| {
            u64::from(
                object
                    .and_then(|value| value.get("require_evidence"))
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
            )
        });
    let mut failures = reported_failures
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| value.to_string())
        })
        .collect::<Vec<_>>();
    let terminal_passed = terminal_kind == ThreadLifecycle::Completed;
    if !terminal_passed {
        failures.push(format!("thread_terminal_kind={}", terminal_kind.as_str()));
    }
    let summary_passed = !require_summary || summary.is_some_and(|value| !value.trim().is_empty());
    if !summary_passed {
        failures.push("completion_contract:summary_required".to_string());
    }
    let artifacts_passed = artifact_refs.len() as u64 >= min_artifacts;
    if !artifacts_passed {
        failures.push(format!(
            "completion_contract:artifacts={}<{}",
            artifact_refs.len(),
            min_artifacts
        ));
    }
    let evidence_passed = evidence_refs.len() as u64 >= min_evidence;
    if !evidence_passed {
        failures.push(format!(
            "completion_contract:evidence={}<{}",
            evidence_refs.len(),
            min_evidence
        ));
    }
    let required_checks = object
        .and_then(|value| value.get("required_checks"))
        .and_then(JsonValue::as_array)
        .cloned()
        .unwrap_or_default();
    let mut missing_checks = Vec::new();
    for name in required_checks.iter().filter_map(JsonValue::as_str) {
        let passed = reported_checks
            .get(name)
            .is_some_and(completion_check_value_passed);
        if !passed {
            missing_checks.push(name.to_string());
            failures.push(format!("completion_contract:check_failed:{name}"));
        }
    }
    failures.sort();
    failures.dedup();
    let unresolved_passed = allow_unresolved || failures.is_empty();
    let passed = terminal_passed
        && summary_passed
        && artifacts_passed
        && evidence_passed
        && missing_checks.is_empty()
        && unresolved_passed;
    CompletionContractEvaluation {
        passed,
        check_results: serde_json::json!({
            "reported": reported_checks,
            "runtime": {
                "passed": passed,
                "terminal": terminal_passed,
                "summary": summary_passed,
                "artifacts": {
                    "actual": artifact_refs.len(),
                    "minimum": min_artifacts,
                    "passed": artifacts_passed,
                },
                "evidence": {
                    "actual": evidence_refs.len(),
                    "minimum": min_evidence,
                    "passed": evidence_passed,
                },
                "required_checks": required_checks,
                "missing_checks": missing_checks,
                "allow_unresolved_failures": allow_unresolved,
            }
        }),
        unresolved_failures: failures,
    }
}

fn completion_check_value_passed(value: &JsonValue) -> bool {
    value.as_bool().unwrap_or_else(|| {
        value
            .get("passed")
            .and_then(JsonValue::as_bool)
            .or_else(|| {
                value
                    .get("status")
                    .and_then(JsonValue::as_str)
                    .map(|status| matches!(status, "passed" | "success" | "satisfied"))
            })
            .unwrap_or(false)
    })
}

#[derive(Debug, Clone)]
pub struct DialogueTurnRetryRequest {
    pub expected_thread_revision: u64,
    pub expected_result_event_id: String,
    /// Optional physical route adopted by the next generation. This is only
    /// valid when the authoritative result is the recoverable
    /// `execution_target_required` preflight failure and no physical action
    /// started. The Store validates that boundary and changes the route in the
    /// same transaction that advances the Thread generation.
    pub recovery_target_id: Option<String>,
    pub event: crate::event::Event,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialogueTurnRetryMutation {
    Accepted {
        thread_id: String,
        generation: u64,
    },
    Existing {
        thread_id: String,
        generation: u64,
    },
    Conflict {
        current: ThreadRecord,
    },
    Rejected {
        current: ThreadRecord,
        reason: String,
    },
    NotFound,
}

/// Fenced commit result for one persistent Delivery Timer generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryFlushCommit {
    Committed,
    Existing { event_id: String },
    Stale,
    Empty,
}

/// Per-message scheduling policy for an ordinary DialogueTurn.
///
/// The configured default is resolved at ingress. Persisted Events therefore
/// always carry one of these explicit modes and remain replayable even if the
/// process configuration changes later.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageDispatchMode {
    /// Replace a still-thinking DialogueTurn, including one suspended at a
    /// durable Provider-recovery boundary. Once the preceding turn has crossed
    /// into physical Execution, the new turn proceeds concurrently.
    Interrupt,
    /// Start an independent DialogueTurn without acquiring the Session's
    /// ordinary serial dialogue lane.
    Parallel,
    /// Start an independent DialogueTurn only after the immediately preceding
    /// user turn has reached a terminal, user-visible delivery state.
    FollowUp,
}

impl MessageDispatchMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interrupt => "interrupt",
            Self::Parallel => "parallel",
            Self::FollowUp => "follow_up",
        }
    }
}

/// Durable mailbox fact addressed to one causal Thread. The immutable Event
/// remains the physical/audit fact; this record owns only scheduler delivery
/// and consumption state.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSignalStatus {
    Pending,
    Claimed,
    Acknowledged,
}

impl ThreadSignalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Claimed => "claimed",
            Self::Acknowledged => "acknowledged",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadSignalRecord {
    pub id: String,
    pub thread_id: String,
    /// Fences this mailbox fact to the exact logical Thread generation that
    /// existed when the causative Kernel transaction committed it.
    pub thread_generation: u64,
    pub event_id: String,
    pub principal_id: Option<String>,
    pub sequence: u64,
    pub kind: String,
    pub parent_activation_id: Option<String>,
    pub status: ThreadSignalStatus,
    pub created_at: DateTime<Utc>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub acknowledged_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewThreadSignal {
    pub id: String,
    pub thread_id: String,
    pub thread_generation: u64,
    pub event_id: String,
    pub principal_id: Option<String>,
    pub sequence: u64,
    pub kind: String,
    pub parent_activation_id: Option<String>,
}

/// Result of one durable Signal-batch claim together with the physical Store
/// path that produced it. The path is diagnostic metadata only; scheduler
/// correctness remains entirely represented by the authoritative Activation.
#[derive(Debug, Clone)]
pub struct ThreadSignalBatchClaim {
    pub activation: Option<ThreadActivationRecord>,
    pub execution_path: String,
    /// True only when the Store proved that this claim created a brand-new
    /// DialogueTurn Activation from exactly one fresh user-message Signal.
    /// Callers may use this proof to skip recovery-only reads; it is never a
    /// substitute for the durable Activation itself.
    pub fresh_activation: bool,
}

/// Stable scheduler identity for the one mailbox Signal caused by an
/// immutable Event.  Every backend and recovery path uses this helper so an
/// idempotent replay cannot invent a second Signal identity.
pub fn stable_thread_signal_id(event_id: &str) -> String {
    let digest = sha2::Sha256::digest(event_id.as_bytes());
    let id = format!("signal_{digest:x}");
    id[..31].to_string()
}

/// Stable scheduler identity for the physical Activation caused by one
/// immutable trigger Event. Keeping the derivation in the Store contract lets
/// recovery validate legacy rows without depending on process-local router
/// state.
pub(crate) fn stable_thread_activation_id(event_id: &str) -> String {
    let digest = sha2::Sha256::digest(event_id.as_bytes());
    let id = format!("work_{digest:x}");
    id[..29].to_string()
}

/// Stable scheduler identity for the logical Thread rooted at one immutable
/// persisted Event fact.  Ingress, recovery and the Orchestrator must derive the same
/// identity so a crash between durable commit and in-process dispatch cannot
/// create a second Thread.
pub fn stable_thread_id(root_turn_id: &str) -> String {
    let digest = sha2::Sha256::digest(root_turn_id.as_bytes());
    let id = format!("thread_{digest:x}");
    id[..31].to_string()
}

/// Stable causal root for the primary Execution Thread supervised by one
/// Objective generation. Individual Evaluations are represented by immutable
/// Signals and finite Activations on this Thread; they must not invent a new
/// logical Thread on every continuation.
pub fn objective_primary_execution_root_id(
    objective_id: &str,
    objective_generation: u64,
) -> String {
    // The persisted causal root is intentionally stable across the semantic
    // correction from Objective Thread to primary Execution Thread. Changing
    // it would fork every active Objective into a second physical lane.
    format!(
        "objective_thread_{objective_id}_g{}",
        objective_generation.max(1)
    )
}

/// Maximum number of consecutive immutable Signals folded into one physical
/// model Activation.  This is a scheduler contract shared by ingress and
/// activation claiming, not an Orchestrator-local tuning knob.
pub const DEFAULT_THREAD_SIGNAL_BATCH_LIMIT: usize = 32;

/// Physical timer classes understood by the Runtime scheduler. The timer only
/// owns when an owner should be revisited; semantic completion remains owned by
/// the corresponding Schedule, Objective, Activation, or Execution Job.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTimerKind {
    Schedule,
    ObjectiveWait,
    ObjectiveLease,
    BackgroundWake,
    /// Bounded fallback wake for `no_reply(mode=wait)`. Physical events may
    /// wake the Thread earlier; this timer makes an unbounded silent block
    /// unrepresentable even when the awaited resource never settles.
    ThreadWait,
    ActivationLease,
    DeliveryFlush,
}

impl RuntimeTimerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Schedule => "schedule",
            Self::ObjectiveWait => "objective_wait",
            Self::ObjectiveLease => "objective_lease",
            Self::BackgroundWake => "background_wake",
            Self::ThreadWait => "thread_wait",
            Self::ActivationLease => "activation_lease",
            Self::DeliveryFlush => "delivery_flush",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTimerStatus {
    Pending,
    Claimed,
    Fired,
    Cancelled,
}

impl RuntimeTimerStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Claimed => "claimed",
            Self::Fired => "fired",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RuntimeTimerRecord {
    pub id: String,
    pub generation: u64,
    pub kind: RuntimeTimerKind,
    pub owner_id: String,
    pub due_at: DateTime<Utc>,
    pub status: RuntimeTimerStatus,
    pub payload: serde_json::Value,
    pub claimed_by: Option<String>,
    pub claim_expires_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub fired_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewRuntimeTimer {
    pub id: String,
    pub generation: u64,
    pub kind: RuntimeTimerKind,
    pub owner_id: String,
    pub due_at: DateTime<Utc>,
    pub payload: serde_json::Value,
}

impl NewRuntimeTimer {
    pub(crate) fn validate_wait_boundary(
        &self,
        event: &crate::event::Event,
    ) -> Result<(), &'static str> {
        if self.kind != RuntimeTimerKind::ThreadWait
            || event.topic != "runtime/thread_waiting"
            || self.id != format!("thread-wait:{}", self.owner_id)
            || event.payload.get("thread_id").and_then(|v| v.as_str())
                != Some(self.owner_id.as_str())
            || event.payload.get("wait_timer_id").and_then(|v| v.as_str()) != Some(self.id.as_str())
            || event
                .payload
                .get("wait_timer_generation")
                .and_then(|v| v.as_u64())
                != Some(self.generation)
            || ["context_id", "session_id", "activation_id", "thread_id"]
                .iter()
                .any(|key| self.payload.get(*key) != event.payload.get(*key))
        {
            return Err("Thread wait timer does not match the Activation boundary");
        }
        Ok(())
    }
}
