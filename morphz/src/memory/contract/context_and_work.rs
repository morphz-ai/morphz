use super::*;
use crate::context_store::{ContextStateHead, ContextStateRecord};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
pub struct AgentRecord {
    pub id: String,
    pub title: String,
    pub status: SessionStatus,
    pub root_context_id: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewAgent {
    pub id: String,
    pub title: String,
    pub root_context_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentBootstrapRecord {
    pub agent: AgentRecord,
    pub root_context: CognitiveContextRecord,
    pub initial_session: SessionRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
pub struct CognitiveContextRecord {
    pub id: String,
    pub agent_id: String,
    pub title: String,
    pub status: SessionStatus,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_context_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_context_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_snapshot_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_projection: Option<String>,
    /// Operator/user preference. Runtime caps this value by the selected
    /// Provider+Model's physical prompt capacity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_hard_token_limit: Option<u64>,
    #[serde(default)]
    pub token_budget_revision: u64,
}

/// Persistent logical activity clock for one shared Cognitive Context.
/// Wall-clock time is deliberately absent: only a uniquely claimed Signal
/// batch containing an external cognitive fact advances this counter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextCognitiveClock {
    pub context_id: String,
    pub tick: u64,
    pub last_signal_batch_id: Option<String>,
    pub revision: u64,
}

#[derive(Debug, Clone)]
pub struct NewCognitiveContext {
    pub id: String,
    pub agent_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Default)]
pub struct ContextUpdate {
    pub title: Option<String>,
    pub status: Option<SessionStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ContextTokenBudgetMutation {
    Updated(CognitiveContextRecord),
    Conflict(CognitiveContextRecord),
    NotFound,
}

/// Operator-owned binding of one optional Runtime capability to a Cognitive
/// Context. Capability bindings are control-plane state: they do not become
/// Mind Frames and are projected into model input only while enabled.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextCapabilityBindingRecord {
    pub context_id: String,
    pub capability_id: String,
    pub enabled: bool,
    pub revision: u64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ContextCapabilityBindingMutation {
    Updated(ContextCapabilityBindingRecord),
    Conflict(ContextCapabilityBindingRecord),
    NotFound,
}

/// Durable contract for one bounded unit of work assigned across an authority
/// boundary. The contract is deliberately generic: experimental Cognitive
/// Coordination is its first producer, while the stable Runtime owns only the
/// lifecycle, route and audit envelope.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkAssignmentRecord {
    /// Runtime-local durable identity. A protocol Assignment may have one
    /// issuer-side and one assignee-side record in the same Runtime.
    pub id: String,
    /// Extensible producer namespace, for example
    /// `cognitive_coordination/evaluation`.
    pub kind: String,
    /// Identity supplied by the producer protocol.
    pub external_id: String,
    pub agent_id: String,
    pub context_id: String,
    /// Session currently carrying execution or delivery. The Assignment is
    /// Context-visible and is not owned by this Session.
    pub session_id: String,
    /// Producer-defined role such as `coordinator` or `participant`.
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counterparty_id: Option<String>,
    pub summary: String,
    /// Immutable producer contract. Runtime does not interpret this payload.
    pub input: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<serde_json::Value>,
    pub status: WorkAssignmentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    /// Absolute end of the current execution claim. Recovery may interrupt a
    /// nonterminal Assignment only after this deadline, so another Runtime
    /// worker sharing the Store is never fenced merely because a peer starts.
    pub lease_expires_at: DateTime<Utc>,
    pub revision: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkAssignmentStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Interrupted,
}

impl WorkAssignmentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NewWorkAssignment {
    pub id: String,
    pub kind: String,
    pub external_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub role: String,
    pub request_id: Option<String>,
    pub objective_id: Option<String>,
    pub counterparty_id: Option<String>,
    pub summary: String,
    pub input: serde_json::Value,
    pub status: WorkAssignmentStatus,
    pub lease_expires_at: DateTime<Utc>,
}

/// Result of idempotently admitting one immutable Assignment contract. The
/// `created` bit is the durable execution claim: only the writer that inserted
/// the record may start the work; retries must reuse or observe the existing
/// lifecycle instead of executing it twice.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkAssignmentCreateResult {
    pub record: WorkAssignmentRecord,
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkAssignmentMutation {
    pub expected_revision: u64,
    pub status: WorkAssignmentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum WorkAssignmentMutationResult {
    Updated(WorkAssignmentRecord),
    Conflict(WorkAssignmentRecord),
    NotFound,
}

/// Observation membership changes caused by one Context transaction.
/// IDs which name Frames are harmless: Store implementations only mutate a
/// Session Projection when the target resolves to an Observation Event.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionProjectionMutation {
    pub retired_event_ids: Vec<String>,
    pub restored_event_ids: Vec<String>,
}

/// Causally consistent input for one model Context compilation. Mind and the
/// active Observation membership are committed together and must also be
/// observed from one database snapshot; independent reads can otherwise omit
/// both a retired source Event and the Frame derived from it.
#[derive(Debug, Clone)]
pub struct ContextEncodingStateSnapshot {
    /// Authoritative Context state head observed in the same database
    /// snapshot as the Event projection. The full payload may be omitted when
    /// it matches the caller's revision-fenced resident state.
    pub context_state_head: Option<ContextStateHead>,
    pub context_state: Option<ContextStateRecord>,
    pub events: Vec<crate::event::Event>,
    /// Greatest immutable Event sequence committed in this Context on the
    /// same database snapshot as `mind` and `events`.
    pub event_sequence_upper_bound: u64,
    /// Opaque backend snapshot paired with the Event frontier. A later Recall
    /// query must preserve it so out-of-order transaction commits cannot leak
    /// into an earlier physical model request.
    pub event_visibility_snapshot: Option<String>,
}

/// Storage-level selection contract for the Session portion of one Context
/// build.  The Runtime must never load the complete Session registry merely to
/// apply these predicates in memory.  Additional ownership or tenant scopes
/// belong here so every backend can push them into its bounded query.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextRuntimeSessionFilter {
    /// When present, restricts automatic Session projection to Sessions with
    /// at least one active binding to one of these Principal IDs. This is one
    /// optional predicate among an extensible set, not the Runtime default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextRuntimeDirectoryRequest {
    pub context_id: String,
    pub active_session_id: String,
    pub active_after: DateTime<Utc>,
    pub max_full_sessions: usize,
    pub max_metadata_sessions: usize,
    /// Revision of a validated resident Mind held by the caller. Stores still
    /// return the authoritative head from the same directory snapshot, but
    /// may omit the large payload when this revision matches. A mismatch must
    /// return the complete state from that same snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub known_context_state_revision: Option<u64>,
    /// Empty by default: the Agent can project Sessions from every Principal
    /// mounted to this Context. Product-specific views may opt into one or
    /// more storage-level predicates without changing the shared default.
    #[serde(default)]
    pub session_filter: ContextRuntimeSessionFilter,
}

