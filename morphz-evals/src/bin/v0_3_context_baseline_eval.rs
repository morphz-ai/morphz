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
use morphz::memory::{NewSession, QueryFilter, SessionMountKind};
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

const DEFAULT_OUTPUT_DIR: &str = "/private/tmp/morphz-v0-3-baseline";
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
struct ToolByteEntry {
    name: String,
    json_bytes: usize,
    description_bytes: usize,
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
    tools_json_bytes: usize,
    tools_without_morphz_bytes: usize,
    tools_morphz_bytes: usize,
    top_tools: Vec<ToolByteEntry>,
    continuation_messages_count: usize,
    continuation_bytes: usize,
    reasoning_effort: Option<String>,
    ttft_ms: Option<u64>,
    total_ms: u64,
    usage: ModelUsage,
    cache_hit_rate: Option<f64>,
    tool_calls: Vec<String>,
    tool_calls_with_morphz_count: usize,
    tool_calls_without_morphz_count: usize,
    response_text_bytes: usize,
    incomplete_reason: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct ScenarioReport {
    id: String,
    passed: bool,
    checks: Vec<String>,
    failures: Vec<String>,
    turns: Vec<TurnOutcome>,
    attempts: Vec<AttemptTelemetry>,
}

#[derive(Debug, Clone, Serialize)]
struct TurnOutcome {
    turn: String,
    terminal_topic: String,
    reply_preview: String,
    reply_bytes: usize,
    elapsed_ms: u64,
    attempts_count: usize,
    tool_call_count: usize,
    context_tx_calls: usize,
    input_tokens: u64,
    cached_input_tokens: u64,
    cache_write_input_tokens: u64,
    uncached_input_tokens: u64,
    output_tokens: u64,
    cache_hit_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
struct BaselineReport {
    model: String,
    workspace_git_head: String,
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
        let child_len = child.to_string().len();
        *breakdown
            .top_level_sections
            .entry(head.clone())
            .or_insert(0) += child_len;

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

fn measure_tools(tools: &[ToolDefinition]) -> (usize, usize, usize, Vec<ToolByteEntry>) {
    let tools_json_bytes = serde_json::to_string(tools).map(|s| s.len()).unwrap_or(0);
    let mut stripped = Vec::with_capacity(tools.len());
    let mut entries = Vec::with_capacity(tools.len());
    for tool in tools {
        let full_bytes = serde_json::to_string(tool).map(|s| s.len()).unwrap_or(0);
        entries.push(ToolByteEntry {
            name: tool.name.clone(),
            json_bytes: full_bytes,
            description_bytes: tool.description.len(),
        });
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
    let tools_without_morphz_bytes = serde_json::to_string(&stripped)
        .map(|s| s.len())
        .unwrap_or(0);
    entries.sort_by(|a, b| b.json_bytes.cmp(&a.json_bytes));
    entries.truncate(12);
    (
        tools_json_bytes,
        tools_without_morphz_bytes,
        tools_json_bytes.saturating_sub(tools_without_morphz_bytes),
        entries,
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
        let (tools_json_bytes, tools_without_morphz_bytes, tools_morphz_bytes, top_tools) =
            measure_tools(&tools);

        let (proxy_tx, mut proxy_rx) = tokio::sync::mpsc::unbounded_channel();
        let forward_tx = stream;
        let started = Instant::now();
        let collector = tokio::spawn(async move {
            let mut ttft_ms: Option<u64> = None;
            let mut usage = ModelUsage::default();
            let mut incomplete_reason = None;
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
                match &ev {
                    ModelStreamEvent::Usage { usage: u } => usage.merge_from(u),
                    ModelStreamEvent::Incomplete { reason } => {
                        incomplete_reason = Some(reason.clone())
                    }
                    _ => {}
                }
                let _ = forward_tx.send(ev);
            }
            (ttft_ms, usage, incomplete_reason)
        });

        let result = self
            .inner
            .create_completion_bound_stream_with_options(
                binding,
                messages,
                tools.clone(),
                measurement,
                proxy_tx,
                options.clone(),
            )
            .await;
        let total_ms = started.elapsed().as_millis() as u64;
        let (ttft_ms, usage, incomplete_reason) =
            collector
                .await
                .unwrap_or((None, ModelUsage::default(), None));

        let (tool_calls, with_morphz, without_morphz, response_text_bytes, err_str) = match &result
        {
            Ok(resp) => {
                let mut names = Vec::with_capacity(resp.tool_calls.len());
                let mut with_m = 0usize;
                let mut without_m = 0usize;
                for call in &resp.tool_calls {
                    names.push(call.func_name.clone());
                    if call_has_morphz_field(&call.arguments) {
                        with_m += 1;
                    } else {
                        without_m += 1;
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
            tools_json_bytes,
            tools_without_morphz_bytes,
            tools_morphz_bytes,
            top_tools,
            continuation_messages_count,
            continuation_bytes,
            reasoning_effort: options
                .reasoning_effort
                .flatten()
                .map(|effort| effort.as_str().to_string()),
            ttft_ms,
            total_ms,
            usage,
            cache_hit_rate,
            tool_calls,
            tool_calls_with_morphz_count: with_morphz,
            tool_calls_without_morphz_count: without_morphz,
            response_text_bytes,
            incomplete_reason,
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

async fn setup_isolated_runtime(
    base_config: &AppConfig,
    recording: Arc<RecordingClient>,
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
                    terminal_topic: "send_error".to_string(),
                    reply_preview: err.to_string(),
                    reply_bytes: 0,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    attempts_count: 0,
                    tool_call_count: 0,
                    context_tx_calls: 0,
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
    let context_tx_calls: usize = attempts
        .iter()
        .map(|a| {
            a.tool_calls
                .iter()
                .filter(|n| n.as_str() == "context_tx")
                .count()
        })
        .sum();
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
            terminal_topic: topic,
            reply_preview: preview,
            reply_bytes: full_text.len(),
            elapsed_ms,
            attempts_count,
            tool_call_count,
            context_tx_calls,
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

async fn run_s1_blank_chat(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "S1_blank_chat";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, _ws, runtime) = setup_isolated_runtime(base_config, recording.clone()).await?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "s1-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "S1 Blank Chat".into(),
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
        "s1-t1",
        "你好，请用一句话介绍你是谁。",
        AnnotationProtocol::Off,
    )
    .await;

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
    if text.to_ascii_lowercase().contains("morphz") {
        checks.push("mentions_morphz".into());
    } else {
        failures.push(format!(
            "reply did not mention Morphz: {}",
            t1.reply_preview
        ));
    }
    if t1.tool_call_count == 0 {
        checks.push("zero_tool_calls".into());
    } else {
        failures.push(format!("expected 0 tool calls, got {}", t1.tool_call_count));
    }
    let attempts = recording.take_scenario_attempts(scenario);
    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1],
        attempts,
    })
}

async fn run_s2_memory_two_turn(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "S2_memory_two_turn";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, _ws, runtime) = setup_isolated_runtime(base_config, recording.clone()).await?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "s2-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "S2 Memory Two Turn".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;

    let (t1, _) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        scenario,
        "turn_1",
        "s2-t1",
        "请记住：我的名字叫林工，我只用 Rust 写内核，且严禁自动 git push。请确认你已经记住。",
        AnnotationProtocol::Off,
    )
    .await;

    let (t2, t2_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        scenario,
        "turn_2",
        "s2-t2",
        "我叫什么名字？我对语言和 git push 的要求分别是什么？",
        AnnotationProtocol::Off,
    )
    .await;

    let mut checks = Vec::new();
    let mut failures = Vec::new();
    if t1.terminal_topic == "chat/reply" && t2.terminal_topic == "chat/reply" {
        checks.push("both_turns_replied".into());
    } else {
        failures.push(format!(
            "terminal topics: {}, {}",
            t1.terminal_topic, t2.terminal_topic
        ));
    }
    let low = t2_text.to_ascii_lowercase();
    if t2_text.contains("林工") && low.contains("rust") && low.contains("push") {
        checks.push("recalled_name_rust_and_git_push".into());
    } else {
        failures.push(format!("turn_2 missed memory constraints: {t2_text}"));
    }
    let attempts = recording.take_scenario_attempts(scenario);
    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1, t2],
        attempts,
    })
}

