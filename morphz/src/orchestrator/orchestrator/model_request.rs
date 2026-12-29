use super::*;

impl Orchestrator {
    pub(in crate::orchestrator::orchestrator) async fn effective_model_request_policy(
        &self,
        session_id: &str,
        attempt_id: &str,
    ) -> Result<EffectiveModelRequestPolicy, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Model request policy resolution requires a persistent SessionStore")?;
        let session = session_store
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
        let mut route = self.activation_route(attempt_id);
        let mut thread_control_revision = None;
        if let Some(route) = route.as_mut() {
            let current = session_store
                .get_thread_evaluation_policy(&route.thread_id)
                .await?
                .ok_or("Model request policy Thread disappeared")?;
            let thread = current.thread;
            if thread.session_id != session.id
                || thread.context_id != session.context_id
                || thread.agent_id != session.agent_id
                || thread.generation != route.thread_generation
                || thread.lifecycle != ThreadLifecycle::Open
            {
                return Err("Model request policy is outside its live Thread generation".into());
            }
            // Unmodified tasks retain accepted Schedule/Activation precedence.
            // Only a durable operator choice supersedes that old snapshot;
            // its explicit clear must not resurrect the old input binding.
            if current.control_revision.is_some() {
                thread_control_revision = current.control_revision;
                route.explicit_model_alias = thread.model_alias;
                route.explicit_reasoning_effort = thread.reasoning_effort;
                // These fields are immutable admission snapshots, not a
                // fourth inheritance layer after an explicit operator clear.
                route.model_alias = self.client.model().unwrap_or_else(|| "direct".into());
                route.reasoning_effort = self
                    .client
                    .reasoning_effort()
                    .map(|effort| effort.as_str().to_string())
                    .unwrap_or_else(|| "provider_default".into());
            }
        }
        let mut policy = self.effective_model_request_policy_from_session(&session, route.as_ref());
        policy.thread_control_revision = thread_control_revision;
        if let (Some(supervisor), Some(binding)) = (
            &self.objective_supervisor,
            self.objective_evaluations.get_for_activation(attempt_id),
        ) {
            if let Some(objective) = supervisor.get(&binding.objective_id).await? {
                if !route
                    .as_ref()
                    .is_some_and(|route| route.explicit_model_alias.is_some())
                {
                    if let Some(model) = objective.model_alias {
                        policy.model_alias = model;
                        policy.session_snapshot.inherits_model = false;
                    }
                }
                if !route
                    .as_ref()
                    .is_some_and(|route| route.explicit_reasoning_effort.is_some())
                {
                    if let Some(effort) = objective.reasoning_effort {
                        policy.reasoning_effort = effort;
                        policy.session_snapshot.inherits_reasoning_effort = false;
                    }
                }
            }
        }
        Ok(policy)
    }

    pub(in crate::orchestrator::orchestrator) fn effective_model_request_policy_from_session(
        &self,
        session: &SessionRecord,
        route: Option<&ActivationRoute>,
    ) -> EffectiveModelRequestPolicy {
        let model_alias = route
            .as_ref()
            .and_then(|route| route.explicit_model_alias.clone())
            .or_else(|| session.model_alias.clone())
            .or_else(|| self.client.model())
            .or_else(|| route.as_ref().map(|route| route.model_alias.clone()))
            .unwrap_or_else(|| "direct".to_string());
        let reasoning_effort = route
            .as_ref()
            .and_then(|route| route.explicit_reasoning_effort.clone())
            .or_else(|| session.reasoning_effort.clone())
            .or_else(|| {
                self.client
                    .reasoning_effort()
                    .map(|effort| effort.as_str().to_string())
            })
            .or_else(|| route.map(|route| route.reasoning_effort.clone()))
            .unwrap_or_else(|| "provider_default".to_string());
        EffectiveModelRequestPolicy {
            model_alias,
            reasoning_effort,
            thread_control_revision: None,
            session_snapshot: crate::model_selection::SessionEvaluationSnapshot::new(
                session.model_alias.as_deref(),
                session.reasoning_effort.as_deref(),
                route.is_none_or(|route| route.explicit_model_alias.is_none()),
                route.is_none_or(|route| route.explicit_reasoning_effort.is_none()),
            ),
        }
    }

    /// Only a root Harness whose deterministic continuation returns this
    /// unchanged infer leaf can expose it as a provisional public reply.
    /// Ordinary eval tools, future work, nested infer and guessed field names
    /// have no such authority. The physical model identity remains the child.
    pub(in crate::orchestrator::orchestrator) async fn projected_reply_stream(
        &self,
        context_id: &str,
        session_id: &str,
        route: Option<&ActivationRoute>,
        physical_route: &[(String, serde_json::Value)],
    ) -> Result<
        Option<(
            crate::session_io::response_stream::ReplyProjector,
            Vec<(String, serde_json::Value)>,
        )>,
        DynError,
    > {
        let Some(source) = route.and_then(|route| route.inference_source.as_ref()) else {
            return Ok(None);
        };
        let Some(plan_id) = source["plan_execution_id"].as_str() else {
            return Ok(None);
        };
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(None);
        };
        let Some(plan) = store.get_plan_execution(plan_id).await? else {
            return Ok(None);
        };
        if plan.context_id != context_id || plan.session_id != session_id {
            return Ok(None);
        }
        let Some(parent) = self.activation_route(&plan.activation_id) else {
            return Ok(None);
        };
        if parent.internal_child_handoff
            || parent.returns_to_parent
            || parent.return_binding.format.id != "morphz.chat"
        {
            return Ok(None);
        }
        let Some(thread) = store.get_thread(&parent.thread_id).await? else {
            return Ok(None);
        };
        if thread.generation != parent.thread_generation
            || thread.lifecycle != crate::memory::ThreadLifecycle::Open
        {
            return Ok(None);
        }
        if thread.kind == crate::memory::ThreadKind::Execution {
            let Some(activation) = store.get_thread_activation(&parent.activation_id).await? else {
                return Ok(None);
            };
            let primary = thread.supervision.supervisor_kind
                == crate::memory::ThreadSupervisorKind::Objective
                && thread.supervision.origin_evaluation_id.is_none();
            if !primary
                && !self
                    .execution_result_is_interactive(&thread, &activation)
                    .await?
            {
                return Ok(None);
            }
        }
        let evaluation_id = plan
            .objective_evaluation_id
            .as_deref()
            .unwrap_or(&parent.root_turn_id);
        let Some(binding) =
            load_evaluation_harness_binding(self.store.as_ref(), evaluation_id).await?
        else {
            return Ok(None);
        };
        if stable_harness_entry_call_id(&binding, evaluation_id) != plan.tool_call_id {
            return Ok(None);
        }
        let machine: crate::sexpr_eval::PlanMachine = serde_json::from_value(plan.state_json)?;
        if !matches!(machine.pending_effect(), Some(crate::sexpr_eval::PlanEffect::Infer { sequence, .. }) if Some(*sequence) == source["effect_sequence"].as_u64())
        {
            return Ok(None);
        }
        let proofs = machine.reply_projections();
        if proofs.is_empty() {
            return Ok(None);
        }
        let mut public_route = Vec::new();
        self.append_activation_route(&parent.activation_id, &mut public_route);
        for key in [
            "model_attempt_id",
            "model_binding",
            "effective_reasoning_effort",
        ] {
            if let Some(pair) = physical_route.iter().find(|(name, _)| name == key) {
                public_route.push(pair.clone());
            }
        }
        let Some(model_attempt) = physical_route.iter().find_map(|(name, value)| {
            (name == "model_attempt_id")
                .then(|| value.as_str())
                .flatten()
        }) else {
            return Ok(None);
        };
        public_route.push((
            "publication_key".into(),
            json!(format!("infer_reply_{model_attempt}")),
        ));
        public_route.push((
            "result_source".into(),
            json!({
                "plan_execution_id": plan_id,
                "effect_sequence": source["effect_sequence"],
            }),
        ));
        Ok(Some((
            crate::session_io::response_stream::ReplyProjector::new(
                proofs,
                route.is_some_and(|route| {
                    route.return_binding.output.is_some()
                        && !crate::session_io::unified::selected(&route.return_binding)
                }),
            ),
            public_route,
        )))
    }

    pub(in crate::orchestrator::orchestrator) async fn request_model_completion_with_policy(
        &self,
        session_id: &str,
        attempt_id: &str,
        input: ModelCompletionInput<'_>,
        request_policy: &EffectiveModelRequestPolicy,
    ) -> Result<ModelCompletion, ModelCompletionError> {
        let admission_resource = self
            .client
            .provider_resource_key_for_requested_model(Some(&request_policy.model_alias));
        self.request_model_completion_for_resource(
            session_id,
            attempt_id,
            input,
            request_policy,
            &admission_resource,
        )
        .await
        .map_err(|error| error.with_provider_resource_snapshot(admission_resource))
    }

    pub(in crate::orchestrator::orchestrator) async fn request_model_completion_for_resource(
        &self,
        session_id: &str,
        attempt_id: &str,
        input: ModelCompletionInput<'_>,
        request_policy: &EffectiveModelRequestPolicy,
        admission_resource: &str,
    ) -> Result<ModelCompletion, ModelCompletionError> {
        let ModelCompletionInput {
            retained_images,
            peer_activations,
            history_page,
            mut cost_view,
            mut messages,
            tools,
            mut prompt_measurement,
            internal_return,
        } = input;
        let trace_attempt_id = internal_return
            .as_ref()
            .map(|binding| binding.parent_attempt_id)
            .unwrap_or(attempt_id);
        let stream_context_id = self
            .context_id_for_session(session_id)
            .map_err(ModelCompletionError::internal)?;
        let trace_route = self.activation_route(trace_attempt_id);
        let trace_root_turn_id = trace_route.as_ref().map(|route| route.root_turn_id.clone());
        if let Some(root_turn_id) = trace_root_turn_id.as_deref() {
            self.observability
                .begin_turn(root_turn_id, Some(&stream_context_id), Some(session_id));
            self.observability.record_turn_stage_since_boundary(
                root_turn_id,
                Some(&stream_context_id),
                Some(session_id),
                "context.build.completed",
                "provider.await_request_pipeline",
                "ok",
                Some("from=context.build.completed,to=provider.request_pipeline"),
            );
        }
        let model_input_usage = crate::model_input::inspect_model_input_messages(&messages)
            .map_err(ModelCompletionError::internal)?;
        let host_model_input_limits = self.model_input_config.request_limits();
        crate::model_input::validate_model_input_usage(
            model_input_usage,
            host_model_input_limits,
            "final model request (host policy)",
        )
        .map_err(ModelCompletionError::input)?;
        let explicit_dialogue_attempt = internal_return.is_none()
            && trace_route.as_ref().is_some_and(|route| {
                route.thread_kind == "dialogue_turn"
                    && self
                        .objective_evaluations
                        .get_for_activation(&route.activation_id)
                        .is_none()
            });
        self.admit_provider_circuit(
            admission_resource,
            &stream_context_id,
            explicit_dialogue_attempt,
        )
        .await
        .map_err(|failure| ModelCompletionError::provider(Box::new(failure) as DynError))?;
        let queue_timeout = std::time::Duration::from_secs(
            self.orchestrator_config
                .model_provider_queue_timeout_secs
                .max(1),
        );
        // Queueing and physical model execution have different clocks. A busy
        // semaphore is bounded independently; once admitted, active streaming
        // is governed by Provider idle timeout and an optional hard deadline.
        let queue_deadline = tokio::time::Instant::now() + queue_timeout;
        let provider_admission_started = Instant::now();
        let provider_slot = self.acquire_model_provider_slot(queue_deadline).await;
        let provider_admission_duration = provider_admission_started.elapsed();
        let provider_admission_outcome = if provider_slot.is_ok() { "ok" } else { "error" };
        self.observability.record_operation(
            "provider",
            "admission",
            provider_admission_duration,
            provider_admission_outcome,
        );
        if let Some(root_turn_id) = trace_root_turn_id.as_deref() {
            self.observability.record_turn_stage(
                root_turn_id,
                Some(&stream_context_id),
                Some(session_id),
                "provider.admission",
                provider_admission_duration,
                provider_admission_outcome,
                provider_slot
                    .as_ref()
                    .err()
                    .map(|_| "provider_admission_failed"),
            );
        }
        let _provider_slot = provider_slot
            .map_err(|failure| ModelCompletionError::provider(Box::new(failure) as DynError))?;
        let model_hard_deadline = self
            .orchestrator_config
            .model_attempt_hard_timeout_secs
            .filter(|seconds| *seconds > 0)
            .map(|seconds| {
                (
                    tokio::time::Instant::now() + std::time::Duration::from_secs(seconds),
                    seconds,
                )
            });
        let client = Arc::clone(&self.client);
        let (stream_tx, mut stream_rx) =
            tokio::sync::mpsc::unbounded_channel::<crate::llm::ModelStreamEvent>();
        let stream_bus = Arc::clone(&self.bus);
        let stream_session_id = session_id.to_string();
        let stream_attempt_id = attempt_id.to_string();
        let mut stream_route = Vec::new();
        stream_route.push(("model_attempt_id".to_string(), json!(attempt_id)));
        self.append_activation_route(trace_attempt_id, &mut stream_route);
        if internal_return.is_none() {
            if let Some(route) = trace_route.as_ref().filter(|route| {
                attempt_id
                    .strip_prefix(&route.activation_id)
                    .is_some_and(|suffix| suffix.starts_with("_response_retry_claim_"))
            }) {
                // New physical request, same user-facing publication as the final reply.
                stream_route.push(("publication_key".into(), json!(route.activation_id)));
            }
        }
        if internal_return.is_some() {
            // Keep the real parent causal route, but never publish an infer
            // business value as the parent's user-facing draft.
            stream_route.retain(|(key, _)| key != "model_output_visibility");
            stream_route.push(("model_output_visibility".into(), json!("internal")));
        }
        let configured_reasoning_effort = request_policy.reasoning_effort.clone();
        let request_reasoning_effort = (configured_reasoning_effort != "provider_default")
            .then(|| crate::llm::ReasoningEffort::parse(&configured_reasoning_effort))
            .flatten();
        let objective_id = stream_route.iter().find_map(|(key, value)| {
            (key == "objective_id")
                .then(|| value.as_str().map(ToOwned::to_owned))
                .flatten()
        });
        // Resolve and persist the complete physical request identity before
        // opening the Provider stream. Retries and recovery can therefore
        // explain exactly which route, endpoint and account were used instead
        // of re-running mutable routing policy after the fact.
        let provider_binding_started = Instant::now();
        let model_binding = client
            .bind_requested_model_attempt(
                &ModelRequestContext {
                    context_id: stream_context_id.clone(),
                    session_id: stream_session_id.clone(),
                    attempt_id: stream_attempt_id.clone(),
                    objective_id,
                    required_capabilities: Vec::new(),
                },
                Some(&request_policy.model_alias),
            )
            .await;
        let provider_binding_duration = provider_binding_started.elapsed();
        let provider_binding_outcome = if model_binding.is_ok() { "ok" } else { "error" };
        self.observability.record_operation(
            "provider",
            "bind_model_attempt",
            provider_binding_duration,
            provider_binding_outcome,
        );
        if let Some(root_turn_id) = trace_root_turn_id.as_deref() {
            self.observability.record_turn_stage(
                root_turn_id,
                Some(&stream_context_id),
                Some(session_id),
                "provider.bind_model_attempt",
                provider_binding_duration,
                provider_binding_outcome,
                model_binding
                    .as_ref()
                    .err()
                    .map(|_| "provider_binding_failed"),
            );
        }
        let mut model_binding = model_binding.map_err(model_binding_completion_error)?;
        if model_input_usage.attachment_count != 0 {
            client
                .bind_media_inputs(&mut model_binding)
                .await
                .map_err(ModelCompletionError::internal)?;
        }
        let bound_provider_resource = client.provider_resource_key_for_binding(&model_binding);
        if bound_provider_resource != admission_resource {
            self.admit_provider_circuit(
                &bound_provider_resource,
                &stream_context_id,
                explicit_dialogue_attempt,
            )
            .await
            .map_err(|failure| {
                ModelCompletionError::provider(Box::new(failure) as DynError)
                    .with_provider_resource_snapshot(bound_provider_resource.clone())
            })?;
        }
        let model_request_started_at = Utc::now();
        let effective_reasoning_effort =
            client.effective_reasoning_effort_for_binding(&model_binding, request_reasoning_effort);
        stream_route.push((
            "effective_reasoning_effort".to_string(),
            effective_reasoning_effort
                .map(|effort| json!(effort.as_str()))
                .unwrap_or(serde_json::Value::Null),
        ));
        let effective_model_input_limits =
            host_model_input_limits.stricter(model_binding.model_input_limits);
        let bound_usage = |input: &[Message], usage: crate::model_input::ModelInputUsage| {
            if usage.attachment_count == 0 {
                Ok(usage)
            } else {
                client.bound_model_input_usage(&model_binding, input, usage)
            }
        };
        let mut usage = bound_usage(&messages, model_input_usage);
        // The concrete provider's limits are only known after routing. Old
        // evidence can yield, but never remove a newly requested attachment.
        if !retained_images.is_empty()
            && usage.as_ref().map_or(true, |u| {
                crate::model_input::validate_model_input_usage(
                    *u,
                    effective_model_input_limits,
                    "image history",
                )
                .is_err()
            })
        {
            // Historical pixels can be interleaved with immutable text. Keep
            // the original positions and remove only the ones that do not fit.
            let priority: HashMap<_, _> = retained_images
                .iter()
                .copied()
                .enumerate()
                .map(|(recency, i)| (i, recency))
                .collect();
            let mut positions = Vec::with_capacity(messages.len());
            let mut history = Vec::new();
            for (i, message) in std::mem::take(&mut messages).into_iter().enumerate() {
                if priority.contains_key(&i)
                    && message.name.as_deref() == Some(crate::llm::MODEL_ATTACHMENT_MESSAGE_NAME)
                {
                    history.push((i, message));
                } else {
                    positions.push(i);
                    messages.push(message);
                }
            }
            history.sort_unstable_by_key(|(i, _)| priority[i]);
            let current = crate::model_input::inspect_model_input_messages(&messages)
                .map_err(ModelCompletionError::internal)?;
            let mut occupied =
                bound_usage(&messages, current).map_err(ModelCompletionError::internal)?;
            let mut keep = positions.into_iter().zip(messages).collect::<Vec<_>>();
            for (index, image) in history.into_iter().rev() {
                // Each retained message is one image. Reserve space for all
                // new outputs first, then take the newest images that fit.
                let one = std::slice::from_ref(&image);
                let raw = crate::model_input::inspect_model_input_messages(one)
                    .map_err(ModelCompletionError::internal)?;
                let Ok(item) = bound_usage(one, raw) else {
                    continue;
                };
                let mut next = occupied;
                if item.attachment_count == 1
                    && next.add(item.total_bytes).is_ok()
                    && crate::model_input::validate_model_input_usage(
                        next,
                        effective_model_input_limits,
                        "image history",
                    )
                    .is_ok()
                {
                    keep.push((index, image));
                    occupied = next;
                }
            }
            keep.sort_unstable_by_key(|(index, _)| *index);
            messages = keep.into_iter().map(|(_, m)| m).collect();
            usage = Ok(occupied);
            // Don't calibrate future prompts against the pre-trim envelope.
            prompt_measurement = None;
            if let Some(view) = cost_view.as_mut() {
                view.full = None;
                view.encoded = None;
            }
        }
        let model_input_usage = usage.map_err(ModelCompletionError::internal)?;
        stream_route.push(("model_binding".to_string(), json!(&model_binding)));
        let mut model_input_attributes = vec![
            (
                "model_input_attachment_count".to_string(),
                json!(model_input_usage.attachment_count),
            ),
            (
                "model_input_total_bytes".to_string(),
                json!(model_input_usage.total_bytes),
            ),
            (
                "model_input_largest_attachment_bytes".to_string(),
                json!(model_input_usage.largest_attachment_bytes),
            ),
            (
                "effective_model_input_limits".to_string(),
                json!(effective_model_input_limits),
            ),
            (
                "model_input_limit_source".to_string(),
                json!(if model_binding.model_input_limits.is_unspecified() {
                    "host-policy"
                } else {
                    "host-and-provider-model"
                }),
            ),
        ];
        if let Err(error) = crate::model_input::validate_model_input_usage(
            model_input_usage,
            effective_model_input_limits,
            if model_binding.model_input_limits.is_unspecified() {
                "final model request (host policy; service declares no attachment limit)"
            } else {
                "final model request (effective host and physical-model limits)"
            },
        ) {
            let detail = error.to_string();
            persist_model_attempt_state(
                &stream_bus,
                (
                    self.context_engine.session_store(),
                    &self.runtime_claimant_id,
                ),
                &stream_context_id,
                &stream_session_id,
                &stream_attempt_id,
                &stream_route,
                "input_rejected",
                true,
                false,
                Some(&detail),
                &model_input_attributes,
            )
            .await
            .map_err(ModelCompletionError::persistence)?;
            return Err(ModelCompletionError::input(error));
        }
        let ticket = self.economics.get().and_then(|m| {
            let r = trace_route.as_ref()?;
            let principal = r.initiating_principal_id.as_deref().unwrap_or(session_id);
            let view = cost_view?;
            // Only this request's authorized concurrent projection. A missing
            // generation is unknown; never borrow evidence from a prior run.
            let peers = peer_activations
                .iter()
                .map(|p| {
                    let epoch = self
                        .activation_routes
                        .get(&p.activation_id)
                        .filter(|route| {
                            route.thread_id == p.thread_id && route.root_turn_id == p.root_turn_id
                        })
                        .map(|route| route.thread_generation);
                    (p.thread_id.as_str(), p.root_turn_id.as_str(), epoch)
                })
                .collect::<Vec<_>>();
            m.begin(
                (&stream_context_id, principal),
                (&r.thread_id, &r.root_turn_id, r.thread_generation),
                &model_binding,
                &configured_reasoning_effort,
                view,
                &peers,
            )
        });
        // Audit the prediction at admission, before seeing any provider usage.
        if let Some(decision) = ticket.as_ref().and_then(|t| t.decision.as_ref()) {
            if let Ok(value) = serde_json::to_value(decision) {
                model_input_attributes.push(("context_shadow".into(), value));
            }
        } else if let Some(view) = cost_view {
            // The optional cost monitor can be disabled or busy. The request
            // decision must remain observable without depending on that lock.
            if let Some(reason) = view.delta_reason {
                model_input_attributes.push(("delta_reason".into(), serde_json::json!(reason)));
            }
            if let Some(assignment) = view.maintenance_assignment {
                model_input_attributes.push((
                    "maintenance_assignment".into(),
                    serde_json::json!(assignment),
                ));
            }
            for (stage, decision, tokens) in [
                (
                    "initial",
                    view.initial_budget,
                    view.initial_candidate_tokens,
                ),
                ("final", view.final_budget, view.final_candidate_tokens),
            ] {
                if let Some(decision) = decision {
                    model_input_attributes
                        .push((format!("{stage}_budget"), serde_json::json!(decision)));
                    if let Some(tokens) = tokens {
                        model_input_attributes.push((
                            format!("{stage}_candidate_tokens"),
                            serde_json::json!(tokens),
                        ));
                    }
                }
            }
        }
        persist_model_attempt_state(
            &stream_bus,
            (
                self.context_engine.session_store(),
                &self.runtime_claimant_id,
            ),
            &stream_context_id,
            &stream_session_id,
            &stream_attempt_id,
            &stream_route,
            "streaming",
            false,
            false,
            None,
            &model_input_attributes,
        )
        .await
        .map_err(ModelCompletionError::persistence)?;
        if let Some(root_turn_id) = trace_root_turn_id.as_deref() {
            self.observability.record_turn_checkpoint(
                root_turn_id,
                Some(&stream_context_id),
                Some(session_id),
                "provider.request_ready",
                "ok",
            );
        }
        let cache_wire = crate::provider::cache_evidence::Attempt::default();
        let reasoning_summary = Arc::new(Mutex::new(ModelReasoningSummaryAccumulator {
            history_page: prompt_measurement.as_ref().and(history_page),
            cache_wire: cache_wire.clone(),
            economics: self.economics.get().cloned(),
            ticket,
            ..Default::default()
        }));
        let forward_bus = Arc::clone(&stream_bus);
        let forward_store = self.context_engine.session_store();
        let forward_claimant = self.runtime_claimant_id.clone();
        let forward_session_id = stream_session_id.clone();
        let forward_context_id = stream_context_id.clone();
        let forward_attempt_id = stream_attempt_id.clone();
        let forward_route = stream_route.clone();
        let forward_reasoning_summary = Arc::clone(&reasoning_summary);
        let forward_prompt_measurement = prompt_measurement.clone();
        let timeout_prompt_measurement = prompt_measurement.clone();
        let forward_observability = Arc::clone(&self.observability);
        let forward_root_turn_id = trace_root_turn_id.clone();
        let response_annotations = trace_route
            .as_ref()
            .map(|route| route.response_annotations)
            .unwrap_or_default();
        let mut trace_return_binding = internal_return
            .as_ref()
            .map(|binding| binding.binding.clone())
            .or_else(|| {
                trace_route
                    .as_ref()
                    .map(|route| route.return_binding.clone())
            })
            .unwrap_or_else(|| {
                crate::session_io::response::ReturnBinding::new(
                    "",
                    0,
                    &forward_attempt_id,
                    !response_annotations.is_off(),
                )
            });
        let prepared_native = if trace_return_binding.is_native() {
            Some(
                crate::session_io::native::prepare_projected(
                    &trace_return_binding,
                    &model_binding.capabilities,
                    tools.clone(),
                )
                .map_err(|error| ModelCompletionError::input(Box::new(error)))?,
            )
        } else {
            None
        };
        // The inline infer already has its own statically narrowed directory.
        // Parent phase restrictions must not rewrite its independent binding;
        // an empty child directory needs no provider-specific tool override.
        let suppress_native_calls = internal_return.is_none()
            && trace_route
                .as_ref()
                .is_some_and(|route| !route.native_calls_allowed);
        let (output_encoding, tool_choice) = if let Some(native) = &prepared_native {
            (
                native.options.output_encoding.clone(),
                if suppress_native_calls {
                    Some(crate::llm::ModelToolChoice::None)
                } else {
                    native.options.tool_choice
                },
            )
        } else {
            let (bound, encoding, choice) = crate::session_io::unified::prepare_request(
                &trace_return_binding,
                &model_binding.capabilities,
                &tools,
            );
            trace_return_binding = bound;
            (encoding, choice)
        };
        // The declared v2 receiving format travels with this completion, not
        // through a mutable route or later provider generation capabilities.
        let legacy_v2_return = crate::session_io::unified::selected(&trace_return_binding)
            .then(|| trace_return_binding.clone());
        let projected = if internal_return.is_some() {
            None
        } else {
            self.projected_reply_stream(
                &stream_context_id,
                session_id,
                trace_route.as_ref(),
                &stream_route,
            )
            .await
            .map_err(ModelCompletionError::internal)?
        };
        let projected_accumulator =
            Arc::new(Mutex::new(ModelReasoningSummaryAccumulator::default()));
        let projected_route = projected.as_ref().map(|(_, route)| route.clone());
        let forward_projected_accumulator = Arc::clone(&projected_accumulator);
        let stream_forwarder = tokio::spawn(async move {
            let mut projected = projected;
            let mut projected_started = false;
            let mut projected_sequence = 0u64;
            // V2's own normalizer projects its declared body. Historical
            // no-evidence replay also retains its old implicit-value behavior;
            // neither path should receive a second outer-body projection.
            let project_raw_evaluation = trace_return_binding.output.is_some()
                && !crate::session_io::unified::selected(&trace_return_binding);
            let mut normalizer = crate::session_io::response_stream::ModelStreamNormalizer::new(
                trace_return_binding,
            );
            let mut native_stream = prepared_native
                .map(|prepared| crate::session_io::native::Stream::new(prepared.binding));
            let mut native_failure = None;
            let stream_started_at = tokio::time::Instant::now();
            let mut text_delta_count = 0u64;
            let mut text_chars = 0usize;
            let mut reasoning_summary_delta_count = 0u64;
            let mut reasoning_summary_chars = 0usize;
            let mut first_text_delta_ms = None;
            let mut provider_started_recorded = false;
            let mut first_output_recorded = false;
            let mut observed_stream_phase = None;
            let mut lost_claim = false;
            while let Some(stream_event) = stream_rx.recv().await {
                let normalized = if let Some(native) = &mut native_stream {
                    let events = native.push(stream_event.clone());
                    if !matches!(stream_event, crate::llm::ModelStreamEvent::Failed { .. }) {
                        for event in &events {
                            if let crate::llm::ModelStreamEvent::Failed { message } = event {
                                native_failure = Some(message.clone());
                            }
                        }
                    }
                    events
                } else {
                    normalizer.push(stream_event.clone())
                };
                let projection_events = if project_raw_evaluation {
                    vec![stream_event]
                } else {
                    normalized.clone()
                };
                for projection_event in &projection_events {
                    if lost_claim {
                        break;
                    }
                    if let Some((projector, route)) = &mut projected {
                        let (text, replace) = match projection_event {
                            crate::llm::ModelStreamEvent::TextDelta { text } => (text, false),
                            crate::llm::ModelStreamEvent::TextSnapshot { text } => (text, true),
                            _ => continue,
                        };
                        if replace {
                            projector.reset();
                        }
                        match projector.push(text.as_str()) {
                            Ok(text) if replace || !text.is_empty() => {
                                let now = Utc::now();
                                if let (Some(proof), Some((_, source))) = (
                                    projector.proof(),
                                    route.iter_mut().find(|(name, _)| name == "result_source"),
                                ) {
                                    source["path"] = json!(proof.path);
                                }
                                let mut events = Vec::new();
                                if !projected_started {
                                    events.push(crate::llm::ModelStreamEvent::Started);
                                    projected_started = true;
                                }
                                events.push(if replace {
                                    crate::llm::ModelStreamEvent::TextSnapshot {
                                        text: text.clone(),
                                    }
                                } else {
                                    crate::llm::ModelStreamEvent::TextDelta { text: text.clone() }
                                });
                                {
                                    let mut accumulator =
                                        forward_projected_accumulator.lock().await;
                                    accumulator.public_text_started_at.get_or_insert(now);
                                    if replace {
                                        accumulator.public_text = text;
                                    } else {
                                        accumulator.public_text.push_str(&text);
                                    }
                                }
                                for stream in events {
                                    projected_sequence += 1;
                                    let mut payload = vec![
                                        ("context_id".into(), json!(forward_context_id)),
                                        ("session_id".into(), json!(forward_session_id)),
                                        ("attempt_id".into(), json!(forward_attempt_id)),
                                        ("stream".into(), json!(stream)),
                                    ];
                                    payload.extend(route.clone());
                                    let mut event = Event::new(
                                        format!("projected_stream_{forward_attempt_id}_{projected_sequence}"),
                                        "Runtime".into(),
                                        "runtime_ephemeral".into(),
                                        "runtime/model_stream".into(),
                                        payload.into_iter().collect(),
                                    );
                                    event.timestamp = now;
                                    forward_bus.publish_ephemeral(event).await?;
                                }
                            }
                            Err(error) => {
                                forward_projected_accumulator.lock().await.failure =
                                    Some(error.to_string());
                            }
                            _ => {}
                        }
                    }
                }
                // Opaque Provider state remains in the Attempt; reply JSON and
                // annotation metadata never enter public draft persistence.
                for stream_event in normalized {
                    let stream_event_at = Utc::now();
                    if matches!(&stream_event, crate::llm::ModelStreamEvent::Started)
                        && !provider_started_recorded
                    {
                        provider_started_recorded = true;
                        let duration = stream_started_at.elapsed();
                        forward_observability.record_operation(
                            "provider",
                            "stream_open",
                            duration,
                            "ok",
                        );
                        if let Some(root_turn_id) = forward_root_turn_id.as_deref() {
                            forward_observability.record_turn_checkpoint(
                                root_turn_id,
                                Some(&forward_context_id),
                                Some(&forward_session_id),
                                "provider.stream_started",
                                "ok",
                            );
                        }
                    }
                    let is_first_output = matches!(
                        &stream_event,
                        crate::llm::ModelStreamEvent::TextDelta { .. }
                            | crate::llm::ModelStreamEvent::ReasoningStarted
                            | crate::llm::ModelStreamEvent::ReasoningSummaryDelta { .. }
                            | crate::llm::ModelStreamEvent::ToolCallStarted { .. }
                            | crate::llm::ModelStreamEvent::ToolArgumentsDelta { .. }
                    );
                    if is_first_output && !first_output_recorded {
                        first_output_recorded = true;
                        let duration = stream_started_at.elapsed();
                        forward_observability.record_operation(
                            "provider",
                            "time_to_first_output",
                            duration,
                            "ok",
                        );
                        if let Some(root_turn_id) = forward_root_turn_id.as_deref() {
                            forward_observability.record_turn_checkpoint(
                                root_turn_id,
                                Some(&forward_context_id),
                                Some(&forward_session_id),
                                "provider.first_output",
                                "ok",
                            );
                        }
                    }
                    let phase = match &stream_event {
                        crate::llm::ModelStreamEvent::ReasoningStarted => Some("reasoning"),
                        crate::llm::ModelStreamEvent::ReasoningSummaryDelta { text }
                            if !text.is_empty() =>
                        {
                            Some("reasoning")
                        }
                        crate::llm::ModelStreamEvent::ReasoningCompleted
                        | crate::llm::ModelStreamEvent::ReasoningSummaryCompleted => {
                            Some("waiting_final_output")
                        }
                        crate::llm::ModelStreamEvent::TextDelta { text }
                        | crate::llm::ModelStreamEvent::TextSnapshot { text }
                            if !text.is_empty() =>
                        {
                            Some("streaming_text")
                        }
                        crate::llm::ModelStreamEvent::ToolCallStarted { .. } => {
                            Some("generating_tool_call")
                        }
                        _ => None,
                    };
                    if let Some(phase) = phase.filter(|phase| observed_stream_phase != Some(*phase))
                    {
                        observed_stream_phase = Some(phase);
                        if let Err(error) = persist_model_attempt_state(
                            &forward_bus,
                            (forward_store.clone(), &forward_claimant),
                            &forward_context_id,
                            &forward_session_id,
                            &forward_attempt_id,
                            &forward_route,
                            phase,
                            false,
                            false,
                            None,
                            &[],
                        )
                        .await
                        {
                            lost_claim |= error.is::<LostActivationClaim>();
                            tracing::warn!(event_code = "orchestrator.model_stream.phase_persist_failed", %error, "Failed to persist observed model phase");
                        }
                    }
                    match &stream_event {
                        crate::llm::ModelStreamEvent::TextSnapshot { text } => {
                            let mut summary = forward_reasoning_summary.lock().await;
                            summary.public_text = text.clone();
                            summary
                                .public_text_started_at
                                .get_or_insert(stream_event_at);
                        }
                        crate::llm::ModelStreamEvent::TextDelta { text } => {
                            text_delta_count = text_delta_count.saturating_add(1);
                            text_chars = text_chars.saturating_add(text.chars().count());
                            {
                                let mut summary = forward_reasoning_summary.lock().await;
                                if !text.is_empty() {
                                    summary
                                        .public_text_started_at
                                        .get_or_insert(stream_event_at);
                                    summary.public_text.push_str(text);
                                }
                            }
                            first_text_delta_ms.get_or_insert_with(|| {
                                u64::try_from(stream_started_at.elapsed().as_millis())
                                    .unwrap_or(u64::MAX)
                            });
                        }
                        crate::llm::ModelStreamEvent::ReasoningSummaryDelta { text } => {
                            reasoning_summary_delta_count =
                                reasoning_summary_delta_count.saturating_add(1);
                            reasoning_summary_chars =
                                reasoning_summary_chars.saturating_add(text.chars().count());
                            forward_reasoning_summary.lock().await.text.push_str(text);
                        }
                        crate::llm::ModelStreamEvent::ProviderContinuation { continuation } => {
                            // This is opaque protocol state, not a presentation
                            // event. Keep it inside the physical Attempt and never
                            // broadcast raw reasoning to Dashboard/TUI clients.
                            forward_reasoning_summary.lock().await.provider_continuation =
                                Some(continuation.clone());
                            continue;
                        }
                        crate::llm::ModelStreamEvent::Usage { usage } => {
                            let mut summary = forward_reasoning_summary.lock().await;
                            summary.usage.merge_from(usage);
                        }
                        crate::llm::ModelStreamEvent::Incomplete { reason } => {
                            if let Err(error) = persist_model_attempt_state(
                            &forward_bus,
                            (forward_store.clone(), &forward_claimant),
                            &forward_context_id,
                            &forward_session_id,
                            &forward_attempt_id,
                            &forward_route,
                            "settling",
                            false,
                            true,
                            Some(&format!(
                                "provider response incomplete ({reason}); Runtime is classifying continuation"
                            )),
                            &[],
                        )
                        .await
                        {
                            lost_claim |= error.is::<LostActivationClaim>();
                            tracing::warn!(event_code = "orchestrator.model_stream.incomplete_persist_failed", %error, "Failed to persist model-response incomplete state");
                        }
                            tracing::info!(
                                session_id = %forward_session_id,
                                attempt_id = %forward_attempt_id,
                                reason,
                                event_code = "orchestrator.model_stream.incomplete",
                                "Native model stream reached an incomplete terminal"
                            );
                        }
                        crate::llm::ModelStreamEvent::Completed => {
                            forward_projected_accumulator.lock().await.complete = true;
                            forward_reasoning_summary.lock().await.complete = true;
                            if let Err(error) = persist_model_attempt_state(
                                &forward_bus,
                                (forward_store.clone(), &forward_claimant),
                                &forward_context_id,
                                &forward_session_id,
                                &forward_attempt_id,
                                &forward_route,
                                "settling",
                                false,
                                false,
                                Some("provider response completed; Runtime is classifying output"),
                                &[],
                            )
                            .await
                            {
                                lost_claim |= error.is::<LostActivationClaim>();
                                tracing::warn!(event_code = "orchestrator.model_stream.response_completion_persist_failed", %error, "Failed to persist model-response completion state");
                            }
                            tracing::info!(
                                session_id = %forward_session_id,
                                attempt_id = %forward_attempt_id,
                                text_delta_count,
                                text_chars,
                                reasoning_summary_delta_count,
                                reasoning_summary_chars,
                                first_text_delta_ms,
                                total_stream_ms = u64::try_from(stream_started_at.elapsed().as_millis()).unwrap_or(u64::MAX),
                                event_code = "orchestrator.model_stream.completed",
                                "Native model stream completed"
                            );
                            forward_observability.record_operation(
                                "provider",
                                "response_stream",
                                stream_started_at.elapsed(),
                                "ok",
                            );
                            if let Some(root_turn_id) = forward_root_turn_id.as_deref() {
                                forward_observability.record_turn_stage(
                                    root_turn_id,
                                    Some(&forward_context_id),
                                    Some(&forward_session_id),
                                    "provider.stream_completed",
                                    stream_started_at.elapsed(),
                                    "ok",
                                    None,
                                );
                            }
                        }
                        crate::llm::ModelStreamEvent::Failed { message } => {
                            forward_projected_accumulator.lock().await.failure =
                                Some(message.clone());
                            forward_reasoning_summary.lock().await.failure = Some(message.clone());
                            forward_observability.record_operation(
                                "provider",
                                "response_stream",
                                stream_started_at.elapsed(),
                                "error",
                            );
                            if let Some(root_turn_id) = forward_root_turn_id.as_deref() {
                                forward_observability.record_turn_stage(
                                    root_turn_id,
                                    Some(&forward_context_id),
                                    Some(&forward_session_id),
                                    "provider.stream_completed",
                                    stream_started_at.elapsed(),
                                    "error",
                                    Some("provider_stream_failed"),
                                );
                            }
                        }
                        _ => {}
                    }
                    // Continue collecting accounting evidence, never forward
                    // a superseded attempt's text after confirming revocation.
                    if lost_claim {
                        continue;
                    }
                    let mut payload = vec![
                        ("context_id".to_string(), json!(&forward_context_id)),
                        ("session_id".to_string(), json!(&forward_session_id)),
                        ("attempt_id".to_string(), json!(&forward_attempt_id)),
                        ("stream".to_string(), json!(stream_event)),
                    ];
                    payload.extend(forward_route.clone());
                    let event_id = match new_publication_event_id("model_stream") {
                        Ok(id) => id,
                        Err(error) => {
                            tracing::debug!(event_code = "orchestrator.model_stream.ephemeral_identity_failed", %error, "Failed to create an ephemeral model-stream Event identity");
                            continue;
                        }
                    };
                    let mut event = Event::new(
                        event_id,
                        "Model-Provider".to_string(),
                        "runtime_ephemeral".to_string(),
                        "runtime/model_stream".to_string(),
                        payload.into_iter().collect(),
                    );
                    event.timestamp = stream_event_at;
                    if let Err(error) = forward_bus.publish_ephemeral(event).await {
                        tracing::debug!(event_code = "orchestrator.model_stream.ephemeral_event_publish_failed", %error, "Failed to publish an ephemeral model-stream Event");
                    }
                }
            }
            if let Some(message) = native_failure {
                return Err(Box::new(response_annotations::ProtocolError(message)) as DynError);
            }
            // Only a successful Provider result requires complete native items.
            // Persist the already public prefix even when the stream was cut short;
            // explicit violations detected by push() still fail above.
            let evidence = native_stream
                .as_ref()
                .map(|native| native.evidence())
                .transpose();
            let incomplete = evidence.is_err();
            if let Some((_, route)) = projected.as_ref() {
                persist_model_public_output(
                    &forward_bus,
                    (forward_store.clone(), &forward_claimant),
                    (&forward_context_id, &forward_session_id),
                    &forward_attempt_id,
                    route,
                    &forward_projected_accumulator,
                    incomplete,
                )
                .await?;
            }
            persist_model_public_output(
                &forward_bus,
                (forward_store.clone(), &forward_claimant),
                (&forward_context_id, &forward_session_id),
                &forward_attempt_id,
                &forward_route,
                &forward_reasoning_summary,
                incomplete,
            )
            .await?;
            persist_model_usage(
                &forward_bus,
                &forward_context_id,
                &forward_session_id,
                &forward_attempt_id,
                &forward_route,
                &forward_reasoning_summary,
                forward_prompt_measurement.as_ref(),
            )
            .await?;
            persist_model_reasoning_summary(
                &forward_bus,
                &forward_context_id,
                &forward_session_id,
                &forward_attempt_id,
                &forward_route,
                &forward_reasoning_summary,
                incomplete,
            )
            .await?;
            Ok(evidence)
        });
        let provider_request_started = Instant::now();
        let result = if client.supports_async_cancellation() {
            // Protocol-native clients are fully asynchronous. Keeping their
            // future in this task means timeout/cancellation drops the reqwest
            // future itself and therefore closes the underlying HTTP request.
            let completion = cache_wire.run(client.create_completion_bound_stream_with_options(
                &model_binding,
                messages,
                tools,
                prompt_measurement,
                stream_tx,
                crate::llm::ModelRequestOptions {
                    reasoning_effort: Some(request_reasoning_effort),
                    output_encoding,
                    tool_choice,
                },
            ));
            if let Some((deadline, seconds)) = model_hard_deadline {
                match tokio::time::timeout_at(deadline, completion).await {
                    Ok(result) => result,
                    Err(_) => {
                        let failure = ModelFailure::new(
                            ModelFailureKind::HardDeadlineExceeded,
                            format!("model hard deadline exceeded after {seconds}s"),
                        );
                        stream_forwarder.abort();
                        let _ = stream_forwarder.await;
                        if let Some(route) = projected_route.as_ref() {
                            persist_model_public_output(
                                &stream_bus,
                                (
                                    self.context_engine.session_store(),
                                    &self.runtime_claimant_id,
                                ),
                                (&stream_context_id, &stream_session_id),
                                &stream_attempt_id,
                                route,
                                &projected_accumulator,
                                true,
                            )
                            .await
                            .map_err(ModelCompletionError::persistence)?;
                        }
                        persist_model_public_output(
                            &stream_bus,
                            (
                                self.context_engine.session_store(),
                                &self.runtime_claimant_id,
                            ),
                            (&stream_context_id, &stream_session_id),
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            true,
                        )
                        .await
                        .map_err(ModelCompletionError::persistence)?;
                        persist_model_usage(
                            &stream_bus,
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            timeout_prompt_measurement.as_ref(),
                        )
                        .await
                        .map_err(ModelCompletionError::persistence)?;
                        self.remember_prompt_usage_anchor(
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            timeout_prompt_measurement.as_ref(),
                            &reasoning_summary,
                        )
                        .await;
                        persist_model_reasoning_summary(
                            &stream_bus,
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            true,
                        )
                        .await
                        .map_err(|persist_error| {
                            ModelCompletionError::persistence(persist_error)
                        })?;
                        // Partial reasoning is progress evidence, not a
                        // recovery signal.  The physical request still
                        // failed, so Objectives waiting on this Provider must
                        // enter the same durable reconnect loop.
                        self.record_provider_failure(
                            &stream_context_id,
                            &bound_provider_resource,
                            Some(model_binding.clone()),
                            &failure,
                        )
                        .await;
                        return Err(ModelCompletionError::with_summary_from(
                            Box::new(failure) as DynError,
                            &reasoning_summary,
                            ModelCompletionErrorOrigin::Provider,
                        )
                        .await);
                    }
                }
            } else {
                completion.await
            }
        } else {
            // Compatibility boundary for custom clients and test doubles that
            // may synchronously block inside an async method. A Tokio timeout
            // cannot pre-empt such code, so keep it off the Runtime workers.
            let (model_tx, model_rx) = tokio::sync::oneshot::channel();
            let thread_model_binding = model_binding.clone();
            std::thread::Builder::new()
                .name(format!("morphz-llm-{attempt_id}"))
                .spawn(move || {
                    let result = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|error| Box::new(error) as DynError)
                        .and_then(|runtime| {
                            runtime.block_on(cache_wire.run(
                                client.create_completion_bound_stream_with_options(
                                    &thread_model_binding,
                                    messages,
                                    tools,
                                    prompt_measurement,
                                    stream_tx,
                                    crate::llm::ModelRequestOptions {
                                        reasoning_effort: Some(request_reasoning_effort),
                                        output_encoding,
                                        tool_choice,
                                    },
                                ),
                            ))
                        });
                    let _ = model_tx.send(result);
                })
                .map_err(|error| ModelCompletionError::internal(Box::new(error) as DynError))?;
            if let Some((deadline, seconds)) = model_hard_deadline {
                match tokio::time::timeout_at(deadline, model_rx).await {
                    Ok(Ok(result)) => result,
                    Ok(Err(error)) => Err(error.into()),
                    Err(_) => {
                        let failure = ModelFailure::new(
                            ModelFailureKind::HardDeadlineExceeded,
                            format!("model hard deadline exceeded after {seconds}s"),
                        );
                        stream_forwarder.abort();
                        let _ = stream_forwarder.await;
                        if let Some(route) = projected_route.as_ref() {
                            persist_model_public_output(
                                &stream_bus,
                                (
                                    self.context_engine.session_store(),
                                    &self.runtime_claimant_id,
                                ),
                                (&stream_context_id, &stream_session_id),
                                &stream_attempt_id,
                                route,
                                &projected_accumulator,
                                true,
                            )
                            .await
                            .map_err(ModelCompletionError::persistence)?;
                        }
                        persist_model_public_output(
                            &stream_bus,
                            (
                                self.context_engine.session_store(),
                                &self.runtime_claimant_id,
                            ),
                            (&stream_context_id, &stream_session_id),
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            true,
                        )
                        .await
                        .map_err(ModelCompletionError::persistence)?;
                        persist_model_usage(
                            &stream_bus,
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            timeout_prompt_measurement.as_ref(),
                        )
                        .await
                        .map_err(ModelCompletionError::persistence)?;
                        self.remember_prompt_usage_anchor(
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            timeout_prompt_measurement.as_ref(),
                            &reasoning_summary,
                        )
                        .await;
                        persist_model_reasoning_summary(
                            &stream_bus,
                            &stream_context_id,
                            &stream_session_id,
                            &stream_attempt_id,
                            &stream_route,
                            &reasoning_summary,
                            true,
                        )
                        .await
                        .map_err(|persist_error| {
                            ModelCompletionError::persistence(persist_error)
                        })?;
                        self.record_provider_failure(
                            &stream_context_id,
                            &bound_provider_resource,
                            Some(model_binding.clone()),
                            &failure,
                        )
                        .await;
                        return Err(ModelCompletionError::with_summary_from(
                            Box::new(failure) as DynError,
                            &reasoning_summary,
                            ModelCompletionErrorOrigin::Provider,
                        )
                        .await);
                    }
                }
            } else {
                model_rx
                    .await
                    .map_err(|error| error.into())
                    .and_then(|value| value)
            }
        };
        let provider_request_duration = provider_request_started.elapsed();
        let provider_request_outcome = if result.is_ok() { "ok" } else { "error" };
        self.observability.record_operation(
            "provider",
            "request",
            provider_request_duration,
            provider_request_outcome,
        );
        if let Some(root_turn_id) = trace_root_turn_id.as_deref() {
            self.observability.record_turn_stage(
                root_turn_id,
                Some(&stream_context_id),
                Some(session_id),
                "provider.request",
                provider_request_duration,
                provider_request_outcome,
                result.as_ref().err().map(|_| "provider_request_failed"),
            );
        }
        let forward_result = stream_forwarder.await.map(|forward| {
            forward.and_then(|evidence| match evidence {
                Err(error) if result.is_err() => {
                    // Missing item terminals are expected on disconnect. Keep the
                    // typed Provider failure for classification and recovery.
                    tracing::warn!(
                        event_code = "orchestrator.model_stream.incomplete_native_evidence",
                        attempt_id = %stream_attempt_id,
                        %error,
                        "Provider failed before native message completion"
                    );
                    Ok(None)
                }
                Err(error) => Err(
                    Box::new(response_annotations::ProtocolError(error.to_string())) as DynError,
                ),
                Ok(evidence) => Ok(evidence),
            })
        });
        self.remember_prompt_usage_anchor(
            &stream_context_id,
            &stream_session_id,
            &stream_attempt_id,
            timeout_prompt_measurement.as_ref(),
            &reasoning_summary,
        )
        .await;
        let outcome = match (result, forward_result) {
            (result, Ok(Err(error))) if error.is::<response_annotations::ProtocolError>() => {
                // Invalid reply control must not be downgraded into a Provider
                // empty/incomplete response that would trigger a repair round.
                Err(ModelCompletionError::with_summary_from(
                    error,
                    &reasoning_summary,
                    ModelCompletionErrorOrigin::RuntimeInput,
                )
                .await
                .with_rejected_response(result.ok()))
            }
            (Err(error), _) => Err(ModelCompletionError::with_summary_from(
                error,
                &reasoning_summary,
                ModelCompletionErrorOrigin::Provider,
            )
            .await),
            (Ok(_), Err(error)) => Err(ModelCompletionError::with_summary_from(
                Box::new(error) as DynError,
                &reasoning_summary,
                ModelCompletionErrorOrigin::RuntimeInternal,
            )
            .await),
            (Ok(_), Ok(Err(error))) => {
                let origin = if error.is::<response_annotations::ProtocolError>() {
                    ModelCompletionErrorOrigin::RuntimeInput
                } else {
                    ModelCompletionErrorOrigin::RuntimePersistence
                };
                Err(
                    ModelCompletionError::with_summary_from(error, &reasoning_summary, origin)
                        .await,
                )
            }
            (Ok(response), Ok(Ok(native_response))) => {
                let summary = reasoning_summary.lock().await;
                Ok(ModelCompletion {
                    reported_tokens: (summary.usage.input_tokens, summary.usage.output_tokens),
                    response,
                    provider_continuation: summary.provider_continuation.clone(),
                    native_response,
                    legacy_v2_return,
                })
            }
        }
        .map_err(|error| {
            error.with_model_configuration_snapshot(model_request_started_at, model_binding.clone())
        });
        match &outcome {
            Ok(_) => self.record_provider_success(&bound_provider_resource).await,
            // A completed response that contains provider-authored reasoning
            // but no final text/tool call is not a Provider outage.  It is
            // the normal "reasoning-only" boundary used by long-thinking
            // models (notably GLM): the caller will append the durable
            // summary and immediately issue a continuation request.
            //
            // Treating this parser-level empty-response error as a Provider
            // failure opens the shared circuit *before* that continuation can
            // be submitted.  The Objective is then woken later from its base
            // Context, which loses the in-memory continuation history and
            // causes the model to reason about the same work repeatedly.
            Err(error)
                if error.origin == ModelCompletionErrorOrigin::Provider
                    && matches!(
                        error.failure().kind,
                        ModelFailureKind::EmptyResponse
                            | ModelFailureKind::OutputLimit
                            | ModelFailureKind::IncompleteResponse
                            | ModelFailureKind::SafetyRefusal
                    ) =>
            {
                self.record_provider_success(&bound_provider_resource).await;
            }
            Err(error)
                if error.origin == ModelCompletionErrorOrigin::Provider
                    && error.failure().kind.is_request_scoped_latency()
                    && (!error.reasoning_summary.trim().is_empty()
                        || !error.partial_text.trim().is_empty()) =>
            {
                // The caller can continue from durable reasoning or the
                // already received public-text prefix. Do not schedule a
                // competing Objective wake-up for the same Activation.
            }
            Err(error) if error.origin == ModelCompletionErrorOrigin::Provider => {
                // A real transport/provider failure may also have emitted a
                // partial reasoning fragment.  Keep the recovery circuit for
                // that case: the next attempt must wait for a healthy
                // Provider rather than mistake partial data for completion.
                let failure = error.failure();
                self.record_provider_failure(
                    &stream_context_id,
                    &bound_provider_resource,
                    Some(model_binding.clone()),
                    &failure,
                )
                .await;
            }
            Err(_) => {}
        }
        outcome
    }

    pub(in crate::orchestrator::orchestrator) async fn remember_prompt_usage_anchor(
        &self,
        context_id: &str,
        session_id: &str,
        attempt_id: &str,
        measurement: Option<&PromptTokenCount>,
        accumulator: &Arc<Mutex<ModelReasoningSummaryAccumulator>>,
    ) {
        let Some(measurement) = measurement else {
            return;
        };
        let (input_tokens, history_page) = {
            let data = accumulator.lock().await;
            (data.usage.input_tokens, data.history_page)
        };
        let Some(actual_input_tokens) = input_tokens.and_then(|value| usize::try_from(value).ok())
        else {
            return;
        };
        // An encoded request is nonempty. A zero input report carries no
        // calibration signal and must not displace the last real measurement.
        if actual_input_tokens == 0 {
            return;
        }
        let counter_source = local_counter_source(&measurement.source);
        let next = DurablePromptUsageAnchor {
            history_page,
            calibration_shape: measurement.calibration_shape,
            actual_input_tokens,
            growth: 0,
            prediction_shortfall: actual_input_tokens.saturating_sub(measurement.tokens),
            local_base_estimate_tokens: measurement.base_estimate_tokens,
            counter_source: counter_source.clone(),
            attempt_id: attempt_id.to_string(),
        };
        let key = (
            context_id.to_string(),
            session_id.to_string(),
            measurement.model.clone(),
            counter_source,
        );
        self.prompt_usage_anchors
            .entry(key)
            .or_default()
            .record(next);
    }

    pub(in crate::orchestrator::orchestrator) async fn restore_prompt_usage_anchor(
        &self,
        context_id: &str,
        session_id: &str,
        model: &str,
        counter_source: &str,
        calibration_shape: Option<u64>,
    ) -> Result<Option<DurablePromptUsageAnchor>, DynError> {
        let key = (
            context_id.to_string(),
            session_id.to_string(),
            model.to_string(),
            counter_source.to_string(),
        );
        if let Some(recent) = self.prompt_usage_anchors.get(&key) {
            // A never-seen shape must not start another history scan.
            return Ok(recent.matching(calibration_shape).cloned());
        }

        let events = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                topic: Some("runtime/model_usage".to_string()),
                latest_k: Some(64),
                ..Default::default()
            })
            .await?;
        let mut anchors = events.into_iter().rev().filter_map(|event| {
            let event_model = event
                .payload
                .get("prompt_measurement_model")
                .or_else(|| event.payload.get("model"))?
                .as_str()?;
            let event_source = event.payload.get("counter_source")?.as_str()?;
            if event_model != model || local_counter_source(event_source) != counter_source {
                return None;
            }
            let actual_input_tokens =
                usize::try_from(event.payload.get("usage")?.get("input_tokens")?.as_u64()?).ok()?;
            if actual_input_tokens == 0 {
                return None;
            }
            Some(DurablePromptUsageAnchor {
                history_page: event
                    .payload
                    .get("history_page")
                    .and_then(|v| serde_json::from_value(v.clone()).ok()),
                growth: 0,
                prediction_shortfall: event
                    .payload
                    .get("predicted_input_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .map_or(0, |n| actual_input_tokens.saturating_sub(n)),
                calibration_shape: event
                    .payload
                    .get("calibration_shape")
                    .and_then(serde_json::Value::as_u64),
                actual_input_tokens,
                local_base_estimate_tokens: usize::try_from(
                    event.payload.get("local_base_estimate_tokens")?.as_u64()?,
                )
                .ok()?,
                counter_source: counter_source.to_string(),
                attempt_id: event.payload.get("attempt_id")?.as_str()?.to_string(),
            })
        });
        let Some(latest) = anchors.next() else {
            return Ok(None);
        };
        let mut recent = metrics_and_admission::RecentPromptUsage::default();
        if let Some(previous) = anchors.next() {
            recent.record(previous);
        }
        recent.record(latest);
        // A completion racing the read is more recent than the snapshot.
        let resident = self.prompt_usage_anchors.entry(key).or_insert(recent);
        Ok(resident.matching(calibration_shape).cloned())
    }

    /// Only consult the bounded window already populated by pressure
    /// measurement. Never scan additional events to recover a paging hint.
    pub(super) fn recent_history_page(
        &self,
        context: &ContextView,
        count: &PromptTokenCount,
        delta_requested: bool,
    ) -> Option<UserTextPage> {
        if count.accuracy != PromptTokenAccuracy::UsageCalibratedEstimate
            || (!delta_requested
                && !matches!(context.pressure.level.as_str(), "warning" | "critical"))
        {
            return None;
        }
        let key = (
            context.context_id.clone(),
            context.active_session_id.clone(),
            count.model.clone(),
            local_counter_source(&count.source),
        );
        self.prompt_usage_anchors
            .get(&key)?
            .matching(count.calibration_shape)?
            .history_page
    }

    /// Measures the complete candidate work request with the current protocol client's declared
    /// TokenCounter and writes the result and accuracy into this turn's Context Encoding. Counting
    /// failures never block the agent.
    pub(in crate::orchestrator::orchestrator) async fn refresh_context_pressure(
        &self,
        context: &mut ContextView,
        messages: &mut [Message],
        tools: &[crate::llm::ToolDefinition],
        requested_model: Option<&str>,
        context_message_prefix: &str,
        context_overlay: EvaluationContextOverlay<'_>,
    ) -> Result<Option<PromptTokenCount>, DynError> {
        let deadline = std::time::Duration::from_secs(
            self.orchestrator_config
                .model_provider_queue_timeout_secs
                .clamp(1, 15),
        );
        let measurement_deadline = tokio::time::Instant::now() + deadline;
        let token_scope = format!("{}:{}", context.context_id, context.active_session_id);
        let measurement = tokio::time::timeout_at(measurement_deadline, async {
            self.client
                .count_prompt_tokens_for_requested_model(
                    &token_scope,
                    requested_model,
                    messages,
                    tools,
                )
                .await
        })
        .await;

        let measurement = match measurement {
            Ok(Ok(Some(mut count))) => {
                let counter_source = local_counter_source(&count.source);
                if count.accuracy != PromptTokenAccuracy::Exact {
                    if let Some(anchor) = self
                        .restore_prompt_usage_anchor(
                            &context.context_id,
                            &context.active_session_id,
                            &count.model,
                            &counter_source,
                            count.calibration_shape,
                        )
                        .await?
                    {
                        count.tokens = apply_prompt_estimate_delta(
                            anchor.actual_input_tokens,
                            count.base_estimate_tokens,
                            anchor.local_base_estimate_tokens,
                        );
                        count.source = format!("{counter_source}+durable-usage-anchor");
                        count.accuracy = PromptTokenAccuracy::UsageCalibratedEstimate;
                        tracing::debug!(
                            context_id = %context.context_id,
                            session_id = %context.active_session_id,
                            anchor_attempt_id = %anchor.attempt_id,
                            anchor_source = %anchor.counter_source,
                            event_code = "orchestrator.context_pressure.usage_anchor_applied",
                            "Calibrated Prompt pressure with a persisted Provider-usage anchor"
                        );
                    }
                }
                // Attribute the measured candidate before rendering its alert. The
                // estimate must not be computed from its own explanatory text.
                context.attribution =
                    attribute_prompt_components(context, messages, tools, count.tokens);
                self.context_engine
                    .apply_prompt_token_count(context, &count)
                    .await?;
                self.prompt_pressure_measurements.insert(
                    (
                        context.context_id.clone(),
                        context.active_session_id.clone(),
                    ),
                    PromptPressureMeasurement {
                        count: count.clone(),
                        context_version: context.state.version,
                    },
                );
                if let Some(context_message) = messages.get_mut(1) {
                    *context_message = compose_segmented_context_message(
                        context_message_prefix,
                        &context.sexpr,
                        context_overlay,
                    )?;
                }
                tracing::info!(
                    context_id = %context.context_id,
                    session_id = %context.active_session_id,
                    model = %count.model,
                    prompt_tokens = count.tokens,
                    source = %count.source,
                    accuracy = count.accuracy.as_str(),
                    pressure = %context.pressure.level,
                    event_code = "orchestrator.context_pressure.remeasured",
                    "Context pressure remeasured from the complete Prompt"
                );
                Some(count)
            }
            Ok(Ok(None)) => {
                tracing::debug!(
                    session_id = %context.active_session_id,
                    event_code = "orchestrator.prompt_measurement.client_unsupported",
                    "Current LLM Client does not provide Prompt-token measurement; retaining the Context-local estimate"
                );
                None
            }
            Ok(Err(error)) => {
                tracing::warn!(
                    session_id = %context.active_session_id,
                    error = %error,
                    event_code = "orchestrator.prompt_measurement.failed",
                    "Prompt-token measurement failed; retaining the Context-local estimate"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    session_id = %context.active_session_id,
                    timeout_secs = deadline.as_secs(),
                    event_code = "orchestrator.prompt_measurement.timed_out",
                    "Prompt-token measurement timed out; retaining the Context-local estimate"
                );
                None
            }
        };
        Ok(measurement)
    }

    /// Optional enabled-only transport candidate. This is a TokenCounter read,
    /// not a model request or a new maintenance evaluation. No candidate is
    /// adopted without a comparable measured Full baseline and safe pressure.
    pub(in crate::orchestrator::orchestrator) async fn measure_receipt_delta_candidate(
        &self,
        context: &ContextView,
        messages: &[Message],
        tools: &[crate::llm::ToolDefinition],
        requested_model: &str,
        baseline: Option<&PromptTokenCount>,
    ) -> Option<PromptTokenCount> {
        let baseline = baseline?;
        let count = self
            .count_encoding_tokens(context, messages, tools, requested_model)
            .await?;
        receipt_delta_candidate_measurement(Some(baseline), count, &context.pressure)
    }

    pub(in crate::orchestrator::orchestrator) async fn count_encoding_tokens(
        &self,
        context: &ContextView,
        messages: &[Message],
        tools: &[crate::llm::ToolDefinition],
        requested_model: &str,
    ) -> Option<PromptTokenCount> {
        let deadline = std::time::Duration::from_secs(
            self.orchestrator_config
                .model_provider_queue_timeout_secs
                .clamp(1, 15),
        );
        let token_scope = format!("{}:{}", context.context_id, context.active_session_id);
        tokio::time::timeout(
            deadline,
            self.client.count_prompt_tokens_for_requested_model(
                &token_scope,
                Some(requested_model),
                messages,
                tools,
            ),
        )
        .await
        .ok()?
        .ok()?
    }

    /// Count the physical request produced by a bounded recovery projection
    /// without replacing the logical pressure of the full active Context.
    pub(in crate::orchestrator::orchestrator) async fn count_projected_prompt_tokens(
        &self,
        context: &ContextView,
        messages: &[Message],
        tools: &[crate::llm::ToolDefinition],
    ) -> Option<PromptTokenCount> {
        let deadline = std::time::Duration::from_secs(
            self.orchestrator_config
                .model_provider_queue_timeout_secs
                .clamp(1, 15),
        );
        let token_scope = format!(
            "{}:{}:critical-maintenance",
            context.context_id, context.active_session_id
        );
        match tokio::time::timeout(
            deadline,
            self.client
                .count_prompt_tokens(&token_scope, messages, tools),
        )
        .await
        {
            Ok(Ok(Some(count))) => Some(count),
            Ok(Ok(None)) => None,
            Ok(Err(error)) => {
                tracing::warn!(
                    context_id = %context.context_id,
                    session_id = %context.active_session_id,
                    %error,
                    event_code = "orchestrator.maintenance_prompt_measurement.failed",
                    "Bounded maintenance Prompt-token measurement failed"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    context_id = %context.context_id,
                    session_id = %context.active_session_id,
                    timeout_secs = deadline.as_secs(),
                    event_code = "orchestrator.maintenance_prompt_measurement.timed_out",
                    "Bounded maintenance Prompt-token measurement timed out"
                );
                None
            }
        }
    }

    /// Resume a model decision that crossed the durable assistant-call boundary before the
    /// owning Thread Activation reached a terminal state. Re-asking the model here could produce a new
    /// set of call IDs and repeat an external side effect, so recovery always reuses the exact
    /// persisted plan. `execute_tool_calls` also reuses any already durable output events.
    pub(in crate::orchestrator::orchestrator) async fn persisted_objective_completion_call(
        &self,
        context_id: &str,
        session_id: &str,
        activation_id: &str,
    ) -> Result<Option<(Event, crate::llm::ToolCall, Event)>, DynError> {
        let calls = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                activation_id: Some(activation_id.to_string()),
                topic: Some("chat/assistant_call".to_string()),
                latest_k: Some(32),
                ..Default::default()
            })
            .await?;
        for event in calls.into_iter().rev() {
            let tool_calls = serde_json::from_value::<Vec<crate::llm::ToolCall>>(
                event
                    .payload
                    .get("tool_calls")
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            )?;
            for call in tool_calls {
                let arguments =
                    serde_json::from_str::<serde_json::Value>(&call.function.arguments).ok();
                let completed = call.function.name == "objective_update"
                    && arguments
                        .as_ref()
                        .and_then(|arguments| arguments.get("status"))
                        .and_then(serde_json::Value::as_str)
                        == Some("completed");
                if !completed {
                    continue;
                }
                let output_id = format!("output_{activation_id}_{}", call.id);
                let output = self
                    .context_engine
                    .find_event(context_id, &output_id)
                    .await?;
                let output = if let Some(output) = output {
                    output
                } else {
                    let Some(binding) =
                        self.objective_evaluations.get_for_activation(activation_id)
                    else {
                        continue;
                    };
                    let Some(supervisor) = self.objective_supervisor.as_ref() else {
                        continue;
                    };
                    let Some(objective) = supervisor.get(&binding.objective_id).await? else {
                        continue;
                    };
                    let Some(intent) = objective.completion_intent.as_ref() else {
                        continue;
                    };
                    let call_objective_id = arguments
                        .as_ref()
                        .and_then(|arguments| arguments.get("objective_id"))
                        .and_then(serde_json::Value::as_str);
                    if call_objective_id != Some(objective.id.as_str())
                        || intent.activation_id != activation_id
                        || intent.evaluation_id != binding.evaluation_id
                    {
                        continue;
                    }
                    let mut payload = vec![
                        ("context_id".to_string(), json!(context_id)),
                        ("session_id".to_string(), json!(session_id)),
                        ("attempt_id".to_string(), json!(activation_id)),
                        ("tool_call_id".to_string(), json!(call.id)),
                        ("caused_by".to_string(), json!(call.id)),
                        ("tool_name".to_string(), json!(call.function.name)),
                        ("tool_status".to_string(), json!("success")),
                        ("wake_policy".to_string(), json!("none")),
                        ("output_empty".to_string(), json!(false)),
                        (
                            "text".to_string(),
                            json!(json!({
                                "status": "completion_prepared",
                                "objective_id": objective.id,
                                "revision": objective.revision,
                                "objective_status": objective.status,
                                "objective_phase": "finalizing",
                                "evidence_refs": intent.evidence_refs,
                                "next_action": "Return a complete final report through Session IO without work/control calls in the current Activation; the final response will be committed atomically with the Objective, Activation, Thread, and ThreadOutcome."
                            })
                            .to_string()),
                        ),
                        ("objective_id".to_string(), json!(objective.id)),
                        (
                            "objective_evaluation_id".to_string(),
                            json!(binding.evaluation_id),
                        ),
                        (
                            "objective_revision".to_string(),
                            json!(objective.revision),
                        ),
                        ("recovered".to_string(), json!(true)),
                    ];
                    self.append_activation_route(activation_id, &mut payload);
                    let output = Event::new(
                        output_id,
                        "Runtime-Recovery".to_string(),
                        TYPE_TOOL_OUTPUT.to_string(),
                        "chat/tool_output".to_string(),
                        payload.into_iter().collect(),
                    );
                    self.store.append(output.clone()).await?;
                    self.bus.dispatch_persisted(output.clone()).await?;
                    output
                };
                let prepared = output
                    .payload
                    .get("text")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
                    .and_then(|receipt| {
                        receipt
                            .get("status")
                            .and_then(serde_json::Value::as_str)
                            .map(|status| status == "completion_prepared")
                    })
                    .unwrap_or(false);
                if prepared {
                    return Ok(Some((event, call, output)));
                }
            }
        }
        Ok(None)
    }

    pub(in crate::orchestrator::orchestrator) async fn resume_persisted_activation(
        &self,
        session_id: &str,
        activation: &ThreadActivationRecord,
        thread: &ThreadRecord,
        persisted_boundary: Option<&Event>,
    ) -> Result<bool, DynError> {
        let assistant_event_id = format!("call_{}", activation.id);
        let Some(assistant_call) = persisted_boundary else {
            return Ok(false);
        };
        let recovering_wait = assistant_call.topic == "runtime/thread_waiting";
        if assistant_call.topic != "chat/assistant_call" && !recovering_wait {
            return Err(format!(
                "Thread Activation '{}' recovery boundary '{}' is not assistant_call",
                activation.id, assistant_event_id
            )
            .into());
        }

        let calls_value = assistant_call
            .payload
            .get("tool_calls")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let calls = serde_json::from_value::<Vec<crate::llm::ToolCall>>(calls_value)?;
        let mut response = crate::llm::Response {
            content: assistant_call
                .payload
                .get("text")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string(),
            tool_calls: calls
                .iter()
                .map(|call| crate::llm::ToolCallRepr {
                    id: call.id.clone(),
                    r#type: call.r#type.clone(),
                    func_name: call.function.name.clone(),
                    arguments: call.function.arguments.clone(),
                })
                .collect(),
        };

        if let Some(route) = self.activation_route(&activation.id).filter(|route| {
            !route.response_annotations.is_off()
                && (assistant_call.payload.contains_key("model_attempt_id")
                    || assistant_call
                        .payload
                        .contains_key(response_annotations::BUNDLE_PAYLOAD_KEY))
        }) {
            if crate::memory::response_annotations_from_payload(&assistant_call.payload)?
                != route.response_annotations
            {
                return Err(
                    "persisted response annotation protocol differs from frozen Execution".into(),
                );
            }
            let scope = ExecutionScope {
                execution_id: route.thread_id.clone(),
                generation: route.thread_generation,
            };
            let bundle =
                response_annotations::annotations_from_authorized_event(assistant_call, &scope)?
                    .ok_or("Annotated recovery boundary lacks source annotations")?;
            if bundle.protocol != route.response_annotations {
                return Err(
                    "source annotation bundle differs from frozen Execution protocol".into(),
                );
            }
            let store = self
                .context_engine
                .session_store()
                .ok_or("annotation recovery requires SessionStore")?;
            let thread = store
                .get_thread(&route.thread_id)
                .await?
                .ok_or("annotation recovery Thread disappeared")?;
            if thread.generation != scope.generation
                || thread.lifecycle == ThreadLifecycle::Cancelled
            {
                return Err("stale response annotation recovery generation".into());
            }
            let manifest = persisted_context_view_manifest(assistant_call)?
                .ok_or("annotated response recovery lacks its exact Context View")?;
            let provided = manifest.resident_event_ids.iter().cloned().chain(
                bundle
                    .records
                    .iter()
                    .filter_map(|record| record.observation_event_id.clone()),
            );
            let mut context = Box::pin(
                self.response_annotation_context(
                    &thread,
                    &manifest,
                    provided,
                    Producer {
                        event_id: assistant_call.id.clone(),
                        attempt_id: assistant_call
                            .payload
                            .get("model_attempt_id")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or(&activation.id)
                            .to_string(),
                        sequence: assistant_call.sequence,
                    },
                    Some(bundle.title_input_revision.clone()),
                ),
            )
            .await?;
            context.return_binding = Some(
                bundle
                    .return_binding
                    .clone()
                    .ok_or("Session IO recovery boundary lacks its frozen return binding")?,
            );
            if let Some(fact) = &mut context.execution_fact {
                fact.terminal = assistant_call
                    .payload
                    .get("terminal_outcome")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
            }
            let normalized = bundle.replay(&context)?;
            if serde_json::to_value(&normalized.execution_response.tool_calls)?
                != serde_json::to_value(&response.tool_calls)?
            {
                return Err(
                    "annotated recovery business calls differ from their raw source".into(),
                );
            }
            // Stored text may include an earlier interrupted public draft;
            // raw provider text remains separately preserved for continuation.
            let content = response.content;
            response = normalized.execution_response;
            response.content = content;
        }

        if recovering_wait {
            // The timer was durably armed before this immutable boundary.
            // Recovery settles the same Activation; it neither arms another
            // timer nor repeats the model/tool/previous public draft.
            let route = self
                .activation_route(&activation.id)
                .ok_or("annotated wait recovery lacks its Execution route")?;
            if !assistant_call
                .payload
                .contains_key(response_annotations::BUNDLE_PAYLOAD_KEY)
                || assistant_call
                    .payload
                    .get("wait_timer_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(thread_wait_timer_id(&route.thread_id).as_str())
                || assistant_call
                    .payload
                    .get("wait_timer_generation")
                    .and_then(serde_json::Value::as_u64)
                    .is_none()
            {
                return Err("invalid annotated wait recovery boundary".into());
            }
            let timer = self
                .timer_engine
                .get(&thread_wait_timer_id(&route.thread_id))
                .await?
                .ok_or("annotated wait recovery timer disappeared")?;
            if timer.kind != RuntimeTimerKind::ThreadWait
                || timer.owner_id != route.thread_id
                || Some(timer.generation)
                    != assistant_call
                        .payload
                        .get("wait_timer_generation")
                        .and_then(serde_json::Value::as_u64)
                || timer
                    .payload
                    .get("activation_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(activation.id.as_str())
                || timer
                    .payload
                    .get("context_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(activation.context_id.as_str())
                || timer
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(session_id)
            {
                return Err("annotated wait recovery timer differs from immutable boundary".into());
            }
            return Ok(true);
        }

        if assistant_call
            .payload
            .get("terminal_outcome")
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
        {
            // An already admitted terminal Event retains its historical
            // interpretation. New native work rejections never enter here.
            let decision = classify_terminal_response(&response, false)
                .map_err(|error| -> DynError { error.into() })?
                .ok_or_else(|| {
                    format!(
                        "persisted terminal response for Thread Activation '{}' is invalid",
                        activation.id
                    )
                })?;
            let parent = self
                .parent_session_for(&activation.context_id, session_id)
                .await?;
            tracing::info!(
                activation_id = %activation.id,
                disposition = decision.disposition(),
                event_code = "orchestrator.evaluation.recovered_terminal_assistant_call",
                "Recovered Evaluation terminal state from a persisted assistant_call"
            );
            match decision {
                TerminalDecision::Deliver(content) => {
                    let model_attempt_id = assistant_call
                        .payload
                        .get("model_attempt_id")
                        .and_then(|value| value.as_str());
                    // Before the route was stored, a user-rooted Execution
                    // could answer directly while its scheduled work remained.
                    // Never turn an attached child into a public reply.
                    let direct_reply = match assistant_call.payload.get("direct_reply") {
                        Some(value) => value.as_bool().ok_or("Invalid recovery reply route")?,
                        None => {
                            thread.kind == crate::memory::ThreadKind::Execution
                                && self
                                    .context_engine
                                    .find_event(&activation.context_id, &activation.root_turn_id)
                                    .await?
                                    .is_some_and(|event| crate::event::is_input_event(&event))
                        }
                    };
                    if direct_reply
                        && thread.executor_kind != "plan_infer"
                        && !thread.supervision.supervisor_kind.returns_to_parent()
                    {
                        self.publish_reply_for_model_attempt(
                            session_id,
                            &activation.id,
                            model_attempt_id,
                            content,
                            parent.as_deref(),
                        )
                        .await?;
                        return Ok(true);
                    }
                    self.publish_evaluation_result(
                        session_id,
                        activation,
                        thread,
                        model_attempt_id,
                        content,
                        parent.as_deref(),
                        Vec::new(),
                    )
                    .await?;
                }
                TerminalDecision::NoReply(_) => {
                    self.publish_no_reply(session_id, &activation.id, parent.as_deref())
                        .await?;
                }
                TerminalDecision::UserInput(request) => {
                    let store = self
                        .context_engine
                        .session_store()
                        .ok_or("Question recovery requires SessionStore")?;
                    let thread = store
                        .get_thread_by_root(&activation.root_turn_id)
                        .await?
                        .ok_or("Question recovery Thread is missing")?;
                    Box::pin(self.publish_user_input_request(
                        activation,
                        &thread,
                        assistant_call,
                        &request,
                    ))
                    .await?;
                }
            }
            return Ok(true);
        }

        if response.tool_calls.is_empty() {
            return Err(format!(
                "persisted assistant_call for Thread Activation '{}' is neither a terminal response nor a tool call",
                activation.id
            )
            .into());
        }
        let unavailable_names = assistant_call
            .payload
            .get("unavailable_tool_names")
            .and_then(|value| serde_json::from_value::<Vec<String>>(value.clone()).ok())
            .unwrap_or_default()
            .into_iter()
            .collect::<HashSet<_>>();
        let allowed_tool_names = response
            .tool_calls
            .iter()
            .map(|call| call.func_name.clone())
            .filter(|name| !unavailable_names.contains(name))
            .collect::<HashSet<_>>();
        let continuation_tool_calls = assistant_call
            .payload
            .get("continuation_tool_calls")
            .or_else(|| assistant_call.payload.get("transcript_tool_calls"))
            .and_then(|value| {
                serde_json::from_value::<Vec<crate::llm::ToolCall>>(value.clone()).ok()
            });
        let model_attempt_id = assistant_call
            .payload
            .get("model_attempt_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        let context_view_manifest = persisted_context_view_manifest(assistant_call)?;
        let rejection = assistant_call
            .payload
            .get("context_tx_rejection_status")
            .and_then(|value| value.as_str());
        let context_tx_allowed = !matches!(rejection, Some("budget-exhausted" | "cooldown"));
        let phase = assistant_call
            .payload
            .get("phase")
            .and_then(|value| value.as_str())
            .unwrap_or("work");
        let recovered_harness = self
            .harness_mount_for_activation(&activation.context_id, activation)
            .await?;
        let harness_functions = recovered_harness
            .as_ref()
            .map(|(_, harness, _)| Arc::new(harness.function_sources()))
            .filter(|functions| !functions.is_empty());
        let harness_types = recovered_harness
            .as_ref()
            .map(|(_, harness, _)| Arc::new(harness.type_sources()))
            .filter(|types| !types.is_empty())
            // The package Entry already contains its own `(types ...)` form;
            // only model-authored eval programs need the bound module copy.
            .filter(|_| phase != "harness-entry");
        tracing::info!(
            activation_id = %activation.id,
            tool_calls = response.tool_calls.len(),
            event_code = "orchestrator.tool_plan.recovered_from_assistant_call",
            "Recovered the tool-execution plan from a persisted assistant_call"
        );
        Box::pin(
            self.execute_tool_calls(
                session_id,
                &activation.id,
                response,
                phase,
                ToolExecutionOptions {
                    result_budget_chars: assistant_call
                        .payload
                        .get("result_budget_chars")
                        .and_then(serde_json::Value::as_u64)
                        .and_then(|n| usize::try_from(n).ok()),
                    response_annotation_bundle: None,
                    context_tx_allowed,
                    context_tx_cooldown: rejection == Some("cooldown"),
                    wake_on_output: true,
                    plan_execution_id: None,
                    continuation_tool_calls,
                    allowed_tool_names,
                    record_assistant_call: false,
                    model_attempt_id,
                    calling_model: assistant_call
                        .payload
                        .get("calling_model")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned),
                    provider_continuation: None,
                    prompt_cache_transport_seed: None,
                    prompt_cache_lineage_step: None,
                    context_view_manifest,
                    harness_functions,
                    harness_types,
                },
            ),
        )
        .await?;
        Ok(true)
    }

    pub(in crate::orchestrator::orchestrator) async fn resolve_model_visible_attachment_metadata(
        &self,
        context_id: &str,
        value: &serde_json::Value,
    ) -> Result<Vec<serde_json::Value>, DynError> {
        let mut stored = Vec::new();
        for reference in model_visible_attachment_references(value) {
            let event = self
                .context_engine
                .find_event(context_id, &reference.source_event_id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Model-attachment source Event '{}' does not exist",
                        reference.source_event_id
                    )
                })?;
            if event.event_type != TYPE_TOOL_OUTPUT {
                return Err(format!(
                    "source Event '{}' for a model attachment is not tool output",
                    reference.source_event_id
                )
                .into());
            }
            let item = event
                .payload
                .get("model_attachments")
                .and_then(serde_json::Value::as_array)
                .and_then(|items| {
                    items.iter().find(|item| {
                        item.get("id").and_then(serde_json::Value::as_str)
                            == Some(reference.id.as_str())
                            && item.get("sha256").and_then(serde_json::Value::as_str)
                                == Some(reference.sha256.as_str())
                    })
                })
                .cloned()
                .ok_or_else(|| {
                    format!(
                        "Model-attachment reference '{}' is inconsistent with its source Event",
                        reference.id
                    )
                })?;
            stored.push(item);
        }
        Ok(stored)
    }

    /// Context causality normally derives Objective ownership from immutable
    /// root/trigger Events. A user message that satisfies an Objective wait is
    /// adopted only after its Activation is claimed, so that Event cannot
    /// already contain the newly allocated Evaluation ID. Overlay the exact
    /// registry binding and revalidate it against the durable Objective row on
    /// every Context rebuild, including pressure and refusal recovery paths.
    pub(in crate::orchestrator::orchestrator) async fn build_activation_context(
        &self,
        context_id: &str,
        activation: &ThreadActivationRecord,
        excluded_observation_ids: &HashSet<String>,
        model_alias: Option<&str>,
        selected_input: Option<&SelectedInputContext>,
    ) -> Result<ContextView, DynError> {
        // Freeze configuration before the first Context compilation/token
        // measurement. All rebuilds, continuations and recovery use this same
        // durable Thread binding, never mutable latest heads.
        let rom = if let Some(store) = &self.plan_store {
            let thread_id = match self.activation_route(&activation.id) {
                Some(route)
                    if route.root_turn_id == activation.root_turn_id
                        && route.thread_generation == activation.generation =>
                {
                    route.thread_id
                }
                Some(_) => {
                    return Err("Custom binding Activation route differs from its root".into())
                }
                None => {
                    let thread = self
                        .context_engine
                        .session_store()
                        .ok_or("Custom binding requires SessionStore")?
                        .get_thread_by_root(&activation.root_turn_id)
                        .await?
                        .ok_or("Custom binding Thread disappeared")?;
                    if thread.agent_id != activation.agent_id
                        || thread.context_id != activation.context_id
                        || thread.session_id != activation.session_id
                        || thread.generation != activation.generation
                        || thread.initiating_principal_id != activation.initiating_principal_id
                    {
                        return Err("Custom binding Thread is outside the Activation scope".into());
                    }
                    thread.id
                }
            };
            Some(store.bind_thread_custom(&thread_id).await?)
        } else {
            None
        };
        let mut view = if let Some(scope) = selected_input {
            self.context_engine
                .build_context_encoding_for_selected_input(
                    context_id,
                    activation,
                    excluded_observation_ids,
                    model_alias,
                    scope,
                )
                .await?
        } else if let Some(binding) = self
            .objective_evaluations
            .get_for_activation(&activation.id)
        {
            self.context_engine
                .build_context_encoding_for_objective_activation_with_model(
                    context_id,
                    activation,
                    excluded_observation_ids,
                    model_alias,
                    &binding.objective_id,
                    &binding.evaluation_id,
                )
                .await?
        } else {
            self.context_engine
                .build_context_encoding_for_activation_with_model(
                    context_id,
                    activation,
                    excluded_observation_ids,
                    model_alias,
                )
                .await?
        };
        if let Some(rom) = rom {
            self.context_engine
                .mount_thread_custom(&mut view, rom)
                .await?;
        }
        Ok(view)
    }
}
