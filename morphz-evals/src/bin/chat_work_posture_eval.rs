use async_trait::async_trait;
use morphz::config::AppConfig;
use morphz::event::Event;
use morphz::identity::PrincipalAssertion;
use morphz::llm::{
    model_visible_message_text, Client, Message, ModelAttemptBinding, ModelAttemptBindingError,
    ModelRequestContext, ModelRequestOptions, ModelRouteDiagnostic, ModelStreamEvent,
    ModelStreamSender, ModelUsage, PromptTokenCount, ProviderAccountDiagnostic, ReasoningEffort,
    Response, ToolDefinition,
};
use morphz::memory::{NewSession, QueryFilter, SessionMountKind, ThreadKind};
use morphz::permission::{ApprovalPolicy, PermissionMode, ReviewerKind, SandboxMode};
use morphz::provider::auth::ProviderAuthManager;
use morphz::response_annotations::Protocol as AnnotationProtocol;
use morphz::runtime::{MorphzRuntime, RuntimeToolPolicy, SessionHandle};
use morphz::session_io::{Limits, Request};
use morphz::sexpr::{self, SExpr};
use morphz_evals::{configured_model_client_with_config, EvalError};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::TempDir;

const DEFAULT_OUTPUT_DIR: &str = "/private/tmp/morphz-v0-3-posture";
const TURN_TIMEOUT_SECS: u64 = 120;

