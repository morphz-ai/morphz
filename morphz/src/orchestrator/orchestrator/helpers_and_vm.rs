use super::*;

pub(in crate::orchestrator::orchestrator) fn recovery_owns_activation(
    mode: crate::memory::WorkerCoordinationMode,
    activation: &ThreadActivationRecord,
    now: chrono::DateTime<Utc>,
) -> bool {
    match mode {
        crate::memory::WorkerCoordinationMode::ExclusiveProcess => true,
        crate::memory::WorkerCoordinationMode::SharedHostLeases => {
            activation.status == ThreadActivationStatus::Running
                && (activation
                    .lease_expires_at
                    .is_none_or(|expires_at| expires_at <= now)
                    || crate::execution::runtime_claimant_is_definitely_dead(
                        activation.claimed_by.as_deref(),
                    ))
        }
        crate::memory::WorkerCoordinationMode::SharedLeases => {
            activation.status == ThreadActivationStatus::Running
                && activation
                    .lease_expires_at
                    .is_none_or(|expires_at| expires_at <= now)
        }
    }
}

pub(in crate::orchestrator::orchestrator) async fn durable_activation_revocation_reason(
    store: &dyn SessionStore,
    activation_id: &str,
    runtime_claimant_id: &str,
) -> Result<Option<String>, DynError> {
    let Some(current) = store.get_thread_activation(activation_id).await? else {
        return Ok(Some(format!(
            "Activation '{activation_id}' no longer exists in durable state"
        )));
    };
    Ok(durable_activation_revocation_reason_for_record(
        &current,
        runtime_claimant_id,
    ))
}

pub(in crate::orchestrator::orchestrator) fn durable_activation_revocation_reason_for_record(
    current: &ThreadActivationRecord,
    runtime_claimant_id: &str,
) -> Option<String> {
    // A successful or failed status can be the outcome committed by this
    // exact evaluation future.  The future still owns required post-commit
    // work (persisted Event dispatch, completion-delivery timer arming and
    // supervisor wakes), so treating its own terminal commit as revocation
    // cancels the durable/live handoff halfway through.  Duplicate work from
    // a stale owner remains fenced by the immutable activation outcome.
    if matches!(
        current.status,
        ThreadActivationStatus::Succeeded | ThreadActivationStatus::Failed
    ) {
        return None;
    }
    if current.status != ThreadActivationStatus::Running {
        return Some(format!(
            "Activation '{activation_id}' durable status changed to {}",
            current.status.as_str(),
            activation_id = current.id,
        ));
    }
    if current.claimed_by.as_deref() != Some(runtime_claimant_id) {
        return Some(format!(
            "Activation '{activation_id}' durable ownership moved from Runtime '{runtime_claimant_id}' to '{}'",
            current.claimed_by.as_deref().unwrap_or("unclaimed"),
            activation_id = current.id,
        ));
    }
    None
}

/// Each new publication has its own identity, independent of wall-clock
/// precision, Context, Provider generation and physical Model Attempt. A later
/// notice must remain distinct from a committed reply; existing Activation
/// fences still suppress duplicate outcomes. Retries reuse the immutable Event.
pub(in crate::orchestrator::orchestrator) fn new_publication_event_id(
    kind: &str,
) -> Result<String, DynError> {
    static NEXT_PUBLICATION: AtomicU64 = AtomicU64::new(0);
    let mut bytes = [0_u8; 24];
    getrandom::fill(&mut bytes[..16]).map_err(|error| {
        format!("Failed to generate Runtime Event publication identity: {error}")
    })?;
    bytes[16..].copy_from_slice(
        &NEXT_PUBLICATION
            .fetch_add(1, Ordering::Relaxed)
            .to_be_bytes(),
    );
    // 128 random bits protect separate processes; the 64-bit counter also makes
    // same-process uniqueness independent of entropy/timer resolution. Encoding
    // all 24 bytes keeps every current publication prefix within 64 characters.
    Ok(format!(
        "{kind}_{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    ))
}

pub(in crate::orchestrator::orchestrator) fn delivery_flush_timer_id(session_id: &str) -> String {
    let digest = Sha256::digest(format!("delivery-flush:{session_id}").as_bytes());
    format!("delivery-flush:{digest:x}")
}

pub(in crate::orchestrator::orchestrator) fn delivery_flush_event_id(
    timer_id: &str,
    generation: u64,
) -> String {
    let digest = Sha256::digest(format!("{timer_id}:{generation}").as_bytes());
    format!("delivery_ready_{digest:x}")
}

pub(in crate::orchestrator::orchestrator) fn delivery_flush_reply_event_id(
    timer_id: &str,
    generation: u64,
) -> String {
    let digest = Sha256::digest(format!("delivery-reply:{timer_id}:{generation}").as_bytes());
    format!("delivery_reply_{digest:x}")
}

pub(in crate::orchestrator::orchestrator) fn delivery_flush_timestamp(
    timer: &RuntimeTimerRecord,
) -> chrono::DateTime<Utc> {
    timer
        .payload
        .get("latest_pending_at")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|timestamp| timestamp.with_timezone(&Utc))
        .unwrap_or(timer.created_at)
}

pub(in crate::orchestrator::orchestrator) fn activation_admission_key(
    activation: &ThreadActivationRecord,
    trigger: &Event,
) -> AdmissionKey {
    activation_admission_key_for_class(activation, activation_admission_class(trigger))
}

pub(in crate::orchestrator::orchestrator) fn activation_admission_class(
    trigger: &Event,
) -> AdmissionClass {
    if crate::event::is_input_event(trigger) {
        AdmissionClass::InteractiveControl
    } else if trigger.topic == "chat/thread_completion_ready" {
        AdmissionClass::Delivery
    } else if trigger.payload.get("objective_id").is_some()
        || trigger.payload.get("objective_evaluation_id").is_some()
        || trigger.topic.starts_with("objective/")
    {
        AdmissionClass::Objective
    } else if trigger
        .payload
        .get("runtime_maintenance")
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
        || matches!(
            trigger.topic.as_str(),
            "runtime/context_maintenance" | "chat/context_maintenance"
        )
    {
        AdmissionClass::Maintenance
    } else if trigger.topic == "chat/schedule_due" || trigger.payload.get("schedule_id").is_some() {
        AdmissionClass::ScheduledBackground
    } else {
        // Ordinary tool/background wakes are not interactive merely because
        // they eventually deliver to a Session. Their completed result enters
        // the Delivery Router; only complex batches use the reserved Composer lane.
        AdmissionClass::ScheduledBackground
    }
}

pub(in crate::orchestrator::orchestrator) fn activation_admission_key_for_class(
    activation: &ThreadActivationRecord,
    class: AdmissionClass,
) -> AdmissionKey {
    AdmissionKey::new(
        activation.id.clone(),
        activation.agent_id.clone(),
        activation.context_id.clone(),
        activation.session_id.clone(),
        class,
        activation.created_at.timestamp_millis(),
    )
}

pub(in crate::orchestrator::orchestrator) fn persisted_context_view_manifest(
    assistant_call: &Event,
) -> Result<Option<ContextViewManifest>, DynError> {
    let Some(value) = assistant_call.payload.get("context_view_manifest") else {
        // A pre-manifest non-Recall plan can still be recovered because its
        // physical side effects do not inspect model-visible history. Recall
        // is different: treating a missing boundary as `None` would silently
        // expand the recovered model call to the current Context. Fail closed
        // instead of reintroducing time-travel during restart recovery.
        if assistant_call_selects_tool(assistant_call, "recall") {
            return Err(format!(
                "persisted assistant_call '{}' selected Recall without a Context View manifest; restart from a fresh Evaluation",
                assistant_call.id
            )
            .into());
        }
        return Ok(None);
    };
    serde_json::from_value::<ContextViewManifest>(value.clone())
        .map(Some)
        .map_err(|error| {
            format!(
                "persisted assistant_call '{}' has an invalid Context View manifest: {error}",
                assistant_call.id
            )
            .into()
        })
}

pub(in crate::orchestrator::orchestrator) fn assistant_call_selects_tool(
    assistant_call: &Event,
    expected_name: &str,
) -> bool {
    // Inspect every assistant-call representation we have emitted. Some old
    // Events kept the full transcript or only the continuation envelope; an
    // empty modern field must not hide Recall in one of those legacy fields
    // during crash recovery.
    [
        "tool_calls",
        "continuation_tool_calls",
        "transcript_tool_calls",
    ]
    .into_iter()
    .filter_map(|field| assistant_call.payload.get(field))
    .filter_map(serde_json::Value::as_array)
    .flatten()
    .any(|call| {
        call.get("name")
            .and_then(|value| value.as_str())
            .or_else(|| {
                call.get("function")
                    .and_then(|value| value.get("name"))
                    .and_then(|value| value.as_str())
            })
            == Some(expected_name)
    })
}

pub(in crate::orchestrator::orchestrator) fn event_contains_physical_tool_plan(
    event: &Event,
) -> bool {
    let calls = if event.topic == "chat/assistant_call" {
        event.payload.get("tool_calls")
    } else if event.topic == "runtime/tool_calls_selected" {
        event.payload.get("calls")
    } else {
        None
    };
    calls
        .and_then(|value| value.as_array())
        .is_some_and(|calls| {
            calls.iter().any(|call| {
                let name = call
                    .get("name")
                    .and_then(|value| value.as_str())
                    .or_else(|| {
                        call.get("function")
                            .and_then(|value| value.get("name"))
                            .and_then(|value| value.as_str())
                    });
                name.is_some_and(|name| !is_chat_cognitive_tool(name))
            })
        })
}

pub(in crate::orchestrator::orchestrator) fn activation_lease_timer_id(
    activation_id: &str,
) -> String {
    format!("activation-lease:{activation_id}")
}

pub(in crate::orchestrator::orchestrator) fn thread_wait_timer_id(thread_id: &str) -> String {
    format!("thread-wait:{thread_id}")
}

pub(in crate::orchestrator::orchestrator) fn next_thread_wait_generation() -> u64 {
    static NEXT_GENERATION: AtomicU64 = AtomicU64::new(0);
    let wall_clock = Utc::now()
        .timestamp_nanos_opt()
        .and_then(|value| u64::try_from(value).ok())
        .unwrap_or(1);
    let mut current = NEXT_GENERATION.load(Ordering::Relaxed);
    loop {
        let next = wall_clock.max(current.saturating_add(1));
        match NEXT_GENERATION.compare_exchange_weak(
            current,
            next,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return next,
            Err(actual) => current = actual,
        }
    }
}

/// Unique fencing identity for one Runtime instance. The sequence handles
/// multiple builders in one process; the time component also distinguishes a
/// newly-started process if the operating system reuses its PID.
pub(in crate::orchestrator::orchestrator) fn new_runtime_claimant_id() -> String {
    static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(0);
    let mut random = [0_u8; 16];
    let nonce = if getrandom::fill(&mut random).is_ok() {
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos().to_string())
            .unwrap_or_default()
    };
    let sequence = NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed);
    format!("runtime:{}:{nonce}:{sequence}", std::process::id())
}

