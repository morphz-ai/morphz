use super::*;
use crate::memory::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Runtime availability state of one configured model-provider account.
///
/// This is operational state rather than configuration or model-visible
/// memory.  It is persisted so restarts and multiple Runtime workers make the
/// same routing decision instead of reviving an invalid or cooling account.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderAccountStatus {
    Ready,
    Refreshing,
    RateLimited,
    QuotaExhausted,
    Cooldown,
    Invalid,
    Revoked,
    Disabled,
}

impl ProviderAccountStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Refreshing => "refreshing",
            Self::RateLimited => "rate_limited",
            Self::QuotaExhausted => "quota_exhausted",
            Self::Cooldown => "cooldown",
            Self::Invalid => "invalid",
            Self::Revoked => "revoked",
            Self::Disabled => "disabled",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "ready" => Ok(Self::Ready),
            "refreshing" => Ok(Self::Refreshing),
            "rate_limited" => Ok(Self::RateLimited),
            "quota_exhausted" => Ok(Self::QuotaExhausted),
            "cooldown" => Ok(Self::Cooldown),
            "invalid" => Ok(Self::Invalid),
            "revoked" => Ok(Self::Revoked),
            "disabled" => Ok(Self::Disabled),
            other => Err(format!("unknown Provider Account status '{other}'")),
        }
    }

    pub fn is_selectable(self, cooldown_until: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
        match self {
            Self::Ready => true,
            Self::Cooldown | Self::RateLimited => cooldown_until.is_some_and(|until| until <= now),
            Self::Refreshing
            | Self::QuotaExhausted
            | Self::Invalid
            | Self::Revoked
            | Self::Disabled => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderAccountStateRecord {
    pub account_id: String,
    pub revision: u64,
    pub status: ProviderAccountStatus,
    pub cooldown_until: Option<DateTime<Utc>>,
    pub last_error_kind: Option<String>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// Runtime health observed for one Auth Account on one Model Route.
///
/// Authentication and operator authority remain account-global in
/// `ProviderAccountStateRecord`. Rate limits, model quota and transient
/// cooldowns belong here so one physical model cannot fence every other
/// model that happens to share the same gateway credential.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderRouteAccountStateRecord {
    pub route_id: String,
    pub account_id: String,
    pub revision: u64,
    pub status: ProviderAccountStatus,
    pub cooldown_until: Option<DateTime<Utc>>,
    pub last_error_kind: Option<String>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderAccountStateMutation {
    pub expected_revision: Option<u64>,
    pub status: ProviderAccountStatus,
    pub cooldown_until: Option<DateTime<Utc>>,
    pub last_error_kind: Option<String>,
    pub mark_used: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderAccountAffinityRecord {
    pub route_id: String,
    pub scope_key: String,
    pub account_id: String,
    pub revision: u64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderRefreshLeaseRecord {
    pub account_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub lease_expires_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

// Numeric placeholders work on both stores. Test the very same statement with EXPLAIN.
pub(crate) const OBSERVED_MEDIA_SQL: &str =
    "SELECT input_modalities_json FROM provider_model_catalog
    WHERE provider_instance_id = $1 AND auth_account_id = $2 AND physical_model = $3
    AND protocol = $4 AND adapter_id = $5 AND adapter_version = $6
    AND media_endpoint_hash = $7 AND input_modalities_json IS NOT NULL";

pub(crate) fn catalog_within_budget(models: &[String]) -> bool {
    models.len() <= 4096 && models.iter().all(|id| id.len() <= 512)
}

/// One physical model observed from a Provider's remote catalog.
///
/// This projection is deliberately separate from the operator-authored
/// `ModelRouteConfig`: a remote catalog may change at any time, while aliases
/// and routing policy must remain stable and reviewable.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderModelCatalogRecord {
    pub provider_instance_id: String,
    pub auth_account_id: String,
    pub physical_model: String,
    pub adapter_id: String,
    pub adapter_version: String,
    pub protocol: String,
    pub source: String,
    pub observed_at: DateTime<Utc>,
}

/// Operator-authored Provider Account access for one durable Agent.
///
/// `account_id` identifies an Auth Account from the Runtime Provider catalog.
/// The binding deliberately belongs to the Agent rather than to a Principal:
/// every Principal interacting with this Agent uses the Agent operator's
/// Provider policy unless a future, explicit delegation protocol says
/// otherwise.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentProviderBindingRecord {
    pub agent_id: String,
    pub account_id: String,
    pub bound_at: DateTime<Utc>,
}

/// `Inherit` follows the operator's live Runtime account catalog. `Restricted`
/// is an explicit allowlist, including an intentionally empty one. Old policy
/// payloads default to Restricted so upgrades never widen existing authority.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentProviderPolicyMode {
    Inherit,
    #[default]
    Restricted,
}

#[derive(Debug)]
pub struct AgentProviderPolicyRevisionConflict {
    pub current_revision: u64,
}

impl std::fmt::Display for AgentProviderPolicyRevisionConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Agent Provider policy revision conflict: current={}",
            self.current_revision
        )
    }
}