impl ContextRuntimeDirectoryRequest {
    pub fn normalized(mut self) -> Self {
        self.max_full_sessions = self.max_full_sessions.max(1);
        self.max_metadata_sessions = self.max_metadata_sessions.max(1);
        if let Some(principal_ids) = &mut self.session_filter.principal_ids {
            principal_ids.sort();
            principal_ids.dedup();
        }
        self
    }
}

/// Counts computed inside the same bounded directory query. They describe
/// Sessions inside the caller's visibility scope; a Principal filter must not
/// leak the number or state of Sessions outside that scope.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextRuntimeSessionExclusions {
    pub archived: usize,
    pub retired: usize,
    pub isolated: usize,
    pub outside_window: usize,
    pub over_count: usize,
    pub metadata_over_count: usize,
}

/// One statement-consistent directory snapshot consumed by Context Encoding.
///
/// These records used to be loaded through seven independent Store calls. On
/// PostgreSQL that multiplied network round trips and allowed a Context build
/// to combine directory states that had never existed at one database
/// statement boundary. The normalized tables remain authoritative; this is a
/// bounded read contract over those tables rather than a second source of
/// truth.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextRuntimeDirectorySnapshot {
    /// Content-addressed revision of every component below. It is deliberately
    /// not a mutable counter: any backend can reconstruct and validate it from
    /// the canonical records it returns.
    pub revision: String,
    pub context: CognitiveContextRecord,
    pub cognitive_clock: ContextCognitiveClock,
    /// Authoritative Context state head observed with every directory
    /// component. The full payload may be omitted when it matches the
    /// request's revision fence; `None` is supported only while importing an
    /// Event-only Context into ContextStore.
    pub context_state_head: Option<ContextStateHead>,
    /// Current validated Context state used by derived lifecycle checks. A
    /// revision-fenced hot read can omit it while retaining the head.
    pub context_state: Option<ContextStateRecord>,
    pub session_exclusions: ContextRuntimeSessionExclusions,
    pub sessions: Vec<SessionRecord>,
    pub objectives: Vec<ObjectiveRecord>,
    pub work_assignments: Vec<WorkAssignmentRecord>,
    pub capability_bindings: Vec<ContextCapabilityBindingRecord>,
    pub active_activations: Vec<ThreadActivationRecord>,
    pub principal_bindings: Vec<SessionPrincipalBinding>,
}