pub(in crate::orchestrator::orchestrator) fn prompt_pressure_measurement_from_event(
    event: &Event,
) -> Option<PromptPressureMeasurement> {
    let pressure = event.payload.get("pressure")?;
    if pressure.get("token_scope")?.as_str()? != "full-work-prompt" {
        return None;
    }
    let context_version = event.payload.get("context_snapshot_version")?.as_u64()?;
    let tokens = usize::try_from(pressure.get("estimated_tokens")?.as_u64()?).ok()?;
    let source = pressure.get("token_source")?.as_str()?.to_string();
    let model = pressure.get("token_model")?.as_str()?.to_string();
    let accuracy = match pressure.get("token_accuracy")?.as_str()? {
        "exact" => PromptTokenAccuracy::Exact,
        "local-tokenizer-estimate" => PromptTokenAccuracy::LocalTokenizerEstimate,
        "usage-calibrated-estimate" => PromptTokenAccuracy::UsageCalibratedEstimate,
        _ => PromptTokenAccuracy::HeuristicEstimate,
    };
    Some(PromptPressureMeasurement {
        count: PromptTokenCount {
            tokens,
            source,
            model,
            accuracy,
            base_estimate_tokens: tokens,
            calibration_key: None,
            calibration_shape: None,
        },
        context_version,
    })
}

/// Carries an `infer` back to the model the way an ordinary turn goes.
///
/// It deliberately holds no model client of its own: routing through the
/// Orchestrator is what makes `infer` inherit provider admission, queueing and
/// the attempt deadline instead of quietly opening a second, ungoverned channel.
pub(in crate::orchestrator::orchestrator) struct OrchestratorInference {
    pub(in crate::orchestrator::orchestrator) orchestrator: std::sync::Weak<Orchestrator>,
    pub(in crate::orchestrator::orchestrator) session_id: String,
    pub(in crate::orchestrator::orchestrator) attempt_id: String,
}

pub(in crate::orchestrator::orchestrator) struct OrchestratorPlanExecutor {
    pub(in crate::orchestrator::orchestrator) orchestrator: std::sync::Weak<Orchestrator>,
    pub(in crate::orchestrator::orchestrator) route: PlanExecutionRoute,
}

/// Keeps a spawned PlanExecution subordinate to the model tool call that
/// created it. `JoinHandle` normally detaches on drop; durable plans must not
/// continue executing after their owning Evaluation has been cancelled.
pub(in crate::orchestrator::orchestrator) struct AbortPlanTaskOnDrop(
    pub(in crate::orchestrator::orchestrator) Option<tokio::task::AbortHandle>,
);

impl Drop for AbortPlanTaskOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

