//! Stable embedded SDK facade for Morphz.
//!
//! The Runtime owns scheduling and persistence. This module owns the public
//! application contract used by CLI and HTTP adapters. Ingress adapters must
//! authenticate credentials before constructing a [`PrincipalAssertion`];
//! message text is never accepted as identity evidence.

use crate::artifact::{ArtifactTransferRequest, ARTIFACT_TRANSFER_TOOL_NAME};
use crate::config::{
    remove_managed_provider_accounts_at, save_managed_auth_account_at,
    save_managed_auto_review_model_at, save_managed_evaluation_model_policy_at,
    save_managed_model_route_at, save_managed_provider_account_at,
    save_managed_provider_account_models_at, save_managed_provider_catalog_at,
    save_managed_provider_instance_at, AppConfig, AuthAccountConfig, CredentialConfig,
    ModelProtocol, ModelRouteAffinity, ModelRouteCandidateConfig, ModelRouteConfig,
    ModelRouteSelection, ProviderInstanceConfig, ProviderModelConfig,
};
pub use crate::context::{
    Custom, CustomCommandReceipt, CustomKey, CustomMutation, PutCustomCommand, ThreadCustomManifest,
};
use crate::event::Event;
use crate::execution::JobReceipt;
use crate::execution_target::{
    edge_artifact_data_channel_from_route, EdgeArtifactDataChannel, EdgeArtifactDataDirection,
};
pub use crate::harness::ExactHarnessRef;
use crate::harness::{HarnessBinding, HarnessDescriptor};
use crate::harness_package::HarnessPackage;
use crate::identity::PrincipalAssertion;
use crate::llm::{ModelRouteDiagnostic, ProviderAccountDiagnostic};
pub use crate::memory::MessageDispatchMode;
use crate::memory::{
    is_transient_storage_contention, AgentProviderBindingSet, AgentProviderPolicyMode,
    ArtifactTransferExecutionRecord, CapabilityLeaseMutation, CapabilityLeaseRecord,
    CapabilityLeaseRestriction, CognitiveContextRecord, ContextCapabilityBindingRecord,
    ContextUpdate, EdgeCommandMutation, EdgeCommandOutputChunk, EdgeCommandRecord,
    EdgeCommandStatus, EdgeOutputStream, ExecutionJobFilter, ExecutionJobRecord,
    ExecutionJobStatus, ExecutionNodeMutation, ExecutionNodeRecord, ExecutionNodeStatus,
    ExecutionTargetAuthorizationFilter, ExecutionTargetAuthorizationMutation,
    ExecutionTargetAuthorizationRecord, ExecutionTargetAuthorizationScope, ExecutionTargetFilter,
    ExecutionTargetKind, ExecutionTargetMutation, ExecutionTargetRecord,
    ExecutionTargetRegistration, ExecutionTargetStatus, NewCognitiveContext,
    NewExecutionNodeChallenge, NewExecutionTargetAuthorization, NewNodePairingCode, NewObjective,
    NewSession, NodePairingCodeError, ObjectiveRecord, PairExecutionNode, QueryFilter,
    SessionRecord, SessionUpdate, ThreadControlAction, ThreadMutation, ThreadRecord,
};
use crate::orchestrator::context::{
    ContextCommit, ContextTokenBudget, ContextView, MindProjectionAudit,
};
use crate::provider::auth::{
    OAuthAccountMetadata, OAuthLoginChallenge, OAuthLoginCompletion, OAuthLoginProgress,
    ProviderSubscriptionUsage,
};
use crate::provider::control::{
    ProviderAccountControlAction, ProviderCatalogMutationReceipt, ProviderCatalogObjectKind,
    ProviderControlSnapshot,
};
use crate::provider::routing::EffectiveProviderCatalog;
use crate::runtime::{
    AcknowledgeAttentionCommand, AttentionAcknowledgement, AttentionAcknowledgementsPage,
    ContextCapabilityBindingUpdate, ContextOverview, ContextOverviewQuery,
    ContextTokenBudgetUpdate, DialogueTurnRetryReceipt, EventHistoryPage, EventHistoryQuery,
    MessageIngressError, MessageIngressErrorKind, MessageReceipt, ModelUsagePage, ModelUsageQuery,
    MorphzRuntime, RuntimeEventStream, RuntimeOverview, RuntimeOverviewQuery, RuntimeStatus,
    SchedulerQuery, SchedulerSnapshot, SessionMessageOptions, ThreadDetail, ThreadFamily,
};
use crate::trajectory::{
    derive_training_episode, verify_bundle, verify_training_episode, AgentTrajectoryExporter,
};
pub use crate::trajectory::{
    AgentTrajectoryBundle, CommitRewardRecord, CommitVerifierResult, TrainingEpisode,
    TrainingEpisodeVerificationReport, TrajectoryExportRequest, TrajectoryVerificationReport,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

mod api_connections;
pub use api_connections::{ApiConnectionSettings, ApiConnectionUpdate};

/// Version of the supported embedded application contract.
pub const SDK_CONTRACT_VERSION: &str = "1";

fn custom_sdk_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    let code = match error.downcast_ref::<crate::context::CustomError>() {
        Some(crate::context::CustomError::Invalid(_)) => SdkErrorCode::InvalidArgument,
        Some(crate::context::CustomError::CommandReuse) => SdkErrorCode::Conflict,
        _ => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.to_string())
}

fn trajectory_commit_sdk_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    let code = match error.downcast_ref::<crate::trajectory::TrajectoryCommitError>() {
        Some(crate::trajectory::TrajectoryCommitError::NotFound(_)) => SdkErrorCode::NotFound,
        Some(crate::trajectory::TrajectoryCommitError::InvalidArgument(_)) => {
            SdkErrorCode::InvalidArgument
        }
        None => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.to_string())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SdkErrorCode {
    InvalidArgument,
    ResourceExhausted,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    Unavailable,
    CredentialMissing,
    Internal,
}

impl SdkErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArgument => "invalid_argument",
            Self::ResourceExhausted => "resource_exhausted",
            Self::Unauthorized => "unauthorized",
            Self::Forbidden => "forbidden",
            Self::NotFound => "not_found",
            Self::Conflict => "conflict",
            Self::Unavailable => "unavailable",
            Self::CredentialMissing => "credential_missing",
            Self::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SdkError {
    pub code: SdkErrorCode,
    pub message: String,
}

impl SdkError {
    pub fn new(code: SdkErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn internal(error: impl fmt::Display) -> Self {
        Self::new(SdkErrorCode::Internal, error.to_string())
    }
}

impl fmt::Display for SdkError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for SdkError {}

pub type SdkResult<T> = Result<T, SdkError>;

fn provider_diagnostic_sdk_error(error: crate::provider::ProviderError) -> SdkError {
    if error.is::<crate::provider::MissingProviderCredential>() {
        SdkError::new(
            SdkErrorCode::CredentialMissing,
            "Provider credential is missing",
        )
    } else {
        SdkError::internal(error)
    }
}

fn terminal_sdk_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    match error.downcast_ref::<crate::terminal::TerminalAccessError>() {
        Some(crate::terminal::TerminalAccessError::NotFound) => {
            SdkError::new(SdkErrorCode::NotFound, error.to_string())
        }
        Some(crate::terminal::TerminalAccessError::Forbidden) => {
            SdkError::new(SdkErrorCode::Forbidden, error.to_string())
        }
        None => SdkError::internal(error),
    }
}

fn classify_message_attachment_stage_error(
    error: crate::model_input::MessageAttachmentStageError,
) -> SdkError {
    use crate::model_input::MessageAttachmentStageErrorKind;
    let code = match error.kind {
        MessageAttachmentStageErrorKind::InvalidArgument => SdkErrorCode::InvalidArgument,
        MessageAttachmentStageErrorKind::NotFound => SdkErrorCode::NotFound,
        MessageAttachmentStageErrorKind::Forbidden => SdkErrorCode::Forbidden,
        MessageAttachmentStageErrorKind::Conflict => SdkErrorCode::Conflict,
        MessageAttachmentStageErrorKind::ResourceExhausted => SdkErrorCode::ResourceExhausted,
        MessageAttachmentStageErrorKind::Internal => SdkErrorCode::Internal,
    };
    SdkError::new(code, error.message)
}

fn classify_node_pairing_store_error(error: Box<dyn std::error::Error + Send + Sync>) -> SdkError {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error.as_ref());
    while let Some(candidate) = current {
        if let Some(pairing_error) = candidate.downcast_ref::<NodePairingCodeError>() {
            return SdkError::new(SdkErrorCode::Unauthorized, pairing_error.to_string());
        }
        current = candidate.source();
    }

    if is_transient_storage_contention(error.as_ref()) {
        tracing::warn!(
            error = %error,
            event_code = "sdk.edge_pairing.storage_unavailable",
            "Edge pairing could not acquire its durable storage write slot"
        );
        return SdkError::new(
            SdkErrorCode::Unavailable,
            "Edge pairing storage is temporarily unavailable; retry the same request",
        );
    }

    SdkError::internal(error)
}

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

fn validate_provider_catalog_snapshot(snapshot: &ProviderControlSnapshot) -> SdkResult<()> {
    let app = AppConfig {
        provider_instances: snapshot.provider_instances.clone(),
        auth_accounts: snapshot
            .auth_accounts
            .iter()
            .map(|(id, record)| (id.clone(), record.config.clone()))
            .collect(),
        model_routes: snapshot.model_routes.clone(),
        ..AppConfig::default()
    };
    EffectiveProviderCatalog::from_config(&app)
        .map(|_| ())
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
}

/// Fold catalog edits already persisted in the managed layer over the live
/// Runtime projection before validating the next edit.
fn merge_managed_provider_catalog(
    snapshot: &mut ProviderControlSnapshot,
    managed_config_path: &Path,
) -> SdkResult<()> {
    if !managed_config_path.exists() {
        return Ok(());
    }
    let contents = std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
    if contents.trim().is_empty() {
        return Ok(());
    }
    let managed: AppConfig = toml::from_str(&contents)
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
    snapshot
        .provider_instances
        .extend(managed.provider_instances);
    for (account_id, account) in managed.auth_accounts {
        snapshot.auth_accounts.insert(
            account_id,
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account,
            },
        );
    }
    snapshot.model_routes.extend(managed.model_routes);
    Ok(())
}

