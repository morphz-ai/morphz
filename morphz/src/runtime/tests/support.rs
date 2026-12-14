use super::*;

pub(super) struct ReplyClient;

pub(super) struct ContextDbLearningClient {
    pub(super) calls: AtomicU64,
    pub(super) observed_committed_context: Arc<AtomicBool>,
}

pub(super) struct EmbeddedProbeTool;

#[async_trait::async_trait]
impl Tool for EmbeddedProbeTool {
    fn name(&self) -> &str {
        "embedded_probe"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Embedding-host probe tool".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Ok("embedded-probe-ok".to_string())
    }
}

pub(super) struct SessionSignalCoordinationClient {
    pub(super) target_started: tokio::sync::Notify,
    pub(super) observed_concurrent_target: AtomicBool,
    pub(super) source_initial_calls: AtomicU64,
    pub(super) source_continuation_calls: AtomicU64,
    pub(super) source_reply_calls: AtomicU64,
    pub(super) target_initial_calls: AtomicU64,
    pub(super) target_continuation_calls: AtomicU64,
}

pub(super) struct ReviewerDecisionClient {
    pub(super) calls: AtomicU64,
    pub(super) requested_models: std::sync::Mutex<Vec<Option<String>>>,
}

#[async_trait::async_trait]
impl Client for ReviewerDecisionClient {
    async fn bind_requested_model_attempt(
        &self,
        request: &crate::llm::ModelRequestContext,
        requested_model: Option<&str>,
    ) -> Result<crate::llm::ModelAttemptBinding, crate::llm::ModelAttemptBindingError> {
        self.requested_models
            .lock()
            .unwrap()
            .push(requested_model.map(str::to_string));
        self.bind_model_attempt(request).await
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert!(tools.is_empty());
        assert!(messages
            .first()
            .is_some_and(|message| message.content.contains("independent permission reviewer")));
        Ok(text_response(
            r#"{"decision":"allow_once","rationale":"narrow test boundary","risk_tags":["test"]}"#,
        ))
    }
}

pub(super) fn contains_cjk(text: &str) -> bool {
    text.chars().any(|character| {
        matches!(
            character,
            '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
        )
    })
}

pub(super) struct BlockingArtifactTransferBackend {
    pub(super) entered: Arc<tokio::sync::Notify>,
    pub(super) dropped: Arc<AtomicBool>,
}

pub(super) struct BlockingArtifactTransferGuard(pub(super) Arc<AtomicBool>);

impl Drop for BlockingArtifactTransferGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[async_trait::async_trait]
impl crate::execution_target::ArtifactTransferExecutionBackend for BlockingArtifactTransferBackend {
    fn name(&self) -> &'static str {
        "000_test_blocking"
    }

    fn supports(
        &self,
        source: &crate::execution_target::ExecutionRouteSnapshot,
        destination: &crate::execution_target::ExecutionRouteSnapshot,
    ) -> bool {
        source.backend_kind == crate::memory::ExecutionTargetKind::InProcessLocal
            && destination.backend_kind == crate::memory::ExecutionTargetKind::InProcessLocal
    }

    async fn execute_transfer(
        &self,
        _job: &ExecutionJobRecord,
        _routes: &crate::execution_target::ArtifactTransferRouteSnapshot,
        _request: &ArtifactTransferRequest,
    ) -> Result<
        crate::artifact::ArtifactTransferReceipt,
        crate::execution_target::TargetExecutionError,
    > {
        let _guard = BlockingArtifactTransferGuard(self.dropped.clone());
        self.entered.notify_waiters();
        std::future::pending().await
    }
}

pub(super) struct ExternalIdentityProvider;

#[async_trait::async_trait]
impl IdentityProvider for ExternalIdentityProvider {
    fn provider_id(&self) -> &str {
        "test-oauth"
    }

    async fn authenticate(
        &self,
        evidence: IdentityEvidence,
    ) -> Result<PrincipalAssertion, crate::identity::IdentityError> {
        if evidence.channel != "dashboard" {
            return Err("unexpected identity channel".into());
        }
        Ok(PrincipalAssertion {
            principal_id: "principal-external".to_string(),
            provider_id: self.provider_id().to_string(),
            assurance: "test-authenticated".to_string(),
            display_name: Some("External User".to_string()),
        })
    }
}

pub(super) struct BlockingReplyClient {
    pub(super) entered: Arc<tokio::sync::Notify>,
    pub(super) release: Arc<tokio::sync::Notify>,
}

pub(super) struct SteeringBoundaryClient {
    pub(super) entered: tokio::sync::Notify,
    pub(super) release: tokio::sync::Notify,
    pub(super) calls: AtomicU64,
    pub(super) marker: String,
    pub(super) with_tool: bool,
    pub(super) partial_response: bool,
}

pub(super) enum SteeringTestBoundary {
    Response,
    PartialResponse,
    TerminalCommit,
}

#[async_trait::async_trait]
impl Client for SteeringBoundaryClient {
    async fn create_completion_measured_stream(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _measurement: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
    ) -> Result<Response, RuntimeError> {
        use crate::llm::{ModelFailure, ModelFailureKind, ModelStreamEvent};
        let _ = stream.send(ModelStreamEvent::Started);
        if self.partial_response && self.calls.load(Ordering::SeqCst) == 0 {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let _ = stream.send(ModelStreamEvent::TextDelta {
                text: "preserved-parser-draft".into(),
            });
            self.entered.notify_one();
            self.release.notified().await;
            let _ = stream.send(ModelStreamEvent::Incomplete {
                reason: "max_tokens".into(),
            });
            return Err(ModelFailure::new(ModelFailureKind::OutputLimit, "max_tokens").into());
        }
        let response = self.create_completion(messages, tools).await?;
        let _ = stream.send(ModelStreamEvent::TextDelta {
            text: response.content.clone(),
        });
        let _ = stream.send(ModelStreamEvent::Completed);
        Ok(response)
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 0 {
            self.entered.notify_one();
            self.release.notified().await;
            let mut response = text_response("preserved-parser-draft");
            if self.with_tool {
                response.tool_calls.push(ToolCallRepr {
                    id: "obsolete-write".into(),
                    r#type: "function".into(),
                    func_name: "write".into(),
                    arguments: json!({"path": self.marker, "content":"obsolete"}).to_string(),
                });
            }
            return Ok(response);
        }
        if call == 1 {
            assert!(
                messages
                    .iter()
                    .any(|message| message.content.contains("Use the corrected parser")),
                "next Evaluation must see the directed correction"
            );
            assert!(
                messages
                    .iter()
                    .any(|message| message.content.contains("Implement a parser")),
                "steering must retain the original request"
            );
            assert!(
                messages
                    .iter()
                    .any(|message| message.content.contains("preserved-parser-draft")),
                "next Evaluation must inherit the public draft"
            );
            assert!(
                messages.iter().any(|message| message
                    .content
                    .contains("(response-disposition steering_draft)")),
                "draft must be explicitly nonterminal in model context"
            );
            assert!(
                !messages
                    .iter()
                    .any(|message| message.content.contains("obsolete-write")),
                "unexecuted proposals must not be replayed as assistant calls"
            );
            Ok(text_response("corrected-parser-delivered"))
        } else {
            assert_eq!(call, 2, "steering must not replay an already finished turn");
            assert!(messages
                .iter()
                .any(|message| message.content.contains("Explain the finished parser")));
            Ok(text_response("follow-up-delivered"))
        }
    }
}

