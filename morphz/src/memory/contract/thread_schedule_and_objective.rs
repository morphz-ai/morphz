use super::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use sha2::Digest;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActivationSignalRecord {
    pub activation_id: String,
    pub signal_id: String,
    pub ordinal: u64,
}

/// Durable causal lane owned by one Agent. A Thread survives all model
/// attempts and tool wakeups produced while completing the same root turn.
/// Attempts are replaceable execution records; this is the stable scheduling
/// and delivery identity.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadKind {
    DialogueTurn,
    Execution,
    Delivery,
}

impl ThreadKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DialogueTurn => "dialogue_turn",
            Self::Execution => "execution",
            Self::Delivery => "delivery",
        }
    }
}

/// Storage lifetime, not the model's spawn policy. Both Runtime-owned work
/// and Objective-owned work are durable. Keep old disposable rows readable
/// without promoting them to restartable work.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadLifetime {
    Attached,
    Durable,
    Disposable,
}

impl ThreadLifetime {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Attached => "attached",
            Self::Durable => "durable",
            Self::Disposable => "disposable",
        }
    }
}

/// Authority responsible for consuming the terminal outcome of a Thread.
///
/// `Runtime` owns lanes such as Delivery and detached schedules. `Legacy`
/// is a migration marker for rows created before supervision became
/// first-class; new model-authored Threads must never use it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSupervisorKind {
    Thread,
    Evaluation,
    Objective,
    Runtime,
    None,
    Legacy,
}

impl ThreadSupervisorKind {
    pub(crate) fn returns_to_parent(self) -> bool {
        matches!(self, Self::Thread | Self::Evaluation)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Thread => "thread",
            Self::Evaluation => "evaluation",
            Self::Objective => "objective",
            Self::Runtime => "runtime",
            Self::None => "none",
            Self::Legacy => "legacy",
        }
    }
}

/// Durable supervision route stored on the Thread row itself so creation and
/// scheduling cannot expose an orphan between two transactions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadSupervision {
    pub lifetime: ThreadLifetime,
    pub supervisor_kind: ThreadSupervisorKind,
    pub supervisor_id: Option<String>,
    /// Executable lifetime of the named supervisor (Objective generation or
    /// parent Thread generation), never its mutable CAS revision. A transfer
    /// changes supervisor identity and adopts that supervisor's generation.
    pub generation: u64,
    pub origin_evaluation_id: Option<String>,
    pub parent_thread_id: Option<String>,
    pub thread_group_id: Option<String>,
    #[serde(default)]
    pub completion_contract: JsonValue,
}

impl ThreadSupervision {
    const DETACHED_ROUTER: &'static str = "schedule-detached";

    /// The Schedule's source_turn_id and this origin identify the caller.
    /// No parent supervision link: it would also inherit Objective leases.
    pub(crate) fn detached(origin_evaluation_id: impl Into<String>) -> Self {
        Self {
            origin_evaluation_id: Some(origin_evaluation_id.into()),
            ..Self::runtime(Self::DETACHED_ROUTER)
        }
    }

    pub(crate) fn is_detached(&self) -> bool {
        self.supervisor_kind == ThreadSupervisorKind::Runtime
            && self.supervisor_id.as_deref() == Some(Self::DETACHED_ROUTER)
    }