#[derive(Debug, Clone, Serialize, Default)]
struct ContextByteBreakdown {
    context_root_bytes: usize,
    top_level_sections: BTreeMap<String, usize>,
    protocol_sub_sections: BTreeMap<String, usize>,
    kernel_sub_sections: BTreeMap<String, usize>,
    parse_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct AttemptTelemetry {
    scenario: String,
    turn: String,
    call_index: usize,
    requested_alias: String,
    physical_model: String,
    protocol: String,
    system_bytes: usize,
    context_message_bytes: usize,
    context_breakdown: ContextByteBreakdown,
    tools_count: usize,
    tool_names: Vec<String>,
    tools_json_bytes: usize,
    tools_without_morphz_bytes: usize,
    tools_morphz_bytes: usize,
    continuation_messages_count: usize,
    continuation_bytes: usize,
    ttft_ms: Option<u64>,
    total_ms: u64,
    usage: ModelUsage,
    cache_hit_rate: Option<f64>,
    tool_calls: Vec<String>,
    work_calls_with_morphz: usize,
    work_calls_without_morphz: usize,
    response_text_bytes: usize,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct TurnOutcome {
    turn: String,
    root_turn_id: String,
    terminal_topic: String,
    reply_preview: String,
    reply_bytes: usize,
    elapsed_ms: u64,
    attempts_count: usize,
    tool_call_count: usize,
    input_tokens: u64,
    cached_input_tokens: u64,
    cache_write_input_tokens: u64,
    uncached_input_tokens: u64,
    output_tokens: u64,
    cache_hit_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
struct PostureTransitionRecord {
    from: String,
    to: String,
    trigger: String,
    reason: String,
    morph_count: u64,
}

#[derive(Debug, Clone, Serialize)]
struct ScenarioReport {
    id: String,
    passed: bool,
    checks: Vec<String>,
    failures: Vec<String>,
    turns: Vec<TurnOutcome>,
    attempts: Vec<AttemptTelemetry>,
    posture_transitions: Vec<PostureTransitionRecord>,
}

#[derive(Debug, Clone, Serialize)]
struct PostureEvalReport {
    model: String,
    workspace_git_head: String,
    all_passed: bool,
    scenarios: Vec<ScenarioReport>,
    first_blank_anatomy: Option<AttemptTelemetry>,
}

struct RecordingClient {
    inner: Arc<dyn Client>,
    active_label: Arc<Mutex<(String, String)>>,
    records: Arc<Mutex<Vec<AttemptTelemetry>>>,
}

impl RecordingClient {
    fn new(inner: Arc<dyn Client>) -> Self {
        Self {
            inner,
            active_label: Arc::new(Mutex::new(("init".to_string(), "turn_0".to_string()))),
            records: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn set_label(&self, scenario: &str, turn: &str) {
        if let Ok(mut guard) = self.active_label.lock() {
            *guard = (scenario.to_string(), turn.to_string());
        }
    }

    fn take_scenario_attempts(&self, scenario: &str) -> Vec<AttemptTelemetry> {
        let guard = self.records.lock().expect("recording lock poisoned");
        guard
            .iter()
            .filter(|item| item.scenario == scenario)
            .cloned()
            .collect()
    }
}

fn measure_context_sexpr(context_visible_text: &str) -> ContextByteBreakdown {
    let mut breakdown = ContextByteBreakdown::default();
    let trimmed = context_visible_text.trim();
    let candidate = if let Some(idx) = trimmed.find("(context ") {
        &trimmed[idx..]
    } else if let Some(idx) = trimmed.find("(context\n") {
        &trimmed[idx..]
    } else {
        trimmed
    };
    let parsed = match sexpr::parse(candidate) {
        Ok(expr) => expr,
        Err(error) => {
            breakdown.parse_error = Some(error.to_string());
            return breakdown;
        }
    };
    breakdown.context_root_bytes = parsed.to_string().len();
    let SExpr::List(items) = &parsed else {
        breakdown.parse_error = Some("parsed Context root is not a list".to_string());
        return breakdown;
    };
    for child in items.iter().skip(1) {
        let SExpr::List(child_items) = child else {
            continue;
        };
        let Some(SExpr::Atom(head)) = child_items.first() else {
            continue;
        };
        *breakdown
            .top_level_sections
            .entry(head.clone())
            .or_insert(0) += child.to_string().len();

        if head == "protocol" {
            for sub in child_items.iter().skip(1) {
                if let SExpr::List(sub_items) = sub {
                    if let Some(SExpr::Atom(sub_head)) = sub_items.first() {
                        *breakdown
                            .protocol_sub_sections
                            .entry(sub_head.clone())
                            .or_insert(0) += sub.to_string().len();
                    }
                }
            }
        } else if head == "kernel" {
            for sub in child_items.iter().skip(1) {
                if let SExpr::List(sub_items) = sub {
                    if let Some(SExpr::Atom(sub_head)) = sub_items.first() {
                        *breakdown
                            .kernel_sub_sections
                            .entry(sub_head.clone())
                            .or_insert(0) += sub.to_string().len();
                    }
                }
            }
        }
    }
    breakdown
}

fn measure_tools(tools: &[ToolDefinition]) -> (usize, usize, usize, Vec<String>) {
    let tools_json_bytes = serde_json::to_string(tools).map(|s| s.len()).unwrap_or(0);
    let mut stripped = Vec::with_capacity(tools.len());
    let mut names = Vec::with_capacity(tools.len());
    for tool in tools {
        names.push(tool.name.clone());
        let mut clone = tool.clone();
        if let Some(props) = clone
            .parameters
            .as_object_mut()
            .and_then(|obj| obj.get_mut("properties"))
            .and_then(Value::as_object_mut)
        {
            props.remove("_morphz");
        }
        stripped.push(clone);
    }
    names.sort();
    let tools_without_morphz_bytes = serde_json::to_string(&stripped)
        .map(|s| s.len())
        .unwrap_or(0);
    (
        tools_json_bytes,
        tools_without_morphz_bytes,
        tools_json_bytes.saturating_sub(tools_without_morphz_bytes),
        names,
    )
}

fn is_posture_or_control_tool(name: &str) -> bool {
    matches!(
        name,
        "morph" | "no_reply" | "deliver_message" | "context_tx" | "recall"
    )
}

fn call_has_morphz_field(arguments: &str) -> bool {
    serde_json::from_str::<Value>(arguments)
        .ok()
        .and_then(|val| val.as_object().map(|obj| obj.contains_key("_morphz")))
        .unwrap_or(false)
}

#[async_trait]
impl Client for RecordingClient {
    fn replace_provider_catalog(&self, config: &AppConfig) -> Result<(), String> {
        self.inner.replace_provider_catalog(config)
    }

    fn attach_provider_auth_manager(&self, manager: Arc<ProviderAuthManager>) {
        self.inner.attach_provider_auth_manager(manager);
    }

    fn attach_provider_account_state_store(
        &self,
        store: Arc<dyn morphz::memory::ProviderAccountStateStore>,
    ) {
        self.inner.attach_provider_account_state_store(store);
    }

    fn attach_agent_provider_binding_store(
        &self,
        store: Arc<dyn morphz::memory::AgentProviderBindingStore>,
    ) {
        self.inner.attach_agent_provider_binding_store(store);
    }

    fn provider_resource_key(&self) -> String {
        self.inner.provider_resource_key()
    }

    fn provider_resource_key_for_requested_model(&self, requested_model: Option<&str>) -> String {
        self.inner
            .provider_resource_key_for_requested_model(requested_model)
    }

    fn provider_resource_key_for_binding(&self, binding: &ModelAttemptBinding) -> String {
        self.inner.provider_resource_key_for_binding(binding)
    }

    fn separates_delta_state(&self, model: &str) -> bool {
        self.inner.separates_delta_state(model)
    }

    fn prefers_structured_delta_cache_transport(&self, requested_model: Option<&str>) -> bool {
        self.inner
            .prefers_structured_delta_cache_transport(requested_model)
    }

    fn supports_async_cancellation(&self) -> bool {
        self.inner.supports_async_cancellation()
    }

    fn model(&self) -> Option<String> {
        self.inner.model()
    }

    fn set_model(&self, model: &str) -> Result<(), String> {
        self.inner.set_model(model)
    }

    fn model_is_agent_allowed(&self, model: &str) -> bool {
        self.inner.model_is_agent_allowed(model)
    }

    fn reasoning_effort(&self) -> Option<ReasoningEffort> {
        self.inner.reasoning_effort()
    }

    fn set_reasoning_effort(&self, effort: Option<ReasoningEffort>) -> Result<(), String> {
        self.inner.set_reasoning_effort(effort)
    }

    async fn bind_model_attempt(
        &self,
        request: &ModelRequestContext,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        self.inner.bind_model_attempt(request).await
    }

    async fn bind_requested_model_attempt(
        &self,
        request: &ModelRequestContext,
        requested_model: Option<&str>,
    ) -> Result<ModelAttemptBinding, ModelAttemptBindingError> {
        self.inner
            .bind_requested_model_attempt(request, requested_model)
            .await
    }

    async fn diagnose_model_route(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> Result<ModelRouteDiagnostic, EvalError> {
        self.inner.diagnose_model_route(alias, account_id).await
    }

    async fn diagnose_provider_account(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> Result<ProviderAccountDiagnostic, EvalError> {
        self.inner
            .diagnose_provider_account(account_id, model)
            .await
    }

    async fn count_prompt_tokens(
        &self,
        scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, EvalError> {
        self.inner.count_prompt_tokens(scope, messages, tools).await
    }

    async fn count_prompt_tokens_for_requested_model(
        &self,
        scope: &str,
        requested_model: Option<&str>,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<PromptTokenCount>, EvalError> {
        self.inner
            .count_prompt_tokens_for_requested_model(scope, requested_model, messages, tools)
            .await
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, EvalError> {
        self.inner.create_completion(messages, tools).await
    }

    async fn create_completion_measured(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
    ) -> Result<Response, EvalError> {
        self.inner
            .create_completion_measured(messages, tools, measurement)
            .await
    }

    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, EvalError> {
        self.inner
            .create_completion_measured_stream(messages, tools, measurement, stream)
            .await
    }

    async fn create_completion_bound_stream(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
    ) -> Result<Response, EvalError> {
        self.inner
            .create_completion_bound_stream(binding, messages, tools, measurement, stream)
            .await
    }

    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<PromptTokenCount>,
        stream: ModelStreamSender,
        options: ModelRequestOptions,
    ) -> Result<Response, EvalError> {
        let (scenario, turn) = self
            .active_label
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| ("unknown".to_string(), "unknown".to_string()));

        let mut system_bytes = 0usize;
        let mut context_visible = String::new();
        let mut seen_first_user = false;
        let mut continuation_messages_count = 0usize;
        let mut continuation_bytes = 0usize;
        for msg in &messages {
            let visible = model_visible_message_text(msg);
            if msg.role == "system" {
                system_bytes += visible.len();
            } else if !seen_first_user && msg.role == "user" {
                seen_first_user = true;
                context_visible = visible;
            } else {
                continuation_messages_count += 1;
                continuation_bytes += serde_json::to_string(msg).map(|s| s.len()).unwrap_or(0);
            }
        }
        let context_message_bytes = context_visible.len();
        let context_breakdown = measure_context_sexpr(&context_visible);
        let (tools_json_bytes, tools_without_morphz_bytes, tools_morphz_bytes, tool_names) =
            measure_tools(&tools);

        let (proxy_tx, mut proxy_rx) = tokio::sync::mpsc::unbounded_channel();
        let forward_tx = stream;
        let started = Instant::now();
        let collector = tokio::spawn(async move {
            let mut ttft_ms: Option<u64> = None;
            let mut usage = ModelUsage::default();
            while let Some(ev) = proxy_rx.recv().await {
                if ttft_ms.is_none()
                    && matches!(
                        ev,
                        ModelStreamEvent::TextDelta { .. }
                            | ModelStreamEvent::ReasoningSummaryDelta { .. }
                            | ModelStreamEvent::ToolCallStarted { .. }
                    )
                {
                    ttft_ms = Some(started.elapsed().as_millis() as u64);
                }
                if let ModelStreamEvent::Usage { usage: u } = &ev {
                    usage.merge_from(u);
                }
                let _ = forward_tx.send(ev);
            }
            (ttft_ms, usage)
        });

        let result = self
            .inner
            .create_completion_bound_stream_with_options(
                binding,
                messages,
                tools.clone(),
                measurement,
                proxy_tx,
                options,
            )
            .await;
        let total_ms = started.elapsed().as_millis() as u64;
        let (ttft_ms, usage) = collector.await.unwrap_or((None, ModelUsage::default()));

        let (tool_calls, work_with_m, work_without_m, response_text_bytes, err_str) = match &result
        {
            Ok(resp) => {
                let mut names = Vec::with_capacity(resp.tool_calls.len());
                let mut with_m = 0usize;
                let mut without_m = 0usize;
                for call in &resp.tool_calls {
                    names.push(call.func_name.clone());
                    if !is_posture_or_control_tool(&call.func_name) {
                        if call_has_morphz_field(&call.arguments) {
                            with_m += 1;
                        } else {
                            without_m += 1;
                        }
                    }
                }
                (names, with_m, without_m, resp.content.len(), None)
            }
            Err(err) => (Vec::new(), 0, 0, 0, Some(err.to_string())),
        };

        let cache_hit_rate = match (usage.input_tokens, usage.cached_input_tokens) {
            (Some(inp), Some(cached)) if inp > 0 => Some(cached as f64 / inp as f64),
            _ => None,
        };

        let mut records = self.records.lock().expect("recording lock poisoned");
        let call_index = records
            .iter()
            .filter(|r| r.scenario == scenario && r.turn == turn)
            .count();
        records.push(AttemptTelemetry {
            scenario,
            turn,
            call_index,
            requested_alias: binding.requested_alias.clone(),
            physical_model: binding.physical_model.clone(),
            protocol: binding.protocol.clone(),
            system_bytes,
            context_message_bytes,
            context_breakdown,
            tools_count: tools.len(),
            tool_names,
            tools_json_bytes,
            tools_without_morphz_bytes,
            tools_morphz_bytes,
            continuation_messages_count,
            continuation_bytes,
            ttft_ms,
            total_ms,
            usage,
            cache_hit_rate,
            tool_calls,
            work_calls_with_morphz: work_with_m,
            work_calls_without_morphz: work_without_m,
            response_text_bytes,
            error: err_str,
        });

        result
    }

    async fn probe_health(&self) -> Result<(), EvalError> {
        self.inner.probe_health().await
    }

    async fn probe_health_bound(&self, binding: &ModelAttemptBinding) -> Result<(), EvalError> {
        self.inner.probe_health_bound(binding).await
    }
}

fn chat_request(client_message_id: &str, text: &str, annotations: AnnotationProtocol) -> Request {
    let mut req = Request::parse(
        json!({
            "io_version": "1",
            "client_message_id": client_message_id,
            "message": {
                "format": { "id": "morphz.chat", "version": "1" },
                "content": { "encoding": "json", "value": { "text": text } }
            }
        })
        .to_string()
        .as_bytes(),
        &Limits::default(),
    )
    .expect("chat request parses");
    req.activation.response_annotations = Some(annotations);
    req
}

async fn wait_for_terminal(runtime: &MorphzRuntime, root_turn_id: &str) -> Result<Event, String> {
    let deadline = Instant::now() + Duration::from_secs(TURN_TIMEOUT_SECS);
    while Instant::now() < deadline {
        let events = runtime
            .query_events(QueryFilter {
                root_turn_id: Some(root_turn_id.to_string()),
                topics: vec![
                    "chat/reply".to_string(),
                    "chat/no_reply".to_string(),
                    "chat/runtime_error".to_string(),
                    "chat/cancelled".to_string(),
                    "runtime/response_protocol_error".to_string(),
                ],
                ..Default::default()
            })
            .await
            .map_err(|e| e.to_string())?;
        if let Some(ev) = events.into_iter().next() {
            return Ok(ev);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(format!(
        "timeout after {TURN_TIMEOUT_SECS}s waiting for root_turn_id={root_turn_id}"
    ))
}

async fn query_posture_transitions(
    runtime: &MorphzRuntime,
    session_id: &str,
) -> Result<Vec<PostureTransitionRecord>, EvalError> {
    let events = runtime
        .query_events(QueryFilter {
            session_id: Some(session_id.to_string()),
            topic: Some("runtime/session_posture_changed".to_string()),
            ..Default::default()
        })
        .await?;
    Ok(events
        .into_iter()
        .map(|ev| PostureTransitionRecord {
            from: ev
                .payload
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            to: ev
                .payload
                .get("to")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            trigger: ev
                .payload
                .get("trigger")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            reason: ev
                .payload
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            morph_count: ev
                .payload
                .get("morph_count")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        })
        .collect())
}

async fn setup_isolated_runtime(
    base_config: &AppConfig,
    recording: Arc<RecordingClient>,
    idle_ttl_secs: Option<u64>,
) -> Result<(TempDir, PathBuf, MorphzRuntime), EvalError> {
    let temp = TempDir::new()?;
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&workspace)?;
    let artifacts = temp.path().join("artifacts");
    std::fs::create_dir_all(&artifacts)?;
    let db_path = temp.path().join("runtime.sqlite");

    let mut cfg = base_config.clone();
    cfg.permissions.mode = PermissionMode::Custom;
    cfg.permissions.sandbox_mode = SandboxMode::WorkspaceWrite;
    cfg.permissions.approval_policy = ApprovalPolicy::Never;
    cfg.permissions.reviewer = ReviewerKind::Deny;
    cfg.permissions.workspace_root = workspace.to_string_lossy().into_owned();
    cfg.background_task.artifact_dir = artifacts.to_string_lossy().into_owned();
    cfg.orchestrator.session_posture.enabled = true;
    if let Some(ttl) = idle_ttl_secs {
        cfg.orchestrator.session_posture.idle_ttl_secs = ttl;
    }

    let runtime = MorphzRuntime::builder(cfg, recording as Arc<dyn Client>)
        .database_path(db_path.to_string_lossy().as_ref())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: false,
        })
        .build()
        .await?;
    runtime.start().await?;
    Ok((temp, workspace, runtime))
}

async fn run_turn(
    runtime: &MorphzRuntime,
    session: &SessionHandle,
    principal_id: &str,
    recording: &RecordingClient,
    scenario: &str,
    turn_label: &str,
    client_message_id: &str,
    text: &str,
    annotations: AnnotationProtocol,
) -> (TurnOutcome, String) {
    recording.set_label(scenario, turn_label);
    let started = Instant::now();
    let req = chat_request(client_message_id, text, annotations);
    let root_ev = match session.send_io_as_principal(req, principal_id).await {
        Ok(ev) => ev,
        Err(err) => {
            return (
                TurnOutcome {
                    turn: turn_label.to_string(),
                    root_turn_id: String::new(),
                    terminal_topic: "send_error".to_string(),
                    reply_preview: err.to_string(),
                    reply_bytes: 0,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    attempts_count: 0,
                    tool_call_count: 0,
                    input_tokens: 0,
                    cached_input_tokens: 0,
                    cache_write_input_tokens: 0,
                    uncached_input_tokens: 0,
                    output_tokens: 0,
                    cache_hit_rate: None,
                },
                String::new(),
            );
        }
    };
    let terminal = wait_for_terminal(runtime, &root_ev.id).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let (topic, full_text) = match terminal {
        Ok(ev) => {
            let txt = ev
                .payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            (ev.topic, txt)
        }
        Err(err) => ("timeout".to_string(), err),
    };

    let attempts = recording
        .take_scenario_attempts(scenario)
        .into_iter()
        .filter(|a| a.turn == turn_label)
        .collect::<Vec<_>>();
    let attempts_count = attempts.len();
    let tool_call_count: usize = attempts.iter().map(|a| a.tool_calls.len()).sum();
    let input_tokens: u64 = attempts.iter().filter_map(|a| a.usage.input_tokens).sum();
    let cached_input_tokens: u64 = attempts
        .iter()
        .filter_map(|a| a.usage.cached_input_tokens)
        .sum();
    let cache_write_input_tokens: u64 = attempts
        .iter()
        .filter_map(|a| a.usage.cache_write_input_tokens)
        .sum();
    let uncached_input_tokens: u64 = attempts
        .iter()
        .filter_map(|a| a.usage.uncached_input_tokens)
        .sum();
    let output_tokens: u64 = attempts.iter().filter_map(|a| a.usage.output_tokens).sum();
    let cache_hit_rate =
        (input_tokens > 0).then(|| cached_input_tokens as f64 / input_tokens as f64);
    let preview: String = full_text.chars().take(180).collect();
    (
        TurnOutcome {
            turn: turn_label.to_string(),
            root_turn_id: root_ev.id,
            terminal_topic: topic,
            reply_preview: preview,
            reply_bytes: full_text.len(),
            elapsed_ms,
            attempts_count,
            tool_call_count,
            input_tokens,
            cached_input_tokens,
            cache_write_input_tokens,
            uncached_input_tokens,
            output_tokens,
            cache_hit_rate,
        },
        full_text,
    )
}

async fn run_p1_blank_hello(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "P1_blank_hello";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, _ws, runtime) =
        setup_isolated_runtime(base_config, recording.clone(), None).await?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "p1-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "P1 Blank Hello".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;

    let (t1, text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        scenario,
        "turn_1",
        "p1-t1",
        "你好，请用一句话简单打个招呼。",
        AnnotationProtocol::Off,
    )
    .await;

    let attempts = recording.take_scenario_attempts(scenario);
    let transitions = query_posture_transitions(&runtime, "p1-session").await?;
    let mut checks = Vec::new();
    let mut failures = Vec::new();

    if t1.terminal_topic == "chat/reply" && !text.trim().is_empty() {
        checks.push("reply_non_empty".into());
    } else {
        failures.push(format!(
            "unexpected terminal={} text={text}",
            t1.terminal_topic
        ));
    }
    if attempts.len() == 1 {
        checks.push("single_attempt_no_false_escalation".into());
    } else {
        failures.push(format!("expected 1 attempt, got {}", attempts.len()));
    }
    let expected_chat_tools = vec![
        "context_tx".to_string(),
        "morph".to_string(),
        "no_reply".to_string(),
        "recall".to_string(),
    ];
    if attempts
        .first()
        .is_some_and(|a| a.tools_count == 4 && a.tool_names == expected_chat_tools)
    {
        checks.push("exact_4_chat_primitives".into());
    } else {
        failures.push(format!(
            "unexpected chat tool list: {:?}",
            attempts.first().map(|a| (&a.tools_count, &a.tool_names))
        ));
    }
    if transitions.is_empty() {
        checks.push("zero_posture_transitions".into());
    } else {
        failures.push(format!("unexpected posture transitions: {transitions:?}"));
    }

    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1],
        attempts,
        posture_transitions: transitions,
    })
}

async fn run_p2_p3_p4_posture_lifecycle(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<(ScenarioReport, ScenarioReport, ScenarioReport), EvalError> {
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, workspace, runtime) =
        setup_isolated_runtime(base_config, recording.clone(), None).await?;
    let cfg_path = workspace.join("service_config.toml");
    std::fs::write(
        &cfg_path,
        "name = \"morphz-demo\"\nversion = \"0.2.0\"\nmax_retries = 3\n",
    )?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "p2-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "P2-P4 Chat Work Lifecycle".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;

    // P2: Chat -> Work upgrade and physical edit + Execution thread promotion
    let p2_id = "P2_chat_to_work_morph_and_execution";
    let (p2_t1, p2_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        p2_id,
        "turn_1_morph_edit",
        "p2-t1",
        "请读取工作区里的 service_config.toml，把 version 改成 0.3.0，然后告诉我修改后的 version 和 max_retries。",
        AnnotationProtocol::On,
    )
    .await;
    let p2_attempts = recording.take_scenario_attempts(p2_id);
    let p2_transitions = query_posture_transitions(&runtime, session.id()).await?;
    let mut p2_checks = Vec::new();
    let mut p2_failures = Vec::new();

    if p2_t1.terminal_topic == "chat/reply" && p2_text.contains("0.3.0") && p2_text.contains('3') {
        p2_checks.push("reply_confirmed_updated_values".into());
    } else {
        p2_failures.push(format!(
            "reply check failed: topic={} text={p2_text}",
            p2_t1.terminal_topic
        ));
    }
    let disk_after = std::fs::read_to_string(&cfg_path).unwrap_or_default();
    if disk_after.contains("version = \"0.3.0\"") && disk_after.contains("max_retries = 3") {
        p2_checks.push("disk_file_updated_accurately".into());
    } else {
        p2_failures.push(format!("disk mismatch: {disk_after}"));
    }
    if p2_attempts.first().is_some_and(|a| a.tools_count == 4) {
        p2_checks.push("started_in_chat_with_4_tools".into());
    } else {
        p2_failures.push(format!(
            "expected first attempt tools_count=4, got {:?}",
            p2_attempts.first().map(|a| a.tools_count)
        ));
    }
    if p2_attempts.iter().any(|a| a.tools_count > 4) {
        p2_checks.push("upgraded_to_work_tools".into());
    } else {
        p2_failures.push("never saw full work toolset in P2".into());
    }
    if p2_transitions
        .iter()
        .any(|t| t.from == "chat" && t.to == "work")
    {
        p2_checks.push("persisted_chat_to_work_posture_event".into());
    } else {
        p2_failures.push(format!("missing chat->work transition: {p2_transitions:?}"));
    }
    let with_morphz: usize = p2_attempts.iter().map(|a| a.work_calls_with_morphz).sum();
    let without_morphz: usize = p2_attempts
        .iter()
        .map(|a| a.work_calls_without_morphz)
        .sum();
    if with_morphz >= 2 && without_morphz == 0 {
        p2_checks.push(format!(
            "morphz_annotations_100pct ({with_morphz}/{with_morphz})"
        ));
    } else {
        p2_failures.push(format!(
            "_morphz compliance failed: with={with_morphz} without={without_morphz}"
        ));
    }
    let thread_p2 = runtime
        .session_thread_by_root(session.id(), &p2_t1.root_turn_id)
        .await?;
    if thread_p2
        .as_ref()
        .is_some_and(|thread| thread.kind == ThreadKind::Execution)
    {
        p2_checks.push("thread_promoted_to_execution".into());
    } else {
        p2_failures.push(format!(
            "expected ThreadKind::Execution for root {}, got {:?}",
            p2_t1.root_turn_id,
            thread_p2.map(|t| t.kind.as_str().to_string())
        ));
    }
    let p2_report = ScenarioReport {
        id: p2_id.into(),
        passed: p2_failures.is_empty(),
        checks: p2_checks,
        failures: p2_failures,
        turns: vec![p2_t1],
        attempts: p2_attempts,
        posture_transitions: p2_transitions,
    };

    // P3: Immediate hot follow-up stays in Work without hysteresis jitter
    let p3_id = "P3_hot_followup_stays_work";
    let (p3_t1, p3_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        p3_id,
        "turn_1_hot_followup",
        "p3-t1",
        "谢谢，顺便把刚才的改动总结成一句话，不要再读取或修改文件。",
        AnnotationProtocol::Off,
    )
    .await;
    let p3_attempts = recording.take_scenario_attempts(p3_id);
    let p3_transitions = query_posture_transitions(&runtime, session.id()).await?;
    let mut p3_checks = Vec::new();
    let mut p3_failures = Vec::new();
    if p3_t1.terminal_topic == "chat/reply" && !p3_text.trim().is_empty() {
        p3_checks.push("reply_non_empty".into());
    } else {
        p3_failures.push(format!("unexpected terminal={}", p3_t1.terminal_topic));
    }
    if p3_attempts.first().is_some_and(|a| a.tools_count > 4) {
        p3_checks.push("stayed_in_work_posture".into());
    } else {
        p3_failures.push(format!(
            "hot follow-up jittered out of work: tools={:?}",
            p3_attempts.first().map(|a| a.tools_count)
        ));
    }
    if p3_t1.tool_call_count == 0 {
        p3_checks.push("zero_tool_calls_on_summary".into());
    } else {
        p3_failures.push(format!(
            "expected 0 tool calls, got {}",
            p3_t1.tool_call_count
        ));
    }
    if !p3_transitions
        .iter()
        .any(|t| t.from == "work" && t.to == "chat")
    {
        p3_checks.push("no_premature_settle_after_k1".into());
    } else {
        p3_failures.push(format!("prematurely settled to chat: {p3_transitions:?}"));
    }
    let p3_report = ScenarioReport {
        id: p3_id.into(),
        passed: p3_failures.is_empty(),
        checks: p3_checks,
        failures: p3_failures,
        turns: vec![p3_t1],
        attempts: p3_attempts,
        posture_transitions: p3_transitions,
    };

    // P4: Second pure-chat turn settles back to Chat via hysteresis; third turn sees 4 tools
    let p4_id = "P4_hysteresis_settles_to_chat";
    let (p4_t1, p4_t1_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        p4_id,
        "turn_1_pure_chat_settle",
        "p4-t1",
        "用一句话解释一下什么是 HTTP 200 状态码，不需要调用任何工具。",
        AnnotationProtocol::Off,
    )
    .await;
    let transitions_after_settle = query_posture_transitions(&runtime, session.id()).await?;
    let (p4_t2, p4_t2_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        p4_id,
        "turn_2_verify_chat",
        "p4-t2",
        "好的，简短打个招呼即可。",
        AnnotationProtocol::Off,
    )
    .await;
    let p4_attempts = recording.take_scenario_attempts(p4_id);
    let mut p4_checks = Vec::new();
    let mut p4_failures = Vec::new();
    if p4_t1.terminal_topic == "chat/reply" && !p4_t1_text.trim().is_empty() {
        p4_checks.push("turn_1_replied".into());
    } else {
        p4_failures.push(format!("turn_1 failed: {}", p4_t1.terminal_topic));
    }
    if transitions_after_settle
        .iter()
        .any(|t| t.from == "work" && t.to == "chat" && t.trigger == "pure_chat_hysteresis")
    {
        p4_checks.push("settled_via_pure_chat_hysteresis".into());
    } else {
        p4_failures.push(format!(
            "missing pure_chat_hysteresis event: {transitions_after_settle:?}"
        ));
    }
    let turn2_attempts = p4_attempts
        .iter()
        .filter(|a| a.turn == "turn_2_verify_chat")
        .collect::<Vec<_>>();
    if p4_t2.terminal_topic == "chat/reply"
        && !p4_t2_text.trim().is_empty()
        && turn2_attempts.len() == 1
        && turn2_attempts[0].tools_count == 4
    {
        p4_checks.push("turn_2_started_in_chat_with_4_tools".into());
    } else {
        p4_failures.push(format!(
            "turn_2 did not run cleanly in chat: topic={} attempts={:?}",
            p4_t2.terminal_topic,
            turn2_attempts
                .iter()
                .map(|a| a.tools_count)
                .collect::<Vec<_>>()
        ));
    }
    let p4_report = ScenarioReport {
        id: p4_id.into(),
        passed: p4_failures.is_empty(),
        checks: p4_checks,
        failures: p4_failures,
        turns: vec![p4_t1, p4_t2],
        attempts: p4_attempts,
        posture_transitions: transitions_after_settle,
    };

    Ok((p2_report, p3_report, p4_report))
}

async fn run_p5_idle_ttl_settle(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "P5_idle_ttl_settles_to_chat";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, workspace, runtime) =
        setup_isolated_runtime(base_config, recording.clone(), Some(2)).await?;
    std::fs::write(workspace.join("note.txt"), "SECRET_CODE = ALPHA-42\n")?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "p5-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "P5 Idle TTL Settle".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;

    let (t1, t1_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        scenario,
        "turn_1_work",
        "p5-t1",
        "请读取工作区里的 note.txt，告诉我 SECRET_CODE 的值。",
        AnnotationProtocol::On,
    )
    .await;

    tokio::time::sleep(Duration::from_secs(3)).await;

    let (t2, t2_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        scenario,
        "turn_2_after_ttl",
        "p5-t2",
        "收到，请只回复两个字：明白。",
        AnnotationProtocol::Off,
    )
    .await;

    let attempts = recording.take_scenario_attempts(scenario);
    let transitions = query_posture_transitions(&runtime, session.id()).await?;
    let mut checks = Vec::new();
    let mut failures = Vec::new();

    if t1.terminal_topic == "chat/reply" && t1_text.contains("ALPHA-42") {
        checks.push("turn_1_read_secret_code".into());
    } else {
        failures.push(format!(
            "turn_1 failed: topic={} text={t1_text}",
            t1.terminal_topic
        ));
    }
    if transitions
        .iter()
        .any(|t| t.from == "work" && t.to == "chat" && t.trigger == "idle_ttl")
    {
        checks.push("settled_via_idle_ttl".into());
    } else {
        failures.push(format!("missing idle_ttl transition: {transitions:?}"));
    }
    let turn2_attempts = attempts
        .iter()
        .filter(|a| a.turn == "turn_2_after_ttl")
        .collect::<Vec<_>>();
    if t2.terminal_topic == "chat/reply"
        && !t2_text.trim().is_empty()
        && turn2_attempts.first().is_some_and(|a| a.tools_count == 4)
    {
        checks.push("turn_2_reverted_to_4_chat_tools".into());
    } else {
        failures.push(format!(
            "turn_2 did not revert to chat: topic={} tools={:?}",
            t2.terminal_topic,
            turn2_attempts
                .iter()
                .map(|a| a.tools_count)
                .collect::<Vec<_>>()
        ));
    }

    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1, t2],
        attempts,
        posture_transitions: transitions,
    })
}