impl ContextRuntimeDirectorySnapshot {
    #[allow(clippy::too_many_arguments)]
    pub fn from_components(
        context: CognitiveContextRecord,
        cognitive_clock: ContextCognitiveClock,
        context_state_head: Option<ContextStateHead>,
        context_state: Option<ContextStateRecord>,
        session_exclusions: ContextRuntimeSessionExclusions,
        sessions: Vec<SessionRecord>,
        objectives: Vec<ObjectiveRecord>,
        work_assignments: Vec<WorkAssignmentRecord>,
        capability_bindings: Vec<ContextCapabilityBindingRecord>,
        active_activations: Vec<ThreadActivationRecord>,
        principal_bindings: Vec<SessionPrincipalBinding>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        use sha2::{Digest, Sha256};

        match (&context_state_head, &context_state) {
            (None, None) | (Some(_), None) => {}
            (Some(head), Some(record))
                if head.context_id == record.context_id
                    && head.revision == record.revision
                    && head.state_hash == record.state_hash
                    && head.head_event_id == record.head_event_id => {}
            (Some(head), Some(record)) => {
                return Err(format!(
                    "Context directory state head {}@{} does not match payload {}@{}",
                    head.context_id, head.revision, record.context_id, record.revision
                )
                .into());
            }
            (None, Some(record)) => {
                return Err(format!(
                    "Context directory state payload {}@{} is missing its authoritative head",
                    record.context_id, record.revision
                )
                .into());
            }
        }

        let canonical = serde_json::to_vec(&(
            &context,
            &cognitive_clock,
            // Hash the authoritative head rather than the optional transfer
            // payload. Cache hit/miss must not change the directory revision.
            &context_state_head,
            &session_exclusions,
            &sessions,
            &objectives,
            &work_assignments,
            &capability_bindings,
            &active_activations,
            &principal_bindings,
        ))?;
        let revision = format!("sha256:{:x}", Sha256::digest(canonical));
        Ok(Self {
            revision,
            context,
            cognitive_clock,
            context_state_head,
            context_state,
            session_exclusions,
            sessions,
            objectives,
            work_assignments,
            capability_bindings,
            active_activations,
            principal_bindings,
        })
    }
}

/// One statement-consistent scheduler projection consumed by Context
/// Encoding.  It is intentionally bounded: active Threads remain complete,
/// while terminal history and referenced supervision groups have explicit
/// limits.  The normalized scheduler tables remain the write authorities.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextRuntimeSchedulerSnapshot {
    /// Content-addressed revision of every component below.
    pub revision: String,
    pub threads: Vec<ThreadRecord>,
    pub thread_groups: Vec<ThreadGroupRecord>,
    pub thread_group_members: Vec<ThreadGroupMemberRecord>,
    pub thread_outcomes: Vec<ThreadOutcomeRecord>,
    pub schedules: Vec<ScheduleRecord>,
    pub thread_signals: Vec<ThreadSignalRecord>,
}

