use crate::approval::ApprovalDecision;
#[path = "web_session_io.rs"]
mod session_io_http;
#[path = "web_session_lanes.rs"]
mod session_lanes_http;
#[path = "web_trajectories.rs"]
mod trajectories_http;
use crate::artifact::ArtifactTransferStageKind;
use crate::config::{
    save_managed_inference_at, AuthAccountConfig, ModelProtocol, ModelRouteConfig,
    ProviderInstanceConfig, ProviderModelConfig, ServerIdentityConfig, ServerIdentityMode,
};
use crate::event::Event;
use crate::execution_target::EdgeArtifactDataDirection;
use crate::identity::PrincipalAssertion;
use crate::llm::ReasoningEffort;
use crate::memory::{
    CapabilityLeaseRestriction, ContextUpdate, DelegationStatus, ExecutionTargetRegistration,
    ExecutionTargetStatus, NewAgent, NewCognitiveContext, NewSession, ObjectiveMutation,
    ObjectiveRecord, ObjectiveStatus, QueryFilter, ScheduleMutation, SessionMountKind,
    SessionStatus, SessionTimelineCursor, SessionUpdate, ThreadControlAction, ThreadMutation,
};
use crate::orchestrator::context::{FrameRecallDirection, FrameRecallRequest, RecallSearchRequest};
use crate::provider::auth::{
    oauth_callback_login_id, parse_authorization_response, submit_oauth_callback,
    OAuthLoginCompletion, OAuthLoginProgress,
};
use crate::provider::control::ProviderAccountControlAction;
use crate::runtime::{
    AcknowledgeAttentionCommand, ContextOverviewQuery, EventHistoryQuery, ModelUsageQuery,
    MorphzRuntime, RuntimeOverviewQuery, SchedulerQuery,
};
use crate::sdk::{
    AppendEdgeOutputCommand, AuthorizeExecutionTargetCommand, CancelEdgeBackgroundExecutionCommand,
    ClaimEdgeCommand, ConnectExecutionNodeCommand, CreateMessageAttachmentStageCommand,
    CreateNodePairingCodeCommand, CreateObjectiveCommand, EscalateEdgeCommandApproval,
    ExactHarnessRef, ExecutionJobQuery, ExecutionNodeHeartbeatCommand,
    FinishEdgeBackgroundExecutionCommand, FinishEdgeCommand,
    HeartbeatEdgeBackgroundExecutionCommand, HeartbeatEdgeCommand, MessageAttachmentInput,
    MorphzSdk, OAuthProviderSetup, ObjectiveRequestOrigin, PairExecutionNodeCommand,
    ReserveEdgeBackgroundExecutionCommand, RetryDialogueTurnCommand, RotateExecutionNodeKeyCommand,
    SdkError, SdkErrorCode, SendMessageCommand, SessionEventsQuery, SubmitArtifactTransferCommand,
};
use axum::{
    body::Body,
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, MatchedPath, Path, Query, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use base64::Engine;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch, Mutex};
use tower_http::{
    compression::CompressionLayer,
    cors::{AllowOrigin, CorsLayer},
};

const DASHBOARD_INDEX: &[u8] = include_bytes!("../../dashboard/dist/index.html");
const DASHBOARD_APP_JS: &[u8] = include_bytes!("../../dashboard/dist/assets/app.js");
const DASHBOARD_APP_CSS: &[u8] = include_bytes!("../../dashboard/dist/assets/app.css");
const DASHBOARD_FAVICON: &[u8] = include_bytes!("../../dashboard/dist/favicon.svg");
const DASHBOARD_ICONS: &[u8] = include_bytes!("../../dashboard/dist/icons.svg");
const DASHBOARD_DURABLE_EVENT_RETRY_DELAY: std::time::Duration =
    std::time::Duration::from_millis(500);
const DASHBOARD_WEBSOCKET_HEARTBEAT_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(20);
const DASHBOARD_DURABLE_EVENT_BATCH_SIZE: usize = 256;
const DASHBOARD_RECENT_EVENT_IDS: usize = 16_384;

struct RecentDashboardEventIds {
    pending: HashSet<String>,
    changed: tokio::sync::watch::Sender<u64>,
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl Default for RecentDashboardEventIds {
    fn default() -> Self {
        Self {
            ids: HashSet::new(),
            order: VecDeque::new(),
            pending: HashSet::new(),
            changed: tokio::sync::watch::channel(0).0,
        }
    }
}
async fn claim_dashboard_event(recent: &Arc<Mutex<RecentDashboardEventIds>>, id: &str) -> bool {
    loop {
        let mut changed = {
            let mut state = recent.lock().await;
            if state.ids.contains(id) {
                return false;
            }
            if state.pending.insert(id.to_owned()) {
                return true;
            }
            state.changed.subscribe()
        };
        if changed.changed().await.is_err() {
            return false;
        }
    }
}
impl RecentDashboardEventIds {
    fn completed(&mut self, id: &str) {
        self.pending.remove(id);
        self.insert(id);
        self.changed
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }
    fn failed(&mut self, id: &str) {
        self.pending.remove(id);
        self.changed
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }
    fn insert(&mut self, event_id: &str) -> bool {
        if !self.ids.insert(event_id.to_string()) {
            return false;
        }
        self.order.push_back(event_id.to_string());
        while self.order.len() > DASHBOARD_RECENT_EVENT_IDS {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
        true
    }

    #[cfg(test)]
    fn remove(&mut self, event_id: &str) {
        self.ids.remove(event_id);
        self.order.retain(|candidate| candidate != event_id);
    }
}

const AUTH_TICKET_TTL_SECS: u64 = 30;
const MAX_ACTIVE_AUTH_TICKETS: usize = 1024;

#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    serde::Deserialize,
    serde::Serialize,
    schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AuthTicketPurpose {
    #[default]
    Ws,
    Resource,
}

#[derive(Debug, Clone)]
struct IssuedAuthTicket {
    purpose: AuthTicketPurpose,
    is_operator: bool,
    principal: Option<PrincipalAssertion>,
    expires_at: Instant,
}

#[derive(Default)]
struct AuthTicketStore {
    tickets: std::sync::Mutex<HashMap<String, IssuedAuthTicket>>,
}

impl AuthTicketStore {
    fn issue(
        &self,
        purpose: AuthTicketPurpose,
        is_operator: bool,
        principal: Option<PrincipalAssertion>,
    ) -> Result<String, &'static str> {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|_| "authentication ticket entropy unavailable")?;
        let ticket = raw
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let now = Instant::now();
        let expires_at = now + Duration::from_secs(AUTH_TICKET_TTL_SECS);
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, entry| entry.expires_at > now);
        while guard.len() >= MAX_ACTIVE_AUTH_TICKETS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
        guard.insert(
            ticket.clone(),
            IssuedAuthTicket {
                purpose,
                is_operator,
                principal,
                expires_at,
            },
        );
        Ok(ticket)
    }

    fn consume(
        &self,
        ticket: &str,
        expected_purpose: AuthTicketPurpose,
    ) -> Option<IssuedAuthTicket> {
        let now = Instant::now();
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.remove(ticket)?;
        if entry.expires_at <= now || entry.purpose != expected_purpose {
            return None;
        }
        Some(entry)
    }
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct IssueAuthTicketRequest {
    #[serde(default)]
    pub(crate) purpose: AuthTicketPurpose,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct IssueAuthTicketResponse {
    pub(crate) ticket: String,
    pub(crate) purpose: AuthTicketPurpose,
    pub(crate) expires_in_secs: u64,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct EnsureSelfPrincipalResponse {
    pub(crate) principal_id: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct ApiErrorDetail {
    pub(crate) code: String,
    pub(crate) message: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct ApiErrorEnvelope {
    pub(crate) error: ApiErrorDetail,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SendMessageResponse {
    pub(crate) accepted: bool,
    pub(crate) duplicate: bool,
    pub(crate) interrupted: bool,
    pub(crate) dispatch_mode: crate::memory::MessageDispatchMode,
    pub(crate) event_id: String,
    pub(crate) client_message_id: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionTimelineResponse {
    pub(crate) entries: Vec<crate::memory::SessionTimelineItem>,
    pub(crate) next_before: Option<SessionTimelineCursor>,
    pub(crate) text_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) lane: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionEventsResponse {
    pub(crate) events: Vec<Event>,
    pub(crate) next_before_sequence: Option<u64>,
    pub(crate) latest_sequence: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionTurnThreadView {
    pub(crate) thread_id: String,
    pub(crate) session_id: String,
    pub(crate) root_turn_id: String,
    pub(crate) revision: u64,
    pub(crate) kind: crate::memory::ThreadKind,
    pub(crate) lifecycle: crate::memory::ThreadLifecycle,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionListResponse {
    #[serde(flatten)]
    pub(crate) page: crate::memory::RuntimeDirectoryPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) principal_id: Option<String>,
}

pub struct Server {
    runtime: MorphzRuntime,
    broadcast_tx: broadcast::Sender<Event>,
    default_agent_id: String,
    default_context_id: String,
    identity: ServerIdentityConfig,
    shutting_down: Arc<AtomicBool>,
    shutdown_tx: Arc<Mutex<Option<watch::Sender<bool>>>>,
    server_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    #[cfg(feature = "remote-store")]
    host_request_gate: Option<Arc<crate::memory::remote::host_lifecycle::HostRequestGate>>,
}

pub struct ServerDefaults {
    pub agent_id: String,
    pub context_id: String,
}

struct AppState {
    runtime: MorphzRuntime,
    sdk: MorphzSdk,
    broadcast_tx: broadcast::Sender<Event>,
    /// Privileged credential for the embedded Dashboard/operator surface.
    ///
    /// This credential never authorizes a gateway to assert an end-user
    /// Principal. Keeping it separate from `gateway_token` prevents enabling
    /// trusted-gateway mode from making the Dashboard unusable (or, worse,
    /// turning the gateway service credential into an operator credential).
    auth_token: Option<String>,
    /// Service credential accepted from a trusted identity gateway.
    gateway_token: Option<String>,
    default_agent_id: String,
    default_context_id: String,
    identity: ServerIdentityConfig,
    /// Kernel/runtime settings remain separate from the Provider catalog.
    core_config_path: Option<PathBuf>,
    /// The embedded operator surface persists Provider, Account, Route and
    /// model-level inference choices here. Tests inject an isolated path.
    managed_config_path: Option<PathBuf>,
    /// Short-lived, single-use authentication tickets for browser transports
    /// (WebSocket upgrades and direct resource downloads) that cannot send
    /// custom `Authorization` headers.
    auth_tickets: Arc<AuthTicketStore>,
    /// Flipped to true as soon as graceful shutdown begins so `/ready` fails
    /// closed immediately while in-flight requests drain.
    shutting_down: Arc<AtomicBool>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct AuthQuery {
    pub(crate) ticket: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) principal_id: Option<String>,
    #[serde(default)]
    pub(crate) observe_model_requests: bool,
}

#[derive(Default, serde::Deserialize)]
struct ThreadFamilyHttpQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    limit: Option<usize>,
}

#[derive(serde::Deserialize)]
struct ThreadInputSourceHttpQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    delegated_source: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct ExecutionRecordsHttpQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    thread_id: Option<String>,
    thread_ids: Option<String>,
    root_turn_ids: Option<String>,
    #[serde(default)]
    include_descendants: bool,
    #[serde(default)]
    metadata_only: bool,
    limit: Option<usize>,
    headers_only: Option<bool>,
    cursor: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct AttentionAcknowledgementsQuery {
    after_sequence: Option<u64>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct ProviderAttemptsQuery {
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct ObservabilityQuery {
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct ModelRouteDiagnosticRequest {
    account_id: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct ProviderAccountDiagnosticRequest {
    model: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct UpdateAutoReviewModelRequest {
    model: Option<String>,
}

#[derive(serde::Deserialize)]
struct UpdateEvaluationModelPolicyRequest {
    primary_model: String,
    #[serde(default)]
    allowed_evaluation_models: Vec<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct SessionListQuery {
    #[serde(default)]
    pub(crate) include_archived: bool,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    pub(crate) context_id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) ids: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct PrincipalDirectoryQuery {
    #[serde(default)]
    query: String,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct OperatorPrincipalSessionsQuery {
    #[serde(default)]
    include_archived: bool,
    cursor: Option<String>,
    limit: Option<usize>,
    context_id: Option<String>,
    agent_id: Option<String>,
    ids: Option<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateSessionRequest {
    pub(crate) id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) parent_session_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) mount: Option<ContextMountRequest>,
    pub(crate) initial_evaluation: Option<crate::memory::InitialSessionEvaluation>,
    pub(crate) context_sharing: Option<crate::memory::SessionContextSharing>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ContextMountRequest {
    ExistingContext {
        context_id: String,
    },
    NewBlankContext {
        context_id: Option<String>,
        context_title: Option<String>,
    },
    NewContextFromMind {
        source_context_id: String,
        source_version: Option<u64>,
        context_id: Option<String>,
        context_title: Option<String>,
    },
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateAgentRequest {
    pub(crate) id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) root_context_id: Option<String>,
    pub(crate) root_context_title: Option<String>,
    pub(crate) initial_session_id: Option<String>,
    pub(crate) initial_session_title: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateContextRequest {
    pub(crate) id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) title: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct UpdateContextRequest {
    pub(crate) title: Option<String>,
    pub(crate) status: Option<SessionStatus>,
}

#[derive(serde::Deserialize)]
struct UpdateContextTokenBudgetRequest {
    requested_hard_token_limit: Option<u64>,
    expected_revision: u64,
}

#[derive(serde::Deserialize)]
struct UpdateContextCapabilityBindingRequest {
    enabled: bool,
    expected_revision: u64,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateSessionRequest {
    pub(crate) title: Option<String>,
    pub(crate) status: Option<SessionStatus>,
    pub(crate) model_alias: Option<String>,
    pub(crate) reasoning_effort: Option<String>,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SessionPermissionModePatch {
    Inherit,
    RequestApproval,
    AutoReview,
    FullAccess,
    Custom,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateSessionPolicyRequest {
    pub(crate) permission_mode: Option<SessionPermissionModePatch>,
    pub(crate) sandbox_mode: Option<crate::permission::SandboxMode>,
    /// `"inherit"` (or empty string) restores Runtime inheritance; a concrete id
    /// becomes the destination for subsequently-created Dialogue Threads only.
    pub(crate) default_target_id: Option<String>,
    pub(crate) context_sharing: Option<crate::memory::SessionContextSharing>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SendMessageRequest {
    #[serde(default)]
    pub(crate) response_annotations: Option<crate::response_annotations::Protocol>,
    #[serde(default)]
    pub(crate) input_destination: Option<crate::steering::InputDestination>,
    pub(crate) text: String,
    pub(crate) client_message_id: Option<String>,
    #[serde(default)]
    pub(crate) attachments: Vec<IncomingMessageAttachment>,
    #[serde(default)]
    pub(crate) staged_attachment_ids: Vec<String>,
    #[serde(default)]
    pub(crate) references: Vec<crate::sdk::MessageReferenceInput>,
    #[serde(default)]
    pub(crate) harness: Option<crate::harness::ExactHarnessRef>,
    #[serde(default)]
    pub(crate) dispatch_mode: Option<crate::memory::MessageDispatchMode>,
    /// Optional one-shot model route for this message's Evaluation. This does
    /// not change the Session's default model.
    #[serde(default)]
    pub(crate) model_alias: Option<String>,
    /// Optional one-shot reasoning level for this message's Evaluation.
    #[serde(default)]
    pub(crate) reasoning_effort: Option<String>,
    /// Optional one-shot physical destination for this Dialogue Thread.
    #[serde(default)]
    pub(crate) target_id: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct IncomingMessageAttachment {
    pub(crate) name: String,
    pub(crate) media_type: String,
    pub(crate) data_base64: String,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateMessageAttachmentStageRequest {
    pub(crate) stage_id: Option<String>,
    pub(crate) client_message_id: String,
    pub(crate) name: String,
    pub(crate) media_type: String,
    pub(crate) size_bytes: u64,
    pub(crate) expected_sha256: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct MessageAttachmentStagesQuery {
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    pub(crate) client_message_id: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct RetryDialogueTurnRequest {
    pub(crate) expected_thread_revision: u64,
    pub(crate) expected_result_event_id: String,
    pub(crate) retry_request_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DecideApprovalRequest {
    decision: crate::runtime::SessionApprovalChoice,
    rationale: Option<String>,
}

#[derive(serde::Deserialize)]
struct PutManagedSecretRequest {
    name: String,
    value: String,
    scope_kind: crate::secret_store::SecretScopeKind,
    scope_id: Option<String>,
    value_backend: Option<String>,
}

#[derive(serde::Deserialize)]
struct ImportManagedSecretRequest {
    name: String,
    scope_kind: crate::secret_store::SecretScopeKind,
    scope_id: Option<String>,
    value_backend: String,
}

#[derive(serde::Deserialize)]
struct ControlProviderAccountRequest {
    action: ProviderAccountControlAction,
    expected_revision: Option<u64>,
}

#[derive(serde::Deserialize)]
struct PutAgentProviderPolicyRequest {
    mode: crate::memory::AgentProviderPolicyMode,
    #[serde(default)]
    accounts: Vec<String>,
    expected_revision: Option<u64>,
}

#[derive(serde::Deserialize)]
struct PutProviderCatalogSetupRequest {
    provider_id: String,
    provider: ProviderInstanceConfig,
    account_id: String,
    account: AuthAccountConfig,
    credential_id: Option<String>,
    credential: Option<crate::config::CredentialConfig>,
    managed_secret: Option<PutManagedSecretRequest>,
    route_id: String,
    route: ModelRouteConfig,
}

#[derive(serde::Deserialize)]
struct DiscoverProviderModelsRequest {
    protocol: crate::config::ModelProtocol,
    base_url: String,
    api_key: String,
}

#[derive(serde::Serialize)]
struct DiscoverProviderModelsResponse {
    models: Vec<String>,
}

#[derive(serde::Deserialize)]
struct PutProviderAccountModelsRequest {
    models: Vec<ProviderAccountModelSelection>,
}

#[derive(serde::Deserialize)]
struct ProviderAccountModelSelection {
    id: String,
    supported_reasoning_efforts: Option<Vec<ReasoningEffort>>,
    anthropic_thinking: Option<crate::config::AnthropicThinkingConfig>,
    alias: Option<String>,
    prompt_cache_strategy: Option<crate::config::PromptCacheStrategy>,
    context_window_tokens: Option<usize>,
    max_input_tokens: Option<usize>,
    max_output_tokens: Option<usize>,
    max_input_attachments: Option<usize>,
    max_input_attachment_bytes: Option<usize>,
    max_input_attachment_total_bytes: Option<usize>,
}

#[derive(serde::Deserialize)]
struct StartOAuthProviderSetupRequest {
    service: String,
}

#[derive(Default, serde::Deserialize)]
struct OAuthCallbackQuery {
    state: String,
    code: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

#[derive(serde::Deserialize)]
struct SubmitOAuthCallbackRequest {
    redirect_url: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct SubmitOAuthCallbackResponse {
    login_id: String,
    progress: OAuthLoginProgress,
}

/// OAuth services whose complete Dashboard bootstrap path is implemented by
/// this exact Runtime build. This is deliberately separate from the auth
/// adapter catalog: an adapter may exist for SDK/CLI use while the embedded
/// Dashboard bootstrap endpoint is absent (for example when an older Runtime
/// serves a newer hot-reloaded Dashboard).
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
struct OAuthProviderSetupServiceDescriptor {
    id: &'static str,
    auth_adapter: &'static str,
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
struct OAuthProviderSetupServicesResponse {
    services: Vec<OAuthProviderSetupServiceDescriptor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum ScheduleControlAction {
    Pause,
    Resume,
    Reschedule,
    Cancel,
}

#[derive(serde::Deserialize)]
struct MutateScheduleRequest {
    #[serde(flatten)]
    model_selection: crate::model_selection::ModelSelection,
    action: ScheduleControlAction,
    expected_revision: u64,
    not_before: Option<chrono::DateTime<chrono::Utc>>,
    interval_seconds: Option<u64>,
}

#[derive(serde::Deserialize)]
struct UpdateInferenceRequest {
    model: Option<String>,
    reasoning_effort: Option<String>,
    prompt_token_limit: Option<u64>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateResponseAnnotationsRequest {
    mode: crate::response_annotations::Protocol,
    expected_mode: crate::response_annotations::Protocol,
}

#[derive(serde::Deserialize)]
struct ResumeObjectiveRequest {
    expected_revision: u64,
    reason: Option<String>,
}

#[derive(serde::Deserialize)]
struct EditObjectiveRequest {
    expected_revision: u64,
    stated_objective: String,
}

#[derive(serde::Deserialize)]
struct CreateObjectiveRequest {
    #[serde(flatten)]
    model_selection: crate::model_selection::ModelSelection,
    id: Option<String>,
    coordinator_session_id: String,
    delivery_session_id: Option<String>,
    parent_objective_id: Option<String>,
    stated_objective: String,
    token_budget: Option<u64>,
    harness: Option<ExactHarnessRef>,
}

#[derive(serde::Deserialize)]
struct AcknowledgeAttentionRequest {
    key: String,
    source_kind: String,
    source_id: String,
    source_revision: u64,
    rationale: Option<String>,
}

#[derive(serde::Deserialize)]
struct ControlThreadRequest {
    action: ThreadControlAction,
    expected_revision: u64,
    reason: Option<String>,
}
#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CancelSessionTurnRequest {
    pub(crate) expected_revision: u64,
}

#[derive(serde::Deserialize)]
struct SupersedeThreadRequest {
    expected_revision: u64,
    intent: String,
    reason: Option<String>,
}

fn required_nullable_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    serde::Deserialize::deserialize(deserializer)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SetThreadEvaluationPolicyRequest {
    expected_revision: u64,
    #[serde(deserialize_with = "required_nullable_string")]
    model_alias: Option<String>,
    #[serde(deserialize_with = "required_nullable_string")]
    reasoning_effort: Option<String>,
}

#[derive(serde::Deserialize)]
struct MutateExecutionTargetRequest {
    expected_revision: u64,
    status: ExecutionTargetStatus,
}

#[derive(serde::Deserialize)]
struct RevokeExecutionNodeRequest {
    expected_revision: u64,
}

#[derive(Default, serde::Deserialize)]
struct InventoryHttpQuery {
    principal_id: Option<String>,
    thread_id: Option<String>,
    target_id: Option<String>,
    context_id: Option<String>,
    #[serde(default)]
    active_only: bool,
    limit: Option<usize>,
    cursor: Option<String>,
    scope_kind: Option<String>,
}

#[derive(serde::Deserialize)]
struct RevokeCapabilityLeaseRequest {
    expected_revision: u64,
    reason: Option<String>,
}

#[derive(serde::Deserialize)]
struct RestrictCapabilityLeaseRequest {
    expected_revision: u64,
    requested: serde_json::Value,
    expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Default, serde::Deserialize)]
struct TargetAuthorizationQuery {
    principal_id: Option<String>,
    target_id: Option<String>,
    #[serde(default)]
    active_only: bool,
}

#[derive(serde::Deserialize)]
struct RevokeTargetAuthorizationRequest {
    expected_revision: u64,
    reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct ExecutionJobHttpQuery {
    cursor: Option<String>,
    principal_id: Option<String>,
    context_id: Option<String>,
    session_id: Option<String>,
    thread_id: Option<String>,
    target_id: Option<String>,
    status: Option<crate::memory::ExecutionJobStatus>,
    #[serde(default)]
    include_terminal: bool,
    #[serde(default)]
    newest_first: bool,
    limit: Option<usize>,
}

#[derive(serde::Deserialize)]
struct CancelExecutionJobRequest {
    expected_revision: u64,
    reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct EdgeClaimQuery {
    wait_seconds: Option<u64>,
}

#[derive(Default, serde::Deserialize)]
struct EdgeOutputQuery {
    after_sequence: Option<u64>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct EdgeArtifactDownloadQuery {
    #[serde(default)]
    offset: u64,
}

#[derive(Default, serde::Deserialize)]
struct RecallSearchHttpQuery {
    query: Option<String>,
    start_time: Option<chrono::DateTime<chrono::Utc>>,
    end_time: Option<chrono::DateTime<chrono::Utc>>,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct DialogueHistorySearchHttpQuery {
    principal_id: Option<String>,
    query: String,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct FrameRecallHttpQuery {
    depth: Option<usize>,
    direction: Option<FrameRecallDirection>,
    include_bodies: Option<bool>,
    include_events: Option<bool>,
    max_nodes: Option<usize>,
    cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum FrameLifecycleAction {
    Restore,
    Protect,
    Unprotect,
}

impl FrameLifecycleAction {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Restore => "restore",
            Self::Protect => "protect",
            Self::Unprotect => "unprotect",
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MutateFrameLifecycleRequest {
    session_id: String,
    expected_version: u64,
    action: FrameLifecycleAction,
    reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct ProductPageHttpQuery {
    #[serde(flatten)]
    auth: AuthQuery,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct EventQuery {
    #[serde(default)]
    pub(crate) head_only: bool,
    pub(crate) lane: Option<String>,
    pub(crate) principal_id: Option<String>,
    pub(crate) after_sequence: Option<u64>,
    pub(crate) before_sequence: Option<u64>,
    pub(crate) root_turn_id: Option<String>,
    pub(crate) attempt_id: Option<String>,
    #[serde(default)]
    pub(crate) conversation_only: bool,
    pub(crate) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct SessionTimelineHttpQuery {
    pub(crate) principal_id: Option<String>,
    pub(crate) before_time_micros: Option<i64>,
    pub(crate) before_entry_id: Option<String>,
    #[serde(default)]
    pub(crate) text_only: bool,
    pub(crate) limit: Option<usize>,
    pub(crate) lane: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct SchedulerSnapshotHttpQuery {
    include_job_details: Option<bool>,
    #[serde(default)]
    include_terminal: bool,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    history_only: bool,
    history_cursor: Option<String>,
    thread_cursor: Option<String>,
    objective_cursor: Option<String>,
    schedule_cursor: Option<String>,
    collection: Option<crate::memory::activity_page::ActivityCollection>,
}

#[derive(Default, serde::Deserialize)]
struct ContextOverviewHttpQuery {
    session_id: Option<String>,
    include_scheduler_summary: Option<bool>,
}

#[derive(Default, serde::Deserialize)]
struct RuntimeOverviewHttpQuery {
    #[serde(default)]
    include_archived: bool,
    context_limit: Option<usize>,
    sessions_per_context: Option<usize>,
    context_id: Option<String>,
}

#[derive(Default, serde::Deserialize)]
struct DelegationHttpQuery {
    cursor: Option<String>,
    context_id: Option<String>,
    session_id: Option<String>,
    #[serde(default)]
    include_terminal: bool,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct ModelUsageHttpQuery {
    session_id: Option<String>,
    before_sequence: Option<u64>,
    limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
struct EventHistoryHttpQuery {
    session_id: Option<String>,
    principal_id: Option<String>,
    thread_id: Option<String>,
    activation_id: Option<String>,
    actor: Option<String>,
    event_type: Option<String>,
    topic: Option<String>,
    query: Option<String>,
    after_sequence: Option<u64>,
    before_sequence: Option<u64>,
    start_time: Option<chrono::DateTime<chrono::Utc>>,
    end_time: Option<chrono::DateTime<chrono::Utc>>,
    limit: Option<usize>,
}

static API_ID_COUNTER: AtomicU64 = AtomicU64::new(0);
static WEBSOCKET_OBSERVER_COUNTER: AtomicU64 = AtomicU64::new(0);

impl Server {
    pub fn new(runtime: MorphzRuntime, defaults: ServerDefaults) -> Self {
        Self::new_with_capacity(runtime, defaults, 1000)
    }

    pub fn new_with_capacity(
        runtime: MorphzRuntime,
        defaults: ServerDefaults,
        broadcast_capacity: usize,
    ) -> Self {
        let (broadcast_tx, _) = broadcast::channel(broadcast_capacity.max(1));

        Self {
            runtime,
            broadcast_tx,
            default_agent_id: defaults.agent_id,
            default_context_id: defaults.context_id,
            identity: ServerIdentityConfig::default(),
            shutting_down: Arc::new(AtomicBool::new(false)),
            shutdown_tx: Arc::new(Mutex::new(None)),
            server_task: Arc::new(Mutex::new(None)),
            #[cfg(feature = "remote-store")]
            host_request_gate: None,
        }
    }

    /// Marks the server unready (`/ready` -> 503), stops accepting new HTTP
    /// connections, and waits up to `timeout` for in-flight requests to drain.
    pub async fn shutdown(&self, timeout: Duration) {
        self.shutting_down.store(true, Ordering::Release);
        if let Some(tx) = self.shutdown_tx.lock().await.take() {
            let _ = tx.send(true);
        }
        let handle = self.server_task.lock().await.take();
        if let Some(handle) = handle {
            if tokio::time::timeout(timeout, handle).await.is_err() {
                tracing::warn!(
                    timeout_ms = timeout.as_millis() as u64,
                    event_code = "web.axum.shutdown_timeout",
                    "HTTP server graceful drain exceeded timeout; proceeding with exit"
                );
            }
        }
    }

    pub fn with_identity(mut self, identity: ServerIdentityConfig) -> Self {
        self.identity = identity;
        self
    }

    #[cfg(feature = "remote-store")]
    pub fn with_host_request_gate(
        mut self,
        gate: Arc<crate::memory::remote::host_lifecycle::HostRequestGate>,
    ) -> Self {
        self.host_request_gate = Some(gate);
        self
    }

    pub async fn start(
        &self,
        addr_str: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // Validate the reverse-proxy mount once during startup. The embedded
        // HTML reads this value on every request so the same binary can serve
        // Dashboard at `/` locally and, for example, `/console/` in Cloud.
        configured_dashboard_base_path()?;
        let dashboard_token = std::env::var("MORPHZ_DASHBOARD_TOKEN")
            .ok()
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        let gateway_token = match self.identity.mode {
            ServerIdentityMode::Default => None,
            ServerIdentityMode::TrustedGateway => {
                if self.identity.provider_id.trim().is_empty() {
                    return Err("server.identity.provider_id must not be empty".into());
                }
                let variable = self.identity.service_token_env.trim();
                if variable.is_empty() {
                    return Err("server.identity.service_token_env must not be empty".into());
                }
                let token = std::env::var(variable)
                    .map_err(|_| {
                        format!("trusted-gateway mode requires environment variable {variable}")
                    })?
                    .trim()
                    .to_string();
                if token.is_empty() {
                    return Err(
                        format!("{variable} for trusted-gateway mode must not be empty").into(),
                    );
                }
                Some(token)
            }
        };
        if dashboard_token.is_some() && dashboard_token == gateway_token {
            return Err(
                "MORPHZ_DASHBOARD_TOKEN must differ from the trusted-gateway service token; the management plane and user identity gateway require separate credentials"
                    .into(),
            );
        }
        self.start_with_auth_tokens(addr_str, dashboard_token, gateway_token)
            .await
    }

    pub async fn start_with_dashboard_token(
        &self,
        addr_str: &str,
        auth_token: Option<String>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.start_with_auth_tokens(addr_str, auth_token, None)
            .await
    }

    async fn start_with_auth_tokens(
        &self,
        addr_str: &str,
        auth_token: Option<String>,
        gateway_token: Option<String>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let dashboard_body_limit = self
            .runtime
            .config()
            .model_input
            .dashboard_body_limit_bytes();
        let broadcast_tx_clone = self.broadcast_tx.clone();
        let runtime = self.runtime.clone();
        let sdk = MorphzSdk::new(self.runtime.clone());
        let default_agent_id = self.default_agent_id.clone();
        let default_context_id = self.default_context_id.clone();
        let identity_mode = self.identity.mode;

        if self.identity.mode == ServerIdentityMode::Default {
            let adopted = sdk
                .adopt_sessions_for_default_principal(sdk.default_principal(), true)
                .await?;
            if adopted > 0 {
                tracing::info!(
                    event_code = "web.default_identity.sessions_adopted",
                    adopted,
                    "Default identity adopted legacy Sessions"
                );
            }
        }

        // Merge the low-latency process-local stream with a durable Event tail.
        // Another Runtime can commit into the same Store without publishing on
        // this process's EventBus, so WebSocket invalidation cannot rely on the
        // in-memory stream alone.
        // Install the Store subscription before the head read; a peer commit
        // in either the bootstrap or a busy read window retains a wakeup.
        let durable_changes = self.runtime.subscribe_event_changes()?;
        let durable_after_sequence = loop {
            match self.runtime.event_tail_checkpoint().await {
                Ok(cursor) => break cursor,
                Err(error) => {
                    tracing::warn!(
                        event_code = "web.websocket.durable_tail_initialize_failed",
                        %error,
                        "Could not initialize the durable Dashboard Event tail; retrying without advancing its cursor"
                    );
                    tokio::time::sleep(DASHBOARD_DURABLE_EVENT_RETRY_DELAY).await;
                }
            }
        };
        let mut events = self.runtime.subscribe("*", 1024);
        let recent_event_ids = Arc::new(Mutex::new(RecentDashboardEventIds::default()));
        let local_recent_event_ids = Arc::clone(&recent_event_ids);
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                if !claim_dashboard_event(&local_recent_event_ids, &ev.id).await {
                    continue;
                }
                let event_id = ev.id.clone();
                let result = mirror_dashboard_event(
                    &runtime,
                    &broadcast_tx_clone,
                    &default_agent_id,
                    &default_context_id,
                    identity_mode,
                    ev,
                )
                .await;
                if let Err(error) = result {
                    local_recent_event_ids.lock().await.failed(&event_id);
                    tracing::warn!(event_code = "web.websocket.event_mirror_failed", error = %error, "WebSocket Event mirroring failed");
                } else {
                    local_recent_event_ids.lock().await.completed(&event_id);
                }
            }
        });

        let durable_runtime = self.runtime.clone();
        let durable_broadcast_tx = self.broadcast_tx.clone();
        let durable_default_agent_id = self.default_agent_id.clone();
        let durable_default_context_id = self.default_context_id.clone();
        let durable_identity_mode = self.identity.mode;
        tokio::spawn(async move {
            mirror_durable_dashboard_events(
                durable_runtime,
                durable_broadcast_tx,
                ServerDefaults {
                    agent_id: durable_default_agent_id,
                    context_id: durable_default_context_id,
                },
                durable_identity_mode,
                recent_event_ids,
                durable_after_sequence,
                durable_changes,
            )
            .await;
        });

        let state = Arc::new(AppState {
            runtime: self.runtime.clone(),
            sdk,
            broadcast_tx: self.broadcast_tx.clone(),
            auth_token: auth_token.filter(|token| !token.trim().is_empty()),
            gateway_token: gateway_token.filter(|token| !token.trim().is_empty()),
            default_agent_id: self.default_agent_id.clone(),
            default_context_id: self.default_context_id.clone(),
            identity: self.identity.clone(),
            core_config_path: crate::config::managed_config_path().ok(),
            managed_config_path: crate::config::managed_model_config_path().ok(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::clone(&self.shutting_down),
        });

        let addr: SocketAddr = addr_str.parse()?;
        if !addr.ip().is_loopback() && state.auth_token.is_none() && state.gateway_token.is_none() {
            return Err("non-loopback listening requires a service access token to prevent unauthenticated exposure of Event streams and the memory graph".into());
        }

        // Tokenless localhost remains frictionless for the embedded Dashboard
        // and local frontend development, but an arbitrary Internet page must
        // not be able to read the loopback API through the browser's CORS path.
        let cors = CorsLayer::new();
        let cors = if addr.ip().is_loopback()
            && state.auth_token.is_none()
            && state.gateway_token.is_none()
        {
            cors.allow_origin(AllowOrigin::predicate(|origin, _| {
                is_loopback_web_origin(origin)
            }))
        } else {
            cors.allow_origin(tower_http::cors::Any)
        };
        let cors = cors
            .allow_methods(vec![
                Method::GET,
                Method::POST,
                Method::PATCH,
                Method::PUT,
                Method::DELETE,
                Method::OPTIONS,
            ])
            .allow_headers(vec![
                header::CONTENT_TYPE,
                header::AUTHORIZATION,
                header::HeaderName::from_static("x-morphz-principal"),
                header::HeaderName::from_static("x-morphz-principal-name"),
                header::HeaderName::from_static("x-morphz-claim-token"),
                header::HeaderName::from_static("x-morphz-trace-id"),
            ])
            .expose_headers([header::HeaderName::from_static("x-morphz-trace-id")]);

        let app = Router::new()
            .route("/", get(handle_dashboard_index))
            .route("/assets/app.js", get(handle_dashboard_app_js))
            .route("/assets/app.css", get(handle_dashboard_app_css))
            .route("/favicon.svg", get(handle_dashboard_favicon))
            .route("/icons.svg", get(handle_dashboard_icons))
            .route("/health", get(|| async { StatusCode::OK }))
            .route("/ready", get(handle_ready))
            .route("/metrics", get(handle_prometheus_metrics))
            .route("/api/auth/ticket", post(handle_issue_auth_ticket))
            .route("/api/admin/status", get(handle_status))
            .route(
                "/api/admin/observability/turns",
                get(handle_recent_turn_traces),
            )
            .route(
                "/api/admin/observability/turns/:root_turn_id",
                get(handle_turn_trace),
            )
            .route("/api/admin/system-prompt", get(handle_get_system_prompt))
            .route("/api/admin/overview", get(handle_get_runtime_overview))
            .route(
                "/api/admin/secrets",
                get(handle_list_managed_secrets).post(handle_put_managed_secret),
            )
            .route(
                "/api/admin/secrets/import",
                post(handle_import_managed_secret),
            )
            .route(
                "/api/admin/secrets/scope-options",
                get(handle_secret_scope_options),
            )
            .route(
                "/api/admin/secrets/:name",
                delete(handle_delete_managed_secret),
            )
            .route(
                "/api/admin/providers",
                get(handle_provider_control_snapshot),
            )
            .route(
                "/api/admin/providers/attempts",
                get(handle_recent_provider_attempts),
            )
            .route(
                "/api/admin/providers/accounts/:account_id",
                patch(handle_control_provider_account).delete(handle_delete_provider_account),
            )
            .route(
                "/api/admin/providers/setup",
                axum::routing::put(handle_put_provider_catalog_setup),
            )
            .route(
                "/api/admin/providers/discover-models",
                post(handle_discover_provider_models),
            )
            .route(
                "/api/admin/providers/oauth/start",
                post(handle_start_oauth_provider_setup),
            )
            .route(
                "/api/admin/providers/oauth/callback",
                get(handle_provider_oauth_callback).post(handle_submit_provider_oauth_callback),
            )
            .route(
                "/api/admin/providers/oauth/services",
                get(handle_oauth_provider_setup_services),
            )
            .route(
                "/api/admin/providers/instances/:provider_id",
                axum::routing::put(handle_put_provider_instance_config),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/config",
                axum::routing::put(handle_put_auth_account_config),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/connection",
                get(handle_get_api_connection).put(handle_update_api_connection),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/models",
                axum::routing::put(handle_put_provider_account_models),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/test",
                post(handle_diagnose_provider_account),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/usage",
                get(handle_provider_subscription_usage),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/refresh-models",
                post(handle_refresh_provider_account_catalog),
            )
            .route(
                "/api/admin/providers/routes/:route_id",
                axum::routing::put(handle_put_model_route_config),
            )
            .route(
                "/api/admin/providers/routes/:route_id/test",
                post(handle_diagnose_model_route),
            )
            .route(
                "/api/admin/providers/routes/:route_id/refresh-models",
                post(handle_refresh_model_catalog),
            )
            .route(
                "/api/admin/permissions/auto-review-model",
                axum::routing::put(handle_update_auto_review_model),
            )
            .route(
                "/api/admin/evaluation-model-policy",
                axum::routing::put(handle_update_evaluation_model_policy),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/oauth/start",
                post(handle_start_provider_oauth_login),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/oauth/start/:adapter_id",
                post(handle_start_provider_oauth_login_using),
            )
            .route(
                "/api/admin/providers/accounts/:account_id/oauth/logout",
                post(handle_logout_provider_oauth_account),
            )
            .route(
                "/api/admin/providers/oauth/:login_id/continue",
                post(handle_continue_provider_oauth_login)
                    .delete(handle_cancel_provider_oauth_login),
            )
            .route(
                "/api/admin/inference",
                get(handle_get_inference).put(handle_update_inference),
            )
            .route(
                "/api/admin/response-annotations",
                get(handle_get_response_annotations).put(handle_update_response_annotations),
            )
            .route(
                "/api/admin/harnesses",
                get(handle_list_harness_packages)
                    .post(handle_install_harness_package)
                    .layer(DefaultBodyLimit::max(
                        crate::harness_package::MAX_HARNESS_INSTALL_SOURCE_BYTES * 6 + 8192,
                    )),
            )
            .route(
                "/api/admin/agents",
                get(handle_list_agents).post(handle_create_agent),
            )
            .merge(custom_operator_routes())
            .route(
                "/api/admin/agents/:agent_id/provider-accounts",
                get(handle_get_agent_provider_bindings).put(handle_set_agent_provider_policy),
            )
            .route(
                "/api/admin/agents/:agent_id/provider-accounts/:account_id",
                axum::routing::put(handle_bind_agent_provider_account)
                    .delete(handle_unbind_agent_provider_account),
            )
            .route("/api/admin/contexts", get(handle_list_contexts))
            .route("/api/contexts", post(handle_create_context))
            .route(
                "/api/admin/contexts/:context_id",
                patch(handle_update_context),
            )
            .route(
                "/api/admin/contexts/:context_id/token-budget",
                get(handle_get_context_token_budget).patch(handle_update_context_token_budget),
            )
            .route(
                "/api/admin/contexts/:context_id/capabilities/:capability_id",
                get(handle_get_context_capability_binding)
                    .patch(handle_update_context_capability_binding),
            )
            .route(
                "/api/admin/experimental/cognitive-coordination/status",
                get(handle_cognitive_coordination_status),
            )
            .route(
                "/api/experimental/cognitive-coordination/identity",
                get(handle_cognitive_coordination_identity),
            )
            .route(
                "/api/experimental/cognitive-coordination/handshake",
                post(handle_cognitive_coordination_handshake),
            )
            .route(
                "/api/experimental/cognitive-coordination/projection",
                post(handle_cognitive_coordination_projection),
            )
            .route(
                "/api/experimental/cognitive-coordination/evaluate",
                post(handle_cognitive_coordination_evaluate),
            )
            .route(
                "/api/experimental/cognitive-coordination/cancel",
                post(handle_cognitive_coordination_cancel),
            )
            .route(
                "/api/execution-targets",
                get(handle_list_execution_targets).post(handle_register_execution_target),
            )
            .route(
                "/api/execution-targets/:target_id",
                get(handle_inspect_execution_target).patch(handle_mutate_execution_target),
            )
            .route(
                "/api/execution-target-authorizations",
                get(handle_list_execution_target_authorizations)
                    .post(handle_authorize_execution_target),
            )
            .route(
                "/api/execution-target-authorizations/:authorization_id",
                delete(handle_revoke_execution_target_authorization),
            )
            .route("/api/capability-leases", get(handle_list_capability_leases))
            .route(
                "/api/capability-leases/:lease_id",
                patch(handle_restrict_capability_lease).delete(handle_revoke_capability_lease),
            )
            .route(
                "/api/edge/pairing-codes",
                post(handle_create_node_pairing_code),
            )
            .route("/api/edge/pair", post(handle_pair_execution_node))
            .route(
                "/api/edge/nodes/:node_id/challenge",
                post(handle_create_execution_node_challenge),
            )
            .route(
                "/api/edge/nodes/:node_id/connect",
                post(handle_connect_execution_node),
            )
            .route(
                "/api/edge/nodes/:node_id/rotate-key",
                post(handle_rotate_execution_node_key),
            )
            .route("/api/edge/nodes", get(handle_list_execution_nodes))
            .route(
                "/api/edge/nodes/:node_id",
                delete(handle_revoke_execution_node),
            )
            .route(
                "/api/edge/nodes/:node_id/heartbeat",
                post(handle_heartbeat_execution_node),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/claim",
                post(handle_claim_edge_command),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
                post(handle_heartbeat_edge_command),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/output",
                post(handle_append_edge_command_output),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/finish",
                post(handle_finish_edge_command),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/escalate-approval",
                post(handle_escalate_edge_command_approval),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/secrets/materialize",
                post(handle_materialize_edge_command_secrets),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/reserve",
                post(handle_reserve_edge_background_execution),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/:task_id/heartbeat",
                post(handle_heartbeat_edge_background_execution),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/:task_id/finish",
                post(handle_finish_edge_background_execution),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/:task_id/cancel",
                post(handle_cancel_edge_background_execution),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/artifact/download",
                get(handle_download_edge_artifact),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/artifact/upload",
                get(handle_inspect_edge_artifact_upload).put(handle_upload_edge_artifact),
            )
            .route(
                "/api/admin/execution-jobs/:job_id/output",
                get(handle_list_edge_command_output),
            )
            .route(
                "/api/session-io/capabilities",
                get(session_io_http::capabilities),
            )
            .route(
                "/api/sessions/:session_id/io/messages",
                post(session_io_http::send),
            )
            .route(
                "/api/sessions/:session_id/io/events",
                get(session_io_http::events),
            )
            .route(
                "/api/sessions/:session_id/io/stream",
                get(session_io_http::stream),
            )
            .route(
                "/api/sessions/:session_id/io/resources/:resource_id",
                get(session_io_http::resource),
            )
            .route(
                "/api/sessions/:session_id/io/messages/:event_id/content",
                get(session_io_http::message_page),
            )
            .route("/api/execution-jobs", get(handle_list_execution_jobs))
            .route(
                "/api/execution-jobs/:job_id/workspace-file",
                post(handle_execution_workspace_file),
            )
            .route(
                "/api/sessions/:session_id/terminals",
                get(handle_session_terminals).post(handle_session_terminal_open),
            )
            .route(
                "/api/sessions/:session_id/terminals/:terminal_id",
                get(handle_session_terminal),
            )
            .route(
                "/api/sessions/:session_id/terminals/:terminal_id/commands",
                post(handle_session_terminal_command),
            )
            .route(
                "/api/execution-jobs/:job_id/result",
                get(handle_execution_job_result),
            )
            .route(
                "/api/execution-jobs/:job_id",
                get(handle_inspect_execution_job),
            )
            .route(
                "/api/execution-jobs/:job_id/cancel",
                post(handle_cancel_execution_job),
            )
            .route(
                "/api/artifact-transfers",
                post(handle_submit_artifact_transfer),
            )
            .route(
                "/api/artifact-transfers/:job_id",
                get(handle_inspect_artifact_transfer),
            )
            .route(
                "/api/artifact-transfers/:job_id/output",
                get(handle_artifact_transfer_output),
            )
            .route(
                "/api/artifact-transfers/:job_id/cancel",
                post(handle_cancel_execution_job),
            )
            .route(
                "/api/admin/contexts/:context_id/working-set",
                get(handle_get_context_working_set),
            )
            .route(
                "/api/admin/contexts/:context_id/overview",
                get(handle_get_context_overview),
            )
            .route(
                "/api/admin/contexts/:context_id/model-usage",
                get(handle_get_model_usage),
            )
            .route(
                "/api/admin/contexts/:context_id/activations",
                get(handle_get_context_activations),
            )
            .route(
                "/api/admin/contexts/:context_id/scheduler",
                get(handle_get_scheduler_snapshot),
            )
            .route(
                "/api/admin/contexts/:context_id/attention/acknowledgements",
                get(handle_list_attention_acknowledgements).post(handle_acknowledge_attention),
            )
            .route(
                "/api/admin/contexts/:context_id/threads/:thread_id/records",
                get(handle_thread_inspection_page),
            )
            .route(
                "/api/admin/contexts/:context_id/threads/:thread_id",
                get(handle_get_thread_detail).post(handle_control_thread),
            )
            .route(
                "/api/admin/contexts/:context_id/threads/:thread_id/supersede",
                post(handle_supersede_thread),
            )
            .route(
                "/api/admin/contexts/:context_id/threads/:thread_id/evaluation-policy",
                get(handle_get_thread_evaluation_policy).post(handle_set_thread_evaluation_policy),
            )
            .route(
                "/api/admin/contexts/:context_id/events",
                get(handle_query_event_history),
            )
            .route(
                "/api/admin/contexts/:context_id/projection-audit",
                post(handle_audit_mind_projection),
            )
            .route(
                "/api/admin/contexts/:context_id/recall/search",
                get(handle_search_recall),
            )
            .route(
                "/api/admin/contexts/:context_id/dialogue/search",
                get(handle_search_dialogue_history),
            )
            .route(
                "/api/admin/contexts/:context_id/recall/index",
                get(handle_inspect_recall_index),
            )
            .route(
                "/api/admin/contexts/:context_id/recall/index/rebuild",
                post(handle_rebuild_recall_index),
            )
            .route(
                "/api/admin/contexts/:context_id/frames/:frame_id/recall",
                get(handle_recall_frame),
            )
            .route(
                "/api/admin/contexts/:context_id/frames/:frame_id/lifecycle",
                post(handle_mutate_frame_lifecycle),
            )
            .route(
                "/api/admin/contexts/:context_id/trajectories/export",
                post(trajectories_http::export_context_trajectory),
            )
            .route(
                "/api/admin/contexts/:context_id/trajectories/verifiers",
                post(trajectories_http::commit_verifier_result),
            )
            .route(
                "/api/admin/contexts/:context_id/trajectories/rewards",
                post(trajectories_http::commit_reward_record),
            )
            .route(
                "/api/admin/trajectories/verify",
                post(trajectories_http::verify_trajectory),
            )
            .route(
                "/api/admin/trajectories/training-episodes",
                post(trajectories_http::derive_training_episode),
            )
            .route(
                "/api/admin/trajectories/training-episodes/verify",
                post(trajectories_http::verify_training_episode),
            )
            .route(
                "/api/sessions",
                get(handle_list_sessions).post(handle_create_session),
            )
            .route(
                "/api/admin/principals",
                get(handle_search_operator_principals),
            )
            .route("/api/principal/self", post(handle_ensure_self_principal))
            .route(
                "/api/admin/principals/:principal_id/sessions",
                get(handle_list_operator_principal_sessions),
            )
            .route(
                "/api/sessions/:session_id",
                get(handle_get_session).patch(handle_update_session),
            )
            .route(
                "/api/sessions/:session_id/policy",
                patch(handle_update_session_policy),
            )
            .route(
                "/api/sessions/:session_id/execution-targets",
                get(handle_get_session_execution_targets),
            )
            .route(
                "/api/sessions/:session_id/messages",
                post(handle_send_message),
            )
            .route(
                "/api/sessions/:session_id/approvals",
                get(handle_session_pending_approvals),
            )
            .route(
                "/api/sessions/:session_id/approvals/:approval_id",
                get(handle_session_approval).post(handle_session_approval_decision),
            )
            .route(
                "/api/sessions/:session_id/attachment-stages",
                get(handle_list_message_attachment_stages)
                    .post(handle_create_message_attachment_stage),
            )
            .route(
                "/api/sessions/:session_id/attachment-stages/:stage_id",
                get(handle_get_message_attachment_stage)
                    .delete(handle_cancel_message_attachment_stage),
            )
            .route(
                "/api/sessions/:session_id/attachment-stages/:stage_id/content",
                axum::routing::put(handle_upload_message_attachment_stage),
            )
            .route(
                "/api/sessions/:session_id/dialogue-turns/:root_turn_id/retry",
                post(handle_retry_dialogue_turn),
            )
            .route(
                "/api/sessions/:session_id/principal",
                get(handle_get_session_principal).post(handle_bind_session_principal),
            )
            .route(
                "/api/sessions/:session_id/turns/:root_turn_id/thread",
                get(handle_session_turn_thread),
            )
            .route(
                "/api/sessions/:session_id/turns/:root_turn_id/cancel",
                post(handle_cancel_session_turn_thread),
            )
            .route(
                "/api/sessions/:session_id/turns/:root_turn_id/source",
                get(handle_session_turn_source),
            )
            .route(
                "/api/sessions/:session_id/schedules",
                post(handle_create_session_schedule),
            )
            .route(
                "/api/sessions/:session_id/schedules/:schedule_id",
                get(handle_session_schedule).post(handle_control_session_schedule),
            )
            .route(
                "/api/sessions/:session_id/events",
                get(handle_get_session_events),
            )
            .route(
                "/api/sessions/:session_id/timeline",
                get(handle_get_session_timeline),
            )
            .route(
                "/api/sessions/:session_id/lanes",
                get(session_lanes_http::list),
            )
            .route(
                "/api/sessions/:session_id/lanes/:lane_id",
                get(session_lanes_http::detail),
            )
            .route(
                "/api/sessions/:session_id/lanes/:lane_id/messages/:entry_id",
                get(session_lanes_http::message_chunk),
            )
            .route(
                "/api/sessions/:session_id/timeline/entries/:entry_id",
                get(handle_get_session_timeline_entry),
            )
            .route(
                "/api/sessions/:session_id/events/:event_id",
                get(handle_get_session_event),
            )
            .route(
                "/api/sessions/:session_id/messages/by-client-id/:client_message_id",
                get(handle_get_session_message_by_client_id),
            )
            .route(
                "/api/sessions/:session_id/threads/:thread_id",
                get(handle_get_session_thread),
            )
            .route(
                "/api/sessions/:session_id/threads/:thread_id/input-source",
                get(handle_get_session_thread_input_source),
            )
            .route(
                "/api/sessions/:session_id/threads/:thread_id/annotations",
                get(handle_get_session_thread_annotations),
            )
            .route(
                "/api/sessions/:session_id/threads/:thread_id/family",
                get(handle_get_session_thread_family),
            )
            .route(
                "/api/sessions/:session_id/execution-records",
                get(handle_get_session_execution_records),
            )
            .route(
                "/api/sessions/:session_id/observation-snapshot",
                get(handle_get_session_observation_snapshot),
            )
            .route(
                "/api/sessions/:session_id/events/:event_id/attachments/:attachment_id",
                get(handle_get_session_event_attachment),
            )
            .route(
                "/api/sessions/:session_id/context",
                get(handle_get_session_context),
            )
            .route(
                "/api/admin/sessions/:session_id/context-encoding",
                get(handle_get_session_context_encoding),
            )
            .route(
                "/api/sessions/:session_id/cancel",
                post(handle_cancel_session),
            )
            .route("/api/admin/delegations", get(handle_list_delegations))
            .route(
                "/api/admin/contexts/:context_id/thread-groups/:group_id/members",
                get(handle_group_member_page),
            )
            .route(
                "/api/objectives",
                get(handle_list_objectives).post(handle_create_objective),
            )
            .route(
                "/api/objectives/:objective_id/resume",
                post(handle_resume_objective),
            )
            .route(
                "/api/objectives/:objective_id/pause",
                post(handle_pause_objective),
            )
            .route(
                "/api/objectives/:objective_id",
                get(handle_read_objective)
                    .patch(handle_edit_objective)
                    .delete(handle_delete_objective),
            )
            .route(
                "/api/admin/delegations/:delegation_id",
                get(handle_get_delegation),
            )
            .route(
                "/api/admin/delegations/:delegation_id/cancel",
                post(handle_cancel_delegation),
            )
            .route("/api/admin/approvals", get(handle_list_approvals))
            .route(
                "/api/admin/approvals/:approval_id",
                get(handle_get_pending_approval).post(handle_decide_approval),
            )
            .route(
                "/api/admin/schedules/:schedule_id",
                post(handle_mutate_schedule),
            )
            .route("/ws", get(handle_ws_upgrade))
            .fallback(handle_dashboard_fallback)
            .layer(DefaultBodyLimit::max(dashboard_body_limit))
            .layer(middleware::from_fn(normalize_api_error_responses))
            .layer(middleware::from_fn_with_state(
                Arc::clone(&state),
                observe_http_requests,
            ))
            .layer(CompressionLayer::new())
            .layer(cors)
            .with_state(Arc::clone(&state));

        #[cfg(feature = "remote-store")]
        let app = if let Some(gate) = &self.host_request_gate {
            let admission = Router::new()
                .route(
                    crate::memory::remote::host_lifecycle::RESERVATION_PATH,
                    post(handle_host_admission),
                )
                .with_state(Arc::clone(&state));
            app.merge(admission)
                .layer(middleware::from_fn(
                    crate::memory::remote::host_lifecycle::gate_request,
                ))
                .layer(axum::Extension(gate.clone()))
        } else {
            app
        };
        let listener = tokio::net::TcpListener::bind(addr).await?;
        let bound_addr = listener.local_addr()?;
        tracing::info!(
            addr = %bound_addr,
            dashboard_body_limit_bytes = dashboard_body_limit,
            event_code = "web.dashboard_api.started",
            "Dashboard API Server started"
        );

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        *self.shutdown_tx.lock().await = Some(shutdown_tx);
        let handle = tokio::spawn(async move {
            let serve = axum::serve(listener, app).with_graceful_shutdown(async move {
                loop {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                    if shutdown_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            });
            if let Err(e) = serve.await {
                tracing::error!(event_code = "web.axum.run_failed", error = ?e, "Web Server Axum runtime failed");
            }
        });
        *self.server_task.lock().await = Some(handle);

        Ok(())
    }
}

#[cfg(feature = "remote-store")]
async fn handle_host_admission(
    State(state): State<Arc<AppState>>,
    axum::Extension(gate): axum::Extension<
        Arc<crate::memory::remote::host_lifecycle::HostRequestGate>,
    >,
    headers: HeaderMap,
) -> Response {
    // A reservation is not a business permission. Only the private hosted
    // gateway may mint one; the forwarded request still uses normal auth.
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match gate.reserve() {
        Ok(Some(id)) => {
            let mut response = Json(
                json!({"protocol":"morphz-host-ingress/1", "reservation_id":id,
                "expires_in_ms":crate::memory::remote::host_lifecycle::RESERVATION_TTL_MS}),
            )
            .into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            response
        }
        Ok(None) => crate::memory::remote::host_lifecycle::parking_response(),
        Err(_) => error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "host admission unavailable",
        ),
    }
}

fn is_loopback_web_origin(origin: &header::HeaderValue) -> bool {
    let Some(host) = origin
        .to_str()
        .ok()
        .and_then(|value| value.parse::<Uri>().ok())
        .and_then(|uri| uri.host().map(str::to_string))
    else {
        return false;
    };
    let host = host.trim_matches(['[', ']']);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

fn embedded_asset(content_type: &'static str, body: &'static [u8]) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .expect("embedded Dashboard response must be valid")
}

fn invalid_dashboard_base_path(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, message)
}

fn normalize_dashboard_base_path(value: &str) -> Result<String, std::io::Error> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok("/".to_string());
    }
    if !trimmed.starts_with('/') {
        return Err(invalid_dashboard_base_path(
            "MORPHZ_DASHBOARD_BASE_PATH must start with '/'",
        ));
    }
    if trimmed.chars().any(|character| {
        !(character.is_ascii_alphanumeric()
            || matches!(character, '/' | '-' | '_' | '.' | '~' | '%'))
    }) {
        return Err(invalid_dashboard_base_path(
            "MORPHZ_DASHBOARD_BASE_PATH contains a character that is unsafe in an HTML base URL",
        ));
    }
    if trimmed
        .split('/')
        .any(|segment| matches!(segment, "." | ".."))
    {
        return Err(invalid_dashboard_base_path(
            "MORPHZ_DASHBOARD_BASE_PATH cannot contain dot segments",
        ));
    }

    let mut normalized = String::with_capacity(trimmed.len() + 1);
    for segment in trimmed.split('/').filter(|segment| !segment.is_empty()) {
        normalized.push('/');
        normalized.push_str(segment);
    }
    normalized.push('/');
    Ok(normalized)
}

fn configured_dashboard_base_path() -> Result<String, std::io::Error> {
    let value = std::env::var("MORPHZ_DASHBOARD_BASE_PATH").unwrap_or_else(|_| "/".to_string());
    normalize_dashboard_base_path(&value)
}

fn dashboard_index_html(base_path: &str) -> String {
    // Keep the embedded filenames stable, but never reuse the browser URL for
    // changed bytes. A pre-update stylesheet can otherwise outlive its HTML
    // and leave newly shipped controls completely unstyled.
    static ASSET_URLS: std::sync::OnceLock<(String, String)> = std::sync::OnceLock::new();
    let (script_url, style_url) = ASSET_URLS.get_or_init(|| {
        (
            dashboard_asset_url("app.js", DASHBOARD_APP_JS),
            dashboard_asset_url("app.css", DASHBOARD_APP_CSS),
        )
    });
    let index =
        std::str::from_utf8(DASHBOARD_INDEX).expect("embedded Dashboard index must be valid UTF-8");
    let index = index
        .replace("./assets/app.js", script_url)
        .replace("./assets/app.css", style_url);
    let replacement = format!("<base href=\"{base_path}\">");
    if index.contains("<base href=\"/\">") {
        index.replacen("<base href=\"/\">", &replacement, 1)
    } else {
        index.replacen("<base href=\"/\" />", &replacement, 1)
    }
}

fn dashboard_asset_url(name: &str, bytes: &[u8]) -> String {
    format!("./assets/{name}?v={:x}", Sha256::digest(bytes))
}

async fn handle_dashboard_index() -> Response {
    let base_path = configured_dashboard_base_path().unwrap_or_else(|_| "/".to_string());
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(dashboard_index_html(&base_path)))
        .expect("embedded Dashboard response must be valid")
}

async fn handle_dashboard_fallback(uri: Uri) -> Response {
    if uri.path().starts_with("/api/") || uri.path() == "/api" || uri.path() == "/ws" {
        return error_response(StatusCode::NOT_FOUND, "API route does not exist");
    }
    handle_dashboard_index().await
}

fn request_has_url_token_query(uri: &Uri) -> bool {
    let Some(query) = uri.query() else {
        return false;
    };
    query.split('&').any(|pair| {
        let key = pair.split('=').next().unwrap_or_default();
        key.eq_ignore_ascii_case("token")
    })
}

async fn normalize_api_error_responses(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    if (path.starts_with("/api/") || path == "/api" || path == "/ws")
        && request_has_url_token_query(request.uri())
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "URL query token is not accepted; send Authorization: Bearer header or exchange a one-time ticket via POST /api/auth/ticket",
                "code": "url_token_forbidden"
            })),
        )
            .into_response();
    }
    normalize_api_error_response(&path, next.run(request).await)
}

async fn handle_ready(
    State(state): State<Arc<AppState>>,
    #[cfg(feature = "remote-store")] gate: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::HostRequestGate>>,
    >,
) -> Response {
    let not_ready = |reason: &str, detail: Option<String>| {
        let mut body = json!({ "ready": false, "reason": reason });
        if let Some(detail) = detail {
            body["detail"] = json!(detail);
        }
        let mut response = (StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response();
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-store"),
        );
        response
    };

    if state.shutting_down.load(Ordering::Acquire) {
        return not_ready("shutting_down", None);
    }
    #[cfg(feature = "remote-store")]
    if let Some(axum::Extension(gate)) = gate {
        if gate.is_parking() {
            return not_ready("parking", None);
        }
    }
    if let Err(error) = state.runtime.readiness_check().await {
        return not_ready("storage_unavailable", Some(error));
    }
    let mut response = (StatusCode::OK, Json(json!({ "ready": true }))).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

async fn handle_issue_auth_ticket(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let request: IssueAuthTicketRequest = if body.is_empty() {
        IssueAuthTicketRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(req) => req,
            Err(error) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("invalid auth ticket request: {error}"),
                )
            }
        }
    };
    let is_operator = is_operator_authorized(&state, &headers);
    let principal = if is_operator {
        None
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => Some(principal),
            Err(error) => return sdk_error_response(error),
        }
    };
    match state
        .auth_tickets
        .issue(request.purpose, is_operator, principal)
    {
        Ok(ticket) => {
            let mut response = (
                StatusCode::OK,
                Json(IssueAuthTicketResponse {
                    ticket,
                    purpose: request.purpose,
                    expires_in_secs: AUTH_TICKET_TTL_SECS,
                }),
            )
                .into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            response
        }
        Err(error) => error_response(StatusCode::SERVICE_UNAVAILABLE, error),
    }
}

async fn observe_http_requests(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let started = std::time::Instant::now();
    let method = request.method().as_str().to_string();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|path| path.as_str().to_string())
        .unwrap_or_else(|| "__unmatched__".to_string());
    let trace_id = request
        .headers()
        .get("x-morphz-trace-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| valid_trace_id(value))
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| state.runtime.observability().next_trace_id());
    let mut response = next.run(request).await;
    let status = response.status();
    let status_class = format!("{}xx", status.as_u16() / 100);
    let duration = started.elapsed();
    state
        .runtime
        .observability()
        .record_http_request(&method, &route, &status_class, duration);
    if !response.headers().contains_key("x-morphz-trace-id") {
        if let Ok(value) = HeaderValue::from_str(&trace_id) {
            response.headers_mut().insert("x-morphz-trace-id", value);
        }
    }
    tracing::info!(
        trace_id,
        method,
        route,
        status = status.as_u16(),
        duration_micros = u64::try_from(duration.as_micros()).unwrap_or(u64::MAX),
        event_code = "observability.http_request.completed",
        "Morphz HTTP request completed"
    );
    response
}

fn valid_trace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// Axum extractor and method-routing rejections happen before a handler can
/// call `error_response`. Keep those framework-generated failures inside the
/// same public JSON contract without rewriting successful or already
/// structured responses.
fn normalize_api_error_response(path: &str, response: Response) -> Response {
    let is_api = path == "/api" || path.starts_with("/api/");
    if !is_api || !(response.status().is_client_error() || response.status().is_server_error()) {
        return response;
    }
    let is_json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    if is_json {
        return response;
    }

    let status = response.status();
    let allow = response.headers().get(header::ALLOW).cloned();
    let retry_after = response.headers().get(header::RETRY_AFTER).cloned();
    let authenticate = response.headers().get(header::WWW_AUTHENTICATE).cloned();
    let message = match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => "Invalid request",
        StatusCode::METHOD_NOT_ALLOWED => "Method is not allowed for this API route",
        StatusCode::PAYLOAD_TOO_LARGE => "Request body exceeds the configured limit",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "Unsupported request content type",
        _ if status.is_server_error() => "Unhandled API failure",
        _ => status.canonical_reason().unwrap_or("Request failed"),
    };
    let mut normalized = error_response(status, message);
    for (name, value) in [
        (header::ALLOW, allow),
        (header::RETRY_AFTER, retry_after),
        (header::WWW_AUTHENTICATE, authenticate),
    ] {
        if let Some(value) = value {
            normalized.headers_mut().insert(name, value);
        }
    }
    normalized
}

async fn handle_dashboard_app_js() -> Response {
    embedded_asset("text/javascript; charset=utf-8", DASHBOARD_APP_JS)
}

async fn handle_dashboard_app_css() -> Response {
    embedded_asset("text/css; charset=utf-8", DASHBOARD_APP_CSS)
}

async fn handle_dashboard_favicon() -> Response {
    embedded_asset("image/svg+xml", DASHBOARD_FAVICON)
}

async fn handle_dashboard_icons() -> Response {
    embedded_asset("image/svg+xml", DASHBOARD_ICONS)
}

#[derive(serde::Serialize)]
struct DashboardStatusResponse {
    #[serde(flatten)]
    runtime: crate::runtime::RuntimeStatus,
    api_contract_version: &'static str,
    sdk_contract_version: &'static str,
    identity_mode: ServerIdentityMode,
    identity_provider_id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct InstallHarnessPackageRequest {
    source: String,
    #[serde(default)]
    artifact_hash: Option<String>,
}

async fn handle_install_harness_package(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<InstallHarnessPackageRequest>,
) -> Response {
    // This is a control-plane operation, NOT an Agent tool. A gateway or an
    // asserted end-user identity cannot install executable cognitive programs.
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .install_harness_source(&request.source, request.artifact_hash.as_deref())
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_harness_packages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Json(json!({"harnesses":state.sdk.list_harnesses(), "retained_harnesses":state.sdk.retained_harnesses()})).into_response()
}

async fn handle_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let mut status = state.sdk.runtime_status();
    match state.runtime.inference_model_options().await {
        Ok(options) => {
            status.models = options.iter().map(|option| option.id.clone()).collect();
            status.model_options = options;
        }
        Err(error) => {
            status.models.clear();
            status.model_catalog_error = Some(error.to_string());
        }
    }
    Json(DashboardStatusResponse {
        runtime: status,
        api_contract_version: "1",
        sdk_contract_version: crate::sdk::SDK_CONTRACT_VERSION,
        identity_mode: state.identity.mode,
        identity_provider_id: state.identity.provider_id.clone(),
    })
    .into_response()
}

async fn handle_prometheus_metrics(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(state.runtime.prometheus_metrics()))
        .expect("Prometheus metrics response must be valid")
}

async fn handle_recent_turn_traces(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ObservabilityQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 512);
    let turns = state.runtime.observability().recent_turns(limit);
    Json(json!({
        "turns": turns,
        "retention": "process_local_bounded",
        "limit": limit,
    }))
    .into_response()
}

async fn handle_turn_trace(
    State(state): State<Arc<AppState>>,
    Path(root_turn_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.observability().turn(&root_turn_id) {
        Some(turn) => Json(turn).into_response(),
        None => error_response(
            StatusCode::NOT_FOUND,
            format!("No retained observability timeline exists for turn '{root_turn_id}'"),
        ),
    }
}

async fn handle_get_system_prompt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let inspection = match crate::orchestrator::orchestrator::production_system_prompt_inspection()
    {
        Ok(inspection) => inspection,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let bytes = inspection.content.as_bytes();
    let sha256 = format!("sha256:{:x}", Sha256::digest(bytes));
    Json(json!({
        "profile": inspection.profile,
        "content": inspection.content,
        "sha256": sha256,
        "bytes": bytes.len(),
        "chars": inspection.content.chars().count(),
        "stable": true,
    }))
    .into_response()
}

#[derive(Default, serde::Deserialize)]
struct SecretCatalogHttpQuery {
    collection: Option<String>,
    backend: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
}
async fn handle_list_managed_secrets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SecretCatalogHttpQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(50);
    if !(1..=100).contains(&limit)
        || query
            .cursor
            .as_ref()
            .is_some_and(|v| v.is_empty() || v.len() > 8192)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid Secret page budget or cursor",
        );
    }
    let collection = query.collection.as_deref().unwrap_or("secrets");
    if !matches!(collection, "secrets" | "imports" | "backends" | "usage")
        || (collection == "imports" && query.backend.as_deref().is_none_or(str::is_empty))
        || (collection != "imports" && query.backend.is_some())
        || (collection == "usage" && query.cursor.is_some())
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid Secret collection scope");
    }
    let sdk = state.sdk.clone();
    match tokio::task::spawn_blocking(move || -> crate::sdk::SdkResult<serde_json::Value> {
        let collection=query.collection.as_deref().unwrap_or("secrets");
        let mut response=json!({"collection":collection,"secrets":[],"backends":[],"import_candidates":[],"recent_usage":[],"default_value_backend":sdk.secret_backend_id(),"has_more":false,"next_cursor":null});
        match collection {
            "secrets"=>{
                let page=sdk.list_managed_secrets(query.cursor.as_deref(),limit)?;
                response["secrets"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
                if query.cursor.is_none() {
                    let backends=sdk.secret_backend_descriptors(None,50)?;
                    response["backends"]=json!(backends.items);response["backends_has_more"]=json!(backends.has_more);response["backends_next_cursor"]=json!(backends.next_cursor);
                }
            }
            "backends"=>{
                let page=sdk.secret_backend_descriptors(query.cursor.as_deref(),limit)?;
                response["backends"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
            }
            "imports"=>{
                let page=sdk.secret_import_page(query.backend.as_deref().expect("validated backend"),query.cursor.as_deref(),limit)?;
                response["import_candidates"]=json!(page.items);response["has_more"]=json!(page.has_more);response["next_cursor"]=json!(page.next_cursor);
            }
            "usage"=>{
                response["recent_usage"]=json!(sdk.recent_secret_usage(limit)?);
                response["snapshot"]=json!({"kind":"recent_usage","limit":limit,"complete_history":false});
            }
            _=>unreachable!(),
        }
        Ok(response)
    }).await {
        Ok(Ok(response))=>Json(response).into_response(),
        Ok(Err(error))=>sdk_error_response(error),
        Err(_)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,"Secret metadata worker failed"),
    }
}

async fn handle_put_managed_secret(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutManagedSecretRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let PutManagedSecretRequest {
        name,
        value,
        scope_kind,
        scope_id,
        value_backend,
    } = request;
    let sdk = state.sdk.clone();
    let name = name.trim().to_string();
    let value = zeroize::Zeroizing::new(value);
    let scope_id = scope_id.map(|id| id.trim().to_string());
    match tokio::task::spawn_blocking(move || match value_backend.as_deref() {
        Some(value_backend) => sdk.put_managed_secret_with_backend(
            &name,
            value.as_str(),
            scope_kind,
            scope_id,
            value_backend,
        ),
        None => sdk.put_managed_secret(&name, value.as_str(), scope_kind, scope_id),
    })
    .await
    {
        Ok(Ok(secret)) => (StatusCode::CREATED, Json(secret)).into_response(),
        Ok(Err(error)) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

async fn handle_import_managed_secret(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ImportManagedSecretRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let sdk = state.sdk.clone();
    let name = request.name.trim().to_string();
    let scope_id = request.scope_id.map(|id| id.trim().to_string());
    let value_backend = request.value_backend;
    match tokio::task::spawn_blocking(move || {
        sdk.import_managed_secret(&name, request.scope_kind, scope_id, &value_backend)
    })
    .await
    {
        Ok(Ok(secret)) => (StatusCode::CREATED, Json(secret)).into_response(),
        Ok(Err(error)) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

async fn handle_secret_scope_options(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let kind = query.scope_kind.as_deref().unwrap_or("runtime");
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    if kind == "runtime" {
        return Json(json!({"contexts":[],"sessions":[],"objectives":[],"execution_targets":[],"has_more":false,"next_cursor":null})).into_response();
    }
    if matches!(kind, "context" | "session") {
        let request = crate::memory::RuntimeDirectoryQuery {
            kind: if kind == "context" {
                crate::memory::RuntimeDirectoryKind::Contexts
            } else {
                crate::memory::RuntimeDirectoryKind::Sessions
            },
            context_id: if kind == "session" {
                query.context_id
            } else {
                None
            },
            principal_id: if kind == "session" {
                query.principal_id
            } else {
                None
            },
            cursor: query.cursor,
            limit,
            ..Default::default()
        };
        if let Err(error) = request.validate() {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
        return match state.runtime.read_runtime_directory_page(request).await {
            Ok(page)=>Json(json!({"contexts":page.contexts,"sessions":page.sessions,"objectives":[],"execution_targets":[],"has_more":page.has_more,"next_cursor":page.next_cursor})).into_response(),
            Err(error)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
        };
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let inventory_kind = match kind {
        "objective" if query.context_id.is_some() => {
            crate::memory::RuntimeInventoryKind::Objectives
        }
        "execution_target" => crate::memory::RuntimeInventoryKind::Targets,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Scope picker requires a supported kind and exact Context for Objectives",
            )
        }
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: inventory_kind,
        principal_id: principal.principal_id,
        context_id: query.context_id,
        thread_id: None,
        target_id: None,
        active_only: true,
        cursor: query.cursor,
        limit,
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page)=>Json(json!({"contexts":[],"sessions":[],"objectives":page.objectives,"execution_targets":page.targets,"has_more":page.has_more,"next_cursor":page.next_cursor})).into_response(),
        Err(error)=>error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
    }
}

async fn handle_delete_managed_secret(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let sdk = state.sdk.clone();
    match tokio::task::spawn_blocking(move || sdk.delete_managed_secret(&name)).await {
        Ok(Ok(true)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Ok(false)) => error_response(StatusCode::NOT_FOUND, "managed credential does not exist"),
        Ok(Err(error)) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Secret Store worker failed: {error}"),
        ),
    }
}

async fn handle_provider_control_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.provider_control_snapshot().await {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_discover_provider_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<DiscoverProviderModelsRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .discover_provider_models(request.protocol, &request.base_url, &request.api_key)
        .await
    {
        Ok(models) => Json(DiscoverProviderModelsResponse { models }).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

async fn handle_recent_provider_attempts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ProviderAttemptsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .recent_provider_attempts(query.limit.unwrap_or(50))
        .await
    {
        Ok(records) => Json(records).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_diagnose_model_route(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ModelRouteDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .diagnose_model_route(&route_id, request.account_id.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_refresh_model_catalog(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ModelRouteDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .refresh_model_catalog(&route_id, request.account_id.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_diagnose_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ProviderAccountDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .diagnose_provider_account(&account_id, request.model.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_provider_subscription_usage(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.provider_subscription_usage(&account_id).await {
        Ok(usage) => Json(usage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_refresh_provider_account_catalog(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ProviderAccountDiagnosticRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .refresh_provider_account_catalog(&account_id, request.model.as_deref())
        .await
    {
        Ok(diagnostic) => Json(diagnostic).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_put_provider_instance_config(
    State(state): State<Arc<AppState>>,
    Path(provider_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(provider): Json<ProviderInstanceConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz model configuration path",
        );
    };
    match state
        .sdk
        .put_provider_instance_config(path, &provider_id, provider)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_api_connection(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.api_connection_settings(&account_id) {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_api_connection(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(update): Json<crate::sdk::ApiConnectionUpdate>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Model configuration path is unavailable",
        );
    };
    match state
        .sdk
        .update_api_connection(path, &account_id, update)
        .await
    {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn bind_dashboard_default_agent_provider_account(
    state: &AppState,
    account_id: &str,
) -> Result<(), SdkError> {
    let agent_exists = state
        .runtime
        .get_agent(&state.default_agent_id)
        .await
        .map_err(|error| SdkError::new(SdkErrorCode::Internal, error.to_string()))?
        .is_some();
    if !agent_exists {
        // Some embedded hosts construct the HTTP surface before Runtime
        // start. Startup initializes inheritance once the Agent exists.
        return Ok(());
    }
    if state
        .sdk
        .agent_provider_bindings(&state.default_agent_id)
        .await?
        .mode
        == crate::memory::AgentProviderPolicyMode::Inherit
    {
        // Catalog saves must not undo an explicit exclusion. Inheritance
        // already makes newly enabled accounts available without a grant.
        return Ok(());
    }
    state
        .sdk
        .bind_agent_provider_account(&state.default_agent_id, account_id)
        .await
        .map(|_| ())
}

async fn handle_put_provider_catalog_setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutProviderCatalogSetupRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let account_id_for_binding = request.account_id.trim().to_string();
    let credential = match (request.credential_id.as_deref(), request.credential) {
        (Some(id), Some(config)) => Some((id, config)),
        (None, None) => None,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "credential_id and credential must be provided or omitted together",
            )
        }
    };
    if request.managed_secret.is_some() && credential.is_none() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "managed_secret may be submitted only with credential_id and credential",
        );
    }
    if let (Some(secret), Some((credential_id, credential_config))) =
        (request.managed_secret.as_ref(), credential.as_ref())
    {
        let secret_name = secret.name.trim();
        if request.account.credential_ref.trim() != *credential_id
            || credential_config.source != crate::config::CredentialSource::Env
            || credential_config.name.as_deref().map(str::trim) != Some(secret_name)
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "managed_secret, credential, and account credential_ref must reference the same credential",
            );
        }
        if secret.scope_kind != crate::secret_store::SecretScopeKind::Runtime
            || secret.scope_id.is_some()
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Provider API Key must use Runtime scope and must not set scope_id",
            );
        }
        if request.account.secret_backend.as_deref() != secret.value_backend.as_deref() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "managed_secret value_backend must match the account secret_backend",
            );
        }
    }
    let created_secret_name = if let Some(secret) = request.managed_secret {
        let sdk = state.sdk.clone();
        match tokio::task::spawn_blocking(move || {
            let name = secret.name.trim().to_string();
            if sdk
                .managed_secret_metadata(&name)?
                .is_some()
            {
                return Err(SdkError::new(
                    SdkErrorCode::InvalidArgument,
                    format!("managed credential '{name}' already exists; first-time setup refuses to overwrite it"),
                ));
            }
            let value = zeroize::Zeroizing::new(secret.value);
            let scope_id = secret.scope_id.map(|id| id.trim().to_string());
            match secret.value_backend.as_deref() {
                Some(value_backend) => sdk.put_managed_secret_with_backend(
                    &name,
                    value.as_str(),
                    secret.scope_kind,
                    scope_id,
                    value_backend,
                ),
                None => sdk.put_managed_secret(&name, value.as_str(), secret.scope_kind, scope_id),
            }?;
            Ok(name)
        })
        .await
        {
            Ok(Ok(name)) => Some(name),
            Ok(Err(error)) => return sdk_error_response(error),
            Err(error) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Secret Store worker failed: {error}"),
                )
            }
        }
    } else {
        None
    };
    let result = state
        .sdk
        .put_provider_catalog_config(
            path,
            request.provider_id.trim(),
            request.provider,
            &account_id_for_binding,
            request.account,
            credential,
            request.route_id.trim(),
            request.route,
        )
        .await;
    match result {
        Ok(receipt) => match bind_dashboard_default_agent_provider_account(
            state.as_ref(),
            &account_id_for_binding,
        )
        .await
        {
            Ok(_) => Json(receipt).into_response(),
            Err(error) => sdk_error_response(error),
        },
        Err(error) => {
            if let Some(name) = created_secret_name {
                let sdk = state.sdk.clone();
                let rollback_name = name.clone();
                match tokio::task::spawn_blocking(move || sdk.delete_managed_secret(&rollback_name))
                    .await
                {
                    Ok(Ok(true)) => {}
                    Ok(Ok(false)) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and newly created credential '{}' could not be rolled back because it does not exist",
                                error.message, name
                            ),
                        )
                    }
                    Ok(Err(rollback_error)) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and rollback of newly created credential '{}' failed: {}",
                                error.message, name, rollback_error
                            ),
                        )
                    }
                    Err(rollback_error) => {
                        return error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!(
                                "Provider setup failed ({}), and the Secret Store rollback worker failed: {}",
                                error.message, rollback_error
                            ),
                        )
                    }
                }
            }
            sdk_error_response(error)
        }
    }
}

async fn handle_put_auth_account_config(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(account): Json<AuthAccountConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    match state
        .sdk
        .put_auth_account_config(path, &account_id, account)
        .await
    {
        Ok(receipt) => {
            match bind_dashboard_default_agent_provider_account(state.as_ref(), &account_id).await {
                Ok(_) => Json(receipt).into_response(),
                Err(error) => sdk_error_response(error),
            }
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_put_provider_account_models(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutProviderAccountModelsRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let mut models = BTreeMap::new();
    let mut display_aliases = BTreeMap::new();
    for selection in request.models {
        let id = selection.id.trim().to_string();
        if id.is_empty() || models.contains_key(&id) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "model IDs must not be empty or duplicated",
            );
        }
        let display_alias = selection
            .alias
            .and_then(|alias| (!alias.trim().is_empty()).then_some(alias));
        display_aliases.insert(id.clone(), display_alias);
        let prompt_cache_strategy = selection.prompt_cache_strategy.unwrap_or_default();
        if prompt_cache_strategy == crate::config::PromptCacheStrategy::ExperimentalStructuredDeltas
            && !cfg!(feature = "experimental-structured-context-delta-cache")
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "experimental-structured-deltas requires a Morphz build with feature experimental-structured-context-delta-cache",
            );
        }
        models.insert(
            id,
            ProviderModelConfig {
                supported_reasoning_efforts: selection.supported_reasoning_efforts,
                anthropic_thinking: selection.anthropic_thinking,
                prompt_cache_strategy,
                context_window_tokens: selection.context_window_tokens,
                max_input_tokens: selection.max_input_tokens,
                max_output_tokens: selection.max_output_tokens,
                max_input_attachments: selection.max_input_attachments,
                max_input_attachment_bytes: selection.max_input_attachment_bytes,
                max_input_attachment_total_bytes: selection.max_input_attachment_total_bytes,
            },
        );
    }
    match state
        .sdk
        .put_provider_account_models(path, &account_id, models, display_aliases)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_put_model_route_config(
    State(state): State<Arc<AppState>>,
    Path(route_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(route): Json<ModelRouteConfig>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    match state
        .sdk
        .put_model_route_config(path, &route_id, route)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_auto_review_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateAutoReviewModelRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.core_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz core configuration path",
        );
    };
    match state.sdk.put_auto_review_model(path, request.model) {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_evaluation_model_policy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateEvaluationModelPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed model configuration path",
        );
    };
    match state
        .sdk
        .put_evaluation_model_policy(
            path,
            &request.primary_model,
            request.allowed_evaluation_models,
        )
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_control_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ControlProviderAccountRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .control_provider_account(&account_id, request.expected_revision, request.action)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}

async fn handle_delete_provider_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    let bindings = match state
        .runtime
        .provider_account_agent_bindings(&account_id)
        .await
    {
        Ok(bindings) => bindings,
        Err(error) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    };
    let non_default_agent_ids = bindings
        .iter()
        .filter(|binding| binding.agent_id != state.default_agent_id)
        .map(|binding| binding.agent_id.as_str())
        .collect::<Vec<_>>();
    if !non_default_agent_ids.is_empty() {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Auth Account '{account_id}' is shared by Agent(s): {}; remove those Agent bindings before deleting the account",
                non_default_agent_ids.join(", ")
            ),
        );
    }
    let default_agent_was_bound = bindings
        .iter()
        .any(|binding| binding.agent_id == state.default_agent_id);
    if default_agent_was_bound {
        if let Err(error) = state
            .sdk
            .unbind_agent_provider_account(&state.default_agent_id, &account_id)
            .await
        {
            return sdk_error_response(error);
        }
    }

    match state
        .sdk
        .delete_auth_account_config(path, &account_id)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => {
            if default_agent_was_bound {
                if let Err(restore_error) = state
                    .sdk
                    .bind_agent_provider_account(&state.default_agent_id, &account_id)
                    .await
                {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "{error}; additionally failed to restore the default Agent binding: {restore_error}"
                        ),
                    );
                }
            }
            sdk_error_response(error)
        }
    }
}

fn oauth_provider_setup(
    service: &str,
    secret_backend: &str,
) -> Result<OAuthProviderSetup, &'static str> {
    let account_id = api_id("account");
    let credential_ref = format!(
        "MORPHZ_OAUTH_{}",
        account_id
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() {
                ch.to_ascii_uppercase()
            } else {
                '_'
            })
            .collect::<String>()
    );
    let setup = match service.trim() {
        "codex" | "codex-device" => OAuthProviderSetup {
            provider_id: "codex-subscription".to_string(),
            provider_adapter: "openai-codex".to_string(),
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://chatgpt.com/backend-api/codex".to_string(),
            account_id,
            auth_adapter: "codex-oauth".to_string(),
            login_adapter: Some(if service.trim() == "codex-device" {
                "codex-device-oauth".to_string()
            } else {
                "codex-oauth".to_string()
            }),
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Codex".to_string(),
        },
        "kimi" => OAuthProviderSetup {
            provider_id: "kimi-code".to_string(),
            provider_adapter: "kimi-code".to_string(),
            protocol: ModelProtocol::OpenaiChat,
            base_url: "https://api.kimi.com/coding/v1".to_string(),
            account_id,
            auth_adapter: "kimi-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Kimi".to_string(),
        },
        "claude" | "anthropic" => OAuthProviderSetup {
            provider_id: "claude-subscription".to_string(),
            provider_adapter: "claude-code".to_string(),
            protocol: ModelProtocol::AnthropicMessages,
            base_url: "https://api.anthropic.com/v1".to_string(),
            account_id,
            auth_adapter: "claude-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Claude".to_string(),
        },
        "antigravity" => OAuthProviderSetup {
            provider_id: "antigravity-subscription".to_string(),
            provider_adapter: "google-antigravity".to_string(),
            protocol: ModelProtocol::GeminiContent,
            base_url: crate::provider::ANTIGRAVITY_DAILY_BASE_URL.to_string(),
            account_id,
            auth_adapter: "antigravity-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "Antigravity".to_string(),
        },
        "xai" => OAuthProviderSetup {
            provider_id: "xai-subscription".to_string(),
            provider_adapter: "xai-subscription".to_string(),
            protocol: ModelProtocol::OpenaiResponses,
            base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
            account_id,
            auth_adapter: "xai-oauth".to_string(),
            login_adapter: None,
            credential_ref,
            secret_backend: Some(secret_backend.to_string()),
            account_label: "xAI".to_string(),
        },
        _ => return Err("this OAuth service is not integrated with Runtime"),
    };
    Ok(setup)
}

fn oauth_provider_setup_service_descriptors() -> Vec<OAuthProviderSetupServiceDescriptor> {
    vec![
        OAuthProviderSetupServiceDescriptor {
            id: "codex",
            auth_adapter: "codex-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "kimi",
            auth_adapter: "kimi-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "anthropic",
            auth_adapter: "claude-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "antigravity",
            auth_adapter: "antigravity-oauth",
        },
        OAuthProviderSetupServiceDescriptor {
            id: "xai",
            auth_adapter: "xai-oauth",
        },
    ]
}

async fn handle_oauth_provider_setup_services(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let registered = state
        .sdk
        .provider_oauth_adapter_descriptors()
        .into_iter()
        .map(|adapter| adapter.id)
        .collect::<HashSet<_>>();
    Json(OAuthProviderSetupServicesResponse {
        services: oauth_provider_setup_service_descriptors()
            .into_iter()
            .filter(|service| registered.contains(service.auth_adapter))
            .collect(),
    })
    .into_response()
}

async fn handle_start_oauth_provider_setup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<StartOAuthProviderSetupRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path",
        );
    };
    // New OAuth accounts follow this Runtime's configured credential authority.
    // A hosted Runtime has no local env-file backend; choosing one here would
    // consume a provider's one-time code before credential storage can fail.
    // Existing accounts retain their explicit backend and are not migrated.
    let setup = match oauth_provider_setup(&request.service, state.sdk.secret_backend_id()) {
        Ok(setup) => setup,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    match state.sdk.setup_oauth_provider_account(path, setup).await {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

/// Public OAuth redirect endpoint for web-client credentials registered to the
/// Runtime's public URL. It intentionally does not require the Dashboard bearer
/// token: the short-lived, unguessable state is the callback capability, and
/// unknown/expired states are rejected before any payload is retained.
async fn handle_provider_oauth_callback(Query(query): Query<OAuthCallbackQuery>) -> Response {
    let error = query
        .error_description
        .filter(|value| !value.trim().is_empty())
        .or_else(|| query.error.filter(|value| !value.trim().is_empty()));
    let success = error.is_none()
        && query
            .code
            .as_deref()
            .is_some_and(|code| !code.trim().is_empty());
    let submitted = submit_oauth_callback(&query.state, query.code, error);
    let (status, title, detail) = match submitted {
        Ok(()) if success => (
            StatusCode::OK,
            "Morphz login complete",
            "The credential was delivered securely to Runtime. You may close this page.",
        ),
        Ok(()) => (
            StatusCode::BAD_REQUEST,
            "Morphz login failed",
            "The authorization service returned an error. Return to the Dashboard for details.",
        ),
        Err(_) => (
            StatusCode::BAD_REQUEST,
            "Morphz login expired",
            "This authorization request does not exist or has expired. Return to the Dashboard and log in again.",
        ),
    };
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title><style>body{{font:16px system-ui;margin:10vh auto;max-width:34rem;padding:2rem;color:#20222a}}h1{{font-size:1.5rem}}</style><h1>{title}</h1><p>{detail}</p>"
    );
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .expect("OAuth callback response must be valid")
}

/// Authenticated remote-browser handoff. Unlike the account-specific
/// continuation endpoint, this resolves the original in-memory login context
/// from the callback's own state. A page refresh or a newer dialog therefore
/// cannot route a valid authorization code to the wrong PKCE verifier.
async fn handle_submit_provider_oauth_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SubmitOAuthCallbackRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let (_, callback_state) = match parse_authorization_response(&request.redirect_url) {
        Ok(callback) => callback,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    let login_id = match oauth_callback_login_id(&callback_state) {
        Ok(login_id) => login_id,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    match state
        .sdk
        .continue_provider_oauth_login(
            &login_id,
            OAuthLoginCompletion::AuthorizationResponse {
                response: request.redirect_url,
            },
        )
        .await
    {
        Ok(progress) => {
            if let OAuthLoginProgress::Complete { account } = &progress {
                if let Err(error) = bind_dashboard_default_agent_provider_account(
                    state.as_ref(),
                    &account.account_id,
                )
                .await
                {
                    return sdk_error_response(error);
                }
            }
            Json(SubmitOAuthCallbackResponse { login_id, progress }).into_response()
        }
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

async fn handle_start_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.start_provider_oauth_login(&account_id).await {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

async fn handle_start_provider_oauth_login_using(
    State(state): State<Arc<AppState>>,
    Path((account_id, adapter_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .start_provider_oauth_login_using(&account_id, &adapter_id)
        .await
    {
        Ok(challenge) => (StatusCode::CREATED, Json(challenge)).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

async fn handle_continue_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(login_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(completion): Json<OAuthLoginCompletion>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .continue_provider_oauth_login(&login_id, completion)
        .await
    {
        Ok(progress) => {
            if let OAuthLoginProgress::Complete { account } = &progress {
                if let Err(error) = bind_dashboard_default_agent_provider_account(
                    state.as_ref(),
                    &account.account_id,
                )
                .await
                {
                    return sdk_error_response(error);
                }
            }
            Json(progress).into_response()
        }
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

async fn handle_cancel_provider_oauth_login(
    State(state): State<Arc<AppState>>,
    Path(login_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.cancel_provider_oauth_login(&login_id) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.message),
    }
}

async fn handle_logout_provider_oauth_account(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.logout_provider_oauth_account(&account_id).await {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

async fn handle_search_recall(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RecallSearchHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let query_text = query.query.unwrap_or_default();
    if query_text.trim().is_empty() && query.start_time.is_none() && query.end_time.is_none() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "query or time range must not be empty",
        );
    }
    match state
        .runtime
        .search_recall(RecallSearchRequest {
            context_id,
            query: query_text,
            start_time: query.start_time,
            end_time: query.end_time,
            limit: query.limit.unwrap_or(20).clamp(1, 100),
            cursor: query.cursor,
            view_manifest: None,
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Search the human-facing transcript rather than the complete Event History.
///
/// Recall remains the lexical candidate engine, but this read model only
/// admits persisted messages which can actually be opened in Dialogue. Frame,
/// transaction, diagnostic, raw tool and scheduler Events never leak into the
/// result set.
async fn handle_search_dialogue_history(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<DialogueHistorySearchHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let scope_principal = match query.principal_id.as_deref() {
        Some(principal_id) => {
            if let Err(error) = validate_principal_id(principal_id) {
                return error_response(StatusCode::BAD_REQUEST, error);
            }
            Some(principal_id.to_string())
        }
        None => None,
    };
    let query_text = query.query.trim();
    if query_text.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "query must not be empty");
    }
    let limit = query.limit.unwrap_or(30).clamp(1, 100);
    // A one-row scoped existence proof avoids searching a forbidden Context.
    let scope = state
        .runtime
        .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
            kind: crate::memory::RuntimeDirectoryKind::Sessions,
            principal_id: scope_principal.clone(),
            context_id: Some(context_id.clone()),
            include_archived: true,
            limit: 1,
            ..Default::default()
        })
        .await;
    match scope {
        Ok(page) if page.sessions.is_empty() => {
            return Json(json!({"context_id":context_id,"query":query_text,"matches":[]}))
                .into_response()
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        _ => {}
    }

    // Fetch more lexical candidates than the UI limit because Frame and
    // control-plane documents are intentionally removed below.
    let candidate_limit = limit.saturating_mul(8).clamp(limit, 500);
    let recall = match state
        .runtime
        .search_recall(RecallSearchRequest {
            context_id: context_id.clone(),
            query: query_text.to_string(),
            start_time: None,
            end_time: None,
            limit: candidate_limit,
            cursor: None,
            view_manifest: None,
        })
        .await
    {
        Ok(page) => page,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let event_hits = recall
        .matches
        .into_iter()
        .filter(|hit| hit.document_kind == crate::memory::RecallDocumentKind::Event)
        .collect::<Vec<_>>();
    if event_hits.is_empty() {
        return Json(json!({
            "context_id": context_id,
            "query": query_text,
            "matches": [],
        }))
        .into_response();
    }
    let event_ids = event_hits
        .iter()
        .map(|hit| hit.document_id.clone())
        .collect::<Vec<_>>();
    let candidate_sessions = match state
        .runtime
        .event_session_points(&context_id, &event_ids)
        .await
    {
        Ok(ids) => ids,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut visible_session_ids = HashSet::new();
    for ids in candidate_sessions.chunks(50) {
        let page = state
            .runtime
            .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                kind: crate::memory::RuntimeDirectoryKind::Sessions,
                principal_id: scope_principal.clone(),
                context_id: Some(context_id.clone()),
                ids: Some(ids.to_vec()),
                include_archived: true,
                limit: 50,
                ..Default::default()
            })
            .await;
        match page {
            Ok(page) => {
                visible_session_ids.extend(page.sessions.into_iter().map(|session| session.id))
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        }
    }
    if visible_session_ids.is_empty() {
        return Json(json!({"context_id":context_id,"query":query_text,"matches":[]}))
            .into_response();
    }
    let events = match state
        .runtime
        .query_events(QueryFilter {
            context_id: Some(context_id.clone()),
            session_ids: visible_session_ids.iter().cloned().collect(),
            event_ids,
            top_k: Some(event_hits.len()),
            ..QueryFilter::default()
        })
        .await
    {
        Ok(events) => events,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let events_by_id = events
        .into_iter()
        .filter(|event| {
            let event_session_id = event
                .payload
                .get("session_id")
                .and_then(|value| value.as_str());
            matches!(
                event.topic.as_str(),
                "chat/user_message"
                    | "chat/steering"
                    | "chat/reply"
                    | "chat/outbound_message"
                    | "chat/session_signal"
            ) && event_session_id.is_some_and(|session_id| visible_session_ids.contains(session_id))
        })
        .map(|event| (event.id.clone(), event))
        .collect::<HashMap<_, _>>();
    let matches = event_hits
        .into_iter()
        .filter_map(|hit| {
            let event = events_by_id.get(&hit.document_id)?;
            let kind = match event.topic.as_str() {
                "chat/user_message" | "chat/steering" => "user",
                "chat/session_signal" => "coordination",
                "chat/reply" | "chat/outbound_message"
                    if event
                        .payload
                        .get("delivery_kind")
                        .and_then(|value| value.as_str())
                        == Some("thread_delivery")
                        || event
                            .payload
                            .get("thread_kind")
                            .and_then(|value| value.as_str())
                            .is_some_and(|kind| kind != "dialogue_turn")
                        || event.payload.get("objective_id").is_some() =>
                {
                    "execution_result"
                }
                _ => "agent",
            };
            Some(json!({
                "event_id": event.id,
                "sequence": event.sequence,
                "session_id": event.payload.get("session_id"),
                "topic": event.topic,
                "timestamp": event.timestamp,
                "actor": event.actor,
                "kind": kind,
                "score": hit.score,
                "retired": hit.retired,
                "preview": hit.preview,
            }))
        })
        .take(limit)
        .collect::<Vec<_>>();
    Json(json!({
        "context_id": context_id,
        "query": query_text,
        "matches": matches,
    }))
    .into_response()
}

async fn handle_recall_frame(
    State(state): State<Arc<AppState>>,
    Path((context_id, frame_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<FrameRecallHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .runtime
        .recall_frame(FrameRecallRequest {
            context_id,
            frame_id,
            depth: query.depth.unwrap_or(0),
            direction: query.direction.unwrap_or_default(),
            include_bodies: query.include_bodies.unwrap_or(true),
            include_events: query.include_events.unwrap_or(false),
            max_nodes: query.max_nodes.unwrap_or(32),
            cursor: query.cursor.filter(|cursor| !cursor.trim().is_empty()),
            view_manifest: None,
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

async fn handle_inspect_recall_index(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.inspect_recall_index(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_rebuild_recall_index(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.rebuild_recall_index(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_mutate_frame_lifecycle(
    State(state): State<Arc<AppState>>,
    Path((context_id, frame_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateFrameLifecycleRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let action = request.action.as_str();
    let Some(session) = (match state.runtime.get_session(&request.session_id).await {
        Ok(session) => session,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }) else {
        return error_response(StatusCode::NOT_FOUND, "Session does not exist");
    };
    if session.context_id != context_id {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Session does not belong to the target Context",
        );
    }
    let reason = request
        .reason
        .unwrap_or_else(|| format!("Dashboard requested Frame action {action}"));
    let transaction = format!(
        "(context-tx (base-version {}) (reason {}) ({} {}))",
        request.expected_version,
        crate::sexpr::SExpr::Atom(reason),
        action,
        crate::sexpr::SExpr::Atom(frame_id)
    );
    match state
        .runtime
        .apply_context_transaction(&context_id, &request.session_id, &transaction)
        .await
    {
        Ok(commit) => Json(commit).into_response(),
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}

async fn handle_get_response_annotations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    Json(json!({"mode": state.runtime.default_response_annotations()})).into_response()
}

async fn handle_update_response_annotations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateResponseAnnotationsRequest>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let Some(path) = state.core_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Cannot persist response annotations: Runtime core configuration path unavailable",
        );
    };
    match state.runtime.set_default_response_annotations(request.mode,request.expected_mode,path) {
        Ok(true) => Json(json!({"mode": state.runtime.default_response_annotations(),"scope":"new_executions","persistent":true})).into_response(),
        Ok(false) => error_response(StatusCode::CONFLICT,"Response annotation setting changed; reload before saving"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR,error.to_string()),
    }
}

async fn handle_get_inference(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let options = match state.runtime.inference_model_options().await {
        Ok(options) => options,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to read the discovered and enabled model catalog: {error}"),
            )
        }
    };
    Json(json!({
        "model": state.runtime.model(),
        "models": options.iter().map(|option| option.id.clone()).collect::<Vec<_>>(),
        "model_options": options,
        "reasoning_effort": state.runtime.effective_reasoning_effort().map(ReasoningEffort::as_str),
        "prompt_token_limit": state.runtime.model_context_capacity().prompt_token_limit,
        "initial_session_evaluation": true,
    }))
    .into_response()
}

async fn handle_update_inference(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateInferenceRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let current_model = state.runtime.model();
    let model = request.model.as_deref().unwrap_or(&current_model).trim();
    let model_options = match state.runtime.inference_model_options().await {
        Ok(options) => options,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to read the discovered and enabled model catalog: {error}"),
            )
        }
    };
    if request.model.is_some() && !model_options.iter().any(|option| option.id == model) {
        return error_response(
            StatusCode::BAD_REQUEST,
            format!("model '{model}' is not in the discovered and enabled model catalog; runtime switch rejected"),
        );
    }
    let effort = match request.reasoning_effort.as_deref().map(str::trim) {
        None => state.runtime.reasoning_effort(),
        Some(value) if value.is_empty() || value.eq_ignore_ascii_case("default") => None,
        Some(value) => match ReasoningEffort::parse(value) {
            Some(effort) => Some(effort),
            None => return error_response(
                StatusCode::BAD_REQUEST,
                "reasoning_effort supports only default, none, low, medium, high, xhigh, or max",
            ),
        },
    };
    if let Some(effort) = effort {
        if let Some(option) = model_options.iter().find(|option| option.id == model) {
            if option
                .supported_reasoning_efforts
                .as_ref()
                .map_or(effort == ReasoningEffort::XHigh, |supported| {
                    !supported.iter().any(|level| level == effort.as_str())
                })
            {
                let supported = option
                    .supported_reasoning_efforts
                    .as_ref()
                    .map(|levels| levels.join(", "))
                    .unwrap_or_default();
                let detail = if supported.is_empty() {
                    "this model does not provide reasoning effort selection".to_string()
                } else {
                    format!("this model supports only: {supported}")
                };
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "model '{model}' does not support reasoning effort '{}'; {detail}",
                        effort.as_str()
                    ),
                );
            }
        }
    }
    let prompt_token_limit = match request.prompt_token_limit {
        Some(0) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "prompt_token_limit must be greater than 0",
            )
        }
        Some(value) => match usize::try_from(value) {
            Ok(value) => Some(value),
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "prompt_token_limit exceeds the current platform integer range",
                )
            }
        },
        None => None,
    };
    let Some(managed_config_path) = state.managed_config_path.as_deref() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot determine Morphz managed configuration path; reasoning settings were not changed",
        );
    };
    if let Err(error) = save_managed_inference_at(
        managed_config_path,
        state.runtime.config().llm.provider.as_deref(),
        model,
        effort,
        prompt_token_limit,
    ) {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error);
    }
    if model != current_model {
        if let Err(error) = state.runtime.set_model(model).await {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
    }
    if let Some(limit) = prompt_token_limit {
        if let Err(error) = state
            .runtime
            .set_model_prompt_token_limit(model, limit)
            .await
        {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
    }
    if let Err(error) = state.runtime.set_reasoning_effort(effort).await {
        return error_response(StatusCode::NOT_IMPLEMENTED, error.to_string());
    }
    Json(json!({
        "model": state.runtime.model(),
        "models": model_options.iter().map(|option| option.id.clone()).collect::<Vec<_>>(),
        "model_options": model_options,
        "reasoning_effort": state.runtime.effective_reasoning_effort().map(ReasoningEffort::as_str),
        "prompt_token_limit": state.runtime.model_context_capacity().prompt_token_limit,
        "scope": "subsequent_requests",
        "persistent": true,
    }))
    .into_response()
}

async fn handle_session_pending_approvals(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Query(query): Query<crate::memory::ApprovalPageRequest>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_pending_approvals_page(&principal.principal_id, &session_id, &query)
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_session_approval(
    State(state): State<Arc<AppState>>,
    Path((session_id, approval_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_approval(&principal.principal_id, &session_id, &approval_id)
        .await
    {
        Ok(approval) => Json(approval).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_session_approval_decision(
    State(state): State<Arc<AppState>>,
    Path((session_id, approval_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<crate::runtime::SessionApprovalCommand>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .decide_session_approval(&principal, &session_id, &approval_id, command)
        .await
    {
        Ok(approval) => Json(approval).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

#[derive(Default, serde::Deserialize)]
struct PendingApprovalQuery {
    context_id: Option<String>,
    session_id: Option<String>,
    thread_id: Option<String>,
    root_ids: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
}
async fn handle_list_approvals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PendingApprovalQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.session_id.is_none() && (query.thread_id.is_some() || query.root_ids.is_some()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Approval Thread or roots require their Session",
        );
    }
    if let Some(session_id) = query.session_id {
        let Some(context_id) = query.context_id else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Approval Session requires its Context",
            );
        };
        let root_ids = match query
            .root_ids
            .map(|raw| serde_json::from_str::<Vec<String>>(&raw))
            .transpose()
        {
            Ok(ids) => ids.unwrap_or_default(),
            Err(_) => return error_response(StatusCode::BAD_REQUEST, "Invalid Approval roots"),
        };
        let scope = crate::memory::approval_page::ExecutionApprovalScope {
            context_id,
            session_id,
            thread_id: query.thread_id,
            root_ids,
        };
        if let Err(error) = scope.cursor(query.cursor.as_deref()) {
            return error_response(StatusCode::BAD_REQUEST, error.to_string());
        }
        return match state
            .runtime
            .execution_pending_approvals_page(
                &scope,
                query.cursor.as_deref(),
                query.limit.unwrap_or(50),
            )
            .await
        {
            Ok(page) => Json(json!(page)).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    if let Err(error) = crate::memory::approval_page::key(query.cursor.as_deref()) {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state
        .runtime
        .pending_approvals_page(query.cursor.as_deref(), query.limit.unwrap_or(50))
        .await
    {
        Ok(page) => Json(json!(page)).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}
async fn handle_get_pending_approval(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_pending_approval(&id).await {
        Ok(Some(approval)) => Json(json!(approval)).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Approval is no longer pending"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_decide_approval(
    State(state): State<Arc<AppState>>,
    Path(approval_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<DecideApprovalRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let rationale = request
        .rationale
        .unwrap_or_else(|| "the user decided through the Morphz approval channel".to_string());
    let reusable_scope = match request.decision {
        crate::runtime::SessionApprovalChoice::AllowThread => {
            Some(crate::memory::CapabilityLeaseScope::Thread)
        }
        crate::runtime::SessionApprovalChoice::AllowObjective => {
            Some(crate::memory::CapabilityLeaseScope::Objective)
        }
        crate::runtime::SessionApprovalChoice::AllowSession => {
            Some(crate::memory::CapabilityLeaseScope::Session)
        }
        crate::runtime::SessionApprovalChoice::AllowOnce
        | crate::runtime::SessionApprovalChoice::Deny => None,
    };
    if let Some(scope) = reusable_scope {
        return match state
            .runtime
            .allow_approval_capability_scope(&approval_id, scope, rationale)
            .await
        {
            Ok(()) => Json(json!({
                "approval_id": approval_id,
                "accepted": true,
                "scope": scope.as_str(),
            }))
            .into_response(),
            Err(error) => error_response(StatusCode::CONFLICT, error),
        };
    }
    let decision = match request.decision {
        crate::runtime::SessionApprovalChoice::AllowOnce => ApprovalDecision::AllowOnce {
            rationale,
            risk_tags: vec!["human-approved".to_string()],
        },
        crate::runtime::SessionApprovalChoice::Deny => ApprovalDecision::Deny {
            rationale,
            risk_tags: vec!["human-denied".to_string()],
        },
        _ => unreachable!("reusable scopes handled above"),
    };
    match state.runtime.decide_approval(&approval_id, decision).await {
        Ok(()) => Json(json!({ "approval_id": approval_id, "accepted": true })).into_response(),
        Err(error) => error_response(StatusCode::NOT_FOUND, error),
    }
}

fn api_id(prefix: &str) -> String {
    let counter = API_ID_COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
    format!(
        "{}_{}_{}",
        prefix,
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        counter
    )
}

fn validate_identifier(kind: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{kind} length must be 1..=128"));
    }
    if !value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
    {
        return Err(format!(
            "{kind} may contain only ASCII letters, digits, dots, hyphens, underscores, or colons"
        ));
    }
    Ok(())
}

/// Validates an externally asserted Principal identifier.
///
/// A Principal ID is an opaque identifier owned by an Identity Provider, not
/// a Morphz resource name. Provider-native values such as an email address,
/// an IM address (`user@im.wechat`) or a namespaced subject must therefore not
/// be forced through the narrow Session/Context identifier grammar.
fn validate_principal_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 512 {
        return Err("principal_id length must be 1..=512 bytes".to_string());
    }
    if value.trim() != value {
        return Err("principal_id must not contain leading or trailing whitespace".to_string());
    }
    if value.chars().any(|ch| ch.is_control()) {
        return Err("principal_id must not contain control characters".to_string());
    }
    Ok(())
}

fn error_response(status: StatusCode, message: impl Into<String>) -> axum::response::Response {
    let message = message.into();
    let (code, public_message) = if status == StatusCode::INTERNAL_SERVER_ERROR {
        tracing::error!(
            event_code = "web.api.internal_error",
            error = %message,
            "HTTP API request failed with an internal error"
        );
        (
            "internal",
            "The server could not complete the request".to_string(),
        )
    } else {
        (http_error_code(status), message)
    };
    (
        status,
        Json(ApiErrorEnvelope {
            error: ApiErrorDetail {
                code: code.to_string(),
                message: public_message,
            },
        }),
    )
        .into_response()
}

fn http_error_code(status: StatusCode) -> &'static str {
    match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => "invalid_argument",
        StatusCode::UNAUTHORIZED => "unauthorized",
        StatusCode::FORBIDDEN => "forbidden",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::CONFLICT => "conflict",
        StatusCode::PAYLOAD_TOO_LARGE | StatusCode::TOO_MANY_REQUESTS => "resource_exhausted",
        StatusCode::RANGE_NOT_SATISFIABLE => "invalid_argument",
        StatusCode::SERVICE_UNAVAILABLE => "unavailable",
        StatusCode::GATEWAY_TIMEOUT => "deadline_exceeded",
        _ if status.is_server_error() => "internal",
        _ => "request_failed",
    }
}

fn unauthorized_response() -> axum::response::Response {
    error_response(StatusCode::UNAUTHORIZED, "Authentication is required")
}

fn sdk_error_response(error: SdkError) -> axum::response::Response {
    let status = match error.code {
        SdkErrorCode::InvalidArgument => StatusCode::BAD_REQUEST,
        SdkErrorCode::ResourceExhausted => StatusCode::PAYLOAD_TOO_LARGE,
        SdkErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
        SdkErrorCode::Forbidden => StatusCode::FORBIDDEN,
        SdkErrorCode::NotFound => StatusCode::NOT_FOUND,
        SdkErrorCode::Conflict => StatusCode::CONFLICT,
        SdkErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        SdkErrorCode::CredentialMissing => StatusCode::FAILED_DEPENDENCY,
        SdkErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let message = if error.code == SdkErrorCode::Internal {
        tracing::error!(
            event_code = "web.api.sdk_internal_error",
            error = %error.message,
            "SDK request failed with an internal error"
        );
        "The server could not complete the request".to_string()
    } else {
        error.message
    };
    (
        status,
        Json(json!({
            "error": {
                "code": error.code.as_str(),
                "message": message,
            }
        })),
    )
        .into_response()
}

fn request_principal(
    state: &AppState,
    headers: &HeaderMap,
    query_principal_id: Option<&str>,
) -> Result<PrincipalAssertion, SdkError> {
    // Dashboard/operator authentication is independent from the trusted
    // gateway. The operator surface uses the Runtime's administrative default
    // identity unless it deliberately goes through a principal-scoped API.
    if is_operator_authorized(state, headers) {
        return Ok(state.sdk.default_principal());
    }
    if state.identity.mode == ServerIdentityMode::Default {
        return Ok(state.sdk.default_principal());
    }
    let header_principal_id = headers
        .get("x-morphz-principal")
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal Header is not valid UTF-8",
            )
        })?;
    if let (Some(header), Some(query)) = (header_principal_id, query_principal_id) {
        if header != query {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal in Header and Query does not match",
            ));
        }
    }
    let principal_id = header_principal_id.or(query_principal_id).ok_or_else(|| {
        SdkError::new(
            SdkErrorCode::Unauthorized,
            "trusted-gateway request is missing the current Principal",
        )
    })?;
    validate_principal_id(principal_id)
        .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
    let display_name = headers
        .get("x-morphz-principal-name")
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| {
            SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Principal Name Header is not valid UTF-8",
            )
        })?
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(200).collect::<String>());
    Ok(PrincipalAssertion {
        principal_id: principal_id.to_string(),
        provider_id: state.identity.provider_id.clone(),
        assurance: "trusted-gateway".to_string(),
        display_name,
    })
}

/// Resolve the authority used by a read-only Session API.
///
/// Operator authentication may select another Principal as an observation
/// scope, but that scope is never reused by message delivery or other writes.
/// Trusted-gateway callers continue to be bound to their asserted identity.
fn request_read_principal(
    state: &AppState,
    headers: &HeaderMap,
    query_principal_id: Option<&str>,
) -> Result<PrincipalAssertion, SdkError> {
    if is_operator_authorized(state, headers) {
        if let Some(principal_id) = query_principal_id {
            validate_principal_id(principal_id)
                .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
            return Ok(PrincipalAssertion {
                principal_id: principal_id.to_string(),
                provider_id: "operator-directory".to_string(),
                assurance: "operator-read".to_string(),
                display_name: None,
            });
        }
    }
    request_principal(state, headers, query_principal_id)
}

/// Administrative reads use Operator authority, not a fabricated participant.
/// An explicit Principal observation scope still narrows access to that identity.
/// This helper must only be used by read-only Session endpoints.
async fn authorize_session_read(
    state: &AppState,
    headers: &HeaderMap,
    principal_id: Option<&str>,
    session_id: &str,
) -> Result<crate::memory::SessionRecord, SdkError> {
    if is_operator_authorized(state, headers) && principal_id.is_none() {
        return state
            .runtime
            .get_session(session_id)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Internal, error.to_string()))?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Session '{session_id}' does not exist"),
                )
            });
    }
    let principal = request_read_principal(state, headers, principal_id)?;
    state
        .sdk
        .get_session(&principal.principal_id, session_id)
        .await
}

async fn authorize_objective_request(
    state: &AppState,
    headers: &HeaderMap,
    objective_id: &str,
) -> Result<ObjectiveRecord, Response> {
    // A Principal assertion is supplied by an authenticated ingress. Checking
    // participation alone must not let a bare identity header read a Goal.
    if !is_authorized(state, headers) {
        return Err(unauthorized_response());
    }
    let operator = is_operator_authorized(state, headers);
    let principal = if operator {
        None
    } else {
        Some(request_principal(state, headers, None).map_err(sdk_error_response)?)
    };
    let route = state
        .runtime
        .get_objective_preview(objective_id)
        .await
        .map_err(|error| error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(|| error_response(StatusCode::NOT_FOUND, "Objective does not exist"))?;
    if let Some(principal) = &principal {
        state
            .sdk
            .get_session(&principal.principal_id, &route.coordinator_session_id)
            .await
            .map_err(sdk_error_response)?;
    }
    let objective = state
        .runtime
        .get_objective(objective_id)
        .await
        .map_err(|error| error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(|| error_response(StatusCode::NOT_FOUND, "Objective does not exist"))?;
    if objective.context_id != route.context_id
        || objective.coordinator_session_id != route.coordinator_session_id
    {
        return Err(error_response(
            StatusCode::CONFLICT,
            "Objective scope changed",
        ));
    }
    if let Some(principal) = &principal {
        state
            .sdk
            .get_session(&principal.principal_id, &objective.coordinator_session_id)
            .await
            .map_err(sdk_error_response)?;
    }
    Ok(objective)
}

fn bounded_title(value: Option<String>, fallback: &str) -> String {
    value
        .unwrap_or_else(|| fallback.to_string())
        .trim()
        .chars()
        .take(200)
        .collect()
}

struct ResolvedMount {
    agent_id: String,
    context_id: String,
    mount_kind: SessionMountKind,
}

async fn resolve_context_mount(
    state: &AppState,
    requested_agent_id: Option<String>,
    mount: Option<ContextMountRequest>,
) -> Result<ResolvedMount, (StatusCode, String)> {
    let agent_was_explicit = requested_agent_id.is_some();
    let requested_agent_id = requested_agent_id.unwrap_or_else(|| state.default_agent_id.clone());
    if let Err(error) = validate_identifier("agent_id", &requested_agent_id) {
        return Err((StatusCode::BAD_REQUEST, error));
    }
    match mount {
        None | Some(ContextMountRequest::ExistingContext { .. }) => {
            let context_id = match mount {
                Some(ContextMountRequest::ExistingContext { context_id }) => context_id,
                _ => state.default_context_id.clone(),
            };
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            let context = state
                .runtime
                .get_context(&context_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!("mounted Context '{}' does not exist", context_id),
                    )
                })?;
            if agent_was_explicit && requested_agent_id != context.agent_id {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "requested Agent '{}' does not match Context owner Agent '{}'",
                        requested_agent_id, context.agent_id
                    ),
                ));
            }
            Ok(ResolvedMount {
                agent_id: context.agent_id,
                context_id,
                mount_kind: SessionMountKind::ExistingContext,
            })
        }
        Some(ContextMountRequest::NewBlankContext {
            context_id,
            context_title,
        }) => {
            let agent = state
                .runtime
                .get_agent(&requested_agent_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!(
                            "Agent '{}' does not exist; call create_agent first",
                            requested_agent_id
                        ),
                    )
                })?;
            let context_id = context_id.unwrap_or_else(|| api_id("context"));
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            state
                .runtime
                .create_context(NewCognitiveContext {
                    id: context_id.clone(),
                    agent_id: agent.id.clone(),
                    title: bounded_title(context_title, "New Blank Context"),
                })
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            Ok(ResolvedMount {
                agent_id: agent.id,
                context_id,
                mount_kind: SessionMountKind::NewBlankContext,
            })
        }
        Some(ContextMountRequest::NewContextFromMind {
            source_context_id,
            source_version,
            context_id,
            context_title,
        }) => {
            let source = state
                .runtime
                .get_context(&source_context_id)
                .await
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        format!("source Context '{}' does not exist", source_context_id),
                    )
                })?;
            if agent_was_explicit && requested_agent_id != source.agent_id {
                return Err((
                    StatusCode::CONFLICT,
                    format!(
                        "requested Agent '{}' does not match source Context owner Agent '{}'",
                        requested_agent_id, source.agent_id
                    ),
                ));
            }
            if let Some(expected_version) = source_version {
                let actual_version = state
                    .runtime
                    .mind_version(&source_context_id)
                    .await
                    .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
                if expected_version != actual_version {
                    return Err((
                        StatusCode::CONFLICT,
                        format!(
                            "source Context version conflict: requested {}, current {}",
                            expected_version, actual_version
                        ),
                    ));
                }
            }
            let context_id = context_id.unwrap_or_else(|| api_id("context"));
            if let Err(error) = validate_identifier("context_id", &context_id) {
                return Err((StatusCode::BAD_REQUEST, error));
            }
            state
                .runtime
                .create_context(NewCognitiveContext {
                    id: context_id.clone(),
                    agent_id: source.agent_id.clone(),
                    title: bounded_title(context_title, "Independent Cognitive Context"),
                })
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            let _seed = state
                .runtime
                .seed_context_from_mind(&source_context_id, source_version, &context_id)
                .await
                .map_err(|error| (StatusCode::CONFLICT, error.to_string()))?;
            Ok(ResolvedMount {
                agent_id: source.agent_id,
                context_id,
                mount_kind: SessionMountKind::NewContextFromMind,
            })
        }
    }
}

async fn runtime_directory_response(
    state: &AppState,
    query: SessionListQuery,
    kind: crate::memory::RuntimeDirectoryKind,
    principal_id: Option<String>,
) -> Response {
    let ids = match query.ids.as_deref() {
        Some(value) if value.len() <= 27000 => match serde_json::from_str::<Vec<String>>(value) {
            Ok(ids) => Some(ids),
            Err(_) => {
                return error_response(StatusCode::BAD_REQUEST, "invalid metadata point selection")
            }
        },
        Some(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "metadata point selection too large",
            )
        }
        None => None,
    };
    let request = crate::memory::RuntimeDirectoryQuery {
        kind,
        principal_id: principal_id.clone(),
        include_archived: query.include_archived,
        identity_order: false,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50).clamp(1, 200),
        context_id: query.context_id,
        agent_id: query.agent_id,
        ids,
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_runtime_directory_page(request).await {
        Ok(page) => {
            let mut value = serde_json::to_value(page).expect("directory page is serializable");
            if let Some(principal_id) = principal_id {
                value["principal_id"] = json!(principal_id);
            }
            Json(value).into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_list_agents(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Agents,
        None,
    )
    .await
}

#[derive(Default, Debug, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CustomQuery {
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    /// Optional immutable authoring revision; absence reads the current head.
    pub(crate) revision: Option<u64>,
    pub(crate) principal_scope: Option<String>,
}

fn custom_operator_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/admin/agents/:agent_id/custom",
            get(handle_list_custom),
        )
        .route(
            "/api/admin/agents/:agent_id/custom/:namespace",
            get(handle_get_custom).put(handle_put_custom),
        )
        .route(
            "/api/admin/threads/:thread_id/custom",
            get(handle_thread_custom),
        )
}

async fn handle_list_custom(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .list_custom_as_operator(
            &agent_id,
            query.principal_scope.as_deref(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(32),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_ensure_self_principal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    body: axum::body::Bytes,
) -> axum::response::Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if !body.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Self identity is authenticated by the ingress, not a request body",
        );
    }
    let principal = if is_operator_authorized(&state, &headers) {
        state.sdk.default_principal()
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => principal,
            Err(error) => return sdk_error_response(error),
        }
    };
    match state.sdk.ensure_authenticated_principal(principal).await {
        Ok(principal) => Json(EnsureSelfPrincipalResponse {
            principal_id: principal.id,
        })
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_custom(
    State(state): State<Arc<AppState>>,
    Path((agent_id, namespace)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let key = crate::context::CustomKey {
        agent_id,
        namespace,
        principal_scope: query.principal_scope,
    };
    let result = match query.revision {
        Some(revision) => {
            state
                .sdk
                .get_custom_revision_as_operator(&key, revision)
                .await
        }
        None => state.sdk.get_custom_as_operator(&key).await,
    };
    match result {
        Ok(Some(record)) => Json(record).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Custom entry does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_put_custom(
    State(state): State<Arc<AppState>>,
    Path((agent_id, namespace)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<CustomQuery>,
    Json(command): Json<crate::context::PutCustomCommand>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if command.key.agent_id != agent_id
        || command.key.namespace != namespace
        || command.key.principal_scope != query.principal_scope
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Custom route/query must match command key",
        );
    }
    // The credential grants Runtime operator authority; request text does not
    // nominate an actor. Private principal_scope is a target, never auth proof.
    match state
        .sdk
        .put_custom_as_operator(command, "http-operator")
        .await
    {
        Ok(mutation) => {
            let status = match &mutation {
                crate::context::CustomMutation::Committed { .. } => StatusCode::OK,
                crate::context::CustomMutation::Conflict { .. } => StatusCode::CONFLICT,
                crate::context::CustomMutation::NotFound => StatusCode::NOT_FOUND,
            };
            (status, Json(mutation)).into_response()
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_thread_custom(
    State(state): State<Arc<AppState>>,
    Path(thread_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> axum::response::Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.get_thread_custom_as_operator(&thread_id).await {
        Ok(Some(manifest)) => Json(manifest).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Thread Custom has not been bound"),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_agent_provider_bindings(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.agent_provider_bindings(&agent_id).await {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_set_agent_provider_policy(
    State(state): State<Arc<AppState>>,
    Path(agent_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<PutAgentProviderPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .set_agent_provider_policy(
            &agent_id,
            request.mode,
            &request.accounts,
            request.expected_revision,
        )
        .await
    {
        Ok(policy) => Json(policy).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_bind_agent_provider_account(
    State(state): State<Arc<AppState>>,
    Path((agent_id, account_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .bind_agent_provider_account(&agent_id, &account_id)
        .await
    {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_unbind_agent_provider_account(
    State(state): State<Arc<AppState>>,
    Path((agent_id, account_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .unbind_agent_provider_account(&agent_id, &account_id)
        .await
    {
        Ok(bindings) => Json(bindings).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_create_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateAgentRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let agent_id = request.id.unwrap_or_else(|| api_id("agent"));
    let context_id = request.root_context_id.unwrap_or_else(|| api_id("context"));
    let session_id = request
        .initial_session_id
        .unwrap_or_else(|| api_id("session"));
    for (kind, id) in [
        ("agent_id", agent_id.as_str()),
        ("root_context_id", context_id.as_str()),
        ("initial_session_id", session_id.as_str()),
    ] {
        if let Err(error) = validate_identifier(kind, id) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
    }
    let bundle = match state
        .runtime
        .create_agent_bundle(
            NewAgent {
                id: agent_id.clone(),
                title: bounded_title(request.title, "New Agent"),
                root_context_id: context_id.clone(),
            },
            NewCognitiveContext {
                id: context_id.clone(),
                agent_id: agent_id.clone(),
                title: bounded_title(request.root_context_title, "Root Context"),
            },
            NewSession {
                id: session_id,
                agent_id,
                context_id,
                parent_session_id: None,
                title: bounded_title(request.initial_session_title, "Initial Session"),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
    {
        Ok(bundle) => bundle,
        Err(error) => return error_response(StatusCode::CONFLICT, error.to_string()),
    };
    if let Err(error) = state
        .sdk
        .bind_existing_session(principal, &bundle.initial_session.id)
        .await
    {
        return sdk_error_response(error);
    }
    (StatusCode::CREATED, Json(bundle)).into_response()
}

async fn handle_list_sessions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    // Operator read authority stays distinct from Principal participation.
    let principal_id = if is_operator_authorized(&state, &headers) {
        None
    } else {
        match request_principal(&state, &headers, None) {
            Ok(principal) => Some(principal.principal_id),
            Err(error) => return sdk_error_response(error),
        }
    };
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Sessions,
        principal_id,
    )
    .await
}

async fn handle_search_operator_principals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PrincipalDirectoryQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let query_text = query.query.trim();
    if query_text.chars().count() > 200 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Principal search term exceeds 200 characters",
        );
    }
    if query
        .cursor
        .as_deref()
        .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 512)
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid Principal cursor");
    }
    match state
        .runtime
        .search_principals(
            query_text,
            query.cursor.as_deref(),
            query.limit.unwrap_or(20).clamp(1, 100),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_list_operator_principal_sessions(
    State(state): State<Arc<AppState>>,
    Path(principal_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<OperatorPrincipalSessionsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = validate_principal_id(&principal_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    runtime_directory_response(
        &state,
        SessionListQuery {
            include_archived: query.include_archived,
            cursor: query.cursor,
            limit: query.limit,
            context_id: query.context_id,
            agent_id: query.agent_id,
            ids: query.ids,
        },
        crate::memory::RuntimeDirectoryKind::Sessions,
        Some(principal_id),
    )
    .await
}

async fn handle_list_contexts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SessionListQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    runtime_directory_response(
        &state,
        query,
        crate::memory::RuntimeDirectoryKind::Contexts,
        None,
    )
    .await
}

async fn handle_list_execution_targets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Targets,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_register_execution_target(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(registration): Json<ExecutionTargetRegistration>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .register_execution_target(&principal.principal_id, registration)
        .await
    {
        Ok(target) => (StatusCode::CREATED, Json(target)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_inspect_execution_target(
    State(state): State<Arc<AppState>>,
    Path(target_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_target(&principal.principal_id, &target_id)
        .await
    {
        Ok(target) => Json(target).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_mutate_execution_target(
    State(state): State<Arc<AppState>>,
    Path(target_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<MutateExecutionTargetRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .set_execution_target_status(
            &principal.principal_id,
            &target_id,
            request.expected_revision,
            request.status,
        )
        .await
    {
        Ok(target) => Json(target).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_authorize_execution_target(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<AuthorizeExecutionTargetCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .authorize_execution_target(&principal.principal_id, command)
        .await
    {
        Ok(authorization) => (StatusCode::CREATED, Json(authorization)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_execution_target_authorizations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<TargetAuthorizationQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .list_execution_target_authorizations(
            &principal.principal_id,
            query.target_id,
            query.active_only,
        )
        .await
    {
        Ok(authorizations) => Json(json!({ "authorizations": authorizations })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_revoke_execution_target_authorization(
    State(state): State<Arc<AppState>>,
    Path(authorization_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeTargetAuthorizationRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("revoked explicitly by the current Principal");
    match state
        .sdk
        .revoke_execution_target_authorization(
            &principal.principal_id,
            &authorization_id,
            request.expected_revision,
            reason,
        )
        .await
    {
        Ok(authorization) => Json(authorization).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_capability_leases(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Leases,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_revoke_capability_lease(
    State(state): State<Arc<AppState>>,
    Path(lease_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeCapabilityLeaseRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("revoked explicitly by the current Principal");
    match state
        .sdk
        .revoke_capability_lease(
            &principal.principal_id,
            &lease_id,
            request.expected_revision,
            reason,
        )
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_restrict_capability_lease(
    State(state): State<Arc<AppState>>,
    Path(lease_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RestrictCapabilityLeaseRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .restrict_capability_lease(
            &principal.principal_id,
            &lease_id,
            request.expected_revision,
            CapabilityLeaseRestriction {
                requested: request.requested,
                expires_at: request.expires_at,
            },
        )
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_create_node_pairing_code(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<CreateNodePairingCodeCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .create_node_pairing_code(&principal.principal_id, command)
        .await
    {
        Ok(pairing) => (StatusCode::CREATED, Json(pairing)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_pair_execution_node(
    State(state): State<Arc<AppState>>,
    Json(command): Json<PairExecutionNodeCommand>,
) -> impl IntoResponse {
    // The one-shot, short-lived pairing code is the authority for this route.
    // Requiring the Dashboard bearer token here would prevent a new device
    // from pairing before it owns a device credential.
    match state.sdk.pair_execution_node(command).await {
        Ok(paired) => (StatusCode::CREATED, Json(paired)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_create_execution_node_challenge(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
) -> impl IntoResponse {
    // A challenge has no authority by itself. Only a valid signature from the
    // paired device key can exchange it for a short-lived connection token.
    match state
        .sdk
        .create_execution_node_identity_challenge(&node_id)
        .await
    {
        Ok(challenge) => Json(challenge).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_connect_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    Json(command): Json<ConnectExecutionNodeCommand>,
) -> impl IntoResponse {
    match state.sdk.connect_execution_node(&node_id, command).await {
        Ok(connection) => Json(connection).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_rotate_execution_node_key(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<RotateExecutionNodeKeyCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .rotate_execution_node_key(&node_id, device_token, command)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_execution_nodes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<InventoryHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let request = crate::memory::RuntimeInventoryQuery {
        kind: crate::memory::RuntimeInventoryKind::Nodes,
        principal_id: principal.principal_id.clone(),
        context_id: None,
        thread_id: query.thread_id,
        target_id: query.target_id,
        active_only: query.active_only,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.read_operator_inventory_page(request).await {
        Ok(page) => Json(page).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_revoke_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<RevokeExecutionNodeRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .revoke_execution_node(&principal.principal_id, &node_id, request.expected_revision)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_heartbeat_execution_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<ExecutionNodeHeartbeatCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_execution_node(&node_id, device_token, command)
        .await
    {
        Ok(node) => Json(node).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_claim_edge_command(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EdgeClaimQuery>,
    #[cfg(feature = "remote-store")] permit: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::RequestPermit>>,
    >,
    Json(command): Json<ClaimEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token.to_string(),
        Err(response) => return response,
    };
    let wait = std::time::Duration::from_secs(query.wait_seconds.unwrap_or(20).min(25));
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        #[cfg(feature = "remote-store")]
        if let Some(axum::Extension(permit)) = &permit {
            if !permit.resume_edge_poll() {
                return crate::memory::remote::host_lifecycle::parking_response();
            }
        }
        match state
            .sdk
            .claim_edge_command(&node_id, &device_token, command.clone())
            .await
        {
            Ok(Some(job)) => return Json(json!({ "job": job })).into_response(),
            Ok(None) if tokio::time::Instant::now() < deadline => {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                // Local producers wake this immediately. Five seconds is the
                // durable/cross-process fallback, replacing the previous 250ms
                // write-poll loop without weakening crash recovery.
                let changed = state
                    .runtime
                    .wait_for_edge_command_change(remaining.min(std::time::Duration::from_secs(5)));
                #[cfg(feature = "remote-store")]
                if let Some(axum::Extension(permit)) = &permit {
                    if !permit.pause_empty_edge_poll() {
                        changed.await;
                        continue;
                    }
                    tokio::select! {
                        () = changed => {},
                        () = permit.wait_for_parking() => {
                            return crate::memory::remote::host_lifecycle::parking_response();
                        }
                    }
                    continue;
                }
                changed.await;
            }
            Ok(None) => return StatusCode::NO_CONTENT.into_response(),
            Err(error) => return sdk_error_response(error),
        }
    }
}

async fn handle_heartbeat_edge_command(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<HeartbeatEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_edge_command(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_finish_edge_command(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<FinishEdgeCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .finish_edge_command(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_escalate_edge_command_approval(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<EscalateEdgeCommandApproval>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .escalate_edge_command_approval(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_materialize_edge_command_secrets(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<crate::sdk::MaterializeEdgeCommandSecretsCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => {
            let mut response = response;
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
                .headers_mut()
                .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
            return response;
        }
    };
    let mut response = match state
        .sdk
        .materialize_edge_command_secrets(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(materialized) => Json(materialized).into_response(),
        Err(error) => sdk_error_response(error),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

async fn handle_reserve_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<ReserveEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .reserve_edge_background_execution(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(lease) => Json(lease).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_heartbeat_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<HeartbeatEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .heartbeat_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_finish_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<FinishEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .finish_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(committed) => Json(json!({ "committed": committed })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_cancel_edge_background_execution(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id, task_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(command): Json<CancelEdgeBackgroundExecutionCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .cancel_edge_background_execution(&node_id, device_token, &job_id, &task_id, command)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_append_edge_command_output(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(command): Json<AppendEdgeOutputCommand>,
) -> impl IntoResponse {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    match state
        .sdk
        .append_edge_command_output(&node_id, device_token, &job_id, command)
        .await
    {
        Ok(chunk) => Json(chunk).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_download_edge_artifact(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<EdgeArtifactDownloadQuery>,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let (_, channel) = match state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::RuntimeToEdge,
        )
        .await
    {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    let path = state
        .runtime
        .artifact_transfer_stages()
        .stage_path(&job_id, ArtifactTransferStageKind::RuntimeSource);
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => {
            return error_response(StatusCode::CONFLICT, "Artifact stage is not a regular file")
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return error_response(StatusCode::NOT_FOUND, "Artifact stage does not exist")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if channel
        .size_bytes
        .is_some_and(|expected| expected != metadata.len())
    {
        return error_response(
            StatusCode::CONFLICT,
            "Artifact stage size does not match the frozen channel",
        );
    }
    if query.offset > metadata.len() {
        return error_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Artifact download offset exceeds the frozen size",
        );
    }
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    use tokio::io::AsyncSeekExt as _;
    if let Err(error) = file.seek(std::io::SeekFrom::Start(query.offset)).await {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        use tokio::io::AsyncReadExt as _;
        let mut buffer = vec![0_u8; 128 * 1024];
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            Ok::<_, std::io::Error>(None)
        } else {
            buffer.truncate(count);
            Ok(Some((axum::body::Bytes::from(buffer), file)))
        }
    });
    let mut response = Body::from_stream(stream).into_response();
    if let Ok(value) =
        header::HeaderValue::from_str(&metadata.len().saturating_sub(query.offset).to_string())
    {
        response.headers_mut().insert(header::CONTENT_LENGTH, value);
    }
    if let Ok(value) = header::HeaderValue::from_str(&query.offset.to_string()) {
        response.headers_mut().insert(
            header::HeaderName::from_static("x-morphz-artifact-offset"),
            value,
        );
    }
    if let Ok(value) = header::HeaderValue::from_str(&metadata.len().to_string()) {
        response.headers_mut().insert(
            header::HeaderName::from_static("x-morphz-artifact-total-size"),
            value,
        );
    }
    if query.offset > 0 {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    if let Some(digest) = channel.expected_digest {
        if let Ok(value) = header::HeaderValue::from_str(&digest) {
            response.headers_mut().insert(
                header::HeaderName::from_static("x-morphz-content-digest"),
                value,
            );
        }
    }
    response
}

async fn handle_inspect_edge_artifact_upload(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    if let Err(error) = state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::EdgeToRuntime,
        )
        .await
    {
        return sdk_error_response(error);
    }
    let final_path = state
        .runtime
        .artifact_transfer_stages()
        .stage_path(&job_id, ArtifactTransferStageKind::EdgeUpload);
    let partial_path = final_path.with_extension("partial");
    let (path, completed) = if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        (final_path, true)
    } else {
        (partial_path, false)
    };
    let size_bytes = tokio::fs::metadata(path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    Json(json!({
        "job_id": job_id,
        "offset": size_bytes,
        "completed": completed,
    }))
    .into_response()
}

async fn handle_upload_edge_artifact(
    State(state): State<Arc<AppState>>,
    Path((node_id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let device_token = match node_device_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let claim_token = match edge_claim_token(&headers) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let (_, channel) = match state
        .sdk
        .authorize_edge_artifact_channel(
            &node_id,
            device_token,
            &job_id,
            claim_token,
            EdgeArtifactDataDirection::EdgeToRuntime,
        )
        .await
    {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    let requested_offset = match required_u64_header(&headers, "x-morphz-artifact-offset") {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed_total = match required_u64_header(&headers, "x-morphz-artifact-total-size") {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed_digest = match headers
        .get("x-morphz-content-digest")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
    {
        Some(value) => value,
        None => return error_response(StatusCode::BAD_REQUEST, "missing Artifact digest"),
    };
    if channel
        .size_bytes
        .is_some_and(|expected| expected != claimed_total)
        || channel
            .expected_digest
            .as_deref()
            .is_some_and(|expected| expected != claimed_digest)
    {
        return error_response(
            StatusCode::CONFLICT,
            "upload declaration does not match the frozen channel",
        );
    }
    let final_path = match state
        .runtime
        .artifact_transfer_stages()
        .prepare_stage_path(&job_id, ArtifactTransferStageKind::EdgeUpload)
        .await
    {
        Ok(path) => path,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let partial_path = final_path.with_extension("partial");
    if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        let metadata = match tokio::fs::metadata(&final_path).await {
            Ok(metadata) => metadata,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        return Json(json!({
            "job_id": job_id,
            "content_digest": claimed_digest,
            "size_bytes": metadata.len()
        }))
        .into_response();
    }
    let current_offset = tokio::fs::metadata(&partial_path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if requested_offset != current_offset {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": {
                    "code": "conflict",
                    "message": "Artifact upload offset conflict",
                },
                "expected_offset": current_offset,
            })),
        )
            .into_response();
    }
    let mut hasher = Sha256::new();
    if current_offset > 0 {
        let mut prefix = match tokio::fs::File::open(&partial_path).await {
            Ok(prefix) => prefix,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        use tokio::io::AsyncReadExt as _;
        let mut buffer = vec![0_u8; 128 * 1024];
        loop {
            let count = match prefix.read(&mut buffer).await {
                Ok(count) => count,
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            };
            if count == 0 {
                break;
            }
            hasher.update(&buffer[..count]);
        }
    }
    let mut file = match tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&partial_path)
        .await
    {
        Ok(file) => file,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let mut stream = body.into_data_stream();
    let mut size_bytes = current_offset;
    use tokio::io::AsyncWriteExt as _;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                // Keep the flushed prefix. The Edge client asks for the
                // authoritative offset and resumes instead of restarting.
                let _ = file.flush().await;
                return error_response(StatusCode::BAD_REQUEST, error.to_string());
            }
        };
        size_bytes = size_bytes.saturating_add(chunk.len() as u64);
        if channel
            .size_bytes
            .is_some_and(|expected| size_bytes > expected)
        {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Artifact upload exceeds the frozen size",
            );
        }
        hasher.update(&chunk);
        if let Err(error) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&partial_path).await;
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    }
    if size_bytes != claimed_total {
        let _ = file.flush().await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload has not reached the declared size",
        );
    }
    let digest = format!("sha256:{:x}", hasher.finalize());
    if channel
        .expected_digest
        .as_deref()
        .is_some_and(|expected| expected != digest)
        || channel
            .size_bytes
            .is_some_and(|expected| expected != size_bytes)
    {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload digest or size does not match the frozen channel",
        );
    }
    if digest != claimed_digest {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(
            StatusCode::CONFLICT,
            "Artifact upload digest does not match the declaration",
        );
    }
    if let Err(error) = file.sync_all().await {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    drop(file);
    if let Err(error) = tokio::fs::rename(&partial_path, &final_path).await {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    Json(json!({
        "job_id": job_id,
        "content_digest": digest,
        "size_bytes": size_bytes
    }))
    .into_response()
}

// Axum handlers use `Response` directly as their rejection type throughout this boundary.
#[allow(clippy::result_large_err)]
fn required_u64_header(headers: &HeaderMap, name: &'static str) -> Result<u64, Response> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                format!("missing or invalid Header: {name}"),
            )
        })
}

async fn handle_list_edge_command_output(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EdgeOutputQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .list_edge_command_output(
            &job_id,
            query.after_sequence.unwrap_or(0),
            query.limit.unwrap_or(200),
        )
        .await
    {
        Ok(chunks) => Json(json!({ "chunks": chunks })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_execution_jobs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ExecutionJobHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .list_execution_jobs(
            &principal.principal_id,
            ExecutionJobQuery {
                cursor: query.cursor,
                context_id: query.context_id,
                session_id: query.session_id,
                thread_id: query.thread_id,
                thread_ids: Vec::new(),
                root_turn_ids: Vec::new(),
                target_id: query.target_id,
                status: query.status,
                include_terminal: query.include_terminal,
                newest_first: query.newest_first,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(page) => Json(json!({"jobs":page.items,"has_more":page.has_more,"next_cursor":page.next_cursor,"metadata_only":true})).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_submit_artifact_transfer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<SubmitArtifactTransferCommand>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .submit_artifact_transfer(&principal.principal_id, command)
        .await
    {
        Ok(execution) => (StatusCode::ACCEPTED, Json(execution)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_inspect_artifact_transfer(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job(&principal.principal_id, &job_id)
        .await
    {
        Ok(job) if job.tool_name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME => {
            Json(job).into_response()
        }
        Ok(_) => error_response(
            StatusCode::BAD_REQUEST,
            "Execution Job is not an Artifact Transfer",
        ),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_artifact_transfer_output(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .artifact_transfer_output(&principal.principal_id, &job_id)
        .await
    {
        Ok(output) => Json(output).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

#[derive(serde::Deserialize)]
struct TerminalQuery {
    principal_id: Option<String>,
    root_ids: Option<String>,
    scope_ref: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    scrollback: Option<usize>,
    metadata_only: Option<bool>,
}

async fn handle_session_terminals(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<TerminalQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    let roots = match query
        .root_ids
        .map(|raw| serde_json::from_str::<Vec<String>>(&raw))
        .transpose()
    {
        Ok(roots)
            if roots.as_ref().is_none_or(|r| {
                r.len() <= 50 && r.iter().all(|v| !v.is_empty() && v.len() <= 500)
            }) =>
        {
            roots
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "root_ids must be a bounded JSON array of exact IDs",
            )
        }
    };
    let limit = query.limit.unwrap_or(50).clamp(1, 50);
    if crate::memory::terminal::TerminalCatalogCursor::decode(query.cursor.as_deref()).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "invalid terminal cursor");
    }
    if query
        .scope_ref
        .as_ref()
        .is_some_and(|v| v.len() != 64 || !v.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid terminal scope reference");
    }
    match state
        .sdk
        .session_terminals(
            &principal.principal_id,
            &session_id,
            roots,
            query.scope_ref,
            query.cursor,
            limit + 1,
        )
        .await
    {
        Ok(mut terminals) => {
            let has_more = terminals.len() > limit;
            terminals.truncate(limit);
            let next_cursor = has_more
                .then(|| {
                    terminals
                        .last()
                        .map(crate::memory::terminal::TerminalCatalogCursor::for_record)
                })
                .flatten();
            Json(json!({"terminals":terminals,"limit":limit,"has_more":has_more,"next_cursor":next_cursor})).into_response()
        }
        Err(e) => sdk_error_response(e),
    }
}

async fn handle_session_terminal(
    State(state): State<Arc<AppState>>,
    Path((session_id, terminal_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<TerminalQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    if query.metadata_only == Some(true) {
        return match state
            .sdk
            .session_terminal_metadata(&principal.principal_id, &session_id, &terminal_id)
            .await
        {
            Ok(terminal) => Json(json!({"terminal":terminal})).into_response(),
            Err(e) => sdk_error_response(e),
        };
    }
    match state
        .sdk
        .session_terminal(
            &principal.principal_id,
            &session_id,
            &terminal_id,
            query.scrollback.unwrap_or(0),
        )
        .await
    {
        Ok(view) => Json(view).into_response(),
        Err(e) => sdk_error_response(e),
    }
}

async fn handle_session_terminal_command(
    State(state): State<Arc<AppState>>,
    Path((session_id, terminal_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<crate::terminal::TerminalHumanCommand>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    match state
        .sdk
        .session_terminal_command(&principal.principal_id, &session_id, &terminal_id, command)
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(e) => sdk_error_response(e),
    }
}

async fn handle_session_terminal_open(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(command): Json<crate::terminal::TerminalHumanOpen>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(p) => p,
        Err(e) => return sdk_error_response(e),
    };
    match state.sdk.session_terminal_open(&principal.principal_id,&session_id,command).await { Ok(view)=>Json(json!({"command_id":view.terminal.creation_command_id,"terminal":view.terminal,"connected":view.connected})).into_response(),Err(e)=>sdk_error_response(e) }
}

async fn handle_inspect_execution_job(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job(&principal.principal_id, &job_id)
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_execution_workspace_file(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Json(command): Json<crate::runtime::ExecutionWorkspaceRead>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .read_execution_workspace_file(&principal.principal_id, &job_id, command)
        .await
    {
        Ok(file) => ([(header::CACHE_CONTROL, "no-store")], Json(file)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_execution_job_result(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_execution_job_result(&principal.principal_id, &job_id)
        .await
    {
        Ok(event) => Json(json!({ "job_id": job_id, "event": event })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_cancel_execution_job(
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<CancelExecutionJobRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .cancel_execution_job(
            &principal.principal_id,
            &job_id,
            request.expected_revision,
            request.reason.as_deref(),
        )
        .await
    {
        Ok(job) => Json(job).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

// The error is an axum `Response` because this short-circuits a handler with a
// ready-to-send reply. Boxing it would add an allocation on the rejection path
// without changing anything a caller does with it.
#[allow(clippy::result_large_err)]
fn node_device_token(headers: &HeaderMap) -> Result<&str, Response> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            error_response(
                StatusCode::UNAUTHORIZED,
                "Edge Node requires Authorization: Bearer <device-token>",
            )
        })?;
    Ok(token)
}

// Axum handlers use `Response` directly as their rejection type throughout this boundary.
#[allow(clippy::result_large_err)]
fn edge_claim_token(headers: &HeaderMap) -> Result<&str, Response> {
    headers
        .get("x-morphz-claim-token")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            error_response(
                StatusCode::UNAUTHORIZED,
                "Edge Artifact channel requires x-morphz-claim-token",
            )
        })
}

async fn handle_get_context_working_set(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let sessions = match state
        .runtime
        .list_context_sessions(&context_id, false)
        .await
    {
        Ok(sessions) => sessions,
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let active_session_id = match query.session_id {
        Some(session_id) => {
            match sessions.iter().find(|session| session.id == session_id) {
                Some(_) => session_id,
                None => return error_response(
                    StatusCode::BAD_REQUEST,
                    "session_id does not belong to the target Context, or the Session is archived",
                ),
            }
        }
        None => match sessions
            .iter()
            .max_by(|left, right| {
                left.last_activity_at
                    .cmp(&right.last_activity_at)
                    .then_with(|| right.id.cmp(&left.id))
            })
            .map(|session| session.id.clone())
        {
            Some(session_id) => session_id,
            None => return error_response(StatusCode::CONFLICT, "Context has no active Session"),
        },
    };
    match state
        .runtime
        .context_encoding(&context_id, &active_session_id)
        .await
    {
        Ok(context) => Json(json!({
            "context_id": context_id,
            "active_session_id": active_session_id,
            "working_set": context.session_working_set,
            "session_directory": context.sessions,
            "active_activations": context.active_activations,
            "pressure": context.pressure,
            "context_version": context.state.version,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_context_activations(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ProductPageHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let page = crate::memory::product_page::ReadPage::new(
        serde_json::to_string(&("activations", &context_id, query.auth.session_id.as_deref()))
            .expect("typed scope"),
        query.cursor.clone(),
        query.limit.unwrap_or(100),
    );
    if let Err(error) = page.key() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    match state.runtime.active_activation_page(&context_id, query.auth.session_id.as_deref(), query.cursor.as_deref(), query.limit.unwrap_or(100)).await {
        Ok(activations) => Json(json!({
            "context_id": context_id,
            "activations": activations.items, "has_more":activations.has_more, "next_cursor":activations.next_cursor,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_context_overview(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ContextOverviewHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .context_overview(
            &context_id,
            ContextOverviewQuery {
                active_session_id: query.session_id,
                include_scheduler_summary: query.include_scheduler_summary,
            },
        )
        .await
    {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_runtime_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<RuntimeOverviewHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .runtime_overview(RuntimeOverviewQuery {
            include_archived: query.include_archived,
            context_limit: query.context_limit,
            sessions_per_context: query.sessions_per_context,
            context_id: query.context_id,
        })
        .await
    {
        Ok(overview) => Json(overview).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_model_usage(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ModelUsageHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .model_usage(
            &context_id,
            ModelUsageQuery {
                session_id: query.session_id,
                before_sequence: query.before_sequence,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

#[derive(Default, serde::Deserialize)]
struct GroupMemberHttpQuery {
    cursor: Option<String>,
    limit: Option<usize>,
    expected_revision: Option<u64>,
}
async fn handle_group_member_page(
    State(state): State<Arc<AppState>>,
    Path((context_id, group_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<GroupMemberHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        crate::memory::group_page::GroupMemberCursor::decode(query.cursor.as_deref())
    {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state
        .runtime
        .scheduler_group_member_page(
            &context_id,
            &group_id,
            query.cursor,
            query.limit.unwrap_or(64),
            query.expected_revision,
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => {
            let status = if error.to_string().contains("revision conflict") {
                StatusCode::CONFLICT
            } else if error.to_string().contains("does not exist") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            error_response(status, error.to_string())
        }
    }
}

async fn handle_get_scheduler_snapshot(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<SchedulerSnapshotHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    use crate::memory::activity_page::{ActivityCollection as K, ActivityPageQuery as Q};
    for (collection, cursor, include_terminal) in [
        (K::Threads, query.thread_cursor.clone(), false),
        (
            K::Objectives,
            query.objective_cursor.clone(),
            query.include_terminal,
        ),
        (
            K::Schedules,
            query.schedule_cursor.clone(),
            query.include_terminal,
        ),
    ] {
        if (Q {
            context_id: context_id.clone(),
            collection,
            cursor,
            include_terminal,
            limit: query.limit.unwrap_or(200),
            metadata_only: !query.include_job_details.unwrap_or(true),
        })
        .key()
        .is_err()
        {
            return error_response(StatusCode::BAD_REQUEST, "invalid activity cursor or scope");
        }
    }
    match state
        .sdk
        .scheduler_snapshot(
            &context_id,
            SchedulerQuery {
                include_job_details: query.include_job_details.unwrap_or(true),
                thread_cursor: query.thread_cursor,
                objective_cursor: query.objective_cursor,
                schedule_cursor: query.schedule_cursor,
                collection: query.collection,
                include_terminal: query.include_terminal,
                history_only: query.history_only,
                history_cursor: query.history_cursor,
                limit: query.limit.unwrap_or(200),
            },
        )
        .await
    {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) if error.to_string().contains("does not exist") => {
            error_response(StatusCode::NOT_FOUND, error.to_string())
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_list_attention_acknowledgements(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AttentionAcknowledgementsQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .attention_acknowledgements_page(
            &context_id,
            query.after_sequence,
            query.limit.unwrap_or(250),
        )
        .await
    {
        Ok(page) => Json(json!({
            "context_id": context_id,
            "acknowledgements": page.acknowledgements,
            "latest_sequence": page.latest_sequence,
            "has_more": page.has_more,
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_acknowledge_attention(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<AcknowledgeAttentionRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .acknowledge_attention(
            &context_id,
            AcknowledgeAttentionCommand {
                key: request.key,
                source_kind: request.source_kind,
                source_id: request.source_id,
                source_revision: request.source_revision,
                rationale: request.rationale,
            },
        )
        .await
    {
        Ok(acknowledgement) => Json(acknowledgement).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_thread_inspection_page(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<crate::memory::inspection_page::ThreadInspectionQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.key(&thread_id).is_err() {
        return (
            StatusCode::BAD_REQUEST,
            "invalid inspection cursor or scope",
        )
            .into_response();
    }
    match state
        .sdk
        .runtime()
        .thread_inspection_page(&context_id, &thread_id, query)
        .await
    {
        Ok(Some(page)) => Json(page).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
    }
}

#[derive(serde::Deserialize)]
struct ThreadDetailHttpQuery {
    #[serde(default)]
    metadata_only: bool,
}
async fn handle_get_thread_detail(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadDetailHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if query.metadata_only {
        return match state
            .sdk
            .runtime()
            .thread_detail_metadata(&context_id, &thread_id)
            .await
        {
            Ok(Some(detail)) => Json(detail).into_response(),
            Ok(None) => StatusCode::NOT_FOUND.into_response(),
            Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
        };
    }
    match state.sdk.thread_detail(&context_id, &thread_id).await {
        Ok(detail) => Json(detail).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_control_thread(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ControlThreadRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user controlled the Thread through the Dashboard");
    match state
        .sdk
        .control_thread(
            &context_id,
            &thread_id,
            request.expected_revision,
            request.action,
            reason,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({
            "updated": true,
            "thread": thread,
        }))
        .into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Thread revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_thread_evaluation_policy(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .thread_evaluation_policy_as_operator(&context_id, &thread_id)
        .await
    {
        Ok(Some(policy)) => Json(policy).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Thread does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_set_thread_evaluation_policy(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SetThreadEvaluationPolicyRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.set_thread_evaluation_policy_as_operator(
        &context_id, &thread_id, request.expected_revision,
        crate::model_selection::ModelSelection {
            model: request.model_alias,
            reasoning_effort: request.reasoning_effort,
        },
    ).await {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({"updated": true, "thread": thread})).into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({"error": "Thread revision or lifecycle conflict; read the current policy", "current": current})),
        ).into_response(),
        Ok(ThreadMutation::NotFound) => error_response(StatusCode::NOT_FOUND, "Thread does not exist"),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_supersede_thread(
    State(state): State<Arc<AppState>>,
    Path((context_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SupersedeThreadRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user revised the Thread through the Dashboard");
    match state
        .sdk
        .supersede_thread(
            &context_id,
            &thread_id,
            request.expected_revision,
            &request.intent,
            reason,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => Json(json!({
            "updated": true,
            "thread": thread,
        }))
        .into_response(),
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Thread revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_query_event_history(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EventHistoryHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state
        .sdk
        .query_event_history(EventHistoryQuery {
            context_id,
            session_id: query.session_id,
            principal_id: query.principal_id,
            thread_id: query.thread_id,
            activation_id: query.activation_id,
            actor: query.actor,
            event_type: query.event_type,
            topic: query.topic,
            search_query: query.query,
            after_sequence: query.after_sequence,
            before_sequence: query.before_sequence,
            start_time: query.start_time,
            end_time: query.end_time,
            limit: query.limit.unwrap_or(100),
        })
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_audit_mind_projection(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.sdk.audit_mind_projection(&context_id).await {
        Ok(audit) => Json(audit).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_mutate_schedule(
    State(state): State<Arc<AppState>>,
    Path(schedule_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateScheduleRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if request.action != ScheduleControlAction::Reschedule
        && request.model_selection != Default::default()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "model and reasoning_effort require reschedule",
        );
    }
    let mutation = match request.action {
        ScheduleControlAction::Pause => {
            state
                .runtime
                .pause_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Resume => {
            state
                .runtime
                .resume_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Reschedule => {
            state
                .runtime
                .reschedule_with_model_selection(
                    &schedule_id,
                    request.expected_revision,
                    request.not_before,
                    request.interval_seconds,
                    request.model_selection,
                )
                .await
        }
        ScheduleControlAction::Cancel => {
            state
                .runtime
                .cancel_schedule(&schedule_id, request.expected_revision)
                .await
        }
    };
    match mutation {
        Ok(ScheduleMutation::Updated(schedule)) => Json(json!({
            "outcome": "updated",
            "schedule": schedule,
        }))
        .into_response(),
        Ok(ScheduleMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Schedule revision was updated by another writer",
                "outcome": "conflict",
                "schedule": current,
            })),
        )
            .into_response(),
        Ok(ScheduleMutation::Rejected { current, reason }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": reason,
                "outcome": "rejected",
                "schedule": current,
            })),
        )
            .into_response(),
        Ok(ScheduleMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Schedule does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_create_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateContextRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let id = request.id.unwrap_or_else(|| api_id("context"));
    if let Err(error) = validate_identifier("context_id", &id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let agent_id = request
        .agent_id
        .unwrap_or_else(|| state.default_agent_id.clone());
    if let Err(error) = validate_identifier("agent_id", &agent_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state.runtime.get_agent(&agent_id).await {
        Ok(Some(_)) => {}
        Ok(None) => {
            return error_response(
                StatusCode::NOT_FOUND,
                format!(
                    "Agent '{}' does not exist; call create_agent first",
                    agent_id
                ),
            )
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let title = request
        .title
        .unwrap_or_else(|| "New Cognitive Context".to_string())
        .trim()
        .chars()
        .take(200)
        .collect::<String>();
    match state
        .sdk
        .create_context(NewCognitiveContext {
            id,
            agent_id,
            title,
        })
        .await
    {
        Ok(context) => (StatusCode::CREATED, Json(context)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_context(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let title = request
        .title
        .map(|title| title.trim().chars().take(200).collect::<String>());
    if title.as_deref() == Some("") {
        return error_response(StatusCode::BAD_REQUEST, "title must not be empty");
    }
    match state
        .sdk
        .update_context(
            &context_id,
            ContextUpdate {
                title,
                status: request.status,
            },
        )
        .await
    {
        Ok(context) => Json(context).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_context_token_budget(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let budget = if let Some(session_id) = query.session_id.as_deref() {
        state
            .sdk
            .context_token_budget_for_session(&context_id, session_id)
            .await
    } else {
        state.sdk.context_token_budget(&context_id).await
    };
    match budget {
        Ok(budget) => Json(budget).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_context_token_budget(
    State(state): State<Arc<AppState>>,
    Path(context_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextTokenBudgetRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if request.requested_hard_token_limit == Some(0) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "requested_hard_token_limit must be greater than 0; use null to restore automatic mode",
        );
    }
    match state
        .sdk
        .update_context_token_budget(
            &context_id,
            request.requested_hard_token_limit,
            request.expected_revision,
        )
        .await
    {
        Ok(crate::runtime::ContextTokenBudgetUpdate::Updated(budget)) => {
            Json(json!({ "outcome": "updated", "budget": budget })).into_response()
        }
        Ok(crate::runtime::ContextTokenBudgetUpdate::Conflict(budget)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "outcome": "conflict",
                "error": "Context token budget was updated by another writer",
                "budget": budget,
            })),
        )
            .into_response(),
        Ok(crate::runtime::ContextTokenBudgetUpdate::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Context does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_context_capability_binding(
    State(state): State<Arc<AppState>>,
    Path((context_id, capability_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let feature = match crate::experimental::feature(&capability_id) {
        Ok(feature) => feature,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    match state.runtime.get_context(&context_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Context does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let feature_status = match state.runtime.experimental_feature_statuses() {
        Ok(statuses) => statuses
            .into_iter()
            .find(|status| status.name == feature.name),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    match state
        .sdk
        .context_capability_binding(&context_id, feature.name)
        .await
    {
        Ok(binding) => Json(json!({
            "context_id": context_id,
            "capability_id": feature.name,
            "enabled": binding.as_ref().is_some_and(|binding| binding.enabled),
            "revision": binding.as_ref().map_or(0, |binding| binding.revision),
            "updated_at": binding.as_ref().map(|binding| binding.updated_at),
            "feature": feature_status,
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_context_capability_binding(
    State(state): State<Arc<AppState>>,
    Path((context_id, capability_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateContextCapabilityBindingRequest>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let feature = match crate::experimental::feature(&capability_id) {
        Ok(feature) => feature,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    match state
        .sdk
        .update_context_capability_binding(
            &context_id,
            feature.name,
            request.enabled,
            request.expected_revision,
        )
        .await
    {
        Ok(crate::runtime::ContextCapabilityBindingUpdate::Updated(binding)) => {
            Json(json!({ "outcome": "updated", "binding": binding })).into_response()
        }
        Ok(crate::runtime::ContextCapabilityBindingUpdate::Conflict(binding)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "outcome": "conflict",
                "error": "Context capability binding was updated by another writer",
                "binding": binding,
            })),
        )
            .into_response(),
        Ok(crate::runtime::ContextCapabilityBindingUpdate::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Context does not exist")
        }
        Err(error) => error_response(StatusCode::CONFLICT, error.to_string()),
    }
}

async fn handle_cognitive_coordination_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Cognitive Coordination has no configured local participant",
            );
        };
        let local = match build_cognitive_coordination_advertisement(&state, &service).await {
            Ok(advertisement) => Some(advertisement),
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let peers = service.refresh_peer_statuses().await;
        let active = match service.list_assignments(false, 10_000).await {
            Ok(assignments) => assignments,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let mut assignments = active.clone();
        let mut assignment_ids = assignments
            .iter()
            .map(|assignment| assignment.id.clone())
            .collect::<std::collections::HashSet<_>>();
        let recent = match service.list_assignments(true, 50).await {
            Ok(assignments) => assignments,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        assignments.extend(
            recent
                .into_iter()
                .filter(|assignment| assignment_ids.insert(assignment.id.clone())),
        );
        // The global control surface needs lifecycle and routing metadata, not
        // the potentially large or sensitive protocol input/output payloads.
        let assignment_summaries = assignments
            .iter()
            .map(|assignment| {
                json!({
                    "id": assignment.id,
                    "kind": assignment.kind,
                    "external_id": assignment.external_id,
                    "context_id": assignment.context_id,
                    "session_id": assignment.session_id,
                    "role": assignment.role,
                    "request_id": assignment.request_id,
                    "objective_id": assignment.objective_id,
                    "counterparty_id": assignment.counterparty_id,
                    "summary": assignment.summary,
                    "status": assignment.status,
                    "status_reason": assignment.status_reason,
                    "lease_expires_at": assignment.lease_expires_at,
                    "updated_at": assignment.updated_at,
                })
            })
            .collect::<Vec<_>>();
        Json(json!({
            "available": true,
            "local": local,
            "active_assignments": active.len(),
            "assignments": assignment_summaries,
            "peers": peers,
        }))
        .into_response()
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

async fn handle_cognitive_coordination_handshake(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, HandshakeRequest,
        };
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Cognitive Coordination participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<HandshakeRequest> = match serde_json::from_value(value)
        {
            Ok(envelope) => envelope,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = service
            .verify_incoming_handshake(&envelope, envelope.payload.sender_endpoint.as_deref())
            .await
        {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let local_authority = match service.local_authority_id() {
            Ok(authority) => authority,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if (envelope.payload.expected_authority_id != local_authority
            && !(service.mesh_enabled() && envelope.payload.expected_authority_id.is_empty()))
            || envelope.payload.protocol_version
                != crate::experimental::cognitive_coordination::EXPERIMENT_SPEC_VERSION
        {
            return error_response(
                StatusCode::CONFLICT,
                "Cognitive Coordination target Authority or protocol version mismatch",
            );
        }
        let advertisement = match build_cognitive_coordination_advertisement(&state, &service).await
        {
            Ok(advertisement) => advertisement,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        return match service.sign_response_to(&envelope.authority_id, advertisement) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

async fn handle_cognitive_coordination_identity(State(state): State<Arc<AppState>>) -> Response {
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Coordination Mesh is not configured",
            );
        };
        return match service.identity_advertisement() {
            Ok(advertisement) => Json(advertisement).into_response(),
            Err(error) => error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    {
        let _ = state;
        error_response(
            StatusCode::NOT_IMPLEMENTED,
            "Cognitive Coordination was not compiled into this Runtime",
        )
    }
}

async fn handle_cognitive_coordination_projection(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination::stable_digest;
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, ProjectionRequest,
        };
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<ProjectionRequest> = match serde_json::from_value(value)
        {
            Ok(envelope) => envelope,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let participant = match service.participant_config() {
            Ok(participant) => participant,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if envelope.payload.target_authority_id != participant.authority_id {
            return error_response(StatusCode::CONFLICT, "projection target Authority mismatch");
        }
        let execution_session_id = coordination_evaluation_session_id(
            &envelope.payload.request_id,
            &participant.authority_id,
        );
        if let Err(error) = ensure_coordination_evaluation_session(
            &state,
            participant,
            &execution_session_id,
            &envelope.payload.request_id,
        )
        .await
        {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        let projection = match state
            .sdk
            .context_projection_as_operator(&participant.context_id, &execution_session_id)
            .await
        {
            Ok(projection) => projection,
            Err(error) => return sdk_error_response(error),
        };
        let digest = match stable_digest(&projection) {
            Ok(digest) => digest,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let snapshot = crate::experimental::cognitive_coordination::ProjectionSnapshot {
            context_id: participant.context_id.clone(),
            session_id: execution_session_id,
            context_version: projection.state.version,
            digest,
        };
        return match service.sign_response_to(&envelope.authority_id, snapshot) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

async fn handle_cognitive_coordination_evaluate(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination::CognitiveEvaluationTransport as _;
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, RemoteEvaluationRequest, RemoteEvaluationResponse,
            COORDINATION_ASSIGNMENT_PARTICIPANT_ROLE,
        };
        use crate::memory::WorkAssignmentStatus;
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<RemoteEvaluationRequest> =
            match serde_json::from_value(value) {
                Ok(envelope) => envelope,
                Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
            };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let sender_authority_id = envelope.authority_id.clone();
        let participant = match service.participant_config() {
            Ok(participant) => participant.clone(),
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let assignment = envelope.payload.assignment;
        if assignment.participant.authority_id != participant.authority_id
            || assignment.participant.agent_id != participant.agent_id
            || assignment.participant.context_id != participant.context_id
        {
            return error_response(
                StatusCode::CONFLICT,
                "Evaluation Assignment does not match this participant's advertised identity",
            );
        }
        let advertisement = match build_cognitive_coordination_advertisement(&state, &service).await
        {
            Ok(advertisement) => advertisement,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        if let Err(error) = validate_remote_model_request(
            &assignment.model,
            &advertisement.participant.model_profiles,
        ) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
        let ephemeral_session_id =
            coordination_evaluation_session_id(&assignment.request_id, &participant.authority_id);
        if assignment.participant.session_id != ephemeral_session_id
            || assignment.projection.session_id != ephemeral_session_id
            || assignment.projection.context_id != participant.context_id
        {
            return error_response(
                StatusCode::CONFLICT,
                "Evaluation Assignment does not match its request-scoped execution Session",
            );
        }
        if let Err(error) = ensure_coordination_evaluation_session(
            &state,
            &participant,
            &ephemeral_session_id,
            &assignment.request_id,
        )
        .await
        {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        let assignment_start = match service
            .begin_assignment(
                &assignment,
                &participant.agent_id,
                &participant.context_id,
                &ephemeral_session_id,
                COORDINATION_ASSIGNMENT_PARTICIPANT_ROLE,
                &sender_authority_id,
            )
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        if let Some(existing) = assignment_start.as_ref().filter(|result| !result.created) {
            if existing.record.status == WorkAssignmentStatus::Succeeded {
                if let Some(output) = existing.record.output.clone() {
                    let draft = match serde_json::from_value(output) {
                        Ok(draft) => draft,
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            )
                        }
                    };
                    let response = RemoteEvaluationResponse {
                        draft,
                        effective_model: assignment.model,
                    };
                    return match service.sign_response_to(&sender_authority_id, response) {
                        Ok(response) => Json(response).into_response(),
                        Err(error) => {
                            error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                        }
                    };
                }
            }
            return error_response(
                StatusCode::CONFLICT,
                format!(
                    "Evaluation Assignment '{}' already has status '{}' and cannot execute twice",
                    existing.record.external_id,
                    existing.record.status.as_str(),
                ),
            );
        }
        let assignment_record = assignment_start.map(|result| result.record);
        service.register_active_assignment(&assignment.assignment_id, &ephemeral_session_id);
        let permit = match crate::experimental::require_enabled(
            &state.runtime.config().experimental.enabled,
            crate::experimental::COGNITIVE_COORDINATION,
        ) {
            Ok(permit) => permit,
            Err(error) => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, error.to_string())
            }
        };
        let transport =
            crate::experimental::cognitive_coordination_sdk::SdkEvaluationTransport::new(
                permit,
                state.sdk.clone(),
                state.sdk.default_principal().clone(),
                service.request_timeout(),
            );
        let evaluated = transport.evaluate(&assignment).await;
        service.finish_active_assignment(&assignment.assignment_id);
        let draft = match evaluated {
            Ok(draft) => {
                let persisted = match service
                    .transition_assignment(
                        assignment_record,
                        WorkAssignmentStatus::Succeeded,
                        serde_json::to_value(&draft).ok(),
                        None,
                    )
                    .await
                {
                    Ok(record) => record,
                    Err(error) => {
                        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                    }
                };
                if let Some(record) = persisted {
                    if record.status != WorkAssignmentStatus::Succeeded {
                        return error_response(
                            StatusCode::CONFLICT,
                            format!(
                                "Evaluation Assignment '{}' completed locally after its durable status became '{}'",
                                record.external_id,
                                record.status.as_str(),
                            ),
                        );
                    }
                }
                draft
            }
            Err(error) => {
                if let Err(store_error) = service
                    .transition_assignment(
                        assignment_record,
                        WorkAssignmentStatus::Failed,
                        None,
                        Some(error.to_string()),
                    )
                    .await
                {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "{error}; additionally failed to persist Assignment outcome: {store_error}"
                        ),
                    );
                }
                let _ = state
                    .runtime
                    .cancel_session_durable(
                        &ephemeral_session_id,
                        "remote Cognitive Coordination Evaluation failed or timed out",
                    )
                    .await;
                return error_response(StatusCode::BAD_GATEWAY, error.to_string());
            }
        };
        let response = RemoteEvaluationResponse {
            draft,
            effective_model: assignment.model,
        };
        return match service.sign_response_to(&sender_authority_id, response) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

async fn handle_cognitive_coordination_cancel(
    State(state): State<Arc<AppState>>,
    Json(value): Json<Value>,
) -> Response {
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = (&state, &value);
    #[cfg(feature = "experimental-cognitive-coordination")]
    {
        use crate::experimental::cognitive_coordination_network::{
            AuthenticatedEnvelope, CancelEvaluationRequest, CancelEvaluationResponse,
        };
        use crate::memory::WorkAssignmentStatus;
        let Some(service) = state.runtime.cognitive_coordination_network() else {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "participant is not configured",
            );
        };
        let envelope: AuthenticatedEnvelope<CancelEvaluationRequest> =
            match serde_json::from_value(value) {
                Ok(envelope) => envelope,
                Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
            };
        if let Err(error) = service.verify_incoming(&envelope) {
            return error_response(StatusCode::UNAUTHORIZED, error.to_string());
        }
        let sender_authority_id = envelope.authority_id.clone();
        if service.local_authority_id().ok() != Some(envelope.payload.target_authority_id.as_str())
        {
            return error_response(
                StatusCode::CONFLICT,
                "cancellation target Authority mismatch",
            );
        }
        let assignment_record = match service
            .participant_assignment(&envelope.payload.assignment_id)
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let transitioned = match service
            .transition_assignment(
                assignment_record.clone(),
                WorkAssignmentStatus::Cancelled,
                None,
                Some("Remote coordinator cancelled this Cognitive Evaluation".to_string()),
            )
            .await
        {
            Ok(record) => record,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let cancellation_won = transitioned
            .as_ref()
            .is_some_and(|record| record.status == WorkAssignmentStatus::Cancelled);
        let session_id = service
            .active_assignment_session(&envelope.payload.assignment_id)
            .or_else(|| {
                assignment_record
                    .as_ref()
                    .filter(|record| !record.status.is_terminal())
                    .map(|record| record.session_id.clone())
            });
        let cancelled = if cancellation_won {
            if let Some(session_id) = session_id {
                match state
                    .runtime
                    .cancel_session_durable(
                        &session_id,
                        "remote coordinator cancelled this Cognitive Evaluation",
                    )
                    .await
                {
                    Ok(_) => true,
                    Err(error) => {
                        return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                    }
                }
            } else {
                true
            }
        } else {
            false
        };
        service.finish_active_assignment(&envelope.payload.assignment_id);
        return match service.sign_response_to(
            &sender_authority_id,
            CancelEvaluationResponse {
                assignment_id: envelope.payload.assignment_id,
                cancelled,
            },
        ) {
            Ok(response) => Json(response).into_response(),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    error_response(
        StatusCode::NOT_IMPLEMENTED,
        "Cognitive Coordination was not compiled into this Runtime",
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
async fn build_cognitive_coordination_advertisement(
    state: &AppState,
    service: &crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService,
) -> Result<
    crate::experimental::cognitive_coordination_network::HandshakeAdvertisement,
    Box<dyn std::error::Error + Send + Sync>,
> {
    use crate::experimental::cognitive_coordination::{
        ModelExecutionProfile, ParticipantDescriptor, EXPERIMENT_SPEC_VERSION,
    };
    let participant = service.participant_config()?;
    if state.runtime.identity().agent_id != participant.agent_id
        || state.runtime.identity().context_id != participant.context_id
    {
        return Err("configured participant Agent/Context identity is inconsistent".into());
    }
    let effective_default = state.runtime.model();
    let mut allowed = participant.allowed_model_routes.clone();
    allowed.insert(effective_default);
    let max_output_tokens = state.runtime.config().llm.max_output_tokens.map(u64::from);
    let model_profiles = state
        .runtime
        .inference_model_options()
        .await?
        .into_iter()
        .filter(|option| allowed.contains(&option.id))
        .map(|option| ModelExecutionProfile {
            route: option.id,
            label: option.label,
            physical_models: option.physical_models,
            supported_reasoning_efforts: option.supported_reasoning_efforts,
            context_window: None,
            max_output_tokens,
        })
        .collect();
    let issued_at = chrono::Utc::now();
    let expires_at =
        issued_at + chrono::Duration::seconds(i64::try_from(service.config().handshake_ttl_secs)?);
    Ok(
        crate::experimental::cognitive_coordination_network::HandshakeAdvertisement {
            protocol_version: EXPERIMENT_SPEC_VERSION.to_string(),
            supported_operations: vec!["evaluate".to_string(), "cancel".to_string()],
            participant: ParticipantDescriptor {
                authority_id: participant.authority_id.clone(),
                agent_id: participant.agent_id.clone(),
                context_id: participant.context_id.clone(),
                session_id: String::new(),
                capabilities: participant.capabilities.clone(),
                model_profiles,
                default_model:
                    crate::experimental::cognitive_coordination::EvaluationModelRequest {
                        route: Some(state.runtime.model()),
                        reasoning_effort: state
                            .runtime
                            .effective_reasoning_effort()
                            .map(|effort| effort.as_str().to_string()),
                    },
                max_token_budget: participant.max_token_budget,
                priority: participant.priority,
                enabled: true,
            },
            issued_at,
            expires_at,
        },
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
fn validate_remote_model_request(
    request: &crate::experimental::cognitive_coordination::EvaluationModelRequest,
    profiles: &[crate::experimental::cognitive_coordination::ModelExecutionProfile],
) -> Result<(), String> {
    if request.is_default() {
        return Ok(());
    }
    let eligible = profiles
        .iter()
        .filter(|profile| {
            request
                .route
                .as_deref()
                .is_none_or(|route| profile.route == route)
        })
        .collect::<Vec<_>>();
    if eligible.is_empty() {
        return Err("requested model route is not advertised by this participant".to_string());
    }
    if let Some(effort) = request.reasoning_effort.as_deref() {
        if !eligible.iter().any(|profile| {
            profile
                .supported_reasoning_efforts
                .as_ref()
                .is_some_and(|levels| levels.iter().any(|level| level == effort))
        }) {
            return Err(format!(
                "reasoning effort '{effort}' is not advertised by the requested model route"
            ));
        }
    }
    Ok(())
}

#[cfg(feature = "experimental-cognitive-coordination")]
fn coordination_evaluation_session_id(request_id: &str, authority_id: &str) -> String {
    let digest = Sha256::digest(format!("{request_id}\0{authority_id}").as_bytes());
    format!(
        "coord-eval-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..18])
    )
}

#[cfg(feature = "experimental-cognitive-coordination")]
async fn ensure_coordination_evaluation_session(
    state: &AppState,
    participant: &crate::config::CognitiveCoordinationParticipantConfig,
    session_id: &str,
    request_id: &str,
) -> Result<(), crate::runtime::RuntimeError> {
    state
        .runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: participant.agent_id.clone(),
            context_id: participant.context_id.clone(),
            parent_session_id: None,
            title: format!("Coordination {request_id}"),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    Ok(())
}

async fn handle_create_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateSessionRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let id = request.id.unwrap_or_else(|| api_id("session"));
    if let Err(error) = validate_identifier("session_id", &id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    if let Some(parent) = request.parent_session_id.as_deref() {
        if let Err(error) = validate_identifier("parent_session_id", parent) {
            return error_response(StatusCode::BAD_REQUEST, error);
        }
    }
    match state.runtime.get_session(&id).await {
        Ok(Some(_)) => return error_response(StatusCode::CONFLICT, "Session ID already exists"),
        Ok(None) => {}
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    // Resolve deterministic identity and parent authorization before creating
    // a requested Context. Otherwise a rejected Principal provider or foreign
    // parent can leave an orphan Context even though Session creation fails.
    if let Err(error) = state.runtime.ensure_principal(principal.clone()).await {
        return error_response(StatusCode::CONFLICT, error.to_string());
    }
    if let Some(parent_session_id) = request.parent_session_id.as_deref() {
        if let Err(error) = state
            .sdk
            .get_session(&principal.principal_id, parent_session_id)
            .await
        {
            return sdk_error_response(error);
        }
    }
    // Validate only after identity and parent authorization, but before a new
    // Context is mounted. A rejected selection cannot leave a container behind.
    let evaluation = match state
        .runtime
        .validate_initial_session_evaluation(request.initial_evaluation.unwrap_or_default())
        .await
    {
        Ok(evaluation) => evaluation,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
    };
    let mount = match resolve_context_mount(&state, request.agent_id, request.mount).await {
        Ok(mount) => mount,
        Err((status, error)) => return error_response(status, error),
    };
    match state
        .sdk
        .create_session_with_options(
            principal,
            NewSession {
                id,
                agent_id: mount.agent_id,
                context_id: mount.context_id,
                parent_session_id: request.parent_session_id,
                title: bounded_title(request.title, "New Session"),
                mount_kind: mount.mount_kind,
            },
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: request.context_sharing.unwrap_or_default(),
            },
        )
        .await
    {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

/// Native Session authorization remains authoritative when a hosted gateway
/// moves the long-lived read-only socket away from the compute process.
async fn handle_get_session_observation_snapshot(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ProductPageHttpQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let authorized = match authorize_session_read(
        &state,
        &headers,
        query.auth.principal_id.as_deref(),
        &session_id,
    )
    .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let page = crate::memory::product_page::ReadPage::new(
        serde_json::to_string(&("attempts", authorized.context_id, &session_id))
            .expect("typed scope"),
        query.cursor.clone(),
        query.limit.unwrap_or(100),
    );
    if let Err(error) = page.key() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match model_attempt_snapshot_event(
        &state.runtime,
        &session_id,
        query.cursor.as_deref(),
        query.limit.unwrap_or(100),
    )
    .await
    {
        Ok(mut snapshot) => {
            if let Err(error) = authorize_session_read(
                &state,
                &headers,
                query.auth.principal_id.as_deref(),
                &session_id,
            )
            .await
            {
                return sdk_error_response(error);
            }
            // Attempt state is not a text-prefix snapshot. A reconnecting
            // client must not append suffixes to an unknowable active draft.
            snapshot
                .payload
                .insert("draft_recovery".into(), json!("discard_until_durable"));
            ([(header::CACHE_CONTROL, "no-store")], Json(snapshot)).into_response()
        }
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Observation snapshot is unavailable: {error}"),
        ),
    }
}

/// Returns the Session selection together with deployment availability. This
/// is intentionally richer than the global target directory so cloud clients
/// can distinguish "choose one of your devices" from "install morphz-edge".
async fn handle_get_session_execution_targets(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    let targets = match state
        .sdk
        .list_execution_targets(&principal.principal_id)
        .await
    {
        Ok(targets) => targets,
        Err(error) => return sdk_error_response(error),
    };

    let local_enabled = state.runtime.config().execution_targets.local_enabled;
    let selected_target_id = session.default_target_id.as_deref();
    let selected_target = selected_target_id
        .and_then(|target_id| targets.iter().find(|target| target.id == target_id));
    let local_target = targets
        .iter()
        .find(|target| target.id == crate::execution_target::DEFAULT_EXECUTION_TARGET_ID);
    let user_targets = targets
        .iter()
        .filter(|target| target.kind != crate::memory::ExecutionTargetKind::InProcessLocal)
        .collect::<Vec<_>>();

    let (effective_target_id, selection_source, ready, reason) =
        if let Some(target_id) = selected_target_id {
            match selected_target {
                Some(target) if target.status.accepts_jobs() => {
                    (Some(target_id), "session", true, "ready")
                }
                Some(_) => (Some(target_id), "session", false, "selected_target_offline"),
                None => (
                    Some(target_id),
                    "session",
                    false,
                    "selected_target_unavailable",
                ),
            }
        } else if local_enabled {
            match local_target {
                Some(target) if target.status.accepts_jobs() => (
                    Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID),
                    "runtime_local",
                    true,
                    "ready",
                ),
                _ => (
                    Some(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID),
                    "runtime_local",
                    false,
                    "local_target_unavailable",
                ),
            }
        } else if user_targets.is_empty() {
            (None, "none", false, "execution_target_required")
        } else {
            (None, "none", false, "target_selection_required")
        };
    let onboarding_required = reason == "execution_target_required";

    Json(json!({
        "session_id": session.id,
        "selected_target_id": session.default_target_id,
        "effective_target_id": effective_target_id,
        "selection_source": selection_source,
        "ready": ready,
        "reason": reason,
        "local_default_enabled": local_enabled,
        "targets": targets,
        "onboarding": {
            "required": onboarding_required,
            "client": "morphz-edge",
            "pairing_endpoint": "/api/edge/pairing-codes",
            "documentation": "docs/morphz_edge_cli.md"
        }
    }))
    .into_response()
}

async fn handle_update_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<UpdateSessionRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let title = request
        .title
        .map(|title| title.trim().chars().take(200).collect::<String>());
    if title.as_deref() == Some("") {
        return error_response(StatusCode::BAD_REQUEST, "title must not be empty");
    }
    let model_alias = match request.model_alias {
        None => None,
        Some(model) if model.trim().is_empty() => Some(None),
        Some(model) => {
            let model = model.trim().to_string();
            let options = match state.runtime.inference_model_options().await {
                Ok(options) => options,
                Err(error) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("failed to read the discovered and enabled model catalog: {error}"),
                    )
                }
            };
            if !options.iter().any(|option| option.id == model) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("model '{model}' is not in the discovered and enabled model catalog"),
                );
            }
            Some(Some(model))
        }
    };
    let reasoning_effort = match request.reasoning_effort {
        None => None,
        Some(value)
            if value.trim().is_empty()
                || value.trim() == "provider_default"
                || value.trim() == "default" =>
        {
            Some(None)
        }
        Some(value) => {
            let normalized = crate::llm::ReasoningEffort::parse(&value)
                .map(|effort| effort.as_str().to_string());
            let Some(normalized) = normalized else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("unsupported reasoning effort '{value}'"),
                );
            };
            Some(Some(normalized))
        }
    };
    if model_alias.is_some() || reasoning_effort.is_some() {
        let existing = match state.runtime.get_session(&session_id).await {
            Ok(Some(session)) => session,
            Ok(None) => {
                return error_response(
                    StatusCode::NOT_FOUND,
                    format!("Session '{session_id}' does not exist"),
                )
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        };
        let effective_model = match &model_alias {
            Some(Some(model)) => model.clone(),
            Some(None) => state.runtime.model(),
            None => existing
                .model_alias
                .clone()
                .unwrap_or_else(|| state.runtime.model()),
        };
        let effective_reasoning = match &reasoning_effort {
            Some(Some(reasoning)) => Some(reasoning.as_str()),
            Some(None) => None,
            None => existing.reasoning_effort.as_deref(),
        };
        if let Some(reasoning) = effective_reasoning {
            let options = match state.runtime.inference_model_options().await {
                Ok(options) => options,
                Err(error) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("failed to read the discovered and enabled model catalog: {error}"),
                    )
                }
            };
            if let Some(supported) = options
                .iter()
                .find(|option| option.id == effective_model)
                .and_then(|option| option.supported_reasoning_efforts.as_ref())
            {
                if !supported.iter().any(|candidate| candidate == reasoning) {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        format!(
                            "reasoning effort '{reasoning}' is not supported by model '{effective_model}'"
                        ),
                    );
                }
            } else if reasoning == "xhigh" {
                return error_response(StatusCode::BAD_REQUEST,
                    format!("reasoning effort 'xhigh' is not declared supported by model '{effective_model}'"));
            }
        }
    }
    let status = request.status;
    let operator_authorized = is_operator_authorized(&state, &headers);
    if operator_authorized
        && title.is_none()
        && status.is_none()
        && (model_alias.is_some() || reasoning_effort.is_some())
    {
        return match state
            .sdk
            .set_session_evaluation_policy_as_operator(&session_id, model_alias, reasoning_effort)
            .await
        {
            Ok(session) => Json(session).into_response(),
            Err(error) => sdk_error_response(error),
        };
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .update_session(
            &principal.principal_id,
            &session_id,
            SessionUpdate {
                title,
                status,
                model_alias,
                reasoning_effort,
                ..Default::default()
            },
        )
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_update_session_policy(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
    Json(request): Json<UpdateSessionPolicyRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let permission_mode = match request.permission_mode {
        None => None,
        Some(SessionPermissionModePatch::Inherit) => Some(None),
        Some(SessionPermissionModePatch::RequestApproval) => {
            Some(Some(crate::permission::PermissionMode::RequestApproval))
        }
        Some(SessionPermissionModePatch::AutoReview) => {
            Some(Some(crate::permission::PermissionMode::AutoReview))
        }
        Some(SessionPermissionModePatch::FullAccess) => {
            Some(Some(crate::permission::PermissionMode::FullAccess))
        }
        Some(SessionPermissionModePatch::Custom) => return error_response(
            StatusCode::BAD_REQUEST,
            "custom permission mode requires a complete Runtime policy and is not a Session preset",
        ),
    };
    let sandbox_mode = request.sandbox_mode;
    let default_target_id = match request.default_target_id {
        None => None,
        Some(value) if value.trim().is_empty() || value.trim() == "inherit" => Some(None),
        Some(value) => Some(Some(value.trim().to_string())),
    };
    let context_sharing = request.context_sharing;
    let operator_authorized = is_operator_authorized(&state, &headers);
    if operator_authorized {
        if default_target_id.is_some() {
            let principal =
                match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
                    Ok(principal) => principal,
                    Err(error) => return sdk_error_response(error),
                };
            if let Err(error) = state
                .sdk
                .update_session(
                    &principal.principal_id,
                    &session_id,
                    SessionUpdate {
                        default_target_id: default_target_id.clone(),
                        ..Default::default()
                    },
                )
                .await
            {
                return sdk_error_response(error);
            }
        }
        if permission_mode.is_some() || sandbox_mode.is_some() || context_sharing.is_some() {
            match state.runtime.get_session(&session_id).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        format!("Session '{session_id}' does not exist"),
                    )
                }
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
            return match state
                .runtime
                .update_session(
                    &session_id,
                    SessionUpdate {
                        permission_mode,
                        sandbox_mode: sandbox_mode.map(Some),
                        context_sharing,
                        ..Default::default()
                    },
                )
                .await
            {
                Ok(Some(session)) => Json(session).into_response(),
                Ok(None) => error_response(
                    StatusCode::NOT_FOUND,
                    format!("Session '{session_id}' does not exist"),
                ),
                Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            };
        }
        return match state.runtime.get_session(&session_id).await {
            Ok(Some(session)) => Json(session).into_response(),
            Ok(None) => error_response(
                StatusCode::NOT_FOUND,
                format!("Session '{session_id}' does not exist"),
            ),
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .update_session(
            &principal.principal_id,
            &session_id,
            SessionUpdate {
                permission_mode,
                sandbox_mode: sandbox_mode.map(Some),
                default_target_id,
                context_sharing,
                ..Default::default()
            },
        )
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_send_message(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<SendMessageRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session = match state
        .sdk
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    if session.status == SessionStatus::Archived {
        return error_response(
            StatusCode::CONFLICT,
            "an archived Session cannot receive new messages",
        );
    }
    if request.text.trim().is_empty()
        && request.attachments.is_empty()
        && request.staged_attachment_ids.is_empty()
        && request.references.is_empty()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "message text, attachments, and references cannot all be empty",
        );
    }
    if request.text.chars().count() > 1_000_000 {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "message text exceeds 1,000,000 characters",
        );
    }
    let mut attachment_usage = crate::model_input::ModelInputUsage::default();
    for attachment in &request.attachments {
        let encoded = attachment
            .data_base64
            .split_once(',')
            .filter(|(prefix, _)| prefix.starts_with("data:") && prefix.ends_with(";base64"))
            .map(|(_, data)| data)
            .unwrap_or(&attachment.data_base64);
        let bytes = match crate::model_input::decoded_base64_len(encoded) {
            Ok(bytes) => bytes,
            Err(error) => return error_response(StatusCode::BAD_REQUEST, error.to_string()),
        };
        if let Err(error) = attachment_usage.add(bytes) {
            return error_response(StatusCode::PAYLOAD_TOO_LARGE, error.to_string());
        }
    }
    if let Err(error) = crate::model_input::validate_model_input_usage(
        attachment_usage,
        state.runtime.config().model_input.import_limits(),
        "Dashboard message attachment import",
    ) {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, error.to_string());
    }
    let client_message_id = request
        .client_message_id
        .unwrap_or_else(|| api_id("client"));
    if let Err(error) = validate_identifier("client_message_id", &client_message_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let mut attachments = Vec::with_capacity(request.attachments.len());
    for attachment in request.attachments {
        let encoded = attachment
            .data_base64
            .split_once(',')
            .filter(|(prefix, _)| prefix.starts_with("data:") && prefix.ends_with(";base64"))
            .map(|(_, data)| data)
            .unwrap_or(&attachment.data_base64);
        let data = match base64::engine::general_purpose::STANDARD.decode(encoded) {
            Ok(data) => data,
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    format!("attachment '{}' is not valid base64 data", attachment.name),
                )
            }
        };
        attachments.push(MessageAttachmentInput {
            name: attachment.name,
            media_type: attachment.media_type,
            data,
        });
    }
    match state
        .sdk
        .send_message(
            &principal,
            SendMessageCommand {
                response_annotations: request.response_annotations,
                input_destination: request.input_destination,
                session_id,
                text: request.text,
                actor: "User-API".to_string(),
                client_message_id: Some(client_message_id),
                attachments,
                staged_attachment_ids: request.staged_attachment_ids,
                references: request.references,
                harness: request.harness,
                dispatch_mode: request.dispatch_mode,
                model_alias: request.model_alias,
                reasoning_effort: request.reasoning_effort,
                target_id: request.target_id,
            },
        )
        .await
    {
        Ok(receipt) => {
            let status = if receipt.duplicate {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            let trace_id = receipt.event_id.clone();
            let mut response = (
                status,
                Json(SendMessageResponse {
                    accepted: true,
                    duplicate: receipt.duplicate,
                    interrupted: receipt.interrupted,
                    dispatch_mode: receipt.dispatch_mode,
                    event_id: receipt.event_id,
                    client_message_id: receipt.client_message_id,
                }),
            )
                .into_response();
            if let Ok(value) = HeaderValue::from_str(&trace_id) {
                response.headers_mut().insert("x-morphz-trace-id", value);
            }
            response
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_create_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateMessageAttachmentStageRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let stage_id = request
        .stage_id
        .unwrap_or_else(|| api_id("attachment-stage"));
    match state
        .sdk
        .create_message_attachment_stage(
            &principal,
            CreateMessageAttachmentStageCommand {
                session_id,
                stage_id,
                client_message_id: request.client_message_id,
                name: request.name,
                media_type: request.media_type,
                size_bytes: request.size_bytes,
                expected_sha256: request.expected_sha256,
            },
        )
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_list_message_attachment_stages(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<MessageAttachmentStagesQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .list_message_attachment_stages(
            &principal,
            &session_id,
            query.client_message_id.as_deref(),
            query.cursor.as_deref(),
            query.limit.unwrap_or(50),
        )
        .await
    {
        Ok(page) => Json(page).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .inspect_message_attachment_stage(&principal, &session_id, &stage_id)
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_upload_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    body: Body,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let offset = match required_u64_header(&headers, "x-morphz-upload-offset") {
        Ok(offset) => offset,
        Err(response) => return response,
    };
    match state
        .sdk
        .upload_message_attachment_stage(
            &principal,
            &session_id,
            &stage_id,
            offset,
            body.into_data_stream(),
        )
        .await
    {
        Ok(stage) => Json(stage).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_cancel_message_attachment_stage(
    State(state): State<Arc<AppState>>,
    Path((session_id, stage_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .cancel_message_attachment_stage(&principal, &session_id, &stage_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_retry_dialogue_turn(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<RetryDialogueTurnRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let retry_request_id = request.retry_request_id.unwrap_or_else(|| api_id("retry"));
    if let Err(error) = validate_identifier("retry_request_id", &retry_request_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    match state
        .sdk
        .retry_dialogue_turn(
            &principal,
            RetryDialogueTurnCommand {
                session_id,
                root_turn_id,
                expected_thread_revision: request.expected_thread_revision,
                expected_result_event_id: request.expected_result_event_id,
                retry_request_id,
            },
        )
        .await
    {
        Ok(receipt) => {
            let status = if receipt.duplicate {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            (status, Json(json!(receipt))).into_response()
        }
        Err(error) => sdk_error_response(error),
    }
}

/// The authenticated caller of this connection, not the sole "owner" of a
/// Session (which can contain several Principals). Never uses operator bypass.
async fn handle_get_session_principal(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, query.principal_id.as_deref()) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => Json(json!({
            "principal_id": principal.principal_id,
            "session_id": session.id,
            "context_id": session.context_id,
            "capabilities": ["session_turn_control", "session_schedules"],
        }))
        .into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_bind_session_principal(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if state.identity.mode != ServerIdentityMode::TrustedGateway {
        return error_response(
            StatusCode::BAD_REQUEST,
            "default identity mode does not require explicitly claiming a Session",
        );
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .bind_existing_session(principal, &session_id)
        .await
    {
        Ok(session) => Json(json!({ "session": session, "bound": true })).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_session_events(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<EventQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if query.head_only {
        if query.after_sequence.is_some()
            || query.before_sequence.is_some()
            || query.root_turn_id.is_some()
            || query.attempt_id.is_some()
            || query.lane.is_some()
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A Session head is a metadata-only append frontier",
            );
        }
        return match state.runtime.session_event_sequence(&session_id).await {
            Ok(sequence) => {
                Json(json!({"events":[],"latest_sequence":sequence,"next_before_sequence":null}))
                    .into_response()
            }
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    let limit = query.limit.unwrap_or(100).clamp(1, 1_000);
    if query.after_sequence.is_some() && query.before_sequence.is_some() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "after_sequence and before_sequence cannot be used together",
        );
    }
    let read_principal = if query.lane.is_some() {
        match session_lanes_http::principal_scope(
            &state,
            &headers,
            query.principal_id.as_deref(),
            &session_id,
        )
        .await
        {
            Ok(principal) => principal,
            Err(error) => return error,
        }
    } else {
        None
    };
    let read_scope = match session_lanes_http::ReadScope::new(
        &session_id,
        read_principal,
        query.lane.as_deref(),
    ) {
        Ok(scope) => scope,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    match read_scope.available(&state.runtime).await {
        Ok(true) => {}
        Ok(false) => {
            return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    let mut filter = match (SessionEventsQuery {
        session_id,
        after_sequence: query.after_sequence,
        before_sequence: query.before_sequence,
        conversation_only: query.conversation_only,
        limit,
    })
    .into_filter()
    {
        Ok(filter) => filter,
        Err(error) => return sdk_error_response(error),
    };
    read_scope.filter(&mut filter);
    if let Some(root_turn_id) = query.root_turn_id {
        if root_turn_id.is_empty() || root_turn_id.len() > 512 {
            return error_response(StatusCode::BAD_REQUEST, "Invalid root Turn ID");
        }
        filter.root_turn_id = Some(root_turn_id);
    }
    if let Some(attempt_id) = query.attempt_id {
        if attempt_id.is_empty() || attempt_id.len() > 256 || filter.root_turn_id.is_none() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "An attempt ID requires a valid root Turn ID",
            );
        }
        filter.attempt_id = Some(attempt_id);
    }
    match state.runtime.query_events(filter).await {
        Ok(events) => {
            let next_before_sequence = (events.len() == limit)
                .then(|| events.first().and_then(|event| event.sequence))
                .flatten();
            let latest_sequence = events.iter().filter_map(|event| event.sequence).max();
            Json(SessionEventsResponse {
                events,
                next_before_sequence,
                latest_sequence,
            })
            .into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// The Runtime owns chronological Session presentation, while the calling
/// product remains responsible for input-root-level domain authorization.
async fn handle_get_session_timeline(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<SessionTimelineHttpQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    let before = match (query.before_time_micros, query.before_entry_id) {
        (None, None) => None,
        (Some(visible_at_micros), Some(entry_id))
            if !entry_id.is_empty() && entry_id.len() <= 256 =>
        {
            Some(SessionTimelineCursor {
                visible_at_micros,
                entry_id,
            })
        }
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A timeline cursor requires a valid time and entry ID",
            )
        }
    };
    let scope = match crate::lane::TimelineScope::parse_lane_query(query.lane.as_deref()) {
        Ok(scope) => scope,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    let principal_scope = if scope.is_some() {
        if is_operator_authorized(&state, &headers) && query.principal_id.is_none() {
            None
        } else {
            match request_read_principal(&state, &headers, query.principal_id.as_deref()) {
                Ok(principal) => Some(principal.principal_id),
                Err(error) => return sdk_error_response(error),
            }
        }
    } else {
        None
    };
    let limit = query
        .limit
        .unwrap_or(if scope.is_some() { 20 } else { 100 })
        .clamp(
            1,
            if scope.is_some() {
                crate::lane::MAX_PAGE_ROWS
            } else {
                100
            },
        );
    if let Some(crate::lane::TimelineScope::Lane { id }) = scope.as_ref() {
        match state
            .runtime
            .session_lane(&session_id, principal_scope.as_deref(), id)
            .await
        {
            Ok(Some(_)) => {}
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
            }
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
        }
    }
    let page = if let Some(scope) = scope.as_ref() {
        state
            .runtime
            .query_scoped_session_timeline(
                &session_id,
                principal_scope.as_deref(),
                scope,
                before.as_ref(),
                limit + 1,
                query.text_only,
            )
            .await
    } else if query.text_only {
        state
            .runtime
            .query_session_text_timeline(&session_id, before.as_ref(), limit + 1)
            .await
    } else {
        state
            .runtime
            .query_session_timeline(&session_id, before.as_ref(), limit + 1)
            .await
    };
    match page {
        Ok(mut entries) => {
            let mut has_earlier =
                entries.len() > limit || entries.first().is_some_and(|entry| entry.earlier_omitted);
            if entries.len() > limit {
                entries.remove(0);
            }
            if matches!(scope, Some(crate::lane::TimelineScope::Lane { .. })) {
                let mut bytes = 0_usize;
                let mut retained = 0_usize;
                for entry in entries.iter().rev() {
                    let size = match serde_json::to_vec(entry) {
                        Ok(value) => value.len(),
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            )
                        }
                    };
                    if retained == 0 && size > crate::lane::MAX_PAGE_BYTES {
                        return session_lanes_http::boundary_response(
                            &crate::lane::PageBudgetBoundary {
                                entry_id: entry.entry_id.clone(),
                                event_id: entry.event.id.clone(),
                                root_turn_id: entry.root_turn_id.clone(),
                                visible_at_micros: entry.visible_at_micros,
                                display_kind: entry.display_kind.clone(),
                                attempt_id: entry.attempt_id.clone(),
                                final_event: entry.final_event,
                                content_bytes: i64::try_from(size).unwrap_or(i64::MAX),
                            },
                            query.text_only,
                        );
                    }
                    if bytes.saturating_add(size) > crate::lane::MAX_PAGE_BYTES {
                        break;
                    }
                    bytes += size;
                    retained += 1;
                }
                if retained < entries.len() {
                    has_earlier = true;
                    entries.drain(..entries.len() - retained);
                }
            }
            let next_before =
                has_earlier
                    .then(|| entries.first())
                    .flatten()
                    .map(|entry| SessionTimelineCursor {
                        visible_at_micros: entry.visible_at_micros,
                        entry_id: entry.entry_id.clone(),
                    });
            let response = SessionTimelineResponse {
                entries,
                next_before,
                text_only: query.text_only,
                lane: query.lane,
            };
            Json(response).into_response()
        }
        Err(error) => {
            if let Some(boundary) = error.downcast_ref::<crate::lane::PageBudgetBoundary>() {
                return session_lanes_http::boundary_response(boundary, query.text_only);
            }
            error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    }
}

async fn handle_get_session_timeline_entry(
    State(state): State<Arc<AppState>>,
    Path((session_id, entry_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if entry_id.is_empty() || entry_id.len() > 256 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid timeline entry identity");
    }
    match state
        .runtime
        .session_timeline_entry(&session_id, &entry_id)
        .await
    {
        Ok(Some(entry)) => Json(json!({ "entry": entry })).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session timeline entry not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_session_turn_source(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if root_turn_id.is_empty() || root_turn_id.len() > 256 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid execution root identity");
    }
    match state
        .runtime
        .session_root_input(&session_id, &root_turn_id)
        .await
    {
        Ok(input_event) => Json(json!({ "input_event": input_event })).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_event(
    State(state): State<Arc<AppState>>,
    Path((session_id, event_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    match state
        .runtime
        .query_events(crate::memory::QueryFilter {
            event_id: Some(event_id),
            session_id: Some(session_id.clone()),
            ..Default::default()
        })
        .await
    {
        Ok(events) => match events.into_iter().next() {
            Some(event) => match state.runtime.session_event_input(&session_id, &event).await {
                Ok(input_event) => {
                    Json(json!({ "event": event, "input_event": input_event })).into_response()
                }
                Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            },
            None => error_response(StatusCode::NOT_FOUND, "Session event not found"),
        },
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Resolve an accepted input without scanning Session history. Authorization
/// is identical to exact Event reads; a client-supplied message ID is only a
/// lookup key and never grants access to the Event or its presentation data.
async fn handle_get_session_message_by_client_id(
    State(state): State<Arc<AppState>>,
    Path((session_id, client_message_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) =
        authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id).await
    {
        return sdk_error_response(error);
    }
    if client_message_id.is_empty() || client_message_id.len() > 128 {
        return error_response(StatusCode::BAD_REQUEST, "Invalid client message ID");
    }
    match state
        .runtime
        .session_message_event(&session_id, &client_message_id)
        .await
    {
        Ok(Some(event)) => Json(json!({ "event": event })).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session message not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Minimal Thread provenance for a member of this Session. The broader
/// Context Thread detail remains an Operator-only inspection endpoint.
async fn handle_get_session_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_by_id(&session_id, &thread_id)
        .await
    {
        Ok(Some(thread)) if thread.context_id == session.context_id => Json(json!({
            "snapshot": {
                "thread": {
                    "id": thread.id,
                    "session_id": thread.session_id,
                    "context_id": thread.context_id,
                    "root_turn_id": thread.root_turn_id,
                    "revision": thread.revision,
                    "initiating_principal_id": thread.initiating_principal_id,
                    "agent_id": thread.agent_id,
                    "executor_kind": thread.executor_kind,
                    "executor_id": thread.executor_id,
                    // Provenance only, not management completion/origin data.
                    "supervision": {"parent_thread_id": thread.supervision.parent_thread_id},
                }
            }
        }))
        .into_response(),
        Ok(Some(_)) | Ok(None) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_execution_records(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<ExecutionRecordsHttpQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal =
        match request_read_principal(&state, &headers, query.auth.principal_id.as_deref()) {
            Ok(value) => value,
            Err(error) => return sdk_error_response(error),
        };
    let parse_ids = |value: Option<String>| -> Result<Vec<String>, serde_json::Error> {
        value
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map(Option::unwrap_or_default)
    };
    let (roots, threads) = match (parse_ids(query.root_turn_ids), parse_ids(query.thread_ids)) {
        (Ok(roots), Ok(threads)) => (roots, threads),
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Execution record IDs must be JSON string arrays",
            )
        }
    };
    match state
        .sdk
        .session_execution_records(
            &principal.principal_id,
            &session_id,
            crate::runtime::ExecutionRecordsQuery {
                thread_id: query.thread_id,
                thread_ids: threads,
                root_turn_ids: roots,
                include_descendants: query.include_descendants,
                metadata_only: query.metadata_only,
                headers_only: query.headers_only.unwrap_or(true),
                cursor: query.cursor,
                limit: query.limit,
            },
        )
        .await
    {
        Ok(records) => Json(records).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_session_thread_input_source(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadInputSourceHttpQuery>,
) -> Response {
    let auth = query.auth;
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, auth.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_input_source(&session_id, &thread_id)
        .await
    {
        Ok(Some(mut view)) if view.thread.context_id == session.context_id => {
            if query.delegated_source.as_deref() == Some("reader") {
                // A shared Session may have multiple readers. Only the actual
                // initiator, or the local operator, may resolve this origin.
                let initiator = if is_operator_authorized(&state, &headers)
                    && auth.principal_id.is_none()
                {
                    view.thread.initiating_principal_id.clone()
                } else {
                    match request_read_principal(&state, &headers, auth.principal_id.as_deref()) {
                        Ok(principal) => Some(principal.principal_id),
                        Err(error) => return sdk_error_response(error),
                    }
                };
                if initiator.is_some() && view.thread.initiating_principal_id == initiator {
                    match state.runtime.delegated_thread_input(&view).await {
                        Ok(Some(source)) => view.source = Some(source),
                        Ok(None) => {}
                        Err(error) => {
                            return error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                error.to_string(),
                            );
                        }
                    }
                }
            }
            Json(view).into_response()
        }
        Ok(_) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_thread_family(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<ThreadFamilyHttpQuery>,
) -> Response {
    let runtime = state.runtime.clone();
    let read_session_id = session_id.clone();
    read_session_thread_family_response(
        &state,
        &session_id,
        &headers,
        &query,
        |context_id, limit| async move {
            runtime
                .session_thread_family(&context_id, &read_session_id, &thread_id, limit)
                .await
        },
    )
    .await
}

// This private orchestration also makes read-during-revocation deterministic
// in tests without a public hook or a race against the storage scheduler.
async fn read_session_thread_family_response<F, Fut>(
    state: &AppState,
    session_id: &str,
    headers: &HeaderMap,
    query: &ThreadFamilyHttpQuery,
    read: F,
) -> Response
where
    F: FnOnce(String, usize) -> Fut,
    Fut: std::future::Future<
        Output = Result<Option<crate::runtime::ThreadFamily>, crate::runtime::RuntimeError>,
    >,
{
    if !is_authorized(state, headers) {
        return unauthorized_response();
    }
    let limit = query.limit.unwrap_or(64);
    if !(1..=64).contains(&limit) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "Thread family limit must be between 1 and 64",
        );
    }
    let authorize = || {
        authorize_session_read(
            state,
            headers,
            query.auth.principal_id.as_deref(),
            session_id,
        )
    };
    let session = match authorize().await {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let family = match read(session.context_id.clone(), limit).await {
        Ok(Some(family)) => family,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    match authorize().await {
        Ok(current) if current.context_id == session.context_id => Json(family).into_response(),
        Ok(_) => error_response(
            StatusCode::CONFLICT,
            "Session scope changed during Thread family read",
        ),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_get_session_thread_annotations(
    State(state): State<Arc<AppState>>,
    Path((session_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .session_thread_annotations(&session.context_id, &session_id, &thread_id)
        .await
    {
        Ok(Some(projection)) => Json(projection).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Session Thread not found"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_event_attachment(
    State(state): State<Arc<AppState>>,
    Path((session_id, event_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> Response {
    let ticket_auth = if let Some(ticket) = query.ticket.as_deref() {
        match state
            .auth_tickets
            .consume(ticket, AuthTicketPurpose::Resource)
        {
            Some(issued) => Some(issued),
            None => return unauthorized_response(),
        }
    } else {
        if !is_authorized(&state, &headers) {
            return unauthorized_response();
        }
        None
    };
    let session = if let Some(issued) = ticket_auth {
        if issued.is_operator {
            match state.runtime.get_session(&session_id).await {
                Ok(Some(session)) => session,
                Ok(None) => return error_response(StatusCode::NOT_FOUND, "session not found"),
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
        } else {
            let Some(principal) = issued.principal else {
                return unauthorized_response();
            };
            match state
                .sdk
                .get_session(&principal.principal_id, &session_id)
                .await
            {
                Ok(session) => session,
                Err(error) => return sdk_error_response(error),
            }
        }
    } else {
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        }
    };
    let event = match state
        .runtime
        .query_events(QueryFilter {
            event_id: Some(event_id),
            context_id: Some(session.context_id),
            session_id: Some(session.id),
            latest_k: Some(1),
            ..QueryFilter::default()
        })
        .await
    {
        Ok(events) => match events.into_iter().next() {
            Some(event) => event,
            None => {
                return error_response(StatusCode::NOT_FOUND, "attachment Event does not exist")
            }
        },
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let attachment = event
        .payload
        .get("attachments")
        .and_then(serde_json::Value::as_array)
        .and_then(|attachments| {
            attachments.iter().find(|attachment| {
                attachment.get("id").and_then(serde_json::Value::as_str)
                    == Some(attachment_id.as_str())
            })
        });
    let Some(attachment) = attachment else {
        return error_response(
            StatusCode::NOT_FOUND,
            "attachment does not exist in the Event",
        );
    };
    let media_type = attachment
        .get("media_type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("application/octet-stream");
    if !media_type.starts_with("image/")
        && !matches!(
            media_type,
            "application/pdf" | "text/plain" | "text/markdown"
        )
    {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "attachment media type is not previewable",
        );
    }
    let loaded = match crate::model_input::read_stored_attachment(
        &state.runtime.config().background_task.artifact_dir,
        attachment,
    )
    .await
    {
        Ok(loaded) => loaded,
        Err(error) => return error_response(StatusCode::GONE, error.to_string()),
    };
    match Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, loaded.media_type)
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(loaded.data))
    {
        Ok(response) => response,
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_context(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .context_projection(&session.context_id, &session_id)
        .await
    {
        Ok(context) => Json(context).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_session_context_encoding(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let session =
        match authorize_session_read(&state, &headers, query.principal_id.as_deref(), &session_id)
            .await
        {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
    match state
        .runtime
        .context_encoding(&session.context_id, &session_id)
        .await
    {
        Ok(context) => Json(json!({
            "context_id": context.context_id,
            "session_id": context.active_session_id,
            "mind_revision": context.state.version,
            "encoding": context.sexpr,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

impl SessionTurnThreadView {
    pub(crate) fn from_thread(thread: &crate::memory::ThreadRecord) -> Self {
        Self {
            thread_id: thread.id.clone(),
            session_id: thread.session_id.clone(),
            root_turn_id: thread.root_turn_id.clone(),
            revision: thread.revision,
            kind: thread.kind,
            lifecycle: thread.lifecycle,
        }
    }
}

fn session_turn_thread_view(thread: &crate::memory::ThreadRecord) -> Value {
    serde_json::to_value(SessionTurnThreadView::from_thread(thread))
        .expect("SessionTurnThreadView is serializable")
}

async fn handle_create_session_schedule(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<crate::sdk::SessionScheduleRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .create_session_schedule(&principal.principal_id, &session_id, request)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_session_schedule(
    State(state): State<Arc<AppState>>,
    Path((session_id, schedule_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_schedule(&principal.principal_id, &session_id, &schedule_id)
        .await
    {
        Ok(record) => Json(record).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_control_session_schedule(
    State(state): State<Arc<AppState>>,
    Path((session_id, schedule_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<MutateScheduleRequest>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    if let Err(error) = state
        .sdk
        .session_schedule(&principal.principal_id, &session_id, &schedule_id)
        .await
    {
        return sdk_error_response(error);
    }
    if request.action != ScheduleControlAction::Reschedule
        && request.model_selection != Default::default()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "model and reasoning_effort require reschedule",
        );
    }
    let result = match request.action {
        ScheduleControlAction::Reschedule => {
            state
                .runtime
                .reschedule_with_model_selection(
                    &schedule_id,
                    request.expected_revision,
                    request.not_before,
                    request.interval_seconds,
                    request.model_selection,
                )
                .await
        }
        ScheduleControlAction::Pause => {
            state
                .runtime
                .pause_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Resume => {
            state
                .runtime
                .resume_schedule(&schedule_id, request.expected_revision)
                .await
        }
        ScheduleControlAction::Cancel => {
            state
                .runtime
                .cancel_schedule(&schedule_id, request.expected_revision)
                .await
        }
    };
    match result {
        Ok(ScheduleMutation::Updated(record)) => Json(record).into_response(),
        Ok(ScheduleMutation::Conflict { current })
        | Ok(ScheduleMutation::Rejected { current, .. }) => {
            (StatusCode::CONFLICT, Json(current)).into_response()
        }
        Ok(ScheduleMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Schedule not found")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_session_turn_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .session_thread(&principal.principal_id, &session_id, &root_turn_id)
        .await
    {
        Ok(thread) => match state
            .sdk
            .session_input_handoff(&principal.principal_id, &session_id, &root_turn_id)
            .await
        {
            Ok(handoff) => {
                let mut view = session_turn_thread_view(&thread);
                view["input_handoff"] = json!(handoff);
                Json(view).into_response()
            }
            Err(error) => sdk_error_response(error),
        },
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_cancel_session_turn_thread(
    State(state): State<Arc<AppState>>,
    Path((session_id, root_turn_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CancelSessionTurnRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(value) => value,
        Err(error) => return sdk_error_response(error),
    };
    match state
        .sdk
        .cancel_session_thread(
            &principal.principal_id,
            &session_id,
            &root_turn_id,
            request.expected_revision,
        )
        .await
    {
        Ok(ThreadMutation::Updated(thread)) => {
            Json(session_turn_thread_view(&thread)).into_response()
        }
        Ok(ThreadMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(session_turn_thread_view(&current)),
        )
            .into_response(),
        Ok(ThreadMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Session Thread does not exist")
        }
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_cancel_session(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let session = match state
        .sdk
        .get_session(&principal.principal_id, &session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let cancelled_threads = match state
        .runtime
        .cancel_session_durable(&session_id, "Session cancelled from Dashboard")
        .await
    {
        Ok(cancelled) => cancelled,
        Err(error) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
    };
    let was_running = cancelled_threads > 0;
    let payload = vec![
        ("context_id".to_string(), json!(session.context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("principal_id".to_string(), json!(principal.principal_id)),
        ("status".to_string(), json!("cancelled")),
        ("was_running".to_string(), json!(was_running)),
        (
            "text".to_string(),
            json!(if was_running {
                "Current Session execution was cancelled."
            } else {
                "The Session has no running execution; subsequent background wakeups are paused until the next user message."
            }),
        ),
    ]
    .into_iter()
    .collect();
    let event = Event::new(
        api_id("cancel"),
        "User-API".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/cancelled".to_string(),
        payload,
    );
    let _ = state.runtime.publish(event).await;
    Json(json!({ "cancelled": true, "was_running": was_running })).into_response()
}

async fn handle_list_delegations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<DelegationHttpQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let request = crate::memory::delegation_page::DelegationPageQuery {
        context_id: query.context_id,
        session_id: query.session_id,
        include_terminal: query.include_terminal,
        cursor: query.cursor,
        limit: query.limit.unwrap_or(50),
    };
    if let Err(error) = request.validate() {
        return error_response(StatusCode::BAD_REQUEST, error.to_string());
    }
    match state.runtime.delegation_page(&request).await {
        Ok(page) => Json(json!(page)).into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

#[derive(Default, serde::Deserialize)]
struct ListObjectivesQuery {
    context_id: Option<String>,
    session_id: Option<String>,
    #[serde(default)]
    include_terminal: bool,
    cursor: Option<String>,
    limit: Option<usize>,
    metadata_only: Option<bool>,
}

async fn handle_list_objectives(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ListObjectivesQuery>,
) -> Response {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let context_id = if is_operator_authorized(&state, &headers) {
        if let Some(session_id) = query.session_id.as_deref() {
            match state.runtime.get_session(session_id).await {
                Ok(Some(session)) => session.context_id,
                Ok(None) => return error_response(StatusCode::NOT_FOUND, "Session not found"),
                Err(error) => {
                    return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            }
        } else {
            query
                .context_id
                .unwrap_or_else(|| state.default_context_id.clone())
        }
    } else {
        let Some(session_id) = query.session_id.as_deref() else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "A non-Operator objectives query must specify session_id",
            );
        };
        let session = match authorize_session_read(&state, &headers, None, session_id).await {
            Ok(session) => session,
            Err(error) => return sdk_error_response(error),
        };
        if let Some(requested_context) = query.context_id.as_deref() {
            if requested_context != session.context_id {
                return error_response(
                    StatusCode::FORBIDDEN,
                    "Requested context_id does not match the authorized Session",
                );
            }
        }
        session.context_id
    };
    if let Err(error) = validate_identifier("context_id", &context_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let metadata_only = query.metadata_only.unwrap_or(true);
    match state
        .runtime
        .activity_collection_page(&crate::memory::activity_page::ActivityPageQuery {
            context_id,
            collection: crate::memory::activity_page::ActivityCollection::Objectives,
            include_terminal: query.include_terminal,
            cursor: query.cursor,
            limit,
            metadata_only,
        })
        .await
    {
        Ok(page) => Json(json!({
            "objectives": page.objectives,
            "bodies_loaded": !metadata_only,
            "has_more": page.has_more,
            "next_cursor": page.next_cursor,
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_read_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> Response {
    match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => Json(objective).into_response(),
        Err(response) => response,
    }
}

async fn handle_create_objective(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<CreateObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let principal = match request_principal(&state, &headers, None) {
        Ok(principal) => principal,
        Err(error) => return sdk_error_response(error),
    };
    let stated_objective = request.stated_objective.trim().to_string();
    if stated_objective.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "stated_objective must not be empty",
        );
    }
    if request.token_budget == Some(0) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "token_budget must be greater than 0",
        );
    }
    let coordinator = match state
        .sdk
        .get_session(&principal.principal_id, &request.coordinator_session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    let delivery_session_id = request
        .delivery_session_id
        .unwrap_or_else(|| coordinator.id.clone());
    let delivery = match state
        .sdk
        .get_session(&principal.principal_id, &delivery_session_id)
        .await
    {
        Ok(session) => session,
        Err(error) => return sdk_error_response(error),
    };
    if delivery.context_id != coordinator.context_id || delivery.agent_id != coordinator.agent_id {
        return error_response(
            StatusCode::BAD_REQUEST,
            "coordinator and delivery Session must belong to the same Agent/Context",
        );
    }
    let objective_id = request.id.unwrap_or_else(|| api_id("objective"));
    if let Err(error) = validate_identifier("objective_id", &objective_id) {
        return error_response(StatusCode::BAD_REQUEST, error);
    }
    let source_event_id = api_id("objective_request");
    match state
        .sdk
        .create_objective(
            &principal,
            CreateObjectiveCommand {
                model_selection: request.model_selection,
                id: objective_id,
                coordinator_session_id: coordinator.id,
                delivery_session_id: Some(delivery.id),
                parent_objective_id: request.parent_objective_id,
                stated_objective,
                token_budget: request.token_budget,
                source_event_id,
                source_origin: ObjectiveRequestOrigin::Http,
                harness: request.harness,
            },
        )
        .await
    {
        Ok(result) => (StatusCode::CREATED, Json(result)).into_response(),
        Err(error) => sdk_error_response(error),
    }
}

async fn handle_edit_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<EditObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = authorize_objective_request(&state, &headers, &objective_id).await {
        return error;
    }
    let stated_objective = request.stated_objective.trim();
    if stated_objective.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "stated_objective must not be empty",
        );
    }
    match state
        .runtime
        .edit_objective(&objective_id, request.expected_revision, stated_objective)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "edited": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_resume_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let objective = match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => objective,
        Err(error) => return error,
    };
    if !matches!(
        objective.status,
        ObjectiveStatus::Blocked | ObjectiveStatus::Paused
    ) {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Objective is currently '{}'; only blocked or paused Objectives can be resumed explicitly",
                objective.status.as_str()
            ),
        );
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user explicitly resumed the Objective through the Dashboard");
    match state
        .runtime
        .resume_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "resumed": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_pause_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let objective = match authorize_objective_request(&state, &headers, &objective_id).await {
        Ok(objective) => objective,
        Err(error) => return error,
    };
    if objective.status != ObjectiveStatus::Active {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Objective is currently '{}'; only active Objectives can be paused explicitly",
                objective.status.as_str()
            ),
        );
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user explicitly paused the Objective through the Dashboard");
    match state
        .runtime
        .pause_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "paused": true,
            "objective": updated,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// Remove an Objective from the live control plane without erasing its audit
/// history. Internally this is the `cancelled` terminal transition: it stops
/// the current evaluation and prevents the Supervisor from continuing it.
async fn handle_delete_objective(
    State(state): State<Arc<AppState>>,
    Path(objective_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
    Json(request): Json<ResumeObjectiveRequest>,
) -> impl IntoResponse {
    if !is_authorized(&state, &headers) {
        return unauthorized_response();
    }
    if let Err(error) = authorize_objective_request(&state, &headers, &objective_id).await {
        return error;
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .unwrap_or("the user deleted the Objective through the Dashboard");
    match state
        .runtime
        .cancel_objective(&objective_id, request.expected_revision, reason)
        .await
    {
        Ok(ObjectiveMutation::Updated(updated)) => Json(json!({
            "deleted": true,
            "objective_id": updated.id,
            "terminal_status": updated.status,
        }))
        .into_response(),
        Ok(ObjectiveMutation::Conflict { current }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Objective revision conflict; refresh and retry",
                "current": current,
            })),
        )
            .into_response(),
        Ok(ObjectiveMutation::NotFound) => {
            error_response(StatusCode::NOT_FOUND, "Objective does not exist")
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_get_delegation(
    State(state): State<Arc<AppState>>,
    Path(delegation_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    match state.runtime.get_delegation(&delegation_id).await {
        Ok(Some(delegation)) => Json(delegation).into_response(),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "Delegation does not exist"),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

async fn handle_cancel_delegation(
    State(state): State<Arc<AppState>>,
    Path(delegation_id): Path<String>,
    headers: HeaderMap,
    Query(_query): Query<AuthQuery>,
) -> impl IntoResponse {
    if !is_operator_authorized(&state, &headers) {
        return unauthorized_response();
    }
    let delegation = match state.runtime.get_delegation(&delegation_id).await {
        Ok(Some(delegation)) => delegation,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "Delegation does not exist"),
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    if matches!(
        delegation.status,
        DelegationStatus::Completed | DelegationStatus::Failed | DelegationStatus::Cancelled
    ) {
        return error_response(
            StatusCode::CONFLICT,
            format!(
                "Delegation is already terminal with status '{}' and cannot be cancelled",
                delegation.status.as_str()
            ),
        );
    }
    match state.runtime.cancel_delegation_tree(&delegation_id).await {
        Ok(cancelled) => Json(json!({
            "cancelled": true,
            "cancelled_count": cancelled.len(),
            "delegation": cancelled.iter().find(|item| item.id == delegation_id),
            "cancelled_delegations": cancelled
        }))
        .into_response(),
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct WebSocketReadQuery {
    pub(crate) lane: Option<String>,
    #[serde(flatten)]
    pub(crate) auth: AuthQuery,
    #[serde(default)]
    pub(crate) changes_only: bool,
}

async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<WebSocketReadQuery>,
    #[cfg(feature = "remote-store")] gate: Option<
        axum::Extension<Arc<crate::memory::remote::host_lifecycle::HostRequestGate>>,
    >,
) -> impl IntoResponse {
    let WebSocketReadQuery {
        auth: query,
        changes_only,
        lane,
    } = query;
    let ticket_auth = if let Some(ticket) = query.ticket.as_deref() {
        match state.auth_tickets.consume(ticket, AuthTicketPurpose::Ws) {
            Some(issued) => Some(issued),
            None => return unauthorized_response(),
        }
    } else {
        if !is_authorized(&state, &headers) {
            return unauthorized_response();
        }
        None
    };
    let ws_is_operator = ticket_auth
        .as_ref()
        .map(|issued| issued.is_operator)
        .unwrap_or_else(|| is_operator_authorized(&state, &headers));
    let mut ticket_principal: Option<PrincipalAssertion> =
        ticket_auth.and_then(|issued| issued.principal);
    if let Some(session_id) = query.session_id.as_deref() {
        if !ws_is_operator {
            let principal = match ticket_principal.clone() {
                Some(principal) => principal,
                None => match request_principal(&state, &headers, query.principal_id.as_deref()) {
                    Ok(principal) => {
                        ticket_principal = Some(principal.clone());
                        principal
                    }
                    Err(error) => return sdk_error_response(error),
                },
            };
            if let Err(error) = state
                .sdk
                .authorize_session(&principal.principal_id, session_id)
                .await
            {
                return sdk_error_response(error);
            }
        }
    } else if !ws_is_operator {
        return error_response(
            StatusCode::BAD_REQUEST,
            "a non-Operator WebSocket subscription must specify session_id",
        );
    }
    if query.session_id.is_none() && lane.is_some() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "A lane transport requires its Session",
        );
    }
    let principal = if lane.is_some() {
        if ws_is_operator {
            query
                .principal_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned)
        } else {
            ticket_principal.as_ref().map(|p| p.principal_id.clone())
        }
    } else {
        None
    };
    let read_scope = match session_lanes_http::ReadScope::new(
        query.session_id.as_deref().unwrap_or_default(),
        principal,
        lane.as_deref(),
    ) {
        Ok(scope) => scope,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, error),
    };
    match read_scope.available(&state.runtime).await {
        Ok(true) => {}
        Ok(false) => {
            return error_response(StatusCode::NOT_FOUND, "Lane is unavailable in this scope")
        }
        Err(error) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
    #[cfg(feature = "remote-store")]
    let connection_permit = match gate {
        Some(axum::Extension(gate)) => match gate.enter(true) {
            Some(permit) => Some(permit),
            None => return crate::memory::remote::host_lifecycle::parking_response(),
        },
        None => None,
    };
    ws.on_upgrade(move |socket| async move {
        #[cfg(feature = "remote-store")]
        let _connection_permit = connection_permit;
        handle_ws(
            socket,
            state,
            query.session_id,
            query.observe_model_requests && !changes_only,
            changes_only,
            read_scope,
        )
        .await
    })
}

#[cfg(test)]
fn websocket_may_subscribe_globally(state: &AppState, headers: &HeaderMap) -> bool {
    is_operator_authorized(state, headers)
}

fn is_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    is_operator_authorized(state, headers)
        || state
            .gateway_token
            .as_deref()
            .is_some_and(|expected| token_is_authorized(Some(expected), headers))
}

fn is_operator_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    match state.auth_token.as_deref() {
        Some(expected) => token_is_authorized(Some(expected), headers),
        None => {
            state.identity.mode == ServerIdentityMode::Default
                && state.gateway_token.is_none()
                && token_is_authorized(None, headers)
        }
    }
}

fn token_is_authorized(expected: Option<&str>, headers: &HeaderMap) -> bool {
    let Some(expected) = expected else {
        return true;
    };

    // URL query tokens are intentionally never accepted here; browsers must
    // exchange a short-lived one-time ticket via `POST /api/auth/ticket`.
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    bearer == Some(expected)
}

fn dashboard_event_requires_session_touch(event: &Event) -> bool {
    // Provider deltas and model-request snapshots are
    // observability data, not user activity. Replaying them in the Dashboard
    // must not make an otherwise inactive Session look active.
    !matches!(
        event.topic.as_str(),
        "runtime/model_stream"
            | "runtime/model_reasoning_summary"
            | "runtime/model_usage"
            | "runtime/model_attempt_state"
            | "runtime/model_attempt_snapshot"
            | "runtime/model_request_snapshot"
            | "chat/context_inspect"
            | "runtime/terminal_changed"
    )
}

async fn ensure_dashboard_event_session_route(
    runtime: &MorphzRuntime,
    default_agent_id: &str,
    default_context_id: &str,
    identity_mode: ServerIdentityMode,
    session_id: &str,
    declared_context_id: Option<&str>,
    parent_session_id: Option<String>,
) -> Result<(), crate::runtime::RuntimeError> {
    if let Some(existing) = runtime.get_session(session_id).await? {
        if let Some(declared_context_id) = declared_context_id {
            if existing.context_id != declared_context_id {
                return Err(format!(
                    "Event route rejected: Session '{}' belongs to Context '{}', while the Event declares '{}'",
                    session_id, existing.context_id, declared_context_id
                )
                .into());
            }
        }
        return Ok(());
    }

    if identity_mode == ServerIdentityMode::TrustedGateway {
        return Err(
            format!("trusted Gateway mode refuses to create unknown Session '{session_id}' implicitly from an Event").into(),
        );
    }

    // An Event that only carries a Session route cannot authoritatively name a
    // Context. Falling back to `session_id` here used to create Cognitive
    // Contexts named `session_*`, collapsing two distinct domain identities.
    // Default mode may still adopt an unknown local Session, but it must mount
    // it into the configured default Context unless the Event explicitly names
    // another Context.
    let context_id = declared_context_id.unwrap_or(default_context_id);
    let agent_id = match runtime.get_context(context_id).await? {
        Some(context) => context.agent_id,
        None => {
            runtime
                .ensure_context(NewCognitiveContext {
                    id: context_id.to_string(),
                    agent_id: default_agent_id.to_string(),
                    title: if context_id == default_context_id {
                        "Default Cognitive Context".to_string()
                    } else {
                        context_id.to_string()
                    },
                })
                .await?;
            default_agent_id.to_string()
        }
    };
    runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id,
            context_id: context_id.to_string(),
            parent_session_id,
            title: session_id.to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    Ok(())
}

async fn mirror_dashboard_event(
    runtime: &MorphzRuntime,
    broadcast_tx: &broadcast::Sender<Event>,
    default_agent_id: &str,
    default_context_id: &str,
    identity_mode: ServerIdentityMode,
    event: Event,
) -> Result<(), crate::runtime::RuntimeError> {
    // Model stream events are deliberately ephemeral. They must reach the
    // browser with the lowest possible latency and must not mutate durable
    // Session metadata once per token/chunk. Persisted events below still pass
    // through normal routing validation and activity touch.
    if dashboard_event_requires_session_touch(&event) {
        if let Some(session_id) = event
            .payload
            .get("session_id")
            .and_then(|value| value.as_str())
        {
            let declared_context_id = event
                .payload
                .get("context_id")
                .and_then(|value| value.as_str());
            let parent_session_id = event
                .payload
                .get("parent_session_id")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned);
            ensure_dashboard_event_session_route(
                runtime,
                default_agent_id,
                default_context_id,
                identity_mode,
                session_id,
                declared_context_id,
                parent_session_id,
            )
            .await?;
            runtime.touch_session(session_id, event.timestamp).await?;
        }
    }
    let _ = broadcast_tx.send(event);
    Ok(())
}

async fn mirror_durable_dashboard_events(
    runtime: MorphzRuntime,
    broadcast_tx: broadcast::Sender<Event>,
    defaults: ServerDefaults,
    identity_mode: ServerIdentityMode,
    recent_event_ids: Arc<Mutex<RecentDashboardEventIds>>,
    after_sequence: impl Into<crate::memory::event_tail::EventTailCursor>,
    mut changes: tokio::sync::watch::Receiver<u64>,
) {
    let ServerDefaults {
        agent_id: default_agent_id,
        context_id: default_context_id,
    } = defaults;
    let mut cursor = after_sequence.into();
    let mut wait_before_query = true;
    let mut failed = false;
    loop {
        if failed {
            // A failed read/mirror owns bounded retry. Healthy idle never
            // enters this branch and never queries the Store on a timer.
            tokio::time::sleep(DASHBOARD_DURABLE_EVENT_RETRY_DELAY).await;
            failed = false;
        } else if wait_before_query && changes.changed().await.is_err() {
            tracing::error!(
                event_code = "web.websocket.durable_tail_notifications_closed",
                "Durable Event notification source closed"
            );
            return;
        }
        changes.borrow_and_update();
        let page = match runtime
            .read_event_tail_page(&cursor, DASHBOARD_DURABLE_EVENT_BATCH_SIZE)
            .await
        {
            Ok(page) => page,
            Err(error) => {
                tracing::warn!(
                    event_code = "web.websocket.durable_tail_failed",
                    %error,
                    "Durable Dashboard Event tail failed; retaining its cursor for retry"
                );
                failed = true;
                continue;
            }
        };
        wait_before_query = !page.has_more;
        for locator in &page.records {
            if !claim_dashboard_event(&recent_event_ids, &locator.id).await {
                continue;
            }
            let event = match runtime
                .query_events(QueryFilter {
                    event_id: Some(locator.id.clone()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
            {
                Ok(mut events) if events.len() == 1 => events.remove(0),
                Ok(_) => {
                    tracing::error!(event_code="web.websocket.durable_locator_missing",event_id=%locator.id,"Committed Event locator lost its original body");
                    recent_event_ids.lock().await.failed(&locator.id);
                    failed = true;
                    break;
                }
                Err(error) => {
                    tracing::warn!(%error,event_code="web.websocket.durable_locator_read_failed","Retaining Event cursor for retry");
                    recent_event_ids.lock().await.failed(&locator.id);
                    failed = true;
                    break;
                }
            };
            if event.sequence != Some(locator.sequence) {
                recent_event_ids.lock().await.failed(&locator.id);
                failed = true;
                break;
            }
            let event_id = event.id.clone();
            if let Err(error) = mirror_dashboard_event(
                &runtime,
                &broadcast_tx,
                &default_agent_id,
                &default_context_id,
                identity_mode,
                event,
            )
            .await
            {
                recent_event_ids.lock().await.failed(&event_id);
                tracing::warn!(
                    event_code = "web.websocket.durable_event_mirror_failed",
                    %error,
                    "Could not mirror a peer Runtime's durable Event to Dashboard WebSockets"
                );
                failed = true;
                break;
            }
            recent_event_ids.lock().await.completed(&event_id);
        }
        if !failed {
            cursor = page.next;
        }
    }
}

async fn handle_ws(
    socket: WebSocket,
    state: Arc<AppState>,
    session_filter: Option<String>,
    observe_model_requests: bool,
    changes_only: bool,
    read_scope: session_lanes_http::ReadScope,
) {
    let mut rx = state.broadcast_tx.subscribe();
    let observer_id = observe_model_requests
        .then(|| {
            format!(
                "dashboard-ws-{}",
                WEBSOCKET_OBSERVER_COUNTER.fetch_add(1, Ordering::Relaxed) + 1
            )
        })
        .filter(|_| session_filter.is_some());
    if let (Some(observer_id), Some(session_id)) = (&observer_id, &session_filter) {
        state.runtime.request_ephemeral_observation(
            observer_id,
            "runtime/model_request_snapshot",
            session_id,
        );
    }

    handle_ws_connection(
        socket,
        Arc::clone(&state),
        session_filter,
        observe_model_requests,
        changes_only,
        &mut rx,
        read_scope,
    )
    .await;

    if let Some(observer_id) = observer_id {
        state.runtime.clear_ephemeral_observations(&observer_id);
    }
}

fn websocket_event_text(
    event: &Event,
    changes_only: bool,
) -> Result<String, crate::runtime::RuntimeError> {
    if !changes_only {
        return Ok(serde_json::to_string(event)?);
    }
    if event.id.len() > 512 || event.topic.len() > 256 {
        return Err("Event invalidation metadata budget exceeded".into());
    }
    let mut payload = serde_json::Map::new();
    for key in ["context_id", "session_id"] {
        if let Some(value) = event.payload.get(key).and_then(serde_json::Value::as_str) {
            if value.len() > 512 {
                return Err("Event invalidation scope budget exceeded".into());
            }
            payload.insert(key.into(), json!(value));
        }
    }
    if event.topic == "runtime/terminal_changed" {
        for key in [
            "terminal_id",
            "principal_id",
            "root_turn_id",
            "scope_ref",
            "kind",
        ] {
            if let Some(value) = event.payload.get(key).and_then(serde_json::Value::as_str) {
                if value.len() > 512 {
                    return Err("Terminal invalidation metadata budget exceeded".into());
                }
                payload.insert(key.into(), json!(value));
            }
        }
    }
    Ok(serde_json::to_string(
        &json!({"id":event.id,"sequence":event.sequence,"topic":event.topic,"payload":payload}),
    )?)
}

async fn handle_ws_connection(
    mut socket: WebSocket,
    state: Arc<AppState>,
    session_filter: Option<String>,
    observe_model_requests: bool,
    changes_only: bool,
    rx: &mut broadcast::Receiver<Event>,
    mut read_scope: session_lanes_http::ReadScope,
) {
    // Subscribe before reading the durable state. Events committed during the
    // snapshot query remain queued in `rx`, so the client sees a consistent
    // snapshot followed by its incremental suffix instead of losing the
    // transition that raced with reconnect.
    if let Some(session_id) = session_filter.as_deref().filter(|_| {
        !changes_only
            && !matches!(
                read_scope.selected,
                Some(crate::lane::TimelineScope::Lane { .. })
            )
    }) {
        match model_attempt_snapshot_event(&state.runtime, session_id, None, 100).await {
            Ok(mut snapshot) => {
                if read_scope.selected.is_some() {
                    if let Some(attempts) = snapshot
                        .payload
                        .get_mut("attempts")
                        .and_then(serde_json::Value::as_array_mut)
                    {
                        let previous = std::mem::take(attempts);
                        for attempt in previous {
                            if let Some(root) = attempt
                                .get("root_turn_id")
                                .and_then(serde_json::Value::as_str)
                            {
                                match read_scope.root(&state.runtime, root).await {
                                    Ok(true) => attempts.push(attempt),
                                    Ok(false) => {}
                                    Err(_) => return,
                                }
                            }
                        }
                    }
                }
                if let Ok(json_str) = serde_json::to_string(&snapshot) {
                    if socket.send(WsMessage::Text(json_str)).await.is_err() {
                        return;
                    }
                }
            }
            Err(error) => {
                tracing::warn!(event_code = "web.model_attempt_snapshot.rebuild_failed", session_id, %error, "Failed to rebuild the Model Attempt WebSocket snapshot");
            }
        }
    }

    let mut heartbeat = tokio::time::interval(DASHBOARD_WEBSOCKET_HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    // Forward EventBus broadcasts to WebSocket while maintaining the connection heartbeat.
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                // Browser WebSocket implementations answer protocol Pings with
                // Pongs automatically. Besides keeping intermediaries from
                // expiring an otherwise idle Dashboard, a failed send closes
                // the server task so the client can reconnect promptly.
                if socket.send(WsMessage::Ping(Vec::new())).await.is_err() {
                    break;
                }
            }
            // Receive new Events from the broadcast channel and push them to the browser in real time.
            broadcast_msg = rx.recv() => {
                match broadcast_msg {
                    Ok(ev) => {
                        if changes_only && matches!(ev.topic.as_str(), "runtime/model_stream" | "runtime/model_request_snapshot" | "runtime/model_attempt_snapshot") { continue; }
                        if ev.topic == "runtime/model_request_snapshot" && !observe_model_requests {
                            continue;
                        }
                        if let Some(ref expected_session) = session_filter {
                            let event_session = ev
                                .payload
                                .get("session_id")
                                .and_then(|value| value.as_str());
                            if event_session != Some(expected_session.as_str()) {
                                continue;
                            }
                        }
                        match read_scope.event(&state.runtime,&ev).await {Ok(true)=>{if read_scope.authorized(&state).await.is_err(){break;}},Ok(false)=>continue,Err(_)=>break}
                        match websocket_event_text(&ev,changes_only) {
                            Ok(json_str) => if socket.send(WsMessage::Text(json_str)).await.is_err() { break; },
                            Err(error) => {tracing::warn!(%error,event_code="web.websocket.metadata_budget_exceeded","Closing invalidation stream for current-state resynchronization");break;}
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        // Continuing would render a syntactically valid but incomplete
                        // model draft. Drop the connection so the client discards all
                        // transient text and reconnects to the durable snapshot.
                    tracing::warn!(event_code = "web.websocket.events_lagged", skipped, "Dashboard WebSocket lost Events; closing the connection for resynchronization");
                        break;
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
            // Receive browser messages only for keepalive or diagnostics.
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {} // Ignore normal heartbeats and messages.
                }
            }
        }
    }
}

async fn model_attempt_snapshot_event(
    runtime: &MorphzRuntime,
    session_id: &str,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Event, crate::runtime::RuntimeError> {
    let session = runtime
        .get_session(session_id)
        .await?
        .ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
    let page = runtime
        .active_attempt_page(&session.context_id, session_id, cursor, limit)
        .await?;
    let active_activation_ids = page
        .items
        .iter()
        .map(|row| row.id.clone())
        .collect::<HashSet<_>>();
    let mut events = Vec::new();
    for row in page.items {
        let Some(payload) = row.payload else {
            continue;
        };
        let payload = payload
            .as_object()
            .ok_or("active model state has an invalid payload")?
            .clone();
        let timestamp = chrono::DateTime::parse_from_rfc3339(
            row.timestamp
                .as_deref()
                .ok_or("active model state omitted its timestamp")?,
        )?
        .with_timezone(&chrono::Utc);
        events.push(Event {
            id: format!("model-state-{}", row.id),
            sequence: None,
            timestamp,
            actor: "Runtime".into(),
            event_type: "runtime_control".into(),
            topic: "runtime/model_attempt_state".into(),
            payload,
        });
    }
    let attempts = fold_active_model_attempts(events, &active_activation_ids);
    Ok(Event::new(
        format!(
            "model_attempt_snapshot_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ),
        "Runtime-Web".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/model_attempt_snapshot".to_string(),
        [
            ("context_id".to_string(), json!(session.context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempts".to_string(), json!(attempts)),
            ("activation_ids".to_string(), json!(active_activation_ids)),
            ("has_more".to_string(), json!(page.has_more)),
            ("next_cursor".to_string(), json!(page.next_cursor)),
            (
                "complete".to_string(),
                json!(!page.has_more && cursor.is_none()),
            ),
        ]
        .into_iter()
        .collect(),
    ))
}

fn fold_active_model_attempts(
    events: Vec<Event>,
    active_activation_ids: &HashSet<String>,
) -> Vec<serde_json::Value> {
    let mut latest = HashMap::<String, Event>::new();
    for event in events {
        let Some(attempt_id) = event
            .payload
            .get("attempt_id")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        latest.insert(attempt_id.to_string(), event);
    }
    let mut attempts = latest
        .into_values()
        .filter(|event| {
            !event
                .payload
                .get("terminal")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false)
                && event
                    .payload
                    .get("activation_id")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|id| active_activation_ids.contains(id))
        })
        .map(|event| {
            json!({
                "attempt_id": event.payload.get("attempt_id"),
                "activation_id": event.payload.get("activation_id"),
                "thread_id": event.payload.get("thread_id"),
                "root_turn_id": event.payload.get("root_turn_id"),
                "thread_kind": event.payload.get("thread_kind"),
                "objective_id": event.payload.get("objective_id"),
                "state": event.payload.get("state"),
                "continuation_pending": event.payload.get("continuation_pending"),
                "detail": event.payload.get("detail"),
                "timestamp": event.timestamp,
            })
        })
        .collect::<Vec<_>>();
    attempts.sort_by(|left, right| {
        left.get("timestamp")
            .and_then(serde_json::Value::as_str)
            .cmp(&right.get("timestamp").and_then(serde_json::Value::as_str))
    });
    attempts
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn an_inflight_local_mirror_cannot_advance_the_durable_cursor_before_acceptance() {
        let recent = std::sync::Arc::new(tokio::sync::Mutex::new(
            super::RecentDashboardEventIds::default(),
        ));
        assert!(super::claim_dashboard_event(&recent, "TEST-native-event").await);
        let waiting = super::claim_dashboard_event(&recent, "TEST-native-event");
        tokio::pin!(waiting);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(
                std::future::Future::poll(waiting.as_mut(), cx).is_pending()
            ))
            .await
        );
        recent.lock().await.failed("TEST-native-event");
        assert!(
            waiting.await,
            "the original immutable Event can recover after a rejected mirror"
        );
        recent.lock().await.completed("TEST-native-event");
        assert!(!super::claim_dashboard_event(&recent, "TEST-native-event").await);
    }

    mod multi_target_physical;

    use super::*;
    use crate::config::AppConfig;
    use crate::llm::{
        Client, Message, ModelRequestContext, ModelStreamEvent, ModelStreamSender,
        PromptTokenCount, ReasoningEffort, Response, ToolDefinition,
    };
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{ProviderModelCatalogStore as _, ScheduleStore as _, ThreadStore as _};
    use crate::provider::auth::{
        AdapterLoginResult, AdapterLoginStart, AuthAdapter, AuthAdapterRegistry, OAuthCallbackMode,
        OAuthFlowKind, OAuthLoginProgress, OAuthTokenSet, RequestAuthorization,
    };
    use crate::runtime::{RuntimeIdentity, RuntimeToolPolicy};
    use crate::secret_store::{SecretStore, SecretValueBackend};
    use crate::test_sqlite::TempSqliteDb;
    use chrono::{Duration as ChronoDuration, Utc};
    use serde_json::Value;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    #[test]
    fn session_turn_thread_view_distinguishes_dialogue_from_execution_without_exposing_body() {
        use crate::memory::{
            DeliveryStatus, ThreadControlState, ThreadKind, ThreadLifecycle, ThreadRecord,
            ThreadSupervision,
        };
        let now = Utc::now();
        let mut thread = ThreadRecord {
            response_annotations: Default::default(),
            model_alias: None,
            reasoning_effort: None,
            id: "root-thread".into(),
            revision: 2,
            generation: 1,
            agent_id: "private-agent".into(),
            context_id: "private-context".into(),
            session_id: "member-session".into(),
            initiating_principal_id: Some("private-principal".into()),
            root_turn_id: "accepted-root".into(),
            kind: ThreadKind::DialogueTurn,
            lifecycle: ThreadLifecycle::Cancelled,
            control_state: ThreadControlState::Active,
            executor_kind: "agent".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
            result_text: Some("private-result".into()),
            result_event_id: None,
            delivery_status: DeliveryStatus::None,
            delivery_event_id: None,
            created_at: now,
            updated_at: now,
        };
        for kind in [
            ThreadKind::DialogueTurn,
            ThreadKind::Execution,
            ThreadKind::Delivery,
        ] {
            thread.kind = kind;
            let view = session_turn_thread_view(&thread);
            assert_eq!(
                view,
                json!({
                    "thread_id": "root-thread", "session_id": "member-session",
                    "root_turn_id": "accepted-root", "revision": 2,
                    "kind": kind.as_str(), "lifecycle": "cancelled"
                })
            );
            assert_eq!(
                thread.generation, 1,
                "reading never changes the logical generation"
            );
        }
    }

    #[test]
    fn dashboard_event_deduplication_is_bounded_and_retryable() {
        let mut recent = RecentDashboardEventIds::default();
        assert!(recent.insert("event-a"));
        assert!(!recent.insert("event-a"));
        recent.remove("event-a");
        assert!(recent.insert("event-a"));

        for index in 0..=DASHBOARD_RECENT_EVENT_IDS {
            assert!(recent.insert(&format!("event-{index}")));
        }
        assert!(recent.order.len() <= DASHBOARD_RECENT_EVENT_IDS);
        assert!(recent.ids.len() <= DASHBOARD_RECENT_EVENT_IDS);
    }

    #[derive(Default)]
    struct WebTestSecretBackend {
        values: Mutex<BTreeMap<String, String>>,
    }

    impl SecretValueBackend for WebTestSecretBackend {
        fn backend_id(&self) -> &'static str {
            "web_test_memory"
        }

        fn storage_kind(&self) -> &'static str {
            "memory"
        }

        fn put(&self, locator: &str, value: &str) -> Result<(), String> {
            self.values
                .lock()
                .map_err(|_| "web test secret backend poisoned".to_string())?
                .insert(locator.to_string(), value.to_string());
            Ok(())
        }

        fn get(&self, locator: &str) -> Result<Option<String>, String> {
            Ok(self
                .values
                .lock()
                .map_err(|_| "web test secret backend poisoned".to_string())?
                .get(locator)
                .cloned())
        }

        fn delete(&self, locator: &str) -> Result<bool, String> {
            Ok(self
                .values
                .lock()
                .map_err(|_| "web test secret backend poisoned".to_string())?
                .remove(locator)
                .is_some())
        }
    }

    struct WebTestOAuthAdapter {
        id: &'static str,
        flow: OAuthFlowKind,
    }

    #[async_trait::async_trait]
    impl AuthAdapter for WebTestOAuthAdapter {
        fn id(&self) -> &'static str {
            self.id
        }

        fn version(&self) -> &'static str {
            "1"
        }

        fn flow(&self) -> OAuthFlowKind {
            self.flow
        }

        async fn start_login(&self) -> Result<AdapterLoginStart, String> {
            if self.flow == OAuthFlowKind::AuthorizationCodePkce {
                return Ok(AdapterLoginStart {
                    flow: self.flow,
                    callback_mode: OAuthCallbackMode::Loopback,
                    redirect_uri: Some("http://localhost/callback".to_string()),
                    authorization_url: Some(
                        "https://auth.example.test/authorize?state=morphz-test".to_string(),
                    ),
                    verification_uri: None,
                    verification_uri_complete: None,
                    user_code: None,
                    expires_at: Utc::now() + ChronoDuration::minutes(10),
                    poll_interval_secs: 1,
                    state: serde_json::json!({"state": "morphz-test"}),
                });
            }
            Ok(AdapterLoginStart {
                flow: self.flow,
                callback_mode: OAuthCallbackMode::None,
                redirect_uri: None,
                authorization_url: None,
                verification_uri: Some("https://auth.example.test/device".to_string()),
                verification_uri_complete: Some(
                    "https://auth.example.test/device?code=MORPHZ-TEST".to_string(),
                ),
                user_code: Some("MORPHZ-TEST".to_string()),
                expires_at: Utc::now() + ChronoDuration::minutes(10),
                poll_interval_secs: 5,
                state: serde_json::json!({"device_code": "device-test"}),
            })
        }

        async fn continue_login(
            &self,
            _state: &Value,
            completion: OAuthLoginCompletion,
        ) -> Result<AdapterLoginResult, String> {
            match completion {
                OAuthLoginCompletion::Poll => {}
                OAuthLoginCompletion::AuthorizationResponse { response } => {
                    assert_eq!(
                        parse_authorization_response(&response).unwrap(),
                        ("web-code".to_string(), "morphz-test".to_string())
                    );
                }
                other => panic!("unexpected web OAuth completion: {other:?}"),
            }
            Ok(AdapterLoginResult::Complete(Box::new(OAuthTokenSet {
                adapter_id: self.id().to_string(),
                adapter_version: self.version().to_string(),
                access_token: "web-test-access-token".to_string(),
                refresh_token: Some("web-test-refresh-token".to_string()),
                id_token: None,
                token_type: Some("Bearer".to_string()),
                scopes: vec!["model.invoke".to_string()],
                expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
                subject: Some("subject-web-test".to_string()),
                account_id: Some("provider-account-web-test".to_string()),
                email: Some("oauth@example.test".to_string()),
                device_id: None,
                metadata: BTreeMap::new(),
            })))
        }

        async fn refresh(&self, current: &OAuthTokenSet) -> Result<OAuthTokenSet, String> {
            Ok(current.clone())
        }

        fn materialize(&self, token: &OAuthTokenSet) -> Result<RequestAuthorization, String> {
            Ok(RequestAuthorization {
                bearer_token: token.access_token.clone(),
                headers: BTreeMap::new(),
                request_context: BTreeMap::new(),
            })
        }
    }

    #[derive(Default)]
    struct ReplyClient {
        model: std::sync::RwLock<Option<String>>,
        reasoning_effort: std::sync::RwLock<Option<ReasoningEffort>>,
    }

    #[async_trait::async_trait]
    impl Client for ReplyClient {
        fn replace_provider_catalog(&self, _config: &AppConfig) -> Result<(), String> {
            Ok(())
        }

        fn model(&self) -> Option<String> {
            self.model.read().ok().and_then(|value| value.clone())
        }

        fn set_model(&self, model: &str) -> Result<(), String> {
            *self.model.write().unwrap() = Some(model.to_string());
            Ok(())
        }

        fn reasoning_effort(&self) -> Option<ReasoningEffort> {
            self.reasoning_effort.read().map(|value| *value).unwrap()
        }

        fn set_reasoning_effort(&self, effort: Option<ReasoningEffort>) -> Result<(), String> {
            *self.reasoning_effort.write().unwrap() = effort;
            Ok(())
        }

        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
            Ok(Response {
                content: "session-api-reply".to_string(),
                tool_calls: Vec::new(),
            })
        }

        async fn create_completion_measured_stream(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
            _measurement: Option<PromptTokenCount>,
            stream: ModelStreamSender,
        ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
            let _ = stream.send(ModelStreamEvent::Started);
            let _ = stream.send(ModelStreamEvent::ReasoningSummaryDelta {
                text: "provider-authored summary".to_string(),
            });
            let _ = stream.send(ModelStreamEvent::TextDelta {
                text: "session-api-".to_string(),
            });
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            let _ = stream.send(ModelStreamEvent::TextDelta {
                text: "reply".to_string(),
            });
            let _ = stream.send(ModelStreamEvent::Completed);
            Ok(Response {
                content: "session-api-reply".to_string(),
                tool_calls: Vec::new(),
            })
        }
    }

    async fn test_state_at_with_workers(
        path: &std::path::Path,
        start_workers: bool,
    ) -> (Arc<AppState>, MorphzRuntime) {
        test_state_at_with_workers_and_auth(path, start_workers, None).await
    }

    async fn test_state_at_with_workers_and_auth(
        path: &std::path::Path,
        start_workers: bool,
        auth_registry: Option<AuthAdapterRegistry>,
    ) -> (Arc<AppState>, MorphzRuntime) {
        test_state_at_with_workers_auth_and_secrets(path, start_workers, auth_registry, None).await
    }

    async fn test_state_at_with_workers_auth_and_secrets(
        path: &std::path::Path,
        start_workers: bool,
        auth_registry: Option<AuthAdapterRegistry>,
        secret_store: Option<Arc<SecretStore>>,
    ) -> (Arc<AppState>, MorphzRuntime) {
        let mut config = AppConfig::default();
        config.llm.provider = Some("fixture-provider".to_string());
        config.llm.model = "fixture-model".to_string();
        config.llm.models.push("fixture-model".to_string());
        config.providers.insert(
            "fixture-provider".to_string(),
            crate::config::ProviderConfig {
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "http://localhost:8317/v1".to_string(),
                ..crate::config::ProviderConfig::default()
            },
        );
        test_state_at_with_config_auth_and_secrets(
            path,
            start_workers,
            config,
            auth_registry,
            secret_store,
        )
        .await
    }

    async fn test_state_at_with_config_auth_and_secrets(
        path: &std::path::Path,
        start_workers: bool,
        config: AppConfig,
        auth_registry: Option<AuthAdapterRegistry>,
        secret_store: Option<Arc<SecretStore>>,
    ) -> (Arc<AppState>, MorphzRuntime) {
        test_state_at_with_config_client_auth_and_secrets(
            path,
            start_workers,
            config,
            Arc::new(ReplyClient::default()),
            auth_registry,
            secret_store,
        )
        .await
    }

    async fn test_state_at_with_config_client_auth_and_secrets(
        path: &std::path::Path,
        start_workers: bool,
        mut config: AppConfig,
        client: Arc<dyn Client>,
        auth_registry: Option<AuthAdapterRegistry>,
        secret_store: Option<Arc<SecretStore>>,
    ) -> (Arc<AppState>, MorphzRuntime) {
        if config.background_task.artifact_dir == ".morphz/artifacts" {
            config.background_task.artifact_dir = path
                .with_extension("artifacts")
                .to_string_lossy()
                .into_owned();
        }
        let secret_store = secret_store.unwrap_or_else(|| {
            Arc::new(
                SecretStore::new(
                    path.with_extension("managed-secrets.json"),
                    Arc::new(WebTestSecretBackend::default()),
                )
                .unwrap(),
            )
        });
        let mut builder = MorphzRuntime::builder(config, client)
            .database_path(path.to_str().unwrap())
            .identity(RuntimeIdentity {
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                principal_id: "principal-web-test".to_string(),
            })
            .tool_policy(RuntimeToolPolicy {
                context_only: true,
                coding_eval: false,
            })
            .secret_store(secret_store);
        if let Some(registry) = auth_registry {
            builder = builder.provider_auth_registry(registry);
        }
        let runtime = builder.build().await.unwrap();
        if start_workers {
            runtime.start().await.unwrap();
        }
        let (broadcast_tx, _) = broadcast::channel(32);
        let sdk = MorphzSdk::new(runtime.clone());
        let managed_config_path = path.with_extension("managed").join("managed.toml");
        (
            Arc::new(AppState {
                runtime: runtime.clone(),
                sdk,
                broadcast_tx,
                auth_token: None,
                gateway_token: None,
                default_agent_id: "agent-test".to_string(),
                default_context_id: "context-test".to_string(),
                identity: ServerIdentityConfig::default(),
                core_config_path: Some(managed_config_path.clone()),
                managed_config_path: Some(managed_config_path),
                auth_tickets: Arc::new(AuthTicketStore::default()),
                shutting_down: Arc::new(AtomicBool::new(false)),
            }),
            runtime,
        )
    }

    async fn test_state_at(path: &std::path::Path) -> (Arc<AppState>, MorphzRuntime) {
        test_state_at_with_workers(path, true).await
    }

    async fn test_state() -> (TempSqliteDb, Arc<AppState>, MorphzRuntime) {
        let tmp = TempSqliteDb::new().unwrap();
        let path = tmp.path().to_path_buf();
        let (state, runtime) = test_state_at(&path).await;
        (tmp, state, runtime)
    }

    #[tokio::test]
    async fn lane_activity_survives_durable_mirror_winning_before_local_projection() {
        use crate::memory::EventStore;
        let database = TempSqliteDb::new().unwrap();
        // No Server mirror or model workers: both delivery orders are controlled.
        let (state, runtime) = test_state_at_with_workers(database.path(), false).await;
        runtime
            .ensure_agent(crate::memory::NewAgent {
                id: "agent-test".into(),
                title: "TEST mirror ordering".into(),
                root_context_id: "context-test".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(crate::memory::NewCognitiveContext {
                id: "context-test".into(),
                agent_id: "agent-test".into(),
                title: "TEST mirror ordering".into(),
            })
            .await
            .unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "lane-mirror-race".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "TEST lane mirror ordering".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let input = serde_json::json!({
            "io_version":"1", "client_message_id":"mirror-lane",
            "message":{"format":{"id":"morphz.chat","version":"1"},
                "content":{"encoding":"utf8","value":"TEST lane"}},
            "activation":{"dispatch_mode":"parallel"},
            "lane":{"id":"mirror-lane","publish_to_session":false,
                "source":{"key":"test:mirror","title":"TEST source","text":"selected text", "locator":{"kind":"test"}}}
        });
        let input = crate::session_io::Request::parse(
            input.to_string().as_bytes(),
            &crate::session_io::Limits::default(),
        )
        .unwrap();
        let receipt = session
            .send_io_as_principal(input, &runtime.identity().principal_id)
            .await
            .unwrap();
        let response = session_io_http::stream(
            State(state.clone()),
            Path(session.id().into()),
            HeaderMap::new(),
            Query(serde_json::from_value(json!({"lane":"mirror-lane"})).unwrap()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = response.into_body().into_data_stream();
        async fn until(
            body: &mut (impl futures_util::Stream<Item = Result<axum::body::Bytes, axum::Error>>
                      + Unpin),
            needle: &str,
        ) -> String {
            let mut received = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while !received.contains(needle) {
                    let bytes = body.next().await.expect("SSE closed").unwrap();
                    received.push_str(&String::from_utf8_lossy(&bytes));
                    assert!(received.len() <= 64 * 1024, "bounded fixture SSE body");
                }
            })
            .await
            .unwrap_or_else(|_| panic!("SSE missing {needle}: {received}"));
            received
        }
        assert!(until(&mut body, "stream.opened")
            .await
            .contains("\"phase\":\"waiting\""));
        let event = |id: &str, topic: &str| {
            Event::new(
                id.into(),
                "TEST".into(),
                "runtime_control".into(),
                topic.into(),
                serde_json::from_value(
                    json!({"context_id":"context-test", "session_id":session.id(),
                "root_turn_id":receipt.id, "state":"reasoning", "terminal":false}),
                )
                .unwrap(),
            )
        };
        let phase = event("mirror-reasoning", "runtime/model_attempt_state");
        let marker = event("mirror-read-barrier", "runtime/execution_probe");
        let store = SqliteStore::new(database.path().to_str().unwrap())
            .await
            .unwrap();
        store.append(phase.clone()).await.unwrap();
        store.append(marker.clone()).await.unwrap();
        // The real durable copies have no process-local activity-change bit.
        // A later durable marker proves the stream consumed this path first.
        assert!(!phase
            .payload
            .contains_key("session_io_lane_activity_changed"));
        state.broadcast_tx.send(phase.clone()).unwrap();
        state.broadcast_tx.send(marker).unwrap();
        until(&mut body, "mirror-read-barrier").await;
        // The already-committed immutable Event is now observed locally, but
        // the mirror's Event-ID deduplication suppresses its second broadcast.
        runtime.publish(phase).await.unwrap();
        let changed = until(&mut body, "\"phase\":\"reasoning\"").await;
        assert!(changed.contains("lane.activity"));
        assert!(changed.contains("\"inputId\":\"mirror-lane\""));
    }

    #[test]
    fn terminal_changes_only_frames_expose_scope_metadata_without_screen_bytes() {
        let event=Event::new("terminal-hint".into(),"runtime/terminal".into(),"runtime/terminal_changed".into(),"runtime/terminal_changed".into(),json!({"session_id":"session","context_id":"context","terminal_id":"terminal","principal_id":"human","scope_ref":"scope","kind":"output","text":"X".repeat(100000),"screen":{"text":"untrusted bytes"}}).as_object().unwrap().clone());
        let hint = websocket_event_text(&event, true).unwrap();
        assert!(hint.len() < 1024);
        let value: serde_json::Value = serde_json::from_str(&hint).unwrap();
        assert_eq!(
            value["payload"],
            json!({"session_id":"session","context_id":"context","terminal_id":"terminal","principal_id":"human","scope_ref":"scope","kind":"output"})
        );
        assert!(!dashboard_event_requires_session_touch(&event));
    }

    #[test]
    fn websocket_change_hints_never_serialize_event_bodies() {
        let mut payload = serde_json::Map::new();
        payload.insert("context_id".into(), json!("context-one"));
        payload.insert("session_id".into(), json!("session-one"));
        payload.insert("text".into(), json!("PRIVATE".repeat(100_000)));
        let event = Event::new(
            "bounded-hint".into(),
            "fixture".into(),
            "test".into(),
            "runtime/thread_completed".into(),
            payload,
        );
        let hint = websocket_event_text(&event, true).unwrap();
        assert!(hint.len() < 2048);
        assert!(!hint.contains("PRIVATE"));
        let value: serde_json::Value = serde_json::from_str(&hint).unwrap();
        assert_eq!(value["payload"]["session_id"], "session-one");
        assert_eq!(value["payload"].as_object().unwrap().len(), 2);
        assert!(websocket_event_text(&event, false)
            .unwrap()
            .contains("PRIVATE"));
    }

    #[tokio::test]
    async fn session_approval_http_requires_gateway_auth_before_principal_assertion() {
        let dir = tempfile::tempdir().unwrap();
        let (mut state, runtime) =
            test_state_at_with_workers(&dir.path().join("store.sqlite"), false).await;
        let state_mut = Arc::get_mut(&mut state).unwrap();
        state_mut.auth_token = Some("test-admin".into());
        state_mut.gateway_token = Some("test-gateway".into());
        state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
        runtime
            .ensure_agent(crate::memory::NewAgent {
                id: "agent-test".into(),
                title: "Test".into(),
                root_context_id: "context-test".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(crate::memory::NewCognitiveContext {
                id: "context-test".into(),
                agent_id: "agent-test".into(),
                title: "Test".into(),
            })
            .await
            .unwrap();
        runtime
            .create_session_for_principal(
                NewSession {
                    id: "approval-http-session".into(),
                    agent_id: "agent-test".into(),
                    context_id: "context-test".into(),
                    title: "Test".into(),
                    parent_session_id: None,
                    mount_kind: SessionMountKind::ExistingContext,
                },
                PrincipalAssertion {
                    principal_id: "alice".into(),
                    provider_id: "test".into(),
                    assurance: "test".into(),
                    display_name: None,
                },
            )
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-morphz-principal", "alice".parse().unwrap());
        assert_eq!(
            handle_session_pending_approvals(
                State(state.clone()),
                Path("approval-http-session".into()),
                Query(Default::default()),
                headers.clone()
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            handle_session_approval(
                State(state.clone()),
                Path(("approval-http-session".into(), "any-approval".into())),
                headers.clone()
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            handle_session_approval_decision(
                State(state.clone()),
                Path(("approval-http-session".into(), "any-approval".into())),
                headers.clone(),
                Json(crate::runtime::SessionApprovalCommand {
                    expected_revision: 1,
                    decision: crate::runtime::SessionApprovalChoice::AllowOnce
                })
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        headers.insert(
            header::AUTHORIZATION,
            "Bearer test-gateway".parse().unwrap(),
        );
        assert_eq!(
            handle_session_pending_approvals(
                State(state.clone()),
                Path("approval-http-session".into()),
                Query(Default::default()),
                headers.clone()
            )
            .await
            .status(),
            StatusCode::OK
        );
        // A user gateway still cannot access the operator-wide list.
        assert_eq!(
            handle_list_approvals(
                State(state.clone()),
                headers.clone(),
                Query(PendingApprovalQuery::default())
            )
            .await
            .into_response()
            .status(),
            StatusCode::UNAUTHORIZED
        );
        headers.insert("x-morphz-principal", "bob".parse().unwrap());
        assert_eq!(
            handle_session_pending_approvals(
                State(state.clone()),
                Path("approval-http-session".into()),
                Query(Default::default()),
                headers
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
    }

    async fn routed_completion_for_session(
        runtime: &MorphzRuntime,
        client: &crate::provider::routing::RoutedClient,
        session_id: &str,
        prompt: &str,
    ) -> Response {
        let identity = runtime.identity().clone();
        runtime
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: identity.agent_id,
                context_id: identity.context_id.clone(),
                parent_session_id: None,
                title: "Provider route test".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let binding = client
            .bind_model_attempt(&ModelRequestContext {
                context_id: identity.context_id,
                session_id: session_id.to_string(),
                attempt_id: format!("provider-route-test:{session_id}"),
                objective_id: None,
                required_capabilities: Vec::new(),
            })
            .await
            .unwrap();
        let (stream, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let drain = tokio::spawn(async move { while receiver.recv().await.is_some() {} });
        let response = client
            .create_completion_bound_stream(
                &binding,
                vec![Message {
                    role: "user".to_string(),
                    content: prompt.to_string(),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                Vec::new(),
                None,
                stream,
            )
            .await
            .unwrap();
        drain.abort();
        response
    }

    #[test]
    fn dashboard_auth_accepts_local_no_token_mode() {
        assert!(token_is_authorized(None, &HeaderMap::new()));
    }

    #[test]
    fn tokenless_loopback_cors_accepts_only_loopback_web_origins() {
        for origin in [
            "http://localhost:5173",
            "http://127.0.0.1:3000",
            "http://[::1]:8080",
        ] {
            assert!(is_loopback_web_origin(&origin.parse().unwrap()), "{origin}");
        }
        for origin in ["https://example.com", "null", "not-an-origin"] {
            assert!(
                !is_loopback_web_origin(&origin.parse().unwrap()),
                "{origin}"
            );
        }
    }

    #[tokio::test]
    async fn api_errors_have_one_stable_envelope_and_hide_internal_details() {
        let bad_request = error_response(StatusCode::BAD_REQUEST, "bad input");
        let body = axum::body::to_bytes(bad_request.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "invalid_argument");
        assert_eq!(value["error"]["message"], "bad input");

        let internal = error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "database password and implementation detail",
        );
        let body = axum::body::to_bytes(internal.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "internal");
        assert_eq!(
            value["error"]["message"],
            "The server could not complete the request"
        );
        assert!(!body
            .windows("database password".len())
            .any(|window| window == b"database password"));

        let unavailable = sdk_error_response(SdkError::new(
            SdkErrorCode::Unavailable,
            "Edge pairing storage is temporarily unavailable; retry the same request",
        ));
        assert_eq!(unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(unavailable.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "unavailable");
        assert_ne!(value["error"]["code"], "unauthorized");

        let extractor_rejection = normalize_api_error_response(
            "/api/objectives",
            (StatusCode::BAD_REQUEST, "Failed to deserialize JSON").into_response(),
        );
        assert_eq!(
            extractor_rejection
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("application/json")
        );
        let body = axum::body::to_bytes(extractor_rejection.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "invalid_argument");
        assert_eq!(value["error"]["message"], "Invalid request");
        assert!(!body
            .windows("deserialize".len())
            .any(|window| window == b"deserialize"));

        let dashboard_error = normalize_api_error_response(
            "/assets/missing.js",
            (StatusCode::NOT_FOUND, "asset missing").into_response(),
        );
        let body = axum::body::to_bytes(dashboard_error.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"asset missing");
    }

    #[tokio::test]
    async fn status_declares_http_and_sdk_contract_versions() {
        let (_database, state, _) = test_state().await;
        let response = handle_status(State(state), HeaderMap::new(), Query(AuthQuery::default()))
            .await
            .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["api_contract_version"], "1");
        assert_eq!(
            value["sdk_contract_version"],
            crate::sdk::SDK_CONTRACT_VERSION
        );
    }

    #[tokio::test]
    async fn observability_endpoints_require_operator_auth_and_export_metrics() {
        let (_database, mut state, runtime) = test_state().await;
        Arc::get_mut(&mut state).unwrap().auth_token = Some("metrics-secret".to_string());
        runtime.observability().record_turn_stage(
            "msg-observability-test",
            Some("context-test"),
            Some("session-test"),
            "context.build",
            std::time::Duration::from_millis(125),
            "ok",
            None,
        );

        let unauthorized = handle_prometheus_metrics(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer metrics-secret"),
        );
        let response = handle_prometheus_metrics(
            State(Arc::clone(&state)),
            headers.clone(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = std::str::from_utf8(&body).unwrap();
        assert!(body.contains("morphz_turn_stage_duration_seconds_bucket"));
        assert!(!body.contains("msg-observability-test"));

        let response = handle_turn_trace(
            State(state),
            Path("msg-observability-test".to_string()),
            headers,
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["root_turn_id"], "msg-observability-test");
        assert_eq!(value["stages"][0]["stage"], "context.build");
    }

    #[tokio::test]
    async fn system_prompt_endpoint_exposes_the_authoritative_profile_content_and_hash() {
        let (_database, state, _) = test_state().await;
        let response =
            handle_get_system_prompt(State(state), HeaderMap::new(), Query(AuthQuery::default()))
                .await
                .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        let inspection =
            crate::orchestrator::orchestrator::production_system_prompt_inspection().unwrap();
        assert_eq!(payload["profile"], inspection.profile);
        assert_eq!(payload["content"], inspection.content);
        assert_eq!(payload["stable"], true);
        assert_eq!(payload["bytes"], inspection.content.len());
        assert_eq!(payload["chars"], inspection.content.chars().count());
        assert_eq!(
            payload["sha256"],
            format!("sha256:{:x}", Sha256::digest(inspection.content.as_bytes()))
        );
    }

    #[tokio::test]
    async fn live_harness_install_is_authenticated_bounded_and_idempotent() {
        let directory = tempfile::tempdir().unwrap();
        let (mut state, runtime) =
            test_state_at_with_workers(&directory.path().join("hot-install.sqlite"), false).await;
        let state_mut = Arc::get_mut(&mut state).unwrap();
        state_mut.auth_token = Some("operator-install".into());
        state_mut.gateway_token = Some("gateway-install".into());
        let source = r#"
          (manifest (id hot-install) (version "1.0.0") (title "Hot install") (capabilities (tools)))
          (contract (identity "Synthetic HTTP install"))
          (eval (returns String) "Installed without activation")
        "#;
        let package =
            crate::harness_package::HarnessPackage::from_source("test.hns", source).unwrap();
        let hash = package.artifact_hash.clone();
        let request = |source: &str, hash: Option<String>| {
            Json(InstallHarnessPackageRequest {
                source: source.into(),
                artifact_hash: hash,
            })
        };
        for token in [None, Some("gateway-install")] {
            let mut headers = HeaderMap::new();
            if let Some(token) = token {
                headers.insert(
                    header::AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
                );
            }
            assert_eq!(
                handle_install_harness_package(
                    State(Arc::clone(&state)),
                    headers,
                    request(source, None)
                )
                .await
                .status(),
                StatusCode::UNAUTHORIZED
            );
        }
        assert!(runtime.harnesses().iter().all(|h| h.id != "hot-install"));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer operator-install"),
        );
        assert_eq!(
            handle_install_harness_package(
                State(Arc::clone(&state)),
                headers.clone(),
                request(source, Some("sha256:wrong".into()))
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            handle_install_harness_package(
                State(Arc::clone(&state)),
                headers.clone(),
                request("(manifest broken)", None)
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        let oversized = "x".repeat(crate::harness_package::MAX_HARNESS_INSTALL_SOURCE_BYTES + 1);
        assert_eq!(
            handle_install_harness_package(
                State(Arc::clone(&state)),
                headers.clone(),
                request(&oversized, None)
            )
            .await
            .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        for _ in 0..2 {
            let response = handle_install_harness_package(
                State(Arc::clone(&state)),
                headers.clone(),
                request(source, Some(hash.clone())),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 16384)
                .await
                .unwrap();
            let receipt: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(receipt["harness"]["id"], "hot-install");
            assert_eq!(receipt["artifact_hash"], hash);
        }
        let changed = source.replace("Installed without activation", "Changed same version");
        assert_eq!(
            handle_install_harness_package(
                State(Arc::clone(&state)),
                headers.clone(),
                request(&changed, None)
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            state
                .sdk
                .get_harness("hot-install", "1.0.0")
                .unwrap()
                .version,
            "1.0.0"
        );
        let catalog = runtime
            .query_events(QueryFilter {
                topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            catalog
                .iter()
                .filter(|event| event.payload.get("harness_id") == Some(&json!("hot-install")))
                .count(),
            1
        );
        assert!(runtime
            .query_events(QueryFilter {
                topic: Some("chat/infer_request".into()),
                ..Default::default()
            })
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn session_io_capabilities_reports_live_exact_harnesses() {
        let (_database, state, runtime) = test_state().await;
        let response =
            session_io_http::capabilities(State(Arc::clone(&state)), HeaderMap::new()).await;
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let before: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!before["harnesses"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["id"] == "readiness-test"));
        let package = crate::harness_package::HarnessPackage::from_source(
            "readiness.hns",
            r#"
            (manifest (id readiness-test) (version "1.2.3") (title "Readiness") (capabilities (tools read)))
            (contract (identity "Synthetic test"))
            (eval (requires (tools read)) (call read (path "README.md")))
        "#,
        )
        .unwrap();
        runtime.register_harness_package(package).await.unwrap();
        let response = session_io_http::capabilities(State(state), HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let after: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(after["harnesses"]
            .as_array()
            .unwrap()
            .contains(&json!({"id":"readiness-test","version":"1.2.3","title":"Readiness"})));
        assert_eq!(after["retained_harnesses"], json!([]));
        assert_eq!(before["formats"], after["formats"]);
    }

    #[tokio::test]
    async fn harness_upgrade_exposes_current_and_retained_separately_and_collects_after_completion()
    {
        let directory = tempfile::tempdir().unwrap();
        let (state, runtime) =
            test_state_at_with_workers(&directory.path().join("store.sqlite"), false).await;
        runtime
            .ensure_agent(crate::memory::NewAgent {
                id: "agent-test".into(),
                title: "TEST retention".into(),
                root_context_id: "context-test".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(crate::memory::NewCognitiveContext {
                id: "context-test".into(),
                agent_id: "agent-test".into(),
                title: "TEST retention".into(),
            })
            .await
            .unwrap();
        let session = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("retention-http-session".into()),
                agent_id: None,
                parent_session_id: None,
                title: Some("TEST retention".into()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(session.status(), StatusCode::CREATED);
        let source = r#"
          (manifest (id retention-http) (version "1.0.0") (title "Retention") (capabilities (tools)))
          (contract (identity "TEST retention"))
          (infer (requires (tools)) "No effects")
        "#;
        runtime
            .register_harness_package(
                crate::harness_package::HarnessPackage::from_source("retention.hns", source)
                    .unwrap(),
            )
            .await
            .unwrap();
        let create = |id: &str| CreateObjectiveRequest {
            model_selection: Default::default(),
            id: Some(id.into()),
            coordinator_session_id: "retention-http-session".into(),
            delivery_session_id: None,
            parent_objective_id: None,
            stated_objective: "TEST retention".into(),
            token_budget: None,
            harness: Some(ExactHarnessRef {
                id: "retention-http".into(),
                version: "1.0.0".into(),
            }),
        };
        let created = handle_create_objective(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(create("retention-http-objective")),
        )
        .await
        .into_response();
        assert_eq!(created.status(), StatusCode::CREATED);
        let objective = runtime
            .get_objective("retention-http-objective")
            .await
            .unwrap()
            .unwrap();
        let binding = runtime
            .objective_harness_binding(&objective.id)
            .await
            .unwrap()
            .unwrap();
        let installed = handle_install_harness_package(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Json(InstallHarnessPackageRequest {
                source: source.replace("1.0.0", "2.0.0"),
                artifact_hash: None,
            }),
        )
        .await;
        assert_eq!(installed.status(), StatusCode::OK);
        let unchanged = runtime.get_objective(&objective.id).await.unwrap().unwrap();
        assert_eq!(unchanged.status, objective.status);
        assert_eq!(
            unchanged.revision, objective.revision,
            "Hot installation does not pause, complete or rebind admitted work"
        );
        assert_eq!(
            state
                .sdk
                .list_harnesses()
                .iter()
                .find(|h| h.id == "retention-http")
                .unwrap()
                .version,
            "2.0.0"
        );
        assert_eq!(state.sdk.retained_harnesses()[0].version, "1.0.0");
        let capabilities =
            session_io_http::capabilities(State(Arc::clone(&state)), HeaderMap::new()).await;
        let body = axum::body::to_bytes(capabilities.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert!(value["harnesses"]
            .as_array()
            .unwrap()
            .contains(&json!({"id":"retention-http","version":"2.0.0","title":"Retention"})));
        assert_eq!(
            value["retained_harnesses"],
            json!([{"id":"retention-http","version":"1.0.0","title":"Retention"}])
        );
        assert_eq!(
            runtime
                .objective_harness_binding(&objective.id)
                .await
                .unwrap()
                .unwrap(),
            binding
        );
        assert_eq!(
            runtime
                .bind_objective_harness(&objective.id, "retention-http", "1.0.0")
                .await
                .unwrap(),
            binding
        );
        let rejected = handle_create_objective(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(create("rejected-retired-objective")),
        )
        .await
        .into_response();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
        let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(std::str::from_utf8(&rejected_body)
            .unwrap()
            .contains("Harness 'retention-http@1.0.0' is not registered"));
        assert!(runtime
            .get_objective("rejected-retired-objective")
            .await
            .unwrap()
            .is_none());
        let history = runtime
            .query_events(QueryFilter {
                topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
                ..Default::default()
            })
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let paused = runtime.get_objective(&objective.id).await.unwrap().unwrap();
        let cancellation = runtime
            .cancel_objective(&paused.id, paused.revision, "TEST complete")
            .await
            .unwrap();
        let after_cancellation = runtime.get_objective(&objective.id).await;
        // Exercise automatic maintenance, not a manual collection call.
        let collected = tokio::time::timeout(std::time::Duration::from_secs(12), async {
            loop {
                if state.sdk.retained_harnesses().is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await;
        if collected.is_err() {
            // Failure-only diagnostics for this isolated synthetic database.
            // Do not collect manually, stop workers, or mutate the facts that
            // determine retention. One read-only SQL statement captures all
            // relations from one SQLite snapshot, not mixed-time API reads.
            use sqlx::Connection;
            let snapshot = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                let options = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(directory.path().join("store.sqlite"))
                    .create_if_missing(false)
                    .read_only(true)
                    .busy_timeout(std::time::Duration::from_secs(1));
                let mut connection = sqlx::SqliteConnection::connect_with(&options).await?;
                let result = sqlx::query_scalar::<_, String>(
                    r#"
                        SELECT json_object(
                          'objectives', (SELECT json_group_array(json_object(
                            'id', id, 'revision', revision, 'generation', generation,
                            'status', status, 'reason', status_reason,
                            'active_evaluation_id', active_evaluation_id,
                            'lease', evaluation_lease_expires_at, 'updated_at', updated_at
                          )) FROM objectives),
                          'threads', (SELECT json_group_array(json_object(
                            'id', id, 'root', root_turn_id, 'revision', revision,
                            'generation', generation, 'status', status,
                            'control', control_state, 'executor', executor_kind,
                            'executor_id', executor_id, 'supervisor', supervisor_kind,
                            'supervisor_id', supervisor_id,
                            'supervision_generation', supervision_generation,
                            'origin_evaluation_id', origin_evaluation_id,
                            'parent', parent_thread_id, 'result_event', result_event_id,
                            'updated_at', updated_at
                          )) FROM threads),
                          'activations', (SELECT json_group_array(json_object(
                            'id', id, 'root', root_turn_id, 'revision', revision,
                            'generation', generation, 'status', status,
                            'trigger', trigger_event_id, 'parent', parent_activation_id,
                            'claimed_by', claimed_by, 'lease', lease_expires_at,
                            'updated_at', updated_at
                          )) FROM thread_activations),
                          'plans', (SELECT json_group_array(json_object(
                            'id', id, 'revision', revision, 'status', status,
                            'activation', activation_id, 'thread', thread_id,
                            'objective_id', objective_id,
                            'objective_evaluation_id', objective_evaluation_id,
                            'harness_id', harness_id, 'harness_version', harness_version,
                            'pending_kind', pending_kind, 'pending_id', pending_id,
                            'error', error, 'updated_at', updated_at
                          )) FROM plan_executions),
                          'schedules', (SELECT json_group_array(json_object(
                            'id', id, 'thread', thread_id, 'source', source_turn_id,
                            'status', status, 'updated_at', updated_at
                          )) FROM schedules),
                          'event_count', (SELECT count(*) FROM events),
                          'events_latest_256', (SELECT json_group_array(json_object(
                            'sequence', rowid, 'id', id, 'topic', topic,
                            'timestamp', timestamp, 'payload', json(payload)
                          )) FROM (SELECT rowid, * FROM events ORDER BY rowid DESC LIMIT 256))
                        )
                    "#,
                )
                .fetch_one(&mut connection)
                .await;
                let closed = connection.close().await;
                Ok::<_, sqlx::Error>((result, closed))
            })
            .await;
            eprintln!(
                "HARNESS_RETENTION_TIMEOUT before_cancel={paused:?} cancellation={cancellation:?} after_cancel={after_cancellation:?} retained={:?} snapshot={snapshot:?}",
                state.sdk.retained_harnesses(),
            );
        }
        collected.unwrap();
        assert_eq!(
            runtime
                .objective_harness_binding(&objective.id)
                .await
                .unwrap()
                .unwrap(),
            binding
        );
        let after = runtime
            .query_events(QueryFilter {
                topic: Some(crate::harness_package::HARNESS_PACKAGE_TOPIC.into()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(history).unwrap(),
            serde_json::to_value(after).unwrap()
        );
    }

    #[tokio::test]
    async fn harness_malformed_unfinished_reference_defers_collection_without_failing_install_or_startup(
    ) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("store.sqlite");
        let (_, runtime) = test_state_at_with_workers(&path, false).await;
        let source = r#"
          (manifest (id retention-invalid) (version "1.0.0") (title "Retention") (capabilities (tools)))
          (contract (identity "TEST invalid retention"))
          (infer (requires (tools)) "No effects")
        "#;
        runtime
            .register_harness_package(
                crate::harness_package::HarnessPackage::from_source("retention.hns", source)
                    .unwrap(),
            )
            .await
            .unwrap();
        let store = crate::memory::sqlite::SqliteStore::new(path.to_str().unwrap())
            .await
            .unwrap();
        crate::memory::EventStore::append(
            &store,
            Event::new(
                "TEST-invalid-retention-binding".into(),
                "runtime".into(),
                "harness_binding".into(),
                "runtime/evaluation_harness_binding".into(),
                json!({"evaluation_id":"unknown-owner", "harness_id":"retention-invalid"})
                    .as_object()
                    .unwrap()
                    .clone(),
            ),
        )
        .await
        .unwrap();
        runtime
            .register_harness_package(
                crate::harness_package::HarnessPackage::from_source(
                    "retention-2.hns",
                    &source.replace("1.0.0", "2.0.0"),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(runtime.harnesses()[0].version, "2.0.0");
        assert_eq!(runtime.retained_harnesses()[0].version, "1.0.0");
        assert!(runtime.collect_unused_harnesses().await.is_err());
        let history = runtime.query_events(QueryFilter::default()).await.unwrap();
        drop(runtime);
        let (_, restarted) = test_state_at_with_workers(&path, false).await;
        assert_eq!(restarted.harnesses()[0].version, "2.0.0");
        assert_eq!(restarted.retained_harnesses()[0].version, "1.0.0");
        assert!(restarted.collect_unused_harnesses().await.is_err());
        assert_eq!(
            restarted
                .query_events(QueryFilter::default())
                .await
                .unwrap(),
            history
        );
    }

    #[tokio::test]
    async fn objective_http_creation_atomically_binds_exact_harness() {
        // This contract is HTTP atomic binding/editing. Live evaluation owns
        // its own lifecycle tests; a running supervisor can legitimately
        // advance the CAS revision between the read and edit below.
        let database = TempSqliteDb::new().unwrap();
        let (state, runtime) = test_state_at_with_workers(database.path(), false).await;
        runtime
            .ensure_agent(NewAgent {
                id: "agent-test".into(),
                title: "Test".into(),
                root_context_id: "context-test".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-test".into(),
                agent_id: "agent-test".into(),
                title: "Test".into(),
            })
            .await
            .unwrap();
        let session_response = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("harness-http-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Harness HTTP".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(session_response.status(), StatusCode::CREATED);
        let package = crate::harness_package::HarnessPackage::from_source(
            "http-test.hns",
            r#"
                (manifest
                  (id http-test)
                  (version "1.2.3")
                  (title "HTTP Test")
                  (capabilities (tools read)))
                (contract (identity "http-test"))
                (eval
                  (requires (tools read))
                  (call read (path "README.md")))
            "#,
        )
        .unwrap();
        runtime.register_harness_package(package).await.unwrap();

        let response = handle_create_objective(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateObjectiveRequest {
                model_selection: crate::model_selection::ModelSelection {
                    model: None,
                    reasoning_effort: Some("high".into()),
                },
                id: Some("objective-http-harness".to_string()),
                coordinator_session_id: "harness-http-session".to_string(),
                delivery_session_id: None,
                parent_objective_id: None,
                stated_objective: "通过 HTTP 运行精确 Harness".to_string(),
                token_budget: Some(4_096),
                harness: Some(ExactHarnessRef {
                    id: "http-test".to_string(),
                    version: "1.2.3".to_string(),
                }),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["objective"]["reasoning_effort"], "high");
        assert_eq!(
            value["objective"]["id"],
            serde_json::json!("objective-http-harness")
        );
        assert_eq!(
            value["harness_binding"]["harness_id"],
            serde_json::json!("http-test")
        );
        assert_eq!(
            value["harness_binding"]["harness_version"],
            serde_json::json!("1.2.3")
        );
        let objective_request_events = runtime
            .query_events(QueryFilter {
                context_id: Some("context-test".to_string()),
                topic: Some("objective/requested".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap();
        assert_eq!(objective_request_events.len(), 1);
        assert_eq!(
            objective_request_events[0]
                .payload
                .get("requested_objective_id"),
            Some(&serde_json::json!("objective-http-harness"))
        );
        assert_eq!(
            objective_request_events[0].actor,
            objective_request_events[0]
                .payload
                .get("principal_id")
                .and_then(Value::as_str)
                .unwrap()
        );
        assert_eq!(
            objective_request_events[0].payload.get("source_origin"),
            Some(&serde_json::json!("http"))
        );

        let duplicate = handle_create_objective(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateObjectiveRequest {
                model_selection: Default::default(),
                id: Some("objective-http-harness".to_string()),
                coordinator_session_id: "harness-http-session".to_string(),
                delivery_session_id: None,
                parent_objective_id: None,
                stated_objective: "duplicate must not leave a source Event".to_string(),
                token_budget: None,
                harness: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(duplicate.status(), StatusCode::CONFLICT);
        assert_eq!(
            runtime
                .query_events(QueryFilter {
                    context_id: Some("context-test".to_string()),
                    topic: Some("objective/requested".to_string()),
                    ..QueryFilter::default()
                })
                .await
                .unwrap()
                .len(),
            1,
            "a rejected Objective must not leave an orphan request Event"
        );

        // Fence the edit to the authoritative record, rather than depending
        // on the creation response or weakening the revision assertion.
        let objective_before_edit = runtime
            .get_objective("objective-http-harness")
            .await
            .unwrap()
            .unwrap();
        let edit_response = handle_edit_objective(
            State(Arc::clone(&state)),
            Path("objective-http-harness".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(EditObjectiveRequest {
                expected_revision: objective_before_edit.revision,
                stated_objective: "通过 HTTP 编辑后的精确 Harness 目标".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(edit_response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(edit_response.into_body(), usize::MAX)
            .await
            .unwrap();
        let edited: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            edited["objective"]["stated_objective"],
            serde_json::json!("通过 HTTP 编辑后的精确 Harness 目标")
        );
        assert_eq!(
            edited["objective"]["revision"],
            serde_json::json!(objective_before_edit.revision + 1)
        );
    }

    #[tokio::test]
    async fn event_with_only_session_route_mounts_into_default_context() {
        let (_database, _, runtime) = test_state().await;

        ensure_dashboard_event_session_route(
            &runtime,
            "agent-test",
            "context-test",
            ServerIdentityMode::Default,
            "session-from-event",
            None,
            None,
        )
        .await
        .unwrap();

        let session = runtime
            .get_session("session-from-event")
            .await
            .unwrap()
            .expect("event route should adopt the local Session");
        assert_eq!(session.context_id, "context-test");
        assert!(runtime
            .get_context("session-from-event")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn event_without_context_uses_registered_session_mount() {
        let (_database, state, runtime) = test_state().await;
        let response = handle_create_session(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("registered-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Registered".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::CREATED);

        ensure_dashboard_event_session_route(
            &runtime,
            "agent-test",
            "context-test",
            ServerIdentityMode::Default,
            "registered-session",
            None,
            None,
        )
        .await
        .unwrap();

        let session = runtime
            .get_session("registered-session")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.context_id, "context-test");
    }

    #[test]
    fn model_observability_events_do_not_mutate_session_activity() {
        let event = Event::new(
            "model-stream-test".to_string(),
            "Model-Provider".to_string(),
            "runtime_ephemeral".to_string(),
            "runtime/model_stream".to_string(),
            serde_json::Map::new(),
        );
        assert!(!dashboard_event_requires_session_touch(&event));

        let durable_summary = Event::new(
            "model-summary-test".to_string(),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_reasoning_summary".to_string(),
            serde_json::Map::new(),
        );
        assert!(!dashboard_event_requires_session_touch(&durable_summary));

        let model_usage = Event::new(
            "model-usage-test".to_string(),
            "Model-Provider".to_string(),
            "runtime_control".to_string(),
            "runtime/model_usage".to_string(),
            serde_json::Map::new(),
        );
        assert!(!dashboard_event_requires_session_touch(&model_usage));

        let model_request_snapshot = Event::new(
            "model-request-snapshot-test".to_string(),
            "System-ContextKernel".to_string(),
            crate::event::TYPE_PROPOSAL.to_string(),
            "runtime/model_request_snapshot".to_string(),
            serde_json::Map::new(),
        );
        assert!(!dashboard_event_requires_session_touch(
            &model_request_snapshot
        ));

        let unrelated_ephemeral = Event::new(
            "other-ephemeral-test".to_string(),
            "Runtime-Test".to_string(),
            "runtime_ephemeral".to_string(),
            "runtime/other_ephemeral".to_string(),
            serde_json::Map::new(),
        );
        assert!(dashboard_event_requires_session_touch(&unrelated_ephemeral));

        let durable = Event::new(
            "reply-test".to_string(),
            "Agent-Morphz".to_string(),
            crate::event::TYPE_AGENT_CALL.to_string(),
            "chat/reply".to_string(),
            serde_json::Map::new(),
        );
        assert!(dashboard_event_requires_session_touch(&durable));
    }

    #[test]
    fn model_attempt_snapshot_folds_latest_nonterminal_state_for_live_activation() {
        let state = |id: &str,
                     attempt: &str,
                     activation: &str,
                     value: &str,
                     terminal: bool,
                     continuation_pending: bool| {
            Event::new(
                id.to_string(),
                "Runtime-Test".to_string(),
                "runtime_control".to_string(),
                "runtime/model_attempt_state".to_string(),
                [
                    ("attempt_id".to_string(), json!(attempt)),
                    ("activation_id".to_string(), json!(activation)),
                    ("thread_id".to_string(), json!("thread-live")),
                    ("root_turn_id".to_string(), json!("root-live")),
                    ("thread_kind".to_string(), json!("dialogue_turn")),
                    ("objective_id".to_string(), json!("objective-live")),
                    ("state".to_string(), json!(value)),
                    ("terminal".to_string(), json!(terminal)),
                    (
                        "continuation_pending".to_string(),
                        json!(continuation_pending),
                    ),
                ]
                .into_iter()
                .collect(),
            )
        };
        let active = HashSet::from(["activation-live".to_string()]);
        let attempts = fold_active_model_attempts(
            vec![
                state(
                    "1",
                    "attempt-live",
                    "activation-live",
                    "queued",
                    false,
                    false,
                ),
                state(
                    "2",
                    "attempt-live",
                    "activation-live",
                    "waiting_final_output",
                    false,
                    true,
                ),
                state(
                    "3",
                    "attempt-done",
                    "activation-live",
                    "completed",
                    true,
                    false,
                ),
                state(
                    "4",
                    "attempt-stale",
                    "activation-stale",
                    "streaming",
                    false,
                    false,
                ),
            ],
            &active,
        );

        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].get("attempt_id"), Some(&json!("attempt-live")));
        assert_eq!(attempts[0].get("thread_id"), Some(&json!("thread-live")));
        assert_eq!(attempts[0].get("root_turn_id"), Some(&json!("root-live")));
        assert_eq!(
            attempts[0].get("objective_id"),
            Some(&json!("objective-live"))
        );
        assert_eq!(
            attempts[0].get("state"),
            Some(&json!("waiting_final_output"))
        );
        assert_eq!(attempts[0].get("continuation_pending"), Some(&json!(true)));
    }

    #[test]
    fn embedded_dashboard_assets_form_a_self_contained_entrypoint() {
        let index = std::str::from_utf8(DASHBOARD_INDEX).unwrap();
        assert!(index.contains("./assets/app.js"));
        assert!(index.contains("./assets/app.css"));
        assert!(index.contains("<base href=\"/\" />"));
        assert!(!DASHBOARD_APP_JS.is_empty());
        assert!(!DASHBOARD_APP_CSS.is_empty());
        assert!(std::str::from_utf8(DASHBOARD_FAVICON)
            .unwrap()
            .contains("<svg"));
    }

    #[test]
    fn dashboard_asset_urls_follow_bytes_and_preserve_deployment_prefix() {
        let first = dashboard_asset_url("app.css", b"first stylesheet");
        assert_eq!(first, dashboard_asset_url("app.css", b"first stylesheet"));
        assert_ne!(first, dashboard_asset_url("app.css", b"changed stylesheet"));
        assert_ne!(first, dashboard_asset_url("app.js", b"first stylesheet"));
        let index = dashboard_index_html("/console/");
        assert!(index.contains("<base href=\"/console/\">"));
        assert!(index.contains(&dashboard_asset_url("app.css", DASHBOARD_APP_CSS)));
        assert!(index.contains(&dashboard_asset_url("app.js", DASHBOARD_APP_JS)));
        assert!(!index.contains("href=\"./assets/app.css\""));
        assert!(!index.contains("src=\"./assets/app.js\""));
    }

    #[test]
    fn dashboard_base_path_is_normalized_and_injected_into_embedded_html() {
        assert_eq!(normalize_dashboard_base_path("").unwrap(), "/");
        assert_eq!(
            normalize_dashboard_base_path("/console").unwrap(),
            "/console/"
        );
        assert_eq!(
            normalize_dashboard_base_path("/internal//console///").unwrap(),
            "/internal/console/"
        );
        assert!(normalize_dashboard_base_path("console").is_err());
        assert!(normalize_dashboard_base_path("/console/../admin").is_err());
        assert!(normalize_dashboard_base_path("/console/\"bad").is_err());

        let cloud_index = dashboard_index_html("/console/");
        assert!(cloud_index.contains("<base href=\"/console/\">"));
        assert!(cloud_index.contains("./assets/app.js"));
    }

    #[tokio::test]
    async fn dashboard_fallback_serves_spa_routes_but_never_masks_missing_api() {
        let route = handle_dashboard_fallback(
            "/contexts/context-a/threads/thread-b"
                .parse::<Uri>()
                .unwrap(),
        )
        .await;
        assert_eq!(route.status(), StatusCode::OK);
        assert_eq!(
            route.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );

        let missing_api = handle_dashboard_fallback("/api/not-real".parse::<Uri>().unwrap()).await;
        assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn dashboard_auth_requires_bearer_header() {
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer correct".parse().unwrap());
        assert!(token_is_authorized(Some("correct"), &headers));
        assert!(!token_is_authorized(Some("correct"), &HeaderMap::new()));
        let mut wrong = HeaderMap::new();
        wrong.insert(header::AUTHORIZATION, "Bearer wrong".parse().unwrap());
        assert!(!token_is_authorized(Some("correct"), &wrong));
    }

    #[test]
    fn url_token_query_detection_catches_api_and_ws_credentials() {
        assert!(request_has_url_token_query(
            &"/api/admin/overview?token=abc".parse().unwrap()
        ));
        assert!(request_has_url_token_query(
            &"/ws?session_id=s1&TOKEN=abc".parse().unwrap()
        ));
        assert!(!request_has_url_token_query(
            &"/ws?session_id=s1&ticket=abc".parse().unwrap()
        ));
        assert!(!request_has_url_token_query(
            &"/api/admin/overview".parse().unwrap()
        ));
    }

    #[test]
    fn auth_ticket_store_is_single_use_and_purpose_bound() {
        let store = AuthTicketStore::default();
        let ticket = store.issue(AuthTicketPurpose::Ws, true, None).unwrap();
        assert!(store
            .consume(&ticket, AuthTicketPurpose::Resource)
            .is_none());
        // Consuming with the wrong purpose still burned the ticket.
        assert!(store.consume(&ticket, AuthTicketPurpose::Ws).is_none());

        let ticket2 = store.issue(AuthTicketPurpose::Ws, false, None).unwrap();
        let issued = store.consume(&ticket2, AuthTicketPurpose::Ws).unwrap();
        assert!(!issued.is_operator);
        // Replay must fail.
        assert!(store.consume(&ticket2, AuthTicketPurpose::Ws).is_none());
    }

    #[tokio::test]
    async fn ready_probe_reflects_shutdown_and_issue_auth_ticket_requires_header() {
        let (_db, state, _runtime) = test_state().await;
        #[cfg(feature = "remote-store")]
        let ready = handle_ready(State(Arc::clone(&state)), None).await;
        #[cfg(not(feature = "remote-store"))]
        let ready = handle_ready(State(Arc::clone(&state))).await;
        assert_eq!(ready.status(), StatusCode::OK);

        state.shutting_down.store(true, Ordering::Release);
        #[cfg(feature = "remote-store")]
        let draining = handle_ready(State(Arc::clone(&state)), None).await;
        #[cfg(not(feature = "remote-store"))]
        let draining = handle_ready(State(Arc::clone(&state))).await;
        assert_eq!(draining.status(), StatusCode::SERVICE_UNAVAILABLE);

        let protected = Arc::new(AppState {
            runtime: state.runtime.clone(),
            sdk: MorphzSdk::new(state.runtime.clone()),
            broadcast_tx: state.broadcast_tx.clone(),
            auth_token: Some("op-secret".into()),
            gateway_token: None,
            default_agent_id: state.default_agent_id.clone(),
            default_context_id: state.default_context_id.clone(),
            identity: state.identity.clone(),
            core_config_path: state.core_config_path.clone(),
            managed_config_path: state.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });
        let unauth = handle_issue_auth_ticket(
            State(Arc::clone(&protected)),
            HeaderMap::new(),
            axum::body::Bytes::new(),
        )
        .await;
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer op-secret".parse().unwrap());
        let ok = handle_issue_auth_ticket(
            State(Arc::clone(&protected)),
            headers,
            axum::body::Bytes::from_static(br#"{"purpose":"ws"}"#),
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        let body = axum::body::to_bytes(ok.into_body(), 1024 * 64)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_slice(&body).unwrap();
        let ticket = parsed["ticket"].as_str().unwrap();
        assert!(protected
            .auth_tickets
            .consume(ticket, AuthTicketPurpose::Ws)
            .is_some());
    }

    #[tokio::test]
    async fn list_objectives_is_bounded_and_returns_created_objective() {
        let (_db, state, runtime) = test_state().await;
        runtime
            .ensure_agent(NewAgent {
                id: "agent-obj".into(),
                title: "Objective Agent".into(),
                root_context_id: "context-obj".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-obj".into(),
                agent_id: "agent-obj".into(),
                title: "Objective Context".into(),
            })
            .await
            .unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "session-obj".into(),
                agent_id: "agent-obj".into(),
                context_id: "context-obj".into(),
                parent_session_id: None,
                title: "Objective Session".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let created = handle_create_objective(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateObjectiveRequest {
                id: Some("obj-list-1".into()),
                coordinator_session_id: session.id().into(),
                delivery_session_id: None,
                parent_objective_id: None,
                stated_objective: "Ship Campaign C cleanly".into(),
                token_budget: None,
                model_selection: crate::model_selection::ModelSelection::default(),
                harness: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(created.status(), StatusCode::CREATED);

        let listed = handle_list_objectives(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(ListObjectivesQuery {
                context_id: Some("context-obj".into()),
                session_id: None,
                include_terminal: true,
                cursor: None,
                limit: Some(10),
                metadata_only: Some(true),
            }),
        )
        .await;
        assert_eq!(listed.status(), StatusCode::OK);
        let body = axum::body::to_bytes(listed.into_body(), 1024 * 128)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        let objectives = payload["objectives"].as_array().unwrap();
        assert_eq!(objectives.len(), 1);
        assert_eq!(objectives[0]["stated_objective"], "Ship Campaign C cleanly");
        assert_eq!(payload["has_more"], false);
    }

    #[tokio::test]
    async fn trajectory_http_endpoints_export_verify_commit_and_derive_episode() {
        let (_db, state, runtime) = test_state().await;
        runtime
            .ensure_agent(NewAgent {
                id: "agent-traj".into(),
                title: "Trajectory Agent".into(),
                root_context_id: "context-traj".into(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: "context-traj".into(),
                agent_id: "agent-traj".into(),
                title: "Trajectory Context".into(),
            })
            .await
            .unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "session-traj".into(),
                agent_id: "agent-traj".into(),
                context_id: "context-traj".into(),
                parent_session_id: None,
                title: "Trajectory Session".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();

        // 1. Seed a Context state transaction + agent decision event, then commit verifier & reward via HTTP
        let state_commit = Event::new(
            "evt-traj-state-1".into(),
            "Runtime".into(),
            "context_state".into(),
            "chat/context_tx_committed".into(),
            serde_json::from_value(json!({
                "context_id": "context-traj",
                "session_id": session.id(),
                "version": 1,
                "context_revision": 1
            }))
            .unwrap(),
        );
        runtime.publish(state_commit).await.unwrap();
        let evidence = Event::new(
            "evt-traj-evidence-1".into(),
            "Model".into(),
            "agent_call".into(),
            "chat/agent_call".into(),
            serde_json::from_value(json!({
                "context_id": "context-traj",
                "session_id": session.id(),
                "context_snapshot_version": 1,
                "text": "Done",
                "status": "ok"
            }))
            .unwrap(),
        );
        runtime.publish(evidence).await.unwrap();

        let verifier_resp = trajectories_http::commit_verifier_result(
            State(Arc::clone(&state)),
            Path("context-traj".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "session_id": session.id(),
                    "verifier": "cargo-test",
                    "verifier_version": "1.0.0",
                    "checked_property": "unit_tests_pass",
                    "evidence_refs": ["evt-traj-evidence-1"],
                    "status": "pass",
                    "output": {"passed": 10},
                    "producer": "ci-runner"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(verifier_resp.status(), StatusCode::CREATED);
        let verifier_bytes = axum::body::to_bytes(verifier_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let verifier_json: Value = serde_json::from_slice(&verifier_bytes).unwrap();
        let verifier_event_id = verifier_json["event"]["id"].as_str().unwrap().to_string();

        let reward_resp = trajectories_http::commit_reward_record(
            State(Arc::clone(&state)),
            Path("context-traj".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "session_id": session.id(),
                    "policy": "verifiable-pass",
                    "policy_version": "1.0.0",
                    "sources": [verifier_event_id],
                    "scope": "context",
                    "attribution_target": "context-traj",
                    "signal_type": "scalar",
                    "value": 1.0,
                    "aggregation": "final",
                    "producer": "ci-runner",
                    "timing": "online"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(reward_resp.status(), StatusCode::CREATED);

        // 2. Export trajectory bundle via HTTP
        let export_resp = trajectories_http::export_context_trajectory(
            State(Arc::clone(&state)),
            Path("context-traj".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "profiles": ["AT-Core", "AT-Evaluation", "AT-Training"],
                    "include_payloads": true,
                    "include_user_content": false,
                    "rights": {
                        "training": true
                    }
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(export_resp.status(), StatusCode::OK);
        let bundle_bytes = axum::body::to_bytes(export_resp.into_body(), 1024 * 512)
            .await
            .unwrap();
        let bundle: crate::trajectory::AgentTrajectoryBundle =
            serde_json::from_slice(&bundle_bytes).unwrap();
        assert_eq!(bundle.scope.context_id, "context-traj");
        assert_eq!(bundle.verifier_results.len(), 1);
        assert_eq!(bundle.reward_records.len(), 1);

        // 3. Verify trajectory bundle via HTTP
        let verify_resp = trajectories_http::verify_trajectory(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Json(bundle.clone()),
        )
        .await;
        assert_eq!(verify_resp.status(), StatusCode::OK);
        let verify_bytes = axum::body::to_bytes(verify_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let report: Value = serde_json::from_slice(&verify_bytes).unwrap();
        assert_eq!(report["valid"], true);

        // 4. Derive and verify training episode via HTTP
        let derive_resp = trajectories_http::derive_training_episode(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Json(bundle),
        )
        .await;
        assert_eq!(derive_resp.status(), StatusCode::OK);
        let episode_bytes = axum::body::to_bytes(derive_resp.into_body(), 1024 * 512)
            .await
            .unwrap();
        let episode: crate::trajectory::TrainingEpisode =
            serde_json::from_slice(&episode_bytes).unwrap();
        assert_eq!(episode.reward_refs.len(), 1);

        let verify_ep_resp = trajectories_http::verify_training_episode(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Json(episode),
        )
        .await;
        assert_eq!(verify_ep_resp.status(), StatusCode::OK);
        let ep_report_bytes = axum::body::to_bytes(verify_ep_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let ep_report: Value = serde_json::from_slice(&ep_report_bytes).unwrap();
        assert_eq!(ep_report["valid"], true);

        // 5. Verify HTTP response strictly respects actual serialized max_bytes & cursor continuation.
        // A budget smaller than a single event + envelope must fail explicitly (400), never over-return.
        let too_small_resp = trajectories_http::export_context_trajectory(
            State(Arc::clone(&state)),
            Path("context-traj".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "max_events": 100,
                    "max_bytes": 1_500,
                    "profiles": ["AT-Core"],
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(too_small_resp.status(), StatusCode::BAD_REQUEST);

        let budget = 3_200usize;
        let mut collected_ids = Vec::new();
        let mut cursor: Option<String> = None;
        let mut pages = 0usize;
        loop {
            pages += 1;
            let page_resp = trajectories_http::export_context_trajectory(
                State(Arc::clone(&state)),
                Path("context-traj".into()),
                HeaderMap::new(),
                Json(
                    serde_json::from_value(json!({
                        "max_events": 100,
                        "max_bytes": budget,
                        "cursor": cursor,
                        "profiles": ["AT-Core"],
                    }))
                    .unwrap(),
                ),
            )
            .await;
            assert_eq!(page_resp.status(), StatusCode::OK);
            let page_bytes = axum::body::to_bytes(page_resp.into_body(), 1024 * 512)
                .await
                .unwrap();
            assert!(
                page_bytes.len() <= budget,
                "HTTP trajectory response ({} bytes) exceeded max_bytes budget ({budget})",
                page_bytes.len()
            );
            let page_bundle: crate::trajectory::AgentTrajectoryBundle =
                serde_json::from_slice(&page_bytes).unwrap();
            assert!(page_bundle.verify().valid);
            collected_ids.extend(
                page_bundle
                    .nodes
                    .iter()
                    .map(|node| node.source_event_id.clone()),
            );
            if !page_bundle.completeness.has_more {
                assert!(page_bundle.completeness.next_cursor.is_none());
                break;
            }
            assert_eq!(page_bundle.completeness.status, "partial");
            cursor = page_bundle.completeness.next_cursor;
            assert!(cursor.is_some());
        }
        assert!(
            pages >= 2,
            "tight max_bytes must split across multiple HTTP pages"
        );
        assert!(collected_ids.contains(&"evt-traj-state-1".to_string()));
        assert!(collected_ids.contains(&"evt-traj-evidence-1".to_string()));
    }

    #[tokio::test]
    async fn trajectory_commit_rejects_missing_context_and_cross_context_session_or_objective() {
        let (_db, state, runtime) = test_state().await;
        for (agent_id, context_id, session_id) in [
            ("agent-scope-a", "context-scope-a", "session-scope-a"),
            ("agent-scope-b", "context-scope-b", "session-scope-b"),
        ] {
            runtime
                .ensure_agent(NewAgent {
                    id: agent_id.into(),
                    title: agent_id.into(),
                    root_context_id: context_id.into(),
                })
                .await
                .unwrap();
            runtime
                .ensure_context(NewCognitiveContext {
                    id: context_id.into(),
                    agent_id: agent_id.into(),
                    title: context_id.into(),
                })
                .await
                .unwrap();
            runtime
                .ensure_session(NewSession {
                    id: session_id.into(),
                    agent_id: agent_id.into(),
                    context_id: context_id.into(),
                    parent_session_id: None,
                    title: session_id.into(),
                    mount_kind: SessionMountKind::ExistingContext,
                })
                .await
                .unwrap();
        }
        runtime
            .create_objective(crate::memory::NewObjective {
                id: "objective-scope-b".to_string(),
                agent_id: "agent-scope-b".to_string(),
                context_id: "context-scope-b".to_string(),
                coordinator_session_id: "session-scope-b".to_string(),
                delivery_session_id: "session-scope-b".to_string(),
                parent_objective_id: None,
                source_event_id: "evt-scope-b-source".to_string(),
                initiating_principal_id: None,
                stated_objective: "Belongs strictly to Context B".to_string(),
                model_alias: None,
                reasoning_effort: None,
                token_budget: None,
            })
            .await
            .unwrap();

        // 1. Verifier result with empty evidence_refs against a non-existent Context must be 404.
        let missing_ctx_resp = trajectories_http::commit_verifier_result(
            State(Arc::clone(&state)),
            Path("context-does-not-exist".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "verifier": "cargo-test",
                    "verifier_version": "1.0.0",
                    "checked_property": "empty_evidence",
                    "evidence_refs": [],
                    "status": "pass",
                    "output": {"ok": true},
                    "producer": "ci-runner"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(missing_ctx_resp.status(), StatusCode::NOT_FOUND);
        let ghost_export = trajectories_http::export_context_trajectory(
            State(Arc::clone(&state)),
            Path("context-does-not-exist".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "profiles": ["AT-Core", "AT-Evaluation"]
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(ghost_export.status(), StatusCode::OK);
        let ghost_bytes = axum::body::to_bytes(ghost_export.into_body(), 1024 * 64)
            .await
            .unwrap();
        let ghost_bundle: crate::trajectory::AgentTrajectoryBundle =
            serde_json::from_slice(&ghost_bytes).unwrap();
        assert!(ghost_bundle.nodes.is_empty());
        assert!(ghost_bundle.verifier_results.is_empty());

        // 2. Context A verifier result linked to Context B's Session must be 400.
        let cross_session_resp = trajectories_http::commit_verifier_result(
            State(Arc::clone(&state)),
            Path("context-scope-a".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "session_id": "session-scope-b",
                    "verifier": "cargo-test",
                    "verifier_version": "1.0.0",
                    "checked_property": "cross_session",
                    "evidence_refs": [],
                    "status": "pass",
                    "output": {"ok": true},
                    "producer": "ci-runner"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(cross_session_resp.status(), StatusCode::BAD_REQUEST);

        // 3. Context A verifier result linked to Context B's Objective must be 400.
        let cross_objective_resp = trajectories_http::commit_verifier_result(
            State(Arc::clone(&state)),
            Path("context-scope-a".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "objective_id": "objective-scope-b",
                    "verifier": "cargo-test",
                    "verifier_version": "1.0.0",
                    "checked_property": "cross_objective",
                    "evidence_refs": [],
                    "status": "pass",
                    "output": {"ok": true},
                    "producer": "ci-runner"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(cross_objective_resp.status(), StatusCode::BAD_REQUEST);

        // 4. Same scope checks apply to Reward Record commits (missing Context -> 404, cross-Context -> 400).
        let valid_verifier_resp = trajectories_http::commit_verifier_result(
            State(Arc::clone(&state)),
            Path("context-scope-a".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "session_id": "session-scope-a",
                    "verifier": "cargo-test",
                    "verifier_version": "1.0.0",
                    "checked_property": "valid_scope",
                    "evidence_refs": [],
                    "status": "pass",
                    "output": {"ok": true},
                    "producer": "ci-runner"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(valid_verifier_resp.status(), StatusCode::CREATED);
        let valid_verifier_bytes = axum::body::to_bytes(valid_verifier_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let valid_verifier_json: Value = serde_json::from_slice(&valid_verifier_bytes).unwrap();
        let verifier_id = valid_verifier_json["event"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let missing_reward_ctx = trajectories_http::commit_reward_record(
            State(Arc::clone(&state)),
            Path("context-does-not-exist".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "policy": "verifiable-pass",
                    "policy_version": "1.0.0",
                    "sources": [],
                    "scope": "context",
                    "attribution_target": "context-does-not-exist",
                    "signal_type": "scalar",
                    "value": 1.0,
                    "aggregation": "final",
                    "producer": "ci-runner",
                    "timing": "online"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(missing_reward_ctx.status(), StatusCode::NOT_FOUND);

        let cross_reward_session = trajectories_http::commit_reward_record(
            State(Arc::clone(&state)),
            Path("context-scope-a".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "session_id": "session-scope-b",
                    "policy": "verifiable-pass",
                    "policy_version": "1.0.0",
                    "sources": [verifier_id.clone()],
                    "scope": "context",
                    "attribution_target": "context-scope-a",
                    "signal_type": "scalar",
                    "value": 1.0,
                    "aggregation": "final",
                    "producer": "ci-runner",
                    "timing": "online"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(cross_reward_session.status(), StatusCode::BAD_REQUEST);

        let cross_reward_objective = trajectories_http::commit_reward_record(
            State(Arc::clone(&state)),
            Path("context-scope-a".into()),
            HeaderMap::new(),
            Json(
                serde_json::from_value(json!({
                    "objective_id": "objective-scope-b",
                    "policy": "verifiable-pass",
                    "policy_version": "1.0.0",
                    "sources": [verifier_id],
                    "scope": "context",
                    "attribution_target": "context-scope-a",
                    "signal_type": "scalar",
                    "value": 1.0,
                    "aggregation": "final",
                    "producer": "ci-runner",
                    "timing": "online"
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(cross_reward_objective.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn external_principal_ids_accept_provider_native_opaque_values() {
        assert!(validate_principal_id("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat").is_ok());
        assert!(validate_principal_id("github/user+release=bot%2F1").is_ok());
        assert!(validate_principal_id(" principal").is_err());
        assert!(validate_principal_id("principal\nforged").is_err());
    }

    fn gateway_headers(principal_id: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer gateway-secret".parse().unwrap(),
        );
        if let Some(principal_id) = principal_id {
            headers.insert(
                header::HeaderName::from_static("x-morphz-principal"),
                principal_id.parse().unwrap(),
            );
        }
        headers
    }

    fn dashboard_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer dashboard-secret".parse().unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn custom_control_plane_and_self_identity_require_real_ingress_authority() {
        let temp = tempfile::TempDir::new().unwrap();
        let (default_state, runtime) =
            test_state_at_with_workers(&temp.path().join("custom-http.db"), false).await;
        let state = Arc::new(AppState {
            runtime: runtime.clone(),
            sdk: MorphzSdk::new(runtime.clone()),
            broadcast_tx: default_state.broadcast_tx.clone(),
            auth_token: Some("dashboard-secret".into()),
            gateway_token: Some("gateway-secret".into()),
            default_agent_id: "agent-test".into(),
            default_context_id: "context-test".into(),
            identity: ServerIdentityConfig {
                mode: ServerIdentityMode::TrustedGateway,
                provider_id: "morphz-site".into(),
                service_token_env: "MORPHZ_API_TOKEN".into(),
            },
            core_config_path: default_state.core_config_path.clone(),
            managed_config_path: default_state.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });
        let original_sessions = runtime.list_sessions(true).await.unwrap();
        let original_agents = runtime.list_agents(true).await.unwrap();
        let mut forged = HeaderMap::new();
        forged.insert("x-morphz-principal", "rom-human".parse().unwrap());
        assert_eq!(
            handle_ensure_self_principal(
                State(state.clone()),
                forged,
                Query(AuthQuery::default()),
                axum::body::Bytes::new()
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            handle_ensure_self_principal(
                State(state.clone()),
                gateway_headers(None),
                Query(AuthQuery::default()),
                axum::body::Bytes::new()
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            handle_ensure_self_principal(
                State(state.clone()),
                gateway_headers(Some("rom-human")),
                Query(AuthQuery::default()),
                axum::body::Bytes::from_static(b"{\"principal_id\":\"forged\"}")
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        for _ in 0..2 {
            let response = handle_ensure_self_principal(
                State(state.clone()),
                gateway_headers(Some("rom-human")),
                Query(AuthQuery::default()),
                axum::body::Bytes::new(),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                json!({"principal_id":"rom-human"})
            );
        }
        assert_eq!(
            runtime.list_sessions(true).await.unwrap(),
            original_sessions,
            "Self registration must not manufacture a conversation"
        );
        assert_eq!(
            runtime.list_agents(true).await.unwrap(),
            original_agents,
            "Self registration must not manufacture an Agent"
        );
        runtime
            .create_agent_bundle(
                NewAgent {
                    id: "agent-test".into(),
                    title: "Custom HTTP test".into(),
                    root_context_id: "context-test".into(),
                },
                NewCognitiveContext {
                    id: "context-test".into(),
                    agent_id: "agent-test".into(),
                    title: "Context".into(),
                },
                NewSession {
                    id: "session-rom-http".into(),
                    agent_id: "agent-test".into(),
                    context_id: "context-test".into(),
                    parent_session_id: None,
                    title: "Session".into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();
        let command = crate::context::PutCustomCommand {
            command_id: "rom-http-create".into(),
            expected_revision: 0,
            key: crate::context::CustomKey {
                agent_id: "agent-test".into(),
                namespace: "example.human".into(),
                principal_scope: Some("rom-human".into()),
            },
            schema_tag: "example/v1".into(),
            body_sexpr: "(preferences (call-me Alice))".into(),
            authoring_state_sexpr: None,
            enabled: true,
        };
        let query = || CustomQuery {
            cursor: None,
            limit: None,
            revision: None,
            principal_scope: Some("rom-human".into()),
        };
        let path = || Path(("agent-test".into(), "example.human".into()));
        assert_eq!(
            handle_put_custom(
                State(state.clone()),
                path(),
                gateway_headers(Some("rom-human")),
                Query(query()),
                Json(command.clone())
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED,
            "Gateway identity is not operator configuration authority"
        );
        assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
        let mut bad = command.clone();
        bad.key.principal_scope = None;
        assert_eq!(
            handle_put_custom(
                State(state.clone()),
                path(),
                dashboard_headers(),
                Query(query()),
                Json(bad)
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        for duplicate in [false, true] {
            let response = handle_put_custom(
                State(state.clone()),
                path(),
                dashboard_headers(),
                Query(query()),
                Json(command.clone()),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 16384)
                .await
                .unwrap();
            let response: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(response["duplicate"], json!(duplicate));
            assert_eq!(response["record"]["revision"], 1);
        }
        let mut conflict = command.clone();
        conflict.command_id = "rom-http-stale".into();
        assert_eq!(
            handle_put_custom(
                State(state.clone()),
                path(),
                dashboard_headers(),
                Query(query()),
                Json(conflict)
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            handle_get_custom(
                State(state.clone()),
                path(),
                gateway_headers(Some("rom-human")),
                Query(query())
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        let response = handle_list_custom(
            State(state.clone()),
            Path("agent-test".into()),
            dashboard_headers(),
            Query(CustomQuery {
                cursor: None,
                limit: None,
                revision: None,
                principal_scope: None,
            }),
        )
        .await;
        let bytes = axum::body::to_bytes(response.into_body(), 16384)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            json!({"entries":[],"has_more":false,"next_cursor":null})
        );
    }

    #[tokio::test]
    async fn custom_admin_http_routes_enforce_receipts_and_operator_scope() {
        let temp = tempfile::TempDir::new().unwrap();
        let (mut state, runtime) =
            test_state_at_with_workers(&temp.path().join("custom-aliases.db"), false).await;
        let state_mut = Arc::get_mut(&mut state).unwrap();
        state_mut.auth_token = Some("dashboard-secret".into());
        state_mut.gateway_token = Some("gateway-secret".into());
        state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
        runtime
            .ensure_agent(NewAgent {
                id: "agent-test".into(),
                title: "Custom admin".into(),
                root_context_id: "context-test".into(),
            })
            .await
            .unwrap();
        state
            .sdk
            .ensure_authenticated_principal(PrincipalAssertion {
                principal_id: "custom-human".into(),
                provider_id: "test-ingress".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let app = custom_operator_routes().with_state(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for (label, principal_scope) in [("scoped", Some("custom-human")), ("public", None)] {
            let command = crate::context::PutCustomCommand {
                command_id: format!("custom-admin-{label}"),
                expected_revision: 0,
                key: crate::context::CustomKey {
                    agent_id: "agent-test".into(),
                    namespace: "example.profile".into(),
                    principal_scope: principal_scope.map(str::to_owned),
                },
                schema_tag: "example/v1".into(),
                body_sexpr: "(profile (name Echo))".into(),
                authoring_state_sexpr: Some("(editor (retained INACTIVE_ONLY))".into()),
                enabled: true,
            };
            let query = principal_scope
                .map(|scope| format!("?principal_scope={scope}"))
                .unwrap_or_default();
            let entry_url =
                format!("{base_url}/api/admin/agents/agent-test/custom/example.profile{query}");
            let list_url = format!("{base_url}/api/admin/agents/agent-test/custom{query}");
            let thread_url = format!("{base_url}/api/admin/threads/missing-thread/custom");
            for legacy_url in [
                format!("{base_url}/api/agents/agent-test/custom{query}"),
                format!("{base_url}/api/agents/agent-test/rom{query}"),
                format!("{base_url}/api/threads/missing-thread/custom"),
            ] {
                let response = client
                    .get(legacy_url)
                    .bearer_auth("dashboard-secret")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 404);
            }
            let response = client
                .put(&entry_url)
                .bearer_auth("gateway-secret")
                .header("x-morphz-principal", "custom-human")
                .json(&command)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 401);
            for url in [&entry_url, &list_url, &thread_url] {
                let response = client
                    .get(url)
                    .bearer_auth("gateway-secret")
                    .header("x-morphz-principal", "custom-human")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 401);
            }
            assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
            let mut mismatched = command.clone();
            mismatched.key.namespace = "different.namespace".into();
            let response = client
                .put(&entry_url)
                .bearer_auth("dashboard-secret")
                .json(&mismatched)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 400);
            assert!(runtime.get_custom(&command.key).await.unwrap().is_none());
            let mut committed: Option<Value> = None;
            for duplicate in [false, true] {
                let response = client
                    .put(&entry_url)
                    .bearer_auth("dashboard-secret")
                    .json(&command)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 200);
                let response: Value = response.json().await.unwrap();
                assert_eq!(response["duplicate"], duplicate);
                assert_eq!(response["record"]["revision"], 1);
                assert_eq!(response["receipt"]["actor_authority_id"], "http-operator");
                if let Some(previous) = &committed {
                    assert_eq!(response["record"], previous["record"]);
                    assert_eq!(response["receipt"], previous["receipt"]);
                } else {
                    committed = Some(response);
                }
            }
            let committed = committed.unwrap();
            let response = client
                .get(&entry_url)
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(response.json::<Value>().await.unwrap(), committed["record"]);
            let mut stale = command.clone();
            stale.command_id = format!("stale-{label}");
            let response = client
                .put(&entry_url)
                .bearer_auth("dashboard-secret")
                .json(&stale)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 409);
            let conflict: Value = response.json().await.unwrap();
            assert_eq!(conflict["status"], "conflict");
            assert_eq!(conflict["current"], committed["record"]);
            let response = client
                .get(&list_url)
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let listed: Value = response.json().await.unwrap();
            let summary: crate::context::CustomSummary =
                serde_json::from_value(committed["record"].clone()).unwrap();
            assert_eq!(listed["entries"], json!([summary]));
            assert_eq!(listed["has_more"], false);
            assert!(listed["next_cursor"].is_null());
            assert!(
                !listed.to_string().contains("canonical_sexpr")
                    && !listed.to_string().contains("canonical_authoring_state")
            );

            let mut changed = command.clone();
            changed.command_id = format!("custom-history-{label}");
            changed.expected_revision = 1;
            changed.body_sexpr = "(profile (name Nora))".into();
            changed.authoring_state_sexpr =
                Some("(editor (retained CHANGED_INACTIVE_ONLY))".into());
            changed.enabled = false;
            let response = client
                .put(&entry_url)
                .bearer_auth("dashboard-secret")
                .json(&changed)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let changed: Value = response.json().await.unwrap();
            assert_eq!(changed["record"]["revision"], 2);
            assert_eq!(changed["record"]["enabled"], false);
            let history_path = |revision: &str| {
                let separator = if query.is_empty() { '?' } else { '&' };
                format!("{entry_url}{separator}revision={revision}")
            };
            let response = client
                .get(history_path("1"))
                .bearer_auth("gateway-secret")
                .header("x-morphz-principal", "custom-human")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 401);
            for (revision, expected) in [("1", &committed["record"]), ("2", &changed["record"])] {
                let response = client
                    .get(history_path(revision))
                    .bearer_auth("dashboard-secret")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 200);
                assert_eq!(response.json::<Value>().await.unwrap(), *expected);
            }
            for revision in ["0", "3", "18446744073709551615"] {
                let response = client
                    .get(history_path(revision))
                    .bearer_auth("dashboard-secret")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 404);
            }
            for revision in ["-1", "not-a-revision"] {
                let response = client
                    .get(history_path(revision))
                    .bearer_auth("dashboard-secret")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status().as_u16(), 400);
            }
            let response = client
                .put(&entry_url)
                .bearer_auth("dashboard-secret")
                .json(&command)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let replay: Value = response.json().await.unwrap();
            assert_eq!(replay["duplicate"], true);
            assert_eq!(replay["record"], committed["record"]);
            assert_eq!(replay["receipt"], committed["receipt"]);
            let response = client
                .get(&entry_url)
                .bearer_auth("dashboard-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(response.json::<Value>().await.unwrap(), changed["record"]);
        }
        let response = client
            .get(format!(
                "{base_url}/api/admin/agents/agent-test/custom?principal_scope=someone-else"
            ))
            .bearer_auth("dashboard-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"entries":[],"has_more":false,"next_cursor":null})
        );
        let response = client
            .get(format!(
                "{base_url}/api/admin/threads/missing-thread/custom"
            ))
            .bearer_auth("dashboard-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 404);
        let missing: Value = response.json().await.unwrap();
        assert_eq!(missing["error"]["code"], "not_found");
        assert_eq!(
            missing["error"]["message"],
            "Thread Custom has not been bound"
        );
        server.abort();
    }

    #[tokio::test]
    async fn custom_admin_routes_preserve_tokenless_operator_semantics() {
        let temp = tempfile::TempDir::new().unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for gateway_mode in [false, true] {
            let (mut state, _runtime) = test_state_at_with_workers(
                &temp
                    .path()
                    .join(format!("custom-tokenless-{gateway_mode}.db")),
                false,
            )
            .await;
            if gateway_mode {
                let state_mut = Arc::get_mut(&mut state).unwrap();
                state_mut.identity.mode = ServerIdentityMode::TrustedGateway;
                state_mut.gateway_token = Some("gateway-secret".into());
            }
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}", listener.local_addr().unwrap());
            let app = custom_operator_routes().with_state(state);
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let mut request = client.get(format!("{base_url}/api/admin/agents/agent-test/custom"));
            if gateway_mode {
                request = request
                    .bearer_auth("gateway-secret")
                    .header("x-morphz-principal", "custom-human");
            }
            let response = request.send().await.unwrap();
            assert_eq!(
                response.status().as_u16(),
                if gateway_mode { 401 } else { 200 },
                "tokenless local default access must not become gateway operator authority"
            );
            server.abort();
        }
    }

    #[tokio::test]
    async fn rejected_gateway_preconditions_do_not_leave_new_blank_context() {
        let (_database, default_state, runtime) = test_state().await;
        let state = Arc::new(AppState {
            runtime: runtime.clone(),
            sdk: MorphzSdk::new(runtime.clone()),
            broadcast_tx: default_state.broadcast_tx.clone(),
            auth_token: Some("dashboard-secret".to_string()),
            gateway_token: Some("gateway-secret".to_string()),
            default_agent_id: "agent-test".to_string(),
            default_context_id: "context-test".to_string(),
            identity: ServerIdentityConfig {
                mode: ServerIdentityMode::TrustedGateway,
                provider_id: "morphz-site".to_string(),
                service_token_env: "MORPHZ_API_TOKEN".to_string(),
            },
            core_config_path: default_state.core_config_path.clone(),
            managed_config_path: default_state.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });

        let response = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(Some("principal-web-test")),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
                    model_alias: Some("unknown-model-must-not-preempt-identity".into()),
                    reasoning_effort: Some(ReasoningEffort::Max),
                }),
                id: Some("gateway-provider-conflict-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Rejected".to_string()),
                mount: Some(ContextMountRequest::NewBlankContext {
                    context_id: Some("gateway-provider-conflict-context".to_string()),
                    context_title: Some("Must not remain".to_string()),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();

        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert!(runtime
            .get_context("gateway-provider-conflict-context")
            .await
            .unwrap()
            .is_none());
        assert!(runtime
            .get_session("gateway-provider-conflict-session")
            .await
            .unwrap()
            .is_none());

        let parent = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-parent-owner")),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("gateway-owned-parent".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Owned parent".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(parent.status(), StatusCode::CREATED);

        let foreign_child = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-foreign-child")),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
                    model_alias: Some("unknown-model-must-not-preempt-parent-auth".into()),
                    reasoning_effort: Some(ReasoningEffort::Max),
                }),
                id: Some("gateway-foreign-child".to_string()),
                agent_id: None,
                parent_session_id: Some("gateway-owned-parent".to_string()),
                title: Some("Rejected child".to_string()),
                mount: Some(ContextMountRequest::NewBlankContext {
                    context_id: Some("gateway-foreign-child-context".to_string()),
                    context_title: Some("Must not remain".to_string()),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(foreign_child.status(), StatusCode::FORBIDDEN);
        assert!(runtime
            .get_context("gateway-foreign-child-context")
            .await
            .unwrap()
            .is_none());
        assert!(runtime
            .get_session("gateway-foreign-child")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn session_initial_evaluation_validates_before_mount_and_preserves_later_choices() {
        let (_database, state, runtime) = test_state().await;
        let capability = handle_get_inference(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(capability.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(capability.into_body(), 65536)
            .await
            .unwrap();
        let capability: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(capability["initial_session_evaluation"], true);
        let request = |id: &str, model: &str| CreateSessionRequest {
            id: Some(id.into()),
            agent_id: None,
            parent_session_id: None,
            title: Some("TEST initial evaluation".into()),
            mount: Some(ContextMountRequest::NewBlankContext {
                context_id: Some(format!("{id}-context")),
                context_title: Some("TEST initial evaluation".into()),
            }),
            initial_evaluation: Some(crate::memory::InitialSessionEvaluation {
                model_alias: Some(model.into()),
                reasoning_effort: Some(ReasoningEffort::Max),
            }),
            context_sharing: None,
        };
        let invalid = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request("initial-invalid", "unknown-fixture-model")),
        )
        .await
        .into_response();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        assert!(runtime
            .get_session("initial-invalid")
            .await
            .unwrap()
            .is_none());
        assert!(runtime
            .get_context("initial-invalid-context")
            .await
            .unwrap()
            .is_none());
        let created = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request("initial-valid", "fixture-model")),
        )
        .await
        .into_response();
        assert_eq!(created.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(created.into_body(), 65536)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["model_alias"], "fixture-model");
        assert_eq!(body["reasoning_effort"], "max");
        assert!(runtime
            .verify_session_principal("initial-valid", "principal-web-test")
            .await
            .unwrap());
        runtime
            .update_session(
                "initial-valid",
                SessionUpdate {
                    model_alias: Some(None),
                    reasoning_effort: Some(None),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let retry = handle_create_session(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(request("initial-valid", "fixture-model")),
        )
        .await
        .into_response();
        assert_eq!(retry.status(), StatusCode::CONFLICT);
        let actual = runtime.get_session("initial-valid").await.unwrap().unwrap();
        assert_eq!(actual.model_alias, None);
        assert_eq!(actual.reasoning_effort, None);
    }

    #[tokio::test]
    async fn catalog_mutations_rename_and_archive_without_erasing_context_history() {
        let (_database, state, runtime) = test_state().await;
        let create_context = handle_create_context(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateContextRequest {
                id: Some("context-catalog-test".to_string()),
                agent_id: Some("agent-test".to_string()),
                title: Some("Before".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(create_context.status(), StatusCode::CREATED);

        let create_session = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("session-catalog-test".to_string()),
                agent_id: Some("agent-test".to_string()),
                parent_session_id: None,
                title: Some("Catalog Session".to_string()),
                mount: Some(ContextMountRequest::ExistingContext {
                    context_id: "context-catalog-test".to_string(),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create_session.status(), StatusCode::CREATED);

        let rename = handle_update_context(
            State(Arc::clone(&state)),
            Path("context-catalog-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextRequest {
                title: Some("After".to_string()),
                status: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(rename.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_context("context-catalog-test")
                .await
                .unwrap()
                .unwrap()
                .title,
            "After"
        );

        let archive = handle_update_context(
            State(Arc::clone(&state)),
            Path("context-catalog-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextRequest {
                title: None,
                status: Some(SessionStatus::Archived),
            }),
        )
        .await
        .into_response();
        assert_eq!(archive.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_context("context-catalog-test")
                .await
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Archived
        );
        assert_eq!(
            runtime
                .get_session("session-catalog-test")
                .await
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Archived
        );

        let archive_root = handle_update_context(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextRequest {
                title: None,
                status: Some(SessionStatus::Archived),
            }),
        )
        .await
        .into_response();
        assert_eq!(archive_root.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn trusted_gateway_requires_principal_and_fences_cross_identity_sessions() {
        let (_database, default_state, runtime) = test_state().await;
        let state = Arc::new(AppState {
            runtime: runtime.clone(),
            sdk: MorphzSdk::new(runtime.clone()),
            broadcast_tx: default_state.broadcast_tx.clone(),
            auth_token: Some("dashboard-secret".to_string()),
            gateway_token: Some("gateway-secret".to_string()),
            default_agent_id: "agent-test".to_string(),
            default_context_id: "context-test".to_string(),
            identity: ServerIdentityConfig {
                mode: ServerIdentityMode::TrustedGateway,
                provider_id: "morphz-site".to_string(),
                service_token_env: "MORPHZ_API_TOKEN".to_string(),
            },
            core_config_path: default_state.core_config_path.clone(),
            managed_config_path: default_state.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });
        assert!(!websocket_may_subscribe_globally(
            &state,
            &gateway_headers(Some("site-user-1")),
        ));
        let mut operator_headers = HeaderMap::new();
        operator_headers.insert(
            header::AUTHORIZATION,
            "Bearer dashboard-secret".parse().unwrap(),
        );
        assert!(websocket_may_subscribe_globally(&state, &operator_headers));
        let unauthorized = handle_status(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(unauthorized.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "unauthorized");

        let gateway_overview = handle_get_runtime_overview(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(RuntimeOverviewHttpQuery {
                include_archived: false,
                context_limit: Some(10),
                sessions_per_context: Some(4),
                context_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(gateway_overview.status(), StatusCode::UNAUTHORIZED);

        let gateway_status = handle_status(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(gateway_status.status(), StatusCode::UNAUTHORIZED);

        let gateway_inference = handle_get_inference(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(gateway_inference.status(), StatusCode::UNAUTHORIZED);

        let gateway_agents = handle_list_agents(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(SessionListQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(gateway_agents.status(), StatusCode::UNAUTHORIZED);

        let operator_overview = handle_get_runtime_overview(
            State(Arc::clone(&state)),
            dashboard_headers(),
            Query(RuntimeOverviewHttpQuery {
                include_archived: false,
                context_limit: Some(10),
                sessions_per_context: Some(4),
                context_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_overview.status(), StatusCode::OK);

        let gateway_secrets = handle_list_managed_secrets(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(SecretCatalogHttpQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(gateway_secrets.status(), StatusCode::UNAUTHORIZED);

        let missing_principal = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(None),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("gateway-missing-principal".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: None,
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(missing_principal.status(), StatusCode::UNAUTHORIZED);

        let created = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("gateway-session-a".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("A".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(created.status(), StatusCode::CREATED);

        let own = handle_get_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(own.status(), StatusCode::OK);

        let service_member = handle_bind_session_principal(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("morphz-service")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(service_member.status(), StatusCode::OK);

        // A gateway participant can verify exact Thread provenance without
        // gaining the Operator-only aggregate, and a different Principal
        // cannot read it through a guessed Thread ID.
        {
            use crate::memory::sqlite::SqliteStore;
            use crate::memory::{NewThread, ThreadKind};
            let session = runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap();
            let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
                .await
                .unwrap();
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: "gateway-provenance-thread".into(),
                    agent_id: session.agent_id.clone(),
                    context_id: session.context_id.clone(),
                    session_id: session.id.clone(),
                    initiating_principal_id: Some("site-user-1".into()),
                    root_turn_id: "gateway-provenance-root".into(),
                    kind: ThreadKind::Execution,
                    executor_kind: "plan_infer".into(),
                    executor_id: Some("plan-test".into()),
                    target_id: None,
                    supervision: crate::memory::ThreadSupervision::legacy(),
                })
                .await
                .unwrap();
            for (headers, expected) in [
                (gateway_headers(Some("site-user-1")), StatusCode::OK),
                (gateway_headers(Some("morphz-service")), StatusCode::OK),
                (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
                (dashboard_headers(), StatusCode::OK),
                (HeaderMap::new(), StatusCode::UNAUTHORIZED),
            ] {
                let response = handle_get_session_thread(
                    State(Arc::clone(&state)),
                    Path((session.id.clone(), "gateway-provenance-thread".into())),
                    headers,
                    Query(AuthQuery::default()),
                )
                .await;
                assert_eq!(response.status(), expected);
                if expected == StatusCode::OK {
                    let body = axum::body::to_bytes(response.into_body(), 16_384)
                        .await
                        .unwrap();
                    let value: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(
                        value["snapshot"]["thread"]["root_turn_id"],
                        "gateway-provenance-root"
                    );
                    assert_eq!(
                        value["snapshot"]["thread"]["initiating_principal_id"],
                        "site-user-1"
                    );
                    assert_eq!(value["snapshot"]["thread"]["executor_id"], "plan-test");
                    assert_eq!(
                        value["snapshot"]["thread"]["supervision"],
                        json!({"parent_thread_id": null})
                    );
                    let mut fields = value["snapshot"]["thread"]
                        .as_object()
                        .unwrap()
                        .keys()
                        .map(String::as_str)
                        .collect::<Vec<_>>();
                    fields.sort_unstable();
                    assert_eq!(
                        fields,
                        [
                            "agent_id",
                            "context_id",
                            "executor_id",
                            "executor_kind",
                            "id",
                            "initiating_principal_id",
                            "revision",
                            "root_turn_id",
                            "session_id",
                            "supervision"
                        ]
                    );
                }
            }
        }

        let objective_created = handle_create_objective(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
            Json(CreateObjectiveRequest {
                model_selection: Default::default(),
                id: Some("gateway-objective-a".to_string()),
                coordinator_session_id: "gateway-session-a".to_string(),
                delivery_session_id: None,
                parent_objective_id: None,
                stated_objective: "gateway owned objective".to_string(),
                token_budget: None,
                harness: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(objective_created.status(), StatusCode::CREATED);
        let objective = runtime
            .get_objective("gateway-objective-a")
            .await
            .unwrap()
            .unwrap();
        for mut untrusted in [HeaderMap::new(), gateway_headers(Some("site-user-1"))] {
            // Preserve the real owner's assertion but remove or invalidate
            // the service credential. Neither may reach the object read.
            untrusted.remove(header::AUTHORIZATION);
            for credential in [None, Some("Bearer incorrect-service")] {
                let mut headers = untrusted.clone();
                if let Some(value) = credential {
                    headers.insert(header::AUTHORIZATION, value.parse().unwrap());
                }
                let denied = handle_read_objective(
                    State(Arc::clone(&state)),
                    Path("gateway-objective-a".into()),
                    headers,
                    Query(AuthQuery::default()),
                )
                .await;
                assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
            }
        }
        for (headers, status) in [
            (gateway_headers(Some("site-user-1")), StatusCode::OK),
            (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
            (operator_headers.clone(), StatusCode::OK),
        ] {
            let observed = handle_read_objective(
                State(Arc::clone(&state)),
                Path("gateway-objective-a".into()),
                headers,
                Query(AuthQuery::default()),
            )
            .await;
            assert_eq!(observed.status(), status);
        }
        let foreign_objective_edit = handle_edit_objective(
            State(Arc::clone(&state)),
            Path("gateway-objective-a".to_string()),
            gateway_headers(Some("site-user-2")),
            Query(AuthQuery::default()),
            Json(EditObjectiveRequest {
                expected_revision: objective.revision,
                stated_objective: "stolen objective".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(foreign_objective_edit.status(), StatusCode::FORBIDDEN);

        let foreign = handle_get_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("site-user-2")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(foreign.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(foreign.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "forbidden");

        let foreign_send = handle_send_message(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("site-user-2")),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "I am user 1".to_string(),
                client_message_id: Some("forged-identity-message".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(foreign_send.status(), StatusCode::FORBIDDEN);

        let external_principal = handle_create_session(
            State(Arc::clone(&state)),
            gateway_headers(Some("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat")),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("gateway-session-wechat".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("WeChat".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(external_principal.status(), StatusCode::CREATED);

        let cross_session_thread = handle_get_session_thread(
            State(Arc::clone(&state)),
            Path((
                "gateway-session-wechat".into(),
                "gateway-provenance-thread".into(),
            )),
            gateway_headers(Some("o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat")),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(cross_session_thread.status(), StatusCode::NOT_FOUND);

        // The Dashboard Operator sees the complete catalog through its
        // administrative authorization. It must not need to impersonate or be
        // added as a participant in either trusted-gateway Session.
        let operator_sessions = handle_list_sessions(
            State(Arc::clone(&state)),
            dashboard_headers(),
            Query(SessionListQuery {
                include_archived: true,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_sessions.status(), StatusCode::OK);
        let body = axum::body::to_bytes(operator_sessions.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let operator_session_ids = body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|session| session["id"].as_str())
            .collect::<HashSet<_>>();
        assert!(operator_session_ids.contains("gateway-session-a"));
        assert!(operator_session_ids.contains("gateway-session-wechat"));

        let gateway_sessions = handle_list_sessions(
            State(Arc::clone(&state)),
            gateway_headers(Some("site-user-1")),
            Query(SessionListQuery {
                include_archived: true,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(gateway_sessions.status(), StatusCode::OK);
        let body = axum::body::to_bytes(gateway_sessions.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let gateway_session_ids = body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|session| session["id"].as_str())
            .collect::<HashSet<_>>();
        assert!(gateway_session_ids.contains("gateway-session-a"));
        assert!(!gateway_session_ids.contains("gateway-session-wechat"));

        let principal_search = handle_search_operator_principals(
            State(Arc::clone(&state)),
            dashboard_headers(),
            Query(PrincipalDirectoryQuery {
                query: "site-user".to_string(),
                cursor: None,
                limit: Some(20),
            }),
        )
        .await
        .into_response();
        assert_eq!(principal_search.status(), StatusCode::OK);
        let body = axum::body::to_bytes(principal_search.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(body["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["principal"]["id"] == "site-user-1"));

        let external_principal_search = handle_search_operator_principals(
            State(Arc::clone(&state)),
            dashboard_headers(),
            Query(PrincipalDirectoryQuery {
                query: "wechat".to_string(),
                cursor: None,
                limit: Some(20),
            }),
        )
        .await
        .into_response();
        assert_eq!(external_principal_search.status(), StatusCode::OK);
        let body = axum::body::to_bytes(external_principal_search.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(body["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| { entry["principal"]["id"] == "o9cq80-lk788_j4zgPcOdjWMblvY@im.wechat" }));

        let status_response = handle_status(
            State(Arc::clone(&state)),
            dashboard_headers(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(status_response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(status_response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["identity_mode"], "trusted-gateway");
        assert_eq!(body["identity_provider_id"], "morphz-site");

        let observed_sessions = handle_list_operator_principal_sessions(
            State(Arc::clone(&state)),
            Path("site-user-1".to_string()),
            dashboard_headers(),
            Query(OperatorPrincipalSessionsQuery {
                include_archived: true,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(observed_sessions.status(), StatusCode::OK);

        let operator_read = handle_get_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery {
                session_id: None,
                principal_id: Some("site-user-1".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_read.status(), StatusCode::OK);

        // Listing a foreign/ delegated Session as Operator must also allow
        // reading it without silently adding the default Principal to it.
        let bindings_before = runtime
            .list_session_principals("gateway-session-a")
            .await
            .unwrap();
        runtime
            .publish(Event::new(
                "operator-read-progress".to_string(),
                "test".to_string(),
                "test".to_string(),
                "chat/progress".to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!("context-test")),
                    ("session_id".to_string(), json!("gateway-session-a")),
                    ("text".to_string(), json!("Child task is running")),
                ]),
            ))
            .await
            .unwrap();
        runtime
            .publish(Event::new(
                "operator-other-session".to_string(),
                "test".to_string(),
                "test".to_string(),
                "chat/progress".to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!("context-test")),
                    ("session_id".to_string(), json!("gateway-session-wechat")),
                    ("text".to_string(), json!("Another session")),
                ]),
            ))
            .await
            .unwrap();
        for (headers, principal_id, expected) in [
            (dashboard_headers(), None, StatusCode::OK),
            (gateway_headers(Some("site-user-1")), None, StatusCode::OK),
            (
                gateway_headers(Some("site-user-2")),
                None,
                StatusCode::FORBIDDEN,
            ),
            (
                dashboard_headers(),
                Some("site-user-2".to_string()),
                StatusCode::FORBIDDEN,
            ),
            (HeaderMap::new(), None, StatusCode::UNAUTHORIZED),
        ] {
            let response = handle_get_session_events(
                State(Arc::clone(&state)),
                Path("gateway-session-a".to_string()),
                headers.clone(),
                Query(EventQuery {
                    principal_id: principal_id.clone(),
                    conversation_only: true,
                    ..Default::default()
                }),
            )
            .await
            .into_response();
            assert_eq!(response.status(), expected);
            if expected == StatusCode::OK {
                let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: Value = serde_json::from_slice(&body).unwrap();
                assert!(body["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|event| event["id"] == "operator-read-progress"));
            }
            let timeline = handle_get_session_timeline(
                State(Arc::clone(&state)),
                Path("gateway-session-a".to_string()),
                headers.clone(),
                Query(SessionTimelineHttpQuery {
                    principal_id: principal_id.clone(),
                    ..Default::default()
                }),
            )
            .await;
            assert_eq!(timeline.status(), expected);
            let exact = handle_get_session_event(
                State(Arc::clone(&state)),
                Path((
                    "gateway-session-a".to_string(),
                    "operator-read-progress".to_string(),
                )),
                headers,
                Query(AuthQuery {
                    principal_id,
                    ..Default::default()
                }),
            )
            .await;
            assert_eq!(exact.status(), expected);
            if expected == StatusCode::OK {
                let body = axum::body::to_bytes(exact.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(body["event"]["id"], "operator-read-progress");
            }
        }
        for event_id in ["operator-other-session", "missing-event"] {
            let response = handle_get_session_event(
                State(Arc::clone(&state)),
                Path(("gateway-session-a".to_string(), event_id.to_string())),
                gateway_headers(Some("site-user-1")),
                Query(AuthQuery::default()),
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
        let operator_session = handle_get_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(operator_session.status(), StatusCode::OK);
        // A read-only connection identity must not turn operator visibility
        // into membership, nor disclose another participant's identity.
        for (headers, expected) in [
            (gateway_headers(Some("site-user-1")), StatusCode::OK),
            (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
            (dashboard_headers(), StatusCode::FORBIDDEN),
            (HeaderMap::new(), StatusCode::UNAUTHORIZED),
        ] {
            let response = handle_get_session_principal(
                State(Arc::clone(&state)),
                Path("gateway-session-a".to_string()),
                headers,
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            assert_eq!(response.status(), expected);
            if expected == StatusCode::OK {
                let body = axum::body::to_bytes(response.into_body(), 16_384)
                    .await
                    .unwrap();
                let value: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(value["principal_id"], "site-user-1");
                assert_eq!(value["session_id"], "gateway-session-a");
            }
        }
        for (headers, expected) in [
            (gateway_headers(Some("site-user-1")), StatusCode::NOT_FOUND),
            (gateway_headers(Some("site-user-2")), StatusCode::FORBIDDEN),
            (dashboard_headers(), StatusCode::FORBIDDEN),
            (HeaderMap::new(), StatusCode::UNAUTHORIZED),
        ] {
            let path = ("gateway-session-a".to_string(), "missing-root".to_string());
            let read = handle_session_turn_thread(
                State(Arc::clone(&state)),
                Path(path.clone()),
                headers.clone(),
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            assert_eq!(read.status(), expected);
            let write = handle_cancel_session_turn_thread(
                State(Arc::clone(&state)),
                Path(path),
                headers,
                Query(AuthQuery::default()),
                Json(CancelSessionTurnRequest {
                    expected_revision: 1,
                }),
            )
            .await
            .into_response();
            assert_eq!(write.status(), expected);
        }
        let projection = handle_get_session_context(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(projection.status(), StatusCode::OK);
        let missing = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("nonexistent-session".to_string()),
            dashboard_headers(),
            Query(EventQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            serde_json::to_value(
                runtime
                    .list_session_principals("gateway-session-a")
                    .await
                    .unwrap()
            )
            .unwrap(),
            serde_json::to_value(bindings_before).unwrap()
        );
        assert!(state
            .sdk
            .authorize_session(
                &state.sdk.default_principal().principal_id,
                "gateway-session-a"
            )
            .await
            .is_err());

        // Participant policy presets live on `PATCH /api/sessions/:id/policy`
        // and use explicit `"inherit"` instead of nullable permission_mode.
        assert!(
            serde_json::from_value::<UpdateSessionRequest>(json!({
                "permission_mode": "request_approval"
            }))
            .is_err(),
            "regular session update must reject policy fields"
        );
        for (principal, patch, expected_status, expected_mode) in [
            (
                "site-user-1",
                json!({"permission_mode":"request_approval"}),
                StatusCode::OK,
                Some(crate::permission::PermissionMode::RequestApproval),
            ),
            (
                "site-user-2",
                json!({"permission_mode":"inherit"}),
                StatusCode::FORBIDDEN,
                Some(crate::permission::PermissionMode::RequestApproval),
            ),
            (
                "site-user-1",
                json!({"permission_mode":"inherit"}),
                StatusCode::OK,
                None,
            ),
            (
                "site-user-1",
                json!({"permission_mode":"inherit"}),
                StatusCode::OK,
                None,
            ),
            (
                "site-user-1",
                json!({"permission_mode":"custom"}),
                StatusCode::BAD_REQUEST,
                None,
            ),
        ] {
            let response = handle_update_session_policy(
                State(Arc::clone(&state)),
                Path("gateway-session-a".into()),
                gateway_headers(Some(principal)),
                Query(AuthQuery::default()),
                Json(serde_json::from_value(patch).unwrap()),
            )
            .await
            .into_response();
            assert_eq!(response.status(), expected_status);
            assert_eq!(
                runtime
                    .get_session("gateway-session-a")
                    .await
                    .unwrap()
                    .unwrap()
                    .permission_mode,
                expected_mode
            );
        }
        let rename_response = handle_update_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".into()),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                title: Some("Main".into()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(rename_response.status(), StatusCode::OK);

        // A Dashboard Operator may change the Session's Evaluation model as
        // control-plane policy without impersonating its participant.
        let operator_model_update = handle_update_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                title: None,
                status: None,
                model_alias: Some("fixture-model".to_string()),
                reasoning_effort: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_model_update.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap()
                .model_alias
                .as_deref(),
            Some("fixture-model")
        );
        let refreshed_sessions = handle_list_operator_principal_sessions(
            State(Arc::clone(&state)),
            Path("site-user-1".to_string()),
            dashboard_headers(),
            Query(OperatorPrincipalSessionsQuery {
                include_archived: true,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(refreshed_sessions.status(), StatusCode::OK);
        let body = axum::body::to_bytes(refreshed_sessions.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let refreshed = body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|session| session["id"] == "gateway-session-a")
            .unwrap();
        assert_eq!(refreshed["model_alias"], "fixture-model");

        // Session context sharing on `PATCH /api/sessions/:id/policy` may be
        // updated by the Operator or the Session's owning Principal, while
        // non-owning Principals remain rejected with 403 Forbidden.
        let operator_sharing_update = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                context_sharing: Some(crate::memory::SessionContextSharing::Isolated),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_sharing_update.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap()
                .context_sharing,
            crate::memory::SessionContextSharing::Isolated
        );
        let foreign_sharing_update = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("site-user-2")),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                context_sharing: Some(crate::memory::SessionContextSharing::Shared),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(foreign_sharing_update.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap()
                .context_sharing,
            crate::memory::SessionContextSharing::Isolated
        );
        let owner_sharing_update = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            gateway_headers(Some("site-user-1")),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                context_sharing: Some(crate::memory::SessionContextSharing::Shared),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(owner_sharing_update.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session("gateway-session-a")
                .await
                .unwrap()
                .unwrap()
                .context_sharing,
            crate::memory::SessionContextSharing::Shared
        );

        // The exception is intentionally narrow: participant-owned metadata
        // remains read-only to the observing Operator.
        let operator_title_update = handle_update_session(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                title: Some("Operator must not rewrite this".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_title_update.status(), StatusCode::FORBIDDEN);

        // Observation scope is intentionally ignored by write endpoints. An
        // Operator may inspect a Principal's Session, but may not send a
        // message while impersonating that Principal.
        let operator_impersonated_send = handle_send_message(
            State(Arc::clone(&state)),
            Path("gateway-session-a".to_string()),
            dashboard_headers(),
            Query(AuthQuery {
                session_id: None,
                principal_id: Some("site-user-1".to_string()),
                ..Default::default()
            }),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "operator must not impersonate".to_string(),
                client_message_id: Some("operator-impersonation-message".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(operator_impersonated_send.status(), StatusCode::FORBIDDEN);

        let operator = handle_create_session(
            State(state),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("dashboard-session-in-trusted-mode".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Dashboard".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(operator.status(), StatusCode::CREATED);
    }

    #[tokio::test]
    async fn trusted_gateway_can_explicitly_claim_legacy_session_mapping() {
        let (_database, default_state, runtime) = test_state().await;
        runtime
            .create_session(NewSession {
                id: "legacy-site-session".to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "Legacy".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let state = Arc::new(AppState {
            runtime: runtime.clone(),
            sdk: MorphzSdk::new(runtime),
            broadcast_tx: default_state.broadcast_tx.clone(),
            auth_token: Some("dashboard-secret".to_string()),
            gateway_token: Some("gateway-secret".to_string()),
            default_agent_id: "agent-test".to_string(),
            default_context_id: "context-test".to_string(),
            identity: ServerIdentityConfig {
                mode: ServerIdentityMode::TrustedGateway,
                provider_id: "morphz-site".to_string(),
                service_token_env: "MORPHZ_API_TOKEN".to_string(),
            },
            core_config_path: default_state.core_config_path.clone(),
            managed_config_path: default_state.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });

        let claim = handle_bind_session_principal(
            State(Arc::clone(&state)),
            Path("legacy-site-session".to_string()),
            gateway_headers(Some("site-user-9")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(claim.status(), StatusCode::OK);

        let read = handle_get_session(
            State(state),
            Path("legacy-site-session".to_string()),
            gateway_headers(Some("site-user-9")),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(read.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn dashboard_reasoning_control_persists_for_restart_and_changes_subsequent_requests() {
        let (_database, state, runtime) = test_state().await;
        let managed_config_path = state.managed_config_path.clone().unwrap();
        let response = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: None,
                reasoning_effort: Some("none".to_string()),
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();

        if response.status() != StatusCode::OK {
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "unexpected inference response {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }
        assert_eq!(runtime.reasoning_effort(), Some(ReasoningEffort::Off));
        assert_eq!(runtime.config().llm.reasoning_effort, None);
        let managed = std::fs::read_to_string(managed_config_path).unwrap();
        assert!(managed.contains("reasoning_effort = \"none\""));
    }

    #[tokio::test]
    async fn dashboard_exposes_only_native_grok_45_effort_levels_and_rejects_max() {
        let tmp = TempSqliteDb::new().unwrap();
        let database_path = tmp.path().to_path_buf();
        let mut config = AppConfig::default();
        config.llm.model = "grok-route".to_string();
        config.provider_instances.insert(
            "xai-subscription".to_string(),
            ProviderInstanceConfig {
                adapter: "xai-subscription".to_string(),
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "https://cli-chat-proxy.grok.com/v1".to_string(),
                accounts: vec!["xai-account".to_string()],
                ..ProviderInstanceConfig::default()
            },
        );
        config.auth_accounts.insert(
            "xai-account".to_string(),
            AuthAccountConfig {
                auth_adapter: "none".to_string(),
                provider: Some("xai-subscription".to_string()),
                ..AuthAccountConfig::default()
            },
        );
        config.model_routes.insert(
            "grok-route".to_string(),
            crate::config::ModelRouteConfig {
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "xai-subscription".to_string(),
                    account: Some("xai-account".to_string()),
                    model: "grok-4.5".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..crate::config::ModelRouteConfig::default()
            },
        );
        let (state, runtime) =
            test_state_at_with_config_auth_and_secrets(&database_path, false, config, None, None)
                .await;

        let options = runtime.inference_model_options().await.unwrap();
        assert_eq!(
            options[0].supported_reasoning_efforts.as_deref(),
            Some(["low".to_string(), "medium".to_string(), "high".to_string()].as_slice())
        );

        let response = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: Some("grok-route".to_string()),
                reasoning_effort: Some("max".to_string()),
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("supports only: low, medium, high"));
        assert_eq!(runtime.reasoning_effort(), None);
    }

    #[tokio::test]
    async fn provider_catalog_http_mutations_compose_before_runtime_restart() {
        let tmp = TempSqliteDb::new().unwrap();
        let database_path = tmp.path().to_path_buf();
        let (state, _runtime) = test_state_at_with_workers(&database_path, false).await;
        let managed_config_path = state.managed_config_path.clone().unwrap();
        let provider = ProviderInstanceConfig {
            adapter: "openai-compatible".to_string(),
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "http://localhost:9911/v1".to_string(),
            ..ProviderInstanceConfig::default()
        };
        let response = handle_put_provider_instance_config(
            State(Arc::clone(&state)),
            Path("secondary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(provider.clone()),
        )
        .await
        .into_response();
        if response.status() != StatusCode::OK {
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "unexpected provider mutation response {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }

        let account = AuthAccountConfig {
            auth_adapter: "none".to_string(),
            provider: Some("secondary".to_string()),
            label: Some("Local anonymous".to_string()),
            ..AuthAccountConfig::default()
        };
        let response = handle_put_auth_account_config(
            State(Arc::clone(&state)),
            Path("secondary-local".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(account),
        )
        .await
        .into_response();
        if response.status() != StatusCode::OK {
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "unexpected account mutation response {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }

        let response = handle_put_provider_instance_config(
            State(Arc::clone(&state)),
            Path("secondary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ProviderInstanceConfig {
                accounts: vec!["secondary-local".to_string()],
                ..provider
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);

        let response = handle_put_model_route_config(
            State(state),
            Path("coding-secondary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ModelRouteConfig {
                aliases: vec!["secondary/coding".to_string()],
                candidates: vec![crate::config::ModelRouteCandidateConfig {
                    provider: "secondary".to_string(),
                    model: "coding-model".to_string(),
                    ..crate::config::ModelRouteCandidateConfig::default()
                }],
                ..ModelRouteConfig::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);

        let managed: AppConfig =
            toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
        assert_eq!(
            managed.provider_instances["secondary"].accounts,
            ["secondary-local"]
        );
        assert_eq!(
            managed.auth_accounts["secondary-local"].provider.as_deref(),
            Some("secondary")
        );
        assert_eq!(
            managed.model_routes["coding-secondary"].aliases,
            ["secondary/coding"]
        );
    }

    #[tokio::test]
    async fn dashboard_auto_review_model_is_hot_applied_persisted_and_removable() {
        let (_database, state, runtime) = test_state().await;
        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        assert_eq!(
            snapshot.reviewer,
            crate::permission::ReviewerKind::AutoReview
        );
        assert_eq!(snapshot.auto_review_model, None);
        let route_id = snapshot
            .model_routes
            .keys()
            .next()
            .cloned()
            .expect("fixture provider must expose one route");

        let response = handle_update_auto_review_model(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateAutoReviewModelRequest {
                model: Some(route_id.clone()),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            runtime.auto_review_model().as_deref(),
            Some(route_id.as_str())
        );
        assert_eq!(
            runtime
                .provider_control_snapshot()
                .await
                .unwrap()
                .auto_review_model
                .as_deref(),
            Some(route_id.as_str())
        );
        let managed_path = state.managed_config_path.as_deref().unwrap();
        let persisted: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
        assert_eq!(
            persisted.permissions.auto_review_model.as_deref(),
            Some(route_id.as_str())
        );

        let response = handle_update_auto_review_model(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateAutoReviewModelRequest { model: None }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(runtime.auto_review_model(), None);
        let restored: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
        assert_eq!(restored.permissions.auto_review_model, None);
    }

    #[tokio::test]
    async fn agent_provider_policy_operator_api_and_catalog_saves_preserve_exclusions() {
        let temp = tempfile::tempdir().unwrap();
        let (mut state, runtime) =
            test_state_at_with_workers(&temp.path().join("runtime.db"), false).await;
        Arc::get_mut(&mut state).unwrap().auth_token = Some("dashboard-secret".into());
        runtime.start().await.unwrap();
        let mut config = runtime.provider_catalog_config().unwrap();
        for id in ["account-a", "account-b"] {
            config.auth_accounts.insert(
                id.into(),
                AuthAccountConfig {
                    auth_adapter: "none".into(),
                    ..Default::default()
                },
            );
        }
        runtime
            .replace_provider_catalog(config.clone())
            .await
            .unwrap();
        let mode = crate::memory::AgentProviderPolicyMode::Restricted;
        let unauthorized = handle_set_agent_provider_policy(
            State(state.clone()),
            Path("agent-test".into()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutAgentProviderPolicyRequest {
                mode,
                accounts: vec![],
                expected_revision: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        let restricted = handle_set_agent_provider_policy(
            State(state.clone()),
            Path("agent-test".into()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(PutAgentProviderPolicyRequest {
                mode,
                accounts: vec!["account-a".into()],
                expected_revision: Some(1),
            }),
        )
        .await
        .into_response();
        assert_eq!(restricted.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .agent_provider_bindings("agent-test")
                .await
                .unwrap()
                .bindings
                .len(),
            1
        );
        let inherit = crate::memory::AgentProviderPolicyMode::Inherit;
        let stale = handle_set_agent_provider_policy(
            State(state.clone()),
            Path("agent-test".into()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(PutAgentProviderPolicyRequest {
                mode: inherit,
                accounts: vec![],
                expected_revision: Some(1),
            }),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        for (mode, accounts) in [
            (inherit, vec!["account-a".into()]),
            (mode, vec!["missing".into()]),
        ] {
            let invalid = handle_set_agent_provider_policy(
                State(state.clone()),
                Path("agent-test".into()),
                dashboard_headers(),
                Query(AuthQuery::default()),
                Json(PutAgentProviderPolicyRequest {
                    mode,
                    accounts,
                    expected_revision: None,
                }),
            )
            .await
            .into_response();
            assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        }
        let restored = handle_set_agent_provider_policy(
            State(state.clone()),
            Path("agent-test".into()),
            dashboard_headers(),
            Query(AuthQuery::default()),
            Json(PutAgentProviderPolicyRequest {
                mode: inherit,
                accounts: vec![],
                expected_revision: Some(2),
            }),
        )
        .await
        .into_response();
        assert_eq!(restored.status(), StatusCode::OK);
        runtime
            .unbind_agent_provider_account("agent-test", "account-a")
            .await
            .unwrap();
        bind_dashboard_default_agent_provider_account(&state, "account-a")
            .await
            .unwrap();
        config.auth_accounts.insert(
            "account-c".into(),
            AuthAccountConfig {
                auth_adapter: "none".into(),
                ..Default::default()
            },
        );
        runtime.replace_provider_catalog(config).await.unwrap();
        let policy = runtime.agent_provider_bindings("agent-test").await.unwrap();
        assert_eq!(policy.mode, inherit);
        assert_eq!(policy.revision, 4);
        assert_eq!(policy.excluded_accounts, vec!["account-a"]);
        assert_eq!(
            policy
                .bindings
                .iter()
                .map(|binding| binding.account_id.as_str())
                .collect::<Vec<_>>(),
            vec!["account-b", "account-c"]
        );
    }

    #[tokio::test]
    async fn dashboard_can_delete_an_account_bound_only_to_its_default_agent() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let (state, runtime) = test_state_at_with_config_auth_and_secrets(
            &database_path,
            true,
            AppConfig::default(),
            None,
            None,
        )
        .await;

        let account_id = "dashboard-default-account";
        let created = handle_put_auth_account_config(
            State(Arc::clone(&state)),
            Path(account_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(AuthAccountConfig {
                auth_adapter: "none".to_string(),
                ..AuthAccountConfig::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(created.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .agent_provider_bindings("agent-test")
                .await
                .unwrap()
                .bindings
                .iter()
                .map(|binding| binding.account_id.as_str())
                .collect::<Vec<_>>(),
            vec![account_id]
        );

        let deleted = handle_delete_provider_account(
            State(Arc::clone(&state)),
            Path(account_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(deleted.status(), StatusCode::OK);
        assert!(!runtime
            .provider_catalog_config()
            .unwrap()
            .auth_accounts
            .contains_key(account_id));
        assert!(runtime
            .agent_provider_bindings("agent-test")
            .await
            .unwrap()
            .bindings
            .is_empty());
    }

    #[tokio::test]
    async fn api_connection_read_and_update_require_operator_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let (mut state, _) =
            test_state_at_with_workers(&dir.path().join("store.sqlite"), false).await;
        let config = Arc::get_mut(&mut state).unwrap();
        config.auth_token = Some("dashboard-secret".into());
        config.gateway_token = Some("gateway-secret".into());
        config.identity.mode = ServerIdentityMode::TrustedGateway;
        for headers in [HeaderMap::new(), gateway_headers(Some("site-user"))] {
            let read = handle_get_api_connection(
                State(Arc::clone(&state)),
                Path("missing-account".into()),
                headers.clone(),
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            assert_eq!(read.status(), StatusCode::UNAUTHORIZED);
            let write = handle_update_api_connection(
                State(Arc::clone(&state)),
                Path("missing-account".into()),
                headers,
                Query(AuthQuery::default()),
                Json(crate::sdk::ApiConnectionUpdate::Credential {
                    expected_version: "unknown".into(),
                    api_key: "must-not-save".into(),
                }),
            )
            .await
            .into_response();
            assert_eq!(write.status(), StatusCode::UNAUTHORIZED);
        }
        assert!(state
            .sdk
            .list_managed_secrets(None, 100)
            .unwrap()
            .items
            .is_empty());
        let authorized = handle_get_api_connection(
            State(state),
            Path("missing-account".into()),
            dashboard_headers(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(authorized.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn dashboard_provider_setup_atomically_persists_a_complete_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let (state, _runtime) = test_state_at_with_config_auth_and_secrets(
            &database_path,
            false,
            AppConfig::default(),
            None,
            None,
        )
        .await;
        let managed_config_path = state.managed_config_path.clone().unwrap();

        let response = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "dashboard-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: "http://localhost:9912/v1".to_string(),
                    accounts: vec!["dashboard-account".to_string()],
                    ..ProviderInstanceConfig::default()
                },
                account_id: "dashboard-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "credential".to_string(),
                    credential_ref: "dashboard-credential".to_string(),
                    provider: Some("dashboard-provider".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: Some("dashboard-credential".to_string()),
                credential: Some(crate::config::CredentialConfig {
                    source: crate::config::CredentialSource::Env,
                    name: Some("MORPHZ_PROVIDER_DASHBOARD_API_KEY".to_string()),
                    ..crate::config::CredentialConfig::default()
                }),
                managed_secret: Some(PutManagedSecretRequest {
                    name: "MORPHZ_PROVIDER_DASHBOARD_API_KEY".to_string(),
                    value: "dashboard-secret-value".to_string(),
                    scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                    scope_id: None,
                    value_backend: None,
                }),
                route_id: "dashboard-model".to_string(),
                route: ModelRouteConfig {
                    aliases: vec!["dashboard/model".to_string()],
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "dashboard-provider".to_string(),
                        account: Some("dashboard-account".to_string()),
                        model: "physical-model".to_string(),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        let response_status = response.status();
        let response_body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            response_status,
            StatusCode::OK,
            "Provider setup failed: {}",
            String::from_utf8_lossy(&response_body)
        );

        let managed: AppConfig =
            toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
        assert_eq!(
            managed.provider_instances["dashboard-provider"].accounts,
            ["dashboard-account"]
        );
        assert_eq!(
            managed.auth_accounts["dashboard-account"].credential_ref,
            "dashboard-credential"
        );
        assert_eq!(
            managed.credentials["dashboard-credential"].name.as_deref(),
            Some("MORPHZ_PROVIDER_DASHBOARD_API_KEY")
        );
        assert_eq!(
            managed.model_routes["dashboard-model"].aliases,
            ["dashboard/model"]
        );
        assert_eq!(managed.llm.model, "dashboard-model");
        assert!(!std::fs::read_to_string(&managed_config_path)
            .unwrap()
            .contains("dashboard-secret-value"));
        let secrets = state.sdk.list_managed_secrets(None, 100).unwrap().items;
        assert_eq!(secrets.len(), 1);
        assert_eq!(secrets[0].name, "MORPHZ_PROVIDER_DASHBOARD_API_KEY");

        // Editing reuses this account, route and secret; it is not onboarding.
        let original = state
            .sdk
            .api_connection_settings("dashboard-account")
            .unwrap();
        assert!(original.key_editable);
        let read = handle_get_api_connection(
            State(Arc::clone(&state)),
            Path("dashboard-account".into()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(read.status(), StatusCode::OK);
        let body = axum::body::to_bytes(read.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(!text.contains("dashboard-secret-value"));
        assert!(!text.contains("credential_ref"));
        assert!(!text.contains("MORPHZ_PROVIDER_DASHBOARD_API_KEY"));
        for url in [
            "http://example.com/v1",
            "https://user:password@example.com",
            "https://example.com?api_key=secret",
            "https://example.com/#secret",
        ] {
            let error = state
                .sdk
                .update_api_connection(
                    &managed_config_path,
                    "dashboard-account",
                    crate::sdk::ApiConnectionUpdate::Endpoint {
                        expected_version: original.version.clone(),
                        base_url: url.into(),
                    },
                )
                .await
                .unwrap_err();
            assert_eq!(error.code, SdkErrorCode::InvalidArgument);
        }
        let changed = state
            .sdk
            .update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Endpoint {
                    expected_version: original.version.clone(),
                    base_url: "http://localhost:9913/v1/".into(),
                },
            )
            .await
            .unwrap();
        assert_eq!(changed.base_url, "http://localhost:9913/v1");
        assert_ne!(changed.version, original.version);
        let mut expected = managed.clone();
        expected
            .provider_instances
            .get_mut("dashboard-provider")
            .unwrap()
            .base_url = changed.base_url.clone();
        let saved: AppConfig =
            toml::from_str(&std::fs::read_to_string(&managed_config_path).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(saved).unwrap(),
            serde_json::to_value(expected).unwrap()
        );
        assert_eq!(
            state.sdk.list_managed_secrets(None, 100).unwrap().items,
            secrets
        );
        let stale = state
            .sdk
            .update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Credential {
                    expected_version: original.version,
                    api_key: "must-not-save".into(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(stale.code, SdkErrorCode::Conflict);
        assert_eq!(
            state.sdk.list_managed_secrets(None, 100).unwrap().items,
            secrets
        );
        let rotated = state
            .sdk
            .update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Credential {
                    expected_version: changed.version.clone(),
                    api_key: "rotated-test-secret".into(),
                },
            )
            .await
            .unwrap();
        assert_ne!(rotated.version, changed.version);
        let updated_secrets = state.sdk.list_managed_secrets(None, 100).unwrap().items;
        assert_eq!(
            updated_secrets.len(),
            1,
            "rotation must not leak orphan credentials"
        );
        assert_eq!(updated_secrets[0].name, secrets[0].name);
        assert_eq!(updated_secrets[0].value_backend, secrets[0].value_backend);
        assert_eq!(updated_secrets[0].created_at, secrets[0].created_at);
        assert!(!serde_json::to_string(&rotated)
            .unwrap()
            .contains("rotated-test-secret"));
        let (one, two) = tokio::join!(
            state.sdk.update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Endpoint {
                    expected_version: rotated.version.clone(),
                    base_url: "http://localhost:9914/v1".into()
                }
            ),
            state.sdk.update_api_connection(
                &managed_config_path,
                "dashboard-account",
                crate::sdk::ApiConnectionUpdate::Endpoint {
                    expected_version: rotated.version,
                    base_url: "http://localhost:9915/v1".into()
                }
            )
        );
        assert_eq!(
            usize::from(one.is_ok()) + usize::from(two.is_ok()),
            1,
            "concurrent stale edits must not overwrite one another"
        );
        let mut shared = managed.auth_accounts["dashboard-account"].clone();
        shared.label = Some("Shared API account".into());
        state
            .sdk
            .put_auth_account_config(&managed_config_path, "shared-account", shared)
            .await
            .unwrap();
        let shared = state
            .sdk
            .api_connection_settings("dashboard-account")
            .unwrap();
        assert_eq!(shared.endpoint_accounts.len(), 2);
        assert_eq!(shared.key_accounts.len(), 2);
        assert!(shared
            .endpoint_accounts
            .contains(&"Shared API account".to_string()));
        assert!(shared
            .key_accounts
            .contains(&"Shared API account".to_string()));
    }

    #[tokio::test]
    async fn dashboard_api_key_account_lifecycle_is_hot_and_cascading() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let (state, runtime) = test_state_at_with_config_auth_and_secrets(
            &database_path,
            false,
            AppConfig::default(),
            None,
            None,
        )
        .await;
        let setup = |suffix: &str, with_secret: bool| {
            let env_suffix = suffix.to_ascii_uppercase();
            PutProviderCatalogSetupRequest {
                provider_id: format!("provider-{suffix}"),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: format!("http://{suffix}.example.test/v1"),
                    accounts: vec![format!("account-{suffix}")],
                    ..ProviderInstanceConfig::default()
                },
                account_id: format!("account-{suffix}"),
                account: AuthAccountConfig {
                    auth_adapter: if with_secret { "credential" } else { "none" }.to_string(),
                    credential_ref: if with_secret {
                        format!("credential-{suffix}")
                    } else {
                        String::new()
                    },
                    provider: Some(format!("provider-{suffix}")),
                    label: Some(format!("Account {suffix}")),
                    ..AuthAccountConfig::default()
                },
                credential_id: with_secret.then(|| format!("credential-{suffix}")),
                credential: with_secret.then(|| crate::config::CredentialConfig {
                    source: crate::config::CredentialSource::Env,
                    name: Some(format!("MORPHZ_PROVIDER_{env_suffix}_API_KEY")),
                    ..crate::config::CredentialConfig::default()
                }),
                managed_secret: with_secret.then(|| PutManagedSecretRequest {
                    name: format!("MORPHZ_PROVIDER_{env_suffix}_API_KEY"),
                    value: format!("secret-{suffix}"),
                    scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                    scope_id: None,
                    value_backend: None,
                }),
                route_id: format!("route-{suffix}"),
                route: ModelRouteConfig {
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: format!("provider-{suffix}"),
                        account: Some(format!("account-{suffix}")),
                        model: format!("model-{suffix}"),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }
        };

        for request in [setup("primary", true), setup("backup", false)] {
            let response = handle_put_provider_catalog_setup(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(request),
            )
            .await
            .into_response();
            assert_eq!(response.status(), StatusCode::OK);
        }

        let disabled = handle_control_provider_account(
            State(Arc::clone(&state)),
            Path("account-primary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ControlProviderAccountRequest {
                action: ProviderAccountControlAction::Disable,
                expected_revision: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(disabled.status(), StatusCode::OK);
        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        let disabled_account = &snapshot.auth_accounts["account-primary"];
        assert!(!disabled_account.effective_enabled);

        let enabled = handle_control_provider_account(
            State(Arc::clone(&state)),
            Path("account-primary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ControlProviderAccountRequest {
                action: ProviderAccountControlAction::Enable,
                expected_revision: disabled_account.state.as_ref().map(|state| state.revision),
            }),
        )
        .await
        .into_response();
        assert_eq!(enabled.status(), StatusCode::OK);

        let mut renamed =
            runtime.provider_catalog_config().unwrap().auth_accounts["account-primary"].clone();
        renamed.label = Some("Renamed account".to_string());
        let renamed_response = handle_put_auth_account_config(
            State(Arc::clone(&state)),
            Path("account-primary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(renamed),
        )
        .await
        .into_response();
        assert_eq!(renamed_response.status(), StatusCode::OK);
        assert_eq!(
            runtime.provider_catalog_config().unwrap().auth_accounts["account-primary"]
                .label
                .as_deref(),
            Some("Renamed account")
        );

        let deleted = handle_delete_provider_account(
            State(Arc::clone(&state)),
            Path("account-primary".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(deleted.status(), StatusCode::OK);

        let live = runtime.provider_catalog_config().unwrap();
        assert!(!live.auth_accounts.contains_key("account-primary"));
        assert!(!live.provider_instances.contains_key("provider-primary"));
        assert!(!live.model_routes.contains_key("route-primary"));
        assert!(!live.credentials.contains_key("credential-primary"));
        assert_eq!(live.llm.model, "route-backup");
        assert!(live.auth_accounts.contains_key("account-backup"));
        assert!(state
            .sdk
            .list_managed_secrets(None, 100)
            .unwrap()
            .items
            .is_empty());

        let managed_path = state.managed_config_path.as_deref().unwrap();
        let managed: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_path).unwrap()).unwrap();
        assert!(!managed.auth_accounts.contains_key("account-primary"));
        assert!(!managed.provider_instances.contains_key("provider-primary"));
        assert!(!managed.model_routes.contains_key("route-primary"));
        assert!(!managed.credentials.contains_key("credential-primary"));
        assert_eq!(managed.llm.model, "route-backup");
    }

    #[tokio::test]
    async fn dashboard_provider_setup_rolls_back_new_secret_when_catalog_is_invalid() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let (state, _runtime) = test_state_at_with_workers(&database_path, false).await;

        let response = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "invalid-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: "http://localhost:9912/v1".to_string(),
                    accounts: vec!["invalid-account".to_string()],
                    ..ProviderInstanceConfig::default()
                },
                account_id: "invalid-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "credential".to_string(),
                    credential_ref: "invalid-credential".to_string(),
                    provider: Some("invalid-provider".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: Some("invalid-credential".to_string()),
                credential: Some(crate::config::CredentialConfig {
                    source: crate::config::CredentialSource::Env,
                    name: Some("MORPHZ_PROVIDER_ROLLBACK_API_KEY".to_string()),
                    ..crate::config::CredentialConfig::default()
                }),
                managed_secret: Some(PutManagedSecretRequest {
                    name: "MORPHZ_PROVIDER_ROLLBACK_API_KEY".to_string(),
                    value: "must-not-remain".to_string(),
                    scope_kind: crate::secret_store::SecretScopeKind::Runtime,
                    scope_id: None,
                    value_backend: None,
                }),
                route_id: "invalid-route".to_string(),
                route: ModelRouteConfig {
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "missing-provider".to_string(),
                        account: Some("invalid-account".to_string()),
                        model: "physical-model".to_string(),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(state
            .sdk
            .list_managed_secrets(None, 100)
            .unwrap()
            .items
            .is_empty());
        assert!(!state.managed_config_path.as_ref().unwrap().exists());
    }

    // All cases start with the current configuration schema and a real router.
    // No legacy provider normalization or network/model request is involved.
    async fn account_model_hot_reload_case(scenario: &str) {
        let temp = tempfile::tempdir().unwrap();
        let database_path = temp.path().join("runtime.db");
        let config = AppConfig::default();
        let client = Arc::new(crate::provider::routing::RoutedClient::empty(
            config.llm.clone(),
        ));
        let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
            &database_path,
            false,
            config,
            client.clone(),
            None,
            None,
        )
        .await;
        let path = state.managed_config_path.as_deref().unwrap();
        let provider = ProviderInstanceConfig {
            adapter: "openai-compatible".into(),
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "https://models.example.test/v1".into(),
            accounts: vec!["model-account".into()],
            ..Default::default()
        };
        let account = AuthAccountConfig {
            auth_adapter: "none".into(),
            provider: Some("model-service".into()),
            ..Default::default()
        };
        let route_for = |model: &str| ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: "model-service".into(),
                account: Some("model-account".into()),
                model: model.into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        state
            .sdk
            .put_provider_catalog_config(
                path,
                "model-service",
                provider,
                "model-account",
                account,
                None,
                "baseline",
                route_for("baseline"),
            )
            .await
            .unwrap();
        assert!(runtime
            .provider_catalog_config()
            .unwrap()
            .providers
            .is_empty());

        for agent_id in ["agent-test", "agent-unconfigured"] {
            runtime
                .ensure_agent(NewAgent {
                    id: agent_id.into(),
                    title: agent_id.into(),
                    root_context_id: format!("context-{agent_id}"),
                })
                .await
                .unwrap();
            runtime
                .set_agent_provider_policy(
                    agent_id,
                    crate::memory::AgentProviderPolicyMode::Restricted,
                    &[],
                    Some(1),
                )
                .await
                .unwrap();
            runtime
                .ensure_context(NewCognitiveContext {
                    id: format!("context-{agent_id}"),
                    agent_id: agent_id.into(),
                    title: agent_id.into(),
                })
                .await
                .unwrap();
        }
        let authorized = runtime
            .bind_agent_provider_account("agent-test", "model-account")
            .await
            .unwrap();
        let unconfigured = runtime
            .agent_provider_bindings("agent-unconfigured")
            .await
            .unwrap();

        let store = SqliteStore::new(database_path.to_str().unwrap())
            .await
            .unwrap();
        store
            .replace_provider_model_catalog(
                "model-service",
                "model-account",
                "openai-compatible",
                "test",
                "openai-responses",
                "remote_provider",
                &["baseline".into(), "new-model".into()],
                Utc::now(),
            )
            .await
            .unwrap();
        drop(store);
        if scenario == "new-route-on-disk" {
            crate::config::save_managed_model_route_at(path, "new-model", &route_for("new-model"))
                .unwrap();
        }
        assert!(!runtime
            .provider_control_snapshot()
            .await
            .unwrap()
            .model_routes
            .contains_key("new-model"));

        for _ in 0..2 {
            let request = serde_json::from_value::<PutProviderAccountModelsRequest>(json!({
                "models": [{"id": "baseline"}, {"id": "new-model"}]
            }))
            .unwrap();
            let response = handle_put_provider_account_models(
                State(Arc::clone(&state)),
                Path("model-account".into()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(request),
            )
            .await
            .into_response();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

            let reopened = runtime.provider_control_snapshot().await.unwrap();
            let persisted: AppConfig =
                toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            assert!(persisted.providers.is_empty());
            assert_eq!(
                reopened.model_routes, persisted.model_routes,
                "reopening model management must reflect every persisted route"
            );
            assert!(reopened.model_routes.contains_key("new-model"));
            let response = handle_status(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let status: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert!(status["model_options"]
                .as_array()
                .unwrap()
                .iter()
                .any(|option| option["id"] == "new-model"));
            // Exercise the actual request router, not only the Dashboard projection.
            runtime.set_model("new-model").await.unwrap();
            let request_for = |agent_id: &str| ModelRequestContext {
                context_id: format!("context-{agent_id}"),
                session_id: format!("session-{agent_id}"),
                attempt_id: format!("attempt-{agent_id}"),
                objective_id: None,
                required_capabilities: Vec::new(),
            };
            let binding = client
                .bind_model_attempt(&request_for("agent-test"))
                .await
                .unwrap();
            assert_eq!(binding.physical_model, "new-model");
            assert_eq!(binding.auth_account_id, "model-account");
            assert!(client
                .bind_model_attempt(&request_for("agent-unconfigured"))
                .await
                .unwrap_err()
                .to_string()
                .contains("has no Provider Account binding"));
            assert_eq!(
                runtime.agent_provider_bindings("agent-test").await.unwrap(),
                authorized
            );
            assert_eq!(
                runtime
                    .agent_provider_bindings("agent-unconfigured")
                    .await
                    .unwrap(),
                unconfigured
            );
            runtime.set_model("baseline").await.unwrap();
        }

        if scenario == "alias-on-disk" {
            // A disk-side alias edit must also be applied by an otherwise identical save.
            let mut renamed = route_for("new-model");
            renamed.display_alias = Some("New model label".into());
            renamed.aliases = vec!["New model label".into()];
            crate::config::save_managed_model_route_at(path, "new-model", &renamed).unwrap();
            let request = serde_json::from_value::<PutProviderAccountModelsRequest>(json!({
                "models": [{"id": "baseline"}, {"id": "new-model", "alias": "New model label"}]
            }))
            .unwrap();
            let response = handle_put_provider_account_models(
                State(Arc::clone(&state)),
                Path("model-account".into()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(request),
            )
            .await
            .into_response();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                runtime
                    .inference_model_options()
                    .await
                    .unwrap()
                    .iter()
                    .find(|option| option.id == "new-model")
                    .unwrap()
                    .label,
                "New model label"
            );
        }

        let persisted: AppConfig = toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let client = Arc::new(
            crate::provider::routing::RoutedClient::new(&persisted, "baseline".into()).unwrap(),
        );
        let (_, restarted) = test_state_at_with_config_client_auth_and_secrets(
            &database_path,
            false,
            persisted,
            client,
            None,
            None,
        )
        .await;
        assert_eq!(
            restarted
                .agent_provider_bindings("agent-test")
                .await
                .unwrap(),
            authorized
        );
        assert_eq!(
            restarted
                .agent_provider_bindings("agent-unconfigured")
                .await
                .unwrap(),
            unconfigured
        );
        assert_eq!(
            runtime
                .inference_model_options()
                .await
                .unwrap()
                .iter()
                .map(|o| (&o.id, &o.label))
                .collect::<Vec<_>>(),
            restarted
                .inference_model_options()
                .await
                .unwrap()
                .iter()
                .map(|o| (&o.id, &o.label))
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn account_model_hot_reload_fresh_install_and_repeat_save() {
        account_model_hot_reload_case("fresh").await;
    }

    #[tokio::test]
    async fn account_model_hot_reload_applies_routes_already_on_disk() {
        account_model_hot_reload_case("new-route-on-disk").await;
    }

    #[tokio::test]
    async fn account_model_hot_reload_applies_alias_already_on_disk() {
        account_model_hot_reload_case("alias-on-disk").await;
    }

    #[tokio::test]
    async fn enabled_account_models_remain_visible_without_discovery_cache() {
        let tmp = TempSqliteDb::new().unwrap();
        let database_path = tmp.path().to_path_buf();
        let (state, runtime) = test_state_at_with_workers(&database_path, false).await;
        let managed_config_path = state.managed_config_path.clone().unwrap();

        let setup = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "subscription-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: "https://models.example.test/v1".to_string(),
                    accounts: vec!["subscription-account".to_string()],
                    models: BTreeMap::from([(
                        "physical-subscription-model".to_string(),
                        crate::config::ProviderModelConfig::default(),
                    )]),
                    ..ProviderInstanceConfig::default()
                },
                account_id: "subscription-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "none".to_string(),
                    provider: Some("subscription-provider".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: None,
                credential: None,
                managed_secret: None,
                route_id: "subscription-model".to_string(),
                route: ModelRouteConfig {
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "subscription-provider".to_string(),
                        account: Some("subscription-account".to_string()),
                        model: "physical-subscription-model".to_string(),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        assert_eq!(setup.status(), StatusCode::OK);
        assert!(runtime
            .configured_models()
            .contains(&"subscription-model".to_string()));

        let before_discovery = runtime.inference_model_options().await.unwrap();
        let configured = before_discovery
            .iter()
            .find(|option| option.id == "subscription-model")
            .expect("explicitly enabled model must not depend on discovery cache");
        assert_eq!(configured.label, "physical-subscription-model");
        assert_eq!(configured.physical_models, ["physical-subscription-model"]);
        assert_eq!(configured.source, "configured");

        let projection = SqliteStore::new(database_path.to_str().unwrap())
            .await
            .unwrap();
        projection
            .replace_provider_model_catalog(
                "subscription-provider",
                "subscription-account",
                "openai-compatible",
                "test",
                "openai-responses",
                "remote_provider",
                &["physical-subscription-model".to_string()],
                Utc::now(),
            )
            .await
            .unwrap();
        drop(projection);

        let saved = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("subscription-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderAccountModelsRequest {
                models: vec![ProviderAccountModelSelection {
                    supported_reasoning_efforts: Some(vec![
                        ReasoningEffort::High,
                        ReasoningEffort::XHigh,
                    ]),
                    anthropic_thinking: None,
                    prompt_cache_strategy: None,
                    id: "physical-subscription-model".to_string(),
                    alias: None,
                    context_window_tokens: Some(200_000),
                    max_input_tokens: None,
                    max_output_tokens: Some(4_000),
                    max_input_attachments: None,
                    max_input_attachment_bytes: None,
                    max_input_attachment_total_bytes: None,
                }],
            }),
        )
        .await
        .into_response();
        assert_eq!(saved.status(), StatusCode::OK);

        let after_enablement = runtime.inference_model_options().await.unwrap();
        assert_eq!(
            after_enablement
                .iter()
                .find(|option| option
                    .physical_models
                    .iter()
                    .any(|model| model == "physical-subscription-model"))
                .unwrap()
                .supported_reasoning_efforts,
            Some(vec!["high".to_string(), "xhigh".to_string()]),
        );
        let physical = after_enablement
            .iter()
            .find(|option| option.label == "physical-subscription-model")
            .unwrap();
        assert_eq!(physical.id, "subscription-model");
        assert_eq!(physical.physical_models, ["physical-subscription-model"]);
        assert!(after_enablement
            .iter()
            .all(|option| option.label != "subscription-model"));

        let aliased = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("subscription-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderAccountModelsRequest {
                models: vec![ProviderAccountModelSelection {
                    supported_reasoning_efforts: None,
                    anthropic_thinking: None,
                    prompt_cache_strategy: None,
                    id: "physical-subscription-model".to_string(),
                    alias: Some("fast-subscription".to_string()),
                    context_window_tokens: Some(200_000),
                    max_input_tokens: None,
                    max_output_tokens: Some(4_000),
                    max_input_attachments: None,
                    max_input_attachment_bytes: None,
                    max_input_attachment_total_bytes: None,
                }],
            }),
        )
        .await
        .into_response();
        assert_eq!(aliased.status(), StatusCode::OK);
        let after_alias = runtime.inference_model_options().await.unwrap();
        let alias = after_alias
            .iter()
            .find(|option| option.id == "subscription-model")
            .unwrap();
        assert_eq!(alias.label, "fast-subscription");
        assert_eq!(alias.physical_models, ["physical-subscription-model"]);

        let managed_before_rejection =
            std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap();
        let rejected = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("subscription-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderAccountModelsRequest { models: Vec::new() }),
        )
        .await
        .into_response();
        let rejected_status = rejected.status();
        let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(rejected_status, StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(&rejected_body).contains("at least one model"));
        assert_eq!(
            std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
            managed_before_rejection
        );
        let zero_capacity = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("subscription-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderAccountModelsRequest {
                models: vec![ProviderAccountModelSelection {
                    supported_reasoning_efforts: None,
                    anthropic_thinking: None,
                    prompt_cache_strategy: None,
                    id: "physical-subscription-model".to_string(),
                    alias: None,
                    context_window_tokens: Some(0),
                    max_input_tokens: None,
                    max_output_tokens: None,
                    max_input_attachments: None,
                    max_input_attachment_bytes: None,
                    max_input_attachment_total_bytes: None,
                }],
            }),
        )
        .await
        .into_response();
        assert_eq!(zero_capacity.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
            managed_before_rejection
        );
        let options_after_rejection = runtime.inference_model_options().await.unwrap();
        assert!(
            options_after_rejection
                .iter()
                .any(|option| option.id == "subscription-model"
                    && option.label == "fast-subscription")
        );

        let status_response = handle_status(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(status_response.status(), StatusCode::OK);
        let status_body = axum::body::to_bytes(status_response.into_body(), usize::MAX)
            .await
            .unwrap();
        let status_json: serde_json::Value = serde_json::from_slice(&status_body).unwrap();
        assert_eq!(status_json["identity_mode"], "default");
        assert_eq!(status_json["identity_provider_id"], "morphz-site");
        let status: crate::runtime::RuntimeStatus = serde_json::from_value(status_json).unwrap();
        assert!(status.models.contains(&"subscription-model".to_string()));
        assert!(status
            .model_options
            .iter()
            .any(|option| option.label == "fast-subscription"));
        assert!(!status
            .model_options
            .iter()
            .any(|option| option.label == "subscription-model"));

        let switched = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: Some("subscription-model".to_string()),
                reasoning_effort: None,
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(switched.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "subscription-model");
        assert_eq!(runtime.model_context_capacity().prompt_token_limit, 196_000);
        assert_eq!(
            runtime.model_context_capacity().source,
            "provider-route-model-config"
        );

        let managed: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
        assert_eq!(
            managed.provider_instances["subscription-provider"].models
                ["physical-subscription-model"]
                .context_window_tokens,
            Some(200_000)
        );
        assert_eq!(managed.llm.model, "subscription-model");
        assert_eq!(
            managed.model_routes["subscription-model"]
                .display_alias
                .as_deref(),
            Some("fast-subscription")
        );
    }

    #[tokio::test]
    async fn public_runtime_oauth_callback_accepts_only_live_opaque_state() {
        let unknown = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
            state: "unknown-state".to_string(),
            code: Some("unknown-code".to_string()),
            ..OAuthCallbackQuery::default()
        }))
        .await;
        assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);

        let state = "runtime-callback-state";
        crate::provider::auth::register_oauth_callback(
            state,
            Utc::now() + ChronoDuration::minutes(5),
        )
        .unwrap();
        let accepted = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
            state: state.to_string(),
            code: Some("authorization-code".to_string()),
            ..OAuthCallbackQuery::default()
        }))
        .await;
        assert_eq!(accepted.status(), StatusCode::OK);
        assert_eq!(
            accepted
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );

        let replay = handle_provider_oauth_callback(Query(OAuthCallbackQuery {
            state: state.to_string(),
            code: Some("replacement-code".to_string()),
            ..OAuthCallbackQuery::default()
        }))
        .await;
        assert_eq!(replay.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn dashboard_oauth_bootstrap_catalog_and_start_cover_all_supported_services() {
        assert_oauth_bootstrap_backend("morphz_env_file").await;
    }

    #[tokio::test]
    async fn dashboard_oauth_bootstrap_uses_runtime_backend_without_env_backend() {
        assert_oauth_bootstrap_backend("web_test_memory").await;
    }

    async fn assert_oauth_bootstrap_backend(backend_id: &str) {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let env_path = tmp.path().join(".env");
        let backend: Arc<dyn SecretValueBackend> = if backend_id == "morphz_env_file" {
            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                &env_path,
            ))
        } else {
            Arc::new(WebTestSecretBackend::default())
        };
        let secret_store = Arc::new(
            SecretStore::with_backends(
                tmp.path().join("managed-secrets.json"),
                backend_id,
                vec![backend],
            )
            .unwrap(),
        );
        let expected = [
            ("codex", "codex-oauth", OAuthFlowKind::AuthorizationCodePkce),
            ("kimi", "kimi-oauth", OAuthFlowKind::DeviceCode),
            (
                "anthropic",
                "claude-oauth",
                OAuthFlowKind::AuthorizationCodePkce,
            ),
            (
                "antigravity",
                "antigravity-oauth",
                OAuthFlowKind::AuthorizationCodePkce,
            ),
            ("xai", "xai-oauth", OAuthFlowKind::DeviceCode),
        ];
        let mut registry = AuthAdapterRegistry::default();
        for (_, adapter_id, flow) in expected {
            registry.register(Arc::new(WebTestOAuthAdapter {
                id: adapter_id,
                flow,
            }));
        }
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: "codex-device-oauth",
            flow: OAuthFlowKind::DeviceCode,
        }));
        let config = AppConfig::default();
        let client = Arc::new(crate::provider::routing::RoutedClient::empty(
            config.llm.clone(),
        ));
        let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
            &database_path,
            false,
            config,
            client,
            Some(registry),
            Some(secret_store),
        )
        .await;

        let catalog = handle_oauth_provider_setup_services(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(catalog.status(), StatusCode::OK);
        let body = axum::body::to_bytes(catalog.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        let services = payload["services"].as_array().unwrap();
        assert_eq!(services.len(), expected.len());
        assert!(!services
            .iter()
            .any(|service| service["id"] == "codex-device"));
        let mut authenticated_accounts = Vec::new();
        for (service_id, adapter_id, flow) in expected {
            assert!(services.iter().any(|service| {
                service["id"] == service_id && service["auth_adapter"] == adapter_id
            }));

            let started = handle_start_oauth_provider_setup(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(StartOAuthProviderSetupRequest {
                    service: service_id.to_string(),
                }),
            )
            .await
            .into_response();
            let status = started.status();
            let body = axum::body::to_bytes(started.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(
                status,
                StatusCode::CREATED,
                "{service_id} OAuth bootstrap failed: {}",
                String::from_utf8_lossy(&body)
            );
            let challenge: crate::provider::auth::OAuthLoginChallenge =
                serde_json::from_slice(&body).unwrap();
            assert_eq!(challenge.adapter_id, adapter_id);
            assert_eq!(challenge.flow, flow);
            let before_completion = runtime.provider_control_snapshot().await.unwrap();
            assert!(
                !before_completion
                    .auth_accounts
                    .contains_key(&challenge.account_id),
                "{service_id} created an account before authentication completed"
            );
            if let Some(path) = state.managed_config_path.as_deref() {
                let managed = std::fs::read_to_string(path).unwrap_or_default();
                assert!(
                    !managed.contains(&challenge.account_id),
                    "{service_id} wrote an unfinished account to managed config"
                );
            }
            match flow {
                OAuthFlowKind::DeviceCode => {
                    assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));
                }
                OAuthFlowKind::AuthorizationCodePkce => {
                    assert!(challenge.authorization_url.is_some());
                    assert!(challenge.user_code.is_none());
                    assert_eq!(challenge.callback_state.as_deref(), Some("morphz-test"));
                }
            }

            if service_id == "codex" {
                let device_started = handle_start_oauth_provider_setup(
                    State(Arc::clone(&state)),
                    HeaderMap::new(),
                    Query(AuthQuery::default()),
                    Json(StartOAuthProviderSetupRequest {
                        service: "codex-device".to_string(),
                    }),
                )
                .await
                .into_response();
                assert_eq!(device_started.status(), StatusCode::CREATED);
                let device_body = axum::body::to_bytes(device_started.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let device_challenge: crate::provider::auth::OAuthLoginChallenge =
                    serde_json::from_slice(&device_body).unwrap();
                assert_ne!(device_challenge.account_id, challenge.account_id);
                assert_eq!(device_challenge.adapter_id, "codex-device-oauth");
                assert_eq!(device_challenge.user_code.as_deref(), Some("MORPHZ-TEST"));

                let device_cancelled = handle_cancel_provider_oauth_login(
                    State(Arc::clone(&state)),
                    Path(device_challenge.login_id),
                    HeaderMap::new(),
                    Query(AuthQuery::default()),
                )
                .await
                .into_response();
                assert_eq!(device_cancelled.status(), StatusCode::NO_CONTENT);
                assert!(!runtime
                    .provider_control_snapshot()
                    .await
                    .unwrap()
                    .auth_accounts
                    .contains_key(&device_challenge.account_id));
            }

            let manual_callback = service_id == "codex";
            let completed = if manual_callback {
                handle_submit_provider_oauth_callback(
                    State(Arc::clone(&state)),
                    HeaderMap::new(),
                    Query(AuthQuery::default()),
                    Json(SubmitOAuthCallbackRequest {
                        redirect_url: "http://localhost/callback?code=web-code&state=morphz-test"
                            .to_string(),
                    }),
                )
                .await
            } else {
                handle_continue_provider_oauth_login(
                    State(Arc::clone(&state)),
                    Path(challenge.login_id.clone()),
                    HeaderMap::new(),
                    Query(AuthQuery::default()),
                    Json(OAuthLoginCompletion::Poll),
                )
                .await
                .into_response()
            };
            let completed_status = completed.status();
            let completed_body = axum::body::to_bytes(completed.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(
                completed_status,
                StatusCode::OK,
                "{service_id} OAuth completion failed: {}",
                String::from_utf8_lossy(&completed_body)
            );
            let progress: OAuthLoginProgress = if manual_callback {
                let submission: SubmitOAuthCallbackResponse =
                    serde_json::from_slice(&completed_body).unwrap();
                assert_eq!(submission.login_id, challenge.login_id);
                submission.progress
            } else {
                serde_json::from_slice(&completed_body).unwrap()
            };
            let OAuthLoginProgress::Complete { account } = progress else {
                panic!("{service_id} OAuth login did not complete")
            };
            assert_eq!(account.account_id, challenge.account_id);
            authenticated_accounts.push(challenge.account_id);
        }

        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        assert_eq!(
            snapshot.provider_instances["antigravity-subscription"].base_url,
            crate::provider::ANTIGRAVITY_DAILY_BASE_URL
        );
        for account_id in authenticated_accounts {
            let account = snapshot.auth_accounts.get(&account_id).unwrap();
            assert_eq!(account.config.secret_backend.as_deref(), Some(backend_id));
            assert!(account.authenticated, "{account_id} was not authenticated");
        }
        if backend_id != "morphz_env_file" {
            assert!(
                !env_path.exists(),
                "OAuth must not create an unconfigured env backend"
            );
        }
    }

    #[tokio::test]
    async fn dashboard_oauth_bootstrap_preserves_multiple_accounts_per_service() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let env_path = tmp.path().join(".env");
        let secret_store = Arc::new(
            SecretStore::with_backends(
                tmp.path().join("managed-secrets.json"),
                "morphz_env_file",
                vec![Arc::new(
                    crate::secret_store::HostEnvFileSecretBackend::new(&env_path),
                )],
            )
            .unwrap(),
        );
        let mut registry = AuthAdapterRegistry::default();
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: "codex-oauth",
            flow: OAuthFlowKind::DeviceCode,
        }));
        let (state, runtime) = test_state_at_with_workers_auth_and_secrets(
            &database_path,
            false,
            Some(registry),
            Some(secret_store),
        )
        .await;

        let mut account_ids = Vec::new();
        for _ in 0..2 {
            let started = handle_start_oauth_provider_setup(
                State(Arc::clone(&state)),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(StartOAuthProviderSetupRequest {
                    service: "codex".to_string(),
                }),
            )
            .await
            .into_response();
            assert_eq!(started.status(), StatusCode::CREATED);
            let body = axum::body::to_bytes(started.into_body(), usize::MAX)
                .await
                .unwrap();
            let challenge: crate::provider::auth::OAuthLoginChallenge =
                serde_json::from_slice(&body).unwrap();
            account_ids.push(challenge.account_id.clone());

            let completed = handle_continue_provider_oauth_login(
                State(Arc::clone(&state)),
                Path(challenge.login_id),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(OAuthLoginCompletion::Poll),
            )
            .await
            .into_response();
            assert_eq!(completed.status(), StatusCode::OK);
        }

        assert_ne!(account_ids[0], account_ids[1]);
        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        let provider = &snapshot.provider_instances["codex-subscription"];
        assert_eq!(provider.accounts.len(), 2);
        assert!(account_ids.iter().all(|id| provider.accounts.contains(id)));
        assert!(provider.models.is_empty());
        assert!(snapshot
            .model_routes
            .values()
            .all(|route| account_ids.iter().all(|account_id| route
                .candidates
                .iter()
                .all(|candidate| candidate.account.as_deref() != Some(account_id.as_str())))));
        let managed: AppConfig = toml::from_str(
            &std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
        )
        .unwrap();
        assert!(account_ids
            .iter()
            .all(|account_id| managed.auth_accounts.contains_key(account_id)));
        assert!(account_ids
            .iter()
            .all(
                |account_id| managed.provider_instances["codex-subscription"]
                    .accounts
                    .contains(account_id)
            ));
        assert!(managed
            .model_routes
            .values()
            .all(|route| account_ids.iter().all(|account_id| route
                .candidates
                .iter()
                .all(|candidate| candidate.account.as_deref() != Some(account_id.as_str())))));
    }

    #[tokio::test]
    async fn provider_snapshot_is_read_only_for_unfinished_oauth_accounts() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let mut registry = AuthAdapterRegistry::default();
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: "codex-oauth",
            flow: OAuthFlowKind::DeviceCode,
        }));
        let (state, runtime) =
            test_state_at_with_workers_and_auth(&database_path, false, Some(registry)).await;
        let managed_path = state.managed_config_path.clone().unwrap();
        let setup = oauth_provider_setup("codex", state.sdk.secret_backend_id()).unwrap();
        let legacy_model = "invented-default-model";
        let legacy_route_id = "invented-default-route";
        let mut provider = ProviderInstanceConfig {
            adapter: setup.provider_adapter.clone(),
            protocol: setup.protocol,
            base_url: setup.base_url.clone(),
            accounts: vec![setup.account_id.clone()],
            ..ProviderInstanceConfig::default()
        };
        provider.models.insert(
            legacy_model.to_string(),
            crate::config::ProviderModelConfig::default(),
        );
        let account = AuthAccountConfig {
            auth_adapter: setup.auth_adapter.clone(),
            credential_ref: setup.credential_ref.clone(),
            provider: Some(setup.provider_id.clone()),
            enabled: true,
            ..AuthAccountConfig::default()
        };
        let route = ModelRouteConfig {
            candidates: vec![crate::config::ModelRouteCandidateConfig {
                provider: setup.provider_id.clone(),
                model: legacy_model.to_string(),
                account: Some(setup.account_id.clone()),
                ..crate::config::ModelRouteCandidateConfig::default()
            }],
            ..ModelRouteConfig::default()
        };
        state
            .sdk
            .put_provider_catalog_config(
                &managed_path,
                &setup.provider_id,
                provider,
                &setup.account_id,
                account,
                None,
                legacy_route_id,
                route,
            )
            .await
            .unwrap();
        let legacy = runtime.provider_control_snapshot().await.unwrap();
        let legacy_account = legacy.auth_accounts.get(&setup.account_id).unwrap();
        assert!(!legacy_account.authenticated);
        assert!(legacy_account.state.is_none());

        let projection = SqliteStore::new(database_path.to_str().unwrap())
            .await
            .unwrap();
        projection
            .replace_provider_model_catalog(
                &setup.provider_id,
                &setup.account_id,
                &setup.provider_adapter,
                "test",
                setup.protocol.as_str(),
                "remote_provider",
                &[legacy_model.to_string()],
                Utc::now(),
            )
            .await
            .unwrap();
        drop(projection);
        assert!(runtime
            .inference_model_options()
            .await
            .unwrap()
            .iter()
            .all(|option| option.id != legacy_route_id));

        let snapshot_before_get = runtime.provider_control_snapshot().await.unwrap();
        let config_before_get = std::fs::read(&managed_path).unwrap();
        let response = handle_provider_control_snapshot(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let observed = runtime.provider_control_snapshot().await.unwrap();
        assert!(observed.auth_accounts.contains_key(&setup.account_id));
        assert!(observed.provider_instances.contains_key(&setup.provider_id));
        assert!(observed.model_routes.contains_key(legacy_route_id));
        assert_eq!(std::fs::read(&managed_path).unwrap(), config_before_get);
        let mut before = serde_json::to_value(&snapshot_before_get).unwrap();
        let mut after = serde_json::to_value(&observed).unwrap();
        // The sampling clock is presentation metadata, not persisted state.
        before.as_object_mut().unwrap().remove("generated_at");
        after.as_object_mut().unwrap().remove("generated_at");
        assert_eq!(before, after);
    }

    #[tokio::test]
    async fn dashboard_oauth_setup_can_start_login_without_runtime_restart() {
        // SecretStore intentionally tightens its own directory permissions.
        // Give it a test-owned directory instead of placing the catalog next
        // to a NamedTempFile in macOS' shared temporary directory.
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let mut registry = AuthAdapterRegistry::default();
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: "web-test-oauth",
            flow: OAuthFlowKind::DeviceCode,
        }));
        let (state, runtime) =
            test_state_at_with_workers_and_auth(&database_path, false, Some(registry)).await;

        let setup = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "oauth-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "oauth-test".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: "https://api.example.test/v1".to_string(),
                    accounts: vec!["oauth-account".to_string()],
                    ..ProviderInstanceConfig::default()
                },
                account_id: "oauth-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "web-test-oauth".to_string(),
                    credential_ref: "MORPHZ_OAUTH_TEST_TOKEN".to_string(),
                    provider: Some("oauth-provider".to_string()),
                    label: Some("OAuth test".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: None,
                credential: None,
                managed_secret: None,
                route_id: "oauth-model".to_string(),
                route: ModelRouteConfig {
                    aliases: vec!["oauth/model".to_string()],
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "oauth-provider".to_string(),
                        account: Some("oauth-account".to_string()),
                        model: "physical-model".to_string(),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        assert_eq!(setup.status(), StatusCode::OK);

        let start = handle_start_provider_oauth_login(
            State(Arc::clone(&state)),
            Path("oauth-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        let start_status = start.status();
        let body = axum::body::to_bytes(start.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            start_status,
            StatusCode::CREATED,
            "OAuth start failed: {}",
            String::from_utf8_lossy(&body)
        );
        let challenge: crate::provider::auth::OAuthLoginChallenge =
            serde_json::from_slice(&body).unwrap();
        assert_eq!(challenge.account_id, "oauth-account");
        assert_eq!(challenge.adapter_id, "web-test-oauth");
        assert_eq!(challenge.flow, OAuthFlowKind::DeviceCode);
        assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));
        assert_eq!(
            challenge.verification_uri_complete.as_deref(),
            Some("https://auth.example.test/device?code=MORPHZ-TEST")
        );

        let login_id = challenge.login_id.clone();
        let completed = handle_continue_provider_oauth_login(
            State(Arc::clone(&state)),
            Path(login_id),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(OAuthLoginCompletion::Poll),
        )
        .await
        .into_response();
        let completed_status = completed.status();
        let completed_body = axum::body::to_bytes(completed.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            completed_status,
            StatusCode::OK,
            "OAuth completion failed: {}",
            String::from_utf8_lossy(&completed_body)
        );
        let progress: OAuthLoginProgress = serde_json::from_slice(&completed_body).unwrap();
        let OAuthLoginProgress::Complete { account } = progress else {
            panic!("OAuth login did not reach a terminal authenticated state")
        };
        assert_eq!(account.account_id, "oauth-account");
        assert_eq!(account.email.as_deref(), Some("oauth@example.test"));

        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        let account = &snapshot.auth_accounts["oauth-account"];
        let diagnostics = snapshot.oauth_refresh.as_ref().unwrap();
        assert!(diagnostics.instance_id.is_some());
        assert_eq!(diagnostics.requests_started, 0); // Login is not a refresh.
        assert!(!diagnostics.incomplete);
        let mut older_snapshot = serde_json::to_value(&snapshot).unwrap();
        older_snapshot
            .as_object_mut()
            .unwrap()
            .remove("oauth_refresh");
        let older: crate::provider::control::ProviderControlSnapshot =
            serde_json::from_value(older_snapshot).unwrap();
        assert!(older.oauth_refresh.is_none()); // Missing must not mean zero.
        assert!(account.authenticated);
        assert_eq!(
            account
                .oauth_metadata
                .as_ref()
                .and_then(|metadata| metadata.email.as_deref()),
            Some("oauth@example.test")
        );
        assert!(snapshot.provider_instances.contains_key("oauth-provider"));
        assert!(snapshot.model_routes.contains_key("oauth-model"));

        // An operator routing switch preserves the established OAuth login.
        let disabled = runtime
            .control_provider_account(
                "oauth-account",
                account.state.as_ref().map(|state| state.revision),
                ProviderAccountControlAction::Disable,
            )
            .await
            .unwrap();
        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        let account = &snapshot.auth_accounts["oauth-account"];
        assert!(!account.effective_enabled);
        assert!(account.authenticated);
        assert_eq!(
            account.oauth_metadata.as_ref().unwrap().email.as_deref(),
            Some("oauth@example.test")
        );
        assert_eq!(
            account.state.as_ref().unwrap().status,
            crate::memory::ProviderAccountStatus::Disabled
        );
        runtime
            .control_provider_account(
                "oauth-account",
                Some(disabled.revision),
                ProviderAccountControlAction::Enable,
            )
            .await
            .unwrap();
        let enabled = runtime.provider_control_snapshot().await.unwrap();
        assert!(enabled.auth_accounts["oauth-account"].effective_enabled);
        assert!(enabled.auth_accounts["oauth-account"].authenticated);

        let logout = handle_logout_provider_oauth_account(
            State(Arc::clone(&state)),
            Path("oauth-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(logout.status(), StatusCode::OK);
        let logged_out = runtime.provider_control_snapshot().await.unwrap();
        let account = &logged_out.auth_accounts["oauth-account"];
        assert!(!account.authenticated);
        let state = account.state.as_ref().unwrap();
        assert_eq!(state.status, crate::memory::ProviderAccountStatus::Revoked);
        assert_eq!(state.last_error_kind, None);
    }

    #[tokio::test]
    async fn dashboard_oauth_setup_uses_headless_env_secret_backend() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let env_path = tmp.path().join(".env");
        let secret_store = Arc::new(
            SecretStore::with_backends(
                tmp.path().join("managed-secrets.json"),
                "morphz_env_file",
                vec![Arc::new(
                    crate::secret_store::HostEnvFileSecretBackend::new(&env_path),
                )],
            )
            .unwrap(),
        );
        let mut registry = AuthAdapterRegistry::default();
        registry.register(Arc::new(WebTestOAuthAdapter {
            id: "web-test-oauth",
            flow: OAuthFlowKind::DeviceCode,
        }));
        let (state, _runtime) = test_state_at_with_workers_auth_and_secrets(
            &database_path,
            false,
            Some(registry),
            Some(secret_store),
        )
        .await;

        let setup = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "oauth-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "oauth-test".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: "https://api.example.test/v1".to_string(),
                    accounts: vec!["oauth-account".to_string()],
                    ..ProviderInstanceConfig::default()
                },
                account_id: "oauth-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "web-test-oauth".to_string(),
                    credential_ref: "MORPHZ_OAUTH_TEST_TOKEN".to_string(),
                    secret_backend: Some("morphz_env_file".to_string()),
                    provider: Some("oauth-provider".to_string()),
                    label: Some("OAuth test".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: None,
                credential: None,
                managed_secret: None,
                route_id: "oauth-model".to_string(),
                route: ModelRouteConfig {
                    aliases: vec!["oauth/model".to_string()],
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "oauth-provider".to_string(),
                        account: Some("oauth-account".to_string()),
                        model: "physical-model".to_string(),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        assert_eq!(setup.status(), StatusCode::OK);

        let start = handle_start_provider_oauth_login(
            State(Arc::clone(&state)),
            Path("oauth-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        let start_status = start.status();
        let body = axum::body::to_bytes(start.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            start_status,
            StatusCode::CREATED,
            "OAuth start failed: {}",
            String::from_utf8_lossy(&body)
        );
        let challenge: crate::provider::auth::OAuthLoginChallenge =
            serde_json::from_slice(&body).unwrap();
        assert_eq!(challenge.user_code.as_deref(), Some("MORPHZ-TEST"));

        // An unfinished login is process-local transaction state. It must not
        // create a Secret Backend record or even an empty env file.
        assert!(!env_path.exists());

        let completed = handle_continue_provider_oauth_login(
            State(state),
            Path(challenge.login_id),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(OAuthLoginCompletion::Poll),
        )
        .await
        .into_response();
        assert_eq!(completed.status(), StatusCode::OK);

        let env = std::fs::read_to_string(env_path).unwrap();
        assert!(!env.contains("MORPHZ_OAUTH_LOGIN_"));
        assert!(env.contains("MORPHZ_OAUTH_TEST_TOKEN="));
    }

    #[tokio::test]
    async fn dashboard_model_capacity_is_persistent_and_immediately_updates_context_budget() {
        let (_database, state, runtime) = test_state().await;
        let managed_config_path = state.managed_config_path.clone().unwrap();
        let response = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: None,
                reasoning_effort: None,
                prompt_token_limit: Some(1_000_000),
            }),
        )
        .await
        .into_response();

        if response.status() != StatusCode::OK {
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "unexpected capacity response {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }
        assert_eq!(
            runtime.model_context_capacity().prompt_token_limit,
            1_000_000
        );
        let budget = runtime.context_token_budget("context-test").await.unwrap();
        assert_eq!(budget.physical_prompt_token_limit, 1_000_000);
        let managed = std::fs::read_to_string(managed_config_path).unwrap();
        assert!(managed.contains("max_input_tokens = 1000000"));
    }

    #[tokio::test]
    async fn dashboard_model_capacity_follows_modern_route_without_legacy_provider() {
        let tmp = TempSqliteDb::new().unwrap();
        let database_path = tmp.path().to_path_buf();
        let managed_config_path = database_path.with_extension("managed").join("managed.toml");
        std::fs::create_dir_all(managed_config_path.parent().unwrap()).unwrap();
        let managed = r#"
[llm]
model = "grok-route"

[services.xai-subscription]
adapter = "xai-grok"
protocol = "openai-responses"
base_url = "https://api.x.ai/v1"
accounts = ["xai-account"]

[services.xai-subscription.models."grok-4.5"]
max_input_tokens = 262144

[accounts.xai-account]
auth_adapter = "none"
provider = "xai-subscription"

[models.grok-route]
service = "xai-subscription"
physical_model = "grok-4.5"
account = "xai-account"
"#;
        std::fs::write(&managed_config_path, managed).unwrap();
        let config: AppConfig = toml::from_str(managed).unwrap();
        assert_eq!(config.llm.provider, None);
        let (state, runtime) =
            test_state_at_with_config_auth_and_secrets(&database_path, true, config, None, None)
                .await;

        let response = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: None,
                reasoning_effort: None,
                prompt_token_limit: Some(1_000_000),
            }),
        )
        .await
        .into_response();

        if response.status() != StatusCode::OK {
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "unexpected routed capacity response {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }
        assert_eq!(
            runtime.model_context_capacity().prompt_token_limit,
            1_000_000
        );
        let budget = runtime.context_token_budget("context-test").await.unwrap();
        assert_eq!(budget.physical_prompt_token_limit, 1_000_000);

        let persisted: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
        assert_eq!(persisted.llm.provider, None);
        assert_eq!(persisted.llm.model, "grok-route");
        assert_eq!(
            persisted.provider_instances["xai-subscription"].models["grok-4.5"].max_input_tokens,
            Some(1_000_000)
        );
    }

    #[tokio::test]
    async fn local_provider_setup_discovery_enablement_switch_probe_capacity_and_restart() {
        let provider_app = axum::Router::new()
            .route(
                "/models",
                get(|headers: HeaderMap| async move {
                    let authorized = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| {
                            matches!(
                                value,
                                "Bearer ephemeral-test-key" | "Bearer durable-test-key"
                            )
                        });
                    if !authorized {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    Json(json!({
                        "data": [
                            {
                                "id": "model-a",
                                "context_window_tokens": 200_000,
                                "max_input_tokens": 190_000,
                                "max_output_tokens": 10_000
                            },
                            { "id": "model-b" }
                        ]
                    }))
                    .into_response()
                }),
            )
            .route(
                "/responses",
                post(|headers: HeaderMap, Json(request): Json<Value>| async move {
                    if headers
                        .get(header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        != Some("Bearer durable-test-key")
                    {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if request.get("stream").and_then(Value::as_bool) == Some(true) {
                        return (
                            [(header::CONTENT_TYPE, "text/event-stream")],
                            concat!(
                                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"E2E_OK\"}\n\n",
                                "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"output_tokens\":1}}}\n\n"
                            ),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "status": "completed",
                        "output": [{
                            "type": "message",
                            "content": [{ "type": "output_text", "text": "E2E_OK" }]
                        }]
                    }))
                    .into_response()
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, provider_app).await.unwrap();
        });
        let base_url = format!("http://{address}");

        let temp = tempfile::tempdir().unwrap();
        let database_path = temp.path().join("morphz.db");
        let secret_store = Arc::new(
            SecretStore::new(
                temp.path().join("managed-secrets.json"),
                Arc::new(WebTestSecretBackend::default()),
            )
            .unwrap(),
        );
        let initial_config = AppConfig::default();
        let routed_client = Arc::new(crate::provider::routing::RoutedClient::empty(
            initial_config.llm.clone(),
        ));
        let (state, runtime) = test_state_at_with_config_client_auth_and_secrets(
            &database_path,
            true,
            initial_config,
            routed_client.clone(),
            None,
            Some(Arc::clone(&secret_store)),
        )
        .await;

        let discovered = handle_discover_provider_models(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(DiscoverProviderModelsRequest {
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: base_url.clone(),
                api_key: "ephemeral-test-key".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(discovered.status(), StatusCode::OK);
        let discovered_body = axum::body::to_bytes(discovered.into_body(), usize::MAX)
            .await
            .unwrap();
        let discovered: Value = serde_json::from_slice(&discovered_body).unwrap();
        assert_eq!(discovered["models"], json!(["model-a", "model-b"]));

        let setup = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "local-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: base_url.clone(),
                    accounts: vec!["local-account".to_string()],
                    models: BTreeMap::from([(
                        "model-a".to_string(),
                        crate::config::ProviderModelConfig::default(),
                    )]),
                    ..ProviderInstanceConfig::default()
                },
                account_id: "local-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "credential".to_string(),
                    credential_ref: "local-provider-api-key".to_string(),
                    provider: Some("local-provider".to_string()),
                    label: Some("Local test".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: Some("local-provider-api-key".to_string()),
                credential: Some(crate::config::CredentialConfig {
                    source: crate::config::CredentialSource::Env,
                    name: Some("MORPHZ_WEB_TEST_LOCAL_PROVIDER_API_KEY".to_string()),
                    ..crate::config::CredentialConfig::default()
                }),
                managed_secret: None,
                route_id: "route-a".to_string(),
                route: ModelRouteConfig {
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "local-provider".to_string(),
                        model: "model-a".to_string(),
                        account: Some("local-account".to_string()),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        assert_eq!(setup.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "route-a");
        assert_eq!(
            runtime.provider_catalog_config().unwrap().llm.model,
            "route-a"
        );

        // An environment-only connection can outlive the process that supplied
        // its key. Report the missing credential, not an opaque server error;
        // recovery uses the normal revision-fenced credential API.
        let missing = handle_refresh_provider_account_catalog(
            State(Arc::clone(&state)),
            Path("local-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ProviderAccountDiagnosticRequest { model: None }),
        )
        .await
        .into_response();
        assert_eq!(missing.status(), StatusCode::FAILED_DEPENDENCY);
        let body = axum::body::to_bytes(missing.into_body(), usize::MAX)
            .await
            .unwrap();
        let failure: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(failure["error"]["code"], "credential_missing");
        assert_eq!(
            failure["error"]["message"],
            "Provider credential is missing"
        );
        assert!(runtime
            .provider_control_snapshot()
            .await
            .unwrap()
            .discovered_models
            .is_empty());
        let connection = state.sdk.api_connection_settings("local-account").unwrap();
        let restored = handle_update_api_connection(
            State(Arc::clone(&state)),
            Path("local-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(crate::sdk::ApiConnectionUpdate::Credential {
                expected_version: connection.version,
                api_key: "durable-test-key".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(restored.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "route-a");

        let second_setup = handle_put_provider_catalog_setup(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderCatalogSetupRequest {
                provider_id: "second-provider".to_string(),
                provider: ProviderInstanceConfig {
                    adapter: "openai-compatible".to_string(),
                    protocol: crate::config::ModelProtocol::OpenaiResponses,
                    base_url: base_url.clone(),
                    accounts: vec!["second-account".to_string()],
                    models: BTreeMap::from([(
                        "model-a".to_string(),
                        crate::config::ProviderModelConfig::default(),
                    )]),
                    ..ProviderInstanceConfig::default()
                },
                account_id: "second-account".to_string(),
                account: AuthAccountConfig {
                    auth_adapter: "none".to_string(),
                    provider: Some("second-provider".to_string()),
                    ..AuthAccountConfig::default()
                },
                credential_id: None,
                credential: None,
                managed_secret: None,
                route_id: "route-z".to_string(),
                route: ModelRouteConfig {
                    candidates: vec![crate::config::ModelRouteCandidateConfig {
                        provider: "second-provider".to_string(),
                        model: "model-a".to_string(),
                        account: Some("second-account".to_string()),
                        ..crate::config::ModelRouteCandidateConfig::default()
                    }],
                    ..ModelRouteConfig::default()
                },
            }),
        )
        .await
        .into_response();
        assert_eq!(second_setup.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "route-a");
        assert_eq!(
            runtime.provider_catalog_config().unwrap().llm.model,
            "route-a"
        );
        let after_second_setup: AppConfig = toml::from_str(
            &std::fs::read_to_string(state.managed_config_path.as_deref().unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(after_second_setup.llm.model, "route-a");

        let refreshed = handle_refresh_provider_account_catalog(
            State(Arc::clone(&state)),
            Path("local-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(ProviderAccountDiagnosticRequest { model: None }),
        )
        .await
        .into_response();
        assert_eq!(refreshed.status(), StatusCode::OK);
        let refreshed_body = axum::body::to_bytes(refreshed.into_body(), usize::MAX)
            .await
            .unwrap();
        let refreshed: Value = serde_json::from_slice(&refreshed_body).unwrap();
        assert_eq!(
            refreshed["discovered_models"],
            json!(["model-a", "model-b"])
        );
        assert_eq!(
            refreshed["discovered_model_profiles"]["model-a"]["max_input_tokens"],
            190_000
        );
        assert_eq!(refreshed["health_verified"], true);

        let enabled = handle_put_provider_account_models(
            State(Arc::clone(&state)),
            Path("local-account".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(PutProviderAccountModelsRequest {
                models: vec![
                    ProviderAccountModelSelection {
                        supported_reasoning_efforts: None,
                        anthropic_thinking: None,
                        prompt_cache_strategy: None,
                        id: "model-a".to_string(),
                        alias: Some("primary-local".to_string()),
                        context_window_tokens: Some(200_000),
                        max_input_tokens: Some(190_000),
                        max_output_tokens: Some(10_000),
                        max_input_attachments: Some(64),
                        max_input_attachment_bytes: Some(64 * 1024 * 1024),
                        max_input_attachment_total_bytes: Some(192 * 1024 * 1024),
                    },
                    ProviderAccountModelSelection {
                        supported_reasoning_efforts: None,
                        anthropic_thinking: None,
                        prompt_cache_strategy: None,
                        id: "model-b".to_string(),
                        alias: None,
                        context_window_tokens: None,
                        max_input_tokens: None,
                        max_output_tokens: None,
                        max_input_attachments: None,
                        max_input_attachment_bytes: None,
                        max_input_attachment_total_bytes: None,
                    },
                ],
            }),
        )
        .await
        .into_response();
        assert_eq!(enabled.status(), StatusCode::OK);
        let options = runtime.inference_model_options().await.unwrap();
        assert!(options
            .iter()
            .any(|option| option.id == "route-a" && option.label == "primary-local"));
        assert!(options
            .iter()
            .any(|option| option.id == "model-b" && option.label == "model-b"));

        let switched = handle_update_inference(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: Some("model-b".to_string()),
                reasoning_effort: None,
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(switched.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "model-b");

        let completion = routed_completion_for_session(
            &runtime,
            routed_client.as_ref(),
            "session-local-provider",
            "health",
        )
        .await;
        assert_eq!(completion.content, "E2E_OK");
        // The unscoped Client API and process health probe are explicit
        // operator operations. Neither may invent a fake `operator` Context,
        // while ordinary Runtime Evaluations remain Agent-account fenced.
        routed_client.probe_health().await.unwrap();

        let capacity = handle_update_inference(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: None,
                reasoning_effort: None,
                prompt_token_limit: Some(300_000),
            }),
        )
        .await
        .into_response();
        assert_eq!(capacity.status(), StatusCode::OK);
        assert_eq!(runtime.model_context_capacity().prompt_token_limit, 300_000);

        let managed_config_path = state.managed_config_path.as_deref().unwrap();
        let persisted: AppConfig =
            toml::from_str(&std::fs::read_to_string(managed_config_path).unwrap()).unwrap();
        assert_eq!(persisted.llm.provider, None);
        assert_eq!(persisted.llm.model, "model-b");
        assert_eq!(
            persisted.provider_instances["local-provider"].models["model-a"].max_input_attachments,
            Some(64)
        );
        assert_eq!(
            persisted.provider_instances["local-provider"].models["model-a"]
                .max_input_attachment_total_bytes,
            Some(192 * 1024 * 1024)
        );
        assert_eq!(
            persisted.provider_instances["local-provider"].models["model-b"].max_input_tokens,
            Some(300_000)
        );

        let restarted_client = Arc::new(
            crate::provider::routing::RoutedClient::new(&persisted, persisted.llm.model.clone())
                .unwrap(),
        );
        let restart_database_path = temp.path().join("restarted.db");
        let (_restarted_state, restarted_runtime) =
            test_state_at_with_config_client_auth_and_secrets(
                &restart_database_path,
                true,
                persisted,
                restarted_client.clone(),
                None,
                Some(secret_store),
            )
            .await;
        let restarted_completion = routed_completion_for_session(
            &restarted_runtime,
            restarted_client.as_ref(),
            "session-local-provider-restarted",
            "after restart",
        )
        .await;
        assert_eq!(restarted_completion.content, "E2E_OK");
    }

    #[tokio::test]
    async fn dashboard_model_control_switches_only_to_the_configured_catalog() {
        let (_database, state, runtime) = test_state().await;
        let response = handle_update_inference(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: Some("fixture-model".to_string()),
                reasoning_effort: None,
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "fixture-model");

        let rejected = handle_update_inference(
            State(state),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateInferenceRequest {
                model: Some("unlisted-model".to_string()),
                reasoning_effort: None,
                prompt_token_limit: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
        assert_eq!(runtime.model(), "fixture-model");
    }

    #[tokio::test]
    async fn response_annotation_setting_is_operator_only_persistent_and_revision_fenced() {
        use crate::response_annotations::Protocol;
        let (_database, state, runtime) = test_state().await;
        let mut state = Arc::try_unwrap(state).ok().unwrap();
        state.auth_token = Some("test-operator".into());
        state.gateway_token = Some("test-gateway".into());
        let path = state.core_config_path.clone().unwrap();
        let state = Arc::new(state);
        let mut gateway = HeaderMap::new();
        gateway.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test-gateway"),
        );
        assert_eq!(
            handle_get_response_annotations(
                State(state.clone()),
                gateway.clone(),
                Query(AuthQuery::default())
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            handle_update_response_annotations(
                State(state.clone()),
                gateway,
                Query(AuthQuery::default()),
                Json(UpdateResponseAnnotationsRequest {
                    mode: Protocol::On,
                    expected_mode: Protocol::Off
                })
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(runtime.default_response_annotations(), Protocol::Off);
        let mut operator = HeaderMap::new();
        operator.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test-operator"),
        );
        let response = handle_update_response_annotations(
            State(state.clone()),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(UpdateResponseAnnotationsRequest {
                mode: Protocol::On,
                expected_mode: Protocol::Off,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(runtime.default_response_annotations(), Protocol::On);
        let persisted: AppConfig =
            toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(persisted.orchestrator.response_annotations, Protocol::On);
        let restarted = MorphzRuntime::builder(persisted, Arc::new(ReplyClient::default()))
            .database_path(path.with_extension("restart.sqlite").to_str().unwrap())
            .build()
            .await
            .unwrap();
        assert_eq!(restarted.default_response_annotations(), Protocol::On);
        assert!(serde_json::from_value::<UpdateResponseAnnotationsRequest>(
            json!({"mode":"auto","expected_mode":"on"})
        )
        .is_err());
        assert_eq!(
            handle_update_response_annotations(
                State(state.clone()),
                operator.clone(),
                Query(AuthQuery::default()),
                Json(UpdateResponseAnnotationsRequest {
                    mode: Protocol::Off,
                    expected_mode: Protocol::Off
                })
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(runtime.default_response_annotations(), Protocol::On);
        assert_eq!(
            handle_update_response_annotations(
                State(state),
                operator,
                Query(AuthQuery::default()),
                Json(UpdateResponseAnnotationsRequest {
                    mode: Protocol::Off,
                    expected_mode: Protocol::On
                })
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(runtime.default_response_annotations(), Protocol::Off);
        let persisted: AppConfig =
            toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(persisted.orchestrator.response_annotations, Protocol::Off);
        let invalid = path.join("not-a-file.toml");
        assert!(runtime
            .set_default_response_annotations(Protocol::On, Protocol::Off, &invalid)
            .is_err());
        assert_eq!(
            runtime.default_response_annotations(),
            Protocol::Off,
            "failed persistence must not change live admission"
        );
    }

    #[tokio::test]
    async fn dashboard_evaluation_model_policy_updates_runtime_and_managed_config_atomically() {
        let tmp = TempSqliteDb::new().unwrap();
        let path = tmp.path().to_path_buf();
        let mut config = AppConfig::default();
        config.llm.provider = Some("fixture-provider".to_string());
        config.llm.model = "primary-model".to_string();
        config.llm.models = vec!["primary-model".to_string(), "worker-model".to_string()];
        let mut provider = crate::config::ProviderConfig {
            protocol: crate::config::ModelProtocol::OpenaiResponses,
            base_url: "http://localhost:8317/v1".to_string(),
            ..crate::config::ProviderConfig::default()
        };
        provider.models.insert(
            "primary-model".to_string(),
            crate::config::ProviderModelConfig::default(),
        );
        provider.models.insert(
            "worker-model".to_string(),
            crate::config::ProviderModelConfig::default(),
        );
        config
            .providers
            .insert("fixture-provider".to_string(), provider);
        let (state, runtime) =
            test_state_at_with_config_auth_and_secrets(&path, true, config, None, None).await;

        let response = handle_update_evaluation_model_policy(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateEvaluationModelPolicyRequest {
                primary_model: "worker-model".to_string(),
                allowed_evaluation_models: vec![
                    "primary-model".to_string(),
                    "worker-model".to_string(),
                    "primary-model".to_string(),
                ],
            }),
        )
        .await
        .into_response();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(runtime.model(), "worker-model");
        let snapshot = runtime.provider_control_snapshot().await.unwrap();
        assert_eq!(snapshot.selected_model_alias, "worker-model");
        assert_eq!(
            snapshot.allowed_evaluation_models,
            vec!["primary-model".to_string()]
        );
        let managed_path = state.managed_config_path.as_ref().unwrap();
        let persisted: toml::Value = toml::from_str(
            &std::fs::read_to_string(managed_path)
                .expect("evaluation model policy should be persisted"),
        )
        .unwrap();
        assert_eq!(persisted["llm"]["model"].as_str(), Some("worker-model"));
        assert_eq!(
            persisted["llm"]["allowed_evaluation_models"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(toml::Value::as_str)
                .collect::<Vec<_>>(),
            vec!["primary-model"]
        );
    }

    #[tokio::test]
    async fn dashboard_session_policy_controls_are_scoped_persistent_and_catalog_validated() {
        let (_database, state, runtime) = test_state().await;
        let session_id = "session-model-scope";
        runtime
            .ensure_session(crate::memory::NewSession {
                id: session_id.to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "Session model scope".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        runtime
            .register_execution_target(ExecutionTargetRegistration {
                id: "edge-dashboard-session".to_string(),
                owner_principal_id: Some(runtime.identity().principal_id.clone()),
                provider_node_id: None,
                kind: crate::memory::ExecutionTargetKind::EdgeNode,
                name: "Dashboard laptop".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".to_string()),
                workspace_root: None,
                capabilities: vec!["exec".to_string()],
                metadata: json!({"test": "session_default_target"}),
                policy_digest: "dashboard-session-target-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();

        let selected = handle_update_session(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                model_alias: Some("fixture-model".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(selected.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .model_alias
                .as_deref(),
            Some("fixture-model")
        );
        assert_eq!(runtime.model(), "fixture-model");

        let reasoning = handle_update_session(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                reasoning_effort: Some("high".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(reasoning.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .reasoning_effort
                .as_deref(),
            Some("high")
        );

        let permissions = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                permission_mode: Some(SessionPermissionModePatch::FullAccess),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(permissions.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .permission_mode,
            Some(crate::permission::PermissionMode::FullAccess)
        );
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .sandbox_mode,
            None
        );

        let target = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                default_target_id: Some("edge-dashboard-session".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(target.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .default_target_id
                .as_deref(),
            Some("edge-dashboard-session")
        );
        let availability = handle_get_session_execution_targets(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(availability.status(), StatusCode::OK);
        let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
            .await
            .unwrap();
        let availability: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(availability["selected_target_id"], "edge-dashboard-session");
        assert_eq!(
            availability["effective_target_id"],
            "edge-dashboard-session"
        );
        assert_eq!(availability["selection_source"], "session");
        assert_eq!(availability["ready"], true);
        assert_eq!(availability["onboarding"]["required"], false);

        let inherit_target = handle_update_session_policy(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionPolicyRequest {
                default_target_id: Some("inherit".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(inherit_target.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .default_target_id,
            None
        );

        let rejected = handle_update_session(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                model_alias: Some("missing-model".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .model_alias
                .as_deref(),
            Some("fixture-model")
        );

        let inherited = handle_update_session(
            State(state),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateSessionRequest {
                model_alias: Some(String::new()),
                reasoning_effort: Some("provider_default".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(inherited.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .model_alias,
            None
        );
        assert_eq!(
            runtime
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap()
                .reasoning_effort,
            None
        );
    }

    #[tokio::test]
    async fn cloud_session_target_api_distinguishes_edge_onboarding_from_device_selection() {
        let tmp = TempSqliteDb::new().unwrap();
        let path = tmp.path().to_path_buf();
        let mut config = AppConfig::default();
        config.llm.provider = Some("fixture-provider".to_string());
        config.llm.model = "fixture-model".to_string();
        config.llm.models.push("fixture-model".to_string());
        config.providers.insert(
            "fixture-provider".to_string(),
            crate::config::ProviderConfig {
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "http://localhost:8317/v1".to_string(),
                ..crate::config::ProviderConfig::default()
            },
        );
        config.execution_targets.local_enabled = false;
        let (state, runtime) =
            test_state_at_with_config_auth_and_secrets(&path, true, config, None, None).await;
        let session_id = "cloud-session-without-device";
        runtime
            .ensure_session(crate::memory::NewSession {
                id: session_id.to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "Cloud target onboarding".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();

        let availability = handle_get_session_execution_targets(
            State(Arc::clone(&state)),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
            .await
            .unwrap();
        let availability: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(availability["effective_target_id"], Value::Null);
        assert_eq!(availability["ready"], false);
        assert_eq!(availability["reason"], "execution_target_required");
        assert_eq!(availability["onboarding"]["required"], true);
        assert_eq!(availability["onboarding"]["client"], "morphz-edge");

        runtime
            .register_execution_target(ExecutionTargetRegistration {
                id: "edge-cloud-laptop".to_string(),
                owner_principal_id: Some(runtime.identity().principal_id.clone()),
                provider_node_id: None,
                kind: crate::memory::ExecutionTargetKind::EdgeNode,
                name: "Cloud user's laptop".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("macos-aarch64".to_string()),
                workspace_root: None,
                capabilities: vec!["exec".to_string()],
                metadata: json!({"test": "cloud_target_selection"}),
                policy_digest: "cloud-laptop-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();
        let availability = handle_get_session_execution_targets(
            State(state),
            Path(session_id.to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        let body = axum::body::to_bytes(availability.into_body(), usize::MAX)
            .await
            .unwrap();
        let availability: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(availability["reason"], "target_selection_required");
        assert_eq!(availability["onboarding"]["required"], false);
    }

    #[tokio::test]
    async fn context_token_budget_http_control_is_revision_fenced_and_reversible() {
        let (_database, state, _) = test_state().await;

        let initial = handle_get_context_token_budget(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(initial.status(), StatusCode::OK);
        let initial_body = axum::body::to_bytes(initial.into_body(), usize::MAX)
            .await
            .unwrap();
        let initial_json: serde_json::Value = serde_json::from_slice(&initial_body).unwrap();
        assert_eq!(initial_json["requested_hard_token_limit"], json!(null));
        assert_eq!(initial_json["token_budget_revision"], json!(0));

        let missing = handle_get_context_token_budget(
            State(Arc::clone(&state)),
            Path("context-missing".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        let updated = handle_update_context_token_budget(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextTokenBudgetRequest {
                requested_hard_token_limit: Some(12_000),
                expected_revision: 0,
            }),
        )
        .await
        .into_response();
        assert_eq!(updated.status(), StatusCode::OK);
        let updated_body = axum::body::to_bytes(updated.into_body(), usize::MAX)
            .await
            .unwrap();
        let updated_json: serde_json::Value = serde_json::from_slice(&updated_body).unwrap();
        assert_eq!(
            updated_json["budget"]["requested_hard_token_limit"],
            json!(12_000)
        );
        assert_eq!(
            updated_json["budget"]["effective_hard_token_limit"],
            json!(12_000)
        );
        assert_eq!(updated_json["budget"]["soft_token_limit"], json!(9_000));
        assert_eq!(
            updated_json["budget"]["maintenance_reserve_tokens"],
            json!(1_500)
        );
        assert_eq!(updated_json["budget"]["token_budget_revision"], json!(1));

        let conflict = handle_update_context_token_budget(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextTokenBudgetRequest {
                requested_hard_token_limit: Some(8_000),
                expected_revision: 0,
            }),
        )
        .await
        .into_response();
        assert_eq!(conflict.status(), StatusCode::CONFLICT);

        let automatic = handle_update_context_token_budget(
            State(state),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextTokenBudgetRequest {
                requested_hard_token_limit: None,
                expected_revision: 1,
            }),
        )
        .await
        .into_response();
        assert_eq!(automatic.status(), StatusCode::OK);
        let automatic_body = axum::body::to_bytes(automatic.into_body(), usize::MAX)
            .await
            .unwrap();
        let automatic_json: serde_json::Value = serde_json::from_slice(&automatic_body).unwrap();
        assert_eq!(
            automatic_json["budget"]["requested_hard_token_limit"],
            json!(null)
        );
        assert_eq!(automatic_json["budget"]["token_budget_revision"], json!(2));
    }

    #[cfg(feature = "experimental-cognitive-coordination")]
    #[test]
    fn coordination_execution_sessions_are_request_scoped_not_interactive_session_scoped() {
        let first = coordination_evaluation_session_id("request-a", "authority-a");
        assert_eq!(
            first,
            coordination_evaluation_session_id("request-a", "authority-a")
        );
        assert_ne!(
            first,
            coordination_evaluation_session_id("request-b", "authority-a")
        );
        assert_ne!(
            first,
            coordination_evaluation_session_id("request-a", "authority-b")
        );
        assert!(first.starts_with("coord-eval-"));
    }

    #[cfg(feature = "experimental-cognitive-coordination")]
    #[tokio::test]
    async fn coordination_execution_sessions_follow_default_shared_context_semantics() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("coordination-session.db");
        let (state, runtime) = test_state_at_with_workers(&database_path, true).await;
        let participant = crate::config::CognitiveCoordinationParticipantConfig {
            agent_id: "agent-test".to_string(),
            context_id: "context-test".to_string(),
            ..Default::default()
        };
        let session_id = coordination_evaluation_session_id("request-shared", "authority-local");
        ensure_coordination_evaluation_session(
            state.as_ref(),
            &participant,
            &session_id,
            "request-shared",
        )
        .await
        .unwrap();

        let session = runtime.get_session(&session_id).await.unwrap().unwrap();
        assert_eq!(
            session.context_sharing,
            crate::memory::SessionContextSharing::Shared,
            "coordination work should participate in the Agent's shared Context unless an operator explicitly isolates its Session",
        );
    }

    #[cfg(feature = "experimental-cognitive-coordination")]
    #[tokio::test]
    async fn context_cognitive_coordination_http_control_is_gated_and_revision_fenced() {
        let tmp = tempfile::tempdir().unwrap();
        let database_path = tmp.path().join("morphz.db");
        let mut config = AppConfig::default();
        config.llm.provider = Some("fixture-provider".to_string());
        config.llm.model = "fixture-model".to_string();
        config.llm.models.push("fixture-model".to_string());
        config.providers.insert(
            "fixture-provider".to_string(),
            crate::config::ProviderConfig {
                protocol: crate::config::ModelProtocol::OpenaiResponses,
                base_url: "http://localhost:8317/v1".to_string(),
                ..crate::config::ProviderConfig::default()
            },
        );
        config
            .experimental
            .enabled
            .insert(crate::experimental::COGNITIVE_COORDINATION.to_string());
        let (state, runtime) =
            test_state_at_with_config_auth_and_secrets(&database_path, true, config, None, None)
                .await;

        let initial = handle_get_context_capability_binding(
            State(Arc::clone(&state)),
            Path((
                "context-test".to_string(),
                crate::experimental::COGNITIVE_COORDINATION.to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(initial.status(), StatusCode::OK);
        let initial_body = axum::body::to_bytes(initial.into_body(), usize::MAX)
            .await
            .unwrap();
        let initial_json: serde_json::Value = serde_json::from_slice(&initial_body).unwrap();
        assert_eq!(initial_json["enabled"], json!(false));
        assert_eq!(initial_json["revision"], json!(0));
        assert_eq!(initial_json["feature"]["available"], json!(true));

        let enabled = handle_update_context_capability_binding(
            State(Arc::clone(&state)),
            Path((
                "context-test".to_string(),
                crate::experimental::COGNITIVE_COORDINATION.to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextCapabilityBindingRequest {
                enabled: true,
                expected_revision: 0,
            }),
        )
        .await
        .into_response();
        assert_eq!(enabled.status(), StatusCode::OK);
        let enabled_body = axum::body::to_bytes(enabled.into_body(), usize::MAX)
            .await
            .unwrap();
        let enabled_json: serde_json::Value = serde_json::from_slice(&enabled_body).unwrap();
        assert_eq!(enabled_json["binding"]["enabled"], json!(true));
        assert_eq!(enabled_json["binding"]["revision"], json!(1));

        let session = runtime
            .create_session(crate::memory::NewSession {
                id: "coordination-context-session".to_string(),
                agent_id: "agent-test".to_string(),
                context_id: "context-test".to_string(),
                parent_session_id: None,
                title: "Coordination Context".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let enabled_projection = runtime
            .context_encoding("context-test", &session.id)
            .await
            .unwrap();
        assert!(enabled_projection.sexpr.contains("(cognitive-capabilities"));
        assert!(enabled_projection.sexpr.contains("(tool coordinate)"));

        let required_message = handle_send_message(
            State(Arc::clone(&state)),
            Path(session.id.clone()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "evaluate this through the Mesh".to_string(),
                client_message_id: Some("coordination-required-message".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(required_message.status(), StatusCode::ACCEPTED);
        let required_body = axum::body::to_bytes(required_message.into_body(), usize::MAX)
            .await
            .unwrap();
        let required_json: serde_json::Value = serde_json::from_slice(&required_body).unwrap();
        let required_events = runtime
            .query_events(crate::memory::QueryFilter {
                event_id: required_json["event_id"].as_str().map(str::to_string),
                ..crate::memory::QueryFilter::default()
            })
            .await
            .unwrap();
        assert_eq!(required_events.len(), 1);
        assert_eq!(
            required_events[0].payload["coordination_mode"], "required",
            "the Context switch must be frozen onto the accepted root message"
        );

        let stale = handle_update_context_capability_binding(
            State(Arc::clone(&state)),
            Path((
                "context-test".to_string(),
                crate::experimental::COGNITIVE_COORDINATION.to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextCapabilityBindingRequest {
                enabled: false,
                expected_revision: 0,
            }),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);

        let disabled = handle_update_context_capability_binding(
            State(state),
            Path((
                "context-test".to_string(),
                crate::experimental::COGNITIVE_COORDINATION.to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(UpdateContextCapabilityBindingRequest {
                enabled: false,
                expected_revision: 1,
            }),
        )
        .await
        .into_response();
        assert_eq!(disabled.status(), StatusCode::OK);
        let disabled_projection = runtime
            .context_encoding("context-test", &session.id)
            .await
            .unwrap();
        assert!(!disabled_projection
            .sexpr
            .contains("(cognitive-capabilities"));
        assert!(!disabled_projection.sexpr.contains("(tool coordinate)"));
    }

    #[tokio::test]
    async fn attachment_stage_http_flow_resumes_and_binds_once_to_the_message_event() {
        let (_database, state, runtime) = test_state().await;
        let create_session = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("attachment-stage-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Attachment stage session".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create_session.status(), StatusCode::CREATED);

        let bytes = b"streamed-document-payload";
        let digest = format!("{:x}", sha2::Sha256::digest(bytes));
        let create_stage = handle_create_message_attachment_stage(
            State(Arc::clone(&state)),
            Path("attachment-stage-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateMessageAttachmentStageRequest {
                stage_id: Some("attachment-stage-http-1".to_string()),
                client_message_id: "attachment-client-message-1".to_string(),
                name: "manual.pdf".to_string(),
                media_type: "application/pdf".to_string(),
                size_bytes: bytes.len() as u64,
                expected_sha256: Some(digest.clone()),
            }),
        )
        .await
        .into_response();
        assert_eq!(create_stage.status(), StatusCode::OK);

        let mut first_headers = HeaderMap::new();
        first_headers.insert("x-morphz-upload-offset", "0".parse().unwrap());
        let first_upload = handle_upload_message_attachment_stage(
            State(Arc::clone(&state)),
            Path((
                "attachment-stage-session".to_string(),
                "attachment-stage-http-1".to_string(),
            )),
            first_headers,
            Query(AuthQuery::default()),
            Body::from(bytes[..9].to_vec()),
        )
        .await
        .into_response();
        assert_eq!(first_upload.status(), StatusCode::OK);
        let first_body = axum::body::to_bytes(first_upload.into_body(), usize::MAX)
            .await
            .unwrap();
        let first_stage: crate::model_input::MessageAttachmentStage =
            serde_json::from_slice(&first_body).unwrap();
        assert_eq!(first_stage.offset, 9);
        assert_eq!(
            first_stage.status,
            crate::model_input::MessageAttachmentStageStatus::Uploading
        );

        let mut stale_headers = HeaderMap::new();
        stale_headers.insert("x-morphz-upload-offset", "0".parse().unwrap());
        let stale_upload = handle_upload_message_attachment_stage(
            State(Arc::clone(&state)),
            Path((
                "attachment-stage-session".to_string(),
                "attachment-stage-http-1".to_string(),
            )),
            stale_headers,
            Query(AuthQuery::default()),
            Body::from(bytes[9..].to_vec()),
        )
        .await
        .into_response();
        assert_eq!(stale_upload.status(), StatusCode::CONFLICT);

        let mut remaining_headers = HeaderMap::new();
        remaining_headers.insert("x-morphz-upload-offset", "9".parse().unwrap());
        let completed_upload = handle_upload_message_attachment_stage(
            State(Arc::clone(&state)),
            Path((
                "attachment-stage-session".to_string(),
                "attachment-stage-http-1".to_string(),
            )),
            remaining_headers,
            Query(AuthQuery::default()),
            Body::from(bytes[9..].to_vec()),
        )
        .await
        .into_response();
        assert_eq!(completed_upload.status(), StatusCode::OK);
        let completed_body = axum::body::to_bytes(completed_upload.into_body(), usize::MAX)
            .await
            .unwrap();
        let completed_stage: crate::model_input::MessageAttachmentStage =
            serde_json::from_slice(&completed_body).unwrap();
        assert_eq!(
            completed_stage.status,
            crate::model_input::MessageAttachmentStageStatus::Ready
        );
        assert_eq!(completed_stage.sha256.as_deref(), Some(digest.as_str()));

        let listed = handle_list_message_attachment_stages(
            State(Arc::clone(&state)),
            Path("attachment-stage-session".to_string()),
            HeaderMap::new(),
            Query(MessageAttachmentStagesQuery {
                cursor: None,
                limit: None,
                client_message_id: Some("attachment-client-message-1".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(listed.status(), StatusCode::OK);
        let listed_body = axum::body::to_bytes(listed.into_body(), usize::MAX)
            .await
            .unwrap();
        let listed_json: serde_json::Value = serde_json::from_slice(&listed_body).unwrap();
        assert_eq!(listed_json["stages"].as_array().unwrap().len(), 1);

        for expected_status in [StatusCode::ACCEPTED, StatusCode::OK] {
            let sent = handle_send_message(
                State(Arc::clone(&state)),
                Path("attachment-stage-session".to_string()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(SendMessageRequest {
                    response_annotations: None,
                    input_destination: None,
                    text: String::new(),
                    client_message_id: Some("attachment-client-message-1".to_string()),
                    attachments: Vec::new(),
                    staged_attachment_ids: vec!["attachment-stage-http-1".to_string()],
                    references: Vec::new(),
                    harness: None,
                    dispatch_mode: None,
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                }),
            )
            .await
            .into_response();
            assert_eq!(sent.status(), expected_status);
        }

        let user_events = runtime
            .query_events(QueryFilter {
                session_id: Some("attachment-stage-session".to_string()),
                topic: Some("chat/user_message".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap();
        assert_eq!(user_events.len(), 1);
        let attachment = &user_events[0].payload["attachments"][0];
        assert_eq!(attachment["name"], "manual.pdf");
        assert_eq!(attachment["sha256"], digest);
        assert_eq!(
            tokio::fs::read(attachment["storage_path"].as_str().unwrap())
                .await
                .unwrap(),
            bytes
        );
        let preview = handle_get_session_event_attachment(
            State(Arc::clone(&state)),
            Path((
                "attachment-stage-session".to_string(),
                user_events[0].id.clone(),
                attachment["id"].as_str().unwrap().to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(preview.status(), StatusCode::OK);
        assert_eq!(
            preview.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/pdf"
        );
        assert_eq!(
            axum::body::to_bytes(preview.into_body(), usize::MAX)
                .await
                .unwrap(),
            bytes.as_slice(),
        );
        let consumed = runtime
            .message_attachment_stages()
            .inspect(
                &runtime.identity().principal_id,
                "attachment-stage-session",
                "attachment-stage-http-1",
            )
            .await
            .unwrap();
        assert_eq!(
            consumed.status,
            crate::model_input::MessageAttachmentStageStatus::Consumed
        );
        assert_eq!(
            consumed.consumed_event_id.as_deref(),
            Some(user_events[0].id.as_str())
        );
    }

    #[tokio::test]
    async fn session_cancel_notification_preserves_authorized_context_route() {
        let (_database, state, runtime) = test_state().await;
        let session = runtime
            .ensure_session(NewSession {
                id: "api-cancel-route".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Cancellation route".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut events = runtime.subscribe("chat/cancelled", 4);
        let response = handle_cancel_session(
            State(state),
            Path(session.id().to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let event = tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.payload["context_id"], runtime.identity().context_id);
        assert_eq!(event.payload["session_id"], session.id());
        assert_eq!(
            event.payload["principal_id"],
            runtime.identity().principal_id
        );
        assert_eq!(event.payload["was_running"], false);
    }

    #[tokio::test]
    async fn session_message_endpoint_is_idempotent_and_routes_to_session() {
        let (_database, state, runtime) = test_state().await;
        let create = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("api-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("API Session".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create.status(), StatusCode::CREATED);
        let target = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("api-session-target".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("API Target".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(target.status(), StatusCode::CREATED);
        runtime
            .register_execution_target(crate::memory::ExecutionTargetRegistration {
                id: "api-message-target".to_string(),
                owner_principal_id: Some(runtime.identity().principal_id.clone()),
                provider_node_id: None,
                kind: crate::memory::ExecutionTargetKind::EdgeNode,
                name: "API message target".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".to_string()),
                workspace_root: None,
                capabilities: vec!["exec".to_string()],
                metadata: json!({"test": "http_message_target"}),
                policy_digest: "api-message-target-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();

        let rejected = handle_send_message(
            State(Arc::clone(&state)),
            Path("api-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "too many".to_string(),
                client_message_id: Some("client-message-too-many".to_string()),
                staged_attachment_ids: Vec::new(),
                attachments: (0..129)
                    .map(|index| IncomingMessageAttachment {
                        name: format!("shot-{index}.png"),
                        media_type: "image/png".to_string(),
                        data_base64: base64::engine::general_purpose::STANDARD
                            .encode([index as u8]),
                    })
                    .collect(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let rejected_body = axum::body::to_bytes(rejected.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&rejected_body).contains("exceeding the limit of 128"));

        for expected_status in [StatusCode::ACCEPTED, StatusCode::OK] {
            let response = handle_send_message(
                State(Arc::clone(&state)),
                Path("api-session".to_string()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(SendMessageRequest {
                    response_annotations: None,
                    input_destination: None,
                    text: "hello".to_string(),
                    client_message_id: Some("client-message-1".to_string()),
                    staged_attachment_ids: Vec::new(),
                    attachments: vec![IncomingMessageAttachment {
                        name: "hello.png".to_string(),
                        media_type: "image/png".to_string(),
                        data_base64: base64::engine::general_purpose::STANDARD
                            .encode(b"same-image"),
                    }],
                    references: vec![crate::sdk::MessageReferenceInput::Session {
                        session_id: "api-session-target".to_string(),
                    }],
                    harness: None,
                    dispatch_mode: Some(crate::memory::MessageDispatchMode::Parallel),
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: Some("api-message-target".to_string()),
                }),
            )
            .await
            .into_response();
            assert_eq!(response.status(), expected_status);
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let receipt: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(receipt["interrupted"], json!(false));
            assert_eq!(receipt["dispatch_mode"], json!("parallel"));
        }

        let conflict = handle_send_message(
            State(Arc::clone(&state)),
            Path("api-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "different request".to_string(),
                client_message_id: Some("client-message-1".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        let conflict_body = axum::body::to_bytes(conflict.into_body(), usize::MAX)
            .await
            .unwrap();
        let conflict_json: serde_json::Value = serde_json::from_slice(&conflict_body).unwrap();
        assert_eq!(conflict_json["error"]["code"], "conflict");

        let user_message = runtime
            .query_events(QueryFilter {
                session_id: Some("api-session".to_string()),
                topic: Some("chat/user_message".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert_eq!(
            user_message.payload["dispatch_mode"],
            json!("parallel"),
            "the one-shot HTTP scheduling choice must be an immutable part of the accepted user Event",
        );
        assert_eq!(
            user_message.payload["target_id"],
            json!("api-message-target"),
            "the HTTP message Target must be persisted before Dialogue Thread creation",
        );
        assert_eq!(
            user_message.payload["references"][0]["session_id"],
            json!("api-session-target")
        );
        assert_eq!(
            user_message.payload["references"][0]["title"],
            json!("API Target")
        );
        let storage_path = user_message.payload["attachments"][0]["storage_path"]
            .as_str()
            .unwrap();
        assert_eq!(tokio::fs::read(storage_path).await.unwrap(), b"same-image");
        let attachment_id = user_message.payload["attachments"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let preview = handle_get_session_event_attachment(
            State(Arc::clone(&state)),
            Path((
                "api-session".to_string(),
                user_message.id.clone(),
                attachment_id,
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(preview.status(), StatusCode::OK);
        assert_eq!(
            preview.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
        assert_eq!(
            axum::body::to_bytes(preview.into_body(), usize::MAX)
                .await
                .unwrap(),
            b"same-image".as_slice()
        );
        let cross_session_preview = handle_get_session_event_attachment(
            State(Arc::clone(&state)),
            Path((
                "api-session-target".to_string(),
                user_message.id.clone(),
                user_message.payload["attachments"][0]["id"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(cross_session_preview.status(), StatusCode::NOT_FOUND);

        // Wait for the reply itself rather than for a fixed span. The suite
        // runs in parallel, and under CPU contention the orchestrator needs
        // longer than any constant short enough to keep the suite quick, which
        // turned load into spurious failures.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let events = loop {
            let events = runtime
                .query_events(QueryFilter {
                    session_id: Some("api-session".to_string()),
                    ..QueryFilter::default()
                })
                .await
                .unwrap();
            if events.iter().any(|event| event.topic == "chat/reply") {
                break events;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the session endpoint never produced a reply: {:?}",
                events
                    .iter()
                    .map(|event| event.topic.as_str())
                    .collect::<Vec<_>>()
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == crate::event::TYPE_USER_MESSAGE)
                .count(),
            1
        );
        assert!(events.iter().any(|event| event.topic == "chat/reply"));
    }

    #[tokio::test]
    async fn model_stream_precedes_durable_reply_and_carries_stable_route() {
        let (_database, state, runtime) = test_state().await;
        let create = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("stream-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Stream Session".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create.status(), StatusCode::CREATED);

        let mut live_events = runtime.subscribe("*", 32);
        let response = handle_send_message(
            State(Arc::clone(&state)),
            Path("stream-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "stream please".to_string(),
                client_message_id: Some("stream-message-1".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let trace_id = response
            .headers()
            .get("x-morphz-trace-id")
            .and_then(|value| value.to_str().ok())
            .expect("accepted message response must expose its root Turn ID")
            .to_string();

        let mut stream_kinds = Vec::new();
        let mut streamed_text = String::new();
        let mut streamed_reasoning_summary = String::new();
        let mut stable_activation_id = None;
        let mut reply_seen = false;
        // Admission and Context construction happen before the first Provider
        // frame. This checks stream-before-commit ordering, not a two-second
        // ingress/SQLite SLO. Keep that original bound for the stream itself,
        // with a separate bounded admission wait and phase-specific evidence.
        let mut deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut model_started = false;
        {
            while !reply_seen {
                let event = tokio::time::timeout_at(deadline, live_events.recv())
                    .await
                    .unwrap_or_else(|_| {
                        panic!(
                            "stream/reply timed out (model_started={model_started}, kinds={stream_kinds:?}, stages={:?})",
                            runtime.observability().turn(&trace_id).map(|turn| turn.stages)
                        )
                    })
                    .expect("runtime event stream closed");
                if event.topic == "runtime/model_stream" {
                    if !model_started {
                        model_started = true;
                        deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                    }
                    let activation_id = event
                        .payload
                        .get("activation_id")
                        .and_then(|value| value.as_str())
                        .expect("model stream route must include activation_id");
                    if let Some(expected) = stable_activation_id.as_deref() {
                        assert_eq!(activation_id, expected);
                    } else {
                        stable_activation_id = Some(activation_id.to_string());
                    }
                    let stream_kind = event
                        .payload
                        .get("stream")
                        .and_then(|value| value.get("kind"))
                        .and_then(|value| value.as_str())
                        .expect("stream kind");
                    stream_kinds.push(stream_kind.to_string());
                    if stream_kind == "text_delta" {
                        if let Some(text) = event
                            .payload
                            .get("stream")
                            .and_then(|value| value.get("text"))
                            .and_then(|value| value.as_str())
                        {
                            streamed_text.push_str(text);
                        }
                    } else if stream_kind == "reasoning_summary_delta" {
                        if let Some(text) = event
                            .payload
                            .get("stream")
                            .and_then(|value| value.get("text"))
                            .and_then(|value| value.as_str())
                        {
                            streamed_reasoning_summary.push_str(text);
                        }
                    }
                } else if event.topic == "chat/reply" {
                    assert_eq!(
                        event
                            .payload
                            .get("activation_id")
                            .and_then(|value| value.as_str()),
                        stable_activation_id.as_deref()
                    );
                    reply_seen = true;
                }
            }
        }

        assert_eq!(
            stream_kinds,
            [
                "started",
                "reasoning_summary_delta",
                "text_delta",
                "text_delta",
                "completed"
            ]
        );
        assert_eq!(streamed_text, "session-api-reply");
        assert_eq!(streamed_reasoning_summary, "provider-authored summary");
        let turn_trace = runtime
            .observability()
            .turn(&trace_id)
            .expect("accepted message must retain a Turn timeline");
        let observed_stages = turn_trace
            .stages
            .iter()
            .map(|stage| stage.stage.as_str())
            .collect::<std::collections::HashSet<_>>();
        for expected in [
            "ingress.claim_message",
            "ingress.dispatch",
            "scheduler.to_activation_running",
            "context.build",
            "provider.request_ready",
            "provider.stream_started",
            "provider.first_output",
        ] {
            assert!(
                observed_stages.contains(expected),
                "Turn timeline is missing {expected}: {:?}",
                turn_trace.stages
            );
        }
        let persisted = runtime
            .query_events(QueryFilter {
                session_id: Some("stream-session".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap();
        assert!(persisted
            .iter()
            .all(|event| event.topic != "runtime/model_stream"));
        let reply = persisted.iter().find(|event| {
            event.topic == "chat/reply"
                && event.payload.get("text").and_then(|value| value.as_str())
                    == Some("session-api-reply")
        });
        assert!(reply.is_some());
        let summary = persisted
            .iter()
            .find(|event| event.topic == "runtime/model_reasoning_summary")
            .expect("reasoning summary must be durable independently of reply");
        assert_eq!(
            summary
                .payload
                .get("context_id")
                .and_then(|value| value.as_str()),
            Some("context-test")
        );
        assert_eq!(
            summary
                .payload
                .get("session_id")
                .and_then(|value| value.as_str()),
            Some("stream-session")
        );
        assert_eq!(
            summary
                .payload
                .get("activation_id")
                .and_then(|value| value.as_str()),
            stable_activation_id.as_deref()
        );
        assert_eq!(
            summary
                .payload
                .get("thread_kind")
                .and_then(|value| value.as_str()),
            Some("dialogue_turn")
        );
        assert_eq!(
            summary.payload.get("text").and_then(|value| value.as_str()),
            Some("provider-authored summary")
        );
        assert_eq!(
            summary
                .payload
                .get("complete")
                .and_then(|value| value.as_bool()),
            Some(true)
        );
        assert_ne!(summary.id, reply.unwrap().id);

        let context = runtime
            .context_encoding("context-test", "stream-session")
            .await
            .unwrap();
        assert!(context
            .observations
            .iter()
            .all(|observation| observation.preview != "provider-authored summary"));
    }

    #[tokio::test]
    async fn reasoning_summary_survives_runtime_rebuild_and_remains_queryable() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("reasoning-summary.db");
        let (state, runtime) = test_state_at(&database_path).await;
        let create = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("summary-restart-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Reasoning Summary Restart".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create.status(), StatusCode::CREATED);

        let response = handle_send_message(
            State(Arc::clone(&state)),
            Path("summary-restart-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SendMessageRequest {
                response_annotations: None,
                input_destination: None,
                text: "persist summary".to_string(),
                client_message_id: Some("summary-restart-message".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::ACCEPTED);

        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let events = runtime
                    .query_events(QueryFilter {
                        session_id: Some("summary-restart-session".to_string()),
                        ..QueryFilter::default()
                    })
                    .await
                    .unwrap();
                if events
                    .iter()
                    .any(|event| event.topic == "runtime/model_reasoning_summary")
                    && events.iter().any(|event| event.topic == "chat/reply")
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("summary and reply were not durably committed");

        drop(state);
        drop(runtime);

        let (_restarted_state, restarted_runtime) = test_state_at(&database_path).await;
        let restored = restarted_runtime
            .query_events(QueryFilter {
                session_id: Some("summary-restart-session".to_string()),
                ..QueryFilter::default()
            })
            .await
            .unwrap();
        let summary = restored
            .iter()
            .find(|event| event.topic == "runtime/model_reasoning_summary")
            .expect("restarted Runtime must recover the reasoning summary from persisted Events");
        assert_eq!(
            summary.payload.get("text").and_then(|value| value.as_str()),
            Some("provider-authored summary")
        );
        assert_eq!(
            summary
                .payload
                .get("complete")
                .and_then(|value| value.as_bool()),
            Some(true)
        );
    }

    #[tokio::test]
    async fn context_observability_endpoints_expose_working_set_and_activations() {
        let (_database, state, _) = test_state().await;
        let create = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("api-observability-session".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Observability Session".to_string()),
                mount: None,
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(create.status(), StatusCode::CREATED);

        let working_set = handle_get_context_working_set(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery {
                session_id: Some("api-observability-session".to_string()),
                principal_id: None,
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(working_set.status(), StatusCode::OK);
        let working_set_body = axum::body::to_bytes(working_set.into_body(), usize::MAX)
            .await
            .unwrap();
        let working_set_json: serde_json::Value =
            serde_json::from_slice(&working_set_body).unwrap();
        assert_eq!(
            working_set_json["active_session_id"],
            json!("api-observability-session")
        );
        assert!(working_set_json.get("working_set").is_some());
        assert!(working_set_json.get("session_directory").is_some());

        let overview = handle_get_context_overview(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(ContextOverviewHttpQuery {
                session_id: Some("api-observability-session".to_string()),
                include_scheduler_summary: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(overview.status(), StatusCode::OK);
        let overview_body = axum::body::to_bytes(overview.into_body(), usize::MAX)
            .await
            .unwrap();
        let overview_json: serde_json::Value = serde_json::from_slice(&overview_body).unwrap();
        assert_eq!(overview_json["context"]["id"], json!("context-test"));
        assert_eq!(
            overview_json["active_session_id"],
            json!("api-observability-session")
        );
        assert!(overview_json["scheduler"].is_object());

        let runtime_overview = handle_get_runtime_overview(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(RuntimeOverviewHttpQuery {
                include_archived: false,
                context_limit: Some(10),
                sessions_per_context: Some(4),
                context_id: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(runtime_overview.status(), StatusCode::OK);
        let runtime_overview_body = axum::body::to_bytes(runtime_overview.into_body(), usize::MAX)
            .await
            .unwrap();
        let runtime_overview_json: serde_json::Value =
            serde_json::from_slice(&runtime_overview_body).unwrap();
        assert_eq!(runtime_overview_json["summary"]["contexts"], json!(1));
        assert_eq!(
            runtime_overview_json["contexts"][0]["context"]["id"],
            json!("context-test")
        );
        assert_eq!(
            runtime_overview_json["contexts"][0]["sessions"][0]["session"]["id"],
            json!("api-observability-session")
        );
        assert!(runtime_overview_json["summary"]["active_execution_jobs"].is_number());
        assert!(runtime_overview_json["summary"]["waiting"].is_number());
        assert!(runtime_overview_json["contexts"][0]["sessions"][0]["objectives"].is_array());
        assert!(runtime_overview_json["contexts"][0]["sessions"][0]["threads"].is_array());

        let projection = handle_get_session_context(
            State(Arc::clone(&state)),
            Path("api-observability-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(projection.status(), StatusCode::OK);
        let projection_body = axum::body::to_bytes(projection.into_body(), usize::MAX)
            .await
            .unwrap();
        let projection_json: serde_json::Value = serde_json::from_slice(&projection_body).unwrap();
        assert_eq!(projection_json["context_id"], json!("context-test"));
        assert!(projection_json.get("state").is_some());
        assert!(projection_json.get("sexpr").is_none());

        let encoding = handle_get_session_context_encoding(
            State(Arc::clone(&state)),
            Path("api-observability-session".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(encoding.status(), StatusCode::OK);
        let encoding_body = axum::body::to_bytes(encoding.into_body(), usize::MAX)
            .await
            .unwrap();
        let encoding_json: serde_json::Value = serde_json::from_slice(&encoding_body).unwrap();
        assert_eq!(encoding_json["context_id"], json!("context-test"));
        assert_eq!(
            encoding_json["session_id"],
            json!("api-observability-session")
        );
        assert!(encoding_json["encoding"]
            .as_str()
            .is_some_and(|value| value.starts_with("(context")));

        let activations = handle_get_context_activations(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(ProductPageHttpQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(activations.status(), StatusCode::OK);
        let activations_body = axum::body::to_bytes(activations.into_body(), usize::MAX)
            .await
            .unwrap();
        let activations_json: serde_json::Value =
            serde_json::from_slice(&activations_body).unwrap();
        assert!(activations_json["activations"].is_array());

        let scheduler = handle_get_scheduler_snapshot(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(SchedulerSnapshotHttpQuery {
                include_terminal: true,
                limit: Some(100),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(scheduler.status(), StatusCode::OK);
        let scheduler_body = axum::body::to_bytes(scheduler.into_body(), usize::MAX)
            .await
            .unwrap();
        let scheduler_json: serde_json::Value = serde_json::from_slice(&scheduler_body).unwrap();
        assert_eq!(scheduler_json["context_id"], json!("context-test"));
        assert!(scheduler_json["threads"].is_array());
        assert!(scheduler_json["thread_groups"].is_array());
        assert!(scheduler_json["admission"].is_object());
        assert!(scheduler_json["model_provider"].is_object());
        assert!(scheduler_json["context_capacity"].is_object());

        let event_history = handle_query_event_history(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(EventHistoryHttpQuery {
                session_id: Some("api-observability-session".to_string()),
                limit: Some(50),
                ..EventHistoryHttpQuery::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(event_history.status(), StatusCode::OK);
        let event_history_body = axum::body::to_bytes(event_history.into_body(), usize::MAX)
            .await
            .unwrap();
        let event_history_json: serde_json::Value =
            serde_json::from_slice(&event_history_body).unwrap();
        assert_eq!(event_history_json["context_id"], json!("context-test"));
        assert!(event_history_json["events"].is_array());
        assert!(event_history_json["scanned_count"].is_number());

        let projection_audit = handle_audit_mind_projection(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(projection_audit.status(), StatusCode::OK);
        let projection_audit_body = axum::body::to_bytes(projection_audit.into_body(), usize::MAX)
            .await
            .unwrap();
        let projection_audit_json: serde_json::Value =
            serde_json::from_slice(&projection_audit_body).unwrap();
        assert_eq!(projection_audit_json["context_id"], json!("context-test"));
        assert_eq!(projection_audit_json["matches"], json!(true));

        let status = handle_status(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(status.status(), StatusCode::OK);
        let status_body = axum::body::to_bytes(status.into_body(), usize::MAX)
            .await
            .unwrap();
        let status_json: serde_json::Value = serde_json::from_slice(&status_body).unwrap();
        assert_eq!(status_json["agent_id"], json!("agent-test"));
        assert_eq!(status_json["model"], json!("fixture-model"));
        assert_eq!(status_json["models"], json!(["fixture-model"]));
        assert_eq!(
            status_json["model_options"][0]["id"],
            json!("fixture-model")
        );
        assert_eq!(
            status_json["model_options"][0]["source"],
            json!("configured")
        );
        assert_eq!(status_json["storage_backend"], json!("sqlite"));
        assert!(status_json["git_commit"].is_string());
        assert!(status_json["uptime_seconds"].is_number());
        assert!(status_json["recovery"].is_object());
    }

    #[tokio::test]
    async fn event_history_query_returns_the_latest_page_and_pages_backward_without_overlap() {
        let (_database, _, runtime) = test_state().await;
        for index in 1..=5 {
            runtime
                .publish(Event::new(
                    format!("event-history-page-{index}"),
                    "Event-History-Pagination-Test".to_string(),
                    "event_history_test".to_string(),
                    "test/event-history-pagination".to_string(),
                    vec![
                        ("context_id".to_string(), json!("context-test")),
                        ("ordinal".to_string(), json!(index)),
                    ]
                    .into_iter()
                    .collect(),
                ))
                .await
                .unwrap();
        }

        let latest = runtime
            .query_event_history(EventHistoryQuery {
                context_id: "context-test".to_string(),
                actor: Some("Event-History-Pagination-Test".to_string()),
                limit: 2,
                ..EventHistoryQuery::default()
            })
            .await
            .unwrap();
        assert_eq!(
            latest
                .events
                .iter()
                .map(|event| event.id.as_str())
                .collect::<Vec<_>>(),
            vec!["event-history-page-4", "event-history-page-5"]
        );
        let older_cursor = latest
            .next_before_sequence
            .expect("an older page must exist");

        let older = runtime
            .query_event_history(EventHistoryQuery {
                context_id: "context-test".to_string(),
                actor: Some("Event-History-Pagination-Test".to_string()),
                before_sequence: Some(older_cursor),
                limit: 2,
                ..EventHistoryQuery::default()
            })
            .await
            .unwrap();
        assert_eq!(
            older
                .events
                .iter()
                .map(|event| event.id.as_str())
                .collect::<Vec<_>>(),
            vec!["event-history-page-2", "event-history-page-3"]
        );
        assert!(older.next_before_sequence.is_some());
    }

    #[tokio::test]
    async fn model_usage_endpoint_returns_exact_durable_facts_without_pricing() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .publish(Event::new(
                "model_usage_http_attempt-1".to_string(),
                "Model-Provider".to_string(),
                "runtime_control".to_string(),
                "runtime/model_usage".to_string(),
                vec![
                    ("context_id".to_string(), json!("context-test")),
                    ("session_id".to_string(), json!("session-usage-http")),
                    ("attempt_id".to_string(), json!("attempt-1")),
                    ("model".to_string(), json!("fixture-model")),
                    (
                        "usage".to_string(),
                        json!({
                            "input_tokens": 10,
                            "cached_input_tokens": 6,
                            "uncached_input_tokens": 4,
                            "output_tokens": 4,
                            "total_tokens": 14,
                            "raw": [{"prompt_tokens": 10, "completion_tokens": 4}]
                        }),
                    ),
                ]
                .into_iter()
                .collect(),
            ))
            .await
            .unwrap();

        let response = handle_get_model_usage(
            State(state),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(ModelUsageHttpQuery {
                session_id: Some("session-usage-http".to_string()),
                before_sequence: None,
                limit: Some(20),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["records"][0]["usage"]["total_tokens"], json!(14));
        assert_eq!(value["totals"]["input_tokens"], json!(10));
        assert_eq!(value["totals"]["output_tokens"], json!(4));
        assert_eq!(value["totals"]["total_tokens"], json!(14));
        assert_eq!(value["cost_totals"], json!([]));
    }

    #[tokio::test]
    async fn session_turn_cancel_is_root_scoped_and_revision_fenced() {
        use crate::memory::sqlite::SqliteStore;
        use crate::memory::{NewThread, ThreadKind};
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "scoped-cancel".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Scoped cancel".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        for suffix in ["a", "b"] {
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: format!("thread-{suffix}"),
                    agent_id: runtime.identity().agent_id.clone(),
                    context_id: runtime.identity().context_id.clone(),
                    session_id: "scoped-cancel".into(),
                    initiating_principal_id: None,
                    root_turn_id: format!("root-{suffix}"),
                    kind: ThreadKind::Execution,
                    executor_kind: "self".into(),
                    executor_id: None,
                    target_id: None,
                    supervision: crate::memory::ThreadSupervision::legacy(),
                })
                .await
                .unwrap();
        }
        let thread = runtime
            .session_thread_by_root("scoped-cancel", "root-a")
            .await
            .unwrap()
            .unwrap();
        let path = ("scoped-cancel".into(), "root-a".into());
        for (revision, status) in [
            (thread.revision + 99, StatusCode::CONFLICT),
            (thread.revision, StatusCode::OK),
            (thread.revision, StatusCode::CONFLICT),
        ] {
            let response = handle_cancel_session_turn_thread(
                State(Arc::clone(&state)),
                Path(path.clone()),
                HeaderMap::new(),
                Query(AuthQuery::default()),
                Json(CancelSessionTurnRequest {
                    expected_revision: revision,
                }),
            )
            .await
            .into_response();
            assert_eq!(response.status(), status);
        }
        let cancelled = runtime
            .session_thread_by_root("scoped-cancel", "root-a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            cancelled.result_text.as_deref(),
            Some("The user stopped this input")
        );
        let other = runtime
            .session_thread_by_root("scoped-cancel", "root-b")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::to_value(other.lifecycle).unwrap(),
            json!("open")
        );
        assert!(runtime
            .session_thread_by_root("unrelated-session", "root-b")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn session_schedule_uses_kernel_idempotency_and_live_dispatch() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "work-schedule-session".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Work schedule".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let request = crate::sdk::SessionScheduleRequest {
            response_annotations: None,
            reasoning_effort: Some("high".into()),
            id: "work-once".into(),
            intent: "execute one persisted work request".into(),
            model_alias: None,
            not_before: chrono::Utc::now() + chrono::Duration::hours(1),
            interval_seconds: None,
            dependency_thread_ids: vec![],
        };
        let principal = "principal-web-test";
        let first = state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", request.clone())
            .await
            .unwrap();
        let again = state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", request.clone())
            .await
            .unwrap();
        assert_eq!(first, again);
        assert_eq!(first.reasoning_effort.as_deref(), Some("high"));
        let mut different_effort = request.clone();
        different_effort.reasoning_effort = Some("low".into());
        assert!(state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", different_effort)
            .await
            .is_err());
        let mut changed = request.clone();
        changed.interval_seconds = Some(60);
        assert!(state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", changed)
            .await
            .is_err());
        assert!(state
            .sdk
            .session_schedule("another-user", "work-schedule-session", &first.id)
            .await
            .is_err());
        let paused = runtime
            .pause_schedule(&first.id, first.revision)
            .await
            .unwrap();
        let ScheduleMutation::Updated(paused) = paused else {
            panic!("pause failed")
        };
        assert_eq!(
            state
                .sdk
                .create_session_schedule(principal, "work-schedule-session", request.clone())
                .await
                .unwrap()
                .status,
            crate::memory::ScheduleStatus::Paused
        );
        let resumed = runtime
            .resume_schedule(&first.id, paused.revision)
            .await
            .unwrap();
        let ScheduleMutation::Updated(resumed) = resumed else {
            panic!("resume failed")
        };
        let mut replies = runtime.subscribe("chat/reply", 4);
        runtime
            .reschedule_with_model_selection(
                &first.id,
                resumed.revision,
                Some(chrono::Utc::now() + chrono::Duration::milliseconds(30)),
                None,
                crate::model_selection::ModelSelection {
                    model: None,
                    reasoning_effort: Some("low".into()),
                },
            )
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply.payload["session_id"], "work-schedule-session");
        let detail = runtime
            .thread_detail(&runtime.identity().context_id, &first.thread_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            detail.snapshot.thread.reasoning_effort.as_deref(),
            Some("low")
        );
        let retry = state
            .sdk
            .create_session_schedule(principal, "work-schedule-session", request)
            .await
            .unwrap();
        assert_eq!(retry.reasoning_effort.as_deref(), Some("low"));
        assert_eq!(
            runtime
                .inspect_schedule(&first.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            crate::memory::ScheduleStatus::Dispatched
        );
    }

    #[tokio::test]
    async fn session_annotations_endpoint_authorizes_before_reading_and_keeps_off_nullable() {
        let (_database, base, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "annotations-http-own".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Synthetic annotation read".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let accepted = runtime
            .session("annotations-http-own")
            .send(
                "Synthetic ordinary request",
                "Synthetic-Human",
                Some("annotations-http-request".into()),
            )
            .await
            .unwrap();
        let thread = runtime
            .session_thread_by_root("annotations-http-own", &accepted.event_id)
            .await
            .unwrap()
            .unwrap();
        let state = Arc::new(AppState {
            runtime: runtime.clone(),
            sdk: MorphzSdk::new(runtime.clone()),
            broadcast_tx: base.broadcast_tx.clone(),
            auth_token: Some("annotation-operator".into()),
            gateway_token: Some("annotation-gateway".into()),
            default_agent_id: base.default_agent_id.clone(),
            default_context_id: base.default_context_id.clone(),
            identity: ServerIdentityConfig {
                mode: ServerIdentityMode::TrustedGateway,
                provider_id: "annotation-test".into(),
                service_token_env: "SYNTHETIC_UNUSED_TOKEN".into(),
            },
            core_config_path: base.core_config_path.clone(),
            managed_config_path: base.managed_config_path.clone(),
            auth_tickets: Arc::new(AuthTicketStore::default()),
            shutting_down: Arc::new(AtomicBool::new(false)),
        });
        let request = |headers: HeaderMap, session: &str| {
            handle_get_session_thread_annotations(
                State(state.clone()),
                Path((session.into(), thread.id.clone())),
                headers,
                Query(AuthQuery::default()),
            )
        };
        assert_eq!(
            request(HeaderMap::new(), "annotations-http-own")
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let mut gateway = HeaderMap::new();
        gateway.insert(
            header::AUTHORIZATION,
            "Bearer annotation-gateway".parse().unwrap(),
        );
        gateway.insert("x-morphz-principal", "foreign-principal".parse().unwrap());
        assert_eq!(
            request(gateway.clone(), "annotations-http-own")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        gateway.insert("x-morphz-principal", "principal-web-test".parse().unwrap());
        let own = request(gateway, "annotations-http-own").await;
        assert_eq!(own.status(), StatusCode::OK);
        assert_eq!(
            axum::body::to_bytes(own.into_body(), 1024)
                .await
                .unwrap()
                .as_ref(),
            b"null"
        );
        let mut operator = HeaderMap::new();
        operator.insert(
            header::AUTHORIZATION,
            "Bearer annotation-operator".parse().unwrap(),
        );
        assert_eq!(
            request(operator, "missing-session").await.status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn thread_family_http_scopes_gateway_operator_and_rechecks_revocation() {
        use crate::memory::{NewThread, ThreadKind, ThreadSupervision};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("family-http.sqlite");
        let (mut state, runtime) = test_state_at_with_workers(&path, false).await;
        let mutable = Arc::get_mut(&mut state).unwrap();
        mutable.auth_token = Some("family-http-operator".into());
        mutable.gateway_token = Some("family-http-gateway".into());
        mutable.identity.mode = ServerIdentityMode::TrustedGateway;
        runtime
            .ensure_agent(crate::memory::NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Family HTTP".into(),
                root_context_id: runtime.identity().context_id.clone(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(crate::memory::NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Family HTTP".into(),
            })
            .await
            .unwrap();
        for (session, owner) in [
            ("family-http-a", "family-http-owner-a"),
            ("family-http-b", "family-http-owner-b"),
        ] {
            runtime
                .create_session_for_principal(
                    NewSession {
                        id: session.into(),
                        agent_id: runtime.identity().agent_id.clone(),
                        context_id: runtime.identity().context_id.clone(),
                        parent_session_id: None,
                        title: session.into(),
                        mount_kind: SessionMountKind::ExistingContext,
                    },
                    PrincipalAssertion {
                        principal_id: owner.into(),
                        provider_id: "test".into(),
                        assurance: "test".into(),
                        display_name: None,
                    },
                )
                .await
                .unwrap();
        }
        let store = crate::memory::sqlite::SqliteStore::new(path.to_str().unwrap())
            .await
            .unwrap();
        for (id, parent) in [
            ("family-http-parent", None),
            ("family-http-child", Some("family-http-parent")),
        ] {
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: id.into(),
                    agent_id: runtime.identity().agent_id.clone(),
                    context_id: runtime.identity().context_id.clone(),
                    session_id: "family-http-a".into(),
                    initiating_principal_id: None,
                    root_turn_id: format!("root-{id}"),
                    kind: ThreadKind::Execution,
                    executor_kind: "self".into(),
                    executor_id: None,
                    target_id: None,
                    supervision: parent.map_or_else(ThreadSupervision::legacy, |parent| {
                        ThreadSupervision::attached(parent, 1, "family-http-evaluation")
                    }),
                })
                .await
                .unwrap();
        }
        // Exercise actual HTTP extraction and the production endpoint, not a
        // fake transport response or a separately reimplemented authorizer.
        let app = Router::new()
            .route(
                "/api/sessions/:session_id/threads/:thread_id/family",
                get(handle_get_session_thread_family),
            )
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!(
            "http://{address}/api/sessions/family-http-a/threads/family-http-parent/family"
        );
        assert_eq!(
            client.get(&url).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            client
                .get(&url)
                .bearer_auth("family-http-gateway")
                .header("x-morphz-principal", "family-http-owner-b")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .get(&url)
                .bearer_auth("family-http-gateway")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let own = client
            .get(&url)
            .bearer_auth("family-http-gateway")
            .header("x-morphz-principal", "family-http-owner-a")
            .send()
            .await
            .unwrap();
        assert_eq!(own.status(), StatusCode::OK);
        let family: serde_json::Value = own.json().await.unwrap();
        assert_eq!(family["has_more"], json!(false));
        assert_eq!(
            family["threads"][1]["parent_thread_id"],
            json!("family-http-parent")
        );
        assert_eq!(family["threads"].as_array().unwrap().len(), 2);
        assert!(family["threads"][0].get("result_text").is_none());
        assert_eq!(
            client
                .get(&url)
                .bearer_auth("family-http-operator")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .get(format!("{url}?principal_id=family-http-owner-b"))
                .bearer_auth("family-http-operator")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        let crossed = url.replace("/family-http-a/", "/family-http-b/");
        assert_eq!(
            client
                .get(&crossed)
                .bearer_auth("family-http-gateway")
                .header("x-morphz-principal", "family-http-owner-b")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(&crossed)
                .bearer_auth("family-http-operator")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        for limit in [0, 65] {
            assert_eq!(
                client
                    .get(format!("{url}?limit={limit}"))
                    .bearer_auth("family-http-operator")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        let bounded: serde_json::Value = client
            .get(format!("{url}?limit=1"))
            .bearer_auth("family-http-operator")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(bounded["has_more"], json!(true));
        assert_eq!(bounded["threads"].as_array().unwrap().len(), 1);
        server.abort();

        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(&path))
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer family-http-gateway".parse().unwrap(),
        );
        headers.insert("x-morphz-principal", "family-http-owner-a".parse().unwrap());
        let read_runtime = &runtime;
        let read_pool = &pool;
        let response = read_session_thread_family_response(&state, "family-http-a", &headers, &ThreadFamilyHttpQuery { auth: AuthQuery::default(), limit: None }, |context_id, limit| async move {
            let family = read_runtime.session_thread_family(&context_id, "family-http-a", "family-http-parent", limit).await?;
            assert_eq!(family.as_ref().unwrap().threads.len(), 2);
            let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
                .bind(chrono::Utc::now().to_rfc3339()).bind("family-http-a").bind("family-http-owner-a")
                .execute(read_pool).await?;
            assert_eq!(revoked.rows_affected(), 1);
            Ok(family)
        }).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("family-http-child"));
        pool.close().await;
    }

    #[tokio::test]
    async fn schedule_control_endpoint_is_revision_fenced() {
        use crate::memory::sqlite::SqliteStore;
        use crate::memory::{NewSchedule, NewThread, ThreadKind};

        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "api-schedule-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Schedule API".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        let thread = store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "api-schedule-thread".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "api-schedule-session".to_string(),
                initiating_principal_id: None,
                root_turn_id: "api-schedule-turn".to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let schedule = store
            .ensure_schedule(NewSchedule {
                reasoning_effort: None,
                id: "api-schedule".to_string(),
                thread_id: thread.id,
                source_turn_id: "api-schedule-turn".to_string(),
                intent: "continue later".to_string(),
                model_alias: None,
                not_before: Some(chrono::Utc::now() + chrono::Duration::hours(1)),
                interval_seconds: None,
                dependency_thread_ids: Vec::new(),
            })
            .await
            .unwrap();

        let paused = handle_mutate_schedule(
            State(Arc::clone(&state)),
            Path(schedule.id.clone()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(MutateScheduleRequest {
                model_selection: Default::default(),
                action: ScheduleControlAction::Pause,
                expected_revision: schedule.revision,
                not_before: None,
                interval_seconds: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(paused.status(), StatusCode::OK);

        let stale = handle_mutate_schedule(
            State(state),
            Path(schedule.id),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(MutateScheduleRequest {
                model_selection: Default::default(),
                action: ScheduleControlAction::Pause,
                expected_revision: schedule.revision,
                not_before: None,
                interval_seconds: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(stale.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["outcome"], "conflict");
        assert_eq!(payload["schedule"]["status"], "paused");
    }

    #[test]
    fn thread_evaluation_policy_requires_complete_strict_nullable_settings() {
        assert!(
            serde_json::from_value::<SetThreadEvaluationPolicyRequest>(json!({
                "expected_revision":1,"model_alias":null,"reasoning_effort":null
            }))
            .is_ok()
        );
        for value in [
            json!({"expected_revision":1}),
            json!({"expected_revision":1,"model_alias":null}),
            json!({"expected_revision":1,"reasoning_effort":null}),
            json!({"expected_revision":1,"model_alias":false,"reasoning_effort":null}),
            json!({"expected_revision":1,"model_alias":null,"reasoning_effort":null,"intent":"not allowed"}),
        ] {
            assert!(serde_json::from_value::<SetThreadEvaluationPolicyRequest>(value).is_err());
        }
    }

    #[tokio::test]
    async fn thread_evaluation_policy_endpoint_is_operator_only_scoped_and_revision_fenced() {
        use crate::memory::sqlite::SqliteStore;
        use crate::memory::{NewThread, ThreadStore};
        let (_database, mut state, runtime) = test_state().await;
        {
            let state = Arc::get_mut(&mut state).unwrap();
            state.auth_token = Some("test-policy-operator".into());
            state.gateway_token = Some("test-policy-gateway".into());
            state.identity.mode = ServerIdentityMode::TrustedGateway;
        }
        runtime
            .ensure_session(NewSession {
                id: "api-policy-session".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "TEST task policy".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        let thread = store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::On,
                model_alias: Some("fixture-model".into()),
                reasoning_effort: Some("max".into()),
                id: "api-policy-thread".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "api-policy-session".into(),
                initiating_principal_id: None,
                root_turn_id: "api-policy-root".into(),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let request = || SetThreadEvaluationPolicyRequest {
            expected_revision: thread.revision,
            model_alias: None,
            reasoning_effort: None,
        };
        for token in [None, Some("test-policy-gateway"), Some("invalid")] {
            let mut headers = HeaderMap::new();
            if let Some(token) = token {
                headers.insert(
                    header::AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
                );
            }
            let response = handle_set_thread_evaluation_policy(
                State(state.clone()),
                Path((thread.context_id.clone(), thread.id.clone())),
                headers.clone(),
                Query(AuthQuery::default()),
                Json(request()),
            )
            .await
            .into_response();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            let response = handle_get_thread_evaluation_policy(
                State(state.clone()),
                Path((thread.context_id.clone(), thread.id.clone())),
                headers,
                Query(AuthQuery::default()),
            )
            .await
            .into_response();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(store.get_thread(&thread.id).await.unwrap().unwrap(), thread);
        }
        let mut operator = HeaderMap::new();
        operator.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test-policy-operator"),
        );
        let wrong = handle_set_thread_evaluation_policy(
            State(state.clone()),
            Path(("foreign-context".into(), thread.id.clone())),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(request()),
        )
        .await
        .into_response();
        assert_eq!(wrong.status(), StatusCode::NOT_FOUND);
        for (model, effort) in [
            (Some("not-enabled"), None),
            (None, Some("turbo")),
            (Some(" "), None),
        ] {
            let invalid = handle_set_thread_evaluation_policy(
                State(state.clone()),
                Path((thread.context_id.clone(), thread.id.clone())),
                operator.clone(),
                Query(AuthQuery::default()),
                Json(SetThreadEvaluationPolicyRequest {
                    expected_revision: thread.revision,
                    model_alias: model.map(str::to_string),
                    reasoning_effort: effort.map(str::to_string),
                }),
            )
            .await
            .into_response();
            assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
            assert_eq!(store.get_thread(&thread.id).await.unwrap().unwrap(), thread);
        }
        let updated = handle_set_thread_evaluation_policy(
            State(state.clone()),
            Path((thread.context_id.clone(), thread.id.clone())),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(request()),
        )
        .await
        .into_response();
        assert_eq!(updated.status(), StatusCode::OK);
        let current = store
            .get_thread_evaluation_policy(&thread.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(current.control_revision, Some(thread.revision + 1));
        assert_eq!(current.thread.model_alias, None);
        assert_eq!(current.thread.reasoning_effort, None);
        assert_eq!(current.thread.generation, thread.generation);
        assert_eq!(current.thread.root_turn_id, thread.root_turn_id);
        let stale = handle_set_thread_evaluation_policy(
            State(state.clone()),
            Path((thread.context_id.clone(), thread.id.clone())),
            operator.clone(),
            Query(AuthQuery::default()),
            Json(request()),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        let read = handle_get_thread_evaluation_policy(
            State(state),
            Path((thread.context_id.clone(), thread.id.clone())),
            operator,
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(read.status(), StatusCode::OK);
        let value: Value = serde_json::from_slice(
            &axum::body::to_bytes(read.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["control_revision"], json!(current.control_revision));
        assert_eq!(value["thread"]["revision"], json!(current.thread.revision));
        assert_eq!(value["thread"]["model_alias"], Value::Null);
    }

    #[tokio::test]
    async fn thread_supersede_endpoint_advances_one_logical_thread_generation() {
        use crate::memory::sqlite::SqliteStore;
        use crate::memory::{NewThread, ThreadKind};

        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "api-supersede-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Thread Supersede API".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        let thread = store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "api-supersede-thread".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "api-supersede-session".to_string(),
                initiating_principal_id: None,
                root_turn_id: "api-supersede-turn".to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();

        let superseded = handle_supersede_thread(
            State(Arc::clone(&state)),
            Path((thread.context_id.clone(), thread.id.clone())),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SupersedeThreadRequest {
                expected_revision: thread.revision,
                intent: "Use the corrected contract".to_string(),
                reason: Some("operator correction".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(superseded.status(), StatusCode::OK);
        let body = axum::body::to_bytes(superseded.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["thread"]["id"], thread.id);
        assert_eq!(payload["thread"]["generation"], thread.generation + 1);
        assert_eq!(payload["thread"]["lifecycle"], "open");

        let stale = handle_supersede_thread(
            State(state),
            Path((thread.context_id, thread.id)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(SupersedeThreadRequest {
                expected_revision: thread.revision,
                intent: "Duplicate stale correction".to_string(),
                reason: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn recall_http_endpoints_share_the_runtime_domain_service() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "api-recall-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Recall API".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        runtime
            .apply_context_transaction(
                "context-test",
                "api-recall-session",
                r#"(context-tx
                    (base-version 0)
                    (reason "验证统一 Recall HTTP API")
                    (create frame-source (fact "阳光电源项目资料"))
                    (create frame-summary (summary "新能源业务归纳"))
                    (relate frame-summary supersedes frame-source))"#,
            )
            .await
            .unwrap();
        // Recall is an eventually consistent, rebuildable Projection and is
        // deliberately outside the Event and Mind commit transaction.
        runtime.rebuild_recall_index("context-test").await.unwrap();

        let inspect = handle_inspect_recall_index(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(inspect.status(), StatusCode::OK);
        let body = axum::body::to_bytes(inspect.into_body(), usize::MAX)
            .await
            .unwrap();
        let audit: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(audit["frame_documents"], json!(2));
        assert!(audit["capability"]["indexed"].as_bool().unwrap());

        let search = handle_search_recall(
            State(Arc::clone(&state)),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(RecallSearchHttpQuery {
                query: Some("阳光电源".to_string()),
                start_time: None,
                end_time: None,
                cursor: None,
                limit: Some(10),
            }),
        )
        .await
        .into_response();
        assert_eq!(search.status(), StatusCode::OK);
        let body = axum::body::to_bytes(search.into_body(), usize::MAX)
            .await
            .unwrap();
        let results: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(results["matches"][0]["document_id"], "frame-source");

        let graph = handle_recall_frame(
            State(Arc::clone(&state)),
            Path(("context-test".to_string(), "frame-source".to_string())),
            HeaderMap::new(),
            Query(FrameRecallHttpQuery {
                depth: Some(2),
                direction: Some(FrameRecallDirection::Both),
                include_bodies: Some(true),
                include_events: Some(false),
                max_nodes: Some(10),
                cursor: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(graph.status(), StatusCode::OK);
        let body = axum::body::to_bytes(graph.into_body(), usize::MAX)
            .await
            .unwrap();
        let graph: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(graph["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(graph["edges"].as_array().unwrap().len(), 1);

        let lifecycle = handle_mutate_frame_lifecycle(
            State(Arc::clone(&state)),
            Path(("context-test".to_string(), "frame-summary".to_string())),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(MutateFrameLifecycleRequest {
                session_id: "api-recall-session".to_string(),
                expected_version: 1,
                action: FrameLifecycleAction::Protect,
                reason: Some("保留归纳结果".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(lifecycle.status(), StatusCode::OK);

        let rebuild = handle_rebuild_recall_index(
            State(state),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(rebuild.status(), StatusCode::OK);
        let body = axum::body::to_bytes(rebuild.into_body(), usize::MAX)
            .await
            .unwrap();
        let audit: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(audit["frame_documents"], json!(2));
    }

    #[tokio::test]
    async fn dialogue_history_search_only_returns_openable_messages() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "dialogue-search-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Dialogue Search".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();

        for (id, topic, text, objective_id) in [
            (
                "dialogue-search-user",
                "chat/user_message",
                "dialogue-search-sentinel user request",
                None,
            ),
            (
                "dialogue-search-steering",
                "chat/steering",
                "dialogue-search-sentinel directed correction",
                None,
            ),
            (
                "dialogue-search-delivery",
                "chat/reply",
                "dialogue-search-sentinel application delivery",
                Some("objective-dialogue-search"),
            ),
            (
                "dialogue-search-control",
                "runtime/model_attempt_state",
                "dialogue-search-sentinel internal control event",
                None,
            ),
        ] {
            let mut payload = serde_json::Map::from_iter([
                ("context_id".to_string(), json!("context-test")),
                ("session_id".to_string(), json!("dialogue-search-session")),
                ("text".to_string(), json!(text)),
            ]);
            if let Some(objective_id) = objective_id {
                payload.insert("objective_id".to_string(), json!(objective_id));
            }
            runtime
                .publish(Event::new(
                    id.to_string(),
                    "Dialogue-Search-Test".to_string(),
                    "test".to_string(),
                    topic.to_string(),
                    payload,
                ))
                .await
                .unwrap();
        }
        runtime.rebuild_recall_index("context-test").await.unwrap();

        let response = handle_search_dialogue_history(
            State(state),
            Path("context-test".to_string()),
            HeaderMap::new(),
            Query(DialogueHistorySearchHttpQuery {
                principal_id: None,
                query: "dialogue-search-sentinel".to_string(),
                limit: Some(20),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let matches = payload["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 3);
        assert!(matches
            .iter()
            .all(|hit| hit["session_id"] == "dialogue-search-session"));
        assert!(matches
            .iter()
            .any(|hit| hit["kind"] == "user" && hit["event_id"] == "dialogue-search-user"));
        assert!(matches
            .iter()
            .any(|hit| hit["kind"] == "user" && hit["event_id"] == "dialogue-search-steering"));
        assert!(matches.iter().any(|hit| {
            hit["kind"] == "execution_result" && hit["event_id"] == "dialogue-search-delivery"
        }));
        assert!(!matches
            .iter()
            .any(|hit| hit["event_id"] == "dialogue-search-control"));
    }

    #[tokio::test]
    async fn session_events_http_pages_backward_without_losing_old_messages() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "dialogue-page-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Dialogue Pagination".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        for ordinal in 1..=5 {
            let mut event = Event::new(
                format!("dialogue-page-{ordinal}"),
                "Dialogue-Pagination-Test".to_string(),
                "test".to_string(),
                "chat/user_message".to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!("context-test")),
                    ("session_id".to_string(), json!("dialogue-page-session")),
                    ("text".to_string(), json!(format!("message {ordinal}"))),
                ]),
            );
            event.timestamp =
                chrono::Utc::now() - chrono::Duration::days(1) + chrono::Duration::seconds(ordinal);
            runtime.publish(event).await.unwrap();
        }
        // Recent Runtime noise must not evict an old but still newest
        // Dialogue tail. The initial page is defined by message count and
        // immutable Event sequence, not by wall-clock date or arbitrary
        // Event count.
        for ordinal in 1..=8 {
            runtime
                .publish(Event::new(
                    format!("dialogue-page-runtime-{ordinal}"),
                    "Dialogue-Pagination-Test".to_string(),
                    "test".to_string(),
                    "runtime/internal_signal".to_string(),
                    serde_json::Map::from_iter([
                        ("context_id".to_string(), json!("context-test")),
                        ("session_id".to_string(), json!("dialogue-page-session")),
                    ]),
                ))
                .await
                .unwrap();
        }

        let latest = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("dialogue-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                lane: None,
                head_only: false,
                principal_id: None,
                after_sequence: None,
                before_sequence: None,
                root_turn_id: None,
                attempt_id: None,
                conversation_only: true,
                limit: Some(2),
            }),
        )
        .await
        .into_response();
        assert_eq!(latest.status(), StatusCode::OK);
        let body = axum::body::to_bytes(latest.into_body(), usize::MAX)
            .await
            .unwrap();
        let latest: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            latest["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|event| event["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["dialogue-page-4", "dialogue-page-5"]
        );
        let cursor = latest["next_before_sequence"].as_u64().unwrap();

        let older = handle_get_session_events(
            State(state),
            Path("dialogue-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                lane: None,
                head_only: false,
                principal_id: None,
                after_sequence: None,
                before_sequence: Some(cursor),
                root_turn_id: None,
                attempt_id: None,
                conversation_only: true,
                limit: Some(2),
            }),
        )
        .await
        .into_response();
        assert_eq!(older.status(), StatusCode::OK);
        let body = axum::body::to_bytes(older.into_body(), usize::MAX)
            .await
            .unwrap();
        let older: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            older["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|event| event["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["dialogue-page-2", "dialogue-page-3"]
        );
    }

    #[tokio::test]
    async fn session_timeline_http_pages_by_first_visible_time_and_validates_cursor() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "timeline-http-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Timeline Pagination".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        for ordinal in 1..=3 {
            let id = format!("timeline-http-input-{ordinal}");
            let mut event = Event::new(
                id.clone(),
                "Timeline-Test".to_string(),
                "session_message".to_string(),
                "chat/user_message".to_string(),
                serde_json::Map::from_iter([
                    (
                        "context_id".to_string(),
                        json!(runtime.identity().context_id),
                    ),
                    ("session_id".to_string(), json!("timeline-http-session")),
                    ("root_turn_id".to_string(), json!(id)),
                    (
                        "client_message_id".to_string(),
                        json!(format!("client-{ordinal}")),
                    ),
                    ("text".to_string(), json!(format!("message {ordinal}"))),
                ]),
            );
            event.timestamp = chrono::Utc::now() - chrono::Duration::minutes(5)
                + chrono::Duration::seconds(ordinal);
            runtime.publish(event).await.unwrap();
        }
        let latest = handle_get_session_timeline(
            State(Arc::clone(&state)),
            Path("timeline-http-session".to_string()),
            HeaderMap::new(),
            Query(SessionTimelineHttpQuery {
                limit: Some(2),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(latest.status(), StatusCode::OK);
        let body = axum::body::to_bytes(latest.into_body(), usize::MAX)
            .await
            .unwrap();
        let latest: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(latest["entries"].as_array().unwrap().len(), 2);
        assert_eq!(latest["entries"][0]["entry_id"], "client-2");
        assert_eq!(latest["entries"][1]["entry_id"], "client-3");
        assert_eq!(
            latest["entries"][1]["input_event"]["id"],
            "timeline-http-input-3"
        );
        let exact = handle_get_session_timeline_entry(
            State(Arc::clone(&state)),
            Path(("timeline-http-session".into(), "client-3".into())),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(exact.status(), StatusCode::OK);
        let body = axum::body::to_bytes(exact.into_body(), usize::MAX)
            .await
            .unwrap();
        let exact: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(exact["entry"], latest["entries"][1]);
        let source = handle_session_turn_source(
            State(Arc::clone(&state)),
            Path((
                "timeline-http-session".into(),
                "timeline-http-input-3".into(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(source.status(), StatusCode::OK);
        let body = axum::body::to_bytes(source.into_body(), usize::MAX)
            .await
            .unwrap();
        let source: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(source["input_event"], exact["entry"]["input_event"]);
        let missing = handle_get_session_timeline_entry(
            State(Arc::clone(&state)),
            Path(("timeline-http-session".into(), "missing".into())),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        let older = handle_get_session_timeline(
            State(Arc::clone(&state)),
            Path("timeline-http-session".to_string()),
            HeaderMap::new(),
            Query(SessionTimelineHttpQuery {
                before_time_micros: latest["next_before"]["visible_at_micros"].as_i64(),
                before_entry_id: latest["next_before"]["entry_id"]
                    .as_str()
                    .map(str::to_string),
                limit: Some(2),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(older.status(), StatusCode::OK);
        let body = axum::body::to_bytes(older.into_body(), usize::MAX)
            .await
            .unwrap();
        let older: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(older["entries"].as_array().unwrap().len(), 1);
        assert_eq!(older["entries"][0]["entry_id"], "client-1");
        assert!(older["next_before"].is_null());
        runtime
            .publish(Event::new(
                "timeline-http-recovery-metadata".into(),
                "Runtime-ProviderRecovery".into(),
                "tool_output".into(),
                "runtime/provider_recovered".into(),
                serde_json::from_value(json!({"context_id":runtime.identity().context_id,
                "session_id":"timeline-http-session","root_turn_id":"timeline-http-input-3",
                "runtime_force_evaluation":true,"dependency_id":"provider",
                "recovery_event_id":"recovery"}))
                .unwrap(),
            ))
            .await
            .unwrap();
        let text_page = handle_get_session_timeline(
            State(Arc::clone(&state)),
            Path("timeline-http-session".into()),
            HeaderMap::new(),
            Query(SessionTimelineHttpQuery {
                text_only: true,
                limit: Some(2),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(text_page.status(), StatusCode::OK);
        let body = axum::body::to_bytes(text_page.into_body(), usize::MAX)
            .await
            .unwrap();
        let text_page: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(text_page["text_only"], true);
        assert_eq!(text_page["entries"], latest["entries"]);
        assert_eq!(text_page["next_before"], latest["next_before"]);
        let metadata = handle_get_session_timeline_entry(
            State(Arc::clone(&state)),
            Path((
                "timeline-http-session".into(),
                "timeline-http-recovery-metadata".into(),
            )),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await;
        assert_eq!(metadata.status(), StatusCode::OK);
        let malformed = handle_get_session_timeline(
            State(state),
            Path("timeline-http-session".to_string()),
            HeaderMap::new(),
            Query(SessionTimelineHttpQuery {
                before_time_micros: Some(1),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn session_events_http_filters_one_root_without_scanning_other_dialogue() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "root-page-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Root-scoped Events".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        for (ordinal, root) in ["root-a", "root-b", "root-a"].iter().enumerate() {
            runtime
                .publish(Event::new(
                    format!("root-page-{ordinal}"),
                    "Root-Page-Test".to_string(),
                    "test".to_string(),
                    "chat/reply".to_string(),
                    serde_json::Map::from_iter([
                        (
                            "context_id".to_string(),
                            json!(runtime.identity().context_id),
                        ),
                        ("session_id".to_string(), json!("root-page-session")),
                        ("root_turn_id".to_string(), json!(root)),
                        (
                            "attempt_id".to_string(),
                            json!(format!("attempt-{ordinal}")),
                        ),
                        ("text".to_string(), json!(format!("reply {ordinal}"))),
                    ]),
                ))
                .await
                .unwrap();
        }
        let page = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("root-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                root_turn_id: Some("root-a".to_string()),
                conversation_only: true,
                limit: Some(2),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(page.status(), StatusCode::OK);
        let body = axum::body::to_bytes(page.into_body(), usize::MAX)
            .await
            .unwrap();
        let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            page["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|event| event["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["root-page-0", "root-page-2"]
        );
        let exact_attempt = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("root-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                root_turn_id: Some("root-a".to_string()),
                attempt_id: Some("attempt-0".to_string()),
                limit: Some(10),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(exact_attempt.status(), StatusCode::OK);
        let body = axum::body::to_bytes(exact_attempt.into_body(), usize::MAX)
            .await
            .unwrap();
        let exact_attempt: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(exact_attempt["events"].as_array().unwrap().len(), 1);
        assert_eq!(exact_attempt["events"][0]["id"], "root-page-0");
        let unscoped_attempt = handle_get_session_events(
            State(Arc::clone(&state)),
            Path("root-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                attempt_id: Some("attempt-0".to_string()),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(unscoped_attempt.status(), StatusCode::BAD_REQUEST);
        let rejected = handle_get_session_events(
            State(state),
            Path("root-page-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                root_turn_id: Some("x".repeat(513)),
                ..Default::default()
            }),
        )
        .await
        .into_response();
        assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn conversation_events_include_durable_tool_lifecycle_and_public_output() {
        let (_database, state, runtime) = test_state().await;
        runtime
            .ensure_session(NewSession {
                id: "dialogue-tool-lifecycle-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Dialogue Tool Lifecycle".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();

        for (id, event_type, topic, payload) in [
            (
                "dialogue-stream-publication",
                "runtime_control",
                "runtime/model_public_output",
                json!({
                    "context_id": "context-test",
                    "session_id": "dialogue-tool-lifecycle-session",
                    "attempt_id": "attempt-publication",
                    "thread_kind": "execution",
                    "text": "saved stream text",
                    "first_visible_at": "2026-10-17T00:00:00Z"
                }),
            ),
            (
                "dialogue-tool-selected",
                "assistant_call",
                "runtime/tool_calls_selected",
                json!({
                    "context_id": "context-test",
                    "session_id": "dialogue-tool-lifecycle-session",
                    "calls": [{
                        "id": "call-list-skills",
                        "name": "list_skills",
                        "arguments": "{}"
                    }]
                }),
            ),
            (
                "dialogue-tool-output",
                "tool_output",
                "chat/tool_output",
                json!({
                    "context_id": "context-test",
                    "session_id": "dialogue-tool-lifecycle-session",
                    "tool_call_id": "call-list-skills",
                    "tool_name": "list_skills",
                    "tool_status": "success",
                    "text": "agent-reach"
                }),
            ),
            (
                "dialogue-transfer-output",
                "tool_output",
                "runtime/artifact_transfer_completed",
                json!({
                    "context_id": "context-test",
                    "session_id": "dialogue-tool-lifecycle-session",
                    "tool_call_id": "call-transfer",
                    "tool_name": "transfer",
                    "tool_status": "success",
                    "text": "transfer completed"
                }),
            ),
            (
                "dialogue-internal-projection",
                "tool_output",
                "context/projected_observation",
                json!({
                    "context_id": "context-test",
                    "session_id": "dialogue-tool-lifecycle-session",
                    "tool_call_id": "internal-projection"
                }),
            ),
        ] {
            runtime
                .publish(Event::new(
                    id.to_string(),
                    "Dialogue-Tool-Lifecycle-Test".to_string(),
                    event_type.to_string(),
                    topic.to_string(),
                    payload.as_object().unwrap().clone(),
                ))
                .await
                .unwrap();
        }

        let response = handle_get_session_events(
            State(state),
            Path("dialogue-tool-lifecycle-session".to_string()),
            HeaderMap::new(),
            Query(EventQuery {
                lane: None,
                head_only: false,
                principal_id: None,
                after_sequence: None,
                before_sequence: None,
                root_turn_id: None,
                attempt_id: None,
                conversation_only: true,
                limit: Some(10),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|event| event["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![
                "dialogue-stream-publication",
                "dialogue-tool-selected",
                "dialogue-tool-output",
                "dialogue-transfer-output"
            ]
        );
    }

    #[tokio::test]
    async fn agent_and_independent_session_endpoints_preserve_lifecycle_semantics() {
        let (_database, state, runtime) = test_state().await;
        let create_agent = handle_create_agent(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateAgentRequest {
                id: Some("agent-fresh".to_string()),
                title: Some("Fresh Agent".to_string()),
                root_context_id: Some("context-fresh".to_string()),
                root_context_title: Some("Fresh Root".to_string()),
                initial_session_id: Some("session-fresh".to_string()),
                initial_session_title: Some("Fresh Session".to_string()),
            }),
        )
        .await
        .into_response();
        assert_eq!(create_agent.status(), StatusCode::CREATED);
        let fresh_agent = runtime.get_agent("agent-fresh").await.unwrap().unwrap();
        assert_eq!(fresh_agent.root_context_id, "context-fresh");
        assert!(runtime
            .list_context_sessions("context-fresh", true)
            .await
            .unwrap()
            .iter()
            .any(|session| session.id == "session-fresh"));
        let initially_unconfigured = handle_get_agent_provider_bindings(
            State(Arc::clone(&state)),
            Path("agent-fresh".to_string()),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(initially_unconfigured.status(), StatusCode::OK);
        let body = axum::body::to_bytes(initially_unconfigured.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["bindings"].as_array().unwrap().len(), 0);

        let account_id = "shared-test-account".to_string();
        let mut provider_catalog = runtime.provider_catalog_config().unwrap();
        provider_catalog.auth_accounts.insert(
            account_id.clone(),
            AuthAccountConfig {
                auth_adapter: "none".to_string(),
                ..AuthAccountConfig::default()
            },
        );
        runtime
            .replace_provider_catalog(provider_catalog)
            .await
            .unwrap();
        let associated = handle_bind_agent_provider_account(
            State(Arc::clone(&state)),
            Path(("agent-fresh".to_string(), account_id.clone())),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(associated.status(), StatusCode::OK);
        assert_eq!(
            runtime
                .agent_provider_bindings("agent-fresh")
                .await
                .unwrap()
                .bindings[0]
                .account_id,
            account_id
        );
        let removed = handle_unbind_agent_provider_account(
            State(Arc::clone(&state)),
            Path(("agent-fresh".to_string(), account_id)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
        )
        .await
        .into_response();
        assert_eq!(removed.status(), StatusCode::OK);
        assert!(runtime
            .agent_provider_bindings("agent-fresh")
            .await
            .unwrap()
            .bindings
            .is_empty());

        let shared = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("source-session".to_string()),
                agent_id: Some("agent-test".to_string()),
                parent_session_id: None,
                title: Some("Source".to_string()),
                mount: Some(ContextMountRequest::ExistingContext {
                    context_id: "context-test".to_string(),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(shared.status(), StatusCode::CREATED);

        let independent = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("session-independent".to_string()),
                agent_id: None,
                parent_session_id: None,
                title: Some("Independent".to_string()),
                mount: Some(ContextMountRequest::NewContextFromMind {
                    source_context_id: "context-test".to_string(),
                    source_version: Some(0),
                    context_id: Some("context-independent".to_string()),
                    context_title: Some("Inherited Mind".to_string()),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(independent.status(), StatusCode::CREATED);
        let target = runtime
            .get_context("context-independent")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(target.seed_context_id.as_deref(), Some("context-test"));
        assert_eq!(target.seed_context_version, Some(0));
        let target_sessions = runtime
            .list_context_sessions("context-independent", true)
            .await
            .unwrap();
        assert_eq!(target_sessions.len(), 1);
        assert_eq!(target_sessions[0].id, "session-independent");

        let mismatched_mount = handle_create_session(
            State(Arc::clone(&state)),
            HeaderMap::new(),
            Query(AuthQuery::default()),
            Json(CreateSessionRequest {
                initial_evaluation: None,
                id: Some("wrong-agent-session".to_string()),
                agent_id: Some("agent-fresh".to_string()),
                parent_session_id: None,
                title: None,
                mount: Some(ContextMountRequest::ExistingContext {
                    context_id: "context-test".to_string(),
                }),
                context_sharing: None,
            }),
        )
        .await
        .into_response();
        assert_eq!(mismatched_mount.status(), StatusCode::CONFLICT);
    }

    #[test]
    fn clean_slate_admin_namespace_and_query_token_invariants_hold() {
        let web_src = include_str!("web.rs");
        let io_src = include_str!("web_session_io.rs");
        let traj_src = include_str!("web_trajectories.rs");
        let lanes_src = include_str!("web_session_lanes.rs");

        // 1. Zero structs declare a bare `token` or `query_token` field, zero Query structs
        //    declare any `*token*` field, and zero handlers/helpers take `query_token`.
        let mut checked_query_structs = 0usize;
        for (name, src) in [
            ("web.rs", web_src),
            ("web_session_io.rs", io_src),
            ("web_trajectories.rs", traj_src),
            ("web_session_lanes.rs", lanes_src),
        ] {
            let prod_part = src.split("\n#[cfg(test)]").next().unwrap_or(src);
            assert!(
                !prod_part.contains("query_token"),
                "{name} still references legacy `query_token` parameter or field"
            );
            assert!(
                !prod_part.contains("AgentRom") && !prod_part.contains("agent_rom"),
                "{name} still references legacy AgentRom/agent_rom symbol"
            );

            let mut extracted_query_types = std::collections::BTreeSet::new();
            for chunk in prod_part.split("Query<").skip(1) {
                if let Some(ty) = chunk
                    .split('>')
                    .next()
                    .and_then(|raw| raw.trim().rsplit("::").next())
                {
                    extracted_query_types.insert(ty.trim().to_string());
                }
            }

            for chunk in prod_part.split("struct ").skip(1) {
                let struct_name = chunk
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .next()
                    .unwrap_or("");
                if struct_name.is_empty() {
                    continue;
                }
                let Some(after_open) = chunk.split('{').nth(1) else {
                    continue;
                };
                let Some(body) = after_open.split('}').next() else {
                    continue;
                };
                let is_query_struct =
                    struct_name.ends_with("Query") || extracted_query_types.contains(struct_name);
                if is_query_struct {
                    checked_query_structs += 1;
                }
                for raw_line in body.lines() {
                    let line = raw_line.split("//").next().unwrap_or("").trim();
                    if line.is_empty() || line.starts_with('#') {
                        continue;
                    }
                    let Some((lhs, _rhs)) = line.split_once(':') else {
                        continue;
                    };
                    let field_name = lhs.split_whitespace().last().unwrap_or("").trim();
                    assert!(
                        field_name != "token" && field_name != "query_token",
                        "{name} struct `{struct_name}` still declares forbidden field `{field_name}`"
                    );
                    if is_query_struct {
                        assert!(
                            !field_name.to_ascii_lowercase().contains("token"),
                            "{name} Query struct `{struct_name}` declares URL token field `{field_name}`"
                        );
                    }
                }
            }
        }
        assert!(
            checked_query_structs >= 20,
            "expected to inspect at least 20 Query structs, inspected {checked_query_structs}"
        );

        // 2. Every handler gated at entry by `if !is_operator_authorized(` (in web.rs or web_trajectories.rs)
        // must only be mounted under `/api/admin/*` (or `/metrics`).
        let mut operator_only_handlers = std::collections::BTreeSet::new();
        for src in [web_src, traj_src] {
            let prod_part = src.split("\n#[cfg(test)]").next().unwrap_or(src);
            for chunk in prod_part.split("async fn ") {
                let Some(fn_name) = chunk
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .next()
                    .filter(|n| n.starts_with("handle_"))
                else {
                    continue;
                };
                let body = chunk.split('{').nth(1).unwrap_or("");
                let head: String = body.lines().take(12).collect::<Vec<_>>().join("\n");
                if head.contains("if !is_operator_authorized(") {
                    operator_only_handlers.insert(fn_name.to_string());
                }
            }
        }
        assert!(
            operator_only_handlers.len() >= 40,
            "expected at least 40 operator-only handlers, found {}",
            operator_only_handlers.len()
        );

        let router_section = web_src
            .split("let app = Router::new()")
            .nth(1)
            .and_then(|s| s.split(".fallback(").next())
            .expect("Router::new() section");
        let custom_section = web_src
            .split("fn custom_operator_routes()")
            .nth(1)
            .and_then(|s| s.split("\nfn ").next())
            .expect("custom_operator_routes section");
        let combined_routes = format!("{router_section}\n{custom_section}");
        for segment in combined_routes.split(".route(").skip(1) {
            let Some(first_quote) = segment.find('"') else {
                continue;
            };
            let rest = &segment[first_quote + 1..];
            let Some(end_quote) = rest.find('"') else {
                continue;
            };
            let path = &rest[..end_quote];
            let call_part = rest[end_quote + 1..]
                .split(".layer(")
                .next()
                .unwrap_or(&rest[end_quote + 1..]);
            for handler in &operator_only_handlers {
                let needle_plain = format!("({handler})");
                let needle_mod = format!("::{handler})");
                if call_part.contains(&needle_plain) || call_part.contains(&needle_mod) {
                    assert!(
                        path == "/metrics" || path.starts_with("/api/admin/"),
                        "operator-only handler `{handler}` mounted outside /api/admin/* at `{path}`"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn session_policy_split_context_merge_and_turn_cancel_routes_behave_cleanly() {
        let temp = tempfile::TempDir::new().unwrap();
        let (_state, runtime) =
            test_state_at_with_workers(&temp.path().join("clean_slate_routes.sqlite"), true).await;
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let addr = format!("127.0.0.1:{port}");
        let base_url = format!("http://{addr}");
        let server = Server::new(
            runtime,
            ServerDefaults {
                agent_id: "agent-test".into(),
                context_id: "context-test".into(),
            },
        )
        .with_identity(ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "clean-slate-gw".into(),
            service_token_env: "MORPHZ_CLEAN_SLATE_GW_TEST".into(),
        });
        server
            .start_with_auth_tokens(
                &addr,
                Some("dash-secret-token".into()),
                Some("gw-secret-token".into()),
            )
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Create session via gateway principal (defaults to shared; supports atomic isolated creation)
        let create_resp = client
            .post(format!("{base_url}/api/sessions"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"id":"sess-clean","title":"Initial"}))
            .send()
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let create_json: serde_json::Value = create_resp.json().await.unwrap();
        assert_eq!(create_json["context_sharing"], "shared");

        let create_isolated_resp = client
            .post(format!("{base_url}/api/sessions"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({
                "id": "sess-isolated",
                "title": "Private Initial",
                "context_sharing": "isolated",
                "mount": {
                    "type": "existing_context",
                    "context_id": "context-test"
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_isolated_resp.status(), StatusCode::CREATED);
        let isolated_json: serde_json::Value = create_isolated_resp.json().await.unwrap();
        assert_eq!(isolated_json["context_sharing"], "isolated");

        let invalid_create_sharing = client
            .post(format!("{base_url}/api/sessions"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"id":"sess-bad-sharing","title":"Bad","context_sharing":"read_only"}))
            .send()
            .await
            .unwrap();
        assert!(matches!(
            invalid_create_sharing.status(),
            StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
        ));

        // 1. PATCH /api/sessions/:id rejects policy fields via deny_unknown_fields
        let bad_patch = client
            .patch(format!("{base_url}/api/sessions/sess-clean"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"permission_mode":"request_approval"}))
            .send()
            .await
            .unwrap();
        assert!(
            matches!(
                bad_patch.status(),
                StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
            ),
            "expected 400/422 for unknown field on PATCH /api/sessions/:id, got {}",
            bad_patch.status()
        );

        // 2. PATCH /api/sessions/:id/policy updates all public policy fields, rejects invalid enums,
        //    allows owning Principal & Operator on `context_sharing`, and forbids non-owning Principals.
        for mode in ["request_approval", "auto_review", "full_access"] {
            let set_policy = client
                .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"permission_mode": mode}))
                .send()
                .await
                .unwrap();
            assert_eq!(set_policy.status(), StatusCode::OK);
            let set_json: serde_json::Value = set_policy.json().await.unwrap();
            assert_eq!(set_json["permission_mode"], mode);
        }

        let reject_custom = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"permission_mode":"custom"}))
            .send()
            .await
            .unwrap();
        assert_eq!(reject_custom.status(), StatusCode::BAD_REQUEST);

        for sandbox in ["workspace-write", "danger-full-access"] {
            let set_sbx = client
                .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"sandbox_mode": sandbox}))
                .send()
                .await
                .unwrap();
            assert_eq!(set_sbx.status(), StatusCode::OK);
            let sbx_json: serde_json::Value = set_sbx.json().await.unwrap();
            assert_eq!(sbx_json["sandbox_mode"], sandbox);
        }

        for invalid_sbx in ["read_only", "workspace_write", "full_access"] {
            let bad_sbx = client
                .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"sandbox_mode": invalid_sbx}))
                .send()
                .await
                .unwrap();
            assert!(
                matches!(
                    bad_sbx.status(),
                    StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
                ),
                "expected 400/422 for invalid sandbox_mode `{invalid_sbx}`, got {}",
                bad_sbx.status()
            );
        }

        let inherit_policy = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"permission_mode":"inherit","default_target_id":"inherit"}))
            .send()
            .await
            .unwrap();
        assert_eq!(inherit_policy.status(), StatusCode::OK);
        let inherit_json: serde_json::Value = inherit_policy.json().await.unwrap();
        assert!(inherit_json["permission_mode"].is_null());
        assert!(inherit_json["default_target_id"].is_null());

        let foreign_sharing_forbidden = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "bob")
            .json(&json!({"context_sharing":"isolated"}))
            .send()
            .await
            .unwrap();
        assert_eq!(foreign_sharing_forbidden.status(), StatusCode::FORBIDDEN);

        for sharing in ["isolated", "shared"] {
            let owner_sharing_ok = client
                .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"context_sharing": sharing}))
                .send()
                .await
                .unwrap();
            assert_eq!(owner_sharing_ok.status(), StatusCode::OK);
            let sharing_json: serde_json::Value = owner_sharing_ok.json().await.unwrap();
            assert_eq!(sharing_json["context_sharing"], sharing);
        }

        let invalid_sharing = client
            .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
            .bearer_auth("dash-secret-token")
            .json(&json!({"context_sharing":"read_only"}))
            .send()
            .await
            .unwrap();
        assert!(matches!(
            invalid_sharing.status(),
            StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
        ));

        for sharing in ["isolated", "shared"] {
            let sharing_ok = client
                .patch(format!("{base_url}/api/sessions/sess-clean/policy"))
                .bearer_auth("dash-secret-token")
                .json(&json!({"context_sharing": sharing}))
                .send()
                .await
                .unwrap();
            assert_eq!(sharing_ok.status(), StatusCode::OK);
            let sharing_json: serde_json::Value = sharing_ok.json().await.unwrap();
            assert_eq!(sharing_json["context_sharing"], sharing);
        }

        // 3. GET /api/sessions/:id/context returns structured projection; /context/projection is 404;
        //    /api/admin/sessions/:id/context-encoding requires operator token.
        let ctx_resp = client
            .get(format!("{base_url}/api/sessions/sess-clean/context"))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(ctx_resp.status(), StatusCode::OK);
        let ctx_json: serde_json::Value = ctx_resp.json().await.unwrap();
        assert!(ctx_json["state"]["frames"].is_array());

        let old_proj = client
            .get(format!(
                "{base_url}/api/sessions/sess-clean/context/projection"
            ))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(old_proj.status(), StatusCode::NOT_FOUND);

        let enc_denied = client
            .get(format!(
                "{base_url}/api/admin/sessions/sess-clean/context-encoding"
            ))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(enc_denied.status(), StatusCode::UNAUTHORIZED);

        let enc_ok = client
            .get(format!(
                "{base_url}/api/admin/sessions/sess-clean/context-encoding"
            ))
            .bearer_auth("dash-secret-token")
            .send()
            .await
            .unwrap();
        assert_eq!(enc_ok.status(), StatusCode::OK);
        let enc_json: serde_json::Value = enc_ok.json().await.unwrap();
        let encoding = enc_json["encoding"].as_str().unwrap();
        assert!(
            encoding.contains("(isolated 1)"),
            "isolated session `sess-isolated` created in the same context must be excluded from `sess-clean` working set: {encoding}"
        );
        assert!(
            !encoding.contains("sess-isolated"),
            "isolated session `sess-isolated` must not leak into `sess-clean` working set projection"
        );

        // 4. POST /api/sessions/:id/turns/:root/thread is 405 Method Not Allowed, while /cancel routes to cancel handler (404 for nonexistent turn).
        let old_turn_post = client
            .post(format!(
                "{base_url}/api/sessions/sess-clean/turns/nonexistent-root/thread"
            ))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"expected_revision":1}))
            .send()
            .await
            .unwrap();
        assert_eq!(old_turn_post.status(), StatusCode::METHOD_NOT_ALLOWED);

        let new_turn_cancel = client
            .post(format!(
                "{base_url}/api/sessions/sess-clean/turns/nonexistent-root/cancel"
            ))
            .bearer_auth("gw-secret-token")
            .header("x-morphz-principal", "alice")
            .json(&json!({"expected_revision":1}))
            .send()
            .await
            .unwrap();
        assert_eq!(new_turn_cancel.status(), StatusCode::NOT_FOUND);

        server.shutdown(Duration::from_secs(1)).await;
    }

    #[tokio::test]
    async fn concurrent_session_title_patch_does_not_overwrite_isolated_policy() {
        let temp = tempfile::TempDir::new().unwrap();
        let (_state, runtime) =
            test_state_at_with_workers(&temp.path().join("concurrent_patch.sqlite"), true).await;
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let addr = format!("127.0.0.1:{port}");
        let base_url = format!("http://{addr}");
        let server = Server::new(
            runtime,
            ServerDefaults {
                agent_id: "agent-test".into(),
                context_id: "context-test".into(),
            },
        )
        .with_identity(ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "concurrent-gw".into(),
            service_token_env: "MORPHZ_CONCURRENT_GW_TEST".into(),
        });
        server
            .start_with_auth_tokens(
                &addr,
                Some("dash-secret-token".into()),
                Some("gw-secret-token".into()),
            )
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        for i in 0..10 {
            let sid = format!("sess-http-race-{i}");
            let create_resp = client
                .post(format!("{base_url}/api/sessions"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"id": sid, "title": format!("Initial-{i}")}))
                .send()
                .await
                .unwrap();
            assert_eq!(create_resp.status(), StatusCode::CREATED);

            let patch_policy_req = client
                .patch(format!("{base_url}/api/sessions/{sid}/policy"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"context_sharing": "isolated"}))
                .send();
            let patch_title_req = client
                .patch(format!("{base_url}/api/sessions/{sid}"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .json(&json!({"title": "Renamed concurrently"}))
                .send();
            let (policy_resp, title_resp) = tokio::join!(patch_policy_req, patch_title_req);
            assert_eq!(policy_resp.unwrap().status(), StatusCode::OK);
            assert_eq!(title_resp.unwrap().status(), StatusCode::OK);

            let get_resp = client
                .get(format!("{base_url}/api/sessions/{sid}"))
                .bearer_auth("gw-secret-token")
                .header("x-morphz-principal", "alice")
                .send()
                .await
                .unwrap();
            assert_eq!(get_resp.status(), StatusCode::OK);
            let session_json: serde_json::Value = get_resp.json().await.unwrap();
            assert_eq!(
                session_json["title"], "Renamed concurrently",
                "title must reflect concurrent PATCH /api/sessions/{sid}"
            );
            assert_eq!(
                session_json["context_sharing"], "isolated",
                "concurrent title update must not overwrite isolated policy on {sid}"
            );
        }

        server.shutdown(Duration::from_secs(1)).await;
    }

    #[tokio::test]
    async fn thread_inspection_records_http_accepts_numeric_limit_and_returns_jobs() {
        let temp = tempfile::TempDir::new().unwrap();
        let (_state, runtime) =
            test_state_at_with_workers(&temp.path().join("thread_inspection_http.sqlite"), false)
                .await;
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let addr = format!("127.0.0.1:{port}");
        let base_url = format!("http://{addr}");
        let server = Server::new(
            runtime.clone(),
            ServerDefaults {
                agent_id: "agent-test".into(),
                context_id: "context-test".into(),
            },
        )
        .with_identity(ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "inspection-http-test".into(),
            service_token_env: "MORPHZ_INSPECTION_HTTP_TEST".into(),
        });
        server
            .start_with_auth_tokens(
                &addr,
                Some("dash-secret-token".into()),
                Some("gw-secret-token".into()),
            )
            .await
            .unwrap();

        let store = SqliteStore::new(runtime.sqlite_database_path().unwrap())
            .await
            .unwrap();
        runtime
            .ensure_agent(crate::memory::NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Inspection HTTP Test Agent".to_string(),
                root_context_id: runtime.identity().context_id.clone(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(crate::memory::NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Inspection HTTP Test Context".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_session(NewSession {
                id: "inspection-http-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Inspection HTTP Test".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let thread = store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "inspection-http-thread".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "inspection-http-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                root_turn_id: "inspection-http-root".to_string(),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        let activation = crate::memory::ActivationStore::ensure_thread_activation(
            &store,
            crate::memory::NewThreadActivation {
                id: "inspection-http-activation".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "inspection-http-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                trigger_event_id: "inspection-http-trigger".to_string(),
                trigger_sequence: 1,
                trigger_kind: "synthetic".to_string(),
                parent_activation_id: None,
                root_turn_id: "inspection-http-root".to_string(),
            },
        )
        .await
        .unwrap();
        crate::memory::ExecutionJobStore::create_execution_job(
            &store,
            crate::memory::NewExecutionJob {
                id: "inspection-http-job".to_string(),
                activation_id: activation.id.clone(),
                thread_id: thread.id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "inspection-http-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                target_id: "target-default".to_string(),
                tool_call_id: "inspection-http-call".to_string(),
                tool_name: "read".to_string(),
                request: json!({"path": "/workspace/notes.md"}),
                retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
                requires_approval: false,
            },
        )
        .await
        .unwrap();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for query_suffix in ["kind=jobs&limit=32", "kind=jobs"] {
            let resp = client
                .get(format!(
                    "{base_url}/api/admin/contexts/{}/threads/{}/records?{query_suffix}",
                    thread.context_id, thread.id
                ))
                .bearer_auth("dash-secret-token")
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "records route must accept {query_suffix} instead of failing with Invalid request"
            );
            let payload: serde_json::Value = resp.json().await.unwrap();
            let jobs = payload["jobs"].as_array().unwrap();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0]["job"]["tool_name"], json!("read"));
            assert_eq!(jobs[0]["job"]["target_id"], json!("target-default"));
            assert_eq!(jobs[0]["job"]["status"], json!("queued"));
        }

        server.shutdown(Duration::from_secs(1)).await;
    }
}