pub(super) async fn assert_steering_boundary(
    with_follow_up: bool,
    with_tool: bool,
    boundary: SteeringTestBoundary,
) {
    let late_commit = matches!(boundary, SteeringTestBoundary::TerminalCommit);
    let database = TempSqliteDb::new().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let marker = workspace.path().join("obsolete.txt");
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    let client = Arc::new(SteeringBoundaryClient {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
        calls: AtomicU64::new(0),
        marker: marker.to_string_lossy().into_owned(),
        with_tool,
        partial_response: matches!(boundary, SteeringTestBoundary::PartialResponse),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let commit_entered = Arc::new(tokio::sync::Notify::new());
    let commit_release = Arc::new(tokio::sync::Notify::new());
    if late_commit {
        let entered = commit_entered.clone();
        let release = commit_release.clone();
        runtime.inner.bus.subscribe(
            "*".into(),
            Arc::new(move |event| {
                let entered = entered.clone();
                let release = release.clone();
                Box::pin(async move {
                    if event.topic == "chat/assistant_call"
                        && event.payload["text"] == "preserved-parser-draft"
                    {
                        entered.notify_one();
                        release.notified().await;
                    }
                    Ok(())
                })
            }),
        );
    }
    let session = runtime
        .ensure_session(NewSession {
            id: "session-steering-boundary".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Steering boundary".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 8);
    let original = session
        .send("Implement a parser", "User", Some("original".into()))
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), client.entered.notified())
        .await
        .unwrap();
    if late_commit {
        client.release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(5), commit_entered.notified())
            .await
            .unwrap();
    }
    let thread = runtime
        .inner
        .store
        .get_thread_by_root(&original.event_id)
        .await
        .unwrap()
        .unwrap();
    // B is older than the steering Signal, but cannot run until A has
    // delivered. It must not become the FIFO gate for A's continuation.
    let follow_up = if with_follow_up {
        Some(
            session
                .send_as_principal_with_options(
                    "Explain the finished parser",
                    "User",
                    runtime.identity().principal_id.clone(),
                    Some("follow-up".into()),
                    SessionMessageOptions {
                        response_annotations: None,
                        dispatch_mode: Some(crate::memory::MessageDispatchMode::FollowUp),
                        ..Default::default()
                    },
                )
                .await
                .unwrap(),
        )
    } else {
        None
    };
    let correction = session
        .send_as_principal_with_options(
            "Use the corrected parser",
            "User",
            runtime.identity().principal_id.clone(),
            Some("correction".into()),
            SessionMessageOptions {
                response_annotations: None,
                input_destination: Some(crate::steering::InputDestination::Thread {
                    thread_id: thread.id.clone(),
                    generation: thread.generation,
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let directed_events = runtime
        .query_events(QueryFilter {
            session_id: Some(session.id().to_string()),
            topic: Some("chat/steering".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let directed = directed_events
        .iter()
        .find(|event| event.id == correction.event_id)
        .unwrap();
    assert_eq!(directed.payload["root_turn_id"], original.event_id);
    if late_commit {
        commit_release.notify_one();
    } else {
        client.release.notify_one();
    }
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "corrected-parser-delivered");
    assert!(
        !marker.exists(),
        "superseded model action must never execute"
    );
    if let Some(follow_up) = follow_up {
        let next = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
            .await
            .expect("follow-up must start once the steered Thread has delivered")
            .unwrap();
        assert_eq!(next.payload["text"], "follow-up-delivered");
        assert_eq!(next.payload["root_turn_id"], follow_up.event_id);
        assert_eq!(client.calls.load(Ordering::SeqCst), 3);
    } else {
        assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    }
    assert!(runtime
        .inner
        .store
        .get_thread_by_root(&correction.event_id)
        .await
        .unwrap()
        .is_none());
    assert_eq!(reply.payload["root_turn_id"], original.event_id);
    let drafts = runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some("session-steering-boundary".into()),
            topic: Some("chat/progress".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .filter(|event| event.payload["disposition"] == "steering_draft")
        .collect::<Vec<_>>();
    assert_eq!(drafts.len(), 1);
    let draft = &drafts[0];
    assert_eq!(draft.payload["text"], "preserved-parser-draft");
    assert_eq!(draft.payload["root_turn_id"], original.event_id);
    assert_eq!(draft.payload["thread_id"], thread.id);
    if !late_commit {
        assert_eq!(
            draft.payload["pending_input_event_ids"],
            json!([correction.event_id])
        );
    }
    let saved_reply = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(reply.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert!(
        draft.sequence.unwrap() < saved_reply.sequence.unwrap(),
        "draft must be durable before the final reply"
    );
    // Reopening storage is the refresh/restart path, not a live UI cache.
    let reopened = SqliteStore::new(&database.path().to_string_lossy())
        .await
        .unwrap();
    let saved = reopened
        .query(QueryFilter {
            event_id: Some(draft.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(saved[0].payload, draft.payload);
    reopened.append(draft.clone()).await.unwrap();
    assert_eq!(
        reopened
            .query(QueryFilter {
                event_id: Some(draft.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        1,
        "checkpoint persistence must be idempotent"
    );
    let snapshot = runtime
        .thread_detail(&thread.context_id, &thread.id)
        .await
        .unwrap();
    assert!(snapshot.is_some());
}

pub(super) struct InterruptibleDialogueClient {
    pub(super) calls: AtomicU64,
    pub(super) maintenance_before_interrupt: bool,
    pub(super) first_entered: Arc<tokio::sync::Notify>,
    pub(super) observed_combined_input: Arc<AtomicBool>,
    pub(super) observed_unrequested_attachment: Arc<AtomicBool>,
    pub(super) observed_attachment_workspace_path: Arc<AtomicBool>,
}

pub(super) struct PhysicalBatchClient {
    pub(super) delta: bool,
    pub(super) calls: AtomicU64,
    pub(super) observed_complete_batch: Arc<AtomicBool>,
    pub(super) requests: Arc<std::sync::Mutex<Vec<Vec<Message>>>>,
}

pub(super) struct DurableEvalClient {
    pub(super) calls: AtomicU64,
    pub(super) path: String,
    pub(super) observed_plan_result: Arc<AtomicBool>,
}

pub(super) struct DurableMutatingEvalClient {
    pub(super) calls: AtomicU64,
    pub(super) write_path: String,
    pub(super) observed_plan_result: Arc<AtomicBool>,
}

pub(super) struct DurableApprovalEvalClient {
    pub(super) calls: AtomicU64,
    pub(super) write_path: String,
    pub(super) observed_plan_result: Arc<AtomicBool>,
}

pub(super) struct SingleHarnessReplyClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct TypedHarnessStringClient {
    pub(super) calls: AtomicU64,
}

// Scripted clients do not call a provider. Explicitly implement the new
// no-work request control instead of weakening Client's production guard
// against silently ignoring native output controls.
pub(in crate::runtime) async fn complete_scripted_with_options(
    client: &dyn Client,
    binding: &crate::llm::ModelAttemptBinding,
    messages: Vec<Message>,
    tools: Vec<ToolDefinition>,
    measurement: Option<crate::llm::PromptTokenCount>,
    stream: crate::llm::ModelStreamSender,
    options: crate::llm::ModelRequestOptions,
) -> Result<Response, RuntimeError> {
    assert!(
        options.output_encoding.is_none(),
        "fixture advertises no native Schema capability"
    );
    let no_work = options.tool_choice == Some(crate::llm::ModelToolChoice::None);
    if no_work {
        assert!(
            tools.is_empty(),
            "pure infer must have empty admitted tool scope"
        );
    }
    let response = client
        .create_completion_bound_stream(binding, messages, tools, measurement, stream)
        .await?;
    if no_work {
        assert!(
            response.tool_calls.is_empty(),
            "fixture must honor tool_choice=none"
        );
    }
    Ok(response)
}

#[async_trait::async_trait]
impl Client for TypedHarnessStringClient {
    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
        options: crate::llm::ModelRequestOptions,
    ) -> Result<Response, RuntimeError> {
        complete_scripted_with_options(self, binding, messages, tools, measurement, stream, options)
            .await
    }

    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        assert_eq!(
            self.calls.fetch_add(1, Ordering::SeqCst),
            0,
            "a root result must not be inferred twice"
        );
        Ok(text_response(
            serde_json::to_string("TEST typed root result").unwrap(),
        ))
    }
}

#[async_trait::async_trait]
impl Client for SingleHarnessReplyClient {
    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
        options: crate::llm::ModelRequestOptions,
    ) -> Result<Response, RuntimeError> {
        complete_scripted_with_options(self, binding, messages, tools, measurement, stream, options)
            .await
    }

    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        assert_eq!(
            self.calls.fetch_add(1, Ordering::SeqCst),
            0,
            "authored Harness reply must not be paraphrased by a second call"
        );
        Ok(text_response(
            r#"{"execute":false,"reply":"TEST Harness 一次求值的最终回复"}"#,
        ))
    }
}

pub(super) struct HarnessDiscoveryClient {
    pub(super) calls: AtomicU64,
    pub(super) observed_mount: Arc<AtomicBool>,
}

pub(super) struct DetachedExecClient {
    pub(super) calls: AtomicU64,
    pub(super) completion_gate: Option<std::path::PathBuf>,
}

pub(super) struct LongLivedProcessReplyClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct DeclaredServiceClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct RecoveryMergeDeliveryClient {
    pub(super) calls: AtomicU64,
    pub(super) observed_both_results: Arc<AtomicBool>,
}

pub(super) struct DeliverySnapshotRaceClient {
    pub(super) calls: AtomicU64,
    pub(super) entered: tokio::sync::Notify,
    pub(super) release: tokio::sync::Notify,
}

pub(super) struct NoDeliveryModelClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ApprovalReadClient {
    pub(super) calls: AtomicU64,
    pub(super) path: String,
    pub(super) expected_rejected: bool,
    pub(super) observed_result: Arc<AtomicBool>,
    pub(super) observed_tool_schemas: Arc<std::sync::Mutex<Vec<Vec<String>>>>,
}

pub(super) struct RepeatedApprovalReadClient {
    pub(super) calls: AtomicU64,
    pub(super) completed_turns: AtomicU64,
    pub(super) path: String,
}

pub(super) struct PreflightRejectedExecClient {
    pub(super) calls: AtomicU64,
    pub(super) protected_path: String,
    pub(super) observed_result: Arc<AtomicBool>,
}

pub(super) struct MissingTargetExecClient;

#[async_trait::async_trait]
impl Client for MissingTargetExecClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        assert!(tools.iter().any(|tool| tool.name == "exec"));
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: "missing-target-exec".to_string(),
                r#type: "function".to_string(),
                func_name: "exec".to_string(),
                arguments: json!({ "command": "pwd" }).to_string(),
            }],
        })
    }
}

pub(super) struct TwoManagedSshExecClient {
    pub(super) calls: AtomicU64,
    pub(super) target_id: String,
}

pub(super) struct RecordingManagedSshBackend {
    pub(super) calls: AtomicU64,
}

pub(super) struct StaticApprovalProvider {
    pub(super) decision: ApprovalDecision,
    pub(super) delay: std::time::Duration,
    pub(super) calls: AtomicU64,
}

pub(super) struct FailingReviewClient;

/// Stops the processes a test deliberately left running. The registry is
/// process-wide and the suite runs in parallel, so a test that walks away
/// from a live process taxes every test scheduled after it.
pub(super) fn kill_tasks_for_context(context_id: &str) {
    let tasks = crate::tool::get_tasks_map();
    let ids = tasks
        .iter()
        .filter(|task| task.context_id == context_id)
        .map(|task| (task.id.clone(), task.pgid))
        .collect::<Vec<_>>();
    for (id, pgid) in ids {
        if pgid > 0 {
            let _ = crate::tool::terminate_process_tree(pgid);
        }
        tasks.remove(&id);
    }
}

pub(super) fn text_response(content: impl Into<String>) -> Response {
    Response {
        content: content.into(),
        tool_calls: Vec::new(),
    }
}

pub(super) fn no_reply_response(id: impl Into<String>) -> Response {
    Response {
        content: String::new(),
        tool_calls: vec![ToolCallRepr {
            id: id.into(),
            r#type: "function".to_string(),
            func_name: "no_reply".to_string(),
            arguments: json!({"mode":"silent"}).to_string(),
        }],
    }
}

pub(super) fn wait_response(id: impl Into<String>) -> Response {
    Response {
        content: String::new(),
        tool_calls: vec![ToolCallRepr {
            id: id.into(),
            r#type: "function".to_string(),
            func_name: "no_reply".to_string(),
            arguments: json!({"mode":"wait"}).to_string(),
        }],
    }
}

#[async_trait::async_trait]
impl Client for ReplyClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        Ok(text_response("runtime-ok"))
    }
}

#[async_trait::async_trait]
impl Client for ContextDbLearningClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(
                    tools.iter().any(|tool| tool.name == "context_tx"),
                    "the model-facing Runtime must expose context_tx while learning"
                );
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "contextdb-learning-tx".to_string(),
                        r#type: "function".to_string(),
                        func_name: "context_tx".to_string(),
                        arguments: serde_json::json!({
                            "transaction": concat!(
                                "(context-tx (base-version 0) (reason learned-from-evidence) ",
                                "(create scratch (hypothesis initial)) ",
                                "(derive learned (from contextdb-learning-evidence) ",
                                "(fact verified) (confidence high)) ",
                                "(revise scratch (hypothesis revised)) ",
                                "(retire contextdb-learning-evidence))"
                            )
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let projected = messages
                    .iter()
                    .map(|message| message.content.as_str())
                    .collect::<String>();
                let observed = projected.contains("(version 1)")
                    && projected.contains("(id learned)")
                    && projected.contains("(hypothesis revised)")
                    && projected.contains("contextdb-learning-tx");
                self.observed_committed_context
                    .store(observed, Ordering::SeqCst);
                assert!(
                    observed,
                    "the model must receive the committed authoritative Context before continuing"
                );
                Ok(text_response("learning-committed"))
            }
            call => Err(format!(
                "ContextDB learning fixture received unexpected model call {call}"
            )
            .into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for SessionSignalCoordinationClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let prompt = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let active_target = prompt.contains("(active-session session-signal-live-b)");
        let active_source = prompt.contains("(active-session session-signal-live-a)");
        // A Session transcript may already contain results from another
        // concurrently completed Thread.  Route this deterministic test
        // client by the Runtime-authoritative wake of the *current*
        // Activation, never by searching the whole prompt for historical
        // content.  The old content-only classification intermittently
        // mistook the source tool continuation for the independent B -> A
        // Signal after those two legal successors changed order under
        // load.
        let wake_is_tool_output = prompt.contains("(wake (cause tool-output)");
        let wake_is_session_signal = prompt.contains("(wake (cause session-signal)");
        let has_session_signal_result = messages
            .iter()
            .any(|message| message.role == "tool" && message.content.contains("signalled"));

        if active_target {
            if wake_is_tool_output {
                assert!(has_session_signal_result);
                self.target_continuation_calls
                    .fetch_add(1, Ordering::SeqCst);
                return Ok(text_response("target-finished"));
            }
            assert!(wake_is_session_signal);
            self.target_initial_calls.fetch_add(1, Ordering::SeqCst);
            assert!(prompt.contains("work-request-for-b"));
            assert!(tools.iter().any(|tool| tool.name == "session_signal"));
            self.target_started.notify_one();
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "session-signal-b-to-a".to_string(),
                    r#type: "function".to_string(),
                    func_name: "session_signal".to_string(),
                    arguments: json!({
                        "session_id": "session-signal-live-a",
                        "content": "target-result-from-b"
                    })
                    .to_string(),
                }],
            });
        }

        if !active_source {
            return Ok(text_response("non-dialogue-maintenance"));
        }
        if wake_is_tool_output {
            assert!(has_session_signal_result);
            self.source_continuation_calls
                .fetch_add(1, Ordering::SeqCst);
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                self.target_started.notified(),
            )
            .await
            .map_err(|_| "target Session did not start while source Evaluation remained live")?;
            self.observed_concurrent_target
                .store(true, Ordering::SeqCst);
            return Ok(text_response("source-finished"));
        }
        if wake_is_session_signal {
            assert!(prompt.contains("target-result-from-b"));
            self.source_reply_calls.fetch_add(1, Ordering::SeqCst);
            return Ok(text_response("source-received-result"));
        }
        self.source_initial_calls.fetch_add(1, Ordering::SeqCst);
        assert!(prompt.contains("start-session-coordination"));
        assert!(tools.iter().any(|tool| tool.name == "session_signal"));
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: "session-signal-a-to-b".to_string(),
                r#type: "function".to_string(),
                func_name: "session_signal".to_string(),
                arguments: json!({
                    "session_id": "session-signal-live-b",
                    "content": "work-request-for-b"
                })
                .to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for BlockingReplyClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.entered.notify_one();
        self.release.notified().await;
        Ok(text_response("lease-complete"))
    }
}