#[async_trait::async_trait]
impl crate::sexpr_eval::RuntimePlanExecutor for OrchestratorPlanExecutor {
    async fn execute_plan(
        &self,
        program: crate::sexpr_eval::Program,
    ) -> PlanExecutionResult<serde_json::Value> {
        let orchestrator = self
            .orchestrator
            .upgrade()
            .ok_or("Runtime is shut down and cannot continue PlanExecution")?;
        let route = self.route.clone();

        // A Runtime-owned eval may itself execute tools. Running that durable
        // plan inline would poll its complete tool pipeline below the already
        // scoped outer tool pipeline. Besides coupling two scheduler layers,
        // the resulting nested async state exhausts Tokio's default worker
        // stack for otherwise small programs. A task boundary gives the Plan
        // its own scheduler stack while this abort guard preserves structured
        // cancellation instead of detaching it from the owning Evaluation.
        let task =
            tokio::spawn(async move { orchestrator.execute_durable_plan(route, program).await });
        let mut abort_on_drop = AbortPlanTaskOnDrop(Some(task.abort_handle()));
        let result = task
            .await
            .map_err(|error| format!("PlanExecution task failed: {error}"))?;
        abort_on_drop.0.take();
        result
    }
}

pub(in crate::orchestrator::orchestrator) struct OrchestratorPlanCallPlanner {
    pub(in crate::orchestrator::orchestrator) orchestrator: std::sync::Weak<Orchestrator>,
}

#[async_trait::async_trait]
impl PlanCallPlanner for OrchestratorPlanCallPlanner {
    async fn plan_call(
        &self,
        plan: &PlanExecutionRecord,
        effect: &crate::sexpr_eval::PlanEffect,
        effect_tool_call_id: &str,
    ) -> PlanExecutionResult<NewExecutionJob> {
        let orchestrator = self
            .orchestrator
            .upgrade()
            .ok_or("Runtime is shut down and cannot plan a Yao call")?;
        crate::tool::CURRENT_SESSION_ID
            .scope(
                plan.session_id.clone(),
                orchestrator.plan_execution_job(plan, effect, effect_tool_call_id),
            )
            .await
    }
}

pub(in crate::orchestrator::orchestrator) fn plan_from_resume(
    receipt: PlanResumeReceipt,
) -> PlanExecutionResult<PlanExecutionRecord> {
    match receipt {
        PlanResumeReceipt::Queued(plan) | PlanResumeReceipt::Existing(plan) => Ok(plan),
        PlanResumeReceipt::Conflict {
            current: Some(current),
            ..
        } => Ok(current),
        PlanResumeReceipt::Conflict {
            current: None,
            reason,
        } => Err(reason.into()),
    }
}

#[async_trait::async_trait]
impl crate::sexpr_eval::RuntimeInference for OrchestratorInference {
    async fn infer(
        &self,
        _request: &serde_json::Map<String, serde_json::Value>,
        _declared: Option<&[String]>,
    ) -> Result<String, DynError> {
        Err("Runtime inference requires the admitted PlanEffect result type".into())
    }