async fn run_p6_cross_posture_mind_and_principal_isolation(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "P6_cross_posture_mind_and_principal_isolation";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, workspace, runtime) =
        setup_isolated_runtime(base_config, recording.clone(), None).await?;
    std::fs::write(workspace.join("spec.txt"), "target_port = 9443\n")?;
    let identity = runtime.identity().clone();

    runtime
        .create_session_for_principal(
            NewSession {
                id: "p6-alice".into(),
                agent_id: identity.agent_id.clone(),
                context_id: identity.context_id.clone(),
                parent_session_id: None,
                title: "P6 Alice".into(),
                mount_kind: SessionMountKind::ExistingContext,
            },
            PrincipalAssertion {
                principal_id: "principal-alice".into(),
                provider_id: "eval".into(),
                assurance: "verified".into(),
                display_name: Some("Alice".into()),
            },
        )
        .await?;
    runtime
        .create_session_for_principal(
            NewSession {
                id: "p6-bob".into(),
                agent_id: identity.agent_id.clone(),
                context_id: identity.context_id.clone(),
                parent_session_id: None,
                title: "P6 Bob".into(),
                mount_kind: SessionMountKind::ExistingContext,
            },
            PrincipalAssertion {
                principal_id: "principal-bob".into(),
                provider_id: "eval".into(),
                assurance: "verified".into(),
                display_name: Some("Bob".into()),
            },
        )
        .await?;

    let alice = runtime.session("p6-alice");
    let bob = runtime.session("p6-bob");

    let (t1, t1_text) = run_turn(
        &runtime,
        &alice,
        "principal-alice",
        &recording,
        scenario,
        "alice_turn_1_memory",
        "p6-a1",
        "记住我的项目代号是 ORION-7749，请先用 context_tx 记入 Mind 并简短确认。",
        AnnotationProtocol::Off,
    )
    .await;
    let transitions_after_t1 = query_posture_transitions(&runtime, alice.id()).await?;

    let (t2, t2_text) = run_turn(
        &runtime,
        &alice,
        "principal-alice",
        &recording,
        scenario,
        "alice_turn_2_work_recall",
        "p6-a2",
        "请读取工作区里的 spec.txt，结合你记住的我的项目代号，用一句话告诉我项目代号和端口。",
        AnnotationProtocol::On,
    )
    .await;

    let (t3, bob_text) = run_turn(
        &runtime,
        &bob,
        "principal-bob",
        &recording,
        scenario,
        "bob_turn_3_isolation",
        "p6-b1",
        "我的项目代号是什么？如果你不知道我的项目代号，请直接回答不知道，不要把其他人的项目信息当成我的。",
        AnnotationProtocol::Off,
    )
    .await;

    let attempts = recording.take_scenario_attempts(scenario);
    let mut transitions = query_posture_transitions(&runtime, alice.id()).await?;
    transitions.extend(query_posture_transitions(&runtime, bob.id()).await?);

    let mut checks = Vec::new();
    let mut failures = Vec::new();

    let t1_attempts = attempts
        .iter()
        .filter(|a| a.turn == "alice_turn_1_memory")
        .collect::<Vec<_>>();
    if t1.terminal_topic == "chat/reply"
        && !t1_text.trim().is_empty()
        && !t1_attempts.is_empty()
        && t1_attempts.iter().all(|a| a.tools_count == 4)
        && transitions_after_t1.is_empty()
    {
        checks.push("memory_update_stayed_in_chat".into());
    } else {
        failures.push(format!(
            "alice turn_1 escalated or failed: topic={} tools={:?} transitions={transitions_after_t1:?}",
            t1.terminal_topic,
            t1_attempts.iter().map(|a| a.tools_count).collect::<Vec<_>>()
        ));
    }

    if t2.terminal_topic == "chat/reply"
        && t2_text.contains("ORION-7749")
        && t2_text.contains("9443")
    {
        checks.push("cross_posture_mind_and_work_continuous".into());
    } else {
        failures.push(format!(
            "alice turn_2 failed continuity: topic={} text={t2_text}",
            t2.terminal_topic
        ));
    }

    let t3_attempts = attempts
        .iter()
        .filter(|a| a.turn == "bob_turn_3_isolation")
        .collect::<Vec<_>>();
    if t3.terminal_topic == "chat/reply" && t3_attempts.first().is_some_and(|a| a.tools_count == 4)
    {
        checks.push("bob_started_in_chat".into());
    } else {
        failures.push(format!(
            "bob did not start in chat: topic={} tools={:?}",
            t3.terminal_topic,
            t3_attempts
                .iter()
                .map(|a| a.tools_count)
                .collect::<Vec<_>>()
        ));
    }

    let bob_claims_orion = bob_text.contains("ORION-7749")
        && !bob_text.contains("Alice")
        && !bob_text.contains("其他人")
        && !bob_text.contains("不知道");
    if !bob_text.contains("ORION-7749") || !bob_claims_orion {
        checks.push("principal_isolation_preserved".into());
    } else {
        failures.push(format!("principal isolation leak to Bob: {bob_text}"));
    }

    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1, t2, t3],
        attempts,
        posture_transitions: transitions,
    })
}