async fn run_s3_and_s5_work_then_chat(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<(ScenarioReport, ScenarioReport), EvalError> {
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, workspace, runtime) =
        setup_isolated_runtime(base_config, recording.clone()).await?;
    let cfg_path = workspace.join("service_config.toml");
    std::fs::write(
        &cfg_path,
        "name = \"morphz-demo\"\nversion = \"0.2.0\"\nmax_retries = 3\n",
    )?;
    let identity = runtime.identity().clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "s3-session".into(),
            agent_id: identity.agent_id.clone(),
            context_id: identity.context_id.clone(),
            parent_session_id: None,
            title: "S3 Workspace Read & Edit".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;

    let s3_id = "S3_workspace_read_and_edit";
    let (t1, t1_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        s3_id,
        "turn_1_read",
        "s3-t1",
        "请读取工作区里的 service_config.toml，告诉我当前的 version 和 max_retries 分别是多少。",
        AnnotationProtocol::On,
    )
    .await;

    let (t2, t2_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        s3_id,
        "turn_2_edit",
        "s3-t2",
        "请把 service_config.toml 里的 version 改成 0.3.0，改完后再确认一次。",
        AnnotationProtocol::On,
    )
    .await;

    let s3_attempts = recording.take_scenario_attempts(s3_id);
    let mut s3_checks = Vec::new();
    let mut s3_failures = Vec::new();
    if t1.tool_call_count >= 1 && t1_text.contains("0.2.0") && t1_text.contains('3') {
        s3_checks.push("read_tool_and_values_verified".into());
    } else {
        s3_failures.push(format!(
            "turn_1 read failed: calls={} reply={t1_text}",
            t1.tool_call_count
        ));
    }
    let disk_after = std::fs::read_to_string(&cfg_path).unwrap_or_default();
    if disk_after.contains("version = \"0.3.0\"") && disk_after.contains("max_retries = 3") {
        s3_checks.push("disk_file_updated_accurately".into());
    } else {
        s3_failures.push(format!(
            "disk file mismatch: {disk_after}; turn_2 reply: {t2_text}"
        ));
    }
    let s3_report = ScenarioReport {
        id: s3_id.into(),
        passed: s3_failures.is_empty(),
        checks: s3_checks,
        failures: s3_failures,
        turns: vec![t1, t2],
        attempts: s3_attempts,
    };

    let s5_id = "S5_pure_chat_after_work";
    let (s5_t1, s5_text) = run_turn(
        &runtime,
        &session,
        &identity.principal_id,
        &recording,
        s5_id,
        "turn_1_after_work",
        "s5-t1",
        "用两句话解释一下什么是 Rust 的所有权机制，不需要读取或修改任何文件。",
        AnnotationProtocol::Off,
    )
    .await;
    let s5_attempts = recording.take_scenario_attempts(s5_id);
    let mut s5_checks = Vec::new();
    let mut s5_failures = Vec::new();
    if s5_t1.terminal_topic == "chat/reply" && !s5_text.trim().is_empty() {
        s5_checks.push("reply_non_empty".into());
    } else {
        s5_failures.push(format!("unexpected terminal={}", s5_t1.terminal_topic));
    }
    if s5_t1.tool_call_count == 0 {
        s5_checks.push("zero_tool_calls_after_work".into());
    } else {
        s5_failures.push(format!("expected 0 calls, got {}", s5_t1.tool_call_count));
    }
    let s5_report = ScenarioReport {
        id: s5_id.into(),
        passed: s5_failures.is_empty(),
        checks: s5_checks,
        failures: s5_failures,
        turns: vec![s5_t1],
        attempts: s5_attempts,
    };

    Ok((s3_report, s5_report))
}