    async fn infer_typed(
        &self,
        request: &serde_json::Map<String, serde_json::Value>,
        declared: Option<&[String]>,
        result: &crate::sexpr_eval::InferResultKind,
    ) -> Result<String, DynError> {
        let orchestrator = self
            .orchestrator
            .upgrade()
            .ok_or("The Runtime has shut down and cannot complete infer")?;
        let mut evidence = serde_json::Map::new();
        for (key, value) in request {
            if key != "program" {
                evidence.insert(key.clone(), value.clone());
            }
        }
        let program = request
            .get("program")
            .and_then(serde_json::Value::as_str)
            .ok_or("infer requires one complete Yao program")?;
        static NEXT_INLINE_INFER: AtomicU64 = AtomicU64::new(0);
        let infer_id = format!(
            "{}_infer_{}",
            self.attempt_id,
            NEXT_INLINE_INFER.fetch_add(1, Ordering::Relaxed)
        );
        let parent_route = orchestrator.activation_route(&self.attempt_id);
        let mut return_binding = crate::session_io::response::ReturnBinding::new(
            parent_route
                .as_ref()
                .map(|route| route.thread_id.as_str())
                .unwrap_or(&self.session_id),
            parent_route
                .as_ref()
                .map(|route| route.thread_generation)
                .unwrap_or(0),
            &infer_id,
            parent_route
                .as_ref()
                .is_some_and(|route| !route.response_annotations.is_off()),
        )
        .with_native_output();
        let is_program = matches!(
            result,
            crate::sexpr_eval::InferResultKind::Yao {
                ty: crate::yao::Type::Program { .. },
                ..
            }
        );
        return_binding.format = crate::session_io::OutputFormat {
            id: "morphz.data".into(),
            version: "1".into(),
            encoding: if is_program { "utf8" } else { "json" }.into(),
            schema_hash: None,
            contract_hash: None,
        };
        if let crate::sexpr_eval::InferResultKind::Json {
            ty, definitions, ..
        } = result
        {
            return_binding.body_value_schema =
                Some(crate::yao::json::json_schema(ty, definitions)?);
        }
        let prompt = {
            let captures = request
                .get("captures")
                .filter(|value| value.as_object().is_some_and(|values| !values.is_empty()))
                .map(|value| {
                    format!(
                        "\nThe Yao source explicitly authorizes these immutable lexical captures for this ownership boundary; no unlisted parent binding is available:\n{}\n",
                        serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string())
                    )
                })
                .unwrap_or_default();
            let type_definitions = request
                .get("type_definitions")
                .filter(|value| value.as_object().is_some_and(|values| !values.is_empty()))
                .map(|value| {
                    format!(
                        "\nNamed types declared by the containing Yao source are provided below as schema metadata. They contain no parent binding values:\n{}\n",
                        serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string())
                    )
                })
                .unwrap_or_default();
            format!(
                "This is not a user message. It is a model-owned Yao Evaluation requested when a Runtime-owned parent reached (infer ...). Evaluate the complete Yao program below according to the single Yao Language Card in Context Encoding. Interpret its operators and control structure as the program to execute; do not reduce it to a task field or merely describe it. Runtime has not pre-evaluated the BODY. You may call only the tools offered for this Evaluation. Once you return a final body without a tool call, that body is decoded and type-checked as the terminal value before the parent resumes. Do not address the user.{}{}\n{}",
                captures, type_definitions, program
            )
        };
        let mut messages = vec![
            Message {
                role: "system".into(),
                content: crate::session_io::response::CONTRACT.into(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            Message {
                role: "user".to_string(),
                content: format!("{prompt}\n{}", return_binding.expression()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
        ];
        let context_id = orchestrator.context_id_for_session(&self.session_id)?;
        let stored = orchestrator
            .resolve_model_visible_attachment_metadata(
                &context_id,
                &serde_json::Value::Object(evidence.clone()),
            )
            .await?;
        if let Some(message) = crate::model_input::attachment_message_from_metadata(
            &orchestrator.message_attachment_root,
            &stored,
            orchestrator.model_input_config.request_limits(),
        )
        .await?
        {
            messages.push(message);
        }
        // `eval` is absent from this set, so a model-owned Evaluation cannot
        // create an untracked recursive Runtime call. A Yao Program Value may
        // still return control to either evaluator, but only through typed
        // admission, persistence, explicit `run`, and the shared finite
        // nesting/work budgets. What remains here is the same Tool gate the
        // Yao analyzer applied to the complete BODY.
        // The deployment gate is the outer bound; a program's declaration can
        // only narrow it further. Both cuts are applied here so the model is
        // never shown a tool that execution below would refuse.
        let callable = crate::sexpr_eval::effective_callable_tools(
            orchestrator.registry.as_ref(),
            &orchestrator.orchestrator_config.eval_callable_tools,
        )
        .into_iter()
        .filter(|name| declared.is_none_or(|list| list.iter().any(|tool| tool == name)))
        .collect::<Vec<_>>();
        let original_tools = orchestrator
            .registry
            .definitions()
            .into_iter()
            .filter(|definition| callable.contains(&definition.name))
            .collect::<Vec<_>>();
        // One stable, model-facing projection for this child. Business tools
        // and their original validators are never replaced or widened.
        let tools = crate::session_io::native::model_tools(&original_tools)?;

        for round in 0..crate::sexpr_eval::MAX_INFER_ROUNDS {
            let request_policy = orchestrator
                .effective_model_request_policy(&self.session_id, &self.attempt_id)
                .await?;
            let ModelCompletion {
                reported_tokens: _,
                response: raw_response,
                provider_continuation,
                native_response,
                legacy_v2_return: _,
            } = orchestrator
                .request_model_completion_with_policy(
                    &self.session_id,
                    &format!("{infer_id}_round_{round}"),
                    ModelCompletionInput {
                        retained_images: &[],
                        peer_activations: &[],
                        history_page: None,
                        cost_view: None,
                        messages: messages.clone(),
                        tools: tools.clone(),
                        prompt_measurement: None,
                        internal_return: Some(InternalInferReturn {
                            binding: &return_binding,
                            parent_attempt_id: &self.attempt_id,
                        }),
                    },
                    &request_policy,
                )
                .await
                .map_err(|error| -> DynError { Box::new(error) })?;
            let evidence =
                native_response.ok_or("Internal infer completion is missing its native binding")?;
            let response = crate::session_io::native::decode_messages(
                &raw_response,
                &evidence.messages,
                &evidence.binding,
                &infer_id,
            )?
            .response;
            // Answering without calling a tool is what yields the value. The
            // `reply` contract is deliberately not reused: it means "send this
            // to the user", and what is waiting here is a program.
            if response.tool_calls.is_empty() {
                return Ok(response.content);
            }
            if round + 1 == crate::sexpr_eval::MAX_INFER_ROUNDS {
                return Err(format!(
                    "infer called tools without producing a value for {} consecutive rounds; narrow :task or gather evidence with call before invoking infer",
                    crate::sexpr_eval::MAX_INFER_ROUNDS
                )
                .into());
            }
            if let Some(provider_continuation) = provider_continuation {
                messages.push(provider_continuation_message(provider_continuation)?);
            }
            messages.push(Message {
                role: "assistant".to_string(),
                content: raw_response.content.clone(),
                name: None,
                tool_call_id: None,
                tool_calls: Some(
                    raw_response
                        .tool_calls
                        .iter()
                        .map(|call| crate::llm::ToolCall {
                            id: call.id.clone(),
                            r#type: call.r#type.clone(),
                            function: crate::llm::FunctionCall {
                                name: call.func_name.clone(),
                                arguments: call.arguments.clone(),
                            },
                        })
                        .collect(),
                ),
            });
            for call in &response.tool_calls {
                // Run through the Registry so each tool keeps its own jail and
                // path checks. Anything outside the gate is refused rather than
                // executed, exactly as a `call` node would be.
                let outcome = match orchestrator.registry.get(&call.func_name) {
                    Some(_) if crate::session_io::native::parse_tool_arguments(&call.arguments).is_err() => {
                        crate::tool::ToolExecutionResult::text(
                            "Tool execution rejected: INVALID_TOOL_ARGUMENTS. This call was not executed; supply a valid JSON object matching the original tool definition."
                        )
                    }
                    Some(tool) if callable.contains(&call.func_name) => tool
                        .execute_result(&call.arguments)
                        .await
                        .unwrap_or_else(|error| {
                            crate::tool::ToolExecutionResult::text(format!(
                                "Tool execution failed: {error}"
                            ))
                        }),
                    _ => crate::tool::ToolExecutionResult::text(format!(
                        "Tool execution rejected: tool '{}' is not callable from infer",
                        call.func_name
                    )),
                };
                messages.push(Message {
                    role: "tool".to_string(),
                    content: outcome.text,
                    name: Some(call.func_name.clone()),
                    tool_call_id: Some(call.id.clone()),
                    tool_calls: None,
                });
                if !outcome.model_attachments.is_empty() {
                    messages.push(attachment_message(outcome.model_attachments)?);
                }
            }
        }
        Err("infer did not produce a value within its budget".into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(in crate::orchestrator::orchestrator) struct ModelVisibleAttachmentReference {
    pub(in crate::orchestrator::orchestrator) id: String,
    pub(in crate::orchestrator::orchestrator) sha256: String,
    pub(in crate::orchestrator::orchestrator) source_event_id: String,
}

pub(in crate::orchestrator::orchestrator) fn model_visible_attachment_references(
    value: &serde_json::Value,
) -> Vec<ModelVisibleAttachmentReference> {
    fn visit(
        value: &serde_json::Value,
        seen: &mut HashSet<ModelVisibleAttachmentReference>,
        output: &mut Vec<ModelVisibleAttachmentReference>,
    ) {
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    visit(item, seen, output);
                }
            }
            serde_json::Value::Object(object) => {
                if let (Some(id), Some(sha256), Some(source_event_id)) = (
                    object.get("id").and_then(serde_json::Value::as_str),
                    object.get("sha256").and_then(serde_json::Value::as_str),
                    object
                        .get("source_event_id")
                        .and_then(serde_json::Value::as_str),
                ) {
                    let reference = ModelVisibleAttachmentReference {
                        id: id.to_string(),
                        sha256: sha256.to_string(),
                        source_event_id: source_event_id.to_string(),
                    };
                    if seen.insert(reference.clone()) {
                        output.push(reference);
                    }
                }
                for child in object.values() {
                    visit(child, seen, output);
                }
            }
            _ => {}
        }
    }

    let mut seen = HashSet::new();
    let mut output = Vec::new();
    visit(value, &mut seen, &mut output);
    output
}

pub(in crate::orchestrator::orchestrator) fn context_tx_output_succeeded(event: &Event) -> bool {
    if event
        .payload
        .get("tool_name")
        .and_then(|value| value.as_str())
        != Some("context_tx")
    {
        return false;
    }
    event
        .payload
        .get("text")
        .and_then(|value| value.as_str())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .is_some_and(|value| {
            value.get("status").and_then(|status| status.as_str()) == Some("committed")
        })
}

pub(in crate::orchestrator::orchestrator) fn infer_tool_status(text: &str) -> &'static str {
    if text.starts_with("Tool execution failed:")
        || text.starts_with("Execution failed:")
        || text.starts_with("System error:")
        // Legacy persisted output compatibility. New producers emit English.
        || text.starts_with("执行失败:")
        || text.starts_with("系统报错:")
        // Legacy persisted output compatibility. New producers emit English.
        || text.starts_with("系统报错：")
    {
        "error"
    // Legacy persisted output compatibility. New producers emit English.
    } else if text.starts_with("Tool execution timed out") || text.starts_with("执行超时:") {
        "timeout"
    // Legacy persisted output compatibility. New producers emit English.
    } else if text.starts_with("Tool execution rejected:") || text.starts_with("执行拒绝:") {
        "rejected"
    } else {
        "success"
    }
}

pub(in crate::orchestrator::orchestrator) fn lost_tool_output(
    metadata: &ToolTaskMetadata,
    reason: &str,
) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(metadata.context_id.clone())),
        ("session_id".to_string(), json!(metadata.session_id.clone())),
        ("attempt_id".to_string(), json!(metadata.attempt_id.clone())),
        (
            "tool_call_id".to_string(),
            json!(metadata.tool_call_id.clone()),
        ),
        (
            "caused_by".to_string(),
            json!(metadata.tool_call_id.clone()),
        ),
        ("tool_name".to_string(), json!(metadata.tool_name.clone())),
        ("target_id".to_string(), json!(metadata.target_id.clone())),
        ("tool_status".to_string(), json!("lost")),
        (
            "wake_policy".to_string(),
            json!(if metadata.wake_on_output {
                "immediate"
            } else {
                "none"
            }),
        ),
        ("output_empty".to_string(), json!(false)),
        ("text".to_string(), json!(reason)),
    ]);
    if let Some(route) = &metadata.activation_route {
        stamp_response_annotation_route(&mut payload, route);
        payload.insert("thread_id".to_string(), json!(route.thread_id));
        if let Some(principal_id) = &route.initiating_principal_id {
            payload.insert("principal_id".to_string(), json!(principal_id));
        }
        payload.insert("activation_id".to_string(), json!(route.activation_id));
        payload.insert("root_turn_id".to_string(), json!(route.root_turn_id));
        payload.insert(
            "trigger_event_id".to_string(),
            json!(route.trigger_event_id),
        );
        payload.insert(
            "trigger_sequence".to_string(),
            json!(route.trigger_sequence),
        );
    }
    if let Some(group_id) = &metadata.action_group_id {
        payload.insert("action_group_id".to_string(), json!(group_id));
    }
    if let Some(job) = &metadata.execution_job {
        stamp_execution_route_facts(
            &mut payload,
            &job.target_id,
            &job.record.request,
            job.record.claimed_by.as_deref(),
        );
    }
    Event::new(
        metadata.output_id.clone(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    )
}