fn remove_accounts_from_catalog(config: &mut AppConfig, account_ids: &BTreeSet<String>) {
    let removed_credential_refs = account_ids
        .iter()
        .filter_map(|account_id| config.auth_accounts.get(account_id))
        .map(|account| account.credential_ref.trim())
        .filter(|credential_ref| !credential_ref.is_empty())
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    for account_id in account_ids {
        config.auth_accounts.remove(account_id);
    }

    let retained_credential_refs = config
        .auth_accounts
        .values()
        .map(|account| account.credential_ref.trim())
        .filter(|credential_ref| !credential_ref.is_empty())
        .chain(
            config
                .providers
                .values()
                .filter_map(|provider| provider.credential.as_deref())
                .map(str::trim)
                .filter(|credential_ref| !credential_ref.is_empty()),
        )
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    config.credentials.retain(|credential_id, _| {
        !removed_credential_refs.contains(credential_id)
            || retained_credential_refs.contains(credential_id)
    });

    let empty_providers = config
        .provider_instances
        .iter_mut()
        .filter_map(|(provider_id, provider)| {
            let previous_len = provider.accounts.len();
            provider
                .accounts
                .retain(|account_id| !account_ids.contains(account_id));
            (previous_len != provider.accounts.len() && provider.accounts.is_empty())
                .then(|| provider_id.clone())
        })
        .collect::<BTreeSet<_>>();
    config
        .provider_instances
        .retain(|provider_id, _| !empty_providers.contains(provider_id));

    let empty_routes = config
        .model_routes
        .iter_mut()
        .filter_map(|(route_id, route)| {
            let previous_len = route.candidates.len();
            route.candidates.retain(|candidate| {
                candidate
                    .account
                    .as_ref()
                    .is_none_or(|account_id| !account_ids.contains(account_id))
                    && !empty_providers.contains(&candidate.provider)
            });
            (previous_len != route.candidates.len() && route.candidates.is_empty())
                .then(|| route_id.clone())
        })
        .collect::<BTreeSet<_>>();
    config
        .model_routes
        .retain(|route_id, _| !empty_routes.contains(route_id));

    if config
        .llm
        .provider
        .as_ref()
        .is_some_and(|provider_id| empty_providers.contains(provider_id))
    {
        config.llm.provider = None;
    }
    let selected_model_exists = config.model_routes.iter().any(|(route_id, route)| {
        route_id == &config.llm.model
            || route.aliases.iter().any(|alias| alias == &config.llm.model)
    });
    if !selected_model_exists {
        config.llm.model = config
            .model_routes
            .keys()
            .next()
            .cloned()
            .unwrap_or_default();
    }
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SendMessageCommand {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_annotations: Option<crate::response_annotations::Protocol>,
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
    inner: RuntimeEventStream,
    session_id: String,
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

#[derive(Clone)]
pub struct MorphzSdk {
    runtime: MorphzRuntime,
    pending_oauth_setups: Arc<RwLock<HashMap<String, PendingOAuthProviderSetup>>>,
    provider_settings_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Clone)]
struct PendingOAuthProviderSetup {
    managed_config_path: PathBuf,
    setup: OAuthProviderSetup,
}

impl MorphzSdk {
    pub async fn send_io_message(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        request: crate::session_io::Request,
    ) -> crate::session_io::IoResult<Event> {
        self.runtime
            .session(session_id)
            .send_io_as_principal(request, &principal.principal_id)
            .await
    }

    pub async fn read_io_resource(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        resource_id: &str,
    ) -> crate::session_io::IoResult<(serde_json::Value, MessageAttachmentInput)> {
        crate::session_io::resources::read(
            &self.runtime,
            &principal.principal_id,
            session_id,
            resource_id,
        )
        .await
    }

    pub async fn read_io_message_page(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        event_id: &str,
        query: &crate::session_io::projection::PageQuery,
    ) -> crate::session_io::IoResult<crate::session_io::Data> {
        use crate::session_io::{event_message, projection, IoError};
        self.authorize_session(&principal.principal_id, session_id)
            .await
            .map_err(|_| IoError::new("forbidden", "Session is not accessible"))?;
        let event = self
            .runtime
            .query_events(QueryFilter {
                event_id: Some(event_id.into()),
                session_id: Some(session_id.into()),
                ..Default::default()
            })
            .await
            .map_err(|_| IoError::new("unavailable", "Message lookup failed"))?
            .into_iter()
            .next()
            .ok_or_else(|| {
                IoError::new("resource_unavailable", "Message is not in this Session")
            })?;
        let message = event_message(&event)
            .or_else(|| crate::session_io::standard_chat_event(&event))
            .ok_or_else(|| IoError::new("resource_unavailable", "Event is not a typed message"))?;
        let page = projection::page(
            &message,
            event_id,
            &query.json_pointer,
            query.offset,
            query.limit,
            16 * 1024,
        )?;
        self.authorize_session(&principal.principal_id, session_id)
            .await
            .map_err(|_| IoError::new("forbidden", "Session is no longer accessible"))?;
        Ok(page)
    }

    pub fn new(runtime: MorphzRuntime) -> Self {
        Self {
            runtime,
            pending_oauth_setups: Arc::new(RwLock::new(HashMap::new())),
            provider_settings_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn default_principal(&self) -> PrincipalAssertion {
        PrincipalAssertion {
            principal_id: self.runtime.identity().principal_id.clone(),
            provider_id: "runtime-default".to_string(),
            assurance: "runtime-default".to_string(),
            display_name: None,
        }
    }

    /// Register an identity assertion already authenticated by a trusted
    /// ingress. This creates no Session and never reads identity from content.
    pub async fn ensure_authenticated_principal(
        &self,
        assertion: PrincipalAssertion,
    ) -> SdkResult<crate::memory::PrincipalRecord> {
        self.runtime
            .ensure_principal(assertion)
            .await
            .map_err(|e| SdkError::new(SdkErrorCode::Conflict, e.to_string()))
    }

    /// Export a bounded, portable projection of authoritative Runtime facts.
    ///
    /// Like `context_overview`, this is a trusted-host administrative surface.
    /// Network adapters must authorize Context access before invoking it.
    pub async fn export_agent_trajectory(
        &self,
        request: TrajectoryExportRequest,
    ) -> SdkResult<AgentTrajectoryBundle> {
        AgentTrajectoryExporter::export(&self.runtime, request)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
    }

    /// Validate an untrusted portable Bundle without executing embedded data
    /// or mutating Runtime state.
    pub fn verify_agent_trajectory(
        &self,
        bundle: &AgentTrajectoryBundle,
    ) -> TrajectoryVerificationReport {
        verify_bundle(bundle)
    }

    pub async fn commit_trajectory_verifier_result(
        &self,
        input: CommitVerifierResult,
    ) -> SdkResult<Event> {
        self.runtime
            .commit_trajectory_verifier_result(input)
            .await
            .map_err(trajectory_commit_sdk_error)
    }

    pub async fn commit_trajectory_reward_record(
        &self,
        input: CommitRewardRecord,
    ) -> SdkResult<Event> {
        self.runtime
            .commit_trajectory_reward_record(input)
            .await
            .map_err(trajectory_commit_sdk_error)
    }

    pub fn derive_training_episode(
        &self,
        bundle: &AgentTrajectoryBundle,
    ) -> SdkResult<TrainingEpisode> {
        derive_training_episode(bundle)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
    }

    /// Validate a derived Training Episode without executing its contents.
    pub fn verify_training_episode(
        &self,
        episode: &TrainingEpisode,
    ) -> TrainingEpisodeVerificationReport {
        verify_training_episode(episode)
    }

    /// Administrative Context projection shared by CLI, Dashboard and other
    /// trusted Runtime hosts. Principal-scoped products must authorize their
    /// Session before selecting it as the active Session.
    pub async fn context_overview(
        &self,
        context_id: &str,
        query: ContextOverviewQuery,
    ) -> SdkResult<ContextOverview> {
        self.runtime
            .context_overview(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    /// Runtime-wide bounded operator projection shared by the embedded
    /// Dashboard and any trusted host application.
    pub async fn runtime_overview(
        &self,
        query: RuntimeOverviewQuery,
    ) -> SdkResult<RuntimeOverview> {
        self.runtime
            .runtime_overview(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn scheduler_snapshot(
        &self,
        context_id: &str,
        query: SchedulerQuery,
    ) -> SdkResult<SchedulerSnapshot> {
        self.runtime
            .scheduler_snapshot(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn model_usage(
        &self,
        context_id: &str,
        query: ModelUsageQuery,
    ) -> SdkResult<ModelUsagePage> {
        self.runtime
            .model_usage(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> SdkResult<Vec<AttentionAcknowledgement>> {
        self.runtime
            .attention_acknowledgements(context_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn attention_acknowledgements_page(
        &self,
        context_id: &str,
        after_sequence: Option<u64>,
        limit: usize,
    ) -> SdkResult<AttentionAcknowledgementsPage> {
        self.runtime
            .attention_acknowledgements_page(context_id, after_sequence, limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn acknowledge_attention(
        &self,
        context_id: &str,
        command: AcknowledgeAttentionCommand,
    ) -> SdkResult<AttentionAcknowledgement> {
        self.runtime
            .acknowledge_attention(context_id, command)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_session_schedule(
        &self,
        principal_id: &str,
        session_id: &str,
        mut request: SessionScheduleRequest,
    ) -> SdkResult<crate::memory::ScheduleRecord> {
        let session = self.get_session(principal_id, session_id).await?;
        let selection = self
            .runtime
            .validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: request.model_alias,
                    reasoning_effort: request.reasoning_effort,
                },
                session.model_alias.as_deref(),
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        request.model_alias = selection.model;
        request.reasoning_effort = selection.reasoning_effort;
        if request.id.is_empty()
            || request.id.len() > 100
            || !request
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || request.intent.trim().is_empty()
            || request.intent.len() > 30_000
            || request
                .interval_seconds
                .is_some_and(|n| !(60..=31_536_000).contains(&n))
            || request.dependency_thread_ids.len() > 100
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Invalid schedule request",
            ));
        }
        for dependency in &request.dependency_thread_ids {
            let thread = self
                .runtime
                .thread_detail(&session.context_id, dependency)
                .await
                .map_err(SdkError::internal)?
                .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Dependency not found"))?;
            self.get_session(principal_id, &thread.snapshot.thread.session_id)
                .await?;
        }
        self.runtime
            .create_session_schedule(&session, principal_id, request)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn session_schedule(
        &self,
        principal_id: &str,
        session_id: &str,
        schedule_id: &str,
    ) -> SdkResult<crate::memory::ScheduleRecord> {
        let session = self.get_session(principal_id, session_id).await?;
        let schedule = self
            .runtime
            .inspect_schedule(schedule_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Schedule not found"))?;
        let thread = self
            .runtime
            .thread_detail(&session.context_id, &schedule.thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Schedule not found"))?;
        if thread.snapshot.thread.session_id != session_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Schedule belongs to another Session",
            ));
        }
        Ok(schedule)
    }

    pub async fn session_thread(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
    ) -> SdkResult<ThreadRecord> {
        self.get_session(principal_id, session_id).await?;
        self.runtime
            .session_thread_by_root(session_id, root_turn_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "This Session turn has no Thread"))
    }

    pub async fn cancel_session_thread(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
        expected_revision: u64,
    ) -> SdkResult<ThreadMutation> {
        let thread = self
            .session_thread(principal_id, session_id, root_turn_id)
            .await?;
        self.runtime
            .control_thread(
                &thread.context_id,
                &thread.id,
                expected_revision,
                ThreadControlAction::Cancel,
                "The user stopped this input",
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn session_input_handoff(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
    ) -> SdkResult<Option<serde_json::Value>> {
        self.get_session(principal_id, session_id).await?;
        let handoff = self
            .runtime
            .session_input_handoff(session_id, root_turn_id)
            .await
            .map_err(SdkError::internal)?;
        self.get_session(principal_id, session_id).await?;
        Ok(handoff)
    }

    pub async fn thread_detail(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> SdkResult<ThreadDetail> {
        self.runtime
            .thread_detail(context_id, thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Thread '{thread_id}' does not exist in Context '{context_id}'"),
                )
            })
    }

    /// Bounded inspector projection; authorization is checked on both sides.
    pub async fn session_execution_records(
        &self,
        principal_id: &str,
        session_id: &str,
        query: crate::runtime::ExecutionRecordsQuery,
    ) -> SdkResult<crate::runtime::ExecutionRecords> {
        query
            .validate()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        self.session_execution_records_read(principal_id, session_id, |context_id| async move {
            self.runtime
                .session_execution_records(&context_id, session_id, principal_id, query)
                .await
        })
        .await
    }

    // Internal only: actual read and final participation fence remain one SDK
    // contract. This is also exercised with real revocation between the two.
    async fn session_execution_records_read<F, Fut>(
        &self,
        principal_id: &str,
        session_id: &str,
        read: F,
    ) -> SdkResult<crate::runtime::ExecutionRecords>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<
            Output = Result<crate::runtime::ExecutionRecords, crate::runtime::RuntimeError>,
        >,
    {
        let session = self.get_session(principal_id, session_id).await?;
        let records = read(session.context_id.clone()).await.map_err(|error| {
            use crate::runtime::ExecutionRecordsError;
            let code = match error.downcast_ref::<ExecutionRecordsError>() {
                Some(ExecutionRecordsError::InvalidQuery) => SdkErrorCode::InvalidArgument,
                Some(ExecutionRecordsError::NotFound) => SdkErrorCode::NotFound,
                Some(ExecutionRecordsError::Forbidden) => SdkErrorCode::Forbidden,
                Some(ExecutionRecordsError::Conflict) => SdkErrorCode::Conflict,
                None => SdkErrorCode::Internal,
            };
            SdkError::new(code, error.to_string())
        })?;
        let current = self.get_session(principal_id, session_id).await?;
        if current.context_id != session.context_id {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "Session scope changed during execution read",
            ));
        }
        Ok(records)
    }

    /// Read selected Thread and its true same-Session descendants, independent
    /// of the Context scheduler's bounded recent history.
    pub async fn session_thread_family(
        &self,
        principal_id: &str,
        session_id: &str,
        thread_id: &str,
        limit: usize,
    ) -> SdkResult<ThreadFamily> {
        self.session_thread_family_read(principal_id, session_id, limit, |context_id| async move {
            self.runtime
                .session_thread_family(&context_id, session_id, thread_id, limit)
                .await
        })
        .await
    }

    // Keep authorization on both sides of the actual read, including a read
    // which yields while participation is revoked. The reader is private;
    // callers cannot inject a different data source through the SDK contract.
    async fn session_thread_family_read<F, Fut>(
        &self,
        principal_id: &str,
        session_id: &str,
        limit: usize,
        read: F,
    ) -> SdkResult<ThreadFamily>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<
            Output = Result<Option<ThreadFamily>, crate::runtime::RuntimeError>,
        >,
    {
        if !(1..=64).contains(&limit) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Thread family limit must be between 1 and 64",
            ));
        }
        let session = self.get_session(principal_id, session_id).await?;
        let family = read(session.context_id.clone())
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Session Thread not found"))?;
        let current = self.get_session(principal_id, session_id).await?;
        if current.context_id != session.context_id {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "Session scope changed during Thread family read",
            ));
        }
        Ok(family)
    }

    /// Session participation is proven before an exact display metadata read.
    pub async fn session_thread_annotations(
        &self,
        principal_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> SdkResult<Option<crate::runtime::ThreadResponseAnnotations>> {
        let session = self.get_session(principal_id, session_id).await?;
        let projection = self
            .runtime
            .session_thread_annotations(&session.context_id, session_id, thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Session Thread not found"))?;
        self.get_session(principal_id, session_id).await?;
        Ok(projection)
    }

    pub async fn control_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: &str,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .control_thread(context_id, thread_id, expected_revision, action, reason)
            .await
            .map_err(SdkError::internal)
    }

    /// Trusted administrative policy only; adapters must authenticate their
    /// operator. This neither authors input nor restarts a Thread.
    pub async fn thread_evaluation_policy_as_operator(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> SdkResult<Option<crate::memory::ThreadEvaluationPolicyState>> {
        self.runtime
            .thread_evaluation_policy(context_id, thread_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn set_thread_evaluation_policy_as_operator(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        selection: crate::model_selection::ModelSelection,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .update_thread_evaluation_policy(context_id, thread_id, expected_revision, selection)
            .await
            .map_err(|error| {
                if error
                    .downcast_ref::<crate::model_selection::InvalidModelSelection>()
                    .is_some()
                {
                    SdkError::new(SdkErrorCode::InvalidArgument, error.to_string())
                } else {
                    SdkError::internal(error)
                }
            })
    }

    pub async fn supersede_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        intent: &str,
        reason: &str,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .supersede_thread(context_id, thread_id, expected_revision, intent, reason)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn query_event_history(
        &self,
        query: EventHistoryQuery,
    ) -> SdkResult<EventHistoryPage> {
        self.runtime
            .query_event_history(query)
            .await
            .map_err(SdkError::internal)
    }

    pub fn runtime_status(&self) -> RuntimeStatus {
        self.runtime.runtime_status()
    }

    pub fn secret_backend_id(&self) -> &str {
        self.runtime.secret_backend_id()
    }

    pub fn recent_secret_usage(
        &self,
        limit: usize,
    ) -> SdkResult<Vec<crate::secret_store::SecretUseAuditRecord>> {
        self.runtime
            .recent_secret_usage(limit)
            .map_err(SdkError::internal)
    }

    pub fn managed_secret_metadata(
        &self,
        name: &str,
    ) -> SdkResult<Option<crate::secret_store::ManagedSecret>> {
        self.runtime
            .managed_secret_metadata(name)
            .map_err(SdkError::internal)
    }
    pub fn list_managed_secrets(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::memory::product_page::CursorPage<crate::secret_store::ManagedSecret>>
    {
        validate_product_page("managed-secrets".into(), cursor, limit)?;
        self.runtime
            .list_managed_secrets(cursor, limit)
            .map_err(SdkError::internal)
    }
    pub fn secret_import_page(
        &self,
        backend: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<
        crate::memory::product_page::CursorPage<crate::secret_store::SecretImportCandidate>,
    > {
        self.runtime
            .secret_import_page(backend, cursor, limit)
            .map_err(|error| {
                let code = match error.downcast_ref::<crate::secret_store::SecretPageError>() {
                    Some(crate::secret_store::SecretPageError::InvalidArgument(_)) => {
                        SdkErrorCode::InvalidArgument
                    }
                    Some(crate::secret_store::SecretPageError::SourceChanged) => {
                        SdkErrorCode::Conflict
                    }
                    _ => SdkErrorCode::Internal,
                };
                SdkError::new(code, error.to_string())
            })
    }
    pub fn secret_backend_descriptors(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::memory::product_page::CursorPage<serde_json::Value>> {
        validate_product_page("secret-backends".into(), cursor, limit)?;
        self.runtime
            .secret_backend_descriptors(cursor, limit)
            .map_err(SdkError::internal)
    }

    pub fn put_managed_secret(
        &self,
        name: &str,
        value: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .put_managed_secret(name, value, scope_kind, scope_id)
            .map_err(SdkError::internal)
    }

    pub fn put_managed_secret_with_backend(
        &self,
        name: &str,
        value: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .put_managed_secret_with_backend(name, value, scope_kind, scope_id, value_backend)
            .map_err(SdkError::internal)
    }

    pub fn import_managed_secret(
        &self,
        name: &str,
        scope_kind: crate::secret_store::SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> SdkResult<crate::secret_store::ManagedSecret> {
        self.runtime
            .import_managed_secret(name, scope_kind, scope_id, value_backend)
            .map_err(SdkError::internal)
    }

    pub fn delete_managed_secret(&self, name: &str) -> SdkResult<bool> {
        self.runtime
            .delete_managed_secret(name)
            .map_err(SdkError::internal)
    }

    pub async fn provider_control_snapshot(&self) -> SdkResult<ProviderControlSnapshot> {
        self.runtime
            .provider_control_snapshot()
            .await
            .map_err(SdkError::internal)
    }

    pub async fn agent_provider_bindings(
        &self,
        agent_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        if agent_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        self.runtime
            .agent_provider_bindings(agent_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn set_agent_provider_policy(
        &self,
        agent_id: &str,
        mode: AgentProviderPolicyMode,
        account_ids: &[String],
        expected_revision: Option<u64>,
    ) -> SdkResult<AgentProviderBindingSet> {
        self.agent_provider_bindings(agent_id).await?;
        if mode == AgentProviderPolicyMode::Inherit && !account_ids.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Inherited Provider policy cannot contain explicit accounts",
            ));
        }
        let catalog = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        for account_id in account_ids {
            if !catalog.auth_accounts.contains_key(account_id.trim()) {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Auth Account '{account_id}' does not exist"),
                ));
            }
        }
        self.runtime
            .set_agent_provider_policy(agent_id.trim(), mode, account_ids, expected_revision)
            .await
            .map_err(|error| {
                if error
                    .downcast_ref::<crate::memory::AgentProviderPolicyRevisionConflict>()
                    .is_some()
                {
                    SdkError::new(SdkErrorCode::Conflict, error.to_string())
                } else {
                    SdkError::internal(error)
                }
            })
    }

    pub async fn bind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID and Provider Account ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        if !self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?
            .auth_accounts
            .contains_key(account_id)
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            ));
        }
        self.runtime
            .bind_agent_provider_account(agent_id, account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn unbind_agent_provider_account(
        &self,
        agent_id: &str,
        account_id: &str,
    ) -> SdkResult<AgentProviderBindingSet> {
        let agent_id = agent_id.trim();
        let account_id = account_id.trim();
        if agent_id.is_empty() || account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Agent ID and Provider Account ID cannot be empty",
            ));
        }
        if self
            .runtime
            .get_agent(agent_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Agent '{agent_id}' does not exist"),
            ));
        }
        self.runtime
            .unbind_agent_provider_account(agent_id, account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn discover_provider_models(
        &self,
        protocol: ModelProtocol,
        base_url: &str,
        api_key: &str,
    ) -> SdkResult<Vec<String>> {
        crate::provider::discover_protocol_models(protocol, base_url, api_key)
            .await
            .map_err(SdkError::internal)
    }

    pub fn provider_oauth_adapter_descriptors(
        &self,
    ) -> Vec<crate::provider::auth::AuthAdapterDescriptor> {
        self.runtime.provider_oauth_adapter_descriptors()
    }

    pub async fn recent_provider_attempts(
        &self,
        limit: usize,
    ) -> SdkResult<Vec<crate::runtime::ModelUsageRecord>> {
        self.runtime
            .recent_provider_attempts(limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn diagnose_model_route(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> SdkResult<ModelRouteDiagnostic> {
        self.runtime
            .diagnose_model_route(alias, account_id)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn refresh_model_catalog(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> SdkResult<ModelRouteDiagnostic> {
        self.runtime
            .refresh_model_catalog(alias, account_id)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn diagnose_provider_account(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> SdkResult<ProviderAccountDiagnostic> {
        self.runtime
            .diagnose_provider_account(account_id, model)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn refresh_provider_account_catalog(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> SdkResult<ProviderAccountDiagnostic> {
        self.runtime
            .refresh_provider_account_catalog(account_id, model)
            .await
            .map_err(provider_diagnostic_sdk_error)
    }

    pub async fn put_provider_instance_config(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        self.put_provider_instance_config_unlocked(managed_config_path, provider_id, provider)
            .await
    }

    async fn put_provider_instance_config_unlocked(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .provider_instances
            .insert(provider_id.to_string(), provider.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_provider_instance_at(managed_config_path, provider_id, &provider)
            .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(provider_id.to_string(), provider);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderInstance,
            provider_id,
            managed_config_path,
        ))
    }

    /// Atomically persist one complete Provider/Account/Route graph.
    ///
    /// This is the setup boundary shared by Dashboard, HTTP clients and future
    /// SDK hosts.  Saving the three objects independently can expose a broken
    /// intermediate catalog after a process stop, so first-run setup must use
    /// this operation instead of sequencing the individual mutation methods.
    #[allow(clippy::too_many_arguments)]
    pub async fn put_provider_catalog_config(
        &self,
        managed_config_path: &Path,
        provider_id: &str,
        provider: ProviderInstanceConfig,
        account_id: &str,
        account: AuthAccountConfig,
        credential: Option<(&str, CredentialConfig)>,
        route_id: &str,
        route: ModelRouteConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .provider_instances
            .insert(provider_id.to_string(), provider.clone());
        snapshot.auth_accounts.insert(
            account_id.to_string(),
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account.clone(),
            },
        );
        snapshot
            .model_routes
            .insert(route_id.to_string(), route.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        let selected_model = snapshot
            .model_routes
            .iter()
            .any(|(candidate_route_id, candidate_route)| {
                candidate_route_id == &snapshot.selected_model_alias
                    || candidate_route
                        .aliases
                        .iter()
                        .any(|alias| alias == &snapshot.selected_model_alias)
            })
            .then(|| snapshot.selected_model_alias.clone())
            .filter(|selected| !selected.trim().is_empty())
            .unwrap_or_else(|| route_id.to_string());

        let credential_ref = credential.as_ref().map(|(id, config)| (*id, config));
        save_managed_provider_catalog_at(
            managed_config_path,
            provider_id,
            &provider,
            account_id,
            &account,
            credential_ref,
            route_id,
            &route,
            &selected_model,
        )
        .map_err(SdkError::internal)?;
        if account.auth_adapter.ends_with("-oauth") {
            self.runtime
                .register_provider_auth_account(account_id, account.clone())
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(provider_id.to_string(), provider);
        live.auth_accounts.insert(account_id.to_string(), account);
        if let Some((credential_id, credential)) = credential {
            live.credentials
                .insert(credential_id.to_string(), credential);
        }
        live.model_routes.insert(route_id.to_string(), route);
        live.llm.model = selected_model;
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderCatalog,
            route_id,
            managed_config_path,
        ))
    }

    /// Start OAuth for one account. No Provider, account, model or route is
    /// persisted until authorization succeeds.
    pub async fn setup_oauth_provider_account(
        &self,
        managed_config_path: &Path,
        setup: OAuthProviderSetup,
    ) -> SdkResult<OAuthLoginChallenge> {
        for (label, value) in [
            ("Provider ID", setup.provider_id.as_str()),
            ("Provider Adapter", setup.provider_adapter.as_str()),
            ("Provider URL", setup.base_url.as_str()),
            ("Account ID", setup.account_id.as_str()),
            ("Auth Adapter", setup.auth_adapter.as_str()),
            ("Credential Ref", setup.credential_ref.as_str()),
        ] {
            if value.trim().is_empty() {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("{label} must not be empty"),
                ));
            }
        }

        let account = AuthAccountConfig {
            auth_adapter: setup.auth_adapter.clone(),
            credential_ref: setup.credential_ref.clone(),
            secret_backend: setup.secret_backend.clone(),
            provider: Some(setup.provider_id.clone()),
            label: Some(setup.account_label.clone()),
            enabled: true,
        };
        self.runtime
            .register_transient_provider_auth_account(&setup.account_id, account)
            .map_err(SdkError::internal)?;
        let challenge = match setup.login_adapter.as_deref() {
            Some(adapter_id) if adapter_id != setup.auth_adapter => {
                self.start_provider_oauth_login_using(&setup.account_id, adapter_id)
                    .await
            }
            _ => self.start_provider_oauth_login(&setup.account_id).await,
        };
        let challenge = match challenge {
            Ok(challenge) => challenge,
            Err(error) => {
                let _ = self
                    .runtime
                    .discard_transient_provider_auth_account(&setup.account_id);
                return Err(error);
            }
        };
        self.pending_oauth_setups
            .write()
            .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
            .insert(
                challenge.login_id.clone(),
                PendingOAuthProviderSetup {
                    managed_config_path: managed_config_path.to_path_buf(),
                    setup,
                },
            );
        Ok(challenge)
    }

    /// One-time cleanup for catalogs written by older OAuth setup flows.
    /// Authentication attempts without a token are not accounts and are
    /// removed from managed config, the live router, Secret Store and state DB.
    pub async fn prune_unfinished_oauth_accounts(
        &self,
        managed_config_path: &Path,
    ) -> SdkResult<usize> {
        if !managed_config_path.exists() {
            return Ok(0);
        }
        let managed_contents =
            std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
        if managed_contents.trim().is_empty() {
            return Ok(0);
        }
        let managed: AppConfig = toml::from_str(&managed_contents)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        let managed_account_ids = managed
            .auth_accounts
            .keys()
            .cloned()
            .collect::<BTreeSet<_>>();
        let snapshot = self.provider_control_snapshot().await?;
        let account_ids = snapshot
            .auth_accounts
            .iter()
            .filter(|(account_id, record)| {
                // Legacy setup attempts were written before authentication
                // and never received a durable account-state row. Preserve a
                // completed account if its Secret Backend is temporarily
                // unavailable; absence of token metadata alone is not safe
                // deletion evidence.
                managed_account_ids.contains(*account_id)
                    && record.oauth
                    && !record.authenticated
                    && record.state.is_none()
            })
            .map(|(account_id, _)| account_id.clone())
            .collect::<BTreeSet<_>>();
        if account_ids.is_empty() {
            return Ok(0);
        }

        remove_managed_provider_accounts_at(managed_config_path, &account_ids)
            .map_err(SdkError::internal)?;
        for account_id in &account_ids {
            self.runtime
                .remove_provider_auth_account(account_id)
                .await
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        remove_accounts_from_catalog(&mut live, &account_ids);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(account_ids.len())
    }

    async fn finalize_oauth_provider_account(
        &self,
        pending: &PendingOAuthProviderSetup,
    ) -> SdkResult<()> {
        let setup = &pending.setup;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, &pending.managed_config_path)?;

        let mut provider = snapshot
            .provider_instances
            .get(&setup.provider_id)
            .cloned()
            .unwrap_or_else(|| ProviderInstanceConfig {
                adapter: setup.provider_adapter.clone(),
                protocol: setup.protocol,
                base_url: setup.base_url.clone(),
                chat_token_limit_parameter: None,
                accounts: Vec::new(),
                models: BTreeMap::new(),
                headers: BTreeMap::new(),
                env_headers: BTreeMap::new(),
            });
        provider.adapter = setup.provider_adapter.clone();
        provider.protocol = setup.protocol;
        provider.base_url = setup.base_url.clone();
        if !provider.accounts.iter().any(|id| id == &setup.account_id) {
            provider.accounts.push(setup.account_id.clone());
        }

        let account = AuthAccountConfig {
            auth_adapter: setup.auth_adapter.clone(),
            credential_ref: setup.credential_ref.clone(),
            secret_backend: setup.secret_backend.clone(),
            provider: Some(setup.provider_id.clone()),
            label: Some(setup.account_label.clone()),
            enabled: true,
        };
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances
            .insert(setup.provider_id.clone(), provider.clone());
        live.auth_accounts
            .insert(setup.account_id.clone(), account.clone());
        EffectiveProviderCatalog::from_config(&live)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        save_managed_provider_account_at(
            &pending.managed_config_path,
            &setup.provider_id,
            &provider,
            &setup.account_id,
            &account,
        )
        .map_err(SdkError::internal)?;
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        self.runtime
            .mark_provider_auth_account_ready(&setup.account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn put_auth_account_config(
        &self,
        managed_config_path: &Path,
        account_id: &str,
        account: AuthAccountConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot.auth_accounts.insert(
            account_id.to_string(),
            crate::provider::control::ProviderAccountControlRecord {
                effective_enabled: account.enabled(),
                oauth: !matches!(
                    account.auth_adapter.as_str(),
                    "credential" | "none" | "env" | "api-key"
                ),
                authenticated: false,
                oauth_metadata: None,
                state: None,
                config: account.clone(),
            },
        );
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_auth_account_at(managed_config_path, account_id, &account)
            .map_err(SdkError::internal)?;
        if account.auth_adapter.ends_with("-oauth") {
            self.runtime
                .register_provider_auth_account(account_id, account.clone())
                .map_err(SdkError::internal)?;
        }
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.auth_accounts.insert(account_id.to_string(), account);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::AuthAccount,
            account_id,
            managed_config_path,
        ))
    }

    /// Delete one Dashboard-managed authentication account and every catalog
    /// fragment that becomes unreachable with it. Shared credentials,
    /// Provider pools and routes are retained.
    pub async fn delete_auth_account_config(
        &self,
        managed_config_path: &Path,
        account_id: &str,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let account_id = account_id.trim();
        if account_id.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Auth Account ID cannot be empty",
            ));
        }
        let agent_bindings = self
            .runtime
            .provider_account_agent_bindings(account_id)
            .await
            .map_err(SdkError::internal)?;
        if !agent_bindings.is_empty() {
            let agent_ids = agent_bindings
                .iter()
                .map(|binding| binding.agent_id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Auth Account '{account_id}' is still associated with Agent(s): {agent_ids}; remove those Agent bindings before deleting the account"
                ),
            ));
        }
        let managed_contents =
            std::fs::read_to_string(managed_config_path).map_err(SdkError::internal)?;
        let managed: AppConfig = toml::from_str(&managed_contents)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if !managed.auth_accounts.contains_key(account_id) {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!("Auth Account '{account_id}' is not managed by the Dashboard; delete it from its source configuration"),
            ));
        }

        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        let account = live.auth_accounts.get(account_id).cloned().ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            )
        })?;
        let credential_id = (!account.credential_ref.trim().is_empty())
            .then(|| account.credential_ref.trim().to_string());
        let secret_name = credential_id.as_deref().and_then(|credential_id| {
            live.credentials
                .get(credential_id)
                .filter(|credential| credential.source == crate::config::CredentialSource::Env)
                .and_then(|credential| credential.name.clone())
        });

        let account_ids = BTreeSet::from([account_id.to_string()]);
        remove_accounts_from_catalog(&mut live, &account_ids);
        EffectiveProviderCatalog::from_config(&live).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "deleting Auth Account '{account_id}' would leave no usable model route; add another model service first: {error}"
                ),
            )
        })?;

        remove_managed_provider_accounts_at(managed_config_path, &account_ids)
            .map_err(SdkError::internal)?;
        self.runtime
            .replace_provider_catalog(live.clone())
            .await
            .map_err(SdkError::internal)?;
        self.runtime
            .remove_provider_auth_account(account_id)
            .await
            .map_err(SdkError::internal)?;

        let removed_credential = credential_id
            .as_ref()
            .is_some_and(|credential_id| !live.credentials.contains_key(credential_id));
        if removed_credential {
            if let Some(secret_name) = secret_name {
                self.delete_managed_secret(&secret_name)?;
            }
        }

        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::AuthAccount,
            account_id,
            managed_config_path,
        ))
    }

    pub async fn put_model_route_config(
        &self,
        managed_config_path: &Path,
        route_id: &str,
        route: ModelRouteConfig,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        snapshot
            .model_routes
            .insert(route_id.to_string(), route.clone());
        validate_provider_catalog_snapshot(&snapshot)?;
        save_managed_model_route_at(managed_config_path, route_id, &route)
            .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.model_routes.insert(route_id.to_string(), route);
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ModelRoute,
            route_id,
            managed_config_path,
        ))
    }

    /// Replace the Runtime primary model and the extra model routes the Agent
    /// may choose for its own child Evaluations. This is one policy mutation:
    /// the managed file never exposes a new primary with an old allowlist (or
    /// vice versa), and a persistence failure restores the live policy.
    pub async fn put_evaluation_model_policy(
        &self,
        managed_config_path: &Path,
        primary_model: &str,
        allowed_evaluation_models: Vec<String>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let previous = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        let previous_selected = self.runtime.model();

        let canonicalize = |requested: &str| -> SdkResult<String> {
            let requested = requested.trim();
            if requested.is_empty() {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "evaluation model route must not be empty",
                ));
            }
            if previous.model_routes.contains_key(requested)
                || previous.llm.model == requested
                || previous.llm.models.iter().any(|model| model == requested)
            {
                return Ok(requested.to_string());
            }
            previous
                .model_routes
                .iter()
                .find_map(|(route_id, route)| {
                    route
                        .aliases
                        .iter()
                        .any(|alias| alias == requested)
                        .then(|| route_id.clone())
                })
                .ok_or_else(|| {
                    SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        format!("model route '{requested}' is not in the configured model catalog"),
                    )
                })
        };

        let primary_model = canonicalize(primary_model)?;
        let mut allowed = Vec::new();
        for requested in allowed_evaluation_models {
            let route = canonicalize(&requested)?;
            if route != primary_model && !allowed.contains(&route) {
                allowed.push(route);
            }
        }
        allowed.sort();

        let mut updated = previous.clone();
        updated.llm.model = primary_model.clone();
        updated.llm.allowed_evaluation_models = allowed.clone();
        self.runtime
            .replace_provider_catalog(updated)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if let Err(error) = self.runtime.set_model(&primary_model).await {
            let _ = self
                .runtime
                .replace_provider_catalog(previous.clone())
                .await;
            let _ = self.runtime.set_model(&previous_selected).await;
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                error.to_string(),
            ));
        }

        if let Err(error) =
            save_managed_evaluation_model_policy_at(managed_config_path, &primary_model, &allowed)
        {
            let rollback_catalog = self.runtime.replace_provider_catalog(previous).await;
            let rollback_model = self.runtime.set_model(&previous_selected).await;
            let rollback_error = rollback_catalog
                .err()
                .map(|error| error.to_string())
                .or_else(|| rollback_model.err().map(|error| error.to_string()));
            return Err(SdkError::internal(match rollback_error {
                Some(rollback_error) => format!(
                    "{error}; evaluation model policy rollback also failed: {rollback_error}"
                ),
                None => error,
            }));
        }

        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::EvaluationModelPolicy,
            "evaluation-model-policy",
            managed_config_path,
        ))
    }

    pub fn put_auto_review_model(
        &self,
        managed_config_path: &Path,
        model: Option<String>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let model = model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let previous = self.runtime.auto_review_model();
        self.runtime
            .set_auto_review_model(model.as_deref())
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if let Err(error) = save_managed_auto_review_model_at(managed_config_path, model.as_deref())
        {
            let rollback = self.runtime.set_auto_review_model(previous.as_deref());
            let message = match rollback {
                Ok(()) => error,
                Err(rollback_error) => format!(
                    "{error}; automatic reviewer runtime rollback also failed: {rollback_error}"
                ),
            };
            return Err(SdkError::internal(message));
        }
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::PermissionSettings,
            "auto-review-model",
            managed_config_path,
        ))
    }

    /// Replace the enabled physical-model subset for one account. Remote
    /// discovery remains observational data; this method is the explicit
    /// operator decision that turns discovered models into logical routes.
    pub async fn put_provider_account_models(
        &self,
        managed_config_path: &Path,
        account_id: &str,
        models: BTreeMap<String, ProviderModelConfig>,
        display_aliases: BTreeMap<String, Option<String>>,
    ) -> SdkResult<ProviderCatalogMutationReceipt> {
        let _guard = self.provider_settings_lock.lock().await;
        if models.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "each enabled account must select at least one model",
            ));
        }
        for (model, profile) in &models {
            if model.trim().is_empty() || model.trim() != model {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "model ID cannot be empty or contain leading or trailing whitespace",
                ));
            }
            if [
                profile.context_window_tokens,
                profile.max_input_tokens,
                profile.max_output_tokens,
                profile.max_input_attachments,
                profile.max_input_attachment_bytes,
                profile.max_input_attachment_total_bytes,
            ]
            .into_iter()
            .flatten()
            .any(|value| value == 0)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("capacity for model '{model}' must be greater than 0"),
                ));
            }
            if profile
                .context_window_tokens
                .zip(profile.max_output_tokens)
                .is_some_and(|(window, output)| output >= window)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("maximum output for model '{model}' must be smaller than its context window"),
                ));
            }
            if profile
                .max_input_attachment_bytes
                .zip(profile.max_input_attachment_total_bytes)
                .is_some_and(|(single, total)| single > total)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("per-attachment limit for model '{model}' cannot exceed its total attachment limit"),
                ));
            }
            if profile
                .context_window_tokens
                .zip(profile.max_input_tokens)
                .is_some_and(|(window, input)| input > window)
                || profile
                    .context_window_tokens
                    .zip(profile.max_input_tokens.zip(profile.max_output_tokens))
                    .is_some_and(|(window, (input, output))| input.saturating_add(output) > window)
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!(
                        "input and output capacity for model '{model}' exceeds its context window"
                    ),
                ));
            }
            if let Some(alias) = display_aliases
                .get(model)
                .and_then(|alias| alias.as_deref())
            {
                if alias.trim().is_empty() || alias.trim() != alias {
                    return Err(SdkError::new(
                        SdkErrorCode::InvalidArgument,
                        format!("alias for model '{model}' must not be empty or contain leading or trailing whitespace"),
                    ));
                }
            }
        }

        let mut snapshot = self.provider_control_snapshot().await?;
        merge_managed_provider_catalog(&mut snapshot, managed_config_path)?;
        let account = snapshot.auth_accounts.get(account_id).ok_or_else(|| {
            SdkError::new(
                SdkErrorCode::NotFound,
                format!("Auth Account '{account_id}' does not exist"),
            )
        })?;
        let provider_id = account
            .config
            .provider
            .clone()
            .or_else(|| {
                snapshot
                    .provider_instances
                    .iter()
                    .find(|(_, provider)| provider.accounts.iter().any(|id| id == account_id))
                    .map(|(provider_id, _)| provider_id.clone())
            })
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!(
                        "Auth Account '{account_id}' is not associated with a Provider Instance"
                    ),
                )
            })?;
        let mut provider = snapshot
            .provider_instances
            .get(&provider_id)
            .cloned()
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Provider Instance '{provider_id}' does not exist"),
                )
            })?;

        let mut selectable = snapshot
            .discovered_models
            .iter()
            .filter(|record| {
                record.provider_instance_id == provider_id && record.auth_account_id == account_id
            })
            .map(|record| record.physical_model.clone())
            .collect::<BTreeSet<_>>();
        let mut preferred_routes = BTreeMap::<String, String>::new();
        for (route_id, route) in &snapshot.model_routes {
            for candidate in &route.candidates {
                if candidate.provider == provider_id
                    && candidate.account.as_deref() == Some(account_id)
                {
                    selectable.insert(candidate.model.clone());
                    preferred_routes
                        .entry(candidate.model.clone())
                        .or_insert_with(|| route_id.clone());
                }
            }
        }
        if let Some(unknown) = models.keys().find(|model| !selectable.contains(*model)) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("model '{unknown}' is not in the catalog most recently discovered for this account"),
            ));
        }

        let original_routes = snapshot.model_routes.clone();
        for route in snapshot.model_routes.values_mut() {
            route.candidates.retain(|candidate| {
                candidate.provider != provider_id
                    || candidate.account.as_deref() != Some(account_id)
            });
        }
        snapshot
            .model_routes
            .retain(|_, route| !route.candidates.is_empty());

        for model in models.keys() {
            let existing_route = preferred_routes.get(model).cloned().or_else(|| {
                snapshot.model_routes.iter().find_map(|(route_id, route)| {
                    route
                        .candidates
                        .iter()
                        .any(|candidate| {
                            candidate.provider == provider_id && candidate.model == *model
                        })
                        .then(|| route_id.clone())
                })
            });
            let route_id = existing_route.unwrap_or_else(|| {
                let alias_in_use = |candidate: &str| {
                    snapshot.model_routes.iter().any(|(route_id, route)| {
                        route_id == candidate
                            || route.aliases.iter().any(|alias| alias == candidate)
                    })
                };
                if !alias_in_use(model) {
                    return model.clone();
                }
                let base = format!("{provider_id}:{model}");
                if !alias_in_use(&base) {
                    return base;
                }
                (2..)
                    .map(|index| format!("{base}:{index}"))
                    .find(|candidate| !alias_in_use(candidate))
                    .expect("an unbounded route suffix must eventually be unique")
            });
            let route = snapshot
                .model_routes
                .entry(route_id.clone())
                .or_insert_with(|| ModelRouteConfig {
                    display_alias: None,
                    aliases: Vec::new(),
                    candidates: Vec::new(),
                    affinity: ModelRouteAffinity::Context,
                    selection: ModelRouteSelection::AvailableLeastRecentlyUsed,
                    fallback: false,
                });
            let previous_display_alias = route
                .display_alias
                .clone()
                .or_else(|| route.aliases.first().cloned());
            if let Some(previous_display_alias) = previous_display_alias {
                if previous_display_alias != route_id {
                    route
                        .aliases
                        .retain(|alias| alias != &previous_display_alias);
                }
            }
            let display_alias = display_aliases
                .get(model)
                .and_then(|alias| alias.as_ref())
                .cloned();
            route.display_alias = display_alias.clone();
            if let Some(display_alias) = display_alias {
                if display_alias != route_id
                    && !route.aliases.iter().any(|alias| alias == &display_alias)
                {
                    route.aliases.insert(0, display_alias);
                }
            }
            let priority = route
                .candidates
                .iter()
                .map(|candidate| candidate.priority)
                .max()
                .map_or(0, |priority| priority.saturating_add(1));
            route.candidates.push(ModelRouteCandidateConfig {
                provider: provider_id.clone(),
                model: model.clone(),
                priority,
                account: Some(account_id.to_string()),
                capabilities: Vec::new(),
            });
        }

        let referenced_models = snapshot
            .model_routes
            .values()
            .flat_map(|route| route.candidates.iter())
            .filter(|candidate| candidate.provider == provider_id)
            .map(|candidate| candidate.model.clone())
            .collect::<BTreeSet<_>>();
        provider
            .models
            .retain(|model, _| referenced_models.contains(model));
        for (model, profile) in models {
            provider.models.insert(model, profile);
        }
        snapshot
            .provider_instances
            .insert(provider_id.clone(), provider.clone());
        validate_provider_catalog_snapshot(&snapshot)?;

        let changed_routes = snapshot
            .model_routes
            .iter()
            .filter(|(route_id, route)| original_routes.get(*route_id) != Some(*route))
            .map(|(route_id, route)| (route_id.clone(), route.clone()))
            .collect::<BTreeMap<_, _>>();
        let removed_route_ids = original_routes
            .keys()
            .filter(|route_id| !snapshot.model_routes.contains_key(*route_id))
            .cloned()
            .collect::<BTreeSet<_>>();
        let selected_still_exists = snapshot.model_routes.iter().any(|(route_id, route)| {
            route_id == &snapshot.selected_model_alias
                || route
                    .aliases
                    .iter()
                    .any(|alias| alias == &snapshot.selected_model_alias)
        });
        let fallback_model = (!selected_still_exists)
            .then(|| snapshot.model_routes.keys().next().cloned())
            .flatten();

        save_managed_provider_account_models_at(
            managed_config_path,
            &provider_id,
            &provider,
            &changed_routes,
            &removed_route_ids,
            fallback_model.as_deref(),
        )
        .map_err(SdkError::internal)?;
        let mut live = self
            .runtime
            .provider_catalog_config()
            .map_err(SdkError::internal)?;
        live.provider_instances.insert(provider_id, provider);
        // `changed_routes` is a disk delta, computed after merging the managed
        // file. It cannot describe what this running instance is missing.
        // Publish the validated result, including routes/aliases already saved
        // by another writer, rather than silently treating them as live.
        live.model_routes = snapshot.model_routes;
        if let Some(model) = fallback_model {
            live.llm.model = model;
        }
        self.runtime
            .replace_provider_catalog(live)
            .await
            .map_err(SdkError::internal)?;
        Ok(ProviderCatalogMutationReceipt::new(
            ProviderCatalogObjectKind::ProviderCatalog,
            account_id,
            managed_config_path,
        ))
    }

    pub async fn control_provider_account(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        action: ProviderAccountControlAction,
    ) -> SdkResult<crate::memory::ProviderAccountStateRecord> {
        self.runtime
            .control_provider_account(account_id, expected_revision, action)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn start_provider_oauth_login(
        &self,
        account_id: &str,
    ) -> SdkResult<OAuthLoginChallenge> {
        self.runtime
            .start_provider_oauth_login(account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn start_provider_oauth_login_using(
        &self,
        account_id: &str,
        adapter_id: &str,
    ) -> SdkResult<OAuthLoginChallenge> {
        self.runtime
            .start_provider_oauth_login_using(account_id, adapter_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn continue_provider_oauth_login(
        &self,
        login_id: &str,
        completion: OAuthLoginCompletion,
    ) -> SdkResult<OAuthLoginProgress> {
        let progress = self
            .runtime
            .continue_provider_oauth_login(login_id, completion)
            .await
            .map_err(SdkError::internal);
        let progress = match progress {
            Ok(progress) => progress,
            Err(error) => {
                // Adapters may report a temporary transport failure while the
                // provider authorization is still valid. Keep the in-memory
                // setup whenever the Auth Manager still owns the login; only
                // expiry/terminal removal tears it down.
                if !self
                    .runtime
                    .provider_oauth_login_exists(login_id)
                    .unwrap_or(false)
                {
                    if let Ok(mut pending) = self.pending_oauth_setups.write() {
                        if let Some(pending) = pending.remove(login_id) {
                            let _ = self
                                .runtime
                                .discard_transient_provider_auth_account(&pending.setup.account_id);
                        }
                    }
                }
                return Err(error);
            }
        };
        if matches!(progress, OAuthLoginProgress::Complete { .. }) {
            let pending = self
                .pending_oauth_setups
                .read()
                .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
                .get(login_id)
                .cloned();
            if let Some(pending) = pending {
                // Token exchange has already consumed a one-time provider code. On
                // failure, keep both halves of the setup transaction so the same
                // completion can retry only the catalog commit.
                self.finalize_oauth_provider_account(&pending).await?;
                self.pending_oauth_setups
                    .write()
                    .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
                    .remove(login_id);
            }
            self.runtime
                .finish_provider_oauth_login(login_id)
                .map_err(SdkError::internal)?;
        }
        Ok(progress)
    }

    pub fn cancel_provider_oauth_login(&self, login_id: &str) -> SdkResult<bool> {
        let pending = self
            .pending_oauth_setups
            .write()
            .map_err(|_| SdkError::internal("OAuth setup registry lock poisoned"))?
            .remove(login_id);
        let cancelled = self
            .runtime
            .cancel_provider_oauth_login(login_id)
            .map_err(SdkError::internal)?;
        if let Some(pending) = pending {
            let _ = self
                .runtime
                .discard_transient_provider_auth_account(&pending.setup.account_id);
        }
        Ok(cancelled)
    }

    pub fn provider_oauth_account_metadata(
        &self,
        account_id: &str,
    ) -> SdkResult<OAuthAccountMetadata> {
        self.runtime
            .provider_oauth_account_metadata(account_id)
            .map_err(SdkError::internal)
    }

    pub async fn provider_subscription_usage(
        &self,
        account_id: &str,
    ) -> SdkResult<ProviderSubscriptionUsage> {
        self.runtime
            .provider_subscription_usage(account_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn logout_provider_oauth_account(&self, account_id: &str) -> SdkResult<bool> {
        self.runtime
            .logout_provider_oauth_account(account_id)
            .await
            .map_err(SdkError::internal)
    }

    /// Explicit integrity audit. This intentionally remains a command rather
    /// than a hot-path status query because it replays immutable Events.
    pub async fn audit_mind_projection(&self, context_id: &str) -> SdkResult<MindProjectionAudit> {
        self.runtime
            .audit_mind_projection(context_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_context(
        &self,
        context: NewCognitiveContext,
    ) -> SdkResult<CognitiveContextRecord> {
        crate::memory::product_page::validate_title(&context.title)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .create_context(context)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Read only one exact scope. The adapter must authenticate its operator
    /// and authorize private-scope disclosure before calling this trusted API.
    pub async fn get_custom_as_operator(&self, key: &CustomKey) -> SdkResult<Option<Custom>> {
        crate::context::validate_key(key)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .get_custom(key)
            .await
            .map_err(SdkError::internal)
    }

    /// Same trusted-operator/exact-scope boundary as the head read. Returns
    /// the immutable authoring record, including inactive editor preferences.
    pub async fn get_custom_revision_as_operator(
        &self,
        key: &CustomKey,
        revision: u64,
    ) -> SdkResult<Option<Custom>> {
        crate::context::validate_key(key)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .get_custom_revision(key, revision)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn list_custom_as_operator(
        &self,
        agent_id: &str,
        principal_scope: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::context::CustomPage> {
        validate_product_page(
            serde_json::to_string(&("custom", agent_id, principal_scope))
                .map_err(SdkError::internal)?,
            cursor,
            limit,
        )?;
        crate::context::validate_key(&CustomKey {
            agent_id: agent_id.into(),
            namespace: "scope".into(),
            principal_scope: principal_scope.map(str::to_owned),
        })
        .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .custom_metadata_page(agent_id, principal_scope, cursor, limit)
            .await
            .map_err(custom_sdk_error)
    }

    /// `actor_authority_id` is supplied by the authenticated trusted adapter,
    /// never accepted from model text or an untrusted JSON actor field.
    pub async fn put_custom_as_operator(
        &self,
        command: PutCustomCommand,
        actor_authority_id: &str,
    ) -> SdkResult<CustomMutation> {
        self.runtime
            .put_custom_as_operator(command, actor_authority_id)
            .await
            .map_err(custom_sdk_error)
    }

    pub async fn get_thread_custom_as_operator(
        &self,
        thread_id: &str,
    ) -> SdkResult<Option<ThreadCustomManifest>> {
        self.runtime
            .thread_custom_as_operator(thread_id)
            .await
            .map_err(custom_sdk_error)
    }

    /// Compiles the same bounded Context Projection used by an Evaluation.
    /// Network adapters must authorize both Context and Session before calling
    /// this trusted-host administrative surface.
    pub async fn context_projection_as_operator(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> SdkResult<ContextView> {
        self.runtime
            .context_projection(context_id, session_id)
            .await
            .map_err(SdkError::internal)
    }

    /// Applies one ordinary version-fenced Context transaction through the
    /// Runtime's sole state boundary. This method does not grant Union or
    /// quorum semantics; applications must validate their own authority before
    /// invoking it.
    pub async fn apply_context_transaction_as_operator(
        &self,
        context_id: &str,
        session_id: &str,
        transaction: &str,
        transaction_id: &str,
    ) -> SdkResult<ContextCommit> {
        self.runtime
            .apply_context_transaction_strict_with_id(
                context_id,
                session_id,
                transaction,
                transaction_id,
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Installs one validated, versioned Harness package through the shared
    /// application boundary used by CLI and future HTTP/embedded adapters.
    pub async fn install_harness_package(
        &self,
        package: HarnessPackage,
    ) -> SdkResult<HarnessDescriptor> {
        let descriptor = package.descriptor();
        self.runtime
            .register_harness_package(package)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?;
        Ok(descriptor)
    }

    /// Install into this live Runtime's existing registry. The same immutable
    /// catalog, validation and retention rules apply as to offline packages;
    /// this never starts work, restarts workers or rebinds existing work.
    pub async fn install_harness_source(
        &self,
        source: &str,
        expected_artifact_hash: Option<&str>,
    ) -> SdkResult<serde_json::Value> {
        if source.len() > crate::harness_package::MAX_HARNESS_INSTALL_SOURCE_BYTES {
            return Err(SdkError::new(
                SdkErrorCode::ResourceExhausted,
                "Harness source exceeds the installation limit",
            ));
        }
        let package = HarnessPackage::from_source("uploaded.hns", source)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if expected_artifact_hash.is_some_and(|expected| expected != package.artifact_hash) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Harness artifact hash does not match the supplied source",
            ));
        }
        let artifact_hash = package.artifact_hash.clone();
        let descriptor = self.install_harness_package(package).await?;
        Ok(serde_json::json!({"harness":descriptor,"artifact_hash":artifact_hash}))
    }

    pub fn list_harnesses(&self) -> Vec<HarnessDescriptor> {
        self.runtime.harnesses()
    }

    pub fn retained_harnesses(&self) -> Vec<HarnessDescriptor> {
        self.runtime.retained_harnesses()
    }

    pub fn get_harness(&self, id: &str, version: &str) -> SdkResult<HarnessDescriptor> {
        self.runtime
            .harnesses()
            .into_iter()
            .chain(self.runtime.retained_harnesses())
            .find(|candidate| candidate.id == id && candidate.version == version)
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Harness '{id}@{version}' is not installed"),
                )
            })
    }

    /// Reads the immutable exact Harness binding that was actually selected
    /// for one Evaluation. This does not substitute an Objective default.
    pub async fn evaluation_harness_binding(
        &self,
        evaluation_id: &str,
    ) -> SdkResult<Option<HarnessBinding>> {
        self.runtime
            .evaluation_harness_binding(evaluation_id)
            .await
            .map_err(SdkError::internal)
    }

    /// Creates one Objective through the same principal-aware application
    /// boundary used by CLI and HTTP. When a Harness is requested, the
    /// Objective row and immutable exact-version binding commit atomically.
    pub async fn create_objective(
        &self,
        principal: &PrincipalAssertion,
        mut command: CreateObjectiveCommand,
    ) -> SdkResult<CreateObjectiveResult> {
        command
            .model_selection
            .normalize()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        let coordinator = self
            .authorize_session(&principal.principal_id, &command.coordinator_session_id)
            .await?;
        command.model_selection = self
            .runtime
            .validate_task_model_selection(
                command.model_selection,
                coordinator.model_alias.as_deref(),
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        let delivery_session_id = command
            .delivery_session_id
            .as_deref()
            .unwrap_or(&command.coordinator_session_id);
        let delivery = self
            .authorize_session(&principal.principal_id, delivery_session_id)
            .await?;
        if coordinator.context_id != delivery.context_id {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Objective's coordinator and delivery Sessions must belong to the same Context",
            ));
        }
        if coordinator.agent_id != delivery.agent_id {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Objective's coordinator and delivery Sessions must belong to the same Agent",
            ));
        }
        let objective = NewObjective {
            model_alias: command.model_selection.model,
            reasoning_effort: command.model_selection.reasoning_effort,
            id: command.id.clone(),
            agent_id: coordinator.agent_id.clone(),
            context_id: coordinator.context_id.clone(),
            coordinator_session_id: coordinator.id.clone(),
            delivery_session_id: delivery.id,
            parent_objective_id: command.parent_objective_id,
            source_event_id: command.source_event_id.clone(),
            initiating_principal_id: Some(principal.principal_id.clone()),
            stated_objective: command.stated_objective.clone(),
            token_budget: command.token_budget,
        };
        let source_event = Event::new(
            command.source_event_id,
            principal.principal_id.clone(),
            "objective_request".to_string(),
            "objective/requested".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!(coordinator.context_id),
                ),
                ("session_id".to_string(), serde_json::json!(coordinator.id)),
                (
                    "principal_id".to_string(),
                    serde_json::json!(principal.principal_id),
                ),
                (
                    "requested_objective_id".to_string(),
                    serde_json::json!(command.id),
                ),
                (
                    "source_origin".to_string(),
                    serde_json::json!(command.source_origin.as_str()),
                ),
                (
                    "text".to_string(),
                    serde_json::json!(command.stated_objective),
                ),
            ]
            .into_iter()
            .collect(),
        );
        match command.harness {
            Some(harness) => {
                let (objective, harness_binding) = self
                    .runtime
                    .create_objective_with_harness_and_initial_events(
                        objective,
                        &harness.id,
                        &harness.version,
                        vec![source_event],
                    )
                    .await
                    .map_err(|error| {
                        SdkError::new(SdkErrorCode::InvalidArgument, error.to_string())
                    })?;
                Ok(CreateObjectiveResult {
                    objective,
                    harness_binding: Some(harness_binding),
                })
            }
            None => self
                .runtime
                .create_objective_with_initial_events(objective, vec![source_event])
                .await
                .map(|objective| CreateObjectiveResult {
                    objective,
                    harness_binding: None,
                })
                .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string())),
        }
    }

    pub async fn update_context(
        &self,
        context_id: &str,
        update: ContextUpdate,
    ) -> SdkResult<CognitiveContextRecord> {
        self.runtime
            .update_context(context_id, update)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Context '{context_id}' does not exist"),
                )
            })
    }

    pub async fn context_token_budget(&self, context_id: &str) -> SdkResult<ContextTokenBudget> {
        if self
            .runtime
            .get_context(context_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Context '{context_id}' does not exist"),
            ));
        }
        self.runtime
            .context_token_budget(context_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn context_token_budget_for_session(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> SdkResult<ContextTokenBudget> {
        self.runtime
            .context_token_budget_for_session(context_id, session_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn update_context_token_budget(
        &self,
        context_id: &str,
        requested_hard_token_limit: Option<u64>,
        expected_revision: u64,
    ) -> SdkResult<ContextTokenBudgetUpdate> {
        self.runtime
            .update_context_token_budget(context_id, requested_hard_token_limit, expected_revision)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> SdkResult<Option<ContextCapabilityBindingRecord>> {
        self.runtime
            .context_capability_binding(context_id, capability_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> SdkResult<ContextCapabilityBindingUpdate> {
        self.runtime
            .update_context_capability_binding(
                context_id,
                capability_id,
                enabled,
                expected_revision,
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn list_execution_targets(
        &self,
        principal_id: &str,
    ) -> SdkResult<Vec<ExecutionTargetRecord>> {
        self.runtime
            .list_execution_targets(ExecutionTargetFilter {
                visible_to_principal_id: Some(principal_id.to_string()),
                limit: Some(200),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)
    }

    pub async fn inspect_execution_target(
        &self,
        principal_id: &str,
        target_id: &str,
    ) -> SdkResult<ExecutionTargetRecord> {
        let target = self
            .runtime
            .get_execution_target(target_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Execution Target '{target_id}' does not exist"),
                )
            })?;
        if target.owner_principal_id.is_some()
            && target.owner_principal_id.as_deref() != Some(principal_id)
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                format!("the current Principal cannot access Execution Target '{target_id}'"),
            ));
        }
        Ok(target)
    }

    /// Registers a Target in the caller's authority domain. Public ingress
    /// adapters cannot create global Targets by omitting the owner.
    pub async fn register_execution_target(
        &self,
        principal_id: &str,
        mut registration: ExecutionTargetRegistration,
    ) -> SdkResult<ExecutionTargetRecord> {
        registration.owner_principal_id = Some(principal_id.to_string());
        self.runtime
            .register_execution_target(registration)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn set_execution_target_status(
        &self,
        principal_id: &str,
        target_id: &str,
        expected_revision: u64,
        status: ExecutionTargetStatus,
    ) -> SdkResult<ExecutionTargetRecord> {
        let current = self
            .inspect_execution_target(principal_id, target_id)
            .await?;
        if current.owner_principal_id.is_none() {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "a Runtime-global Target cannot be modified through the Principal-scoped SDK",
            ));
        }
        match self
            .runtime
            .set_execution_target_status(target_id, expected_revision, status)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetMutation::Updated(target) => Ok(target),
            ExecutionTargetMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Execution Target '{target_id}' does not exist"),
            )),
        }
    }

    pub async fn authorize_execution_target(
        &self,
        principal_id: &str,
        command: AuthorizeExecutionTargetCommand,
    ) -> SdkResult<ExecutionTargetAuthorizationRecord> {
        let target = self
            .inspect_execution_target(principal_id, &command.target_id)
            .await?;
        if target.owner_principal_id.as_deref() != Some(principal_id) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "a Runtime-global Target cannot enter Principal-scoped authorization mode",
            ));
        }
        if command.scope_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Target authorization scope_id cannot be empty",
            ));
        }
        let identity = format!(
            "{}\u{0}{}\u{0}{}\u{0}{}",
            principal_id,
            command.target_id,
            command.scope.as_str(),
            command.scope_id
        );
        let digest = format!("{:x}", Sha256::digest(identity.as_bytes()));
        let authorization = NewExecutionTargetAuthorization {
            id: format!("target_auth_{}", &digest[..24]),
            target_id: command.target_id,
            owner_principal_id: principal_id.to_string(),
            scope: command.scope,
            scope_id: command.scope_id,
        };
        match self
            .runtime
            .authorize_execution_target(authorization)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetAuthorizationMutation::Created(record)
            | ExecutionTargetAuthorizationMutation::Existing(record)
            | ExecutionTargetAuthorizationMutation::Updated(record) => Ok(record),
            ExecutionTargetAuthorizationMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target authorization '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetAuthorizationMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Target authorization does not exist",
            )),
        }
    }

    pub async fn list_execution_target_authorizations(
        &self,
        principal_id: &str,
        target_id: Option<String>,
        active_only: bool,
    ) -> SdkResult<Vec<ExecutionTargetAuthorizationRecord>> {
        self.runtime
            .list_execution_target_authorizations(ExecutionTargetAuthorizationFilter {
                target_id,
                owner_principal_id: Some(principal_id.to_string()),
                active_only,
                limit: Some(1_000),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_execution_target_authorization(
        &self,
        principal_id: &str,
        authorization_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> SdkResult<ExecutionTargetAuthorizationRecord> {
        let current = self
            .runtime
            .get_execution_target_authorization(authorization_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Execution Target authorization '{authorization_id}' does not exist"),
                )
            })?;
        if current.owner_principal_id != principal_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "the current Principal cannot revoke this Execution Target authorization",
            ));
        }
        match self
            .runtime
            .revoke_execution_target_authorization(authorization_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionTargetAuthorizationMutation::Updated(record)
            | ExecutionTargetAuthorizationMutation::Existing(record) => Ok(record),
            ExecutionTargetAuthorizationMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Target authorization '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            ExecutionTargetAuthorizationMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Execution Target authorization '{authorization_id}' does not exist"),
            )),
            ExecutionTargetAuthorizationMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "revoking an Execution Target authorization returned an invalid created state",
            )),
        }
    }

    pub async fn list_capability_leases(
        &self,
        principal_id: &str,
        thread_id: Option<String>,
        target_id: Option<String>,
        active_only: bool,
        cursor: Option<String>,
        limit: usize,
    ) -> SdkResult<crate::memory::RuntimeInventoryPage> {
        let query = crate::memory::RuntimeInventoryQuery {
            kind: crate::memory::RuntimeInventoryKind::Leases,
            principal_id: principal_id.into(),
            context_id: None,
            thread_id,
            target_id,
            active_only,
            cursor,
            limit,
        };
        if !(1..=200).contains(&limit) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "invalid Lease page limit",
            ));
        }
        query
            .validate()
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .read_operator_inventory_page(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_capability_lease(
        &self,
        principal_id: &str,
        lease_id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> SdkResult<CapabilityLeaseRecord> {
        let current = self
            .runtime
            .get_owned_capability_lease(lease_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Capability Lease '{lease_id}' does not exist"),
                )
            })?;
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{lease_id}' revision conflict; current revision is {}",
                    current.revision
                ),
            ));
        }
        match self
            .runtime
            .revoke_capability_lease(lease_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            CapabilityLeaseMutation::Updated(lease) | CapabilityLeaseMutation::Existing(lease) => {
                Ok(lease)
            }
            CapabilityLeaseMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            CapabilityLeaseMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Capability Lease '{lease_id}' does not exist"),
            )),
            CapabilityLeaseMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "revoking a Capability Lease returned an invalid created state",
            )),
        }
    }

    pub async fn restrict_capability_lease(
        &self,
        principal_id: &str,
        lease_id: &str,
        expected_revision: u64,
        restriction: CapabilityLeaseRestriction,
    ) -> SdkResult<CapabilityLeaseRecord> {
        let current = self
            .runtime
            .get_owned_capability_lease(lease_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Capability Lease '{lease_id}' does not exist"),
                )
            })?;
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{lease_id}' revision conflict; current revision is {}",
                    current.revision
                ),
            ));
        }
        let current_delta =
            serde_json::from_value::<crate::approval::CapabilityDelta>(current.requested.clone())
                .map_err(SdkError::internal)?;
        let restricted_delta = serde_json::from_value::<crate::approval::CapabilityDelta>(
            restriction.requested.clone(),
        )
        .map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("Invalid Capability Lease permission boundary: {error}"),
            )
        })?;
        if restricted_delta.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An empty authorization rule must be revoked instead of adjusted",
            ));
        }
        let target = self
            .runtime
            .get_execution_target(&current.target_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    "Authorization rule Target does not exist",
                )
            })?;
        if !restricted_delta.is_subset_of_for_target(&current_delta, &target) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An authorization rule adjustment cannot expand its permission boundary",
            ));
        }
        let now = chrono::Utc::now();
        if restriction.expires_at <= now || restriction.expires_at > current.expires_at {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "An authorization rule adjustment may only shorten a still-future expiry",
            ));
        }
        match self
            .runtime
            .restrict_capability_lease(lease_id, expected_revision, restriction)
            .await
            .map_err(SdkError::internal)?
        {
            CapabilityLeaseMutation::Updated(lease) | CapabilityLeaseMutation::Existing(lease) => {
                Ok(lease)
            }
            CapabilityLeaseMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Capability Lease '{}' revision conflict; current revision is {}",
                    current.id, current.revision
                ),
            )),
            CapabilityLeaseMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Capability Lease '{lease_id}' does not exist"),
            )),
            CapabilityLeaseMutation::Created(_) => Err(SdkError::new(
                SdkErrorCode::Internal,
                "restricting a Capability Lease returned an invalid created state",
            )),
        }
    }

    pub async fn create_node_pairing_code(
        &self,
        principal_id: &str,
        command: CreateNodePairingCodeCommand,
    ) -> SdkResult<NodePairingCode> {
        if principal_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal ID cannot be empty",
            ));
        }
        let ttl = command.expires_in_seconds.clamp(1, 900);
        let code = random_secret("pair", 20)?;
        let expires_at =
            chrono::Utc::now() + chrono::Duration::seconds(i64::try_from(ttl).unwrap_or(900));
        self.runtime
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: hash_secret(&code),
                owner_principal_id: principal_id.to_string(),
                expires_at,
            })
            .await
            .map_err(SdkError::internal)?;
        Ok(NodePairingCode { code, expires_at })
    }

    pub async fn pair_execution_node(
        &self,
        command: PairExecutionNodeCommand,
    ) -> SdkResult<PairedExecutionNode> {
        if command.code.trim().is_empty()
            || command.name.trim().is_empty()
            || command.device_key_fingerprint.trim().is_empty()
            || command.device_public_key.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "pairing code, Node name, device key fingerprint, and public key cannot be empty",
            ));
        }
        if command.protocol_version == 0 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge protocol_version must be greater than 0",
            ));
        }
        if !command.metadata.is_object() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge metadata must be a JSON object",
            ));
        }
        let node_id = match command.node_id {
            Some(node_id) if !node_id.trim().is_empty() => node_id,
            _ => random_secret("node", 12)?,
        };
        let public_key = decode_hex(&command.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("invalid Edge device_public_key: {error}"),
            )
        })?;
        let expected_fingerprint = format!("sha256:{:x}", Sha256::digest(&public_key));
        if command.device_key_fingerprint != expected_fingerprint {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge device public key does not match its fingerprint",
            ));
        }
        let node = self
            .runtime
            .pair_execution_node(PairExecutionNode {
                code_hash: hash_secret(&command.code),
                node_id,
                name: command.name,
                device_key_fingerprint: command.device_key_fingerprint,
                device_public_key: command.device_public_key,
                protocol_version: command.protocol_version,
                platform: command.platform,
                capabilities: command.capabilities,
                metadata: command.metadata,
            })
            .await
            .map_err(classify_node_pairing_store_error)?;
        Ok(PairedExecutionNode { node })
    }

    pub async fn create_execution_node_identity_challenge(
        &self,
        node_id: &str,
    ) -> SdkResult<ExecutionNodeIdentityChallenge> {
        if node_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Node ID cannot be empty",
            ));
        }
        let challenge_id = random_secret("challenge", 16)?;
        let nonce = random_secret("nonce", 32)?;
        let expires_at = chrono::Utc::now() + chrono::Duration::seconds(60);
        self.runtime
            .create_execution_node_challenge(NewExecutionNodeChallenge {
                id: challenge_id.clone(),
                node_id: node_id.to_string(),
                nonce_hash: hash_secret(&nonce),
                expires_at,
            })
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::NotFound, error.to_string()))?;
        Ok(ExecutionNodeIdentityChallenge {
            challenge_id,
            nonce,
            expires_at,
        })
    }

    pub async fn connect_execution_node(
        &self,
        node_id: &str,
        command: ConnectExecutionNodeCommand,
    ) -> SdkResult<ExecutionNodeConnection> {
        if node_id.trim().is_empty()
            || command.challenge_id.trim().is_empty()
            || command.nonce.trim().is_empty()
            || command.signature.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Node connection proof is incomplete",
            ));
        }
        let node = self
            .runtime
            .consume_execution_node_challenge(
                node_id,
                &command.challenge_id,
                &hash_secret(&command.nonce),
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node challenge is invalid, expired, or already used",
                )
            })?;
        let public_key = decode_hex(&node.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Internal,
                format!("Execution Node public key storage is corrupted: {error}"),
            )
        })?;
        let signature = decode_hex(&command.signature).map_err(|error| {
            SdkError::new(
                SdkErrorCode::Unauthorized,
                format!("invalid Execution Node signature: {error}"),
            )
        })?;
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
            .verify(
                &execution_node_connection_proof_message(
                    node_id,
                    &command.challenge_id,
                    &command.nonce,
                ),
                &signature,
            )
            .map_err(|_| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node device signature verification failed",
                )
            })?;
        let token = random_secret("edge_connection", 32)?;
        let expires_at = chrono::Utc::now() + chrono::Duration::minutes(15);
        self.runtime
            .issue_execution_node_connection_token(node_id, &hash_secret(&token), expires_at)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "Execution Node is revoked or does not exist",
                )
            })?;
        Ok(ExecutionNodeConnection { token, expires_at })
    }

    pub async fn heartbeat_execution_node(
        &self,
        node_id: &str,
        device_token: &str,
        command: ExecutionNodeHeartbeatCommand,
    ) -> SdkResult<ExecutionNodeRecord> {
        let node = self.authenticate_node(node_id, device_token).await?;
        if command.targets.len() > self.runtime.config().edge_execution.max_targets_per_node {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!(
                    "a single Node can publish at most {} Targets at once",
                    self.runtime.config().edge_execution.max_targets_per_node
                ),
            ));
        }
        let updated = self
            .runtime
            .heartbeat_execution_node(
                node_id,
                command.platform,
                command.capabilities,
                command.metadata,
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        for mut target in command.targets {
            if !matches!(
                target.kind,
                ExecutionTargetKind::EdgeNode | ExecutionTargetKind::ManagedSsh
            ) {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "an Edge Node can publish only edge_node or managed_ssh Targets",
                ));
            }
            target.owner_principal_id = Some(node.owner_principal_id.clone());
            target.provider_node_id = Some(node.id.clone());
            target.last_seen_at = Some(chrono::Utc::now());
            self.runtime
                .register_execution_target(target)
                .await
                .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?;
        }
        Ok(updated)
    }

    pub async fn list_execution_nodes(
        &self,
        principal_id: &str,
    ) -> SdkResult<Vec<ExecutionNodeRecord>> {
        self.runtime
            .list_execution_nodes(principal_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn revoke_execution_node(
        &self,
        principal_id: &str,
        node_id: &str,
        expected_revision: u64,
    ) -> SdkResult<ExecutionNodeRecord> {
        let current = self
            .runtime
            .get_owned_execution_node(node_id, principal_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        if current.revision != expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            ));
        }
        let updated = self
            .runtime
            .revoke_execution_node(node_id, principal_id, expected_revision)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(SdkErrorCode::NotFound, "Execution Node does not exist")
            })?;
        if updated.status != ExecutionNodeStatus::Revoked {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revocation was not committed; current revision is {}",
                    updated.revision
                ),
            ));
        }
        Ok(updated)
    }

    pub async fn rotate_execution_node_key(
        &self,
        node_id: &str,
        device_token: &str,
        command: RotateExecutionNodeKeyCommand,
    ) -> SdkResult<ExecutionNodeRecord> {
        let current = self.authenticate_node(node_id, device_token).await?;
        if current.revision != command.expected_revision {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            ));
        }
        let public_key = decode_hex(&command.device_public_key).map_err(|error| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                format!("invalid Edge device_public_key: {error}"),
            )
        })?;
        let expected_fingerprint = format!("sha256:{:x}", Sha256::digest(&public_key));
        if command.device_key_fingerprint != expected_fingerprint {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "new Edge device public key does not match its fingerprint",
            ));
        }
        match self
            .runtime
            .rotate_execution_node_key(
                node_id,
                command.expected_revision,
                &command.device_key_fingerprint,
                &command.device_public_key,
            )
            .await
            .map_err(SdkError::internal)?
        {
            ExecutionNodeMutation::Updated(node) => Ok(node),
            ExecutionNodeMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Node revision conflict: current revision is {}",
                    current.revision
                ),
            )),
            ExecutionNodeMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Node does not exist",
            )),
        }
    }

    pub async fn claim_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        command: ClaimEdgeCommand,
    ) -> SdkResult<Option<EdgeCommandRecord>> {
        self.authenticate_node(node_id, device_token).await?;
        if command.worker_id.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "worker_id cannot be empty",
            ));
        }
        let lease_seconds = command.lease_seconds.clamp(5, 300);
        let claim_token = random_secret("claim", 24)?;
        self.runtime
            .claim_edge_command(
                node_id,
                &command.worker_id,
                &claim_token,
                chrono::Utc::now()
                    + chrono::Duration::seconds(i64::try_from(lease_seconds).unwrap_or(30)),
                self.runtime.config().edge_execution.max_in_flight_per_node,
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn heartbeat_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: HeartbeatEdgeCommand,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        let lease_seconds = command.lease_seconds.clamp(5, 300);
        match self
            .runtime
            .heartbeat_edge_command(
                job_id,
                command.expected_revision,
                &command.claim_token,
                chrono::Utc::now()
                    + chrono::Duration::seconds(i64::try_from(lease_seconds).unwrap_or(30)),
                command.side_effect_started,
                command.progress,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current }
                if current.status == EdgeCommandStatus::CancelRequested
                    && current.claim_token.as_deref() == Some(command.claim_token.as_str()) =>
            {
                // Cancellation advances the durable revision. Returning that
                // authoritative record lets the still-owning Worker stop the
                // local process and submit Cancelled exactly once instead of
                // treating the expected revision change as a lost connection.
                Ok(current)
            }
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn escalate_edge_command_approval(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: EscalateEdgeCommandApproval,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        match self
            .runtime
            .escalate_edge_command_approval(
                job_id,
                command.expected_revision,
                &command.claim_token,
                command.escalation,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn materialize_edge_command_secrets(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: MaterializeEdgeCommandSecretsCommand,
    ) -> SdkResult<MaterializedEdgeCommandSecrets> {
        if command.claim_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Edge secret materialization is missing a claim token",
            ));
        }
        let record = self
            .authorize_node_command(node_id, device_token, job_id)
            .await?;
        if record.tool_name != "exec" {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge secret materialization is supported only for exec commands",
            ));
        }
        if record.status != EdgeCommandStatus::Claimed
            || record.claimed_by.as_deref()
                == Some(crate::execution_target::EDGE_APPROVAL_WAIT_CLAIMED_BY)
            || record.claim_token.as_deref() != Some(command.claim_token.as_str())
            || record
                .lease_expires_at
                .is_none_or(|expires_at| expires_at <= chrono::Utc::now())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the Edge Command's claim lease is no longer valid for secret materialization",
            ));
        }
        let route: crate::execution_target::ExecutionRouteSnapshot =
            serde_json::from_value(record.route.clone()).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command has an invalid frozen Route: {error}"),
                )
            })?;
        if route.backend_kind != ExecutionTargetKind::EdgeNode
            || route.provider_node_id.as_deref() != Some(node_id)
            || route.target_id != record.target_id
        {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Edge Command Route is not authorized for Edge secret materialization",
            ));
        }
        let frozen_names =
            crate::tool::exec_requested_secret_env(&record.arguments).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command arguments carry invalid secret_env: {error}"),
                )
            })?;
        if frozen_names.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge Command did not freeze any secret_env aliases",
            ));
        }
        let requested_names =
            crate::tool::validate_secret_env_names(&command.secret_env).map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Invalid secret_env request: {error}"),
                )
            })?;
        if requested_names.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "secret_env request must contain at least one alias",
            ));
        }
        for name in &requested_names {
            if !frozen_names.iter().any(|frozen| frozen == name) {
                return Err(SdkError::new(
                    SdkErrorCode::Forbidden,
                    format!(
                        "secret_env '{name}' was not part of the frozen Edge Command request"
                    ),
                ));
            }
        }
        let job = self
            .runtime
            .get_execution_job(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "ExecutionJob does not exist"))?;
        if job.status.is_terminal() || job.cancel_requested_at.is_some() {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "ExecutionJob is no longer active for secret materialization",
            ));
        }
        let authority: Option<crate::execution_target::EdgeExecutionAuthority> = record
            .route
            .get(crate::execution_target::EDGE_EXECUTION_AUTHORITY_KEY)
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("Edge Command carries invalid control-plane authority: {error}"),
                )
            })?;
        let authorized = authority.as_ref().is_some_and(|auth| {
            auth.full_access
                || auth.approval_grant.as_ref().is_some_and(|grant| {
                    requested_names
                        .iter()
                        .all(|name| grant.requested.secret_env.contains(name))
                })
        });
        if !authorized {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Runtime control plane has not authorized secret_env materialization for this Edge command",
            ));
        }
        let secret_env = self
            .runtime
            .materialize_edge_command_secrets_for_job(&job, &requested_names)
            .await
            .map_err(|error| match error {
                crate::runtime::EdgeSecretMaterializationError::NotFound(msg) => {
                    SdkError::new(SdkErrorCode::NotFound, msg)
                }
                crate::runtime::EdgeSecretMaterializationError::Forbidden(msg) => {
                    SdkError::new(SdkErrorCode::Forbidden, msg)
                }
                crate::runtime::EdgeSecretMaterializationError::Internal(err) => {
                    SdkError::internal(err)
                }
            })?;
        Ok(MaterializedEdgeCommandSecrets { secret_env })
    }

    pub async fn append_edge_command_output(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: AppendEdgeOutputCommand,
    ) -> SdkResult<EdgeCommandOutputChunk> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        if command.text.is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge output chunk cannot be empty",
            ));
        }
        if command.text.len() > 64 * 1024 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge output chunk cannot exceed 64 KiB",
            ));
        }
        self.runtime
            .append_edge_command_output(job_id, &command.claim_token, command.stream, &command.text)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn list_edge_command_output(
        &self,
        job_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> SdkResult<Vec<EdgeCommandOutputChunk>> {
        self.runtime
            .list_edge_command_output(job_id, after_sequence, limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn finish_edge_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        command: FinishEdgeCommand,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authorize_node_command(node_id, device_token, job_id)
            .await?;
        if !matches!(
            command.status,
            EdgeCommandStatus::Succeeded | EdgeCommandStatus::Failed | EdgeCommandStatus::Cancelled
        ) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Edge Node can submit only succeeded, failed, or cancelled terminal states",
            ));
        }
        match self
            .runtime
            .finish_edge_command(
                job_id,
                command.expected_revision,
                &command.claim_token,
                command.status,
                command.output,
                command.error,
            )
            .await
            .map_err(SdkError::internal)?
        {
            EdgeCommandMutation::Updated(command) => Ok(command),
            EdgeCommandMutation::Conflict { current } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Edge Command revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            EdgeCommandMutation::NotFound => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Edge Command does not exist",
            )),
        }
    }

    pub async fn reserve_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        command: ReserveEdgeBackgroundExecutionCommand,
    ) -> SdkResult<EdgeBackgroundExecutionLease> {
        let parent = self
            .authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        if parent.status != EdgeCommandStatus::Claimed
            || parent.revision != command.expected_parent_revision
            || parent.claim_token.as_deref() != Some(command.parent_claim_token.as_str())
            || parent.claimed_by.as_deref() != Some(command.worker_id.as_str())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the parent Edge Command revision, worker, or claim token no longer owns this background spawn",
            ));
        }
        if command.background_source.trim().is_empty()
            || command.child_claim_token.trim().is_empty()
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "background_source and child_claim_token cannot be empty",
            ));
        }
        let job = self
            .runtime
            .reserve_edge_background_execution(
                node_id,
                parent_job_id,
                &command.worker_id,
                &command.child_claim_token,
                command.lease_seconds,
                &command.background_source,
            )
            .await
            .map_err(SdkError::internal)?;
        Ok(EdgeBackgroundExecutionLease {
            job,
            claim_token: command.child_claim_token,
        })
    }

    pub async fn heartbeat_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: HeartbeatEdgeBackgroundExecutionCommand,
    ) -> SdkResult<ExecutionJobRecord> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        match self
            .runtime
            .heartbeat_edge_background_execution(
                task_id,
                command.expected_revision,
                &command.claim_token,
                command.lease_seconds,
                command.side_effect_started,
                command.progress_ref.as_deref(),
            )
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. }
                if current.claim_token.as_deref() == Some(command.claim_token.as_str())
                    && current.cancel_requested_at.is_some() =>
            {
                Ok(current)
            }
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "background ExecutionJob revision or claim conflict; current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected { reason, .. } => {
                Err(SdkError::new(SdkErrorCode::Conflict, reason))
            }
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "background ExecutionJob does not exist",
            )),
        }
    }

    pub async fn finish_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: FinishEdgeBackgroundExecutionCommand,
    ) -> SdkResult<bool> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        self.runtime
            .finish_edge_background_execution(
                task_id,
                &command.claim_token,
                command.exit_code,
                &command.output,
                &command.residual_note,
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn cancel_edge_background_execution(
        &self,
        node_id: &str,
        device_token: &str,
        parent_job_id: &str,
        task_id: &str,
        command: CancelEdgeBackgroundExecutionCommand,
    ) -> SdkResult<ExecutionJobRecord> {
        self.authorize_node_command(node_id, device_token, parent_job_id)
            .await?;
        match self
            .runtime
            .cancel_edge_background_execution(
                task_id,
                command.expected_revision,
                &command.claim_token,
                &command.reason,
            )
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "background ExecutionJob cancel conflict; current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected { reason, .. } => {
                Err(SdkError::new(SdkErrorCode::Conflict, reason))
            }
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "background ExecutionJob does not exist",
            )),
        }
    }

    pub async fn list_execution_jobs(
        &self,
        principal_id: &str,
        query: ExecutionJobQuery,
    ) -> SdkResult<crate::memory::product_page::CursorPage<crate::memory::job_header::JobHeader>>
    {
        let limit = query.limit.unwrap_or(100);
        if !(1..=100).contains(&limit)
            || query.thread_ids.len() > 100
            || query.root_turn_ids.len() > 32
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Job query exceeds its row or scope budget",
            ));
        }
        let filter = ExecutionJobFilter {
            context_id: query.context_id,
            session_id: query.session_id,
            thread_id: query.thread_id,
            thread_ids: query.thread_ids,
            root_turn_ids: query.root_turn_ids,
            visible_principal_id: Some(principal_id.into()),
            include_legacy_principal: self.runtime.identity().principal_id == principal_id,
            target_id: query.target_id,
            status: query.status,
            include_terminal: query.include_terminal,
            newest_first: query.newest_first,
            limit: Some(limit),
            ..Default::default()
        };
        if !filter.root_turn_ids.is_empty()
            && (filter.context_id.is_none() || filter.session_id.is_none())
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Job roots require Context and Session scope",
            ));
        }
        validate_product_page(
            crate::memory::product_page::job_scope(&filter),
            query.cursor.as_deref(),
            limit,
        )?;
        self.runtime
            .job_metadata_page(filter, query.cursor.as_deref(), limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn submit_artifact_transfer(
        &self,
        principal_id: &str,
        command: SubmitArtifactTransferCommand,
    ) -> SdkResult<ArtifactTransferExecutionRecord> {
        self.authorize_session(principal_id, &command.session_id)
            .await?;
        self.runtime
            .submit_artifact_transfer(principal_id, &command.session_id, command.transfer)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn artifact_transfer_output(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<ArtifactTransferOutput> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        if job.tool_name != crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Execution Job is not an Artifact Transfer",
            ));
        }
        let event = match job.result_event_id.as_deref() {
            Some(event_id) => self
                .runtime
                .query_events(QueryFilter {
                    event_id: Some(event_id.to_string()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
                .map_err(SdkError::internal)?
                .into_iter()
                .next(),
            None => None,
        };
        Ok(ArtifactTransferOutput { job, event })
    }

    pub async fn inspect_execution_job(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<ExecutionJobRecord> {
        let job = self
            .runtime
            .get_execution_job(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Execution Job does not exist"))?;
        if !self.execution_job_visible_to_principal(&job, principal_id) {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "the current Principal cannot access this Execution Job",
            ));
        }
        Ok(job)
    }

    /// Read authorized workspace bytes on the invoking Job's actual node.
    /// This does not create a permission grant, Job, or model request.
    pub async fn read_execution_workspace_file(
        &self,
        principal_id: &str,
        job_id: &str,
        request: crate::runtime::ExecutionWorkspaceRead,
    ) -> SdkResult<crate::runtime::ExecutionWorkspaceFile> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        self.authorize_session(principal_id, &job.session_id)
            .await?;
        let file = self
            .runtime
            .read_execution_workspace_file(principal_id, job_id, request)
            .await
            .map_err(|message| SdkError::new(SdkErrorCode::Forbidden, message))?;
        self.authorize_session(principal_id, &job.session_id)
            .await?;
        Ok(file)
    }

    /// Read-only PTY projection. The initiating Human, Session membership and
    /// exact Context are checked before and after any physical screen read.
    pub async fn session_terminals(
        &self,
        principal_id: &str,
        session_id: &str,
        root_ids: Option<Vec<String>>,
        scope_ref: Option<String>,
        cursor: Option<String>,
        limit: usize,
    ) -> SdkResult<Vec<crate::memory::terminal::TerminalSessionRecord>> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .list(&crate::memory::terminal::TerminalSessionFilter {
                principal_id: principal_id.into(),
                session_id: session_id.into(),
                context_id: session.context_id,
                root_ids,
                scope_ref,
                cursor,
                limit,
            })
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
        scrollback: usize,
    ) -> SdkResult<crate::terminal::TerminalView> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .view(
                terminal_id,
                session_id,
                &session.context_id,
                principal_id,
                scrollback.min(500),
            )
            .await
            .map_err(terminal_sdk_error)
    }
    pub async fn session_terminal_metadata(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
    ) -> SdkResult<crate::memory::terminal::TerminalSessionRecord> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .metadata(terminal_id, session_id, &session.context_id, principal_id)
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal_command(
        &self,
        principal_id: &str,
        session_id: &str,
        terminal_id: &str,
        command: crate::terminal::TerminalHumanCommand,
    ) -> SdkResult<serde_json::Value> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .human_control(
                principal_id,
                session_id,
                &session.context_id,
                terminal_id,
                command,
            )
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn session_terminal_open(
        &self,
        principal_id: &str,
        session_id: &str,
        request: crate::terminal::TerminalHumanOpen,
    ) -> SdkResult<crate::terminal::TerminalView> {
        let session = self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .terminals()
            .human_open(principal_id, session_id, &session.context_id, request)
            .await
            .map_err(terminal_sdk_error)
    }

    pub async fn inspect_execution_job_result(
        &self,
        principal_id: &str,
        job_id: &str,
    ) -> SdkResult<Option<Event>> {
        let job = self.inspect_execution_job(principal_id, job_id).await?;
        let Some(event_id) = job.result_event_id else {
            return Ok(None);
        };
        let events = self
            .runtime
            .query_events(QueryFilter {
                event_id: Some(event_id),
                session_id: Some(job.session_id),
                context_id: Some(job.context_id),
                ..Default::default()
            })
            .await
            .map_err(SdkError::internal)?;
        Ok(events.into_iter().next())
    }

    pub async fn cancel_execution_job(
        &self,
        principal_id: &str,
        job_id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> SdkResult<ExecutionJobRecord> {
        self.inspect_execution_job(principal_id, job_id).await?;
        match self
            .runtime
            .request_execution_job_cancel(job_id, expected_revision, reason)
            .await
            .map_err(SdkError::internal)?
        {
            JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
            JobReceipt::Conflict { current, .. } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Job revision conflict: current revision is {}",
                    current.revision
                ),
            )),
            JobReceipt::Rejected {
                current, reason, ..
            } => Err(SdkError::new(
                SdkErrorCode::Conflict,
                format!(
                    "Execution Job is currently {}; it cannot be cancelled: {reason}",
                    current.status.as_str()
                ),
            )),
            JobReceipt::NotFound { .. } => Err(SdkError::new(
                SdkErrorCode::NotFound,
                "Execution Job does not exist",
            )),
        }
    }

    fn execution_job_visible_to_principal(
        &self,
        job: &ExecutionJobRecord,
        principal_id: &str,
    ) -> bool {
        job.initiating_principal_id.as_deref() == Some(principal_id)
            || (job.initiating_principal_id.is_none()
                && self.runtime.identity().principal_id == principal_id)
    }

    async fn authenticate_node(
        &self,
        node_id: &str,
        device_token: &str,
    ) -> SdkResult<ExecutionNodeRecord> {
        if node_id.trim().is_empty() || device_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Execution Node credential is missing",
            ));
        }
        let node = self
            .runtime
            .authenticate_execution_node(node_id, &hash_secret(device_token))
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::Unauthorized,
                    "invalid Execution Node credential",
                )
            })?;
        if node.status == ExecutionNodeStatus::Revoked {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Execution Node has been revoked",
            ));
        }
        Ok(node)
    }

    async fn authorize_node_command(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
    ) -> SdkResult<EdgeCommandRecord> {
        self.authenticate_node(node_id, device_token).await?;
        let command = self
            .runtime
            .get_edge_command(job_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Edge Command does not exist"))?;
        if command.provider_node_id != node_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "an Execution Node cannot access another Node's commands",
            ));
        }
        Ok(command)
    }

    /// Authorizes the private Artifact byte channel. The existing device
    /// connection proves Node identity; the per-command claim token fences the
    /// current Worker lease. Neither credential is encoded into a Route or an
    /// Artifact descriptor.
    pub async fn authorize_edge_artifact_channel(
        &self,
        node_id: &str,
        device_token: &str,
        job_id: &str,
        claim_token: &str,
        expected_direction: EdgeArtifactDataDirection,
    ) -> SdkResult<(EdgeCommandRecord, EdgeArtifactDataChannel)> {
        if claim_token.trim().is_empty() {
            return Err(SdkError::new(
                SdkErrorCode::Unauthorized,
                "Edge Artifact channel is missing a claim token",
            ));
        }
        let command = self
            .authorize_node_command(node_id, device_token, job_id)
            .await?;
        if command.tool_name != ARTIFACT_TRANSFER_TOOL_NAME {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Edge Command is not an Artifact Transfer",
            ));
        }
        if command.status != EdgeCommandStatus::Claimed
            || command.claim_token.as_deref() != Some(claim_token)
            || command
                .lease_expires_at
                .is_none_or(|expires_at| expires_at <= chrono::Utc::now())
        {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "the Edge Artifact channel's Command claim is no longer valid",
            ));
        }
        let channel = edge_artifact_data_channel_from_route(&command.route)
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    "Edge Artifact Command is missing a private data channel",
                )
            })?;
        if channel.direction != expected_direction {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Edge Artifact channel direction does not match the frozen Route",
            ));
        }
        Ok((command, channel))
    }

    pub async fn create_session(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
    ) -> SdkResult<SessionRecord> {
        self.create_session_with_evaluation(
            principal,
            session,
            crate::memory::InitialSessionEvaluation::default(),
        )
        .await
    }

    pub async fn create_session_with_evaluation(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
        evaluation: crate::memory::InitialSessionEvaluation,
    ) -> SdkResult<SessionRecord> {
        self.create_session_with_options(
            principal,
            session,
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: crate::memory::SessionContextSharing::Shared,
            },
        )
        .await
    }

    pub async fn create_session_with_options(
        &self,
        principal: PrincipalAssertion,
        session: NewSession,
        options: crate::memory::InitialSessionOptions,
    ) -> SdkResult<SessionRecord> {
        crate::memory::product_page::validate_title(&session.title)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        if let Some(parent_session_id) = session.parent_session_id.as_deref() {
            self.authorize_session(&principal.principal_id, parent_session_id)
                .await?;
        }
        self.runtime
            .create_session_for_principal_with_options(session, principal, options)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Explicitly binds a legacy Session after a trusted ingress has looked up
    /// its pre-existing ownership mapping. The SDK never guesses this mapping.
    pub async fn bind_existing_session(
        &self,
        principal: PrincipalAssertion,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        let session = self
            .runtime
            .get_session(session_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })?;
        self.runtime
            .bind_session_principal(session_id, principal)
            .await
            .map_err(SdkError::internal)?;
        Ok(session)
    }

    /// Adopts legacy Sessions that have no active Principal binding into the
    /// built-in Principal used by a single-user/default host. Sessions already
    /// owned by an ingress Principal are never changed: operator visibility is
    /// an authorization concern, not Session participation. This deliberately
    /// never runs in trusted-gateway mode, where only the gateway owns legacy
    /// Session ownership mappings.
    pub async fn adopt_sessions_for_default_principal(
        &self,
        principal: PrincipalAssertion,
        include_archived: bool,
    ) -> SdkResult<usize> {
        self.runtime
            .bind_unbound_sessions_to_principal(principal, include_archived)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn get_session(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        self.authorize_session(principal_id, session_id).await
    }

    pub async fn update_session(
        &self,
        principal_id: &str,
        session_id: &str,
        update: SessionUpdate,
    ) -> SdkResult<SessionRecord> {
        self.authorize_session(principal_id, session_id).await?;
        if let Some(Some(target_id)) = update.default_target_id.as_ref() {
            self.inspect_execution_target(principal_id, target_id)
                .await?;
        }
        self.runtime
            .update_session(session_id, update)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Change only the Evaluation model policy of a Session from the
    /// administrative control plane.
    ///
    /// This deliberately bypasses participant authorization because it does
    /// not impersonate a participant or append conversation data. Keep title,
    /// lifecycle, and every other Session mutation on `update_session`.
    pub async fn set_session_model_as_operator(
        &self,
        session_id: &str,
        model_alias: Option<String>,
    ) -> SdkResult<SessionRecord> {
        self.set_session_evaluation_policy_as_operator(session_id, Some(model_alias), None)
            .await
    }

    /// Change only the model-evaluation policy of a Session from the
    /// administrative control plane. Conversation authorship and lifecycle
    /// remain protected by participant authorization.
    pub async fn set_session_evaluation_policy_as_operator(
        &self,
        session_id: &str,
        model_alias: Option<Option<String>>,
        reasoning_effort: Option<Option<String>>,
    ) -> SdkResult<SessionRecord> {
        self.runtime
            .update_session(
                session_id,
                SessionUpdate {
                    title: None,
                    status: None,
                    model_alias,
                    reasoning_effort,
                    permission_mode: None,
                    sandbox_mode: None,
                    default_target_id: None,
                    context_sharing: None,
                },
            )
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Change whether a Session's conversation history participates in other
    /// Sessions' automatic Context working sets from the administrative
    /// control plane. Owning Principals may also update this via `update_session`.
    pub async fn set_session_context_sharing_as_operator(
        &self,
        session_id: &str,
        sharing: crate::memory::SessionContextSharing,
    ) -> SdkResult<SessionRecord> {
        self.runtime
            .set_session_context_sharing(session_id, sharing)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })
    }

    /// Principal and all caller-supplied filters are applied in the native seek,
    /// before the row budget. The cursor is not a grant.
    pub async fn list_sessions_page(
        &self,
        principal_id: &str,
        mut query: crate::memory::RuntimeDirectoryQuery,
    ) -> SdkResult<crate::memory::RuntimeDirectoryPage> {
        query.kind = crate::memory::RuntimeDirectoryKind::Sessions;
        query.principal_id = Some(principal_id.into());
        self.runtime
            .read_runtime_directory_page(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        command: CreateMessageAttachmentStageCommand,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage> {
        let session = self
            .authorize_session(&principal.principal_id, &command.session_id)
            .await?;
        if session.status == crate::memory::SessionStatus::Archived {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "an archived Session cannot accept attachment drafts",
            ));
        }
        self.runtime
            .message_attachment_stages()
            .create(
                crate::model_input::NewMessageAttachmentStage {
                    stage_id: command.stage_id,
                    principal_id: principal.principal_id.clone(),
                    session_id: command.session_id,
                    client_message_id: command.client_message_id,
                    name: command.name,
                    media_type: command.media_type,
                    size_bytes: command.size_bytes,
                    expected_sha256: command.expected_sha256,
                },
                self.runtime.config().model_input.import_limits(),
            )
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn inspect_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .inspect(&principal.principal_id, session_id, stage_id)
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn list_message_attachment_stages(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        client_message_id: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::model_input::MessageAttachmentStagePage> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        let page = self
            .runtime
            .message_attachment_stages()
            .list(
                &principal.principal_id,
                session_id,
                client_message_id,
                cursor,
                limit,
            )
            .await
            .map_err(classify_message_attachment_stage_error)?;
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        Ok(page)
    }

    pub async fn upload_message_attachment_stage<S, B, E>(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
        offset: u64,
        stream: S,
    ) -> SdkResult<crate::model_input::MessageAttachmentStage>
    where
        S: futures_util::Stream<Item = Result<B, E>>,
        B: AsRef<[u8]>,
        E: std::fmt::Display,
    {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .upload(
                &principal.principal_id,
                session_id,
                stage_id,
                offset,
                stream,
            )
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn cancel_message_attachment_stage(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        stage_id: &str,
    ) -> SdkResult<()> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        self.runtime
            .message_attachment_stages()
            .cancel(&principal.principal_id, session_id, stage_id)
            .await
            .map_err(classify_message_attachment_stage_error)
    }

    pub async fn send_message(
        &self,
        principal: &PrincipalAssertion,
        command: SendMessageCommand,
    ) -> SdkResult<MessageReceipt> {
        // Runtime ingress validates the Session and optional Target before any
        // durable side effect, while the source Principal is authoritatively
        // revalidated inside the atomic `claim_message` transaction. Repeating
        // those directory reads in this SDK facade adds no authority and turns
        // one remote ingress into a chain of duplicate PostgreSQL round trips.
        self.runtime
            .session(command.session_id)
            .send_as_principal_with_options(
                command.text,
                command.actor,
                principal.principal_id.clone(),
                command.client_message_id,
                SessionMessageOptions {
                    response_annotations: command.response_annotations,
                    input_destination: command.input_destination,
                    requested_harness: command.harness,
                    attachments: command.attachments,
                    staged_attachment_ids: command.staged_attachment_ids,
                    references: command.references,
                    dispatch_mode: command.dispatch_mode,
                    model_alias: command.model_alias,
                    reasoning_effort: command.reasoning_effort,
                    target_id: command.target_id,
                },
            )
            .await
            .map_err(|error| {
                let code = error
                    .downcast_ref::<MessageIngressError>()
                    .map(|error| match error.kind {
                        MessageIngressErrorKind::InvalidArgument => SdkErrorCode::InvalidArgument,
                        MessageIngressErrorKind::ResourceExhausted => {
                            SdkErrorCode::ResourceExhausted
                        }
                        MessageIngressErrorKind::Conflict => SdkErrorCode::Conflict,
                        MessageIngressErrorKind::Forbidden => SdkErrorCode::Forbidden,
                    })
                    .unwrap_or(SdkErrorCode::InvalidArgument);
                SdkError::new(code, error.to_string())
            })
    }

    pub async fn retry_dialogue_turn(
        &self,
        principal: &PrincipalAssertion,
        command: RetryDialogueTurnCommand,
    ) -> SdkResult<DialogueTurnRetryReceipt> {
        self.authorize_session(&principal.principal_id, &command.session_id)
            .await?;
        self.runtime
            .session(command.session_id)
            .retry_dialogue_turn_as_principal(
                command.root_turn_id,
                principal.principal_id.clone(),
                command.expected_thread_revision,
                command.expected_result_event_id,
                command.retry_request_id,
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    pub async fn session_events(
        &self,
        principal_id: &str,
        query: SessionEventsQuery,
    ) -> SdkResult<Vec<Event>> {
        self.authorize_session(principal_id, &query.session_id)
            .await?;
        self.runtime
            .query_events(query.into_filter()?)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn authorize_session(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<SessionRecord> {
        let session = self
            .runtime
            .get_session(session_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            })?;
        let bound = self
            .runtime
            .verify_session_principal(session_id, principal_id)
            .await
            .map_err(SdkError::internal)?;
        if !bound {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                format!(
                    "Principal '{principal_id}' is not a participant in Session '{session_id}'"
                ),
            ));
        }
        Ok(session)
    }

    pub async fn session_pending_approvals(
        &self,
        principal_id: &str,
        session_id: &str,
    ) -> SdkResult<crate::runtime::SessionApprovalPage> {
        self.session_pending_approvals_page(principal_id, session_id, &Default::default())
            .await
    }
    pub async fn session_pending_approvals_page(
        &self,
        principal_id: &str,
        session_id: &str,
        query: &crate::memory::ApprovalPageRequest,
    ) -> SdkResult<crate::runtime::SessionApprovalPage> {
        self.authorize_session(principal_id, session_id).await?;
        query
            .validate()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        self.runtime
            .session_pending_approvals_page(
                &crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal_id.into(),
                    session_id: session_id.into(),
                },
                query,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub async fn session_approval(
        &self,
        principal_id: &str,
        session_id: &str,
        approval_id: &str,
    ) -> SdkResult<crate::runtime::SessionApprovalView> {
        self.authorize_session(principal_id, session_id).await?;
        self.runtime
            .session_approval(
                &crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal_id.into(),
                    session_id: session_id.into(),
                },
                approval_id,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub async fn decide_session_approval(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        approval_id: &str,
        command: crate::runtime::SessionApprovalCommand,
    ) -> SdkResult<crate::runtime::SessionApprovalView> {
        self.authorize_session(&principal.principal_id, session_id)
            .await?;
        if command.expected_revision == 0 {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "expected_revision must be positive",
            ));
        }
        self.runtime
            .decide_session_approval(
                crate::memory::ApprovalDecisionAuthority {
                    principal_id: principal.principal_id.clone(),
                    session_id: session_id.into(),
                },
                approval_id,
                command,
            )
            .await
            .map_err(classify_session_approval_error)
    }

    pub fn subscribe_all(&self, capacity: usize) -> RuntimeEventStream {
        self.runtime.subscribe("*", capacity)
    }

    pub async fn subscribe_session(
        &self,
        principal_id: &str,
        session_id: &str,
        capacity: usize,
    ) -> SdkResult<SessionEventStream> {
        self.authorize_session(principal_id, session_id).await?;
        Ok(SessionEventStream {
            inner: self.runtime.subscribe("*", capacity),
            session_id: session_id.to_string(),
        })
    }

    /// Internal first-party adapters occasionally need Runtime-only surfaces
    /// which are intentionally not part of SDK v1 yet.
    #[doc(hidden)]
    pub fn runtime(&self) -> &MorphzRuntime {
        &self.runtime
    }
}

fn hash_secret(secret: &str) -> String {
    format!("{:x}", Sha256::digest(secret.as_bytes()))
}

fn classify_session_approval_error(error: crate::runtime::SessionApprovalError) -> SdkError {
    use crate::runtime::SessionApprovalError;
    let code = match &error {
        SessionApprovalError::NotFound => SdkErrorCode::NotFound,
        SessionApprovalError::Conflict(_) => SdkErrorCode::Conflict,
        SessionApprovalError::Unavailable => SdkErrorCode::Unavailable,
    };
    SdkError::new(code, error.to_string())
}

/// Canonical bytes signed by an Edge Node when exchanging a one-shot
/// challenge for a short-lived connection credential.
pub fn execution_node_connection_proof_message(
    node_id: &str,
    challenge_id: &str,
    nonce: &str,
) -> Vec<u8> {
    format!("morphz-edge-connect-v1\0{node_id}\0{challenge_id}\0{nonce}").into_bytes()
}

fn decode_hex(value: &str) -> Result<Vec<u8>, &'static str> {
    if !value.len().is_multiple_of(2) {
        return Err("hex length must be even");
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let high = hex_nibble(pair[0]).ok_or("contains a non-hex character")?;
            let low = hex_nibble(pair[1]).ok_or("contains a non-hex character")?;
            Ok((high << 4) | low)
        })
        .collect()
}