#[async_trait::async_trait]
impl Client for InterruptibleDialogueClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        self.observed_unrequested_attachment.fetch_or(
            messages
                .iter()
                .any(|message| crate::llm::model_attachments(message).is_some()),
            Ordering::SeqCst,
        );
        if call == 0 && self.maintenance_before_interrupt {
            assert!(tools.iter().any(|tool| tool.name == "context_tx"));
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "interrupted-maintenance-tx".into(),
                    r#type: "function".into(),
                    func_name: "context_tx".into(),
                    arguments: json!({
                        "transaction": "(context-tx (base-version 0) (reason interruption-regression) (create interrupted-maintenance (fact committed)))"
                    }).to_string(),
                }],
            });
        }
        if call == u64::from(self.maintenance_before_interrupt) {
            if self.maintenance_before_interrupt {
                let prompt = messages
                    .iter()
                    .map(|message| message.content.as_str())
                    .collect::<String>();
                assert!(prompt.contains("(id interrupted-maintenance)") && prompt.contains("(fact committed)"),
                    "the interrupted request must be a real continuation after committed context_tx");
            }
            self.first_entered.notify_one();
            return std::future::pending().await;
        }
        let prompt = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        self.observed_combined_input.store(
            prompt.contains("first unfinished message")
                && prompt.contains("second clarifying message")
                && prompt.find("first unfinished message")
                    < prompt.find("second clarifying message"),
            Ordering::SeqCst,
        );
        self.observed_attachment_workspace_path.store(
            prompt.contains("workspace_path")
                && prompt.contains(".morphz/attachments")
                && prompt.contains("interrupted-image.png"),
            Ordering::SeqCst,
        );
        Ok(text_response("combined-dialogue-reply"))
    }
}