pub(in crate::orchestrator::orchestrator) fn action_group_member_status(
    output: &Event,
) -> ActionGroupMemberStatus {
    match output
        .payload
        .get("tool_status")
        .and_then(|value| value.as_str())
    {
        Some("success" | "committed" | "guarded" | "existing") => {
            ActionGroupMemberStatus::Succeeded
        }
        Some("cancelled") => ActionGroupMemberStatus::Cancelled,
        Some("lost") => ActionGroupMemberStatus::Lost,
        Some("skipped") => ActionGroupMemberStatus::Skipped,
        Some("error" | "failed" | "timeout" | "rejected") | None => ActionGroupMemberStatus::Failed,
        Some(_) => ActionGroupMemberStatus::Succeeded,
    }
}

pub(in crate::orchestrator::orchestrator) async fn recover_action_group_from_durable_events(
    context_engine: &ContextEngine,
    group: &ActionGroupRecord,
    groups: &dyn ActionGroupStore,
) -> Result<usize, DynError> {
    let source = context_engine
        .find_event(&group.context_id, &group.assistant_call_event_id)
        .await?;
    if plan_children::uses_plan_group_recovery(group, source.as_ref())? {
        return Ok(0);
    }
    let durable_attempt_id = group
        .assistant_call_event_id
        .strip_prefix("call_")
        .ok_or_else(|| {
            format!(
                "Action Group '{}' has assistant_call_event_id '{}' that does not match the deterministic format",
                group.id, group.assistant_call_event_id
            )
        })?;
    let selected_event_id = format!("tool_calls_selected_{durable_attempt_id}");
    let Some(selected) = context_engine
        .find_event(&group.context_id, &selected_event_id)
        .await?
    else {
        return Err(format!(
            "Action Group '{}' is missing tool-selection Event '{}'",
            group.id, selected_event_id
        )
        .into());
    };
    let members = groups.list_action_group_members(&group.id).await?;
    let mut evidence = HashMap::from([(selected.id.clone(), selected)]);
    for member in &members {
        if member.status.is_terminal() {
            continue;
        }
        let result_id = format!("output_{}_{}", group.activation_id, member.tool_call_id);
        if let Some(result) = context_engine
            .find_event(&group.context_id, &result_id)
            .await?
        {
            evidence.insert(result.id.clone(), result);
        }
    }
    recover_action_group_from_prefetched_events(group, groups, &members, &evidence).await
}

pub(in crate::orchestrator::orchestrator) async fn recover_action_group_from_prefetched_events(
    group: &ActionGroupRecord,
    groups: &dyn ActionGroupStore,
    members: &[ActionGroupMemberRecord],
    evidence: &HashMap<String, Event>,
) -> Result<usize, DynError> {
    if plan_children::uses_plan_group_recovery(group, evidence.get(&group.assistant_call_event_id))?
    {
        return Ok(0);
    }
    let durable_attempt_id = group
        .assistant_call_event_id
        .strip_prefix("call_")
        .ok_or_else(|| {
            format!(
                "Action Group '{}' has assistant_call_event_id '{}' that does not match the deterministic format",
                group.id, group.assistant_call_event_id
            )
        })?;
    let selected_event_id = format!("tool_calls_selected_{durable_attempt_id}");
    let selected = evidence.get(&selected_event_id).ok_or_else(|| {
        format!(
            "Action Group '{}' is missing tool-selection Event '{}'",
            group.id, selected_event_id
        )
    })?;
    let Some(wake_policy) = selected
        .payload
        .get("action_group_wake_policy")
        .and_then(serde_json::Value::as_str)
    else {
        tracing::warn!(
            action_group_id = %group.id,
            selected_event_id = %selected.id,
            event_code = "orchestrator.action_group.legacy_recovery_deferred",
            "Legacy Action Group lacks an explicit durable wake policy; leaving it for Activation replay rather than guessing its continuation semantics"
        );
        return Ok(0);
    };
    let settled = recovered_action_group_settled_event(group, selected, wake_policy)?;
    let mut committed = 0usize;
    for member in members {
        if member.status.is_terminal() {
            continue;
        }
        let result_id = format!("output_{}_{}", group.activation_id, member.tool_call_id);
        let Some(result) = evidence.get(&result_id) else {
            continue;
        };
        let commit = groups
            .commit_action_group_member_result(
                &group.id,
                &member.tool_call_id,
                action_group_member_status(result),
                result,
                &settled,
            )
            .await?;
        if !commit.existing {
            committed = committed.saturating_add(1);
        }
    }
    Ok(committed)
}

