mod multi_target_physical;
mod providers_and_admin;
mod routes_and_auth;
mod sessions_and_threads;
mod write_roots;

pub(super) use super::*;
pub(super) use crate::config::AppConfig;
pub(super) use crate::llm::{
    Client, Message, ModelRequestContext, ModelStreamEvent, ModelStreamSender, PromptTokenCount,
    ReasoningEffort, Response, ToolDefinition,
};
pub(super) use crate::memory::sqlite::SqliteStore;
pub(super) use crate::memory::{
    ProviderModelCatalogStore as _, ScheduleStore as _, ThreadStore as _,
};
pub(super) use crate::provider::auth::{
    AdapterLoginResult, AdapterLoginStart, AuthAdapter, AuthAdapterRegistry, OAuthCallbackMode,
    OAuthFlowKind, OAuthLoginProgress, OAuthTokenSet, RequestAuthorization,
};
pub(super) use crate::runtime::{RuntimeIdentity, RuntimeToolPolicy};
pub(super) use crate::secret_store::{SecretStore, SecretValueBackend};
pub(super) use crate::test_sqlite::TempSqliteDb;
pub(super) use chrono::{Duration as ChronoDuration, Utc};
pub(super) use serde_json::Value;
pub(super) use std::collections::BTreeMap;
pub(super) use std::sync::Mutex;

#[derive(Default)]
pub(super) struct WebTestSecretBackend {
    pub(super) values: Mutex<BTreeMap<String, String>>,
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

pub(super) struct WebTestOAuthAdapter {
    pub(super) id: &'static str,
    pub(super) flow: OAuthFlowKind,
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
pub(super) struct ReplyClient {
    pub(super) model: std::sync::RwLock<Option<String>>,
    pub(super) reasoning_effort: std::sync::RwLock<Option<ReasoningEffort>>,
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

pub(super) async fn test_state_at_with_workers(
    path: &std::path::Path,
    start_workers: bool,
) -> (Arc<AppState>, MorphzRuntime) {
    test_state_at_with_workers_and_auth(path, start_workers, None).await
}

pub(super) async fn test_state_at_with_workers_and_auth(
    path: &std::path::Path,
    start_workers: bool,
    auth_registry: Option<AuthAdapterRegistry>,
) -> (Arc<AppState>, MorphzRuntime) {
    test_state_at_with_workers_auth_and_secrets(path, start_workers, auth_registry, None).await
}

pub(super) async fn test_state_at_with_workers_auth_and_secrets(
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

pub(super) async fn test_state_at_with_config_auth_and_secrets(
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

pub(super) async fn test_state_at_with_config_client_auth_and_secrets(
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

pub(super) async fn test_state_at(path: &std::path::Path) -> (Arc<AppState>, MorphzRuntime) {
    test_state_at_with_workers(path, true).await
}

pub(super) async fn test_state() -> (TempSqliteDb, Arc<AppState>, MorphzRuntime) {
    let tmp = TempSqliteDb::new().unwrap();
    let path = tmp.path().to_path_buf();
    let (state, runtime) = test_state_at(&path).await;
    (tmp, state, runtime)
}

pub(super) async fn routed_completion_for_session(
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

pub(super) fn gateway_headers(principal_id: Option<&str>) -> HeaderMap {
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

pub(super) fn dashboard_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        "Bearer dashboard-secret".parse().unwrap(),
    );
    headers
}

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