impl ContextRuntimeSchedulerSnapshot {
    pub fn from_components(
        threads: Vec<ThreadRecord>,
        thread_groups: Vec<ThreadGroupRecord>,
        thread_group_members: Vec<ThreadGroupMemberRecord>,
        thread_outcomes: Vec<ThreadOutcomeRecord>,
        schedules: Vec<ScheduleRecord>,
        thread_signals: Vec<ThreadSignalRecord>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        use sha2::{Digest, Sha256};

        let canonical = serde_json::to_vec(&(
            &threads,
            &thread_groups,
            &thread_group_members,
            &thread_outcomes,
            &schedules,
            &thread_signals,
        ))?;
        let revision = format!("sha256:{:x}", Sha256::digest(canonical));
        Ok(Self {
            revision,
            threads,
            thread_groups,
            thread_group_members,
            thread_outcomes,
            schedules,
            thread_signals,
        })
    }
}

/// Exact causal inputs for one Activation.  Scheduled continuations can have
/// a synthetic Thread root, so `root_event` resolves to either the persisted
/// root Event or the first Activation's immutable trigger Event.  The
/// separate `root_sequence` remains available even if that Event has since
/// left a bounded Context projection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextActivationCausalitySnapshot {
    pub revision: String,
    pub activation_signals: Vec<ThreadSignalRecord>,
    pub thread: Option<ThreadRecord>,
    pub trigger_event: Option<crate::event::Event>,
    pub root_event: Option<crate::event::Event>,
    pub root_sequence: Option<u64>,
}

impl ContextActivationCausalitySnapshot {
    pub fn from_components(
        activation_signals: Vec<ThreadSignalRecord>,
        thread: Option<ThreadRecord>,
        trigger_event: Option<crate::event::Event>,
        root_event: Option<crate::event::Event>,
        root_sequence: Option<u64>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        use sha2::{Digest, Sha256};

        let canonical = serde_json::to_vec(&(
            &activation_signals,
            &thread,
            &trigger_event,
            &root_event,
            root_sequence,
        ))?;
        let revision = format!("sha256:{:x}", Sha256::digest(canonical));
        Ok(Self {
            revision,
            activation_signals,
            thread,
            trigger_event,
            root_event,
            root_sequence,
        })
    }
}

/// Bounded execution directory consumed by one Context build. Live
/// background Jobs are included as authority; user-visible Targets and their
/// optional scoped authorization history retain explicit projection limits.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextExecutionResourcesSnapshot {
    pub revision: String,
    pub background_jobs: Vec<ExecutionJobRecord>,
    pub execution_targets: Vec<ExecutionTargetRecord>,
    pub target_authorizations: Vec<ExecutionTargetAuthorizationRecord>,
}

impl ContextExecutionResourcesSnapshot {
    pub fn from_components(
        background_jobs: Vec<ExecutionJobRecord>,
        execution_targets: Vec<ExecutionTargetRecord>,
        target_authorizations: Vec<ExecutionTargetAuthorizationRecord>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        use sha2::{Digest, Sha256};

        let canonical =
            serde_json::to_vec(&(&background_jobs, &execution_targets, &target_authorizations))?;
        let revision = format!("sha256:{:x}", Sha256::digest(canonical));
        Ok(Self {
            revision,
            background_jobs,
            execution_targets,
            target_authorizations,
        })
    }
}

