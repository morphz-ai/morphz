pub(in crate::web) use crate::approval::ApprovalDecision;
#[path = "web_session_io.rs"]
mod session_io_http;
#[path = "web_session_lanes.rs"]
mod session_lanes_http;
#[path = "web_trajectories.rs"]
mod trajectories_http;
pub(in crate::web) use crate::artifact::ArtifactTransferStageKind;
pub(in crate::web) use crate::config::{
    save_managed_inference_at, AuthAccountConfig, ModelProtocol, ModelRouteConfig,
    ProviderInstanceConfig, ProviderModelConfig, ServerIdentityConfig, ServerIdentityMode,
};
pub(in crate::web) use crate::event::Event;
pub(in crate::web) use crate::execution_target::EdgeArtifactDataDirection;
pub(in crate::web) use crate::identity::PrincipalAssertion;
pub(in crate::web) use crate::llm::ReasoningEffort;
pub(in crate::web) use crate::memory::{
    CapabilityLeaseRestriction, ContextUpdate, DelegationStatus, ExecutionTargetRegistration,
    ExecutionTargetStatus, NewAgent, NewCognitiveContext, NewSession, ObjectiveMutation,
    ObjectiveRecord, ObjectiveStatus, QueryFilter, ScheduleMutation, SessionMountKind,
    SessionStatus, SessionTimelineCursor, SessionUpdate, ThreadControlAction, ThreadMutation,
};
pub(in crate::web) use crate::orchestrator::context::{
    FrameRecallDirection, FrameRecallRequest, RecallSearchRequest,
};
pub(in crate::web) use crate::provider::auth::{
    oauth_callback_login_id, parse_authorization_response, submit_oauth_callback,
    OAuthLoginCompletion, OAuthLoginProgress,
};
pub(in crate::web) use crate::provider::control::ProviderAccountControlAction;
pub(in crate::web) use crate::runtime::{
    AcknowledgeAttentionCommand, ContextOverviewQuery, EventHistoryQuery, ModelUsageQuery,
    MorphzRuntime, RuntimeOverviewQuery, SchedulerQuery,
};
pub(in crate::web) use crate::sdk::{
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
pub(in crate::web) use axum::{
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
pub(in crate::web) use base64::Engine;
pub(in crate::web) use futures_util::StreamExt;
pub(in crate::web) use serde_json::{json, Value};
pub(in crate::web) use sha2::{Digest, Sha256};
pub(in crate::web) use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
pub(in crate::web) use std::net::SocketAddr;
pub(in crate::web) use std::path::PathBuf;
pub(in crate::web) use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
pub(in crate::web) use std::sync::Arc;
pub(in crate::web) use std::time::{Duration, Instant};
pub(in crate::web) use tokio::sync::{broadcast, watch, Mutex};
pub(in crate::web) use tower_http::{
    compression::CompressionLayer,
    cors::{AllowOrigin, CorsLayer},
};

mod admin;
mod auth;
mod computer;
mod coordination;
mod edge;
mod objectives;
mod providers;
mod recall;
mod sessions;
#[cfg(test)]
mod tests;
mod types;
mod ws;

pub(crate) use self::types::*;
pub(in crate::web) use self::{
    admin::*, auth::*, coordination::*, edge::*, objectives::*, providers::*, recall::*,
    sessions::*, ws::*,
};

const DASHBOARD_INDEX: &[u8] = include_bytes!("../../dashboard/dist/index.html");

const DASHBOARD_APP_JS: &[u8] = include_bytes!("../../dashboard/dist/assets/app.js");

const DASHBOARD_APP_CSS: &[u8] = include_bytes!("../../dashboard/dist/assets/app.css");

const DASHBOARD_FAVICON: &[u8] = include_bytes!("../../dashboard/dist/favicon.svg");

const DASHBOARD_ICONS: &[u8] = include_bytes!("../../dashboard/dist/icons.svg");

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
                // The durable copy of a model draft does not carry the
                // EventBus's in-memory stream projection. Never let an ID won
                // by the SQL tail suppress this process-local payload.
                if ev.topic == "runtime/model_stream" {
                    let _ = broadcast_tx_clone.send(ev);
                    continue;
                }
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
            .route(
                "/api/sessions/:session_id/browser-edge",
                post(handle_provision_browser_edge),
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
                "/api/edge/nodes/:node_id/jobs/wakeups",
                get(handle_browser_edge_wakeups),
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
                "/api/execution-jobs/:job_id/computer",
                post(computer::control),
            )
            .route(
                "/api/edge/nodes/:node_id/computer",
                get(computer::connect)
                    .post(computer::answer)
                    .layer(axum::extract::DefaultBodyLimit::max(3 * 1024 * 1024)),
            )
            .route(
                "/api/execution-jobs/:job_id/workspace-file",
                post(handle_execution_workspace_file),
            )
            .route(
                "/api/sessions/:session_id/target-file/read",
                post(handle_read_session_target_file),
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
                "/api/admin/contexts/:context_id/threads/:thread_id/cache-usage",
                get(handle_thread_cache_usage),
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
                "/api/principal/policy",
                get(handle_get_principal_policy).patch(handle_update_principal_policy),
            )
            .route(
                "/api/principal/capability-leases",
                get(handle_list_principal_capability_leases),
            )
            .route(
                "/api/principal/capability-leases/:lease_id",
                delete(handle_revoke_principal_capability_lease),
            )
            .route(
                "/api/principal/capability-leases/revoke",
                post(handle_revoke_principal_capability_leases),
            )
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
                get(handle_get_session_execution_targets).patch(handle_rename_session_target),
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
                "/api/sessions/:session_id/cognitive-versions",
                get(handle_list_cognitive_versions),
            )
            .route(
                "/api/sessions/:session_id/cognitive-versions/:event_id",
                get(handle_inspect_cognitive_version),
            )
            .route(
                "/api/sessions/:session_id/cognitive-rewind",
                post(handle_cognitive_rewind),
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
                "/api/admin/delegations/:delegation_id/sealed",
                get(handle_get_sealed_delegation),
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
            .fallback(handle_dashboard_fallback);
        #[cfg(feature = "remote-store")]
        let app = app.layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            scope_remote_reads,
        ));
        let app = app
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
async fn scope_remote_reads(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    if request.method() != axum::http::Method::GET
        || request.uri().path() == "/ws"
        || request.uri().path().ends_with("/stream")
    {
        return next.run(request).await;
    }
    let Some(remote) = state.runtime.store().as_remote_store() else {
        return next.run(request).await;
    };
    match remote
        .with_read_scope(async move { next.run(request).await })
        .await
    {
        Ok(response) => response,
        Err(error) => error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("remote runtime store validation failed: {error}"),
        ),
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
    if !is_direct_operator_authorized(&state, &headers) {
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