#[async_trait::async_trait]
impl Client for PhysicalBatchClient {
    fn prefers_structured_delta_cache_transport(&self, _requested_model: Option<&str>) -> bool {
        self.delta
    }

    async fn count_prompt_tokens(
        &self,
        _scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<crate::llm::PromptTokenCount>, Box<dyn std::error::Error + Send + Sync>>
    {
        let chars: usize = messages
            .iter()
            .map(|message| crate::llm::model_visible_message_text(message).len())
            .sum::<usize>()
            + serde_json::to_string(tools).map(|s| s.len()).unwrap_or(0);
        let tokens = (chars / 4).max(1);
        Ok(Some(crate::llm::PromptTokenCount {
            tokens,
            source: "scripted-counter".into(),
            model: "mock".into(),
            accuracy: crate::llm::PromptTokenAccuracy::LocalTokenizerEstimate,
            base_estimate_tokens: tokens,
            calibration_key: None,
            calibration_shape: None,
        }))
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(messages.clone());
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 0 {
            assert!(tools.iter().any(|tool| tool.name == "list_files"));
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![
                    ToolCallRepr {
                        id: "probe-a".to_string(),
                        r#type: "function".to_string(),
                        func_name: "list_files".to_string(),
                        arguments: json!({
                            "path": ".",
                            "glob": "Cargo.toml",
                            "max_results": 10
                        })
                        .to_string(),
                    },
                    ToolCallRepr {
                        id: "probe-b".to_string(),
                        r#type: "function".to_string(),
                        func_name: "list_files".to_string(),
                        arguments: json!({
                            "path": ".",
                            "glob": "morphz/Cargo.toml",
                            "max_results": 10
                        })
                        .to_string(),
                    },
                ],
            });
        }
        if call == 1 {
            let complete = if self.delta {
                let deltas = messages
                    .get(1)
                    .and_then(crate::llm::segmented_model_text)
                    .map(|content| {
                        content
                            .parts
                            .into_iter()
                            .skip(1)
                            .map(|part| part.text)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                messages.len() == 2
                    && deltas.len() == 3
                    && deltas.iter().any(|delta| delta.contains("probe-a"))
                    && deltas.iter().any(|delta| delta.contains("probe-b"))
                    && deltas.iter().all(|delta| delta.contains("context-delta"))
            } else {
                let delivered_tool_results = messages
                    .iter()
                    .filter(|message| message.role == "tool")
                    .filter_map(|message| message.tool_call_id.as_deref())
                    .collect::<std::collections::HashSet<_>>();
                delivered_tool_results.len() == 2
                    && delivered_tool_results.contains("probe-a")
                    && delivered_tool_results.contains("probe-b")
            };
            self.observed_complete_batch
                .store(complete, Ordering::SeqCst);
            if !complete {
                return Err("model resumed before the full physical tool batch was durable".into());
            }
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "probe-c".to_string(),
                    r#type: "function".to_string(),
                    func_name: "list_files".to_string(),
                    arguments: json!({
                        "path": ".",
                        "glob": "README.md",
                        "max_results": 10
                    })
                    .to_string(),
                }],
            });
        }
        if call == 2 {
            let complete = if self.delta {
                let deltas = messages
                    .get(1)
                    .and_then(crate::llm::segmented_model_text)
                    .map(|content| {
                        content
                            .parts
                            .into_iter()
                            .skip(1)
                            .map(|part| part.text)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                messages.len() == 2
                    && deltas.len() == 5
                    && ["probe-a", "probe-b", "probe-c"]
                        .iter()
                        .all(|id| deltas.iter().any(|delta| delta.contains(id)))
            } else {
                let delivered_tool_results = messages
                    .iter()
                    .filter(|message| message.role == "tool")
                    .filter_map(|message| message.tool_call_id.as_deref())
                    .collect::<std::collections::HashSet<_>>();
                // The default path recompiles one current canonical
                // Context containing probe-a/probe-b Observations. Only
                // the current native continuation (probe-c) remains a
                // separate assistant/tool pair.
                messages.len() == 4
                    && messages.get(2).is_some_and(|message| {
                        message.role == "assistant"
                            && message
                                .tool_calls
                                .as_ref()
                                .is_some_and(|calls| calls.len() == 1 && calls[0].id == "probe-c")
                    })
                    && delivered_tool_results.len() == 1
                    && delivered_tool_results.contains("probe-c")
            };
            self.observed_complete_batch
                .store(complete, Ordering::SeqCst);
            if !complete {
                return Err("structured cache transport lost a prior tool result".into());
            }
            return Ok(text_response("physical-batch-complete"));
        }
        Err("interactive physical tool batch caused a redundant Delivery evaluation".into())
    }
}