    pub(crate) fn model_lifetime(&self) -> &'static str {
        if self.is_detached() {
            "detached"
        } else {
            self.lifetime.as_str()
        }
    }

    pub fn attached(
        parent_thread_id: impl Into<String>,
        parent_thread_generation: u64,
        origin_evaluation_id: impl Into<String>,
    ) -> Self {
        let parent_thread_id = parent_thread_id.into();
        Self {
            lifetime: ThreadLifetime::Attached,
            supervisor_kind: ThreadSupervisorKind::Thread,
            supervisor_id: Some(parent_thread_id.clone()),
            generation: parent_thread_generation.max(1),
            origin_evaluation_id: Some(origin_evaluation_id.into()),
            parent_thread_id: Some(parent_thread_id),
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    pub fn objective(
        objective_id: impl Into<String>,
        origin_evaluation_id: impl Into<String>,
        objective_generation: u64,
        parent_thread_id: Option<String>,
    ) -> Self {
        Self {
            lifetime: ThreadLifetime::Durable,
            supervisor_kind: ThreadSupervisorKind::Objective,
            supervisor_id: Some(objective_id.into()),
            generation: objective_generation.max(1),
            origin_evaluation_id: Some(origin_evaluation_id.into()),
            parent_thread_id,
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    /// Supervision route for an Objective's long-lived primary Execution
    /// Thread. Unlike explicitly spawned Objective work, this route is owned
    /// by the Objective generation rather than one finite Evaluation and
    /// therefore deliberately has no `origin_evaluation_id`.
    pub fn objective_primary_execution(
        objective_id: impl Into<String>,
        objective_generation: u64,
    ) -> Self {
        Self {
            lifetime: ThreadLifetime::Durable,
            supervisor_kind: ThreadSupervisorKind::Objective,
            supervisor_id: Some(objective_id.into()),
            generation: objective_generation.max(1),
            origin_evaluation_id: None,
            parent_thread_id: None,
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    pub fn runtime(supervisor_id: impl Into<String>) -> Self {
        Self {
            lifetime: ThreadLifetime::Durable,
            supervisor_kind: ThreadSupervisorKind::Runtime,
            supervisor_id: Some(supervisor_id.into()),
            generation: 1,
            origin_evaluation_id: None,
            parent_thread_id: None,
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    pub fn disposable(origin_evaluation_id: impl Into<String>) -> Self {
        let origin_evaluation_id = origin_evaluation_id.into();
        Self {
            lifetime: ThreadLifetime::Disposable,
            supervisor_kind: ThreadSupervisorKind::None,
            supervisor_id: None,
            generation: 1,
            origin_evaluation_id: Some(origin_evaluation_id),
            parent_thread_id: None,
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    pub fn legacy() -> Self {
        Self {
            lifetime: ThreadLifetime::Durable,
            supervisor_kind: ThreadSupervisorKind::Legacy,
            supervisor_id: None,
            generation: 1,
            origin_evaluation_id: None,
            parent_thread_id: None,
            thread_group_id: None,
            completion_contract: JsonValue::Object(Default::default()),
        }
    }

    pub fn validate(&self, kind: ThreadKind) -> Result<(), String> {
        if self.generation == 0 {
            return Err("Thread supervision generation must be greater than zero".to_string());
        }
        if self.is_detached()
            && (kind != ThreadKind::Execution
                || self
                    .origin_evaluation_id
                    .as_deref()
                    .is_none_or(str::is_empty)
                || self.parent_thread_id.is_some()
                || self.thread_group_id.is_some())
        {
            return Err(
                "detached requires an independent Execution Thread with an origin Evaluation"
                    .into(),
            );
        }
        match (self.lifetime, self.supervisor_kind) {
            (ThreadLifetime::Attached, ThreadSupervisorKind::Thread)
                if self.supervisor_id.is_some()
                    && self.origin_evaluation_id.is_some()
                    && self.parent_thread_id.is_some()
                    && self.supervisor_id == self.parent_thread_id => {}
            (ThreadLifetime::Durable, ThreadSupervisorKind::Objective)
                if kind == ThreadKind::Execution
                    && self.supervisor_id.is_some()
                    && self.origin_evaluation_id.is_some() => {}
            (ThreadLifetime::Durable, ThreadSupervisorKind::Objective)
                if kind == ThreadKind::Execution
                    && self.supervisor_id.is_some()
                    && self.origin_evaluation_id.is_none() => {}
            (ThreadLifetime::Durable, ThreadSupervisorKind::Runtime)
                if self.supervisor_id.is_some() => {}
            (ThreadLifetime::Disposable, ThreadSupervisorKind::None)
                if self.supervisor_id.is_none() => {}
            (_, ThreadSupervisorKind::Legacy) => {}
            _ => {
                return Err(format!(
                    "invalid Thread supervision combination: lifetime={}, supervisor={}",
                    self.lifetime.as_str(),
                    self.supervisor_kind.as_str()
                ));
            }
        }
        if self.lifetime == ThreadLifetime::Disposable && self.thread_group_id.is_some() {
            return Err("a disposable Thread cannot join a required Thread Group".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadLifecycle {
    Open,
    Completed,
    Failed,
    Cancelled,
}

/// Operator control is orthogonal to the semantic Thread lifecycle. A paused
/// Thread remains open and keeps its durable mailbox, but the scheduler must
/// not create another Activation until it is resumed.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadControlState {
    Active,
    Paused,
}

impl ThreadControlState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadControlAction {
    Pause,
    Resume,
    Cancel,
}

impl ThreadLifecycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

/// Scheduler phase is a projection, never authoritative Thread state.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ThreadPhase {
    Idle,
    Runnable,
    Running,
    Waiting,
}

impl ThreadPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Runnable => "runnable",
            Self::Running => "running",
            Self::Waiting => "waiting",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    None,
    Pending,
    Deferred,
    Delivered,
}

impl DeliveryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Pending => "pending",
            Self::Deferred => "deferred",
            Self::Delivered => "delivered",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadRecord {
    /// Frozen response annotation contract for this logical Thread. Generation
    /// changes inherit it; absence on legacy rows means the original protocol.
    #[serde(
        default,
        skip_serializing_if = "crate::response_annotations::Protocol::is_off"
    )]
    pub response_annotations: crate::response_annotations::Protocol,
    /// Task-scoped overrides. Absence preserves live Session/Runtime defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub revision: u64,
    /// Monotonic Evaluation generation for this logical Thread.
    pub generation: u64,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub root_turn_id: String,
    pub kind: ThreadKind,
    pub lifecycle: ThreadLifecycle,
    pub control_state: ThreadControlState,
    pub executor_kind: String,
    pub executor_id: Option<String>,
    /// Stable physical destination inherited by physical actions in this
    /// Thread. `None` means no physical destination has been chosen yet.
    pub target_id: Option<String>,
    pub supervision: ThreadSupervision,
    pub result_text: Option<String>,
    pub result_event_id: Option<String>,
    pub delivery_status: DeliveryStatus,
    pub delivery_event_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewThread {
    pub response_annotations: crate::response_annotations::Protocol,
    pub model_alias: Option<String>,
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub root_turn_id: String,
    pub kind: ThreadKind,
    pub executor_kind: String,
    pub executor_id: Option<String>,
    pub target_id: Option<String>,
    pub supervision: ThreadSupervision,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadMutation {
    Updated(ThreadRecord),
    Conflict { current: ThreadRecord },
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadEvaluationPolicyState {
    pub thread: ThreadRecord,
    /// An explicit control-plane choice, distinct from immutable input and
    /// scheduled Activation settings. Absent on every unmodified Thread.
    pub control_revision: Option<u64>,
}

impl ThreadEvaluationPolicyState {
    /// A policy change releases only a durable wait produced by an older
    /// physical request of this exact live Thread generation. Reading the
    /// immutable wait Event also distinguishes explicitly uncontrolled requests
    /// from a new request that already used the current operator policy.
    pub(crate) fn supersedes_provider_wait(
        &self,
        dependency: &crate::scheduler::SchedulerDependencyRecord,
        wait: &crate::event::Event,
    ) -> bool {
        let Some(revision) = self.control_revision else {
            return false;
        };
        let request_revision = match wait.payload.get("thread_evaluation_policy_revision") {
            Some(JsonValue::Null) => None,
            Some(value) => match value.as_u64() {
                Some(value) => Some(value),
                None => return false,
            },
            None => return false,
        };
        request_revision.is_none_or(|request| request < revision)
            && self.owns_provider_wait(dependency, wait)
    }

    pub(crate) fn session_replaces_provider_wait(
        &self,
        session: &SessionRecord,
        dependency: &crate::scheduler::SchedulerDependencyRecord,
        wait: &crate::event::Event,
    ) -> bool {
        self.thread.agent_id == session.agent_id
            && self.thread.session_id == session.id
            && self.thread.context_id == session.context_id
            && self.owns_provider_wait(dependency, wait)
            && session_policy_replaces_failure(session, wait)
    }

    fn owns_provider_wait(
        &self,
        dependency: &crate::scheduler::SchedulerDependencyRecord,
        wait: &crate::event::Event,
    ) -> bool {
        use crate::scheduler::{
            SchedulerDependencyKind, SchedulerDependencyOwnerKind, SchedulerDependencyStatus,
        };
        self.thread.lifecycle == ThreadLifecycle::Open
            && self.thread.control_state == ThreadControlState::Active
            && dependency.owner_kind == SchedulerDependencyOwnerKind::Thread
            && dependency.owner_id == self.thread.id
            && dependency.owner_generation == self.thread.generation
            && dependency.dependency_kind == SchedulerDependencyKind::Resource
            && dependency.status == SchedulerDependencyStatus::Pending
            && dependency.required
            && dependency
                .metadata
                .get("source")
                .and_then(JsonValue::as_str)
                == Some("provider_wait")
            && dependency
                .metadata
                .get("wait_event_id")
                .and_then(JsonValue::as_str)
                == Some(wait.id.as_str())
            && wait.payload.get("disposition").and_then(JsonValue::as_str) == Some("provider_wait")
            && wait.payload.get("context_id").and_then(JsonValue::as_str)
                == Some(self.thread.context_id.as_str())
            && wait.payload.get("session_id").and_then(JsonValue::as_str)
                == Some(self.thread.session_id.as_str())
            && wait.payload.get("thread_id").and_then(JsonValue::as_str)
                == Some(self.thread.id.as_str())
            && wait
                .payload
                .get("thread_generation")
                .and_then(JsonValue::as_u64)
                == Some(self.thread.generation)
            && wait
                .payload
                .get("provider_resource")
                .and_then(JsonValue::as_str)
                == Some(dependency.dependency_id.as_str())
            && dependency
                .metadata
                .get("activation_id")
                .and_then(JsonValue::as_str)
                .is_some_and(|activation| {
                    wait.payload
                        .get("activation_id")
                        .and_then(JsonValue::as_str)
                        == Some(activation)
                })
    }
}

/// Compare one immutable physical-request snapshot with its own live Session.
/// A Session notification is only a hint; it is never a global config epoch.
pub(crate) fn session_policy_replaces_failure(
    session: &SessionRecord,
    failure: &crate::event::Event,
) -> bool {
    session.status == SessionStatus::Active
        && failure
            .payload
            .get("context_id")
            .and_then(JsonValue::as_str)
            == Some(session.context_id.as_str())
        && failure
            .payload
            .get("session_id")
            .and_then(JsonValue::as_str)
            == Some(session.id.as_str())
        && failure
            .payload
            .get("session_evaluation_policy")
            .and_then(crate::model_selection::SessionEvaluationSnapshot::from_metadata)
            .is_some_and(|snapshot| {
                snapshot.changed_from(
                    session.model_alias.as_deref(),
                    session.reasoning_effort.as_deref(),
                )
            })
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleStatus {
    Queued,
    Paused,
    Dispatched,
    Completed,
    Cancelled,
}

impl ScheduleStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Paused => "paused",
            Self::Dispatched => "dispatched",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScheduleRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub revision: u64,
    pub thread_id: String,
    pub source_turn_id: String,
    pub intent: String,
    /// Optional exact model route requested for every Evaluation dispatched
    /// by this Schedule. No cross-model fallback is implied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
    pub status: ScheduleStatus,
    pub not_before: Option<DateTime<Utc>>,
    pub interval_seconds: Option<u64>,
    pub dependency_thread_ids: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl ScheduleRecord {
    pub(crate) fn timer_id(id: &str) -> String {
        format!("schedule:{id}")
    }

    pub(crate) fn spawns_detached(&self, threads: &[NewThread]) -> bool {
        threads
            .iter()
            .any(|t| t.id == self.thread_id && t.supervision.is_detached())
    }

    pub(crate) fn timer(&self) -> NewRuntimeTimer {
        NewRuntimeTimer {
            id: Self::timer_id(&self.id),
            generation: self.revision,
            kind: RuntimeTimerKind::Schedule,
            owner_id: self.id.clone(),
            due_at: self.not_before.unwrap_or_else(Utc::now),
            payload: serde_json::json!({"schedule_id": self.id, "revision": self.revision}),
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewSchedule {
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub thread_id: String,
    pub source_turn_id: String,
    pub intent: String,
    pub model_alias: Option<String>,
    pub not_before: Option<DateTime<Utc>>,
    pub interval_seconds: Option<u64>,
    pub dependency_thread_ids: Vec<String>,
}

/// One Objective created in the same durable transaction as its initial
/// supervised Thread(s), Thread Group and Schedule intents.  Keeping the
/// initial wait beside the Objective prevents a newly-created Objective from
/// racing an independent Evaluation before its first execution plan exists.
#[derive(Debug, Clone)]
pub struct NewScheduledObjective {
    pub objective: NewObjective,
    pub initial_wait_condition: ObjectiveWaitCondition,
    pub status_reason: String,
    pub created_event: crate::event::Event,
}

/// Revision-fenced installation of the durable wait owned by an already
/// existing Objective.  This is committed in the same transaction as the
/// Objective-supervised Group and its Threads, so an Evaluation can never
/// hand work off and then expose `active + no wait` to the supervisor.
#[derive(Debug, Clone)]
pub struct ScheduledObjectiveWaitBinding {
    pub objective_id: String,
    pub expected_revision: u64,
    pub wait_condition: ObjectiveWaitCondition,
    pub status_reason: String,
    pub bound_event: crate::event::Event,
}

/// Atomic transfer of one open attached Thread from its owning parent Thread
/// generation to an Objective. The transaction releases the source Group
/// member while installing the new Objective-owned Group, so neither owner can
/// observe a half-transferred Thread.
#[derive(Debug, Clone)]
pub struct ThreadPromotionRequest {
    pub thread_id: String,
    pub expected_thread_revision: u64,
    pub source_group_id: String,
    pub objective_id: String,
    pub expected_objective_revision: Option<u64>,
    pub new_objective: Option<NewScheduledObjective>,
    pub target_group: NewThreadGroupPlan,
    pub promoted_event: crate::event::Event,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadPromotionRecord {
    pub thread: ThreadRecord,
    pub objective: ObjectiveRecord,
    pub source_group: ThreadGroupRecord,
    pub target_group: ThreadGroupRecord,
}

#[derive(Debug, Clone, PartialEq)]
// Mutation payloads mirror persistent aggregate snapshots; boxing would move allocation cost into
// every backend and obscure the authoritative result shape.
#[allow(clippy::large_enum_variant)]
pub enum ThreadPromotionMutation {
    Updated(ThreadPromotionRecord),
    Conflict {
        current_thread: ThreadRecord,
        current_objective: Option<ObjectiveRecord>,
    },
    Rejected {
        current_thread: ThreadRecord,
        reason: String,
    },
    NotFound,
}

/// Result of a revision-fenced Schedule control-plane mutation. `Rejected`
/// means the caller held the current revision, but the requested lifecycle
/// transition was not legal; `Conflict` means a newer writer already won.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleMutation {
    Updated(ScheduleRecord),
    Conflict {
        current: ScheduleRecord,
    },
    Rejected {
        current: ScheduleRecord,
        reason: String,
    },
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DelegationStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl DelegationStatus {
    pub(crate) fn from_result_event(event: &crate::event::Event) -> Self {
        match event.payload.get("tool_status").and_then(JsonValue::as_str) {
            Some("error") => Self::Failed,
            Some("cancelled") => Self::Cancelled,
            _ => Self::Completed,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DelegationRecord {
    pub id: String,
    pub agent_id: String,
    pub parent_context_id: String,
    pub parent_session_id: String,
    pub child_context_id: String,
    pub child_session_id: String,
    /// Runtime-authenticated Principal that initiated the parent Activation.
    /// This is causal identity metadata, not an authorization decision.
    pub initiating_principal_id: Option<String>,
    pub task: String,
    pub success_when: Option<String>,
    pub context_scope: String,
    pub status: DelegationStatus,
    pub result_event_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewDelegation {
    pub id: String,
    pub agent_id: String,
    pub parent_context_id: String,
    pub parent_session_id: String,
    pub child_context_id: String,
    pub child_session_id: String,
    pub initiating_principal_id: Option<String>,
    pub task: String,
    pub success_when: Option<String>,
    pub context_scope: String,
}

/// Bounded Delegation read model. Lifecycle recovery, operator APIs and
/// per-Session Dashboard views must state their scope explicitly instead of
/// materializing the complete historical table and filtering it in memory.
#[derive(Debug, Clone, Default)]
pub struct DelegationFilter {
    pub agent_id: Option<String>,
    pub parent_context_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub child_context_id: Option<String>,
    pub child_session_id: Option<String>,
    /// Match either side of the delegation edge. Intended for product views
    /// that show work related to one selected Context/Session.
    pub related_context_id: Option<String>,
    pub related_session_id: Option<String>,
    pub related_context_ids: Vec<String>,
    /// Empty means every non-terminal status unless `include_terminal` is set.
    pub statuses: Vec<DelegationStatus>,
    pub include_terminal: bool,
    pub newest_first: bool,
    pub after_updated_at: Option<DateTime<Utc>>,
    pub after_id: Option<String>,
    pub limit: Option<usize>,
}

/// Runtime-owned lifecycle state for a persistent Objective. This is control
/// state, not the Agent's free-form semantic task representation in Mind.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObjectiveStatus {
    Active,
    Paused,
    Blocked,
    Completed,
    Cancelled,
    Failed,
}

impl ObjectiveStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Blocked => "blocked",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed)
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        match self {
            Self::Active => true,
            Self::Paused | Self::Blocked => {
                matches!(next, Self::Active | Self::Cancelled | Self::Failed)
            }
            Self::Completed | Self::Cancelled | Self::Failed => false,
        }
    }
}

/// Human-readable compatibility projection of an Objective's current wait.
/// Scheduler v2 derives readiness exclusively from `scheduler_dependencies`;
/// this typed value remains for API/UI display and lossless migration only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ObjectiveWaitCondition {
    ToolTask {
        task_id: String,
    },
    Delegation {
        delegation_id: String,
    },
    /// Durable barrier for one group of independently scheduled Threads.
    /// The Group projection is authoritative; the terminal Event only wakes
    /// the supervisor so it can consume the complete member/outcome snapshot.
    ThreadGroup {
        group_id: String,
    },
    Timer {
        deadline: DateTime<Utc>,
    },
    Permission {
        request_id: String,
    },
    UserInput {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    ExternalEvent {
        topic: String,
        correlation_id: String,
    },
    ResourceAvailable {
        resource: String,
    },
}

/// Provenance committed with a resource dependency; this is borrowed input to
/// the existing transaction, not an independently persisted source of truth.
pub(crate) struct ObjectiveWaitProvenance<'a> {
    pub source: &'a str,
    pub cause_event_id: Option<&'a str>,
}

/// Durable hand-off between the model's completion decision and the final
/// user-facing reply. Preparing this intent does not terminalize the
/// Objective: its owning Evaluation keeps the lease until the same Activation
/// atomically commits the final reply and scheduler outcomes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObjectiveCompletionIntent {
    pub evaluation_id: String,
    pub activation_id: String,
    pub reason: String,
    pub evidence_refs: Vec<String>,
    pub requested_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObjectiveRecord {
    /// Defaults for this Objective's evaluations and supervised work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub agent_id: String,
    pub context_id: String,
    pub coordinator_session_id: String,
    pub delivery_session_id: String,
    pub parent_objective_id: Option<String>,
    pub source_event_id: String,
    /// Runtime-authenticated Principal at Objective formation. Supervisor
    /// continuations retain this identity across waits and restarts.
    pub initiating_principal_id: Option<String>,
    pub stated_objective: String,
    pub revision: u64,
    /// Lifecycle fencing generation. Unlike `revision`, this does not change
    /// for ordinary edits, leases, accounting or dependency updates. It
    /// advances only when an Objective is explicitly resumed into a new
    /// executable lifetime.
    pub generation: u64,
    pub status: ObjectiveStatus,
    /// Latest rationale for the current lifecycle state. The immutable audit
    /// event remains authoritative; this projection makes UI/API reads direct.
    pub status_reason: Option<String>,
    pub wait_condition: Option<ObjectiveWaitCondition>,
    /// Present only while the owning Activation is producing the final reply.
    /// The public lifecycle status intentionally remains `active` until that
    /// reply and all physical scheduler outcomes commit together.
    pub completion_intent: Option<ObjectiveCompletionIntent>,
    pub active_evaluation_id: Option<String>,
    pub evaluation_lease_expires_at: Option<DateTime<Utc>>,
    pub continuation_sequence: u64,
    pub token_budget: Option<u64>,
    pub tokens_used: u64,
    pub time_used_seconds: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectiveRecoveryCursor {
    /// Stable creation coordinate. Recovery may update the Objective while it
    /// is being visited, so mutable `updated_at` is not a valid keyset cursor:
    /// it can move a just-processed row behind the cursor and starve later
    /// rows indefinitely.
    pub created_at: DateTime<Utc>,
    pub id: String,
}

/// Exact lightweight counters for the Scheduler read model. Detail pages are
/// intentionally bounded; these values let operator surfaces report the
/// complete durable backlog without deserializing every authority row.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ActivationContextCounts {
    pub pending_signals: usize,
    pub queued_activations: usize,
    pub running_activations: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExecutionJobContextCounts {
    pub active_jobs: usize,
    pub waiting_approval_jobs: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ObjectiveReadinessCounts {
    pub live_objectives: usize,
    pub runnable_objectives: usize,
    pub waiting_objectives: usize,
}

#[derive(Debug, Clone)]
pub struct NewObjective {
    pub model_alias: Option<String>,
    pub reasoning_effort: Option<String>,
    pub id: String,
    pub agent_id: String,
    pub context_id: String,
    pub coordinator_session_id: String,
    pub delivery_session_id: String,
    pub parent_objective_id: Option<String>,
    pub source_event_id: String,
    pub initiating_principal_id: Option<String>,
    pub stated_objective: String,
    pub token_budget: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObjectiveMutation {
    Updated(ObjectiveRecord),
    Conflict { current: ObjectiveRecord },
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterruptedDialogueTurn {
    pub reply_event_id: Option<String>,
    pub thread_id: String,
    pub root_turn_id: String,
    pub activation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MessageClaim {
    Accepted {
        event: crate::event::Event,
        interrupted: Option<InterruptedDialogueTurn>,
    },
    Existing {
        event_id: String,
    },
    Conflict {
        event_id: String,
    },
    InactiveSession,
    ForbiddenPrincipal {
        principal_id: String,
    },
    InvalidReference {
        message: String,
    },
    InactiveReference {
        session_id: String,
    },
    ForbiddenReference {
        session_id: String,
        principal_id: String,
    },
}

/// Atomic ingress result for one Runtime-authored internal Session Signal.
///
/// The caller does not provide an idempotency key. The Runtime derives the
/// immutable Event id from the source evaluation route and message intent;
/// `Existing` therefore means the same logical Signal was already committed
/// and must not create another target Activation.
#[derive(Debug, Clone, PartialEq)]
pub enum SessionSignalClaim {
    Accepted { event: crate::event::Event },
    Existing { event_id: String },
    InactiveSession,
    ForbiddenPrincipal { principal_id: String },
}

/// Atomic ingress result for one Runtime-authored background-task wake that
/// must be escalated from a terminal (or vanished) owning Execution Thread to
/// the owning Session as a fresh DialogueTurn.
#[derive(Debug, Clone, PartialEq)]
pub enum BackgroundSessionWakeClaim {
    Accepted {
        event: crate::event::Event,
    },
    /// Exact replay of an already committed wake; no new DialogueTurn.
    Existing {
        event_id: String,
    },
    /// The durable checkpoint generation no longer matches (a newer checkpoint
    /// was armed or the Job advanced); this wake is stale and must be dropped.
    StaleCheckpoint,
    ArchivedSession,
    /// ExecutionJobs carry a Session foreign key, so this is an integrity
    /// anomaly requiring operator attention, not ordinary suppression.
    MissingSession,
    /// The wake named a Context different from the Session registry. The
    /// checkpoint is closed with an operator-attention audit fact rather than
    /// retried forever.
    RouteConflict {
        registered_context_id: String,
    },
    ForbiddenPrincipal {
        principal_id: String,
    },
}

/// Atomic ingress result for one due background checkpoint delivered to its
/// still-live owning Thread.  The checkpoint CAS, immutable Event, and direct
/// Thread Signal are one Store transaction: a peer Runtime can therefore
/// neither deliver an obsolete generation nor leave a cleared Timer paired
/// with a still-armed Job projection.
#[derive(Debug, Clone, PartialEq)]
pub enum BackgroundThreadWakeClaim {
    Accepted { event: crate::event::Event },
    Existing { event_id: String },
    StaleCheckpoint,
    MissingThread,
    InactiveThread { status: String },
}

/// Build the immutable audit fact that closes a background wake which cannot
/// be delivered to its owning Session.  Both stores call this while holding
/// the same transaction that clears the checkpoint (when one exists), so a
/// crash cannot leave the durable projection cleared without a reason.
pub(crate) fn background_wake_audit_event(
    wake: &crate::event::Event,
    job_id: &str,
    expected_checkpoint_generation: Option<u64>,
    outcome: &str,
    operator_attention: bool,
) -> crate::event::Event {
    let id = expected_checkpoint_generation.map_or_else(
        || format!("background_wake_audit_result_{job_id}"),
        |generation| format!("background_wake_audit_{job_id}_g{generation}"),
    );
    let mut payload = wake.payload.clone();
    payload.insert("event".to_string(), serde_json::json!(outcome));
    payload.insert("execution_job_id".to_string(), serde_json::json!(job_id));
    payload.insert(
        "suppressed_wake_event_id".to_string(),
        serde_json::json!(wake.id),
    );
    payload.insert(
        "operator_attention".to_string(),
        serde_json::json!(operator_attention),
    );
    if let Some(generation) = expected_checkpoint_generation {
        payload.insert(
            "checkpoint_generation".to_string(),
            serde_json::json!(generation),
        );
    }
    crate::event::Event {
        id,
        sequence: None,
        timestamp: wake.timestamp,
        actor: "System-TaskMonitor".to_string(),
        event_type: crate::event::TYPE_EXCEPTION.to_string(),
        topic: "runtime/audit".to_string(),
        payload,
    }
}

/// Read the accepted, effective contract. Old Events deliberately mean Off.
pub(crate) fn response_annotations_from_payload(
    payload: &serde_json::Map<String, JsonValue>,
) -> Result<crate::response_annotations::Protocol, Box<dyn std::error::Error + Send + Sync>> {
    payload
        .get("response_annotations")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map(|protocol| protocol.unwrap_or_default())
        .map_err(Into::into)
}

/// Stable identity of one logical user-message request. The database key says
/// where the request lives; this digest says what immutable intent that key
/// names. Generated Event IDs, timestamps, and storage paths are deliberately
/// excluded so an exact transport retry remains identical across processes.
pub(crate) fn message_request_fingerprint(
    payload: &serde_json::Map<String, JsonValue>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(io) = payload.get("session_io") {
        let accepted: crate::session_io::AcceptedInput = serde_json::from_value(io.clone())?;
        let principal = payload
            .get("principal_id")
            .and_then(JsonValue::as_str)
            .ok_or("Session input requires a Principal")?;
        let fingerprint = accepted.request.fingerprint(principal);
        if fingerprint != accepted.request_fingerprint {
            return Err("Session input fingerprint mismatch".into());
        }
        return Ok(fingerprint);
    }
    fn field<'a>(
        payload: &'a serde_json::Map<String, JsonValue>,
        name: &str,
    ) -> Result<&'a str, Box<dyn std::error::Error + Send + Sync>> {
        payload
            .get(name)
            .and_then(JsonValue::as_str)
            .ok_or_else(|| format!("user message is missing {name}").into())
    }

    fn digest_field(digest: &mut sha2::Sha256, value: &str) {
        digest.update((value.len() as u64).to_be_bytes());
        digest.update(value.as_bytes());
    }

    let mut digest = sha2::Sha256::new();
    digest.update(b"morphz.message-request.v1\0");
    if let Some(roots) = payload.get("request_write_roots") {
        digest.update(b"morphz.write-roots.v1\0");
        digest_field(&mut digest, &serde_json::to_string(&roots["paths"])?);
        digest_field(&mut digest, field(payload, "target_id")?);
    }
    // Hash only an explicit caller choice, never the resolved Runtime default.
    // Omission must retain every pre-annotation transport retry fingerprint.
    if payload.contains_key("initial_posture") {
        digest.update(b"morphz.initial-posture.v1\0");
        digest_field(&mut digest, field(payload, "initial_posture")?);
    }
    if let Some(protocol) = payload.get("requested_response_annotations") {
        let protocol: crate::response_annotations::Protocol =
            serde_json::from_value(protocol.clone())?;
        digest.update(b"morphz.response-annotations-request.v1\0");
        digest_field(&mut digest, protocol.as_str());
    }
    if let Some(destination) = payload.get("input_destination") {
        digest.update(b"morphz.input-destination.v1\0");
        digest_field(&mut digest, &serde_json::to_string(destination)?);
    }
    for name in ["principal_id", "text"] {
        digest_field(&mut digest, field(payload, name)?);
    }
    let attachments = payload
        .get("attachments")
        .and_then(JsonValue::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    digest.update((attachments.len() as u64).to_be_bytes());
    for attachment in attachments {
        for name in ["name", "media_type", "sha256"] {
            digest_field(
                &mut digest,
                attachment
                    .get(name)
                    .and_then(JsonValue::as_str)
                    .ok_or_else(|| format!("user message attachment is missing {name}"))?,
            );
        }
        let size = attachment
            .get("size_bytes")
            .and_then(JsonValue::as_u64)
            .ok_or("user message attachment is missing size_bytes")?;
        digest.update(size.to_be_bytes());
    }
    for name in [
        "requested_harness_id",
        "requested_harness_version",
        "requested_harness_artifact_hash",
    ] {
        match payload.get(name).and_then(JsonValue::as_str) {
            Some(value) => {
                digest.update([1]);
                digest_field(&mut digest, value);
            }
            None => digest.update([0]),
        }
    }
    // Preserve the v1 digest of every pre-reference message. Only requests
    // which actually carry typed references extend the intent fingerprint, so
    // an exact transport retry created before this field existed remains
    // idempotent after upgrading Runtime.
    if let Some(references) = payload.get("references").and_then(JsonValue::as_array) {
        if !references.is_empty() {
            digest.update(b"morphz.message-references.v1\0");
            digest.update((references.len() as u64).to_be_bytes());
            for reference in references {
                for name in ["kind", "session_id", "context_id", "agent_id"] {
                    digest_field(
                        &mut digest,
                        reference
                            .get(name)
                            .and_then(JsonValue::as_str)
                            .ok_or_else(|| format!("user message reference is missing {name}"))?,
                    );
                }
            }
        }
    }
    Ok(format!("v1:{:x}", digest.finalize()))
}

#[derive(Default, Debug, Clone)]
pub struct QueryFilter {
    /// Main human conversation only; lane-only work is indexed out.
    pub main_conversation_only: bool,
    pub main_presentation_only: bool,
    pub lane_id: Option<String>,
    pub event_id: Option<String>,
    /// Exact Event IDs, usually returned by the asynchronous Recall lexical
    /// projection. Empty means no ID constraint.
    pub event_ids: Vec<String>,
    /// Exact Event IDs to exclude before ordering and LIMIT. This is the
    /// immutable Event-store counterpart of Recall residency filtering; doing
    /// it after LIMIT can starve a page with already-resident content.
    pub excluded_event_ids: Vec<String>,
    pub sequence: Option<u64>,
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    /// Bounded multi-Session query used by Context Encoding. This avoids
    /// scanning every Session attached to a shared Cognitive Context.
    pub session_ids: Vec<String>,
    /// When `session_ids` is set, also include Context-wide events whose
    /// physical `session_id` is NULL.
    pub include_context_wide: bool,
    /// Only return events physically appended after this sequence (SQLite rowid).
    pub after_sequence: Option<u64>,
    /// Only return events physically appended before this sequence. Combined
    /// with `latest_k`, this provides stable backward pagination over the
    /// immutable Event Sequence without offset scans.
    pub before_sequence: Option<u64>,
    /// Only return Events at or before this inclusive physical View frontier.
    /// Event sequence is append identity, not causal order. Unlike
    /// `before_sequence`, this is a model-request visibility boundary rather
    /// than a backward-pagination cursor.
    pub through_sequence: Option<u64>,
    /// Opaque Event visibility snapshot captured with the physical Context
    /// View. Backends which issue one must enforce it in addition to the
    /// numeric sequence frontier.
    pub event_visibility_snapshot: Option<String>,
    pub start_time: Option<DateTime<Utc>>,
    pub end_time: Option<DateTime<Utc>>,
    pub actors: Vec<String>,
    pub types: Vec<String>,
    pub topic: Option<String>, // Supports exact or prefix-wildcard filtering.
    /// Exact topic allow-list. This is intentionally separate from `topic`,
    /// whose single value also supports prefix matching. Read models such as
    /// the Dialogue transcript use it to page the newest presentation Events
    /// without first scanning unrelated scheduler and diagnostic history.
    pub topics: Vec<String>,
    /// Topics which must never be materialized by this query. Exact topics and
    /// `prefix/*` patterns are supported, matching `topic` semantics.
    pub excluded_topics: Vec<String>,
    /// Exact causal route filters. These values are projected out of the
    /// immutable JSON payload into indexed Event columns on write. They must
    /// be used for scheduler and Dashboard queries instead of payload scans.
    pub thread_id: Option<String>,
    pub activation_id: Option<String>,
    pub root_turn_id: Option<String>,
    /// Exact physical attempt within one causal root. Both SQL backends index
    /// this immutable payload field; no second message body is stored.
    pub attempt_id: Option<String>,
    pub objective_id: Option<String>,
    pub top_k: Option<usize>, // Limits the number of most relevant Events returned.
    /// Return the newest N events, while preserving chronological order in the
    /// returned vector. This keeps tail reads bounded inside SQLite.
    pub latest_k: Option<usize>,
}

/// Read a causal identifier from the canonical top-level Event route. A small
/// number of older Events stored the route under `payload.route`; accepting
/// that legacy shape here keeps the write projection lossless during upgrade.
pub(crate) fn causal_payload_string<'a>(
    event: &'a crate::event::Event,
    key: &str,
) -> Option<&'a str> {
    event
        .payload
        .get(key)
        .and_then(|value| value.as_str())
        .or_else(|| {
            event
                .payload
                .get("route")
                .and_then(|value| value.as_object())
                .and_then(|route| route.get(key))
                .and_then(|value| value.as_str())
        })
}

// EventStore defines the physical persistence interface for immutable Events.
#[derive(Debug, Clone)]
pub struct EventAppend {
    pub event: crate::event::Event,
}