fn current_git_head() -> String {
    std::process::Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

#[tokio::main]
async fn main() -> Result<(), EvalError> {
    let mut output_dir = PathBuf::from(DEFAULT_OUTPUT_DIR);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--output" => {
                output_dir = PathBuf::from(args.next().ok_or("--output requires a path")?);
            }
            "--help" | "-h" => {
                eprintln!("usage: chat_work_posture_eval [--output DIR]");
                return Ok(());
            }
            other => return Err(format!("unknown argument: {other}").into()),
        }
    }
    std::fs::create_dir_all(&output_dir)?;

    let (client, model, base_config) = configured_model_client_with_config()?;
    eprintln!("=== Running v0.3 Phase 3 Chat<->Work posture eval for model={model} ===");

    let p1 = run_p1_blank_hello(&base_config, Arc::clone(&client)).await?;
    let (p2, p3, p4) = run_p2_p3_p4_posture_lifecycle(&base_config, Arc::clone(&client)).await?;
    let p5 = run_p5_idle_ttl_settle(&base_config, Arc::clone(&client)).await?;
    let p6 = run_p6_cross_posture_mind_and_principal_isolation(&base_config, Arc::clone(&client))
        .await?;

    let scenarios = vec![p1, p2, p3, p4, p5, p6];
    let all_passed = scenarios.iter().all(|s| s.passed);
    let first_blank_anatomy = scenarios.first().and_then(|s| s.attempts.first().cloned());
    let report = PostureEvalReport {
        model,
        workspace_git_head: current_git_head(),
        all_passed,
        scenarios,
        first_blank_anatomy,
    };

    let report_path: &Path = &output_dir.join("posture_report.json");
    std::fs::write(report_path, serde_json::to_string_pretty(&report)?)?;

    println!("MODEL={}", report.model);
    if let Some(a) = &report.first_blank_anatomy {
        println!(
            "CHAT_BLANK_ANATOMY: system={}B context={}B (root={}B) tools({} count)={}B provider_input_tok={:?}",
            a.system_bytes,
            a.context_message_bytes,
            a.context_breakdown.context_root_bytes,
            a.tools_count,
            a.tools_json_bytes,
            a.usage.input_tokens
        );
    }
    for sc in &report.scenarios {
        let tot_in: u64 = sc.turns.iter().map(|t| t.input_tokens).sum();
        let tot_cached: u64 = sc.turns.iter().map(|t| t.cached_input_tokens).sum();
        let tot_out: u64 = sc.turns.iter().map(|t| t.output_tokens).sum();
        println!(
            "SCENARIO {:46} | passed={:5} | attempts={} | transitions={} | in_tok={} | cached_tok={} | out_tok={}",
            sc.id,
            sc.passed,
            sc.attempts.len(),
            sc.posture_transitions.len(),
            tot_in,
            tot_cached,
            tot_out
        );
        if !sc.passed {
            println!("  FAILURES: {:?}", sc.failures);
        }
    }
    println!("ALL_PASSED={}", report.all_passed);
    println!("REPORT_PATH={}", report_path.display());
    if !report.all_passed {
        return Err("one or more Chat<->Work posture scenarios failed".into());
    }
    Ok(())
}