#[async_trait::async_trait]
impl Client for DurableEvalClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "eval"));
                assert!(tools.iter().any(|tool| tool.name == "read"));
                let quoted_path = serde_json::to_string(&self.path)?;
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "durable-eval".to_string(),
                        r#type: "function".to_string(),
                        func_name: "eval".to_string(),
                        arguments: json!({
                            "program": format!(
                                "(eval (requires (tools read)) (seq (bind body (call read (path {quoted_path}))) body))"
                            )
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let observed = messages.iter().any(|message| {
                    message.role == "tool" && message.content.contains("durable-plan-fixture")
                });
                self.observed_plan_result.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err("后续模型求值未观测到 durable eval 的真实工具结果".into());
                }
                Ok(text_response("durable-eval-complete"))
            }
            _ => Err("durable eval 产生了冗余模型求值".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for DurableMutatingEvalClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                let eval = tools
                    .iter()
                    .find(|tool| tool.name == "eval")
                    .ok_or("eval Tool was not offered")?;
                assert!(eval.description.contains("write"));
                assert!(eval.description.contains("exec"));
                let quoted_path = serde_json::to_string(&self.write_path)?;
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "durable-mutating-eval".to_string(),
                        r#type: "function".to_string(),
                        func_name: "eval".to_string(),
                        arguments: json!({
                            "program": format!(
                                "(eval (requires (tools write exec)) (seq (bind created (call write (path {quoted_path}) (content \"created-by-yao\") (mode \"create\"))) (call exec (command \"echo yao-exec-complete\"))))"
                            )
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let observed = messages.iter().any(|message| {
                    message.role == "tool" && message.content.contains("yao-exec-complete")
                });
                self.observed_plan_result.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err("the model did not observe the mutating durable Plan result".into());
                }
                Ok(text_response("durable-mutating-eval-complete"))
            }
            _ => Err("mutating durable eval caused a redundant model evaluation".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for DurableApprovalEvalClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                let eval = tools
                    .iter()
                    .find(|tool| tool.name == "eval")
                    .ok_or("eval Tool was not offered")?;
                assert!(eval.description.contains("write"));
                let quoted_path = serde_json::to_string(&self.write_path)?;
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "durable-approval-eval".to_string(),
                        r#type: "function".to_string(),
                        func_name: "eval".to_string(),
                        arguments: json!({
                            "program": format!(
                                "(eval (requires (tools write)) (call write (path {quoted_path}) (content \"approved-by-yao\") (mode \"create\") (approval_scope \"once\")))"
                            )
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let observed = messages.iter().any(|message| {
                    message.role == "tool" && message.content.contains("approved-by-yao")
                });
                self.observed_plan_result.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err("the model did not observe the approved Yao write result".into());
                }
                Ok(text_response("durable-approval-eval-complete"))
            }
            _ => Err("approved durable eval caused a redundant model evaluation".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for HarnessDiscoveryClient {
    async fn create_completion_bound_stream_with_options(
        &self,
        binding: &crate::llm::ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        measurement: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
        options: crate::llm::ModelRequestOptions,
    ) -> Result<Response, RuntimeError> {
        complete_scripted_with_options(self, binding, messages, tools, measurement, stream, options)
            .await
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "harness_list"));
                assert!(tools.iter().any(|tool| tool.name == "harness_select"));
                assert!(!messages
                    .iter()
                    .any(|message| message.content.contains("Harness discovery-test@1.0.0")));
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "list-discoverable-harnesses".to_string(),
                        r#type: "function".to_string(),
                        func_name: "harness_list".to_string(),
                        arguments: "{}".to_string(),
                    }],
                })
            }
            1 => {
                assert!(messages.iter().any(|message| {
                    message.role == "tool"
                        && message.content.contains("discovery-test")
                        && message.content.contains("1.0.0")
                }));
                assert!(!messages.iter().any(|message| message
                    .content
                    .contains("(evaluation-profile (id discovery-test)")));
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "select-discovered-harness".to_string(),
                        r#type: "function".to_string(),
                        func_name: "harness_select".to_string(),
                        arguments: json!({
                            "id": "discovery-test",
                            "version": "1.0.0",
                            "reason": "当前请求需要测试领域纪律"
                        })
                        .to_string(),
                    }],
                })
            }
            2 => {
                let observed = messages.iter().any(|message| {
                    message.content.contains("(evaluation-profile")
                        && message.content.contains("(harness-binding")
                        && message.content.contains("(id discovery-test)")
                        && message.content.contains("discovery-contract")
                });
                self.observed_mount.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err("自主选择的 Harness 没有挂载到 successor Evaluation".into());
                }
                assert!(
                    messages
                        .iter()
                        .any(|message| message.content.contains("(root-kind chat/infer_request)")),
                    "a selected model-owned root uses the same typed invocation boundary"
                );
                Ok(text_response(
                    serde_json::to_string("discovered-harness-complete").unwrap(),
                ))
            }
            _ => Err("Harness 自主发现产生了冗余模型求值".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for DetachedExecClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "exec"));
                assert!(tools.iter().any(|tool| tool.name == "check_task_after"));
                assert!(!tools.iter().any(|tool| tool.name == "wait_task"));
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "detached-exec".to_string(),
                        r#type: "function".to_string(),
                        func_name: "exec".to_string(),
                        arguments: json!({
                            "command": self.completion_gate.as_ref().map(|path| format!(
                                "while [ ! -e '{}' ]; do sleep 0.01; done; printf detached-done",
                                path.to_string_lossy().replace('\'', "'\"'\"'")
                            )).unwrap_or_else(|| "sleep 0.2; printf detached-done".into()),
                            "wait_ms": 1
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let transcript = serde_json::to_string(&messages)?;
                if !transcript.contains("execution") || !transcript.contains("background") {
                    return Err("exec did not detach before the control yield".into());
                }
                // Deliberately let the detached process finish while this
                // model request is still in flight. The completion Event
                // must fence the pending no_reply instead of being lost
                // behind a prematurely terminal Execution Thread.
                let mut response = wait_response("detached-yield");
                if self.completion_gate.is_some() {
                    response.content = "读取任务转入后台执行，等待其完成事件。".into();
                } else {
                    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                }
                Ok(response)
            }
            2 => {
                let transcript = serde_json::to_string(&messages)?;
                if !transcript.contains("detached-done") {
                    return Err("background completion did not resume its Execution Thread".into());
                }
                Ok(text_response("detached execution complete"))
            }
            _ => Err("detached execution caused a redundant Delivery model call".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for LongLivedProcessReplyClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            // A server the user asked to keep running. It outlives the
            // turn on purpose, so the Thread still owes background work
            // when the answer is ready.
            0 => Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "long-lived-exec".to_string(),
                    r#type: "function".to_string(),
                    func_name: "exec".to_string(),
                    arguments: json!({
                        "command": crate::tool::platform_test_shell_command(
                            "sleep 3",
                            "Start-Sleep -Seconds 3",
                        ),
                        "wait_ms": 1
                    })
                    .to_string(),
                }],
            }),
            _ => Ok(text_response("dev server is listening on 3001")),
        }
    }
}

