use super::*;

impl Orchestrator {
    pub(in crate::orchestrator::orchestrator) async fn publish_model_request_snapshot(
        &self,
        session_id: &str,
        attempt_id: &str,
        context: &ContextView,
        messages: &[Message],
        tools: &[ToolDefinition],
        visible_input_ids: &[String],
    ) {
        if !self
            .bus
            .ephemeral_observation_requested("runtime/model_request_snapshot", session_id)
        {
            return;
        }
        let mut payload = vec![
            ("context_id".to_string(), json!(context.context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("storage".to_string(), json!("ephemeral")),
            ("text".to_string(), json!(context.sexpr)),
            ("messages".to_string(), json!(messages)),
            ("tools".to_string(), json!(tools)),
            ("mind".to_string(), json!(context.state)),
            ("inbox".to_string(), json!(context.observations)),
            ("pressure".to_string(), json!(context.pressure)),
            ("attribution".to_string(), json!(context.attribution)),
            ("turn_budget".to_string(), json!(context.turn_budget)),
            (
                "model_provider_queue_timeout_secs".to_string(),
                json!(self.orchestrator_config.model_provider_queue_timeout_secs),
            ),
            (
                "model_attempt_hard_timeout_secs".to_string(),
                json!(self.orchestrator_config.model_attempt_hard_timeout_secs),
            ),
            ("wake".to_string(), json!(context.wake)),
            ("visible_input_ids".to_string(), json!(visible_input_ids)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        let event_id = match new_publication_event_id("model_request_snapshot") {
            Ok(id) => id,
            Err(error) => {
                tracing::debug!(event_code = "orchestrator.model_request.snapshot_identity_failed", %error, "Failed to create an ephemeral model-request snapshot identity");
                return;
            }
        };
        let event = Event::new(
            event_id,
            "System-ContextKernel".to_string(),
            crate::event::TYPE_PROPOSAL.to_string(),
            "runtime/model_request_snapshot".to_string(),
            payload.into_iter().collect(),
        );
        // Exact physical request bodies exist only for live diagnostics. The
        // durable ModelAttempt stores bounded shape and pressure metadata;
        // scheduler ownership was committed above in activation_signals.
        if let Err(error) = self.bus.publish_ephemeral(event).await {
            tracing::debug!(
                session_id,
                attempt_id,
                error = %error,
                event_code = "orchestrator.model_request_snapshot.publish_failed",
                "Failed to publish the ephemeral physical model-request snapshot"
            );
        }
    }

    pub(in crate::orchestrator::orchestrator) fn activation_route(
        &self,
        attempt_id: &str,
    ) -> Option<ActivationRoute> {
        self.activation_routes
            .get(attempt_id)
            .map(|route| route.clone())
            .or_else(|| {
                attempt_id
                    .split_once("_response_retry_")
                    .and_then(|(base, _)| {
                        self.activation_routes.get(base).map(|route| route.clone())
                    })
            })
    }

    pub(in crate::orchestrator::orchestrator) fn delivery_kind_for_attempt(
        &self,
        attempt_id: &str,
    ) -> &'static str {
        if self
            .activation_route(attempt_id)
            .is_some_and(|route| route.thread_kind == "delivery")
        {
            DELIVERY_KIND_THREAD_DELIVERY
        } else {
            DELIVERY_KIND_TURN_REPLY
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn principal_for_activation_route(
        &self,
        context_id: &str,
        route: Option<&ActivationRoute>,
    ) -> Result<Option<String>, DynError> {
        let Some(route) = route else {
            return Ok(None);
        };
        if route.initiating_principal_id.is_some() {
            return Ok(route.initiating_principal_id.clone());
        }
        for event_id in [&route.trigger_event_id, &route.root_turn_id] {
            if let Some(principal_id) = self
                .context_engine
                .find_event(context_id, event_id)
                .await?
                .and_then(|event| {
                    event
                        .payload
                        .get("principal_id")
                        .and_then(|value| value.as_str())
                        .map(ToOwned::to_owned)
                })
            {
                return Ok(Some(principal_id));
            }
        }
        Ok(None)
    }

    pub(in crate::orchestrator::orchestrator) fn append_activation_route(
        &self,
        attempt_id: &str,
        payload: &mut Vec<(String, serde_json::Value)>,
    ) {
        let Some(route) = self.activation_route(attempt_id) else {
            return;
        };
        if let Some(source) = &route.inference_source {
            payload.push(("inference_source".to_string(), source.clone()));
        }
        payload.extend([
            ("thread_id".to_string(), json!(route.thread_id)),
            (
                "thread_generation".to_string(),
                json!(route.thread_generation),
            ),
            (
                "model_output_visibility".to_string(),
                json!(if route.internal_child_handoff || route.returns_to_parent {
                    "internal"
                } else {
                    "public"
                }),
            ),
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
            ("thread_kind".to_string(), json!(route.thread_kind)),
            (
                "configured_reasoning_effort".to_string(),
                json!(route.reasoning_effort),
            ),
        ]);
        // Both return semantics and mode are frozen execution facts, not a
        // metadata opt-in field or a mutable process default.
        payload.push((
            "response_annotations".to_string(),
            json!(route.response_annotations),
        ));
        if let Some(principal_id) = route.initiating_principal_id {
            payload.push(("principal_id".to_string(), json!(principal_id)));
        }
        if let Some(version) = route.context_snapshot_version {
            payload.push(("context_snapshot_version".to_string(), json!(version)));
        }
        if let Some(token_budget) = route.context_token_budget {
            payload.push(("context_token_budget".to_string(), json!(token_budget)));
        }
        if !payload.iter().any(|(key, _)| key == "caused_by") {
            payload.push(("caused_by".to_string(), json!(route.trigger_event_id)));
        }
        if let Some(active) = self.objective_evaluations.get_for_activation(attempt_id) {
            let elapsed_seconds = (Utc::now() - active.started_at).num_seconds().max(0) as u64;
            self.append_objective_activation_route(attempt_id, payload);
            payload.push((
                "objective_evaluation_elapsed_seconds".to_string(),
                json!(elapsed_seconds),
            ));
        }
    }

    pub(in crate::orchestrator::orchestrator) fn stamp_objective_activation_route(
        &self,
        attempt_id: &str,
        payload: &mut serde_json::Map<String, serde_json::Value>,
    ) {
        let Some(active) = self.objective_evaluations.get_for_activation(attempt_id) else {
            return;
        };
        active.stamp_route(payload);
    }

    pub(in crate::orchestrator::orchestrator) async fn harness_mount_for_activation(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
    ) -> Result<
        Option<(
            HarnessBinding,
            Arc<dyn DomainHarness>,
            RenderedHarnessContext,
        )>,
        DynError,
    > {
        let active = self
            .objective_evaluations
            .get_for_activation(&activation.id);
        // Objective Evaluations already have their own durable identity.
        // Ordinary dialogue/work Evaluation is the complete causal Thread,
        // not one scheduler Activation: tool outputs create successor
        // Activations but retain the same root_turn_id.
        let evaluation_id = active
            .as_ref()
            .map(|active| active.evaluation_id.as_str())
            .unwrap_or(activation.root_turn_id.as_str());
        let mut binding =
            load_evaluation_harness_binding(self.store.as_ref(), evaluation_id).await?;

        // A nested infer owns a distinct Evaluation, but not a new package
        // selection. Inherit the exact immutable parent Plan binding, never
        // today's default or model-supplied metadata. Resolve through the
        // durable child Thread so this also works after tool continuations and
        // recovery without changing already-persisted infer request Events.
        if let Some(store) = self.plan_store.as_ref() {
            if let Some(child) = store.get_thread_by_root(&activation.root_turn_id).await? {
                if plan_children::recovery_uses_child_handoff(activation, &child)? {
                    let plan = store
                        .get_plan_execution(child.executor_id.as_deref().unwrap())
                        .await?
                        .ok_or("infer parent Plan does not exist for Harness inheritance")?;
                    let request = self
                        .context_engine
                        .find_event(context_id, &child.root_turn_id)
                        .await?
                        .ok_or("infer root request is missing for Harness inheritance")?;
                    if plan.agent_id != child.agent_id
                        || plan.context_id != child.context_id
                        || plan.session_id != child.session_id
                        || plan.initiating_principal_id != child.initiating_principal_id
                        || request.event_type != TYPE_INFER_REQUEST
                        || request
                            .payload
                            .get("plan_execution_id")
                            .and_then(|v| v.as_str())
                            != Some(plan.id.as_str())
                        || request
                            .payload
                            .get("parent_thread_id")
                            .and_then(|v| v.as_str())
                            != Some(plan.thread_id.as_str())
                    {
                        return Err("infer Harness parent and child routes differ".into());
                    }
                    match (plan.harness_id.as_deref(), plan.harness_version.as_deref()) {
                        (Some(id), Some(version)) => {
                            let harness = recover_bound_harness(
                                self.store.as_ref(),
                                &self.harness_registry,
                                id,
                                version,
                            )
                            .await?;
                            if harness.artifact_hash().as_deref()
                                != Some(plan.source_artifact_hash.as_str())
                            {
                                return Err(
                                    "infer parent Harness hash differs from Registry".into()
                                );
                            }
                            if let Some(existing) = &binding {
                                if existing.harness_id != id
                                    || existing.harness_version != version
                                    || existing.artifact_hash != plan.source_artifact_hash
                                {
                                    return Err(
                                        "infer Evaluation changed its parent Harness binding"
                                            .into(),
                                    );
                                }
                            } else {
                                binding = Some(
                                    persist_evaluation_harness_binding(
                                        self.store.as_ref(),
                                        context_id,
                                        evaluation_id,
                                        active.as_ref().map(|item| item.objective_id.as_str()),
                                        None,
                                        harness.as_ref(),
                                    )
                                    .await?,
                                );
                            }
                        }
                        (None, None) => {}
                        _ => return Err("infer parent Harness identity is incomplete".into()),
                    }
                }
            }
        }

        // An explicit SDK/HTTP/CLI selection is carried by the immutable root
        // message. Materialize it as an Evaluation binding before the first
        // Provider request so transport metadata never becomes prompt policy.
        if binding.is_none() {
            if let Some(trigger) = self
                .context_engine
                .find_event(context_id, &activation.trigger_event_id)
                .await?
            {
                if let (Some(id), Some(version), Some(hash)) = (
                    trigger
                        .payload
                        .get("requested_harness_id")
                        .and_then(|value| value.as_str()),
                    trigger
                        .payload
                        .get("requested_harness_version")
                        .and_then(|value| value.as_str()),
                    trigger
                        .payload
                        .get("requested_harness_artifact_hash")
                        .and_then(|value| value.as_str()),
                ) {
                    let harness = recover_bound_harness(
                        self.store.as_ref(),
                        &self.harness_registry,
                        id,
                        version,
                    )
                    .await?;
                    if harness.artifact_hash().as_deref() != Some(hash) {
                        return Err(format!(
                            "requested Harness '{id}@{version}' artifact hash does not match the Registry"
                        )
                        .into());
                    }
                    binding = Some(
                        persist_evaluation_harness_binding(
                            self.store.as_ref(),
                            context_id,
                            evaluation_id,
                            active.as_ref().map(|item| item.objective_id.as_str()),
                            None,
                            harness.as_ref(),
                        )
                        .await?,
                    );
                }
            }
        }

        // Objective binding is only an optional inherited default. Every
        // concrete Objective Evaluation receives its own immutable binding.
        if binding.is_none() {
            if let Some(active) = active.as_ref() {
                if let Some(default) = load_objective_harness_binding(
                    self.store.as_ref(),
                    context_id,
                    &active.objective_id,
                )
                .await?
                {
                    let harness = recover_bound_harness(
                        self.store.as_ref(),
                        &self.harness_registry,
                        &default.harness_id,
                        &default.harness_version,
                    )
                    .await?;
                    binding = Some(
                        persist_evaluation_harness_binding(
                            self.store.as_ref(),
                            context_id,
                            evaluation_id,
                            Some(&active.objective_id),
                            Some(&active.objective_id),
                            harness.as_ref(),
                        )
                        .await?,
                    );
                }
            }
        }

        let Some(binding) = binding else {
            return Ok(None);
        };
        let harness = recover_bound_harness(
            self.store.as_ref(),
            &self.harness_registry,
            &binding.harness_id,
            &binding.harness_version,
        )
        .await?;
        if harness.artifact_hash().as_deref() != Some(binding.artifact_hash.as_str()) {
            return Err(format!(
                "Evaluation '{}' Harness binding hash does not match the Registry",
                evaluation_id
            )
            .into());
        }
        let rendered = render_harness_context(&binding, harness.as_ref())?;
        Ok(Some((binding, harness, rendered)))
    }

    /// Evaluate this Evaluation's root program, not a synthetic model tool
    /// call. Nested eval/infer/run still return to their actual caller. The
    /// root returns to the same outcome boundary as a model-owned root.
    /// Durable Plan identity and child hand-offs remain shared with eval.
    pub(in crate::orchestrator::orchestrator) async fn evaluate_harness_root_program(
        &self,
        session_id: &str,
        activation: &ThreadActivationRecord,
        thread: &ThreadRecord,
        binding: &HarnessBinding,
        program: &crate::sexpr_eval::Program,
    ) -> Result<bool, DynError> {
        let active = self
            .objective_evaluations
            .get_for_activation(&activation.id);
        let evaluation_id = binding
            .evaluation_id
            .as_deref()
            .ok_or("Harness root is missing its Evaluation-binding identity")?;
        if let (Some(active), Some(bound_objective_id)) =
            (active.as_ref(), binding.objective_id.as_deref())
        {
            if active.objective_id != bound_objective_id {
                return Err(format!(
                    "Harness binding Objective '{}' does not match current Evaluation Objective '{}'",
                    bound_objective_id, active.objective_id
                )
                .into());
            }
        }
        let tool_call_id = stable_harness_entry_call_id(binding, evaluation_id);
        if let Some(trigger) = self
            .context_engine
            .find_event(&activation.context_id, &activation.trigger_event_id)
            .await?
        {
            if failed_harness_entry_result(&trigger, &tool_call_id) {
                // Admission can fail before a Plan exists. Let the root report
                // that error instead of endlessly redispatching its own entry.
                return Ok(false);
            }
        }
        let store = self
            .plan_store
            .as_ref()
            .ok_or("Harness root requires a PlanExecution Store")?;
        let existing = store
            .list_plan_executions(PlanExecutionFilter {
                context_id: Some(activation.context_id.clone()),
                session_id: Some(session_id.to_string()),
                tool_call_id: Some(tool_call_id.clone()),
                objective_id: active.as_ref().map(|item| item.objective_id.clone()),
                objective_evaluation_id: active.as_ref().map(|item| item.evaluation_id.clone()),
                harness_id: Some(binding.harness_id.clone()),
                harness_version: Some(binding.harness_version.clone()),
                source_artifact_hash: Some(binding.artifact_hash.clone()),
                include_terminal: true,
                limit: Some(1),
                ..PlanExecutionFilter::default()
            })
            .await?;
        // Recovery rejoins the already-admitted Plan; never create another
        // Plan or replay input merely because its Activation was recovered.
        let route = existing
            .first()
            .map(|plan| PlanExecutionRoute {
                activation_id: plan.activation_id.clone(),
                thread_id: plan.thread_id.clone(),
                agent_id: plan.agent_id.clone(),
                context_id: plan.context_id.clone(),
                session_id: plan.session_id.clone(),
                initiating_principal_id: plan.initiating_principal_id.clone(),
                tool_call_id: plan.tool_call_id.clone(),
                objective_id: plan.objective_id.clone(),
                objective_evaluation_id: plan.objective_evaluation_id.clone(),
            })
            .unwrap_or_else(|| PlanExecutionRoute {
                activation_id: activation.id.clone(),
                thread_id: thread.id.clone(),
                agent_id: thread.agent_id.clone(),
                context_id: activation.context_id.clone(),
                session_id: session_id.to_string(),
                initiating_principal_id: activation.initiating_principal_id.clone(),
                tool_call_id,
                objective_id: active.as_ref().map(|item| item.objective_id.clone()),
                objective_evaluation_id: active.as_ref().map(|item| item.evaluation_id.clone()),
            });
        let plan_id = crate::plan_execution::deterministic_plan_execution_id(
            &route.activation_id,
            &route.tool_call_id,
        )?;
        let value = match Box::pin(self.execute_durable_plan(route, program.clone())).await {
            Ok(value) => value,
            Err(error) if error.downcast_ref::<DeferredPlanApproval>().is_some() => {
                return Ok(true);
            }
            Err(error) => return Err(error),
        };
        let text = value.as_str().filter(|text| !text.trim().is_empty())
            .ok_or("The current text Evaluation requires a non-empty String result; Yao data values are not implicitly converted to replies")?;
        let mut attributes = vec![("program_execution_id".to_string(), json!(plan_id))];
        if let Some(plan) = store.get_plan_execution(&plan_id).await? {
            let machine: crate::sexpr_eval::PlanMachine = serde_json::from_value(plan.state_json)?;
            if let Some(source) = machine.result_provenance() {
                let infer_root = crate::plan_execution::deterministic_infer_request_id(
                    &plan_id,
                    source.effect_sequence,
                )?;
                if let Some(child) = store.get_thread_by_root(&infer_root).await? {
                    if child.executor_kind != "plan_infer"
                        || child.executor_id.as_deref() != Some(plan_id.as_str())
                    {
                        return Err("returned infer value has a foreign producer".into());
                    }
                    if let Some(event_id) = child.result_event_id.as_deref() {
                        if let Some(event) = self
                            .context_engine
                            .find_event(&activation.context_id, event_id)
                            .await?
                        {
                            if let Some(attempt) = event
                                .payload
                                .get("model_attempt_id")
                                .and_then(serde_json::Value::as_str)
                            {
                                attributes.push((
                                    "publication_key".into(),
                                    json!(format!("infer_reply_{attempt}")),
                                ));
                            }
                        }
                    }
                }
                attributes.push((
                    "result_source".to_string(),
                    json!({
                        "plan_execution_id": plan_id,
                        "effect_sequence": source.effect_sequence,
                        "path": source.path,
                    }),
                ));
            }
        }
        self.publish_evaluation_result(
            session_id,
            activation,
            thread,
            None,
            text.to_string(),
            None,
            attributes,
        )
        .await?;
        Ok(true)
    }

    pub(in crate::orchestrator::orchestrator) fn context_id_for_session(
        &self,
        session_id: &str,
    ) -> Result<String, DynError> {
        self.session_contexts
            .get(session_id)
            .map(|value| value.clone())
            .ok_or_else(|| {
                format!("Session '{session_id}' has no mounted Cognitive Context").into()
            })
    }

    pub(in crate::orchestrator::orchestrator) fn cancellation_sender(
        &self,
        session_id: &str,
    ) -> watch::Sender<u64> {
        self.cancellation_epochs
            .entry(session_id.to_string())
            .or_insert_with(|| watch::channel(0).0)
            .clone()
    }

    pub(in crate::orchestrator::orchestrator) fn active_counter(
        &self,
        session_id: &str,
    ) -> Arc<AtomicUsize> {
        self.active_session_turns
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone()
    }

    pub(in crate::orchestrator::orchestrator) fn dialogue_thread_gate(
        &self,
        session_id: &str,
    ) -> Arc<DialogueThreadGate> {
        self.dialogue_thread_gates
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(DialogueThreadGate::default()))
            .clone()
    }

    pub(in crate::orchestrator::orchestrator) fn thread_gate(
        &self,
        root_turn_id: &str,
    ) -> Arc<Mutex<()>> {
        // Gates are a single-process serialization aid, not durable Thread
        // state.  Keep the cache bounded: an entry whose Arc is owned only by
        // the map has no holder or waiter and can be recreated safely.  DashMap
        // retains a gate that a concurrent caller has already cloned.
        const MAX_CACHED_IDLE_THREAD_GATES: usize = 4_096;
        if self.thread_gates.len() >= MAX_CACHED_IDLE_THREAD_GATES {
            self.thread_gates
                .retain(|_, gate| Arc::strong_count(gate) > 1);
        }
        self.thread_gates
            .entry(root_turn_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub(in crate::orchestrator::orchestrator) async fn release_dialogue_thread(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> bool {
        let gate = self.dialogue_thread_gate(session_id);
        gate.release(root_turn_id)
    }

    /// Fence the exact Evaluation's owners, then close its committed infer
    /// children, including those not yet admitted to an Activation. Session
    /// cancellation and independently owned work remain untouched.
    pub async fn cancel_objective_evaluation(
        self: &Arc<Self>,
        objective_id: &str,
        evaluation_id: &str,
        objective_generation: Option<u64>,
    ) -> Result<bool, DynError> {
        let reason = format!(
            "Objective '{objective_id}' Evaluation '{evaluation_id}' was paused or cancelled"
        );
        let supervisor = self
            .objective_supervisor
            .as_ref()
            .ok_or("Objective cancellation requires its durable Supervisor")?;
        let objective = supervisor
            .get(objective_id)
            .await?
            .ok_or("Objective cancellation lost its durable owner")?;
        let mut activation_ids = self
            .objective_evaluations
            .activation_ids_for_evaluation(objective_id, evaluation_id)
            .into_iter()
            .collect::<HashSet<_>>();
        activation_ids.extend(
            supervisor
                .evaluation_activation_ids(&objective, evaluation_id)
                .await?,
        );
        // The physical cancellation intent is durable before the in-memory
        // signal drops the model/Activation future. This ordering prevents a
        // fast cancellation from orphaning already-materialized Actions.
        let mut cancellation_error = None;
        for activation_id in &activation_ids {
            if let Err(error) = self
                .request_cancel_execution_jobs_for_activation(activation_id, &reason)
                .await
            {
                tracing::error!(
                    objective_id,
                    evaluation_id,
                    activation_id,
                    error = %error,
                event_code = "orchestrator.objective.execution_job_cancel_persist_failed",
                "Objective stopped scheduling but the physical Execution Job cancellation intent was not fully persisted"
                );
                if cancellation_error.is_none() {
                    cancellation_error = Some(error);
                }
            }
        }
        let was_running = self
            .objective_evaluations
            .cancel_evaluation(objective_id, evaluation_id);
        if let Some(error) = cancellation_error {
            return Err(error);
        }
        // A parked/cold owner has no model Future left to observe an in-memory
        // cancellation. Fence the same persisted owners through the normal
        // Kernel terminal transition after their physical intents are durable.
        if let Some(store) = self.context_engine.session_store() {
            for activation_id in &activation_ids {
                self.activation_cancellations
                    .request(activation_id, &reason);
                if let Some(activation) = store.get_thread_activation(activation_id).await? {
                    self.cancel_objective_activation(&activation).await?;
                    self.activation_admission.forget(activation_id);
                }
            }
        }
        // Owner terminalization above atomically cancels its active Plans.
        // Read children only after that handoff fence has committed: a late
        // infer either committed before it, or loses the Plan revision/token.
        self.cancel_objective_infer_children(
            &objective,
            evaluation_id,
            objective_generation,
            &reason,
        )
        .await?;
        Ok(was_running)
    }

    pub(in crate::orchestrator::orchestrator) async fn cancel_objective_infer_children(
        self: &Arc<Self>,
        objective: &crate::memory::ObjectiveRecord,
        evaluation_id: &str,
        objective_generation: Option<u64>,
        reason: &str,
    ) -> Result<(), DynError> {
        let store = self
            .plan_store
            .as_ref()
            .ok_or("Infer cancellation requires RuntimeStore")?;
        let owned = |thread: &ThreadRecord| {
            thread.agent_id == objective.agent_id
                && thread.context_id == objective.context_id
                && thread.session_id == objective.coordinator_session_id
                && thread.kind == ThreadKind::Execution
                && thread.executor_kind == "plan_infer"
                && thread.supervision.supervisor_kind == ThreadSupervisorKind::Objective
                && thread.supervision.supervisor_id.as_deref() == Some(objective.id.as_str())
                && thread.supervision.origin_evaluation_id.as_deref() == Some(evaluation_id)
                && objective_generation
                    .is_none_or(|generation| thread.supervision.generation == generation)
        };
        // If explicit user control changes a selected child's generation or
        // ownership while we cancel, do not adopt that replacement authority.
        let mut replacements = HashSet::new();
        loop {
            let mut pending = Vec::new();
            for thread in store
                .list_session_threads(
                    &objective.context_id,
                    &objective.coordinator_session_id,
                    false,
                )
                .await?
                .into_iter()
                .filter(|thread| owned(thread) && !replacements.contains(&thread.id))
            {
                let plan_id = thread
                    .executor_id
                    .as_deref()
                    .ok_or("Owned infer Thread has no executor Plan")?;
                let plan = store
                    .get_plan_execution(plan_id)
                    .await?
                    .ok_or("Owned infer Thread lost its executor Plan")?;
                let event = self
                    .context_engine
                    .find_event(&objective.context_id, &thread.root_turn_id)
                    .await?
                    .ok_or("Owned infer Thread lost its immutable request Event")?;
                let field = |key: &str| event.payload.get(key).and_then(|value| value.as_str());
                if plan.agent_id != thread.agent_id
                    || plan.context_id != thread.context_id
                    || plan.session_id != thread.session_id
                    || plan.objective_id.as_deref() != Some(objective.id.as_str())
                    || plan.objective_evaluation_id.as_deref() != Some(evaluation_id)
                    || thread.supervision.parent_thread_id.as_deref()
                        != Some(plan.thread_id.as_str())
                    || event.event_type != TYPE_INFER_REQUEST
                    || field("objective_id") != Some(objective.id.as_str())
                    || field("objective_evaluation_id") != Some(evaluation_id)
                    || field("plan_execution_id") != Some(plan.id.as_str())
                    || field("parent_activation_id") != Some(plan.activation_id.as_str())
                {
                    return Err(format!(
                        "Infer Thread '{}' has conflicting durable Evaluation ownership",
                        thread.id
                    )
                    .into());
                }
                pending.push((thread, plan));
            }
            if pending.is_empty() {
                return Ok(());
            }
            let pending_ids = pending
                .iter()
                .map(|(thread, _)| thread.id.clone())
                .collect::<HashSet<_>>();
            let mut progressed = false;
            for (selected, owner_plan) in pending {
                if !owner_plan.status.is_terminal() {
                    if pending_ids.contains(&owner_plan.thread_id) {
                        // Nested infer: close its parent Thread (and all its
                        // Plans) before reading the resulting child frontier.
                        continue;
                    }
                    return Err(format!(
                        "Cannot close infer Thread '{}': parent Plan '{}' is not fenced ({})",
                        selected.id,
                        owner_plan.id,
                        owner_plan.status.as_str()
                    )
                    .into());
                }
                let mut current = selected.clone();
                let mut settled = false;
                for _ in 0..8 {
                    if current.generation != selected.generation
                        || current.supervision != selected.supervision
                        || current.executor_kind != selected.executor_kind
                        || current.executor_id != selected.executor_id
                        || !owned(&current)
                    {
                        replacements.insert(selected.id.clone());
                        settled = true;
                        break;
                    }
                    if current.lifecycle.is_terminal() {
                        // A real outcome won the race. Never replace it with
                        // a manufactured cancellation or replay its work.
                        settled = true;
                        break;
                    }
                    match self
                        .control_thread(
                            &objective.context_id,
                            &current.id,
                            current.revision,
                            ThreadControlAction::Cancel,
                            reason,
                            "ObjectiveControl",
                        )
                        .await?
                    {
                        ThreadMutation::Updated(_) => {
                            settled = true;
                            break;
                        }
                        ThreadMutation::Conflict { current: changed } => current = changed,
                        ThreadMutation::NotFound => {
                            return Err("Owned infer Thread disappeared during cancellation".into());
                        }
                    }
                }
                if !settled {
                    return Err(format!(
                        "Infer Thread '{}' could not be fenced after concurrent revisions",
                        selected.id
                    )
                    .into());
                }
                progressed = true;
            }
            if !progressed {
                return Err(
                    "Infer cancellation found an unfenced or cyclic parent frontier".into(),
                );
            }
            // Every closed parent now prevents new Plan enrollment/handoff.
            // Children committed before that fence are included by the next
            // read; this is not a time-based retry or a new model request.
        }
    }

    /// Cancel every non-terminal Activation belonging to one exact logical
    /// Thread generation. The Thread row is fenced by the caller first; this
    /// method then propagates cancellation to process-local model futures and
    /// durable physical Actions without touching sibling Threads in the same
    /// Session.
    pub async fn cancel_thread_activations(
        &self,
        thread: &ThreadRecord,
        reason: &str,
    ) -> Result<usize, DynError> {
        let store = self
            .context_engine
            .session_store()
            .ok_or("Thread control requires a persistent SessionStore")?;
        let mut cancelled = 0usize;
        let mut cursor = None;
        loop {
            let page = store
                .thread_generation_activation_page(
                    &thread.context_id,
                    &thread.root_turn_id,
                    thread.generation,
                    cursor.as_deref(),
                    64,
                )
                .await?;
            for activation in page.items {
                self.request_cancel_execution_jobs_for_activation(&activation.id, reason)
                    .await?;
                self.activation_cancellations
                    .request(&activation.id, reason);

                let mut current = activation;
                for _ in 0..8 {
                    if current.status.is_terminal() {
                        break;
                    }
                    match self
                        .transition_thread_activation(
                            &current,
                            ThreadActivationStatus::Cancelled,
                            None,
                            None,
                            current.context_snapshot_version,
                            &thread.id,
                            "ThreadControl",
                        )
                        .await?
                    {
                        ThreadActivationMutation::Updated(updated) => {
                            self.activation_admission.forget(&updated.id);
                            if let Err(error) = self.cancel_activation_lease(&updated.id).await {
                                tracing::warn!(event_code = "orchestrator.thread_cancel.activation_lease_cancel_failed", activation_id = %updated.id, %error, "Failed to cancel the Activation lease after cancelling the Thread");
                            }
                            cancelled = cancelled.saturating_add(1);
                            break;
                        }
                        ThreadActivationMutation::Conflict { current: changed }
                            if !changed.status.is_terminal() =>
                        {
                            current = changed;
                        }
                        ThreadActivationMutation::Conflict { .. }
                        | ThreadActivationMutation::NotFound => break,
                    }
                }
            }
            if !page.has_more {
                break;
            }
            let next = page
                .next_cursor
                .ok_or("generation Activation page omitted its cursor")?;
            if cursor.as_ref() == Some(&next) {
                return Err("generation Activation cursor did not advance".into());
            }
            cursor = Some(next);
            tokio::task::yield_now().await;
        }
        if thread.kind == ThreadKind::DialogueTurn {
            self.release_dialogue_thread(&thread.session_id, &thread.root_turn_id)
                .await;
        }
        Ok(cancelled)
    }

    /// Wake the process-local future for a DialogueTurn that the ingress
    /// transaction has already fenced as cancelled. Persistent Thread and
    /// Activation state remain authoritative; this only removes model-call
    /// latency between the durable cancellation and task observation.
    pub fn notify_dialogue_interruption(
        &self,
        session_id: &str,
        interrupted: &crate::memory::InterruptedDialogueTurn,
    ) {
        if let Some(activation_id) = &interrupted.activation_id {
            self.activation_cancellations.request(
                activation_id,
                "A newer message interrupted this DialogueTurn",
            );
            self.activation_admission.forget(activation_id);
        }
        // A maintenance handoff may retain the lane without a live model
        // future to observe cancellation. Ingress already fenced the entire
        // Thread; release only that exact root, never a replacement owner.
        self.dialogue_thread_gate(session_id)
            .release(&interrupted.root_turn_id);
    }

    /// Resume scheduler admission for the oldest durable mailbox Signal. If
    /// the mailbox is empty this is intentionally a no-op.
    pub async fn wake_resumed_thread(&self, root_turn_id: &str) -> Result<(), DynError> {
        self.dispatch_next_pending_thread_signal(root_turn_id).await
    }

    /// Shared model/API lifecycle control: commit the authoritative transition
    /// before dispatching recoverable live handoffs.
    pub async fn control_thread(
        self: &Arc<Self>,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: &str,
        actor: &str,
    ) -> Result<ThreadMutation, DynError> {
        let store = self
            .plan_store
            .as_ref()
            .ok_or("Thread control requires RuntimeStore")?;
        let Some(current) = store.get_thread(thread_id).await? else {
            return Ok(ThreadMutation::NotFound);
        };
        if current.context_id != context_id {
            return Ok(ThreadMutation::NotFound);
        }
        if current.revision != expected_revision {
            return Ok(ThreadMutation::Conflict { current });
        }
        let kernel = self
            .scheduler_kernel
            .as_ref()
            .ok_or("Thread control requires Scheduler Kernel")?;
        let mutation = match kernel
            .execute(crate::controllers::DialogueController::control_thread(
                &current, context_id, action, reason, actor,
            ))
            .await?
        {
            crate::scheduler::KernelResult::ThreadControlled(mutation) => mutation,
            _ => return Err("Scheduler Kernel returned an invalid Thread control result".into()),
        };
        if let ThreadMutation::Updated(updated) = &mutation {
            self.activation_admission.notify_durable_queue_change();
            if action == ThreadControlAction::Cancel {
                // The Kernel commits this fact directly. Observe its exact
                // persisted identity before cancelling futures, so late custom
                // clients cannot resurrect a Session IO draft after cancellation.
                let id = format!("thread_cancelled_{}_g{}", current.id, current.generation);
                if let Some(event) = self.context_engine.find_event(context_id, &id).await? {
                    self.bus.dispatch_persisted(event).await?;
                }
                self.cancel_thread_activations(&current, reason).await?;
            }
            // The caller may be the parent Thread executing this control as
            // a tool. Dispatching its own barrier under that Thread's gate
            // would deadlock. State/outcome/barrier are already durable;
            // dispatch is only a recoverable latency optimization.
            let orchestrator = Arc::clone(self);
            let updated = updated.clone();
            tokio::spawn(async move {
                let result = match action {
                    ThreadControlAction::Cancel => {
                        orchestrator.wake_terminal_thread_supervisor(&current).await
                    }
                    ThreadControlAction::Resume => {
                        orchestrator
                            .wake_resumed_thread(&updated.root_turn_id)
                            .await
                    }
                    ThreadControlAction::Pause => Ok(()),
                };
                if let Err(error) = result {
                    tracing::warn!(event_code = "orchestrator.thread_control.dispatch_deferred", thread_id = %updated.id, %error, "Thread control is durable; supervisor dispatch deferred to recovery");
                }
            });
        }
        Ok(mutation)
    }

    /// Replays the live half of a terminal Thread/Group handoff whose Event
    /// and optional direct Signal are already durable. EventBus and Thread
    /// Signal claims de-duplicate the exact persisted fact.
    pub async fn wake_terminal_thread_supervisor(
        &self,
        thread: &ThreadRecord,
    ) -> Result<(), DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Terminal Thread handoff requires a persistent SessionStore")?;
        let (supervisor_kind, supervisor_id, parent_thread_id, barrier_event_id) =
            if let Some(group_id) = thread.supervision.thread_group_id.as_deref() {
                let group = session_store
                    .get_thread_group(group_id)
                    .await?
                    .ok_or_else(|| {
                        format!(
                            "Terminal Group '{}' for Thread '{}' does not exist",
                            group_id, thread.id
                        )
                    })?;
                if !group.status.is_terminal() {
                    return Ok(());
                }
                let barrier_event_id = group.barrier_event_id.clone().ok_or_else(|| {
                    format!(
                        "Terminal Thread Group '{}' is missing its barrier Event",
                        group.id
                    )
                })?;
                (
                    group.supervisor_kind,
                    Some(group.supervisor_id),
                    thread.supervision.parent_thread_id.clone(),
                    barrier_event_id,
                )
            } else {
                (
                    thread.supervision.supervisor_kind,
                    thread.supervision.supervisor_id.clone(),
                    thread.supervision.parent_thread_id.clone(),
                    format!("thread_terminal_{}_g{}", thread.id, thread.generation),
                )
            };

        match supervisor_kind {
            ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation => {
                let parent_thread_id = parent_thread_id.or(supervisor_id).ok_or_else(|| {
                    format!("Thread '{}' is missing its parent Thread", thread.id)
                })?;
                let parent = session_store
                    .get_thread(&parent_thread_id)
                    .await?
                    .ok_or_else(|| {
                        format!("Parent Thread '{}' does not exist", parent_thread_id)
                    })?;
                if parent.lifecycle == ThreadLifecycle::Open {
                    self.dispatch_next_pending_thread_signal(&parent.root_turn_id)
                        .await?;
                }
            }
            ThreadSupervisorKind::Objective | ThreadSupervisorKind::Runtime => {
                let barrier = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(barrier_event_id.clone()),
                        context_id: Some(thread.context_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .find(|candidate| candidate.id == barrier_event_id)
                    .ok_or_else(|| {
                        format!(
                            "Thread '{}' references Supervisor barrier Event '{}', which does not exist",
                            thread.id, barrier_event_id
                        )
                    })?;
                self.bus.dispatch_persisted(barrier).await?;
            }
            ThreadSupervisorKind::None | ThreadSupervisorKind::Legacy => {}
        }
        Ok(())
    }

    /// Persist cancellation intent for every non-terminal physical Action
    /// materialized by one Activation. Jobs that have not crossed the side-
    /// effect boundary are closed immediately with a deterministic cancelled
    /// Event; running work remains owned by its executor until physical exit.
    pub(in crate::orchestrator::orchestrator) async fn request_cancel_execution_jobs_for_activation(
        &self,
        activation_id: &str,
        reason: &str,
    ) -> Result<usize, DynError> {
        let Some(manager) = self.execution_jobs.as_ref() else {
            return Ok(0);
        };
        let mut requested = 0usize;
        let mut cursor = None;
        loop {
            let page = manager
                .store()
                .activation_job_cancellation_page(activation_id, cursor.as_deref(), 64)
                .await?;
            for locator in page.items {
                let job_id = locator.id;
                let Some(mut current) = manager.store().get_execution_job(&job_id).await? else {
                    continue;
                };
                let mut settled = false;
                for _ in 0..16 {
                    match manager
                        .request_cancel(&job_id, current.revision, Some(reason))
                        .await?
                    {
                        JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => {
                            current = job;
                        }
                        JobReceipt::Conflict {
                            current: changed, ..
                        } if !changed.status.is_terminal() => {
                            current = changed;
                            continue;
                        }
                        JobReceipt::Conflict { .. }
                        | JobReceipt::Rejected { .. }
                        | JobReceipt::NotFound { .. } => {
                            // A concurrent executor may have committed the real
                            // terminal fact before this control request won CAS.
                            settled = true;
                            break;
                        }
                    }

                    requested = requested.saturating_add(1);
                    let unowned_cancellable = current.status == ExecutionJobStatus::Queued
                        || (current.status == ExecutionJobStatus::WaitingApproval
                            && current.side_effect_started_at.is_none());
                    if unowned_cancellable {
                        self.cancel_pending_approval_for_job(&current, reason)
                            .await?;
                        let thread = match self.context_engine.session_store() {
                            Some(session_store) => session_store
                                .get_thread(&current.thread_id)
                                .await
                                .ok()
                                .flatten(),
                            None => None,
                        };
                        let output = if current.side_effect_started_at.is_none() {
                            unstarted_cancelled_tool_output(&current, thread.as_ref(), reason)
                        } else {
                            requeued_cancelled_tool_output(&current, thread.as_ref(), reason)
                        };
                        match manager
                            .finish_with_event(
                                &current.id,
                                current.revision,
                                None,
                                JobOutcome::Cancelled {
                                    result_event_id: Some(output.id.clone()),
                                    result_refs: Vec::new(),
                                    reason: Some(reason.to_string()),
                                    exit_code: None,
                                },
                                &output,
                                false,
                            )
                            .await?
                        {
                            JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                                settled = true;
                                break;
                            }
                            JobReceipt::Conflict {
                                current: changed, ..
                            } if !changed.status.is_terminal() => {
                                current = changed;
                                continue;
                            }
                            JobReceipt::Conflict { .. }
                            | JobReceipt::Rejected { .. }
                            | JobReceipt::NotFound { .. } => {
                                settled = true;
                                break;
                            }
                        }
                    }
                    settled = true;
                    break;
                }
                if !settled {
                    return Err(format!(
                    "Execution Job '{job_id}' failed to persist a cancellation request under repeated revision contention"
                )
                .into());
                }
            }
            if let Some(scheduler) = self.background_scheduler.as_ref() {
                scheduler
                    .cancel_live_tasks_for_activation(activation_id, reason)
                    .await?;
            }
            if !page.has_more {
                break;
            }
            let next = page
                .next_cursor
                .ok_or("Job cancellation page omitted its cursor")?;
            if cursor.as_ref() == Some(&next) {
                return Err("Job cancellation cursor did not advance".into());
            }
            cursor = Some(next);
            tokio::task::yield_now().await;
        }
        Ok(requested)
    }

    pub(crate) async fn reconcile_cancelled_waiting_approval_jobs(&self) -> Result<usize, DynError> {
        let Some(manager) = self.execution_jobs.as_ref() else {
            return Ok(0);
        };
        let jobs = manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                status: Some(ExecutionJobStatus::WaitingApproval),
                include_terminal: false,
                newest_first: false,
                limit: Some(64),
                ..Default::default()
            })
            .await?;
        let mut recovered = 0usize;
        for mut current in jobs {
            if current.cancel_requested_at.is_none() || current.side_effect_started_at.is_some() {
                continue;
            }
            let reason = current
                .cancel_reason
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("cancellation was requested before approval completed")
                .to_string();
            // Cancel linked approvals first so closing the Job can never leave
            // an orphan pending approval row.
            self.cancel_pending_approval_for_job(&current, &reason)
                .await?;
            for _ in 0..8 {
                let Some(latest) = manager.store().get_execution_job(&current.id).await? else {
                    break;
                };
                if latest.status != ExecutionJobStatus::WaitingApproval
                    || latest.cancel_requested_at.is_none()
                    || latest.side_effect_started_at.is_some()
                {
                    break;
                }
                current = latest;
                let thread = match self.context_engine.session_store() {
                    Some(session_store) => session_store
                        .get_thread(&current.thread_id)
                        .await
                        .ok()
                        .flatten(),
                    None => None,
                };
                let output = unstarted_cancelled_tool_output(&current, thread.as_ref(), &reason);
                match manager
                    .finish_with_event(
                        &current.id,
                        current.revision,
                        None,
                        JobOutcome::Cancelled {
                            result_event_id: Some(output.id.clone()),
                            result_refs: Vec::new(),
                            reason: Some(reason.clone()),
                            exit_code: None,
                        },
                        &output,
                        false,
                    )
                    .await?
                {
                    JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                        recovered = recovered.saturating_add(1);
                        break;
                    }
                    JobReceipt::Conflict {
                        current: changed, ..
                    } if changed.status == ExecutionJobStatus::WaitingApproval
                        && changed.cancel_requested_at.is_some()
                        && changed.side_effect_started_at.is_none() =>
                    {
                        current = changed;
                        continue;
                    }
                    JobReceipt::Conflict { .. }
                    | JobReceipt::Rejected { .. }
                    | JobReceipt::NotFound { .. } => break,
                }
            }
        }
        Ok(recovered)
    }

    pub(in crate::orchestrator::orchestrator) async fn cancel_pending_approval_for_job(
        &self,
        job: &ExecutionJobRecord,
        reason: &str,
    ) -> Result<(), DynError> {
        let Some(services) = self.durable_approvals.as_ref() else {
            return Ok(());
        };
        let approvals = services
            .approvals
            .list_approvals(ApprovalFilter {
                job_id: Some(job.id.clone()),
                pending_only: false,
                limit: Some(2),
                ..Default::default()
            })
            .await?;
        for approval in approvals {
            let approval_id = approval.id.clone();
            let mut current = approval;
            let mut settled = false;
            for _ in 0..16 {
                let cancellable = current.status.is_pending()
                    || (current.status == ApprovalStatus::Allowed
                        && current.grant_consumed_at.is_none());
                if !cancellable {
                    settled = true;
                    break;
                }
                let commit = services
                    .approvals
                    .commit_approval_cancellation(&current.id, current.revision, reason)
                    .await?;
                match commit.mutation {
                    ApprovalMutation::Updated(cancelled)
                    | ApprovalMutation::Existing(cancelled) => {
                        // Durable authority changes first. Only then wake and
                        // remove the process-local waiter.
                        let decision = ApprovalDecision::Deny {
                            rationale: cancelled
                                .cancel_reason
                                .clone()
                                .unwrap_or_else(|| reason.to_string()),
                            risk_tags: vec!["runtime-cancelled".to_string()],
                        };
                        if let Err(error) = services
                            .human_approval_hub
                            .notify_decision(&cancelled.id, decision)
                        {
                            tracing::warn!(event_code = "orchestrator.approval.cancel_waiter_notify_failed", approval_id = %cancelled.id, %error, "Approval cancellation was persisted but the in-process waiter could not be notified");
                        }
                        if commit.event_created {
                            let event = commit.event.ok_or(
                                "Approval audit Event was created atomically, but the Store returned no persisted projection",
                            )?;
                            self.bus.dispatch_persisted(event).await?;
                        }
                        settled = true;
                        break;
                    }
                    ApprovalMutation::Conflict {
                        current: changed, ..
                    } => current = changed,
                    ApprovalMutation::Rejected { .. } | ApprovalMutation::NotFound => {
                        settled = true;
                        break;
                    }
                    ApprovalMutation::Created(_) => {
                        return Err("Approval cancel returned impossible Created state".into());
                    }
                }
            }
            if !settled {
                return Err(
                    format!("Approval '{approval_id}' could not be cancelled under continuous revision contention").into(),
                );
            }
        }
        Ok(())
    }

    /// Cancels attempts already running or queued for this Session. Later tool
    /// completions stay suppressed until a new explicit user message resumes it.
    pub fn cancel_session(&self, session_id: &str) -> bool {
        let active = self
            .active_session_turns
            .get(session_id)
            .is_some_and(|value| value.load(Ordering::SeqCst) > 0);
        self.cancelled_at.insert(session_id.to_string(), Utc::now());
        let sender = self.cancellation_sender(session_id);
        let next = (*sender.borrow()).wrapping_add(1);
        sender.send_replace(next);
        active
    }

    pub fn resume_session(&self, session_id: &str) {
        self.cancelled_at.remove(session_id);
    }

    pub async fn get_current_context(
        &self,
        session_id: &str,
    ) -> Result<crate::sexpr::SExpr, DynError> {
        let view = self.get_current_context_view(session_id).await?;
        Ok(crate::sexpr::parse(&view.sexpr)?)
    }

    pub(in crate::orchestrator::orchestrator) async fn restore_prompt_pressure_measurement(
        &self,
        view: &mut ContextView,
    ) -> Result<(), DynError> {
        let key = (view.context_id.clone(), view.active_session_id.clone());
        let measurement = match self.prompt_pressure_measurements.get(&key) {
            Some(measurement) => Some(measurement.clone()),
            None => {
                let events = self
                    .store
                    .query(QueryFilter {
                        context_id: Some(view.context_id.clone()),
                        session_id: Some(view.active_session_id.clone()),
                        topic: Some("runtime/model_attempt_state".to_string()),
                        latest_k: Some(32),
                        ..Default::default()
                    })
                    .await?;
                events
                    .iter()
                    .rev()
                    .find_map(prompt_pressure_measurement_from_event)
                    .inspect(|measurement| {
                        self.prompt_pressure_measurements
                            .insert(key.clone(), measurement.clone());
                    })
            }
        };
        let Some(measurement) = measurement else {
            return Ok(());
        };
        if measurement.context_version != view.state.version {
            return Ok(());
        }
        self.context_engine
            .apply_prompt_token_count(view, &measurement.count)
            .await
    }

    pub async fn get_current_context_view(
        &self,
        session_id: &str,
    ) -> Result<ContextView, DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut view = self
            .context_engine
            .build_context_encoding(&context_id, session_id, &HashSet::new())
            .await?;
        self.restore_prompt_pressure_measurement(&mut view).await?;
        Ok(view)
    }

    pub async fn get_context_encoding(
        &self,
        context_id: &str,
        active_session_id: &str,
    ) -> Result<ContextView, DynError> {
        self.session_contexts
            .insert(active_session_id.to_string(), context_id.to_string());
        let mut view = self
            .context_engine
            .build_context_encoding(context_id, active_session_id, &HashSet::new())
            .await?;
        self.restore_prompt_pressure_measurement(&mut view).await?;
        Ok(view)
    }

    pub async fn inspect_context_encoding_for_posture(
        &self,
        context_id: &str,
        active_session_id: &str,
        requested_posture: Option<&str>,
    ) -> Result<(ContextView, String, String, String), DynError> {
        let requested = match requested_posture {
            None | Some("active") => None,
            Some("chat") => Some(SessionPosture::Chat),
            Some("work") => Some(SessionPosture::Work),
            Some(other) => {
                return Err(
                    format!("Invalid posture '{other}'; expected active, chat, or work").into(),
                );
            }
        };
        let view = self
            .get_context_encoding(context_id, active_session_id)
            .await?;
        let semantic_mode = configured_system_prompt()
            .is_ok_and(|(mode, _)| mode == SystemPromptMode::SemanticSexprVm);
        let active_posture = if !self.orchestrator_config.session_posture.enabled
            || !semantic_mode
            || view
                .capability_bindings
                .iter()
                .any(|binding| binding.enabled)
            || context_has_active_work_state(&view, "", false)
        {
            SessionPosture::Work
        } else {
            let policy = &self.orchestrator_config.session_posture;
            let keep_work = self
                .session_postures
                .get(active_session_id)
                .is_some_and(|state| {
                    state.posture == SessionPosture::Work
                        && if state.delta_boundary.is_some() {
                            !state.maintenance_boundary(policy, &view.context_id, &view.state)
                        } else {
                            !state.work_expired(Utc::now(), policy.idle_ttl_secs)
                        }
                });
            if keep_work {
                SessionPosture::Work
            } else {
                SessionPosture::Chat
            }
        };
        let view_posture = requested.unwrap_or(active_posture);
        let encoded = compose_context_sexpr(
            &view.sexpr,
            EvaluationContextOverlay {
                omit_language_card: true,
                posture: view_posture,
                ..Default::default()
            },
        )?
        .to_string();
        Ok((
            view,
            encoded,
            view_posture.as_str().to_string(),
            active_posture.as_str().to_string(),
        ))
    }

    pub async fn get_context_projection(
        &self,
        context_id: &str,
        active_session_id: &str,
    ) -> Result<ContextView, DynError> {
        self.session_contexts
            .insert(active_session_id.to_string(), context_id.to_string());
        let mut view = self
            .context_engine
            .build_context_projection(context_id, active_session_id, &HashSet::new())
            .await?;
        self.restore_prompt_pressure_measurement(&mut view).await?;
        Ok(view)
    }

    pub async fn seed_context_from_mind(
        &self,
        source_context_id: &str,
        source_version: Option<u64>,
        target_context_id: &str,
    ) -> Result<crate::orchestrator::context::MindSeedReceipt, DynError> {
        self.context_engine
            .seed_context_from_mind(source_context_id, source_version, target_context_id)
            .await
    }

    pub async fn mind_version(&self, context_id: &str) -> Result<u64, DynError> {
        self.context_engine.mind_version(context_id).await
    }

    pub async fn audit_mind_projection(
        &self,
        context_id: &str,
    ) -> Result<crate::orchestrator::context::MindProjectionAudit, DynError> {
        self.context_engine.audit_mind_projection(context_id).await
    }

    pub async fn import_session_projection(
        &self,
        source_context_id: &str,
        source_session_id: &str,
        target_context_id: &str,
        target_session_id: &str,
    ) -> Result<usize, DynError> {
        self.context_engine
            .import_session_projection(
                source_context_id,
                source_session_id,
                target_context_id,
                target_session_id,
            )
            .await
    }

    pub fn register_session_context(&self, session_id: &str, context_id: &str) {
        self.session_contexts
            .insert(session_id.to_string(), context_id.to_string());
    }
}

impl Orchestrator {
    pub(in crate::orchestrator::orchestrator) async fn selected_tool_call_activity_previews<E>(
        &self,
        session_id: &str,
        activation_route: Option<&ActivationRoute>,
        selected_tool_calls: &[crate::llm::ToolCallRepr],
        invalid_tool_arguments: &HashMap<String, E>,
    ) -> Result<Vec<serde_json::Value>, DynError> {
        let has_valid_jobs = self.execution_jobs.is_some();
        let mut resolved_tools = Vec::with_capacity(selected_tool_calls.len());
        let mut has_physical = false;
        for call in selected_tool_calls {
            let physical_tool = if has_valid_jobs && !invalid_tool_arguments.contains_key(&call.id)
            {
                self.registry.get(&call.func_name).filter(|tool| {
                    tool.execution_class_for_arguments(&call.arguments)
                        == crate::tool::ToolExecutionClass::PhysicalJob
                })
            } else {
                None
            };
            if physical_tool.is_some() {
                has_physical = true;
            }
            resolved_tools.push((call, physical_tool));
        }

        let (thread_target_id, session_default_target_id) = if has_physical {
            if let Some(session_store) = self.context_engine.session_store() {
                let thread_target_id = match activation_route {
                    Some(route) => session_store
                        .get_thread(&route.thread_id)
                        .await?
                        .and_then(|thread| thread.target_id),
                    None => None,
                };
                let deferred_target_id = match (thread_target_id.as_deref(), activation_route) {
                    (None, Some(route)) => self
                        .store
                        .query(crate::memory::QueryFilter {
                            event_id: Some(route.root_turn_id.clone()),
                            session_id: Some(session_id.to_string()),
                            ..Default::default()
                        })
                        .await?
                        .into_iter()
                        .find(|event| event.id == route.root_turn_id)
                        .and_then(|event| {
                            event
                                .payload
                                .get("deferred_target_id")
                                .and_then(serde_json::Value::as_str)
                                .map(str::trim)
                                .filter(|id| !id.is_empty())
                                .map(ToOwned::to_owned)
                        }),
                    _ => None,
                };
                let session_default_target_id = if thread_target_id.is_none() {
                    match deferred_target_id {
                        Some(id) => Some(id),
                        None => session_store
                            .get_session(session_id)
                            .await?
                            .and_then(|session| session.default_target_id),
                    }
                } else {
                    None
                };
                (thread_target_id, session_default_target_id)
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        let mut previews = Vec::with_capacity(resolved_tools.len());
        for (call, physical_tool) in resolved_tools {
            let mut preview = tool_call_activity_preview(call);
            if let (Some(tool), Some(object)) = (physical_tool.as_ref(), preview.as_object_mut()) {
                if let Some((target_id, source_target_id, destination_target_id)) =
                    resolve_preview_physical_target(
                        tool,
                        &call.arguments,
                        thread_target_id.as_deref(),
                        session_default_target_id.as_deref(),
                    )
                {
                    object.insert("target_id".to_string(), json!(target_id));
                    if let Some(source) = source_target_id {
                        object.insert("source_target_id".to_string(), json!(source));
                    }
                    if let Some(destination) = destination_target_id {
                        object.insert("destination_target_id".to_string(), json!(destination));
                    }
                }
            }
            previews.push(preview);
        }
        Ok(previews)
    }
}