// Event construction lists all causal coordinates explicitly to prevent accidental ambient routing.
#[allow(clippy::too_many_arguments)]
pub(in crate::orchestrator::orchestrator) fn action_group_settled_event(
    group_id: &str,
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    member_count: usize,
    route: &ActivationRoute,
    objective: Option<&crate::objective::ActiveObjectiveEvaluation>,
    wake_on_output: bool,
) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("action_group_id".to_string(), json!(group_id)),
        ("member_count".to_string(), json!(member_count)),
        ("thread_id".to_string(), json!(route.thread_id)),
        ("activation_id".to_string(), json!(route.activation_id)),
        ("root_turn_id".to_string(), json!(route.root_turn_id)),
        (
            "trigger_event_id".to_string(),
            json!(route.trigger_event_id),
        ),
        (
            "trigger_sequence".to_string(),
            json!(route.trigger_sequence),
        ),
        (
            "wake_policy".to_string(),
            json!(if wake_on_output {
                "direct_signal"
            } else {
                "none"
            }),
        ),
    ]);
    if let Some(objective) = objective {
        objective.stamp_route(&mut payload);
    }
    if let Some(principal_id) = &route.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    Event::new(
        format!("action_group_settled_{group_id}"),
        "Runtime-ActionScheduler".to_string(),
        "runtime_control".to_string(),
        "runtime/action_group_settled".to_string(),
        payload,
    )
}

pub(in crate::orchestrator::orchestrator) fn recovered_action_group_settled_event(
    group: &ActionGroupRecord,
    selected: &Event,
    wake_policy: &str,
) -> Result<Event, DynError> {
    if !matches!(wake_policy, "direct_signal" | "none") {
        return Err(format!(
            "Action Group '{}' has invalid persisted wake policy '{}'",
            group.id, wake_policy
        )
        .into());
    }
    let required_str = |key: &str| -> Result<String, DynError> {
        selected
            .payload
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| {
                format!(
                    "Action Group '{}' tool-selection Event '{}' is missing '{}'",
                    group.id, selected.id, key
                )
                .into()
            })
    };
    let context_id = required_str("context_id")?;
    let session_id = required_str("session_id")?;
    let activation_id = required_str("activation_id")?;
    let thread_id = required_str("thread_id")?;
    if context_id != group.context_id
        || session_id != group.session_id
        || activation_id != group.activation_id
        || thread_id != group.thread_id
    {
        return Err(format!(
            "Action Group '{}' and tool-selection Event '{}' have inconsistent causal routes",
            group.id, selected.id
        )
        .into());
    }
    let root_turn_id = required_str("root_turn_id")?;
    let trigger_event_id = required_str("trigger_event_id")?;
    let trigger_sequence = selected
        .payload
        .get("trigger_sequence")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| {
            format!(
                "Action Group '{}' tool-selection Event '{}' is missing trigger_sequence",
                group.id, selected.id
            )
        })?;
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(group.context_id)),
        ("session_id".to_string(), json!(group.session_id)),
        ("attempt_id".to_string(), json!(group.activation_id)),
        ("action_group_id".to_string(), json!(group.id)),
        ("member_count".to_string(), json!(group.member_count)),
        ("thread_id".to_string(), json!(group.thread_id)),
        ("activation_id".to_string(), json!(group.activation_id)),
        ("root_turn_id".to_string(), json!(root_turn_id)),
        ("trigger_event_id".to_string(), json!(trigger_event_id)),
        ("trigger_sequence".to_string(), json!(trigger_sequence)),
        ("wake_policy".to_string(), json!(wake_policy)),
    ]);
    if let Some(principal_id) = selected
        .payload
        .get("principal_id")
        .and_then(serde_json::Value::as_str)
    {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    if let Some(objective_id) = &group.objective_id {
        payload.insert("objective_id".to_string(), json!(objective_id));
    }
    if let Some(evaluation_id) = &group.objective_evaluation_id {
        payload.insert("objective_evaluation_id".to_string(), json!(evaluation_id));
    }
    if let Some(revision) = group.objective_revision {
        payload.insert("objective_revision".to_string(), json!(revision));
    }
    if let Some(route) = crate::objective::ActiveObjectiveEvaluation::from_event(selected) {
        if group.objective_id.as_deref() != Some(route.objective_id.as_str())
            || group.objective_evaluation_id.as_deref() != Some(route.evaluation_id.as_str())
        {
            return Err("Action Group recovery has a mismatched Objective route".into());
        }
        route.stamp_route(&mut payload);
    }
    Ok(Event::new(
        format!("action_group_settled_{}", group.id),
        "Runtime-ActionScheduler".to_string(),
        "runtime_control".to_string(),
        "runtime/action_group_settled".to_string(),
        payload,
    ))
}

pub(in crate::orchestrator::orchestrator) fn unstarted_cancelled_tool_output(
    job: &ExecutionJobRecord,
    thread: Option<&crate::memory::ThreadRecord>,
    reason: &str,
) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(job.context_id)),
        ("session_id".to_string(), json!(job.session_id)),
        ("attempt_id".to_string(), json!(job.activation_id)),
        ("tool_call_id".to_string(), json!(job.tool_call_id)),
        ("caused_by".to_string(), json!(job.tool_call_id)),
        ("tool_name".to_string(), json!(job.tool_name)),
        ("target_id".to_string(), json!(job.target_id)),
        ("tool_status".to_string(), json!("cancelled")),
        ("executed".to_string(), json!(false)),
        ("wake_policy".to_string(), json!("none")),
        ("output_empty".to_string(), json!(false)),
        ("thread_id".to_string(), json!(job.thread_id)),
        ("activation_id".to_string(), json!(job.activation_id)),
        (
            "text".to_string(),
            json!(format!(
                "Physical Action was cancelled before side effects began and was not executed: {reason}"
            )),
        ),
    ]);
    if let Some(principal_id) = &job.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    if let Some(thread) = thread {
        crate::memory::stamp_thread_event_visibility(&mut payload, thread);
    }
    stamp_execution_route_facts(
        &mut payload,
        &job.target_id,
        &job.request,
        job.claimed_by.as_deref(),
    );
    let mut event = Event::new(
        format!("output_cancelled_{}", job.id),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    );
    if let Some(ts) = job.cancel_requested_at {
        event.timestamp = ts;
    }
    event
}