#[async_trait::async_trait]
impl Client for DeclaredServiceClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            // Declared as a service the Agent means to leave up, so the
            // turn is not waiting on it.
            0 => Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "declared-service".to_string(),
                    r#type: "function".to_string(),
                    func_name: "exec".to_string(),
                    arguments: json!({
                        "command": crate::tool::platform_test_shell_command(
                            "sleep 3",
                            "Start-Sleep -Seconds 3",
                        ),
                        "wait_ms": 1,
                        "keep_running": true
                    })
                    .to_string(),
                }],
            }),
            _ => Ok(text_response("dev server is listening on 3002")),
        }
    }
}

#[async_trait::async_trait]
impl Client for RecoveryMergeDeliveryClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call != 0 {
            return Err("two pending results produced more than one Delivery Evaluation".into());
        }
        let transcript = serde_json::to_string(&messages)?;
        let observed = transcript.contains("recovered-result-one")
            && transcript.contains("recovered-result-two")
            && transcript.contains("completion-delivery");
        self.observed_both_results.store(observed, Ordering::SeqCst);
        if !observed {
            return Err("Delivery Evaluation did not observe the complete pending batch".into());
        }
        Ok(text_response("merged-recovered-delivery"))
    }
}

#[async_trait::async_trait]
impl Client for DeliverySnapshotRaceClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        if self.calls.fetch_add(1, Ordering::SeqCst) != 0 {
            return Err("delivery snapshot race produced an extra evaluation".into());
        }
        let transcript = serde_json::to_string(&messages)?;
        if !transcript.contains("snapshot-result-one")
            || !transcript.contains("snapshot-result-two")
            || transcript.contains("late-result-must-remain-pending")
        {
            return Err("Delivery Activation received the wrong immutable batch".into());
        }
        self.entered.notify_one();
        self.release.notified().await;
        Ok(text_response("snapshot-delivery"))
    }
}

#[async_trait::async_trait]
impl Client for NoDeliveryModelClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err("deterministic Delivery route unexpectedly called the model".into())
    }
}

#[async_trait::async_trait]
impl Client for ApprovalReadClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.observed_tool_schemas.lock().unwrap().push(
            tools
                .iter()
                .map(|tool| tool.name.clone())
                .collect::<Vec<_>>(),
        );
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "approval-read".to_string(),
                    r#type: "function".to_string(),
                    func_name: "read".to_string(),
                    arguments: json!({ "path": self.path }).to_string(),
                }],
            }),
            1 => {
                let tool_text = messages
                    .iter()
                    .find(|message| message.role == "tool")
                    .map(|message| message.content.as_str())
                    .unwrap_or_default();
                let observed = if self.expected_rejected {
                    tool_text.contains("Tool execution rejected")
                        && tool_text.contains("approval did not authorize")
                } else {
                    tool_text.contains("durable-approval-fixture")
                };
                self.observed_result.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err(format!("未观测到预期审批工具结果: {tool_text}").into());
                }
                Ok(text_response("approval-work-complete"))
            }
            _ => Err("交互式审批工具产生了冗余 Delivery 模型求值".into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for FailingReviewClient {
    fn model(&self) -> Option<String> {
        Some("unavailable-reviewer".to_string())
    }

    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        Err("reviewer account is rate limited".into())
    }

    async fn create_completion_bound_stream(
        &self,
        _binding: &ModelAttemptBinding,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
        _measurement: Option<crate::llm::PromptTokenCount>,
        _stream: crate::llm::ModelStreamSender,
    ) -> Result<Response, RuntimeError> {
        Err("reviewer account is rate limited".into())
    }
}

#[async_trait::async_trait]
impl Client for RepeatedApprovalReadClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call >= 6 {
            return Err("Session capability rule test produced an extra evaluation".into());
        }
        if call.is_multiple_of(2) {
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("approval-read-{}", call / 2 + 1),
                    r#type: "function".to_string(),
                    func_name: "read".to_string(),
                    arguments: json!({ "path": self.path }).to_string(),
                }],
            });
        }
        let tool_text = messages
            .iter()
            .rev()
            .find(|message| message.role == "tool")
            .map(|message| message.content.as_str())
            .unwrap_or_default();
        if !tool_text.contains("durable-session-rule-fixture") {
            return Err(
                format!("Session rule did not authorize the exact read: {tool_text}").into(),
            );
        }
        let completed = self.completed_turns.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(text_response(format!(
            "session-rule-work-complete-{completed}"
        )))
    }
}

#[async_trait::async_trait]
impl Client for TwoManagedSshExecClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        match call {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "exec"));
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "managed-ssh-first".to_string(),
                        r#type: "function".to_string(),
                        func_name: "exec".to_string(),
                        arguments: json!({
                            "command": "printf first",
                            "target": self.target_id,
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let transcript = serde_json::to_string(&messages)?;
                if !transcript.contains("managed-ssh-result-1") {
                    return Err("first Managed SSH result was not observed".into());
                }
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "managed-ssh-second".to_string(),
                        r#type: "function".to_string(),
                        func_name: "exec".to_string(),
                        arguments: json!({
                            "command": "printf second",
                            "target": self.target_id,
                        })
                        .to_string(),
                    }],
                })
            }
            2 => {
                let transcript = serde_json::to_string(&messages)?;
                if !transcript.contains("managed-ssh-result-2") {
                    return Err("second Managed SSH result was not observed".into());
                }
                Ok(text_response("managed-ssh-complete"))
            }
            _ => Err("Managed SSH approval test produced an extra model evaluation".into()),
        }
    }
}

#[async_trait::async_trait]
impl crate::execution_target::ExecutionTargetBackend for RecordingManagedSshBackend {
    fn kind(&self) -> crate::memory::ExecutionTargetKind {
        crate::memory::ExecutionTargetKind::ManagedSsh
    }

    async fn execute(
        &self,
        _context: &crate::execution_target::TargetExecutionContext,
        _tool: Arc<dyn crate::tool::Tool>,
        _arguments: &str,
    ) -> Result<Box<crate::tool::ToolExecutionResult>, crate::execution_target::TargetExecutionError>
    {
        let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(crate::tool::ToolExecutionResult::text(format!(
            "managed-ssh-result-{call}"
        )))
    }
}

#[async_trait::async_trait]
impl Client for PreflightRejectedExecClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        match self.calls.fetch_add(1, Ordering::SeqCst) {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "exec"));
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: "protected-path-exec".to_string(),
                        r#type: "function".to_string(),
                        func_name: "exec".to_string(),
                        arguments: json!({
                            "command": "true",
                            "sandbox_permissions": "require_escalated",
                            "requested_permissions": {
                                "read_paths": [self.protected_path.clone()]
                            },
                            "justification": "exercise protected path preflight"
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let tool_text = messages
                    .iter()
                    .find(|message| message.role == "tool")
                    .map(|message| message.content.as_str())
                    .unwrap_or_default();
                let observed = tool_text.contains("Tool execution rejected")
                    && tool_text.contains("PROTECTED_PATH")
                    && tool_text.contains("protected_paths")
                    && tool_text.contains("did not start");
                self.observed_result.store(observed, Ordering::SeqCst);
                if !observed {
                    return Err(format!("未观测到权限预检拒绝工具结果: {tool_text}").into());
                }
                Ok(text_response("preflight-rejection-observed"))
            }
            _ => Err("权限预检拒绝产生了冗余模型求值".into()),
        }
    }
}