/// Hot Context directory read model. Implementations must return all
/// components from one database statement snapshot and keep every collection
/// deterministically ordered so the content revision is backend-independent.
#[async_trait::async_trait]
pub trait ContextRuntimeSnapshotStore: Send + Sync {
    /// Stable, low-cardinality backend identity used by Runtime metrics.  A
    /// lightweight test double may keep the default, while production Stores
    /// must override it so SQLite and PostgreSQL regressions remain visible
    /// independently.
    fn storage_backend_name(&self) -> &'static str {
        "unknown"
    }

    async fn read_context_runtime_directory_snapshot(
        &self,
        request: &ContextRuntimeDirectoryRequest,
    ) -> Result<Option<ContextRuntimeDirectorySnapshot>, Box<dyn std::error::Error + Send + Sync>>;

    /// Reads the exact bounded scheduler graph used by one Context build from
    /// one database statement snapshot. `delivery_thread_ids` are explicit
    /// completion-delivery roots and are sorted by stable identity; terminal
    /// history is otherwise returned in chronological projection order.
    async fn read_context_runtime_scheduler_snapshot(
        &self,
        context_id: &str,
        delivery_thread_ids: &[String],
        recent_terminal_limit: usize,
        group_limit: usize,
    ) -> Result<ContextRuntimeSchedulerSnapshot, Box<dyn std::error::Error + Send + Sync>>;

    /// Reads all persisted causal facts needed to materialize one Activation
    /// focus from one statement snapshot.
    async fn read_context_activation_causality_snapshot(
        &self,
        context_id: &str,
        activation_id: &str,
        root_turn_id: &str,
        trigger_event_id: &str,
    ) -> Result<ContextActivationCausalitySnapshot, Box<dyn std::error::Error + Send + Sync>>;

    async fn read_context_execution_resources_snapshot(
        &self,
        context_id: &str,
        principal_id: Option<&str>,
        target_limit: usize,
        authorization_limit: usize,
    ) -> Result<ContextExecutionResourcesSnapshot, Box<dyn std::error::Error + Send + Sync>>;
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MindSnapshotRecord {
    pub id: String,
    pub context_id: String,
    pub revision: u64,
    pub state: serde_json::Value,
    pub state_hash: String,
    pub head_event_id: String,
    pub created_at: DateTime<Utc>,
}

/// Native, bounded operator read model for an authoritative Context state.
///
/// Runtime and operator surfaces use this type instead of exposing the
/// retired Projection vocabulary merely to display a Context revision.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextStateSummary {
    pub context_id: String,
    pub revision: u64,
    pub updated_at: DateTime<Utc>,
}