impl std::error::Error for AgentProviderPolicyRevisionConflict {}

impl AgentProviderPolicyMode {
    pub fn parse(value: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        match value {
            "inherit" => Ok(Self::Inherit),
            "restricted" => Ok(Self::Restricted),
            _ => Err(format!("Unknown Agent Provider policy mode '{value}'").into()),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::Restricted => "restricted",
        }
    }
}

/// Complete durable Provider Account policy for one Agent. Inherited policies
/// store exclusions rather than a copied catalog, so newly configured accounts
/// are available immediately while an operator's unbind survives restarts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentProviderBindingSet {
    pub agent_id: String,
    pub revision: u64,
    #[serde(default)]
    pub mode: AgentProviderPolicyMode,
    #[serde(default)]
    pub excluded_accounts: Vec<String>,
    pub bindings: Vec<AgentProviderBindingRecord>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Durable Agent-to-Provider-Account authority.
///
/// Provider definitions, endpoints and credentials remain in the Provider
/// catalog/Secret Store. This boundary records only which reusable Auth
/// Accounts one Agent is allowed to use.
#[async_trait::async_trait]
pub trait AgentProviderBindingStore: Send + Sync {
    /// Initialize one Agent policy exactly once. Concurrent/repeated calls are
    /// idempotent and never overwrite an already initialized policy.
    async fn initialize_agent_provider_bindings(
        &self,
        agent_id: &str,
        account_ids: &[String],
    ) -> Result<AgentProviderBindingSet, Box<dyn std::error::Error + Send + Sync>> {
        self.initialize_agent_provider_policy(
            agent_id,
            AgentProviderPolicyMode::Restricted,
            account_ids,
        )
        .await
    }

    async fn initialize_agent_provider_policy(
        &self,
        agent_id: &str,
        mode: AgentProviderPolicyMode,
        account_ids: &[String],
    ) -> Result<AgentProviderBindingSet, Box<dyn std::error::Error + Send + Sync>>;

    /// Atomically replace an operator-authored policy. Inherit requires an
    /// empty allowlist and resets exclusions; an optional revision fences a
    /// stale management request. Repeating an identical policy is a no-op.
    async fn set_agent_provider_policy(
        &self,
        agent_id: &str,
        mode: AgentProviderPolicyMode,
        account_ids: &[String],
        expected_revision: Option<u64>,
    ) -> Result<AgentProviderBindingSet, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_agent_provider_bindings(
        &self,
        agent_id: &str,
    ) -> Result<Option<AgentProviderBindingSet>, Box<dyn std::error::Error + Send + Sync>>;

    /// Resolve a Context to its owning Agent and Provider policy. `None`
    /// means that the Context itself is not durable. Inherited policy records
    /// contain no copied grants: callers resolve them against a catalog snapshot.
    async fn get_context_agent_provider_bindings(
        &self,
        context_id: &str,
    ) -> Result<Option<AgentProviderBindingSet>, Box<dyn std::error::Error + Send + Sync>>;

    async fn bind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> Result<AgentProviderBindingSet, Box<dyn std::error::Error + Send + Sync>>;

