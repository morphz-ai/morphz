use super::errors::{SdkError, SdkErrorCode, SdkResult};
use crate::artifact::ArtifactTransferRequest;
use crate::config::ModelProtocol;
use crate::event::Event;
use crate::harness::ExactHarnessRef;
use crate::harness::HarnessBinding;
use crate::memory::MessageDispatchMode;
use crate::memory::{
    EdgeCommandStatus, EdgeOutputStream, ExecutionJobRecord, ExecutionJobStatus,
    ExecutionNodeRecord, ExecutionTargetAuthorizationScope, ExecutionTargetRegistration,
    ObjectiveRecord, QueryFilter,
};
use crate::runtime::RuntimeEventStream;
use serde::{Deserialize, Serialize};

/// Product-level OAuth setup request. Callers choose a supported service;
/// Provider and account identifiers remain an implementation detail of
/// the SDK instead of leaking into the ordinary Dashboard flow.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OAuthProviderSetup {
    pub provider_id: String,
    pub provider_adapter: String,
    pub protocol: ModelProtocol,
    pub base_url: String,
    pub account_id: String,
    pub auth_adapter: String,
    /// Optional delivery adapter for this login attempt. The durable account
    /// keeps one canonical auth adapter while compatible transports (for
    /// example Codex browser PKCE and device code) remain a user choice.
    pub login_adapter: Option<String>,
    pub credential_ref: String,
    pub secret_backend: Option<String>,
    pub account_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MessageAttachmentInput {
    pub name: String,
    pub media_type: String,
    pub data: Vec<u8>,
}

/// A typed reference carried by one user message. The caller supplies only
/// the stable identity; Runtime resolves and persists authoritative display
/// metadata after checking the current Principal's visibility boundary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MessageReferenceInput {
    Session { session_id: String },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SendMessageCommand {
    /// Trusted host only: local directories added to this request's sandbox.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub write_roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_annotations: Option<crate::response_annotations::Protocol>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_posture: Option<crate::session_io::InitialPosture>,
    #[serde(default)]
    pub input_destination: Option<crate::steering::InputDestination>,
    pub session_id: String,
    pub text: String,
    pub actor: String,
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub attachments: Vec<MessageAttachmentInput>,
    /// Durable message-input stages created before the message is submitted.
    /// Each stage is fenced to this Principal, Session, and client_message_id.
    #[serde(default)]
    pub staged_attachment_ids: Vec<String>,
    /// Stable typed references selected by the caller. Referencing a Session
    /// neither reads its transcript nor activates it; the Agent may choose to
    /// call `session_signal` after interpreting the current message.
    #[serde(default)]
    pub references: Vec<MessageReferenceInput>,
    /// Optional exact Harness selection for this ordinary Evaluation. Omit to
    /// let the model either answer normally or discover/select one lazily.
    #[serde(default)]
    pub harness: Option<crate::harness::ExactHarnessRef>,
    /// One-shot scheduling choice for this message. Omit to use the Runtime's
    /// configured default without changing that configuration.
    #[serde(default)]
    pub dispatch_mode: Option<MessageDispatchMode>,
    /// Optional one-shot logical model route for the Evaluation created by
    /// this message. It does not mutate the Session default.
    #[serde(default)]
    pub model_alias: Option<String>,
    /// Optional one-shot reasoning level for this Evaluation. It does not
    /// mutate the Session default and is validated against the selected route.
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// Optional one-shot physical Execution Target for the Dialogue Thread
    /// rooted at this message. The Runtime validates visibility and target
    /// liveness before ingress, then persists the binding on the Thread so
    /// every physical tool continuation stays on the same destination.
    #[serde(default)]
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateMessageAttachmentStageCommand {
    pub session_id: String,
    pub stage_id: String,
    pub client_message_id: String,
    pub name: String,
    pub media_type: String,
    pub size_bytes: u64,
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RetryDialogueTurnCommand {
    pub session_id: String,
    pub root_turn_id: String,
    pub expected_thread_revision: u64,
    pub expected_result_event_id: String,
    /// Caller-generated idempotency key. Retrying the HTTP request with the
    /// same key returns the same logical restart instead of advancing another
    /// generation.
    pub retry_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionEventsQuery {
    pub session_id: String,
    pub after_sequence: Option<u64>,
    /// Stable backward cursor over the immutable Event Sequence. Mutually
    /// exclusive with `after_sequence`.
    pub before_sequence: Option<u64>,
    /// Restrict the page to Events required to reconstruct the human-facing
    /// Dialogue presentation, including the durable tool-call lifecycle. The
    /// limit then means "latest N presentation Events", not "latest N
    /// arbitrary persisted Events".
    pub conversation_only: bool,
    pub limit: usize,
}

impl SessionEventsQuery {
    /// Shared pagination for participant and authenticated Operator reads.
    /// Authorization is performed by the caller before constructing this filter.
    pub(crate) fn into_filter(self) -> SdkResult<QueryFilter> {
        if self.after_sequence.is_some() && self.before_sequence.is_some() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "after_sequence and before_sequence cannot be used together",
            ));
        }
        let limit = self.limit.clamp(1, 1_000);
        Ok(QueryFilter {
            main_conversation_only: self.conversation_only,
            session_id: Some(self.session_id),
            after_sequence: self.after_sequence,
            before_sequence: self.before_sequence,
            top_k: self.after_sequence.map(|_| limit),
            latest_k: self.after_sequence.is_none().then_some(limit),
            topics: self
                .conversation_only
                .then(conversation_event_topics)
                .map(|topics| topics.iter().map(|topic| (*topic).to_string()).collect())
                .unwrap_or_default(),
            excluded_topics: vec!["chat/context_inspect".to_string()],
            ..QueryFilter::default()
        })
    }
}