#[async_trait::async_trait]
impl ApprovalProvider for StaticApprovalProvider {
    async fn review(
        &self,
        _request: &crate::approval::ApprovalRequest,
    ) -> Result<ApprovalDecision, RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        Ok(self.decision.clone())
    }
}

pub(super) struct ObjectiveCompletingClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ObjectiveBlockedClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ObjectiveLongRunClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ObjectiveAutonomousCreateClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct MultipleObjectiveAutonomousCreateClient {
    pub(super) calls: AtomicU64,
    pub(super) objective_phases: std::sync::Mutex<std::collections::HashMap<String, u64>>,
    pub(super) both_objectives_started: tokio::sync::Barrier,
}

pub(super) struct ObjectiveWaitingClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ObjectiveRecoveryClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct SharedContextObjectiveClient {
    pub(super) calls: AtomicU64,
}

pub(super) struct ConcurrentObjectiveRouteClient {
    pub(super) objective_started: tokio::sync::Notify,
    pub(super) release_objective: tokio::sync::Notify,
}

pub(super) struct ObjectiveScopedCancellationClient {
    pub(super) objective_a_started: tokio::sync::Notify,
    pub(super) objective_a_cancelled: tokio::sync::Notify,
    pub(super) objective_b_started: tokio::sync::Notify,
    pub(super) objective_b_cancelled: tokio::sync::Notify,
    pub(super) objective_b_calls: AtomicU64,
    pub(super) dialogue_started: tokio::sync::Notify,
    pub(super) release_dialogue: tokio::sync::Notify,
}

pub(super) struct NotifyIfDropped<'a> {
    pub(super) notify: &'a tokio::sync::Notify,
    pub(super) armed: bool,
}

impl Drop for NotifyIfDropped<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.notify.notify_one();
        }
    }
}

#[async_trait::async_trait]
impl Client for ConcurrentObjectiveRouteClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let context = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if context.contains("unrelated concurrent message") {
            return Ok(text_response("unrelated-user-reply"));
        }
        if context.contains("objective-continuation") {
            self.objective_started.notify_one();
            self.release_objective.notified().await;
            return Ok(no_reply_response("objective-concurrent-no-reply"));
        }
        Err("concurrent Objective route test received an unknown Evaluation".into())
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveScopedCancellationClient {
    fn supports_async_cancellation(&self) -> bool {
        true
    }

    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let binding = current_objective_binding_from_messages(&messages);
        if binding.as_deref() == Some("objective-scoped-b") {
            self.objective_b_calls.fetch_add(1, Ordering::SeqCst);
            self.objective_b_started.notify_one();
            let _drop_signal = NotifyIfDropped {
                notify: &self.objective_b_cancelled,
                armed: true,
            };
            std::future::pending::<()>().await;
            unreachable!("blocked Objective Evaluation must be cancelled by Runtime")
        }
        if binding.as_deref() == Some("objective-scoped-a") {
            self.objective_a_started.notify_one();
            let _drop_signal = NotifyIfDropped {
                notify: &self.objective_a_cancelled,
                armed: true,
            };
            std::future::pending::<()>().await;
            unreachable!("blocked Objective Evaluation must be cancelled by Runtime")
        }
        // A complete user message lives once in Inbox. Resolve the current
        // root rather than matching a copy in evaluate or an unrelated turn.
        let dialogue = messages.iter().any(|message| {
            use crate::sexpr::{parse, SExpr};
            let text = crate::llm::model_visible_message_text(message);
            let Some(start) = text.find("\n(context ") else {
                return false;
            };
            let Ok(context) = parse(&text[start + 1..]) else {
                return false;
            };
            let Some(root) = context.get_path(&["evaluate", "root-input", "observation-ref"])
            else {
                return false;
            };
            let Some(SExpr::List(inbox)) = context.get_path(&["inbox"]) else {
                return false;
            };
            inbox.iter().skip(1).any(|item| {
                item.get_path(&["ref"]) == Some(root)
                    && item.get_path(&["content"]).is_some_and(|content| {
                        content
                            .to_string()
                            .contains("dialogue survives scoped objective cancellation")
                    })
            })
        });
        if binding.is_none() && dialogue {
            self.dialogue_started.notify_one();
            self.release_dialogue.notified().await;
            return Ok(text_response("dialogue-still-alive"));
        }
        Err("scoped Objective cancellation test received an unknown Evaluation".into())
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveBlockedClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call > 0 {
            return Ok(text_response("objective-needs-user-decision"));
        }
        let arguments = json!({
            "objective_id": "objective-blocked",
            "base_revision": 2,
            "status": "blocked",
            "reason": "缺少只能由使用者提供的必要决策",
            "evidence_refs": []
        });
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("objective-blocked-call-{call}"),
                r#type: "function".to_string(),
                func_name: "objective_update".to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveLongRunClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call < 100 {
            // Exercise many quick no-reply continuations. The ordinary
            // admission/heartbeat renewal contracts have separate tests;
            // this end-to-end count is not an OS scheduling deadline.
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            return Ok(no_reply_response(format!("objective-long-run-call-{call}")));
        }
        assert!(tools.iter().any(|tool| tool.name == "objective_update"));
        if messages.iter().any(|message|message.role=="user"&&message.content.starts_with("The Runtime persisted your Objective completion decision but has not ended the Objective.")) {
            return Ok(text_response("long-objective-complete"));
        }
        let arguments = json!({
            "objective_id": "objective-long-run",
            "base_revision": objective_revision_from_messages(
                &messages,
                "objective-long-run"
            ),
            "status": "completed",
            "reason": "已跨越一百次持续求值并完成确定性验收",
            "evidence_refs": []
        });
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("objective-long-run-call-{call}"),
                r#type: "function".to_string(),
                func_name: "objective_update".to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveAutonomousCreateClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 2 {
            return Ok(no_reply_response("objective-autonomous-call-2"));
        }
        if call > 3 {
            return Ok(text_response("autonomous-objective-complete"));
        }
        let (name, arguments) = match call {
            0 | 1 => {
                let create = tools
                    .iter()
                    .find(|tool| tool.name == "objective_create")
                    .expect("普通 Evaluation 应提供 objective_create");
                let properties = create.parameters["properties"]
                    .as_object()
                    .expect("objective_create properties");
                assert!(!properties.contains_key("objective_id"));
                assert!(!properties.contains_key("context_id"));
                assert!(!properties.contains_key("session_id"));
                (
                    "objective_create",
                    json!({
                        "stated_objective": "自主创建并完成一个跨 Evaluation 的持久目标",
                        "reason": "该验收明确要求跨 Evaluation 自动续跑并验证重启级控制对象",
                        "source_refs": []
                    }),
                )
            }
            3 => {
                let objective_id = autonomous_objective_id_from_messages(&messages);
                (
                    "objective_update",
                    json!({
                        "objective_id": objective_id,
                        "base_revision": objective_revision_from_messages(
                            &messages,
                            &objective_id
                        ),
                        "status": "completed",
                        "reason": "已验证自主创建、幂等与 Supervisor 续跑",
                        "evidence_refs": []
                    }),
                )
            }
            _ => unreachable!("handled terminal response above"),
        };
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("objective-autonomous-call-{call}"),
                r#type: "function".to_string(),
                func_name: name.to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for MultipleObjectiveAutonomousCreateClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let Some(objective_id) = current_objective_binding_from_messages(&messages) else {
            assert!(tools.iter().any(|tool| tool.name == "objective_create"));
            return Ok(Response {
                content: String::new(),
                tool_calls: ["并发目标甲", "并发目标乙"]
                    .into_iter()
                    .enumerate()
                    .map(|(index, stated_objective)| ToolCallRepr {
                        id: format!("multi-objective-create-{index}"),
                        r#type: "function".to_string(),
                        func_name: "objective_create".to_string(),
                        arguments: json!({
                            "stated_objective": stated_objective,
                            "reason": "验证同一 Activation 创建的兄弟目标能够并发推进",
                            "source_refs": []
                        })
                        .to_string(),
                    })
                    .collect(),
            });
        };
        let phase = {
            let mut phases = self.objective_phases.lock().unwrap();
            let phase = phases.entry(objective_id.clone()).or_default();
            let current = *phase;
            *phase += 1;
            current
        };
        match phase {
            0 => {
                self.both_objectives_started.wait().await;
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: format!("multi-objective-complete-{objective_id}"),
                        r#type: "function".to_string(),
                        func_name: "objective_update".to_string(),
                        arguments: json!({
                            "objective_id": objective_id,
                            "base_revision": objective_revision_from_messages(
                                &messages,
                                &objective_id
                            ),
                            "status": "completed",
                            "reason": "兄弟 Objective 已并发进入模型并完成",
                            "evidence_refs": []
                        })
                        .to_string(),
                    }],
                })
            }
            1 => Ok(text_response(format!("{objective_id}-complete"))),
            _ => Err(format!("Objective {objective_id} produced an extra Evaluation").into()),
        }
    }
}