pub(in crate::orchestrator::orchestrator) fn requeued_cancelled_tool_output(
    job: &ExecutionJobRecord,
    thread: Option<&crate::memory::ThreadRecord>,
    reason: &str,
) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(job.context_id)),
        ("session_id".to_string(), json!(job.session_id)),
        ("attempt_id".to_string(), json!(job.activation_id)),
        ("tool_call_id".to_string(), json!(job.tool_call_id)),
        ("caused_by".to_string(), json!(job.tool_call_id)),
        ("tool_name".to_string(), json!(job.tool_name)),
        ("target_id".to_string(), json!(job.target_id)),
        ("tool_status".to_string(), json!("cancelled")),
        ("wake_policy".to_string(), json!("none")),
        ("output_empty".to_string(), json!(false)),
        ("thread_id".to_string(), json!(job.thread_id)),
        ("activation_id".to_string(), json!(job.activation_id)),
        (
            "text".to_string(),
            json!(format!(
                "Physical Action was cancelled while queued after a prior attempt had crossed the side-effect boundary; no replay was started and the prior attempt's external outcome may not have been observed: {reason}"
            )),
        ),
    ]);
    if let Some(started_at) = job.side_effect_started_at {
        payload.insert(
            "prior_side_effect_started_at".to_string(),
            json!(started_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)),
        );
    }
    if let Some(principal_id) = &job.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    if let Some(thread) = thread {
        crate::memory::stamp_thread_event_visibility(&mut payload, thread);
    }
    stamp_execution_route_facts(
        &mut payload,
        &job.target_id,
        &job.request,
        job.claimed_by.as_deref(),
    );
    let mut event = Event::new(
        format!("output_cancelled_{}", job.id),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    );
    if let Some(ts) = job.cancel_requested_at {
        event.timestamp = ts;
    }
    event
}

/// Copies the immutable physical route selected at Job creation into the
/// Event projection. The opaque endpoint reference identifies a Node-local
/// connection profile; credentials are never stored in the Job or Event.
pub(in crate::orchestrator::orchestrator) fn stamp_execution_route_facts(
    payload: &mut serde_json::Map<String, serde_json::Value>,
    target_id: &str,
    request: &serde_json::Value,
    worker_id: Option<&str>,
) {
    payload.insert("target_id".to_string(), json!(target_id));
    let route = request
        .get(crate::execution_target::EXECUTION_ROUTE_REQUEST_KEY)
        .cloned()
        .and_then(|value| {
            serde_json::from_value::<crate::execution_target::ExecutionRouteSnapshot>(value).ok()
        });
    if let Some(route) = route {
        payload.insert("route_id".to_string(), json!(route.route_id));
        payload.insert("target_revision".to_string(), json!(route.target_revision));
        payload.insert("backend_kind".to_string(), json!(route.backend_kind));
        payload.insert(
            "target_policy_digest".to_string(),
            json!(route.policy_digest),
        );
        if let Some(provider_node_id) = route.provider_node_id {
            payload.insert("provider_node_id".to_string(), json!(provider_node_id));
        }
        if let Some(endpoint_ref) = route.endpoint_ref {
            payload.insert("endpoint_ref".to_string(), json!(endpoint_ref));
        }
    }
    if let Some(worker_id) = worker_id {
        payload.insert("worker_id".to_string(), json!(worker_id));
    }
}

/// Freezes the one authoritative parent-join route into the immutable Job
/// request. Plan construction and live physical dispatch must call this same
/// helper before the deterministic Job identity is persisted or replayed.
pub(in crate::orchestrator::orchestrator) fn attach_execution_join_route(
    request: &mut serde_json::Value,
    action_group_id: Option<&str>,
    standalone_signal: bool,
) -> Result<(), DynError> {
    let object = request
        .as_object_mut()
        .ok_or("Physical Execution request is not a JSON object after attaching the join route")?;
    if let Some(group_id) = action_group_id {
        object.insert("_morphz_action_group_id".to_string(), json!(group_id));
    }
    object.insert("_morphz_wake_thread".to_string(), json!(standalone_signal));
    Ok(())
}

/// Recovery adds only dispatch hints to a copy of the immutable trigger.
/// Those hints carry no Evaluation authority and must name this exact owner.
/// Every other payload field remains subject to exact equality.
pub(in crate::orchestrator::orchestrator) fn infer_dispatch_payload_matches(
    persisted: &Event,
    dispatched: &Event,
    activation_id: &str,
) -> bool {
    if persisted.payload == dispatched.payload {
        return true;
    }
    if dispatched
        .payload
        .get("runtime_recovery_activation_id")
        .and_then(serde_json::Value::as_str)
        != Some(activation_id)
        || dispatched.payload.get("runtime_force_evaluation") != Some(&json!(true))
    {
        return false;
    }
    let mut payload = dispatched.payload.clone();
    for key in ["runtime_recovery_activation_id", "runtime_force_evaluation"] {
        if let Some(value) = persisted.payload.get(key) {
            payload.insert(key.to_string(), value.clone());
        } else {
            payload.remove(key);
        }
    }
    payload == persisted.payload
}

pub(in crate::orchestrator::orchestrator) fn extend_exec_output_facts(
    payload: &mut serde_json::Map<String, serde_json::Value>,
    output: &str,
) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(output) else {
        return;
    };
    for key in [
        "execution",
        "process_status",
        "exit_code",
        "task_status",
        "task_id",
        "effective_boundary",
        "artifact_path",
    ] {
        if let Some(value) = value.get(key) {
            payload.insert(key.to_string(), value.clone());
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn delegation_mode_from_arguments(
    arguments: &str,
) -> &str {
    serde_json::from_str::<serde_json::Value>(arguments)
        .ok()
        .and_then(|value| {
            value
                .get("mode")
                .and_then(|mode| mode.as_str())
                .map(ToOwned::to_owned)
        })
        .map(|mode| {
            if mode == "detached" {
                "detached"
            } else {
                "attached"
            }
        })
        .unwrap_or("attached")
}

pub(in crate::orchestrator::orchestrator) fn normalized_delegate_key(
    arguments: &str,
) -> Option<String> {
    let value = serde_json::from_str::<serde_json::Value>(arguments).ok()?;
    let task = value.get("task")?.as_str()?.trim();
    let success_when = value
        .get("success_when")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .trim();
    let context_scope = value
        .get("context_scope")
        .and_then(|value| value.as_str())
        .unwrap_or("current_session");
    let mode = value
        .get("mode")
        .and_then(|value| value.as_str())
        .unwrap_or("attached");
    let mut selection: crate::model_selection::ModelSelection =
        serde_json::from_value(value.clone()).ok()?;
    selection.normalize().ok()?;
    serde_json::to_string(&(task, success_when, context_scope, mode, selection)).ok()
}

pub(in crate::orchestrator::orchestrator) fn context_tx_receipt_for_event(
    event: &Event,
) -> ContextTxReceipt {
    if event
        .payload
        .get("tool_name")
        .and_then(|value| value.as_str())
        != Some("context_tx")
    {
        return ContextTxReceipt::None;
    }
    if context_tx_output_succeeded(event) {
        return ContextTxReceipt::Committed;
    }
    ContextTxReceipt::Failed
}

pub(in crate::orchestrator::orchestrator) fn required_payload_str<'a>(
    event: &'a Event,
    key: &str,
) -> Result<&'a str, DynError> {
    event
        .payload
        .get(key)
        .and_then(|value| value.as_str())
        .ok_or_else(|| format!("Event '{}' is missing string field '{}'", event.id, key).into())
}

