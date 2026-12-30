use super::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

/// Stable logical destination for physical tools. A Target is not a Worker or
/// a live network connection: it survives process replacement and may be
/// provided by an in-process executor, an Edge Node or a managed route.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionTargetKind {
    InProcessLocal,
    EdgeNode,
    ManagedSsh,
    ManagedCloudWorker,
}

impl ExecutionTargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InProcessLocal => "in_process_local",
            Self::EdgeNode => "edge_node",
            Self::ManagedSsh => "managed_ssh",
            Self::ManagedCloudWorker => "managed_cloud_worker",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "in_process_local" => Some(Self::InProcessLocal),
            "edge_node" => Some(Self::EdgeNode),
            "managed_ssh" => Some(Self::ManagedSsh),
            "managed_cloud_worker" => Some(Self::ManagedCloudWorker),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionTargetStatus {
    Online,
    Offline,
    Disabled,
}

impl ExecutionTargetStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Offline => "offline",
            Self::Disabled => "disabled",
        }
    }

    pub fn accepts_jobs(self) -> bool {
        self == Self::Online
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "online" => Some(Self::Online),
            "offline" => Some(Self::Offline),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionTargetRecord {
    pub id: String,
    pub revision: u64,
    pub owner_principal_id: Option<String>,
    pub provider_node_id: Option<String>,
    pub kind: ExecutionTargetKind,
    pub name: String,
    pub status: ExecutionTargetStatus,
    pub platform: Option<String>,
    pub workspace_root: Option<String>,
    pub capabilities: Vec<String>,
    pub metadata: serde_json::Value,
    pub policy_digest: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_seen_at: Option<DateTime<Utc>>,
}

/// Registration/heartbeat projection supplied by the authoritative Target
/// provider. Credential material is forbidden from `metadata`; only opaque
/// local references may be published by future remote backends.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionTargetRegistration {
    pub id: String,
    pub owner_principal_id: Option<String>,
    pub provider_node_id: Option<String>,
    pub kind: ExecutionTargetKind,
    pub name: String,
    pub status: ExecutionTargetStatus,
    pub platform: Option<String>,
    pub workspace_root: Option<String>,
    pub capabilities: Vec<String>,
    pub metadata: serde_json::Value,
    pub policy_digest: String,
    pub last_seen_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionTargetFilter {
    pub owner_principal_id: Option<String>,
    pub owner_principal_is_null: bool,
    /// Includes unowned shared Targets as well as those owned by this
    /// Principal. This is distinct from the exact owner filter above.
    pub visible_to_principal_id: Option<String>,
    pub provider_node_id: Option<String>,
    pub provider_node_is_null: bool,
    pub kind: Option<ExecutionTargetKind>,
    pub status: Option<ExecutionTargetStatus>,
    #[serde(default)]
    pub exclude_browser_edge: bool,
    /// Browser device discovery is restricted to an exact owned Session.
    #[serde(default)]
    pub browser_session_id: Option<String>,
    pub limit: Option<usize>,
}

impl ExecutionTargetRegistration {
    /// Only a native Runtime bootstrap may bind the pre-created local row.
    /// Ordinary registration / heartbeat callers never supply this proof.
    pub(crate) fn binds_initial_local_owner(
        &self,
        current: &ExecutionTargetRecord,
        bootstrap_owner: Option<&str>,
    ) -> bool {
        bootstrap_owner.is_some()
            && self.owner_principal_id.as_deref() == bootstrap_owner
            && self.id == crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
            && current.id == self.id
            && self.kind == ExecutionTargetKind::InProcessLocal
            && current.kind == self.kind
            && self.provider_node_id.is_none()
            && current.provider_node_id.is_none()
            && current.owner_principal_id.is_none()
    }

    /// Provider announcements can refresh the descriptor and liveness.
    /// Retain the name saved through the separate presentation operation.
    pub(crate) fn retain_display_name(&mut self, current: Option<&ExecutionTargetRecord>) {
        if let Some(metadata) = self.metadata.as_object_mut() {
            metadata.remove("user_display_name");
            if let Some(name) = current.and_then(|target| target.metadata.get("user_display_name"))
            {
                metadata.insert("user_display_name".into(), name.clone());
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ExecutionTargetMutation {
    Updated(ExecutionTargetRecord),
    Conflict { current: ExecutionTargetRecord },
    NotFound,
}

/// Optional narrowing layer below Principal ownership. A Target without any
/// authorization history remains available to its owner. Once the first
/// scoped authorization is created, only matching active scopes may use it;
/// revoking the last authorization therefore closes the Target instead of
/// accidentally restoring owner-wide access.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionTargetAuthorizationScope {
    Agent,
    Context,
    Thread,
}

impl ExecutionTargetAuthorizationScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Context => "context",
            Self::Thread => "thread",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "agent" => Some(Self::Agent),
            "context" => Some(Self::Context),
            "thread" => Some(Self::Thread),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionTargetAuthorizationStatus {
    Active,
    Revoked,
}

impl ExecutionTargetAuthorizationStatus {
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
pub struct ExecutionTargetAuthorizationRecord {
    pub id: String,
    pub revision: u64,
    pub target_id: String,
    pub owner_principal_id: String,
    pub scope: ExecutionTargetAuthorizationScope,
    pub scope_id: String,
    pub status: ExecutionTargetAuthorizationStatus,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub revoke_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewExecutionTargetAuthorization {
    pub id: String,
    pub target_id: String,
    pub owner_principal_id: String,
    pub scope: ExecutionTargetAuthorizationScope,
    pub scope_id: String,
}

#[derive(Debug, Clone, Default)]
pub struct ExecutionTargetAuthorizationFilter {
    pub target_id: Option<String>,
    pub owner_principal_id: Option<String>,
    pub scope: Option<ExecutionTargetAuthorizationScope>,
    pub scope_id: Option<String>,
    pub active_only: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ExecutionTargetAuthorizationMutation {
    Created(ExecutionTargetAuthorizationRecord),
    Existing(ExecutionTargetAuthorizationRecord),
    Updated(ExecutionTargetAuthorizationRecord),
    Conflict {
        current: ExecutionTargetAuthorizationRecord,
    },
    NotFound,
}

/// Durable registry for stable physical destinations. Registration is an
/// idempotent descriptor/heartbeat projection; it never carries credentials.
#[async_trait::async_trait]
pub trait ExecutionTargetStore: Send + Sync {
    async fn register_execution_target(
        &self,
        registration: ExecutionTargetRegistration,
    ) -> Result<ExecutionTargetRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Browser presentation is set by the owning Session ingress. It does not
    /// change the route revision, capabilities, or liveness of the target.
    async fn set_browser_target_name(
        &self,
        id: &str,
        principal_id: &str,
        session_id: &str,
        name: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    /// CAS on the displayed name at an exact owned target. The routing
    /// revision, liveness, and permissions are independent of presentation.
    async fn set_target_display_name(
        &self,
        id: &str,
        owner: Option<&str>,
        browser_session: Option<&str>,
        expected: Option<&str>,
        name: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_execution_target(
        &self,
        id: &str,
    ) -> Result<Option<ExecutionTargetRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Live discovery with Runtime route grants, before the page limit.
    async fn read_target_discovery_page(
        &self,
        request: crate::memory::TargetDiscoveryQuery,
    ) -> Result<crate::memory::TargetDiscoveryPage, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_execution_targets(
        &self,
        filter: ExecutionTargetFilter,
    ) -> Result<Vec<ExecutionTargetRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced administrative state transition. Heartbeats use
    /// registration; disabling a target must not be undone by a stale Node.
    async fn set_execution_target_status(
        &self,
        id: &str,
        expected_revision: u64,
        status: ExecutionTargetStatus,
    ) -> Result<ExecutionTargetMutation, Box<dyn std::error::Error + Send + Sync>>;
}

#[async_trait::async_trait]
pub trait ExecutionTargetAuthorizationStore: Send + Sync {
    async fn authorize_execution_target(
        &self,
        authorization: NewExecutionTargetAuthorization,
    ) -> Result<ExecutionTargetAuthorizationMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_execution_target_authorization(
        &self,
        id: &str,
    ) -> Result<Option<ExecutionTargetAuthorizationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_execution_target_authorizations(
        &self,
        filter: ExecutionTargetAuthorizationFilter,
    ) -> Result<Vec<ExecutionTargetAuthorizationRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Performs the physical-boundary authorization decision without
    /// materializing an arbitrarily bounded grant list. Any one of the exact
    /// Agent, Context or Thread scopes is sufficient.
    async fn has_active_execution_target_authorization(
        &self,
        target_id: &str,
        owner_principal_id: &str,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
    async fn revoke_execution_target_authorization(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ExecutionTargetAuthorizationMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// True after the Target has ever entered scoped mode, including when all
    /// grants are now revoked.
    async fn has_execution_target_authorization_history(
        &self,
        target_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>;
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionNodeStatus {
    Online,
    Offline,
    Revoked,
}

impl ExecutionNodeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Offline => "offline",
            Self::Revoked => "revoked",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "online" => Some(Self::Online),
            "offline" => Some(Self::Offline),
            "revoked" => Some(Self::Revoked),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionNodeRecord {
    pub id: String,
    pub revision: u64,
    pub owner_principal_id: String,
    pub name: String,
    pub status: ExecutionNodeStatus,
    pub device_key_fingerprint: String,
    /// Hex-encoded Ed25519 public key. This is an identity verifier, never a
    /// secret or an authorization bearer credential.
    pub device_public_key: String,
    pub protocol_version: u32,
    pub platform: Option<String>,
    pub capabilities: Vec<String>,
    pub metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_seen_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ExecutionNodeMutation {
    Updated(ExecutionNodeRecord),
    Conflict { current: ExecutionNodeRecord },
    NotFound,
}

#[derive(Debug, Clone)]
pub struct NewNodePairingCode {
    pub code_hash: String,
    pub owner_principal_id: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodePairingCodeErrorKind {
    Invalid,
    Used,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodePairingCodeError {
    pub kind: NodePairingCodeErrorKind,
}

impl NodePairingCodeError {
    pub const fn new(kind: NodePairingCodeErrorKind) -> Self {
        Self { kind }
    }
}

impl std::fmt::Display for NodePairingCodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self.kind {
            NodePairingCodeErrorKind::Invalid => "Node pairing code is invalid",
            NodePairingCodeErrorKind::Used => "Node pairing code has already been used",
            NodePairingCodeErrorKind::Expired => "Node pairing code has expired",
        })
    }
}

impl std::error::Error for NodePairingCodeError {}

pub(crate) fn is_transient_storage_contention(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(error) = current {
        let message = error.to_string().to_ascii_lowercase();
        if message.contains("database is locked")
            || message.contains("database table is locked")
            || message.contains("sqlite_busy")
            || message.contains("sqlite_locked")
            || message.contains("(code: 5)")
            || message.contains("(code: 6)")
        {
            return true;
        }
        current = error.source();
    }
    false
}

#[derive(Debug, Clone)]
pub struct PairExecutionNode {
    pub code_hash: String,
    pub node_id: String,
    pub name: String,
    pub device_key_fingerprint: String,
    pub device_public_key: String,
    pub protocol_version: u32,
    pub platform: Option<String>,
    pub capabilities: Vec<String>,
    pub metadata: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct NewExecutionNodeChallenge {
    pub id: String,
    pub node_id: String,
    pub nonce_hash: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum EdgeCommandStatus {
    Queued,
    Claimed,
    Succeeded,
    Failed,
    CancelRequested,
    Cancelled,
    Lost,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum EdgeOutputStream {
    Stdout,
    Stderr,
}

impl EdgeOutputStream {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "stdout" => Some(Self::Stdout),
            "stderr" => Some(Self::Stderr),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EdgeCommandOutputChunk {
    pub job_id: String,
    pub sequence: u64,
    pub stream: EdgeOutputStream,
    pub text: String,
    pub created_at: DateTime<Utc>,
}

impl EdgeCommandStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Claimed => "claimed",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::CancelRequested => "cancel_requested",
            Self::Cancelled => "cancelled",
            Self::Lost => "lost",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(Self::Queued),
            "claimed" => Some(Self::Claimed),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancel_requested" => Some(Self::CancelRequested),
            "cancelled" => Some(Self::Cancelled),
            "lost" => Some(Self::Lost),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::Lost
        )
    }
}

pub const EDGE_EXECUTION_AUTHORITY_KEY: &str = "__morphz_edge_authority";
pub const EDGE_PENDING_APPROVAL_ESCALATION_KEY: &str = "__morphz_edge_approval_escalation";
pub const EDGE_APPROVAL_WAIT_CLAIMED_BY: &str = "__cloud_approval_wait__";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EdgeCommandRecord {
    pub job_id: String,
    pub revision: u64,
    pub target_id: String,
    pub provider_node_id: String,
    pub tool_name: String,
    pub arguments: String,
    /// Frozen Execution Route copied from the parent Job. The Edge Node uses
    /// this authority to distinguish a local Target from a Proxy Target; it
    /// must never re-resolve the route from a later heartbeat.
    pub route: serde_json::Value,
    pub status: EdgeCommandStatus,
    pub claimed_by: Option<String>,
    pub claim_token: Option<String>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub heartbeat_at: Option<DateTime<Utc>>,
    pub side_effect_started_at: Option<DateTime<Utc>>,
    pub progress: Option<String>,
    pub output: Option<String>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewEdgeCommand {
    pub job_id: String,
    pub target_id: String,
    pub provider_node_id: String,
    pub tool_name: String,
    pub arguments: String,
    pub route: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum EdgeCommandMutation {
    Updated(EdgeCommandRecord),
    Conflict { current: EdgeCommandRecord },
    NotFound,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeReconciliationReport {
    pub nodes_marked_offline: u64,
    pub targets_marked_offline: u64,
    pub commands_requeued: u64,
    pub commands_marked_lost: u64,
    #[serde(default)]
    pub browser_job_requeued: bool,
}

/// Durable authority for the outbound Edge protocol. Pairing codes and signed
/// challenges are one-shot, short-lived connection credentials are stored
/// only as hashes, and every command transition is fenced by revision plus
/// claim token.
#[async_trait::async_trait]
pub trait EdgeExecutionStore: Send + Sync {
    async fn create_node_pairing_code(
        &self,
        pairing: NewNodePairingCode,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn pair_execution_node(
        &self,
        request: PairExecutionNode,
    ) -> Result<ExecutionNodeRecord, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_execution_node_challenge(
        &self,
        challenge: NewExecutionNodeChallenge,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
    async fn consume_execution_node_challenge(
        &self,
        node_id: &str,
        challenge_id: &str,
        nonce_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn issue_execution_node_connection_token(
        &self,
        node_id: &str,
        token_hash: &str,
        expires_at: DateTime<Utc>,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn authenticate_execution_node(
        &self,
        node_id: &str,
        device_token_hash: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn heartbeat_execution_node(
        &self,
        node_id: &str,
        platform: Option<String>,
        capabilities: Vec<String>,
        metadata: serde_json::Value,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn get_owned_execution_node(
        &self,
        _node_id: &str,
        _principal_id: &str,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>> {
        Err("owned Execution Node points are not implemented".into())
    }
    async fn list_execution_nodes(
        &self,
        owner_principal_id: &str,
    ) -> Result<Vec<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn revoke_execution_node(
        &self,
        node_id: &str,
        owner_principal_id: &str,
        expected_revision: u64,
    ) -> Result<Option<ExecutionNodeRecord>, Box<dyn std::error::Error + Send + Sync>>;
    /// Revision-fenced device-key rotation. Existing connection credentials
    /// are invalidated atomically with the public-key update.
    async fn rotate_execution_node_key(
        &self,
        node_id: &str,
        expected_revision: u64,
        device_key_fingerprint: &str,
        device_public_key: &str,
    ) -> Result<ExecutionNodeMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn create_edge_command(
        &self,
        command: NewEdgeCommand,
    ) -> Result<EdgeCommandRecord, Box<dyn std::error::Error + Send + Sync>>;
    /// Waits for a process-local Edge queue change. Durable stores may use a
    /// database notification for cross-process producers; the default sleep
    /// remains a low-frequency recovery fallback for lightweight stores.
    async fn wait_for_edge_command_change(&self, timeout: std::time::Duration) {
        tokio::time::sleep(timeout).await;
    }
    /// Hints only. On initial connection or receiver lag, the worker claims
    /// against the durable queue to close the gap.
    fn subscribe_browser_edge_jobs(&self) -> Option<tokio::sync::broadcast::Receiver<String>> {
        None
    }
    async fn get_edge_command(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn claim_edge_command(
        &self,
        provider_node_id: &str,
        worker_id: &str,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        max_in_flight: usize,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn heartbeat_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_expires_at: DateTime<Utc>,
        side_effect_started: bool,
        progress: Option<String>,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>>;
    /// Append one immutable output chunk under the active claim token. Output
    /// does not mutate Command revision, so heartbeat and pipe transport can
    /// proceed concurrently; claim-token fencing still rejects stale Workers.
    async fn append_edge_command_output(
        &self,
        job_id: &str,
        claim_token: &str,
        stream: EdgeOutputStream,
        text: &str,
    ) -> Result<EdgeCommandOutputChunk, Box<dyn std::error::Error + Send + Sync>>;
    async fn list_edge_command_output(
        &self,
        job_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<Vec<EdgeCommandOutputChunk>, Box<dyn std::error::Error + Send + Sync>>;
    async fn finish_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        status: EdgeCommandStatus,
        output: Option<String>,
        error: Option<String>,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn request_edge_command_cancel(
        &self,
        job_id: &str,
    ) -> Result<Option<EdgeCommandRecord>, Box<dyn std::error::Error + Send + Sync>>;
    async fn reconcile_edge_execution(
        &self,
        now: DateTime<Utc>,
        node_stale_before: DateTime<Utc>,
    ) -> Result<EdgeReconciliationReport, Box<dyn std::error::Error + Send + Sync>>;
    async fn escalate_edge_command_approval(
        &self,
        job_id: &str,
        expected_revision: u64,
        claim_token: &str,
        escalation: serde_json::Value,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn requeue_edge_command_with_authority(
        &self,
        job_id: &str,
        expected_revision: u64,
        authority: serde_json::Value,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>>;
    async fn cancel_waiting_edge_command(
        &self,
        job_id: &str,
        expected_revision: u64,
        error: String,
    ) -> Result<EdgeCommandMutation, Box<dyn std::error::Error + Send + Sync>>;
}

/// Authoritative lifecycle of one physical execution attempt materialized from
/// a model Action. Cancellation is requested separately: a running process is
/// not `cancelled` until an executor or reconciler proves that it stopped.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionJobStatus {
    Queued,
    WaitingApproval,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Lost,
}

impl ExecutionJobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::WaitingApproval => "waiting_approval",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Lost => "lost",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::Lost
        )
    }
}

/// Recovery policy after the Runtime loses ownership of a running Job.
/// `side_effect_started_at` determines whether the stricter branch applies.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionRetrySafety {
    /// Repeating the action with the same causal identity is safe.
    Idempotent,
    /// The Runtime must inspect external state before deciding to retry.
    ReconcileRequired,
    /// Once a side effect may have started, automatic retry is forbidden.
    AtMostOnce,
}

impl ExecutionRetrySafety {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idempotent => "idempotent",
            Self::ReconcileRequired => "reconcile_required",
            Self::AtMostOnce => "at_most_once",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionJobRecord {
    pub id: String,
    pub revision: u64,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    /// Immutable physical destination selected before the Job becomes
    /// claimable. Retries and recovery must never silently move the Action.
    pub target_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub request: serde_json::Value,
    pub status: ExecutionJobStatus,
    pub retry_safety: ExecutionRetrySafety,
    pub claimed_by: Option<String>,
    /// Opaque per-claim fencing identity. A stale worker cannot heartbeat or
    /// publish a terminal result after another control-plane mutation wins.
    pub claim_token: Option<String>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub heartbeat_at: Option<DateTime<Utc>>,
    pub approval_ref: Option<String>,
    pub side_effect_started_at: Option<DateTime<Utc>>,
    pub cancel_requested_at: Option<DateTime<Utc>>,
    pub cancel_reason: Option<String>,
    pub progress_ref: Option<String>,
    /// Semantic `check_task_after` checkpoint contract. `checkpoint_generation`
    /// is deliberately separate from `revision`: heartbeats, claims and other
    /// unrelated Job mutations bump `revision` but must not arm, validate or
    /// invalidate a checkpoint Timer.
    pub checkpoint_generation: Option<u64>,
    pub checkpoint_due_at: Option<DateTime<Utc>>,
    pub result_event_id: Option<String>,
    /// Durable references to stdout/stderr/artifacts or provider-owned result
    /// objects. Empty output is valid and is represented by an empty vector.
    pub result_refs: Vec<String>,
    pub error: Option<String>,
    pub exit_code: Option<i32>,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Lightweight, nonterminal Execution Job projection for operator/runtime
/// monitoring. Deliberately excludes the request body, result references and
/// worker fencing fields so a monitor refresh cannot deserialize large tool
/// arguments or turn an observability read into an Execution history scan.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionJobMonitorRecord {
    pub id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub context_id: String,
    pub session_id: String,
    pub target_id: String,
    pub tool_name: String,
    pub status: ExecutionJobStatus,
    pub progress_ref: Option<String>,
    pub error: Option<String>,
    pub updated_at: DateTime<Utc>,
    /// Durable `check_task_after` generation. Independent of Job revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_generation: Option<u64>,
    /// Due instant for the armed background-task checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_due_at: Option<DateTime<Utc>>,
}

impl From<ExecutionJobRecord> for ExecutionJobMonitorRecord {
    fn from(job: ExecutionJobRecord) -> Self {
        Self {
            id: job.id,
            activation_id: job.activation_id,
            thread_id: job.thread_id,
            context_id: job.context_id,
            session_id: job.session_id,
            target_id: job.target_id,
            tool_name: job.tool_name,
            status: job.status,
            progress_ref: job.progress_ref,
            error: job.error,
            updated_at: job.updated_at,
            checkpoint_generation: job.checkpoint_generation,
            checkpoint_due_at: job.checkpoint_due_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PendingApprovalJobScope {
    pub job_id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub session_id: String,
    pub target_id: String,
    pub tool_name: String,
    pub initiating_principal_id: Option<String>,
    pub allows_reusable_approval: bool,
    pub has_objective_scope: bool,
}

#[derive(Debug, Clone)]
pub struct NewExecutionJob {
    pub id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub target_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub request: serde_json::Value,
    pub retry_safety: ExecutionRetrySafety,
    pub requires_approval: bool,
}

/// One direct SDK/HTTP Artifact Transfer materialized as the same durable
/// scheduler graph used by model-originated physical work. The Store commits
/// all four authorities together so a crash cannot leave an Event without a
/// runnable Job, or a Job without its stable Thread/Activation identity.
#[derive(Debug, Clone)]
pub struct NewArtifactTransferExecution {
    pub request_event: crate::event::Event,
    pub thread: NewThread,
    pub activation: NewThreadActivation,
    pub job: NewExecutionJob,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ArtifactTransferExecutionRecord {
    pub request_event_sequence: u64,
    pub thread: ThreadRecord,
    pub activation: ThreadActivationRecord,
    pub job: ExecutionJobRecord,
}

/// Durable lifecycle of one Runtime-owned Yao plan.
///
/// A Plan Execution owns only deterministic control state. Reality-facing
/// work remains an [`ExecutionJobRecord`], and model-owned work remains a
/// Thread Activation. `Waiting` therefore always carries a typed child
/// reference rather than hiding an in-process Future.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PlanExecutionStatus {
    Queued,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Cancelled,
}

impl PlanExecutionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// Kernel primitive which must settle before a suspended plan can continue.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PlanExecutionWaitKind {
    ExecutionJob,
    ActionGroup,
    Evaluation,
    PlanExecution,
}

impl PlanExecutionWaitKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ExecutionJob => "execution_job",
            Self::ActionGroup => "action_group",
            Self::Evaluation => "evaluation",
            Self::PlanExecution => "plan_execution",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlanExecutionRecord {
    pub id: String,
    pub revision: u64,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    /// Stable causal identity of the outer `eval` Function Call.
    pub tool_call_id: String,
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    pub harness_id: Option<String>,
    pub harness_version: Option<String>,
    pub source_artifact_hash: String,
    pub ir_schema_version: u32,
    /// Validated [`crate::sexpr_eval::Program`] encoded as JSON.
    pub program_json: JsonValue,
    /// Serializable VM stack, bindings and current result.
    pub state_json: JsonValue,
    /// Language/profile budgets as they stood at the latest durable boundary.
    pub budget_json: JsonValue,
    pub status: PlanExecutionStatus,
    pub pending_kind: Option<PlanExecutionWaitKind>,
    pub pending_id: Option<String>,
    pub claimed_by: Option<String>,
    /// Opaque per-claim fence. Revision alone is not sufficient when a stale
    /// worker retained the same in-memory record across a recovery race.
    pub claim_token: Option<String>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub result_json: Option<JsonValue>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewPlanExecution {
    pub id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub tool_call_id: String,
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    pub harness_id: Option<String>,
    pub harness_version: Option<String>,
    pub source_artifact_hash: String,
    pub ir_schema_version: u32,
    pub program_json: JsonValue,
    pub state_json: JsonValue,
    pub budget_json: JsonValue,
}

#[derive(Debug, Clone, Default)]
pub struct PlanExecutionFilter {
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    pub activation_id: Option<String>,
    pub tool_call_id: Option<String>,
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    pub harness_id: Option<String>,
    pub harness_version: Option<String>,
    pub source_artifact_hash: Option<String>,
    pub status: Option<PlanExecutionStatus>,
    pub pending_kind: Option<PlanExecutionWaitKind>,
    pub lease_expires_at_or_before: Option<DateTime<Utc>>,
    pub include_terminal: bool,
    /// Keyset scans use oldest-first order so a permanently waiting prefix
    /// cannot starve later durable completions.
    pub oldest_first: bool,
    pub after_updated_at: Option<DateTime<Utc>>,
    pub after_id: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PlanExecutionMutation {
    Updated(PlanExecutionRecord),
    Existing(PlanExecutionRecord),
    Conflict {
        current: PlanExecutionRecord,
    },
    Rejected {
        current: Option<PlanExecutionRecord>,
        reason: String,
    },
    NotFound,
}

/// Atomic hand-off from deterministic Plan control to one physical Kernel Job.
///
/// Both rows become visible in the same database transaction. `existing`
/// means the exact causal hand-off had already committed before the caller
/// lost its response; callers may reconnect to `execution_job` instead of
/// materializing another physical action.
#[derive(Debug, Clone, PartialEq)]
pub struct PlanExecutionJobCommit {
    pub plan: PlanExecutionRecord,
    pub execution_job: ExecutionJobRecord,
    pub existing: bool,
}

/// Atomic hand-off from deterministic Plan control to one model-owned child
/// Evaluation.
///
/// The immutable request Event and its Signal Outbox entry are committed in
/// the same transaction that releases the Plan into
/// `waiting(evaluation, activation_id)`.  Thread/Activation materialization is
/// deliberately left to the ordinary Scheduler router: the Outbox is the
/// durable bridge across a crash between this commit and dispatch.
#[derive(Debug, Clone)]
pub struct PlanEvaluationCommit {
    pub plan: PlanExecutionRecord,
    pub request_event: crate::event::Event,
    pub activation_id: String,
    pub existing: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ExecutionJobFilter {
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    pub thread_id: Option<String>,
    /// Exact selected family, applied before the shared LIMIT.
    pub thread_ids: Vec<String>,
    /// Platform-authorized input roots, applied through the Thread relation.
    pub root_turn_ids: Vec<String>,
    /// Reader identity must be filtered in storage, not after loading history.
    pub visible_principal_id: Option<String>,
    pub include_legacy_principal: bool,
    pub activation_id: Option<String>,
    pub target_id: Option<String>,
    /// Exact physical tool identity.  Recovery and operator projections must
    /// push this predicate into the Store instead of reading every Job and
    /// filtering the durable history in memory.
    pub tool_name: Option<String>,
    pub status: Option<ExecutionJobStatus>,
    /// When no exact status is selected, terminal rows are omitted by default.
    pub include_terminal: bool,
    /// Read newest rows first so bounded observability/history queries do not
    /// return the oldest records in a long-running Context.
    pub newest_first: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct ThreadActivityFlags {
    pub thread_id: String,
    pub running: bool,
    pub runnable: bool,
    pub waiting: bool,
    pub job_count: usize,
    pub schedule_intent: Option<String>,
    pub latest_job_target_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExecutionJobMutation {
    Updated(ExecutionJobRecord),
    /// Exact replay of an already committed terminal Job/result Event pair.
    Existing(ExecutionJobRecord),
    Conflict {
        current: ExecutionJobRecord,
    },
    Rejected {
        current: ExecutionJobRecord,
        reason: String,
    },
    NotFound,
}

/// Durable result of arming one background-task checkpoint. Callers reconcile
/// process-local supervision state from this registration instead of trusting
/// local counters, so a peer or restarted Runtime cannot diverge from the
/// durable Job/Timer contract.
#[derive(Debug, Clone, PartialEq)]
pub struct ExecutionJobCheckpointRegistration {
    pub job_id: String,
    pub timer_id: String,
    pub checkpoint_generation: u64,
    pub due_at: DateTime<Utc>,
    pub check_after_secs: u64,
    pub wake_source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionJobTerminal {
    pub status: ExecutionJobStatus,
    pub result_event_id: Option<String>,
    pub result_refs: Vec<String>,
    pub error: Option<String>,
    pub exit_code: Option<i32>,
}

/// Durable coordination state for two or more sibling Actions emitted by one
/// model response. A single Action continues to use its ExecutionJob (when
/// physical) as the authoritative state and does not create a redundant
/// one-member group.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ActionGroupStatus {
    Running,
    Settled,
    Cancelled,
    Lost,
}

impl ActionGroupStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Settled => "settled",
            Self::Cancelled => "cancelled",
            Self::Lost => "lost",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Running)
    }
}

/// A Group member remains pending until its immutable ToolResult Event is
/// committed. Physical running/approval detail remains authoritative on the
/// associated ExecutionJob and is joined at read time instead of duplicated.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ActionGroupMemberStatus {
    Pending,
    Succeeded,
    Failed,
    Cancelled,
    Lost,
    Skipped,
}

impl ActionGroupMemberStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Lost => "lost",
            Self::Skipped => "skipped",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Pending)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActionGroupRecord {
    pub id: String,
    pub revision: u64,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub assistant_call_event_id: String,
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    pub objective_revision: Option<u64>,
    pub status: ActionGroupStatus,
    pub member_count: u64,
    pub terminal_member_count: u64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub settled_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct NewActionGroup {
    pub id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub assistant_call_event_id: String,
    pub objective_id: Option<String>,
    pub objective_evaluation_id: Option<String>,
    pub objective_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActionGroupMemberRecord {
    pub group_id: String,
    pub ordinal: u64,
    pub tool_call_id: String,
    pub tool_name: String,
    pub execution_job_id: Option<String>,
    pub status: ActionGroupMemberStatus,
    pub result_event_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewActionGroupMember {
    pub ordinal: u64,
    pub tool_call_id: String,
    pub tool_name: String,
    pub execution_job_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ActionGroupFilter {
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    pub activation_id: Option<String>,
    pub status: Option<ActionGroupStatus>,
    pub include_terminal: bool,
    pub newest_first: bool,
    /// Exclusive keyset cursor in the same direction as `newest_first`.
    /// Recovery callers must advance this cursor instead of repeatedly
    /// rescanning every live Group or using an unstable OFFSET.
    pub after_created_at: Option<DateTime<Utc>>,
    pub after_id: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ActionGroupMemberCommit {
    pub group: ActionGroupRecord,
    pub member: ActionGroupMemberRecord,
    /// True only for the transaction which moved the final pending member to
    /// terminal and atomically appended the Group-settled Event + Outbox.
    pub settled_now: bool,
    /// Exact replay of an already committed member/result pair.
    pub existing: bool,
}