#[async_trait::async_trait]
impl Client for SharedContextObjectiveClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let context = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let (session_id, objective_id) = if context.contains("(active-session session-a)") {
            ("session-a", "objective-a")
        } else if context.contains("(active-session session-b)") {
            ("session-b", "objective-b")
        } else {
            return Err("shared Context Objective test cannot identify active Session".into());
        };
        assert!(tools.iter().any(|tool| tool.name == "objective_update"));
        if messages.iter().any(|message|message.role=="user"&&message.content.starts_with("The Runtime persisted your Objective completion decision but has not ended the Objective.")) {
            return Ok(text_response(format!("{session_id}-complete")));
        }
        let arguments = json!({
            "objective_id": objective_id,
            "base_revision": objective_revision_from_messages(&messages, objective_id),
            "status": "completed",
            "reason": format!("{session_id} 已完成自己的 Objective"),
            "evidence_refs": []
        });
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!(
                    "shared-objective-{}-{}",
                    session_id,
                    self.calls.load(Ordering::SeqCst)
                ),
                r#type: "function".to_string(),
                func_name: "objective_update".to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

pub(super) fn objective_revision_from_messages(messages: &[Message], objective_id: &str) -> u64 {
    // Only a complete Objective state record owns the revision used for
    // objective_update CAS. The same id can also appear in routing,
    // binding and scheduler structures followed by unrelated revisions.
    let marker = format!("(objective (id {objective_id})");
    messages
        .iter()
        .find_map(|message| {
            let objective_at = message.content.find(&marker)?;
            let suffix = &message.content[objective_at..];
            let revision_at = suffix.find("(revision ")? + "(revision ".len();
            let digits = suffix[revision_at..]
                .chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>();
            digits.parse().ok()
        })
        .expect("Objective revision should be visible in Context Encoding")
}

pub(super) fn autonomous_objective_id_from_messages(messages: &[Message]) -> String {
    const MARKER: &str = "(objective (id ";
    messages
        .iter()
        .find_map(|message| {
            let start = message.content.find(MARKER)? + MARKER.len();
            let suffix = &message.content[start..];
            let end = suffix.find(')')?;
            let id = &suffix[..end];
            id.starts_with("objective-auto-").then(|| id.to_string())
        })
        .expect("autonomous Objective should be visible in Context Encoding")
}

pub(super) fn current_objective_binding_from_messages(messages: &[Message]) -> Option<String> {
    const MARKER: &str = "(objective-binding ";
    let context = messages
        .iter()
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let current_evaluation = context.rsplit("(evaluate ").next().unwrap_or(&context);
    let start = current_evaluation.find(MARKER)? + MARKER.len();
    let suffix = &current_evaluation[start..];
    let end = suffix.find(')')?;
    let objective_id = &suffix[..end];
    (objective_id != "none").then(|| objective_id.to_string())
}

pub(super) async fn objective_after_evaluation_release(
    runtime: &MorphzRuntime,
    objective_id: &str,
) -> ObjectiveRecord {
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            let objective = runtime
                .get_objective(objective_id)
                .await
                .unwrap()
                .expect("Objective should exist");
            if objective.active_evaluation_id.is_none() {
                break objective;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("terminal reply should release its Objective Evaluation")
}

#[async_trait::async_trait]
impl Client for ObjectiveRecoveryClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call > 0 {
            return Ok(text_response("recovered-objective-complete"));
        }
        let arguments = json!({
            "objective_id": "objective-recover",
            "base_revision": objective_revision_from_messages(&messages, "objective-recover"),
            "status": "completed",
            "reason": "重启后已恢复并完成",
            "evidence_refs": []
        });
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("objective-recovery-call-{call}"),
                r#type: "function".to_string(),
                func_name: "objective_update".to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveWaitingClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 1 {
            return Ok(no_reply_response("objective-wait-call-1"));
        }
        if call > 2 {
            return Ok(text_response("wait-objective-complete"));
        }
        let (name, arguments) = match call {
            0 => (
                "objective_update",
                json!({
                    "objective_id": "objective-wait",
                    "base_revision": 2,
                    "status": "active",
                    "reason": "必须等待已启动的后台任务产生物理终态",
                    "evidence_refs": [],
                    "wait_condition": {
                        "kind": "tool_task",
                        "task_id": "task-wait-42"
                    }
                }),
            ),
            2 => (
                "objective_update",
                json!({
                    "objective_id": "objective-wait",
                    "base_revision": 6,
                    "status": "completed",
                    "reason": "后台任务已经成功结束",
                    "evidence_refs": []
                }),
            ),
            _ => unreachable!("handled terminal response above"),
        };
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("objective-wait-call-{call}"),
                r#type: "function".to_string(),
                func_name: name.to_string(),
                arguments: arguments.to_string(),
            }],
        })
    }
}

#[async_trait::async_trait]
impl Client for ObjectiveCompletingClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 0 {
            assert!(tools.iter().any(|tool| tool.name == "objective_update"));
            // Ordinary work requests expose a stable schema even though
            // Runtime admission allows only objective_update for this
            // bound Objective.
            assert!(tools.iter().any(|tool| tool.name == "objective_amend"));
            assert!(messages
                .iter()
                .any(|message| message.content.contains("(objective-contract")));
            assert!(messages
                .iter()
                .any(|message| message.content.contains("objective-continuation")));
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "complete-objective".to_string(),
                    r#type: "function".to_string(),
                    func_name: "objective_update".to_string(),
                    arguments: json!({
                        "objective_id": "objective-runtime",
                        "base_revision": 2,
                        "status": "completed",
                        "reason": "测试目标已由确定性夹具完成",
                        "evidence_refs": []
                    })
                    .to_string(),
                }],
            });
        }
        assert!(tools.iter().any(|tool| tool.name == "objective_update"));
        assert!(tools.iter().any(|tool| tool.name == "objective_amend"));
        assert!(messages.iter().any(|message|message.role=="user"&&message.content.starts_with("The Runtime persisted your Objective completion decision but has not ended the Objective.")));
        Ok(text_response("objective-complete"))
    }
}