    async fn unbind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> Result<AgentProviderBindingSet, Box<dyn std::error::Error + Send + Sync>>;

    /// Explicit references only. Inheritance follows catalog removal and
    /// must not prevent an operator from deleting an unreferenced account.
    async fn list_provider_account_agent_bindings(
        &self,
        account_id: &str,
    ) -> Result<Vec<AgentProviderBindingRecord>, Box<dyn std::error::Error + Send + Sync>>;
}

#[async_trait::async_trait]
pub trait ProviderModelCatalogStore: Send + Sync {
    // Catalog replacement is an atomic persistence boundary whose provenance fields must remain
    // explicit rather than being partially defaulted by callers.
    #[allow(clippy::too_many_arguments)]
    async fn replace_provider_model_catalog(
        &self,
        provider_instance_id: &str,
        auth_account_id: &str,
        adapter_id: &str,
        adapter_version: &str,
        protocol: &str,
        source: &str,
        physical_models: &[String],
        observed_at: DateTime<Utc>,
    ) -> Result<Vec<ProviderModelCatalogRecord>, Box<dyn std::error::Error + Send + Sync>> {
        self.replace_observed_model_catalog(
            provider_instance_id,
            auth_account_id,
            adapter_id,
            adapter_version,
            protocol,
            source,
            physical_models,
            observed_at,
            "",
            &Default::default(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn replace_observed_model_catalog(
        &self,
        provider_instance_id: &str,
        auth_account_id: &str,
        adapter_id: &str,
        adapter_version: &str,
        protocol: &str,
        source: &str,
        physical_models: &[String],
        observed_at: DateTime<Utc>,
        endpoint: &str,
        profiles: &std::collections::BTreeMap<String, crate::config::ProviderModelConfig>,
    ) -> Result<Vec<ProviderModelCatalogRecord>, Box<dyn std::error::Error + Send + Sync>>;

    async fn list_provider_model_catalog(
        &self,
    ) -> Result<Vec<ProviderModelCatalogRecord>, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable authority for multi-account routing and OAuth refresh fencing.
#[async_trait::async_trait]
pub trait ProviderAccountStateStore: Send + Sync {
    /// One authorized, selected physical model. Never enumerate a catalog for inference.
    async fn observed_input_modalities(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
    ) -> Result<Option<Vec<crate::config::InputModality>>, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_provider_account_state(
        &self,
        account_id: &str,
    ) -> Result<Option<ProviderAccountStateRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn put_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Compare-and-set a Provider Account state. Unlike the compatibility
    /// `put` operation above, `None` explicitly means that the row must not
    /// exist. Runtime observations use this to avoid overwriting newer
    /// operator or OAuth authority changes.
    async fn compare_and_set_provider_account_state(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        status: ProviderAccountStatus,
        cooldown_until: Option<DateTime<Utc>>,
        last_error_kind: Option<&str>,
        mark_used: bool,
    ) -> Result<ProviderAccountStateRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
    ) -> Result<Option<ProviderRouteAccountStateRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn compare_and_set_provider_route_account_state(
        &self,
        route_id: &str,
        account_id: &str,
        mutation: ProviderAccountStateMutation,
    ) -> Result<ProviderRouteAccountStateRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Delete every durable row owned by an Auth Account. OAuth setup uses
    /// this only to migrate records created by older, pre-commit flows.
    async fn delete_provider_account_records(
        &self,
        account_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
    ) -> Result<Option<ProviderAccountAffinityRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn put_provider_account_affinity(
        &self,
        route_id: &str,
        scope_key: &str,
        account_id: &str,
    ) -> Result<ProviderAccountAffinityRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_provider_refresh_lease(
        &self,
        account_id: &str,
        owner_id: &str,
        lease_expires_at: DateTime<Utc>,
    ) -> Result<Option<ProviderRefreshLeaseRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn release_provider_refresh_lease(
        &self,
        account_id: &str,
        generation: u64,
        owner_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
}

/// Whether one Store is owned by exactly one Runtime process or coordinates
/// multiple independent Runtime workers. Startup recovery depends on this
/// physical fact: a shared worker must never treat another worker's live lease
/// as evidence of a crash merely because it has just started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerCoordinationMode {
    ExclusiveProcess,
    /// Multiple Runtime processes coordinate through one Store on the same
    /// physical host. A live lease is authoritative, but the operating system
    /// can prove that a local claimant process has exited and allow immediate
    /// recovery without waiting for the lease deadline.
    SharedHostLeases,
    /// Multiple Runtime workers may live on different hosts. The database
    /// lease/heartbeat is the only portable liveness authority.
    SharedLeases,
}

/// Cutoffs for bounded cleanup of records that are explicitly transient and
/// have already lost all authority. Persisted Events and Runtime outcomes are
/// intentionally outside this policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransientStorageRetention {
    pub expired_edge_credentials_before: DateTime<Utc>,
    pub batch_limit: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageMaintenanceReport {
    pub expired_pairing_codes_deleted: u64,
    pub expired_challenges_deleted: u64,
}

/// Bounded, auditable storage hygiene. Implementations may delete only the
/// transient classes named by `StorageMaintenanceReport`; durable domain history
/// is governed by separate product retention decisions.
#[async_trait::async_trait]
pub trait StorageMaintenanceStore: Send + Sync {
    async fn readiness_probe(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;

    async fn prune_transient_storage(
        &self,
        policy: TransientStorageRetention,
    ) -> Result<StorageMaintenanceReport, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable Context-scoped capability modes. Cognitive Coordination uses its
/// binding as the default route for new ordinary user turns: enabled means
/// required network evaluation before local synthesis. This is deliberately
/// separate from Session model routing metadata and from the Agent-owned Mind.
#[async_trait::async_trait]
pub trait ContextCapabilityBindingStore: Send + Sync {
    async fn list_context_capability_bindings(
        &self,
        context_id: &str,
    ) -> Result<Vec<ContextCapabilityBindingRecord>, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> Result<Option<ContextCapabilityBindingRecord>, Box<dyn std::error::Error + Send + Sync>>;

    /// Compare-and-swap one binding. A missing binding has revision zero.
    async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> Result<ContextCapabilityBindingMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Durable Assignment lifecycle. Assignment identity and contract are
/// immutable after creation; status transitions are revision-fenced so a late
/// result cannot overwrite cancellation or another terminal outcome.
#[async_trait::async_trait]
pub trait WorkAssignmentStore: Send + Sync {
    async fn create_work_assignment(
        &self,
        assignment: NewWorkAssignment,
    ) -> Result<WorkAssignmentCreateResult, Box<dyn std::error::Error + Send + Sync>>;

    async fn get_work_assignment(
        &self,
        id: &str,
    ) -> Result<Option<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>>;

    async fn list_context_work_assignments(
        &self,
        context_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>>;

    async fn list_agent_work_assignments(
        &self,
        agent_id: &str,
        kind: Option<&str>,
        include_terminal: bool,
        limit: usize,
    ) -> Result<Vec<WorkAssignmentRecord>, Box<dyn std::error::Error + Send + Sync>>;

    async fn update_work_assignment(
        &self,
        id: &str,
        mutation: WorkAssignmentMutation,
    ) -> Result<WorkAssignmentMutationResult, Box<dyn std::error::Error + Send + Sync>>;
}

/// Complete durable authority required by one Morphz Runtime worker.
///
/// This capability composition keeps Runtime assembly independent from a
/// concrete database. One implementation must provide every capability so
/// atomic commits never cross unrelated persistence systems.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoragePoolMetricsSnapshot {
    pub backend: String,
    pub size: u32,
    pub idle: usize,
    pub max_connections: u32,
}

/// Caller-owned, versioned read-only Context Custom; deliberately outside Mind.
#[async_trait::async_trait]
pub trait CustomStore: Send + Sync {
    async fn custom_metadata_page(
        &self,
        _agent: &str,
        _scope: Option<&str>,
        _cursor: Option<&str>,
        _limit: usize,
    ) -> Result<crate::context::CustomPage, Box<dyn std::error::Error + Send + Sync>> {
        Err("indexed Custom directory is not implemented".into())
    }

    async fn get_custom(
        &self,
        key: &crate::context::CustomKey,
    ) -> Result<Option<crate::context::Custom>, Box<dyn std::error::Error + Send + Sync>>;
    /// Read an immutable authoring revision in this exact key/scope, never the
    /// current head. Revision zero denotes absence and returns None.
    async fn get_custom_revision(
        &self,
        key: &crate::context::CustomKey,
        revision: u64,
    ) -> Result<Option<crate::context::Custom>, Box<dyn std::error::Error + Send + Sync>>;
    /// Only this exact scope is returned. `None` lists public entries, never private data.
    async fn list_custom(
        &self,
        agent_id: &str,
        principal_scope: Option<&str>,
    ) -> Result<Vec<crate::context::Custom>, Box<dyn std::error::Error + Send + Sync>>;
    async fn put_custom(
        &self,
        command: crate::context::PutCustomCommand,
        actor_authority_id: &str,
    ) -> Result<crate::context::CustomMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Atomically freezes the latest public + exact initiating-Principal versions,
    /// or returns the already bound immutable manifest. Never follows heads again.
    /// Threads inside a blank Delegation Context (including descendants) bind
    /// an empty manifest instead; isolation must survive later Threads/restarts.
    async fn bind_thread_custom(
        &self,
        thread_id: &str,
    ) -> Result<crate::context::ThreadCustomManifest, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_thread_custom(
        &self,
        thread_id: &str,
    ) -> Result<
        Option<crate::context::ThreadCustomManifest>,
        Box<dyn std::error::Error + Send + Sync>,
    >;
}

/// Exact packages required by unfinished durable work, read in one database
/// snapshot. Historical bindings alone do not keep executables installed.
#[async_trait::async_trait]
pub trait HarnessRetentionStore: Send + Sync {
    async fn required_harnesses(
        &self,
    ) -> Result<Vec<crate::harness::ExactHarnessRef>, Box<dyn std::error::Error + Send + Sync>>;
}

#[async_trait::async_trait]
pub trait AttachmentStageIndexStore: Send + Sync {
    async fn stage_index_ready(
        &self,
        root: &str,
    ) -> Result<bool, crate::memory::product_page::Error>;
    async fn complete_stage_index(
        &self,
        root: &str,
    ) -> Result<(), crate::memory::product_page::Error>;
    async fn upsert_stage_locator(
        &self,
        locator: &crate::memory::stage_index::StageLocator,
    ) -> Result<(), crate::memory::product_page::Error>;
    async fn delete_stage_locator(
        &self,
        root: &str,
        session: &str,
        stage: &str,
    ) -> Result<(), crate::memory::product_page::Error>;
    async fn stage_locator_page(
        &self,
        root: &str,
        filter: crate::memory::stage_index::StageLocatorFilter<'_>,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::stage_index::StageLocator>,
        crate::memory::product_page::Error,
    >;
}

pub trait RuntimeStore:
    AttachmentStageIndexStore
    + EventStore
    + terminal::TerminalStore
    + SessionTimelineStore
    + TimerStore
    + ExecutionTargetStore
    + ExecutionTargetAuthorizationStore
    + EdgeExecutionStore
    + ExecutionJobStore
    + PlanExecutionStore
    + ActionGroupStore
    + ApprovalStore
    + CapabilityLeaseStore
    + ExecutionApprovalStore
    + SessionStore
    + ObjectiveStore
    + ContextStore
    + SessionProjectionStore
    + RecallProjectionStore
    + CognitiveClockStore
    + AgentProviderBindingStore
    + CustomStore
    + ProviderAccountStateStore
    + ProviderModelCatalogStore
    + StorageMaintenanceStore
    + HarnessRetentionStore
    + ContextCapabilityBindingStore
    + WorkAssignmentStore
    + ContextRuntimeSnapshotStore
    + crate::scheduler::SchedulerDependencyStore
    + Send
    + Sync
{
    fn worker_coordination_mode(&self) -> WorkerCoordinationMode;

    fn storage_pool_metrics(&self) -> Option<StoragePoolMetricsSnapshot> {
        None
    }
}