pub(crate) fn conversation_event_topics() -> &'static [&'static str] {
    &[
        "chat/steering",
        "chat/user_message",
        "chat/reply",
        "chat/outbound_message",
        "session/io_output",
        "session/io_state",
        "chat/session_signal",
        "chat/progress",
        "chat/assistant_call",
        // Physical stream text is durable presentation evidence even when a
        // tool handoff, wait or cancelled Activation produces no chat/reply.
        "runtime/model_public_output",
        "runtime/dialogue_interrupted",
        // These Events are the durable fallback for the live WebSocket tool
        // lifecycle. Omitting them makes a completed call remain "running"
        // forever whenever the browser misses its live Tool Output.
        "runtime/tool_calls_selected",
        "chat/tool_output",
        "runtime/artifact_transfer_completed",
        "runtime/artifact_transfer_failed",
        "runtime/artifact_transfer_cancelled",
        "chat/cancelled",
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateNodePairingCodeCommand {
    /// Short-lived authority only. The SDK clamps this to 1..=900 seconds.
    pub expires_in_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NodePairingCode {
    pub code: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PairExecutionNodeCommand {
    pub code: String,
    pub node_id: Option<String>,
    pub name: String,
    pub device_key_fingerprint: String,
    /// Hex-encoded Ed25519 public key generated and retained by the Node.
    pub device_public_key: String,
    pub protocol_version: u32,
    pub platform: Option<String>,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PairedExecutionNode {
    pub node: ExecutionNodeRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionNodeIdentityChallenge {
    pub challenge_id: String,
    pub nonce: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectExecutionNodeCommand {
    pub challenge_id: String,
    pub nonce: String,
    /// Hex-encoded Ed25519 signature over the canonical connection proof.
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionNodeConnection {
    pub token: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RotateExecutionNodeKeyCommand {
    pub expected_revision: u64,
    pub device_key_fingerprint: String,
    /// Hex-encoded replacement Ed25519 public key. The corresponding private
    /// key never leaves the Edge Node.
    pub device_public_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionNodeHeartbeatCommand {
    pub platform: Option<String>,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    #[serde(default)]
    pub targets: Vec<ExecutionTargetRegistration>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClaimEdgeCommand {
    pub worker_id: String,
    pub lease_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HeartbeatEdgeCommand {
    pub expected_revision: u64,
    pub claim_token: String,
    pub lease_seconds: u64,
    pub side_effect_started: bool,
    pub progress: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FinishEdgeCommand {
    pub expected_revision: u64,
    pub claim_token: String,
    pub status: EdgeCommandStatus,
    pub output: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EscalateEdgeCommandApproval {
    pub expected_revision: u64,
    pub claim_token: String,
    pub escalation: crate::execution_target::EdgeApprovalEscalation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MaterializeEdgeCommandSecretsCommand {
    pub claim_token: String,
    #[serde(default)]
    pub secret_env: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MaterializedEdgeCommandSecrets {
    pub secret_env: std::collections::BTreeMap<String, String>,
}

impl std::fmt::Debug for MaterializedEdgeCommandSecrets {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("MaterializedEdgeCommandSecrets")
            .field("keys", &self.secret_env.keys().collect::<Vec<_>>())
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppendEdgeOutputCommand {
    pub claim_token: String,
    pub stream: EdgeOutputStream,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReserveEdgeBackgroundExecutionCommand {
    pub expected_parent_revision: u64,
    pub parent_claim_token: String,
    pub worker_id: String,
    pub child_claim_token: String,
    pub lease_seconds: u64,
    pub background_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EdgeBackgroundExecutionLease {
    pub job: ExecutionJobRecord,
    pub claim_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HeartbeatEdgeBackgroundExecutionCommand {
    pub expected_revision: u64,
    pub claim_token: String,
    pub lease_seconds: u64,
    pub side_effect_started: bool,
    pub progress_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FinishEdgeBackgroundExecutionCommand {
    pub claim_token: String,
    pub exit_code: i32,
    pub output: String,
    pub residual_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CancelEdgeBackgroundExecutionCommand {
    pub expected_revision: u64,
    pub claim_token: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionJobQuery {
    pub cursor: Option<String>,
    pub context_id: Option<String>,
    pub session_id: Option<String>,
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    #[serde(default)]
    pub root_turn_ids: Vec<String>,
    pub target_id: Option<String>,
    pub status: Option<ExecutionJobStatus>,
    pub include_terminal: bool,
    pub newest_first: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubmitArtifactTransferCommand {
    pub session_id: String,
    pub transfer: ArtifactTransferRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ArtifactTransferOutput {
    pub job: ExecutionJobRecord,
    pub event: Option<Event>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthorizeExecutionTargetCommand {
    pub target_id: String,
    pub scope: ExecutionTargetAuthorizationScope,
    pub scope_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ObjectiveRequestOrigin {
    Embedded,
    Cli,
    Http,
}

impl ObjectiveRequestOrigin {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::Cli => "cli",
            Self::Http => "http",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateObjectiveCommand {
    #[serde(flatten)]
    pub model_selection: crate::model_selection::ModelSelection,
    pub id: String,
    pub coordinator_session_id: String,
    pub delivery_session_id: Option<String>,
    pub parent_objective_id: Option<String>,
    pub stated_objective: String,
    pub token_budget: Option<u64>,
    pub source_event_id: String,
    pub source_origin: ObjectiveRequestOrigin,
    pub harness: Option<ExactHarnessRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateObjectiveResult {
    pub objective: ObjectiveRecord,
    pub harness_binding: Option<HarnessBinding>,
}

/// Principal-authorized stream containing Events for exactly one Session.
///
/// The Runtime Event bus is process-wide. This wrapper is the SDK security
/// boundary which prevents a caller authorized for one Session from observing
/// another Session through a wildcard subscription.
pub struct SessionEventStream {
    pub(super) inner: RuntimeEventStream,
    pub(super) session_id: String,
}

impl SessionEventStream {
    fn matches(&self, event: &Event) -> bool {
        event
            .payload
            .get("session_id")
            .and_then(serde_json::Value::as_str)
            == Some(self.session_id.as_str())
    }

    pub async fn recv(&mut self) -> Option<Event> {
        while let Some(event) = self.inner.recv().await {
            if self.matches(&event) {
                return Some(event);
            }
        }
        None
    }

    pub fn try_recv(&mut self) -> Result<Event, tokio::sync::mpsc::error::TryRecvError> {
        loop {
            let event = self.inner.try_recv()?;
            if self.matches(&event) {
                return Ok(event);
            }
        }
    }
}

/// A cloneable, transport-neutral application facade.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct SessionScheduleRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_annotations: Option<crate::response_annotations::Protocol>,
    pub id: String,
    pub intent: String,
    #[serde(default, alias = "model")]
    pub model_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub not_before: chrono::DateTime<chrono::Utc>,
    pub interval_seconds: Option<u64>,
    #[serde(default)]
    pub dependency_thread_ids: Vec<String>,
}