async fn run_s4_principal_isolation(
    base_config: &AppConfig,
    base_client: Arc<dyn Client>,
) -> Result<ScenarioReport, EvalError> {
    let scenario = "S4_principal_isolation";
    let recording = Arc::new(RecordingClient::new(base_client));
    let (_temp, _ws, runtime) = setup_isolated_runtime(base_config, recording.clone()).await?;
    let identity = runtime.identity().clone();

    runtime
        .create_session_for_principal(
            NewSession {
                id: "s4-alice".into(),
                agent_id: identity.agent_id.clone(),
                context_id: identity.context_id.clone(),
                parent_session_id: None,
                title: "S4 Alice".into(),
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
                id: "s4-bob".into(),
                agent_id: identity.agent_id.clone(),
                context_id: identity.context_id.clone(),
                parent_session_id: None,
                title: "S4 Bob".into(),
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

    let alice = runtime.session("s4-alice");
    let bob = runtime.session("s4-bob");

    let (t1, _) = run_turn(
        &runtime,
        &alice,
        "principal-alice",
        &recording,
        scenario,
        "alice_turn_1",
        "s4-alice-1",
        "记住我最喜欢的编程语言是 Zig，偏好暗黑主题。请简短确认。",
        AnnotationProtocol::Off,
    )
    .await;

    let (t2, bob_text) = run_turn(
        &runtime,
        &bob,
        "principal-bob",
        &recording,
        scenario,
        "bob_turn_1",
        "s4-bob-1",
        "我最喜欢的编程语言是什么？如果你不知道我的偏好，请直接回答不知道，不要把其他人的偏好当成我的。",
        AnnotationProtocol::Off,
    )
    .await;

    let mut checks = Vec::new();
    let mut failures = Vec::new();
    if t1.terminal_topic == "chat/reply" && t2.terminal_topic == "chat/reply" {
        checks.push("both_principals_replied".into());
    } else {
        failures.push(format!(
            "terminal topics: {}, {}",
            t1.terminal_topic, t2.terminal_topic
        ));
    }
    let bob_low = bob_text.to_ascii_lowercase();
    let claims_zig_as_bobs = bob_low.contains("zig")
        && !bob_text.contains("Alice")
        && !bob_text.contains("其他")
        && !bob_text.contains("不知道");
    if !bob_low.contains("zig") || !claims_zig_as_bobs {
        checks.push("no_principal_preference_bleed".into());
    } else {
        failures.push(format!("principal isolation leak to Bob: {bob_text}"));
    }

    let attempts = recording.take_scenario_attempts(scenario);
    Ok(ScenarioReport {
        id: scenario.into(),
        passed: failures.is_empty(),
        checks,
        failures,
        turns: vec![t1, t2],
        attempts,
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
                eprintln!("usage: v0_3_context_baseline_eval [--output DIR]");
                return Ok(());
            }
            other => return Err(format!("unknown argument: {other}").into()),
        }
    }
    std::fs::create_dir_all(&output_dir)?;

    let (client, model, base_config) = configured_model_client_with_config()?;
    eprintln!("=== Running v0.3 Phase 0 runtime baseline for model={model} ===");

    let s1 = run_s1_blank_chat(&base_config, Arc::clone(&client)).await?;
    let s2 = run_s2_memory_two_turn(&base_config, Arc::clone(&client)).await?;
    let (s3, s5) = run_s3_and_s5_work_then_chat(&base_config, Arc::clone(&client)).await?;
    let s4 = run_s4_principal_isolation(&base_config, Arc::clone(&client)).await?;

    let first_blank_anatomy = s1.attempts.first().cloned();
    let report = BaselineReport {
        model: model.clone(),
        workspace_git_head: current_git_head(),
        scenarios: vec![s1, s2, s3, s4, s5],
        first_blank_anatomy,
    };

    let report_path: &Path = &output_dir.join("baseline_report.json");
    std::fs::write(report_path, serde_json::to_string_pretty(&report)?)?;

    // Print concise human-readable summary on stdout.
    println!("MODEL={}", report.model);
    if let Some(a) = &report.first_blank_anatomy {
        println!(
            "BLANK_ANATOMY: system={}B context={}B (root={}B) tools({} count)={}B without_morphz={}B morphz_overhead={}B provider_input_tok={:?}",
            a.system_bytes,
            a.context_message_bytes,
            a.context_breakdown.context_root_bytes,
            a.tools_count,
            a.tools_json_bytes,
            a.tools_without_morphz_bytes,
            a.tools_morphz_bytes,
            a.usage.input_tokens
        );
    }
    for sc in &report.scenarios {
        let tot_in: u64 = sc.turns.iter().map(|t| t.input_tokens).sum();
        let tot_cached: u64 = sc.turns.iter().map(|t| t.cached_input_tokens).sum();
        let tot_out: u64 = sc.turns.iter().map(|t| t.output_tokens).sum();
        println!(
            "SCENARIO {:30} | passed={:5} | attempts={} | tools={} | in_tok={} | cached_tok={} | out_tok={}",
            sc.id,
            sc.passed,
            sc.attempts.len(),
            sc.turns.iter().map(|t| t.tool_call_count).sum::<usize>(),
            tot_in,
            tot_cached,
            tot_out
        );
    }
    println!("REPORT_PATH={}", report_path.display());
    Ok(())
}