/// Runtime-facing authority for Morphz's structured Context state.
///
/// This deliberately excludes every opaque JSON Projection operation. A
/// Runtime wired as `dyn ContextStore` cannot accidentally read, initialize,
/// or commit the retired representation. SQLite and PostgreSQL implement this
/// authority directly; legacy Projection APIs exist only at explicit migration
/// and frozen A/B test boundaries.
#[async_trait::async_trait]
pub trait ContextStore: Send + Sync {
    async fn cognitive_capture_head(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>;
    async fn commit_cognitive_snapshot(
        &self,
        prepared: &crate::memory::cognitive_snapshot::Prepared,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>;
    async fn read_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<crate::memory::cognitive_snapshot::Snapshot, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        page: &crate::memory::cognitive_snapshot::Directory,
    ) -> Result<crate::memory::cognitive_snapshot::Page, Box<dyn std::error::Error + Send + Sync>>;
    async fn release_cognitive_snapshot(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        id: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;

    async fn existing_cognitive_capture(
        &self,
        capture: &crate::memory::cognitive_snapshot::Capture,
    ) -> Result<
        Option<crate::memory::cognitive_snapshot::Receipt>,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn commission_cognitive_branch(
        &self,
        request: &crate::memory::cognitive_branch::Commission,
    ) -> Result<crate::memory::cognitive_branch::Handoff, Box<dyn std::error::Error + Send + Sync>>;
    async fn cognitive_branch_policy(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::memory::cognitive_branch::BranchPolicy>,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn cognitive_branch_materials(
        &self,
        context_id: &str,
        ids: &[String],
    ) -> Result<Vec<(String, String)>, Box<dyn std::error::Error + Send + Sync>>;

    async fn register_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        project: &crate::memory::fork_workspace::YaoProject,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>>;
    async fn revoke_fork_project(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        handle: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn operate_fork_workspace(
        &self,
        call: &crate::memory::fork_workspace::WorkspaceCall,
    ) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>>;

    async fn seed_delegated_context(
        &self,
        request: &crate::memory::cognitive_branch::DelegationSeed,
    ) -> Result<crate::context_store::ContextStateHead, Box<dyn std::error::Error + Send + Sync>>;

    async fn audit_cognitive_branch(
        &self,
        scope: &crate::memory::cognitive_snapshot::Scope,
        request: &crate::memory::cognitive_branch::AuditRequest,
    ) -> Result<crate::memory::cognitive_branch::AuditPage, Box<dyn std::error::Error + Send + Sync>>;

    async fn end_branch_retention(
        &self,
        request: &crate::memory::cognitive_branch::EndRetention,
    ) -> Result<
        crate::memory::cognitive_branch::RetentionReceipt,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn page_branch_recall(
        &self,
        request: &crate::memory::RecallDocumentSearchRequest,
        seek: Option<&crate::memory::cognitive_branch::BranchSeek>,
    ) -> Result<
        crate::memory::cognitive_branch::BranchMatches,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn cognitive_dispatch_pending(
        &self,
        ctx: &str,
        session: &str,
        activation: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_context_state(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::context_store::ContextStateRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn get_context_state_head(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::context_store::ContextStateHead>,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn get_context_frame_graph(
        &self,
        context_id: &str,
    ) -> Result<
        Option<crate::context_store::ContextFrameGraphRecord>,
        Box<dyn std::error::Error + Send + Sync>,
    >;

    async fn list_context_state_summaries(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextStateSummary>, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_latest_context_snapshot(
        &self,
        context_id: &str,
    ) -> Result<Option<MindSnapshotRecord>, Box<dyn std::error::Error + Send + Sync>> {
        self.get_context_snapshot_at_or_before(context_id, i64::MAX as u64)
            .await
    }

    /// Resolve a recovery anchor at the captured Mind frontier, never at
    /// today's head. The caller must verify the anchor and the replay tail.
    async fn get_context_snapshot_at_or_before(
        &self,
        context_id: &str,
        revision: u64,
    ) -> Result<Option<MindSnapshotRecord>, Box<dyn std::error::Error + Send + Sync>>;

    /// One bounded, ordered replay step. An oversized entry is an error,
    /// never end-of-stream. The captured head sequence is inclusive.
    async fn next_mind_transaction(
        &self,
        context_id: &str,
        after: u64,
        through: u64,
    ) -> Result<Option<crate::event::Event>, Box<dyn std::error::Error + Send + Sync>> {
        let _ = (context_id, after, through);
        Err("Store does not support bounded Mind recovery".into())
    }

    #[allow(clippy::too_many_arguments)]
    async fn initialize_context_state(
        &self,
        context_id: &str,
        state: &crate::context_state::MindState,
        commitment: &crate::context_store::ContextStateCommitment,
        head_event_id: Option<&str>,
        recall_documents: &[RecallDocument],
    ) -> Result<crate::context_store::ContextStateRecord, Box<dyn std::error::Error + Send + Sync>>;

    #[allow(clippy::too_many_arguments)]
    async fn commit_context_mutation_transaction(
        &self,
        event: &crate::event::Event,
        attention_updates: &[SessionAttentionUpdate],
        session_projection: &SessionProjectionMutation,
        mutation_plan: &crate::context_store::ContextMutationPlan,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<crate::context_store::ContextStateCommit, Box<dyn std::error::Error + Send + Sync>>;

    #[allow(clippy::too_many_arguments)]
    async fn commit_context_seed_transaction(
        &self,
        event: &crate::event::Event,
        target_context_id: &str,
        source_context_id: &str,
        source_version: u64,
        source_state_hash: &str,
        projection_kind: &str,
        next_state: &crate::context_state::MindState,
        next_commitment: &crate::context_store::ContextStateCommitment,
        recall_documents: &[RecallDocument],
    ) -> Result<crate::context_store::ContextStateCommit, Box<dyn std::error::Error + Send + Sync>>;
}