fn hex_nibble(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

fn random_secret(prefix: &str, byte_count: usize) -> SdkResult<String> {
    let mut bytes = vec![0_u8; byte_count];
    getrandom::fill(&mut bytes).map_err(|error| {
        SdkError::new(
            SdkErrorCode::Internal,
            format!("operating system random number generation failed: {error}"),
        )
    })?;
    let mut encoded = String::with_capacity(prefix.len() + 1 + byte_count * 2);
    encoded.push_str(prefix);
    encoded.push('_');
    use std::fmt::Write as _;
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing to String cannot fail");
    }
    Ok(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use crate::llm::{Client, Message, Response, ToolDefinition};
    use crate::memory::{NewAgent, QueryFilter, SessionMountKind, SessionStatus};
    use crate::test_sqlite::TempSqliteDb;
    use async_trait::async_trait;
    use std::sync::Arc;

    #[test]
    fn conversation_event_page_includes_durable_stream_publications() {
        let filter = SessionEventsQuery {
            session_id: "session".into(),
            after_sequence: None,
            before_sequence: None,
            conversation_only: true,
            limit: 250,
        }
        .into_filter()
        .unwrap();
        assert!(filter
            .topics
            .contains(&"runtime/model_public_output".to_string()));
    }

    struct OfflineClient;

    #[async_trait]
    impl Client for OfflineClient {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
            Err("offline".into())
        }
    }

    fn principal(id: &str) -> PrincipalAssertion {
        PrincipalAssertion {
            principal_id: id.to_string(),
            provider_id: "morphz-site".to_string(),
            assurance: "trusted-gateway".to_string(),
            display_name: Some(id.to_string()),
        }
    }

    async fn thread_family_sdk_fixture() -> (TempSqliteDb, MorphzSdk) {
        use crate::memory::{NewThread, ThreadKind, ThreadStore, ThreadSupervision};
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
            .database_path(database.path().to_str().unwrap())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "family-sdk-agent".into(),
                title: "Family SDK".into(),
                root_context_id: "family-sdk-context".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "family-sdk-context".into(),
                agent_id: "family-sdk-agent".into(),
                title: "Family SDK".into(),
            })
            .await
            .unwrap();
        let sdk = MorphzSdk::new(runtime);
        for (session, owner) in [
            ("family-sdk-a", "family-owner-a"),
            ("family-sdk-b", "family-owner-b"),
        ] {
            sdk.create_session(
                principal(owner),
                NewSession {
                    id: session.into(),
                    agent_id: "family-sdk-agent".into(),
                    context_id: "family-sdk-context".into(),
                    parent_session_id: None,
                    title: session.into(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
            )
            .await
            .unwrap();
        }
        let store = crate::memory::sqlite::SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap();
        for (id, parent) in [
            ("family-sdk-parent", None),
            ("family-sdk-child", Some("family-sdk-parent")),
        ] {
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: id.into(),
                    agent_id: "family-sdk-agent".into(),
                    context_id: "family-sdk-context".into(),
                    session_id: "family-sdk-a".into(),
                    initiating_principal_id: None,
                    root_turn_id: format!("root-{id}"),
                    kind: ThreadKind::Execution,
                    executor_kind: "self".into(),
                    executor_id: None,
                    target_id: None,
                    supervision: parent.map_or_else(ThreadSupervision::legacy, |parent| {
                        ThreadSupervision::attached(parent, 1, "family-sdk-evaluation")
                    }),
                })
                .await
                .unwrap();
        }
        (database, sdk)
    }

    #[tokio::test]
    async fn thread_family_sdk_checks_exact_session_scope_and_limits() {
        let (_database, sdk) = thread_family_sdk_fixture().await;
        let family = sdk
            .session_thread_family("family-owner-a", "family-sdk-a", "family-sdk-parent", 64)
            .await
            .unwrap();
        assert_eq!(
            family
                .threads
                .iter()
                .map(|thread| thread.id.as_str())
                .collect::<Vec<_>>(),
            ["family-sdk-parent", "family-sdk-child"]
        );
        assert!(!family.has_more);
        assert_eq!(
            sdk.session_thread_family("family-owner-b", "family-sdk-a", "family-sdk-parent", 64)
                .await
                .unwrap_err()
                .code,
            SdkErrorCode::Forbidden
        );
        assert_eq!(
            sdk.session_thread_family("family-owner-b", "family-sdk-b", "family-sdk-parent", 64)
                .await
                .unwrap_err()
                .code,
            SdkErrorCode::NotFound
        );
        for limit in [0, 65] {
            assert_eq!(
                sdk.session_thread_family(
                    "family-owner-a",
                    "family-sdk-a",
                    "family-sdk-parent",
                    limit
                )
                .await
                .unwrap_err()
                .code,
                SdkErrorCode::InvalidArgument
            );
        }
    }

    #[tokio::test]
    async fn thread_family_sdk_rechecks_real_participation_after_read() {
        let (database, sdk) = thread_family_sdk_fixture().await;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
            .await
            .unwrap();
        let read_runtime = &sdk.runtime;
        let read_pool = &pool;
        let error = sdk.session_thread_family_read("family-owner-a", "family-sdk-a", 64, |context_id| async move {
            let family = read_runtime.session_thread_family(&context_id, "family-sdk-a", "family-sdk-parent", 64).await?;
            assert_eq!(family.as_ref().unwrap().threads.len(), 2);
            let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
                .bind(chrono::Utc::now().to_rfc3339()).bind("family-sdk-a").bind("family-owner-a")
                .execute(read_pool).await?;
            assert_eq!(revoked.rows_affected(), 1);
            Ok(family)
        }).await.unwrap_err();
        assert_eq!(error.code, SdkErrorCode::Forbidden);
        pool.close().await;
    }

    #[tokio::test]
    async fn execution_records_sdk_rechecks_real_participation_after_bounded_read() {
        let (database, sdk) = thread_family_sdk_fixture().await;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
            .await
            .unwrap();
        let read_runtime = &sdk.runtime;
        let read_pool = &pool;
        let error = sdk.session_execution_records_read("family-owner-a", "family-sdk-a", |context_id| async move {
            let page = read_runtime.session_execution_records(&context_id, "family-sdk-a", "family-owner-a",
                crate::runtime::ExecutionRecordsQuery {
                    thread_id: Some("family-sdk-parent".into()), include_descendants: true,
                    metadata_only: true, ..Default::default()
                }).await?;
            assert_eq!(page.threads.len(), 2);
            let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
                .bind(chrono::Utc::now().to_rfc3339()).bind("family-sdk-a").bind("family-owner-a")
                .execute(read_pool).await?;
            assert_eq!(revoked.rows_affected(), 1);
            Ok(page)
        }).await.unwrap_err();
        assert_eq!(error.code, SdkErrorCode::Forbidden);
        pool.close().await;
    }

    #[test]
    fn node_pairing_classifies_only_typed_code_failures_as_unauthorized() {
        let credential_error = classify_node_pairing_store_error(Box::new(
            NodePairingCodeError::new(crate::memory::NodePairingCodeErrorKind::Used),
        ));
        assert_eq!(credential_error.code, SdkErrorCode::Unauthorized);
        assert_eq!(
            credential_error.message,
            "Node pairing code has already been used"
        );

        let contention = classify_node_pairing_store_error(Box::new(std::io::Error::other(
            "error returned from database: (code: 5) database is locked",
        )));
        assert_eq!(contention.code, SdkErrorCode::Unavailable);
        assert_eq!(
            contention.message,
            "Edge pairing storage is temporarily unavailable; retry the same request"
        );
        assert!(!contention.message.contains("database is locked"));

        let unexpected = classify_node_pairing_store_error(Box::new(std::io::Error::other(
            "unexpected storage failure",
        )));
        assert_eq!(unexpected.code, SdkErrorCode::Internal);
    }

    #[tokio::test]
    async fn principal_scoped_contract_rejects_cross_session_access() {
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
            .database_path(database.path().to_str().unwrap())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-sdk".to_string(),
                title: "SDK".to_string(),
                root_context_id: "context-sdk".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-sdk".to_string(),
                agent_id: "agent-sdk".to_string(),
                title: "SDK".to_string(),
            })
            .await
            .unwrap();
        runtime
            .create_session(NewSession {
                id: "session-legacy-unbound".to_string(),
                agent_id: "agent-sdk".to_string(),
                context_id: "context-sdk".to_string(),
                parent_session_id: None,
                title: "Legacy unbound".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let raw_pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
            .await
            .unwrap();
        sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ?")
            .bind(chrono::Utc::now().to_rfc3339())
            .bind("session-legacy-unbound")
            .execute(&raw_pool)
            .await
            .unwrap();
        raw_pool.close().await;

        let sdk = MorphzSdk::new(runtime);
        sdk.create_session(
            principal("principal-a"),
            NewSession {
                id: "session-a".to_string(),
                agent_id: "agent-sdk".to_string(),
                context_id: "context-sdk".to_string(),
                parent_session_id: None,
                title: "A".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();

        assert_eq!(
            sdk.list_sessions_page("principal-a", Default::default())
                .await
                .unwrap()
                .sessions
                .len(),
            1
        );
        let parent_error = sdk
            .create_session(
                principal("principal-b"),
                NewSession {
                    id: "session-b-child".to_string(),
                    agent_id: "agent-sdk".to_string(),
                    context_id: "context-sdk".to_string(),
                    parent_session_id: Some("session-a".to_string()),
                    title: "B child".to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(parent_error.code, SdkErrorCode::Forbidden);

        let error = sdk
            .get_session("principal-b", "session-a")
            .await
            .unwrap_err();
        assert_eq!(error.code, SdkErrorCode::Forbidden);

        let default_principal = sdk.default_principal();
        assert_eq!(default_principal.principal_id, "principal-default");
        assert_eq!(
            sdk.adopt_sessions_for_default_principal(default_principal.clone(), true)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            sdk.list_sessions_page(&default_principal.principal_id, Default::default())
                .await
                .unwrap()
                .sessions
                .len(),
            1
        );
        assert_eq!(
            sdk.list_sessions_page(&default_principal.principal_id, Default::default())
                .await
                .unwrap()
                .sessions[0]
                .id,
            "session-legacy-unbound"
        );
        assert_eq!(
            sdk.list_sessions_page("principal-a", Default::default())
                .await
                .unwrap()
                .sessions
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn session_directory_sdk_preserves_scope_and_explicit_continuation() {
        use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryQuery};
        let (_database, sdk) = thread_family_sdk_fixture().await;
        for index in 0..4 {
            sdk.create_session(
                principal("family-owner-a"),
                NewSession {
                    id: format!("page-sdk-{index}"),
                    agent_id: "family-sdk-agent".into(),
                    context_id: "family-sdk-context".into(),
                    parent_session_id: None,
                    title: format!("Page {index}"),
                    mount_kind: SessionMountKind::ExistingContext,
                },
            )
            .await
            .unwrap();
        }
        let query = RuntimeDirectoryQuery {
            // A caller cannot use this shared query type to change the SDK's
            // selected directory or authenticated participant scope.
            kind: RuntimeDirectoryKind::Agents,
            principal_id: Some("family-owner-b".into()),
            context_id: Some("family-sdk-context".into()),
            limit: 2,
            ..Default::default()
        };
        let mut page = sdk
            .list_sessions_page("family-owner-a", query.clone())
            .await
            .unwrap();
        assert_eq!(page.sessions.len(), 2);
        assert!(page.has_more);
        assert!(page.next_cursor.is_some());
        assert!(page.agents.is_empty() && page.contexts.is_empty());
        let mut ids = Vec::new();
        for _ in 0..3 {
            ids.extend(page.sessions.iter().map(|session| session.id.clone()));
            if !page.has_more {
                break;
            }
            let cursor = page.next_cursor.take().expect("a continuation is explicit");
            page = sdk
                .list_sessions_page(
                    "family-owner-a",
                    RuntimeDirectoryQuery {
                        cursor: Some(cursor),
                        ..query.clone()
                    },
                )
                .await
                .unwrap();
        }
        assert!(!page.has_more);
        assert!(page.next_cursor.is_none());
        ids.sort();
        assert_eq!(
            ids,
            [
                "family-sdk-a",
                "page-sdk-0",
                "page-sdk-1",
                "page-sdk-2",
                "page-sdk-3"
            ]
        );
        let foreign = sdk
            .list_sessions_page("family-owner-b", query.clone())
            .await
            .unwrap();
        assert_eq!(foreign.sessions.len(), 1);
        assert_eq!(foreign.sessions[0].id, "family-sdk-b");
        assert!(!foreign.has_more);
        let invalid = sdk
            .list_sessions_page(
                "family-owner-a",
                RuntimeDirectoryQuery {
                    cursor: Some("not-a-runtime-cursor".into()),
                    ..query
                },
            )
            .await;
        assert!(invalid.is_err());
    }

    #[tokio::test]
    async fn typed_session_reference_is_authorized_and_persisted_by_stable_id() {
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
            .database_path(database.path().to_str().unwrap())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-reference".to_string(),
                title: "Reference".to_string(),
                root_context_id: "context-reference-a".to_string(),
            })
            .await
            .unwrap();
        for (context_id, title) in [
            ("context-reference-a", "Source Context"),
            ("context-reference-b", "Target Context"),
        ] {
            runtime
                .ensure_context(NewCognitiveContext {
                    id: context_id.to_string(),
                    agent_id: "agent-reference".to_string(),
                    title: title.to_string(),
                })
                .await
                .unwrap();
        }
        let sdk = MorphzSdk::new(runtime.clone());
        for (session_id, context_id, title) in [
            ("session-reference-a", "context-reference-a", "Coordinator"),
            ("session-reference-b", "context-reference-b", "Research"),
        ] {
            sdk.create_session(
                principal("principal-reference"),
                NewSession {
                    id: session_id.to_string(),
                    agent_id: "agent-reference".to_string(),
                    context_id: context_id.to_string(),
                    parent_session_id: None,
                    title: title.to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
            )
            .await
            .unwrap();
        }

        let receipt = sdk
            .send_message(
                &principal("principal-reference"),
                SendMessageCommand {
                    response_annotations: None,
                    input_destination: None,
                    session_id: "session-reference-a".to_string(),
                    text: "Coordinate with @Research".to_string(),
                    actor: "User-API".to_string(),
                    client_message_id: Some("reference-message-1".to_string()),
                    attachments: Vec::new(),
                    staged_attachment_ids: Vec::new(),
                    references: vec![MessageReferenceInput::Session {
                        session_id: "session-reference-b".to_string(),
                    }],
                    harness: None,
                    dispatch_mode: Some(MessageDispatchMode::Parallel),
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                },
            )
            .await
            .unwrap();
        let event = runtime
            .query_events(QueryFilter {
                event_id: Some(receipt.event_id),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(event.payload["references"][0]["kind"], "session");
        assert_eq!(
            event.payload["references"][0]["session_id"],
            "session-reference-b"
        );
        assert_eq!(event.payload["references"][0]["title"], "Research");
        assert_eq!(
            event.payload["references"][0]["context_id"],
            "context-reference-b"
        );
        assert!(runtime
            .query_events(QueryFilter {
                context_id: Some("context-reference-b".to_string()),
                topic: Some("chat/user_message".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .is_empty());

        sdk.create_session(
            principal("principal-private"),
            NewSession {
                id: "session-reference-private".to_string(),
                agent_id: "agent-reference".to_string(),
                context_id: "context-reference-a".to_string(),
                parent_session_id: None,
                title: "Private".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
        let forbidden_source = sdk
            .send_message(
                &principal("principal-private"),
                SendMessageCommand {
                    response_annotations: None,
                    input_destination: None,
                    session_id: "session-reference-a".to_string(),
                    text: "Attempt unbound ingress".to_string(),
                    actor: "User-API".to_string(),
                    client_message_id: Some("reference-message-unbound-source".to_string()),
                    attachments: Vec::new(),
                    staged_attachment_ids: Vec::new(),
                    references: Vec::new(),
                    harness: None,
                    dispatch_mode: None,
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(forbidden_source.code, SdkErrorCode::Forbidden);
        assert!(runtime
            .query_events(QueryFilter {
                context_id: Some("context-reference-a".to_string()),
                actors: vec!["User-API".to_string()],
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .iter()
            .all(|event| event.payload["client_message_id"] != "reference-message-unbound-source"));
        let forbidden = sdk
            .send_message(
                &principal("principal-reference"),
                SendMessageCommand {
                    response_annotations: None,
                    input_destination: None,
                    session_id: "session-reference-a".to_string(),
                    text: "Reference private".to_string(),
                    actor: "User-API".to_string(),
                    client_message_id: Some("reference-message-private".to_string()),
                    attachments: Vec::new(),
                    staged_attachment_ids: Vec::new(),
                    references: vec![MessageReferenceInput::Session {
                        session_id: "session-reference-private".to_string(),
                    }],
                    harness: None,
                    dispatch_mode: None,
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(forbidden.code, SdkErrorCode::Forbidden);

        sdk.update_session(
            "principal-reference",
            "session-reference-b",
            SessionUpdate {
                title: None,
                status: Some(SessionStatus::Archived),
                model_alias: None,
                reasoning_effort: None,
                permission_mode: None,
                sandbox_mode: None,
                default_target_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let archived = sdk
            .send_message(
                &principal("principal-reference"),
                SendMessageCommand {
                    response_annotations: None,
                    input_destination: None,
                    session_id: "session-reference-a".to_string(),
                    text: "Reference archived".to_string(),
                    actor: "User-API".to_string(),
                    client_message_id: Some("reference-message-archived".to_string()),
                    attachments: Vec::new(),
                    staged_attachment_ids: Vec::new(),
                    references: vec![MessageReferenceInput::Session {
                        session_id: "session-reference-b".to_string(),
                    }],
                    harness: None,
                    dispatch_mode: None,
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(archived.code, SdkErrorCode::Conflict);
    }

    #[tokio::test]
    async fn session_subscription_never_exposes_another_session() {
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
            .database_path(database.path().to_str().unwrap())
            .build()
            .await
            .unwrap();
        runtime
            .ensure_agent(NewAgent {
                id: "agent-stream".to_string(),
                title: "Stream".to_string(),
                root_context_id: "context-stream".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-stream".to_string(),
                agent_id: "agent-stream".to_string(),
                title: "Stream".to_string(),
            })
            .await
            .unwrap();
        let sdk = MorphzSdk::new(runtime.clone());
        for session_id in ["session-stream-a", "session-stream-b"] {
            sdk.create_session(
                principal("principal-stream"),
                NewSession {
                    id: session_id.to_string(),
                    agent_id: "agent-stream".to_string(),
                    context_id: "context-stream".to_string(),
                    parent_session_id: None,
                    title: session_id.to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
            )
            .await
            .unwrap();
        }

        let mut events = sdk
            .subscribe_session("principal-stream", "session-stream-a", 8)
            .await
            .unwrap();
        for (event_id, session_id) in [
            ("event-stream-b", "session-stream-b"),
            ("event-stream-a", "session-stream-a"),
        ] {
            runtime
                .publish(Event::new(
                    event_id.to_string(),
                    "test".to_string(),
                    "test".to_string(),
                    "test/session-stream".to_string(),
                    [("session_id".to_string(), serde_json::json!(session_id))]
                        .into_iter()
                        .collect(),
                ))
                .await
                .unwrap();
        }

        let received = tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received.id, "event-stream-a");
    }
}

fn validate_product_page(scope: String, cursor: Option<&str>, limit: usize) -> SdkResult<()> {
    crate::memory::product_page::ReadPage::new(scope, cursor.map(str::to_owned), limit)
        .key()
        .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
    Ok(())
}