pub(in crate::orchestrator::orchestrator) fn merge_artifact_transfer_requirements(
    local: Option<crate::permission::ApprovalRequirement>,
    remote: Option<crate::permission::ApprovalRequirement>,
) -> Option<crate::permission::ApprovalRequirement> {
    let mut requirements = [local, remote].into_iter().flatten();
    let mut merged = requirements.next()?;
    for requirement in requirements {
        merged.requested.network |= requirement.requested.network;
        for root in requirement.requested.read_roots {
            if !merged.requested.read_roots.contains(&root) {
                merged.requested.read_roots.push(root);
            }
        }
        for root in requirement.requested.write_roots {
            if !merged.requested.write_roots.contains(&root) {
                merged.requested.write_roots.push(root);
            }
        }
        for name in requirement.requested.secret_env {
            if !merged.requested.secret_env.contains(&name) {
                merged.requested.secret_env.push(name);
            }
        }
        merged.justification.push('；');
        merged.justification.push_str(&requirement.justification);
    }
    Some(merged)
}

#[cfg(test)]
pub(in crate::orchestrator::orchestrator) fn legacy_plan_effect_sequence(
    tool_call_id: &str,
    plan_execution_id: &str,
    recovery_ceiling: u64,
) -> Result<Option<u64>, DynError> {
    for sequence in 1..=recovery_ceiling.max(1) {
        if crate::plan_execution::deterministic_plan_effect_id(plan_execution_id, sequence)?
            == tool_call_id
        {
            return Ok(Some(sequence));
        }
    }
    Ok(None)
}

pub(in crate::orchestrator::orchestrator) fn is_dialogue_trigger(event: &Event) -> bool {
    if event.payload.contains_key("input_destination") {
        return false;
    }
    matches!(
        event.event_type.as_str(),
        TYPE_USER_MESSAGE
            | crate::event::TYPE_SESSION_MESSAGE
            | TYPE_SESSION_SIGNAL
            | TYPE_RUNTIME_WAKE
    ) || event.topic == "chat/dialogue_retry"
}

pub(in crate::orchestrator::orchestrator) fn should_force_final_for_maintenance(
    phase: &str,
    pressure: &str,
    context_tx_available: bool,
) -> bool {
    phase == "work" && pressure == "critical" && !context_tx_available
}

pub(in crate::orchestrator::orchestrator) fn critical_maintenance_transaction_available(
    transactions_used: usize,
) -> bool {
    transactions_used < CRITICAL_MAINTENANCE_TRANSACTION_SAFETY_LIMIT
}

pub(in crate::orchestrator::orchestrator) fn tool_call_activity_preview(
    call: &crate::llm::ToolCallRepr,
) -> serde_json::Value {
    let original_chars = call.arguments.chars().count();
    let mut arguments = serde_json::from_str::<serde_json::Value>(&call.arguments)
        .map(|mut value| {
            redact_sensitive_tool_arguments(&mut value);
            serde_json::to_string_pretty(&value).unwrap_or_else(|_| call.arguments.clone())
        })
        .unwrap_or_else(|_| call.arguments.clone());
    let rendered_chars = arguments.chars().count();
    let truncated = rendered_chars > TOOL_ARGUMENT_PREVIEW_CHARS;
    if truncated {
        arguments = arguments
            .chars()
            .take(TOOL_ARGUMENT_PREVIEW_CHARS)
            .collect::<String>();
        arguments.push_str(&format!(
            "\n… <argument preview truncated; {rendered_chars} characters total>"
        ));
    }
    json!({
        "id": call.id,
        "name": call.func_name,
        "arguments": arguments,
        "arguments_chars": original_chars,
        "truncated": truncated,
    })
}

pub(in crate::orchestrator::orchestrator) fn resolve_preview_physical_target(
    tool: &Arc<dyn Tool>,
    arguments: &str,
    thread_target_id: Option<&str>,
    session_default_target_id: Option<&str>,
) -> Option<(String, Option<String>, Option<String>)> {
    let invocation = crate::execution_target::split_target_argument(arguments).ok()?;
    let routing = tool
        .execution_routing_for_arguments(&invocation.tool_arguments)
        .ok()?;
    if routing == crate::tool::ToolExecutionRouting::ArtifactTransfer {
        let transfer = crate::artifact::transfer_request_from_tool_arguments(
            &invocation.tool_arguments,
            "preview",
        )
        .ok()?;
        return Some((
            transfer.destination.target_id.clone(),
            Some(transfer.source.target_id),
            Some(transfer.destination.target_id),
        ));
    }
    if routing.uses_runtime_host() {
        if invocation.explicit_target && !routing.accepts_explicit_target(&invocation.target_id) {
            return None;
        }
        return Some((
            crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            None,
            None,
        ));
    }
    let effective_target_id = if routing == crate::tool::ToolExecutionRouting::SourceTarget {
        crate::tool::resource_read::source_target(&invocation).ok()?
    } else if invocation.explicit_target {
        invocation.target_id
    } else if let Some(bound_target_id) = thread_target_id {
        bound_target_id.to_string()
    } else if let Some(default_target_id) = session_default_target_id {
        default_target_id.to_string()
    } else {
        crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()
    };
    Some((effective_target_id, None, None))
}

pub(in crate::orchestrator::orchestrator) fn redact_sensitive_tool_arguments(
    value: &mut serde_json::Value,
) {
    match value {
        serde_json::Value::Object(fields) => {
            for (key, value) in fields {
                if is_sensitive_argument_key(key) {
                    *value = serde_json::Value::String("[REDACTED]".to_string());
                } else {
                    redact_sensitive_tool_arguments(value);
                }
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                redact_sensitive_tool_arguments(value);
            }
        }
        _ => {}
    }
}

pub(in crate::orchestrator::orchestrator) fn is_sensitive_argument_key(key: &str) -> bool {
    let normalized = key
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    matches!(
        normalized.as_str(),
        "password"
            | "passwd"
            | "secret"
            | "apikey"
            | "accesstoken"
            | "refreshtoken"
            | "authtoken"
            | "authorization"
            | "cookie"
            | "setcookie"
            | "privatekey"
            | "clientsecret"
    ) || [
        "password",
        "passwd",
        "apikey",
        "accesstoken",
        "refreshtoken",
        "authtoken",
        "privatekey",
        "clientsecret",
    ]
    .iter()
    .any(|suffix| normalized.ends_with(suffix))
}

pub(in crate::orchestrator::orchestrator) fn normalize_context_tx_key(
    context_id: &str,
    arguments: &str,
) -> Result<String, String> {
    let value: serde_json::Value = serde_json::from_str(arguments)
        .map_err(|error| format!("Invalid argument JSON: {error}"))?;
    let transaction = value
        .get("transaction")
        .and_then(|value| value.as_str())
        .ok_or("Missing transaction string")?;
    let canonical = crate::sexpr::parse(transaction)
        .map_err(|error| format!("Invalid transaction S-expression: {error}"))?
        .to_string();
    Ok(format!("{context_id}\u{0}{canonical}"))
}
