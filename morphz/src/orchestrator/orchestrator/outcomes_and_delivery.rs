use super::*;

pub(super) struct ModelAttemptRequestShape {
    pub(super) initial_posture: Option<crate::session_io::InitialPosture>,
    pub(super) posture_reason: &'static str,
    pub(super) tool_view: &'static str,
    pub(super) composed_context_chars: usize,
    pub(super) tool_count: usize,
    pub(super) input_signal_count: usize,
    pub(super) history: Option<serde_json::Value>,
}

impl Orchestrator {
    pub(in crate::orchestrator::orchestrator) async fn execution_result_is_interactive(
        &self,
        thread: &ThreadRecord,
        activation: &ThreadActivationRecord,
    ) -> Result<bool, DynError> {
        let root = self
            .context_engine
            .find_event(&activation.context_id, &activation.root_turn_id)
            .await?;
        if root.is_none_or(|event| !crate::event::is_input_event(&event)) {
            return Ok(false);
        }
        let store = self
            .context_engine
            .session_store()
            .ok_or("Interactive Execution route requires a persistent SessionStore")?;
        if !store
            .list_schedules(Some(&thread.id), None)
            .await?
            .is_empty()
        {
            return Ok(false);
        }
        let Some(manager) = &self.execution_jobs else {
            return Ok(true);
        };
        let jobs = manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                thread_id: Some(thread.id.clone()),
                include_terminal: true,
                ..Default::default()
            })
            .await?;
        Ok(!jobs.iter().any(|job| {
            job.tool_name == "exec/background"
                || job.request.get("mode").and_then(serde_json::Value::as_str) == Some("detached")
                || job
                    .request
                    .get("detached")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false)
        }))
    }

    pub(in crate::orchestrator::orchestrator) async fn load_safety_refusal_recovery_state(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<Option<SafetyRefusalRecoveryState>, DynError> {
        let events = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                topic: Some(SAFETY_REFUSAL_RECOVERY_TOPIC.to_string()),
                latest_k: Some(64),
                ..Default::default()
            })
            .await?;
        let mut active = None;
        for event in events {
            let model_alias = event
                .payload
                .get("model_alias")
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("Safety-refusal recovery Event is missing model_alias")?
                .to_string();
            let observation_limit = event
                .payload
                .get("observation_limit")
                .and_then(serde_json::Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .filter(|value| *value > 0)
                .ok_or("Safety-refusal recovery Event has an invalid observation_limit")?;
            let failure_max_sequence = event
                .payload
                .get("failure_max_sequence")
                .and_then(serde_json::Value::as_u64)
                .ok_or("Safety-refusal recovery Event is missing failure_max_sequence")?;
            let failure_prefix_fingerprint = event
                .payload
                .get("failure_prefix_fingerprint")
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("Safety-refusal recovery Event is missing failure_prefix_fingerprint")?
                .to_string();
            let state = SafetyRefusalRecoveryState {
                model_alias,
                observation_limit,
                failure_max_sequence,
                failure_prefix_fingerprint,
            };
            match event
                .payload
                .get("state")
                .and_then(serde_json::Value::as_str)
            {
                Some("armed") => active = Some(state),
                Some("cleared") => {
                    if active.as_ref().is_some_and(|candidate| {
                        candidate.model_alias == state.model_alias
                            && candidate.failure_max_sequence == state.failure_max_sequence
                            && candidate.failure_prefix_fingerprint
                                == state.failure_prefix_fingerprint
                    }) {
                        active = None;
                    }
                }
                _ => return Err("Safety-refusal recovery Event has an invalid state".into()),
            }
        }
        Ok(active)
    }

    pub(in crate::orchestrator::orchestrator) async fn record_safety_refusal_recovery_state(
        &self,
        session_id: &str,
        attempt_id: &str,
        state: &SafetyRefusalRecoveryState,
        cleared: bool,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("model_alias".to_string(), json!(state.model_alias)),
            (
                "state".to_string(),
                json!(if cleared { "cleared" } else { "armed" }),
            ),
            (
                "observation_limit".to_string(),
                json!(state.observation_limit),
            ),
            (
                "failure_max_sequence".to_string(),
                json!(state.failure_max_sequence),
            ),
            (
                "failure_prefix_fingerprint".to_string(),
                json!(state.failure_prefix_fingerprint),
            ),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_publication_event_id("safety_refusal_recovery")?,
                "Runtime-Orchestrator".to_string(),
                "runtime_control".to_string(),
                SAFETY_REFUSAL_RECOVERY_TOPIC.to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn record_response_protocol_error(
        &self,
        session_id: &str,
        attempt_id: &str,
        error_count: usize,
        response_state: &str,
        reason: &str,
        response: Option<&crate::llm::Response>,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("error_count".to_string(), json!(error_count)),
            (
                "max_retries".to_string(),
                json!(MAX_RESPONSE_PROTOCOL_RETRIES),
            ),
            ("response_state".to_string(), json!(response_state)),
            ("reason".to_string(), json!(reason)),
            (
                "response_capture".to_string(),
                response_annotations::diagnostics::response_capture(response),
            ),
        ];
        if let Some(response) = response {
            let snapshot = response_protocol_snapshot(response);
            payload.extend([
                (
                    "response_content_chars".to_string(),
                    snapshot["content_chars"].clone(),
                ),
                (
                    "response_content_preview".to_string(),
                    snapshot["content"].clone(),
                ),
                (
                    "response_content_truncated".to_string(),
                    snapshot["content_truncated"].clone(),
                ),
                (
                    "response_tool_call_count".to_string(),
                    snapshot["tool_call_count"].clone(),
                ),
                (
                    "response_tool_calls_truncated".to_string(),
                    snapshot["tool_calls_truncated"].clone(),
                ),
                (
                    "response_tool_calls".to_string(),
                    snapshot["tool_calls"].clone(),
                ),
            ]);
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_response_protocol_error_id()?,
                "Runtime-Orchestrator".to_string(),
                "runtime_control".to_string(),
                "runtime/response_protocol_error".to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn restore_reasoning_continuation_state(
        &self,
        context_id: &str,
        session_id: &str,
        activation_id: &str,
    ) -> Result<DurableReasoningContinuationState, DynError> {
        let events = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                activation_id: Some(activation_id.to_string()),
                topics: vec![
                    "runtime/model_reasoning_summary".to_string(),
                    "runtime/reasoning_continuation".to_string(),
                ],
                // Event sequence is the only authoritative replay order.
                after_sequence: Some(0),
                ..Default::default()
            })
            .await?;
        durable_reasoning_continuation_state_from_events(activation_id, &events)
    }

    pub(in crate::orchestrator::orchestrator) async fn record_reasoning_continuation(
        &self,
        session_id: &str,
        attempt_id: &str,
        checkpoint: &ReasoningContinuationCheckpoint<'_>,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let reasoning_only = checkpoint.partial_text.is_empty()
            && (checkpoint.reasoning_chars > 0 || checkpoint.provider_continuation.is_some());
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            (
                "continuation_count".to_string(),
                json!(checkpoint.continuation_count),
            ),
            (
                "reasoning_chars".to_string(),
                json!(checkpoint.reasoning_chars),
            ),
            (
                "response_state".to_string(),
                json!(if reasoning_only {
                    "reasoning_only"
                } else {
                    "output_incomplete"
                }),
            ),
            (
                "reason".to_string(),
                json!(if reasoning_only {
                    REASONING_ONLY_RESPONSE_REASON
                } else {
                    "The physical request ended before a complete response was available"
                }),
            ),
            (
                "provider_boundary_kind".to_string(),
                json!(checkpoint.boundary_kind),
            ),
            (
                "provider_error".to_string(),
                json!(checkpoint.provider_error),
            ),
            ("model_alias".to_string(), json!(checkpoint.model_alias)),
        ];
        if let Some(provider_continuation) = checkpoint.provider_continuation {
            payload.push((
                "provider_continuation".to_string(),
                json!(provider_continuation),
            ));
        }
        if !checkpoint.partial_text.is_empty() {
            payload.push(("partial_text".into(), json!(checkpoint.partial_text)));
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_publication_event_id("reasoning_continuation")?,
                "Runtime-Orchestrator".to_string(),
                "runtime_control".to_string(),
                "runtime/reasoning_continuation".to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn record_reasoning_continuation_exhausted(
        &self,
        session_id: &str,
        attempt_id: &str,
        continuation_count: usize,
        stalled_count: usize,
        reason: &str,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("continuation_count".to_string(), json!(continuation_count)),
            ("stalled_count".to_string(), json!(stalled_count)),
            ("reason".to_string(), json!(reason)),
            ("requires_operator_attention".to_string(), json!(true)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_publication_event_id("reasoning_exhausted")?,
                "Runtime-Orchestrator".to_string(),
                "runtime_error".to_string(),
                "runtime/reasoning_continuation_exhausted".to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_response_protocol_failure(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
    ) -> Result<(), DynError> {
        self.publish_response_protocol_failure_with_count(
            session_id,
            attempt_id,
            parent_session_id,
            MAX_RESPONSE_PROTOCOL_RETRIES + 1,
            false,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_response_return_protocol_failure(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
    ) -> Result<(), DynError> {
        self.publish_response_protocol_failure_with_count(
            session_id,
            attempt_id,
            parent_session_id,
            1,
            true,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_response_protocol_failure_with_count(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
        invalid_responses: usize,
        return_contract_failure: bool,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("invalid_responses".to_string(), json!(invalid_responses)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_publication_event_id("response_protocol_fused")?,
                "Runtime-Orchestrator".to_string(),
                "runtime_error".to_string(),
                "runtime/response_protocol_fused".to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        let objective_finalizing = if let (Some(supervisor), Some(binding)) = (
            self.objective_supervisor.as_ref(),
            self.objective_evaluations.get_for_activation(attempt_id),
        ) {
            let activation_id = attempt_id
                .split_once("_response_retry_")
                .map(|(base, _)| base)
                .unwrap_or(attempt_id);
            supervisor
                .get(&binding.objective_id)
                .await?
                .is_some_and(|objective| {
                    objective.completion_intent.as_ref().is_some_and(|intent| {
                        intent.activation_id == activation_id
                            && intent.evaluation_id == binding.evaluation_id
                    })
                })
        } else {
            false
        };
        if objective_finalizing {
            return self
                .publish_reply_with_attributes(
                    session_id,
                    attempt_id,
                    None,
                    if return_contract_failure {
                        "The reply delivery format was invalid. The Objective is not complete; previously completed work was preserved.".to_string()
                    } else {
                        "The model failed to produce a valid Objective final report three consecutive times. This completion intent was revoked and the Objective was not marked complete; inspect model state before continuing.".to_string()
                    },
                    parent_session_id,
                    vec![
                        ("terminal_kind".to_string(), json!("failed")),
                        (
                            "runtime_failure_kind".to_string(),
                            json!("objective_finalization_protocol"),
                        ),
                        (
                            "runtime_failure_stage".to_string(),
                            json!("objective_finalization"),
                        ),
                    ],
                )
                .await;
        }
        if return_contract_failure {
            return self
                .publish_reply_with_attributes(
                    session_id,
                    attempt_id,
                    None,
                    "The reply could not be delivered correctly; previously completed work was preserved.".to_string(),
                    parent_session_id,
                    vec![
                        ("terminal_kind".to_string(), json!("failed")),
                        (
                            "runtime_failure_kind".to_string(),
                            json!("response_protocol"),
                        ),
                        (
                            "runtime_failure_stage".to_string(),
                            json!("response_normalization"),
                        ),
                    ],
                )
                .await;
        }
        self.publish_reply(
            session_id,
            attempt_id,
            "The model failed to return valid ordinary text or no_reply three consecutive times. The Runtime safely stopped this turn; committed Mind state, file changes, and Events were preserved.".to_string(),
            parent_session_id,
        )
        .await
    }

    pub(super) async fn publish_recovery_boundary(
        &self,
        mut event: Event,
        wait: Option<&NewRuntimeTimer>,
    ) -> Result<(), DynError> {
        if !event.payload.contains_key("activation_id") {
            if wait.is_some() {
                return Err("Thread wait lacks an Activation".into());
            }
            return self.bus.publish(event).await;
        }
        let store = self
            .context_engine
            .session_store()
            .ok_or("Missing Activation Store")?;
        let sequence =
            append_claimed_event(store.as_ref(), &event, &self.runtime_claimant_id, wait)
                .await?
                .ok_or(LostActivationClaim)?;
        if wait.is_some() {
            self.timer_engine.notify_schedule_changed();
        }
        event.sequence = Some(sequence);
        self.bus.dispatch_persisted(event).await
    }

    pub(in crate::orchestrator::orchestrator) async fn record_terminal_response(
        &self,
        session_id: &str,
        attempt_id: &str,
        phase: &str,
        response: &crate::llm::Response,
        decision: &TerminalDecision,
        evidence: TerminalResponseEvidence<'_>,
    ) -> Result<String, DynError> {
        let TerminalResponseEvidence {
            direct_reply,
            model_attempt_id,
            annotation_bundle,
            context_view_manifest,
            provider_continuation,
            prompt_cache_transport_seed,
            prompt_cache_lineage_step,
        } = evidence;
        let context_id = self.context_id_for_session(session_id)?;
        let tool_calls = response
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
            .collect::<Vec<_>>();
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("model_attempt_id".to_string(), json!(model_attempt_id)),
            ("phase".to_string(), json!(phase)),
            ("text".to_string(), json!(response.content)),
            ("tool_calls".to_string(), json!(tool_calls)),
            ("terminal_outcome".to_string(), json!(true)),
            (
                "outcome_disposition".to_string(),
                json!(decision.disposition()),
            ),
        ];
        payload.push(("direct_reply".into(), json!(direct_reply)));
        // Terminal text without annotations used to omit the request boundary.
        // Reuse the same ID-only manifest as tool calls, never the prompt body.
        if self.context_engine.versions.is_some()
            || annotation_bundle.is_some()
            || matches!(decision, TerminalDecision::UserInput(_))
        {
            payload.push(("context_view_manifest".into(), json!(context_view_manifest)));
        }
        if let Some(bundle) = annotation_bundle {
            append_response_annotation_bundle(&mut payload, bundle, true);
            if let Some(continuation) = provider_continuation {
                payload.push(("provider_continuation".to_string(), json!(continuation)));
            }
        }
        self.append_activation_route(attempt_id, &mut payload);
        if let Some(seed) = prompt_cache_transport_seed {
            payload.push(("prompt_cache_transport_seed".to_string(), json!(seed)));
        }
        if let Some(step) = prompt_cache_lineage_step {
            payload.push(("prompt_cache_lineage_step".to_string(), json!(step)));
        }
        if matches!(decision, TerminalDecision::UserInput(_)) {
            if annotation_bundle.is_none() {
                if let Some(continuation) = provider_continuation {
                    payload.push(("provider_continuation".into(), json!(continuation)));
                }
            }
            if let Some(objective_id) = payload
                .iter()
                .find(|(key, _)| key == "objective_id")
                .and_then(|(_, value)| value.as_str())
            {
                let objective = self
                    .objective_supervisor
                    .as_ref()
                    .ok_or("Objective question requires its Supervisor")?
                    .get(objective_id)
                    .await?
                    .ok_or("Question Objective is missing")?;
                payload.push(("objective_generation".into(), json!(objective.generation)));
            }
        }
        // A rejected logical completion can reassess inside this same
        // Activation, whose first working call already owns call_{attempt}.
        // Preserve Off's original ID unless that real durable work boundary
        // exists; never overwrite it with the later terminal response.
        let earlier_work_boundary = if annotation_bundle.is_none()
            && phase != "objective-finalization"
            && model_attempt_id != attempt_id
        {
            self.context_engine
                .find_event(&context_id, &format!("call_{attempt_id}"))
                .await?
                .is_some_and(|event| event.payload.get("terminal_outcome") != Some(&json!(true)))
        } else {
            false
        };
        let event_id = if annotation_bundle.is_some()
            || phase == "objective-finalization"
            || earlier_work_boundary
        {
            format!("call_{attempt_id}_final")
        } else {
            format!("call_{attempt_id}")
        };
        self.publish_recovery_boundary(
            Event::new(
                event_id.clone(),
                "Agent-Morphz".to_string(),
                TYPE_AGENT_CALL.to_string(),
                "chat/assistant_call".to_string(),
                payload.into_iter().collect(),
            ),
            None,
        )
        .await?;
        Ok(event_id)
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_user_input_request(
        &self,
        activation: &ThreadActivationRecord,
        thread: &ThreadRecord,
        call: &Event,
        request: &crate::user_input::RequestUserInput,
    ) -> Result<(), DynError> {
        let event = crate::user_input::request_event(call, thread, request)?;
        if self
            .commit_and_dispatch_outcome(&activation.id, &event)
            .await?
        {
            if let Some(supervisor) = &self.objective_supervisor {
                supervisor.user_input_outcome(&event).await?;
            }
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_no_reply(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
    ) -> Result<(), DynError> {
        self.publish_no_reply_with_attributes(session_id, attempt_id, parent_session_id, Vec::new())
            .await
    }

    async fn stamp_reply_file_links_for_delivery(
        &self,
        session_id: &str,
        context_id: &str,
        content: String,
        route: Option<&ActivationRoute>,
    ) -> String {
        use crate::memory::SessionFileSourceScope;
        use crate::runtime::target_file_links::{
            markdown_has_candidate_file_reference, stamp_reply_file_links,
            target_is_proxy_unusable, FileTargetProvenance,
        };
        if !markdown_has_candidate_file_reference(&content) {
            return content;
        }
        // A reply may add a locator only for the same durable source that
        // would authorize opening it. Do not guess from recent Session Jobs
        // or from whichever similarly named workspace happens to be online.
        let (Some(route), Some(store), Some(dispatcher)) = (
            route,
            self.context_engine.session_store(),
            self.execution_targets.as_ref(),
        ) else {
            return content;
        };
        let Some(principal_id) = route.initiating_principal_id.as_deref() else {
            return content;
        };
        let Ok(Some(session)) = store.get_session(session_id).await else {
            return content;
        };
        let scope = SessionFileSourceScope {
            context_id,
            session_id,
            agent_id: &session.agent_id,
            principal_id,
            include_legacy_principal: false,
            thread_id: Some(&route.thread_id),
            root_turn_id: Some(&route.root_turn_id),
        };
        let Ok(Some((_, Some(target_id)))) = store.session_file_source_target(&scope).await else {
            return content;
        };
        let Ok(Some(target)) = dispatcher
            .target_store()
            .get_execution_target(&target_id)
            .await
        else {
            return content;
        };
        if target_is_proxy_unusable(&target)
            || dispatcher
                .ensure_target_authorized(
                    &target,
                    Some(principal_id),
                    &session.agent_id,
                    context_id,
                    &route.thread_id,
                )
                .await
                .is_err()
        {
            return content;
        }
        let provenance = FileTargetProvenance::from_pinned_target(&target);
        stamp_reply_file_links(&content, &provenance)
    }

    pub(in crate::orchestrator::orchestrator) async fn owed_background_jobs_for_thread(
        &self,
        session_id: &str,
        context_id: &str,
        thread: &ThreadRecord,
    ) -> Result<usize, DynError> {
        let Some(manager) = self.execution_jobs.as_ref() else {
            return Ok(active_background_task_count_for_root(
                session_id,
                context_id,
                &thread.root_turn_id,
            ));
        };
        Ok(manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                thread_id: Some(thread.id.clone()),
                tool_name: Some("exec/background".to_string()),
                include_terminal: false,
                ..ExecutionJobFilter::default()
            })
            .await?
            .into_iter()
            .filter(|job| {
                !job.request
                    .get("keep_running")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false)
            })
            .count())
    }

    pub(in crate::orchestrator::orchestrator) async fn owed_background_jobs_for_session(
        &self,
        session_id: &str,
        context_id: &str,
    ) -> Result<usize, DynError> {
        let Some(manager) = self.execution_jobs.as_ref() else {
            return Ok(active_background_task_count(session_id, context_id));
        };
        Ok(manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                tool_name: Some("exec/background".to_string()),
                include_terminal: false,
                ..ExecutionJobFilter::default()
            })
            .await?
            .into_iter()
            .filter(|job| {
                !job.request
                    .get("keep_running")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false)
            })
            .count())
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_no_reply_with_attributes(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
        extra_payload: Vec<(String, serde_json::Value)>,
    ) -> Result<(), DynError> {
        self.commit_no_reply(
            session_id,
            attempt_id,
            parent_session_id,
            extra_payload,
            true,
        )
        .await
    }
    async fn commit_no_reply(
        &self,
        session_id: &str,
        attempt_id: &str,
        parent_session_id: Option<&str>,
        extra_payload: Vec<(String, serde_json::Value)>,
        defer: bool,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let active_background_tasks = self
            .owed_background_jobs_for_session(session_id, context_id.as_str())
            .await?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("disposition".to_string(), json!("no_reply")),
            ("text".to_string(), json!("")),
            (
                "delivery_kind".to_string(),
                json!(self.delivery_kind_for_attempt(attempt_id)),
            ),
            (
                "active_background_tasks".to_string(),
                json!(active_background_tasks),
            ),
        ];
        payload.extend(extra_payload);
        if let Some(parent_session_id) = parent_session_id {
            payload.push(("parent_session_id".to_string(), json!(parent_session_id)));
        }
        if let Some(route) = self
            .activation_route(attempt_id)
            .filter(|route| route.thread_kind == "delivery")
        {
            if defer && !route.delivery_thread_ids.is_empty() {
                payload.push(("defer_covers".to_string(), json!(route.delivery_thread_ids)));
            }
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.append_objective_activation_route(attempt_id, &mut payload);
        let event = Event::new(
            new_publication_event_id("no_reply")?,
            "Agent-Morphz".to_string(),
            TYPE_AGENT_CALL.to_string(),
            "chat/no_reply".to_string(),
            payload.into_iter().collect(),
        );
        if self.commit_and_dispatch_outcome(attempt_id, &event).await? {
            self.finalize_objective_outcome(event.clone()).await?;
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn finalize_objective_outcome(
        &self,
        event: Event,
    ) -> Result<(), DynError> {
        let Some(supervisor) = self.objective_supervisor.as_ref().map(Arc::clone) else {
            return Ok(());
        };
        // The terminal Event and Activation outcome are already durable. Run
        // Objective reconciliation as a new scheduler task so admitting an
        // immediate successor Evaluation cannot remain nested inside the
        // just-finished model poll stack. Awaiting the task preserves strict
        // completion ordering and propagates every reconciliation error.
        tokio::spawn(async move { supervisor.terminal_outcome(&event).await })
            .await
            .map_err(|error| format!("Objective terminal reconciliation task failed: {error}"))??;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) fn register_runtime_failure_incident(
        &self,
        context_id: &str,
        stage: &str,
        failure: &ModelFailure,
        wait_resource: &str,
    ) -> RuntimeFailureObservation {
        let failure_class = if failure.kind.uses_provider_recovery() {
            "provider_recoverable"
        } else {
            failure.kind.as_str()
        };
        let key = format!(
            "{context_id}\u{0}{}\u{0}{wait_resource}\u{0}{stage}",
            failure_class
        );
        let now = Instant::now();
        match self.runtime_failure_incidents.entry(key) {
            dashmap::mapref::entry::Entry::Occupied(mut occupied) => {
                let incident = occupied.get_mut();
                if now.duration_since(incident.last_seen) <= RUNTIME_FAILURE_INCIDENT_WINDOW {
                    incident.last_seen = now;
                    incident.occurrences = incident.occurrences.saturating_add(1);
                    RuntimeFailureObservation {
                        id: incident.id.clone(),
                        occurrence: incident.occurrences,
                        should_notify_user: false,
                    }
                } else {
                    let incident_id = format!(
                        "runtime_failure_incident_{}",
                        Utc::now().timestamp_nanos_opt().unwrap_or(0)
                    );
                    *incident = RuntimeFailureIncident {
                        id: incident_id.clone(),
                        last_seen: now,
                        occurrences: 1,
                    };
                    RuntimeFailureObservation {
                        id: incident_id,
                        occurrence: 1,
                        should_notify_user: true,
                    }
                }
            }
            dashmap::mapref::entry::Entry::Vacant(vacant) => {
                let incident_id = format!(
                    "runtime_failure_incident_{}",
                    Utc::now().timestamp_nanos_opt().unwrap_or(0)
                );
                vacant.insert(RuntimeFailureIncident {
                    id: incident_id.clone(),
                    last_seen: now,
                    occurrences: 1,
                });
                RuntimeFailureObservation {
                    id: incident_id,
                    occurrence: 1,
                    should_notify_user: true,
                }
            }
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_reply(
        &self,
        session_id: &str,
        attempt_id: &str,
        content: String,
        parent_session_id: Option<&str>,
    ) -> Result<(), DynError> {
        self.publish_reply_for_model_attempt(
            session_id,
            attempt_id,
            None,
            content,
            parent_session_id,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_reply_for_model_attempt(
        &self,
        session_id: &str,
        attempt_id: &str,
        model_attempt_id: Option<&str>,
        content: String,
        parent_session_id: Option<&str>,
    ) -> Result<(), DynError> {
        self.publish_reply_with_attributes(
            session_id,
            attempt_id,
            model_attempt_id,
            content,
            parent_session_id,
            Vec::new(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn publish_reply_with_attributes(
        &self,
        session_id: &str,
        attempt_id: &str,
        model_attempt_id: Option<&str>,
        content: String,
        parent_session_id: Option<&str>,
        extra_payload: Vec<(String, serde_json::Value)>,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let route = self.activation_route(attempt_id);
        if route
            .as_ref()
            .is_some_and(|r| r.thread_kind == "delivery" && !r.delivery_thread_ids.is_empty())
            && !self
                .delivery_snapshot_is_current(session_id, attempt_id)
                .await?
        {
            return Box::pin(self.finish_stale_delivery(session_id, attempt_id)).await;
        }
        let content = self
            .stamp_reply_file_links_for_delivery(session_id, &context_id, content, route.as_ref())
            .await;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("disposition".to_string(), json!("deliver")),
            (
                "delivery_kind".to_string(),
                json!(self.delivery_kind_for_attempt(attempt_id)),
            ),
            ("text".to_string(), json!(content)),
        ];
        if let Some(model_attempt_id) = model_attempt_id {
            payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
        }
        if let Some(parent_session_id) = parent_session_id {
            payload.push(("parent_session_id".to_string(), json!(parent_session_id)));
        }
        payload.extend(extra_payload);
        if let Some(route) = self
            .activation_route(attempt_id)
            .filter(|route| route.thread_kind == "delivery")
        {
            if !route.delivery_thread_ids.is_empty() {
                payload.push(("covers".to_string(), json!(route.delivery_thread_ids)));
            }
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.append_objective_activation_route(attempt_id, &mut payload);
        let mut event = Event::new(
            new_publication_event_id("reply")?,
            "Agent-Morphz".to_string(),
            TYPE_AGENT_CALL.to_string(),
            "chat/reply".to_string(),
            payload.into_iter().collect(),
        );
        self.prepare_io_outcome(&mut event).await?;
        if self.commit_and_dispatch_outcome(attempt_id, &event).await? {
            self.finalize_objective_outcome(event.clone()).await?;
        }
        Ok(())
    }

    /// Both evaluators return through this boundary. A child returns to its
    /// caller, a detached Thread enters Delivery, and an interactive/root
    /// Evaluation answers its bound Session. This does not complete an Objective.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn publish_evaluation_result(
        &self,
        session_id: &str,
        activation: &ThreadActivationRecord,
        thread: &ThreadRecord,
        model_attempt_id: Option<&str>,
        content: String,
        parent_session_id: Option<&str>,
        attributes: Vec<(String, serde_json::Value)>,
    ) -> Result<(), DynError> {
        let execution = thread.kind == crate::memory::ThreadKind::Execution;
        let interactive = execution
            && self
                .execution_result_is_interactive(thread, activation)
                .await?;
        let objective_primary = execution
            && thread.supervision.supervisor_kind == crate::memory::ThreadSupervisorKind::Objective
            && thread.supervision.origin_evaluation_id.is_none();
        if thread.executor_kind == "plan_infer" || (execution && !interactive && !objective_primary)
        {
            self.publish_thread_result(
                session_id,
                &activation.id,
                model_attempt_id,
                thread,
                content,
                attributes,
            )
            .await
        } else {
            self.publish_reply_with_attributes(
                session_id,
                &activation.id,
                model_attempt_id,
                content,
                parent_session_id,
                attributes,
            )
            .await
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_thread_result(
        &self,
        session_id: &str,
        attempt_id: &str,
        model_attempt_id: Option<&str>,
        thread: &ThreadRecord,
        content: String,
        attributes: Vec<(String, serde_json::Value)>,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        self.activation_route(attempt_id).ok_or_else(|| {
            format!(
                "Work result '{}' is missing its Evaluation route",
                attempt_id
            )
        })?;
        let result_event_id = new_publication_event_id("thread_result")?;
        let internal = thread.executor_kind == "plan_infer"
            || thread.supervision.supervisor_kind.returns_to_parent();
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            (
                "disposition".to_string(),
                json!(if internal {
                    "complete_internal_evaluation"
                } else {
                    "complete_pending_delivery"
                }),
            ),
            ("text".to_string(), json!(content)),
        ];
        if let Some(model_attempt_id) = model_attempt_id {
            payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
        }
        payload.extend(attributes);
        if thread.executor_kind == "plan_infer" {
            payload.push(("plan_execution_id".to_string(), json!(thread.executor_id)));
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.append_objective_activation_route(attempt_id, &mut payload);
        let result_event = Event::new(
            result_event_id.clone(),
            "Agent-Morphz".to_string(),
            TYPE_AGENT_CALL.to_string(),
            if thread.executor_kind == "plan_infer" {
                "plan/infer_result".to_string()
            } else {
                "runtime/thread_result".to_string()
            },
            payload.into_iter().collect(),
        );
        if !self
            .commit_and_dispatch_outcome(attempt_id, &result_event)
            .await?
        {
            return Ok(());
        }

        // Ownership can transfer while the model runs. The store checks for
        // committed pending results before arming, using current supervision.
        if thread.executor_kind != "plan_infer" {
            self.arm_delivery_flush(session_id).await?;
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn arm_delivery_flush(
        &self,
        session_id: &str,
    ) -> Result<(), DynError> {
        let timers = &self.timer_engine;
        let store = self
            .context_engine
            .session_store()
            .ok_or("Completion delivery requires a persistent SessionStore")?;
        let timer_id = delivery_flush_timer_id(session_id);
        let Some(timer) = store
            .arm_delivery_flush_timer(
                &timer_id,
                session_id,
                self.orchestrator_config
                    .scheduler
                    .delivery_merge_window
                    .as_secs(),
                self.orchestrator_config
                    .scheduler
                    .delivery_max_wait
                    .as_secs(),
                self.orchestrator_config
                    .scheduler
                    .delivery_snapshot_max_items,
            )
            .await?
        else {
            return Ok(());
        };
        // The store already armed the authoritative generation atomically.
        // Scheduling the same generation only wakes a sleeping dispatcher.
        timers
            .schedule(NewRuntimeTimer {
                id: timer.id,
                generation: timer.generation,
                kind: timer.kind,
                owner_id: timer.owner_id,
                due_at: timer.due_at,
                payload: timer.payload,
            })
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_pending_delivery_flushes(
        &self,
    ) -> Result<usize, DynError> {
        let Some(store) = self.context_engine.session_store() else {
            return Ok(0);
        };
        let page_size = self
            .orchestrator_config
            .scheduler
            .delivery_recovery_page_size;
        let mut recovered = 0usize;
        loop {
            let sessions = store.list_pending_delivery_sessions(page_size).await?;
            if sessions.is_empty() {
                break;
            }
            let page_len = sessions.len();
            for session_id in &sessions {
                self.arm_delivery_flush(session_id).await?;
            }
            recovered = recovered.saturating_add(page_len);
            if page_len < page_size {
                break;
            }
        }
        if recovered != 0 {
            tracing::info!(
                sessions = recovered,
                event_code = "orchestrator.delivery_flush_timer.recovered",
                "Recovered Delivery Flush Timers from pending or deferred Threads"
            );
        }
        Ok(recovered)
    }

    pub(in crate::orchestrator::orchestrator) async fn dispatch_delivery_flush(
        self: Arc<Self>,
        timer: RuntimeTimerRecord,
    ) -> Result<TimerDisposition, DynError> {
        let store = self
            .context_engine
            .session_store()
            .ok_or("Delivery Flush requires a persistent SessionStore")?;
        let session_id = timer.owner_id.clone();
        let direct_event_id = delivery_flush_reply_event_id(&timer.id, timer.generation);
        if let Some(reply) = self
            .store
            .query(QueryFilter {
                event_id: Some(direct_event_id.clone()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == direct_event_id && event.topic == "chat/reply")
        {
            // The atomic fast-path commit may have succeeded immediately before
            // a process exit or transient dispatch failure. Covered Threads are
            // already `delivered`, so recover the stable reply by Event ID before
            // consulting the live pending set.
            self.bus.dispatch_persisted(reply).await?;
            self.refill_activation_admission_queue().await?;
            self.arm_delivery_flush(&session_id).await?;
            return Ok(TimerDisposition::Complete);
        }
        let threads = store
            .list_session_delivery_threads(
                &session_id,
                true,
                self.orchestrator_config
                    .scheduler
                    .delivery_snapshot_max_items,
            )
            .await?;
        if threads.is_empty() {
            return Ok(TimerDisposition::Complete);
        }
        let session = store
            .get_session(&session_id)
            .await?
            .ok_or_else(|| format!("Delivery Flush Session '{}' does not exist", session_id))?;
        let completed_thread_ids = timer
            .payload
            .get("completed_thread_ids")
            .and_then(serde_json::Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|ids| !ids.is_empty())
            .unwrap_or_else(|| threads.iter().map(|thread| thread.id.clone()).collect());
        let mut live_by_id = threads
            .into_iter()
            .map(|thread| (thread.id.clone(), thread))
            .collect::<HashMap<_, _>>();
        let mut snapshot_threads = completed_thread_ids
            .iter()
            .filter_map(|thread_id| live_by_id.remove(thread_id))
            .collect::<Vec<_>>();
        if snapshot_threads.is_empty() {
            return Ok(TimerDisposition::Complete);
        }
        // A public reply has one authenticated caller and one input binding.
        // A session-wide flush can contain concurrent human requests. Keep
        // independent requests separate before rendering or composing text;
        // the existing bounded-flush rearm picks up the remaining results.
        // Unbound scheduler completions still batch with one another.
        let first_root = snapshot_threads[0].root_turn_id.clone();
        let principal = snapshot_threads[0].initiating_principal_id.clone();
        snapshot_threads.retain(|t| t.initiating_principal_id == principal);
        if snapshot_threads
            .iter()
            .any(|t| t.root_turn_id != first_root)
        {
            let mut inputs = std::collections::HashSet::new();
            for chunk in snapshot_threads.chunks(200) {
                inputs.extend(
                    self.store
                        .query(QueryFilter {
                            context_id: Some(session.context_id.clone()),
                            session_id: Some(session_id.clone()),
                            event_ids: chunk.iter().map(|t| t.root_turn_id.clone()).collect(),
                            top_k: Some(chunk.len()),
                            ..Default::default()
                        })
                        .await?
                        .into_iter()
                        .filter(crate::event::is_input_event)
                        .map(|e| e.id),
                );
            }
            if inputs.contains(&first_root) {
                snapshot_threads.retain(|t| t.root_turn_id == first_root);
            } else {
                snapshot_threads.retain(|t| !inputs.contains(&t.root_turn_id));
            }
        }
        let completed_thread_ids = snapshot_threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<Vec<_>>();
        let result_event_ids = snapshot_threads
            .iter()
            .filter_map(|thread| thread.result_event_id.clone())
            .collect::<Vec<_>>();
        if let Some((content, strategy)) = self
            .render_delivery_without_model(&snapshot_threads)
            .await?
        {
            let mut reply = Event::new(
                direct_event_id.clone(),
                "Runtime-Delivery".to_string(),
                TYPE_AGENT_CALL.to_string(),
                "chat/reply".to_string(),
                vec![
                    ("context_id".to_string(), json!(session.context_id)),
                    ("session_id".to_string(), json!(session_id)),
                    ("attempt_id".to_string(), json!(direct_event_id)),
                    ("root_turn_id".to_string(), json!(direct_event_id)),
                    ("thread_kind".to_string(), json!("delivery")),
                    (
                        "delivery_kind".to_string(),
                        json!(DELIVERY_KIND_THREAD_DELIVERY),
                    ),
                    ("disposition".to_string(), json!("deliver")),
                    ("delivery_strategy".to_string(), json!(strategy)),
                    (
                        "delivery_timer_generation".to_string(),
                        json!(timer.generation),
                    ),
                    ("covers".to_string(), json!(completed_thread_ids)),
                    ("result_event_ids".to_string(), json!(result_event_ids)),
                    ("text".to_string(), json!(content)),
                ]
                .into_iter()
                .collect(),
            );
            reply.timestamp = delivery_flush_timestamp(&timer);
            let commit = if let Some(kernel) = self.scheduler_kernel.as_ref() {
                let result = kernel
                    .execute(
                        crate::controllers::DeliveryController::commit_delivery_outcome(
                            &timer.id,
                            timer.generation,
                            reply.clone(),
                            None,
                            &session_id,
                            "Delivery-Controller",
                        ),
                    )
                    .await?;
                match result {
                    crate::scheduler::KernelResult::DeliveryOutcomeCommitted(commit) => commit,
                    other => {
                        return Err(format!(
                            "Delivery Kernel returned an unexpected result: {other:?}"
                        )
                        .into())
                    }
                }
            } else {
                store
                    .commit_delivery_flush_reply(&timer.id, timer.generation, &reply)
                    .await?
            };
            match commit {
                DeliveryFlushCommit::Committed | DeliveryFlushCommit::Existing { .. } => {
                    self.bus.dispatch_persisted(reply).await?;
                    // A strict follow-up DialogueTurn can be waiting on one
                    // of the covered Threads. The fast path has no model
                    // Activation whose permit release would otherwise wake
                    // the durable admission queue.
                    self.refill_activation_admission_queue().await?;
                    // A bounded snapshot can leave later results pending. Arm
                    // the next generation before completing this claimed
                    // generation; the generation fence makes the old timer's
                    // final acknowledgement harmless.
                    self.arm_delivery_flush(&session_id).await?;
                }
                DeliveryFlushCommit::Stale | DeliveryFlushCommit::Empty => {}
            }
            return Ok(TimerDisposition::Complete);
        }
        let delivery_event_id = delivery_flush_event_id(&timer.id, timer.generation);
        let mut event = Event::new(
            delivery_event_id.clone(),
            "Runtime-Delivery".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/thread_completion_ready".to_string(),
            vec![
                ("context_id".to_string(), json!(session.context_id)),
                ("session_id".to_string(), json!(session_id)),
                ("root_turn_id".to_string(), json!(delivery_event_id)),
                ("thread_kind".to_string(), json!("delivery")),
                (
                    "delivery_timer_generation".to_string(),
                    json!(timer.generation),
                ),
                (
                    "completed_thread_ids".to_string(),
                    json!(completed_thread_ids),
                ),
                ("result_event_ids".to_string(), json!(result_event_ids)),
                (
                    "text".to_string(),
                    json!("One or more Threads completed. Deliver only results shown as delivery=pending/deferred in this completion snapshot under kernel.thread-scheduler, combining them with the latest concurrent state into one clear, non-duplicative message. Results completed after this evaluation began belong to the next Delivery and must not be claimed early. Call no_reply as the only work/control call only when no notification is genuinely needed; enabled annotation fields are not work effects. Never repeat results already marked delivered."),
                ),
            ]
            .into_iter()
            .collect(),
        );
        // Retrying one Timer generation must produce byte-identical Event
        // content. The latest pending timestamp is immutable for that
        // generation and survives process restart.
        event.timestamp = delivery_flush_timestamp(&timer);
        let delivery_thread = NewThread {
            response_annotations: ResponseAnnotationProtocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: stable_thread_id(&delivery_event_id),
            agent_id: session.agent_id.clone(),
            context_id: session.context_id.clone(),
            session_id: session_id.clone(),
            initiating_principal_id: None,
            root_turn_id: delivery_event_id.clone(),
            kind: ThreadKind::Delivery,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::runtime("delivery-router"),
        };
        let commit = if let Some(kernel) = self.scheduler_kernel.as_ref() {
            let result = kernel
                .execute(
                    crate::controllers::DeliveryController::commit_delivery_outcome(
                        &timer.id,
                        timer.generation,
                        event.clone(),
                        Some(delivery_thread.clone()),
                        &session_id,
                        "Delivery-Controller",
                    ),
                )
                .await?;
            match result {
                crate::scheduler::KernelResult::DeliveryOutcomeCommitted(commit) => commit,
                other => {
                    return Err(
                        format!("Delivery Kernel returned an unexpected result: {other:?}").into(),
                    )
                }
            }
        } else {
            store
                .commit_delivery_flush(&timer.id, timer.generation, &event, &delivery_thread)
                .await?
        };
        match commit {
            DeliveryFlushCommit::Committed => {
                self.bus.dispatch_persisted(event).await?;
            }
            DeliveryFlushCommit::Existing { .. }
            | DeliveryFlushCommit::Stale
            | DeliveryFlushCommit::Empty => {}
        }
        Ok(TimerDisposition::Complete)
    }

    pub(in crate::orchestrator::orchestrator) async fn render_delivery_without_model(
        &self,
        threads: &[ThreadRecord],
    ) -> Result<Option<(String, &'static str)>, DynError> {
        if threads.is_empty() {
            return Ok(None);
        }
        let texts = threads
            .iter()
            .map(|thread| thread.result_text.as_deref().unwrap_or(""))
            .collect::<Vec<_>>();
        if texts.iter().any(|text| text.trim().is_empty()) {
            return Ok(None);
        }
        if threads.len() == 1 {
            return Ok(Some((texts[0].to_string(), "passthrough")));
        }
        let policy = &self.orchestrator_config.scheduler;
        let total_chars = texts.iter().map(|text| text.chars().count()).sum::<usize>();
        if threads.len() > policy.delivery_deterministic_batch_max_items
            || total_chars > policy.delivery_deterministic_batch_max_chars
            || threads.iter().any(|thread| {
                thread.kind != ThreadKind::Execution || thread.executor_kind != "self"
            })
        {
            return Ok(None);
        }
        for thread in threads {
            let Some(result_event_id) = thread.result_event_id.as_deref() else {
                return Ok(None);
            };
            let result = self
                .store
                .query(QueryFilter {
                    event_id: Some(result_event_id.to_string()),
                    ..Default::default()
                })
                .await?;
            if result.iter().any(|event| {
                event
                    .payload
                    .get("delivery_requires_composition")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false)
            }) {
                return Ok(None);
            }
        }
        let mut content = format!("The following {} work items are complete:", texts.len());
        for (index, text) in texts.iter().enumerate() {
            content.push_str(&format!("\n\n{}. {}", index + 1, text.trim()));
        }
        Ok(Some((content, "deterministic_batch")))
    }

    // A new pending completion in the same Session says nothing about the
    // batch frozen by this delivery trigger. Never deliver a mixed/stale
    // summary or mark the unreported remainder deferred.
    pub(super) async fn delivery_snapshot_is_current(
        &self,
        session_id: &str,
        attempt_id: &str,
    ) -> Result<bool, DynError> {
        use crate::memory::DeliveryStatus;
        let route = self
            .activation_route(attempt_id)
            .ok_or("missing delivery binding")?;
        let ids = &route.delivery_thread_ids;
        if ids.is_empty() {
            return Ok(!self.pending_delivery_threads(session_id).await?.is_empty());
        }
        if ids.len()
            > self
                .orchestrator_config
                .scheduler
                .delivery_snapshot_max_items
        {
            return Err("delivery batch exceeds snapshot bound".into());
        }
        let store = self
            .context_engine
            .session_store()
            .ok_or("delivery requires store")?;
        let ctx = self.context_id_for_session(session_id)?;
        let mut live = false;
        let mut stale = false;
        for part in ids.chunks(200) {
            let rows = store.read_thread_headers(&ctx, part).await?;
            if rows.len() != part.len() {
                return Err("incomplete delivery snapshot".into());
            }
            for t in rows {
                if t.session_id != session_id {
                    return Err("foreign delivery snapshot".into());
                }
                match t.delivery_status {
                    DeliveryStatus::Delivered => stale = true,
                    DeliveryStatus::Pending => live = true,
                    DeliveryStatus::Deferred => {}
                    DeliveryStatus::None => return Err("invalid delivery snapshot".into()),
                }
            }
        }
        Ok(live && !stale)
    }

    // On a failed CAS another batch may have covered the same results
    // during model evaluation. Only a *different* durable delivery is
    // evidence of supersession. A lost ack must retry the original Event.
    pub(super) async fn superseded_delivery(
        &self,
        session: &str,
        ids: &[String],
        event_id: &str,
    ) -> Result<bool, DynError> {
        if ids.is_empty()
            || ids.len()
                > self
                    .orchestrator_config
                    .scheduler
                    .delivery_snapshot_max_items
        {
            return Ok(false);
        }
        let store = self
            .context_engine
            .session_store()
            .ok_or("delivery requires store")?;
        let ctx = self.context_id_for_session(session)?;
        let mut other = false;
        for chunk in ids.chunks(200) {
            let rows = store.read_thread_headers(&ctx, chunk).await?;
            if rows.len() != chunk.len() {
                return Ok(false);
            }
            for t in rows {
                if t.session_id != session {
                    return Ok(false);
                }
                if t.delivery_status == crate::memory::DeliveryStatus::Delivered {
                    match t.delivery_event_id.as_deref() {
                        Some(id) if !id.is_empty() && id != event_id => other = true,
                        _ => return Ok(false),
                    }
                }
            }
        }
        Ok(other)
    }

    pub(super) async fn finish_stale_delivery(
        &self,
        session_id: &str,
        attempt_id: &str,
    ) -> Result<(), DynError> {
        self.commit_no_reply(session_id, attempt_id, None, vec![], false)
            .await?;
        self.arm_delivery_flush(session_id).await
    }
    pub(in crate::orchestrator::orchestrator) async fn pending_delivery_threads(
        &self,
        session_id: &str,
    ) -> Result<Vec<String>, DynError> {
        self.delivery_threads(session_id, false).await
    }

    pub(in crate::orchestrator::orchestrator) async fn delivery_threads(
        &self,
        session_id: &str,
        include_deferred: bool,
    ) -> Result<Vec<String>, DynError> {
        let store = self
            .context_engine
            .session_store()
            .ok_or("Completion delivery requires a persistent SessionStore")?;
        Ok(store
            .list_session_delivery_threads(
                session_id,
                include_deferred,
                self.orchestrator_config
                    .scheduler
                    .delivery_snapshot_max_items,
            )
            .await?
            .into_iter()
            .map(|thread| thread.id)
            .collect())
    }

    pub(in crate::orchestrator::orchestrator) async fn prepare_io_outcome(
        &self,
        event: &mut Event,
    ) -> Result<(), DynError> {
        use crate::session_io::{AcceptedInput, Content, Limits, Message};
        if !matches!(event.topic.as_str(), "chat/reply" | "chat/no_reply")
            || event.payload.contains_key("io_message")
            || event.payload.contains_key("io_delivery_error")
        {
            return Ok(());
        }
        let Some(root_id) = event
            .payload
            .get("root_turn_id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
        else {
            return Ok(());
        };
        let root = self
            .store
            .query(QueryFilter {
                event_id: Some(root_id.clone()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .next();
        let Some(io) = root
            .as_ref()
            .and_then(|root| root.payload.get("session_io"))
        else {
            return Ok(());
        };
        let input: AcceptedInput = serde_json::from_value(io.clone())?;
        let initiating_principal = root
            .as_ref()
            .and_then(|root| root.payload.get("principal_id"))
            .and_then(serde_json::Value::as_str)
            .ok_or("Typed input is missing its authenticated Principal")?;
        let session_id = event
            .payload
            .get("session_id")
            .and_then(serde_json::Value::as_str)
            .ok_or("Typed delivery is missing its Session")?;
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Typed IO requires a Session store")?;
        if !session_store
            .verify_session_principal(session_id, initiating_principal)
            .await?
        {
            event.topic = "session/io_state".into();
            event
                .payload
                .insert("terminal_kind".into(), json!("failed"));
            event.payload.insert("io_delivery_error".into(), json!({"code":"forbidden","message":"The initiating Principal no longer has access to this Session"}));
            event.payload.remove("text");
            return Ok(());
        }
        event
            .payload
            .insert("principal_id".into(), json!(initiating_principal));
        // Failure/cancellation control is always available, even when the caller
        // permits only a domain format. It must not masquerade as a Chat delivery.
        let failed = event
            .payload
            .get("terminal_kind")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|kind| kind == "failed" || kind == "cancelled")
            || event.payload.contains_key("runtime_failure_kind");
        if failed {
            event.topic = "session/io_state".into();
            return Ok(());
        }
        let mut outputs: Vec<Message> = self
            .store
            .query(QueryFilter {
                root_turn_id: Some(root_id),
                topic: Some("session/io_output".into()),
                after_sequence: Some(0),
                ..Default::default()
            })
            .await?
            .into_iter()
            .filter_map(|event| event.payload.get("io_message").cloned())
            .map(serde_json::from_value)
            .collect::<Result<_, _>>()?;
        let mut error = None;
        let mut text_message = None;
        if event.topic == "chat/reply" {
            let text = event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let selected_format = crate::session_io::response::ReturnBinding::new("", 0, "", false)
                .with_formats(&input.binding.accept_formats)
                .format;
            let message = if selected_format.id == "morphz.chat" {
                let mut message = Message::chat(text.clone());
                if selected_format.encoding == "utf8" {
                    message.content = Content::Utf8 { value: text };
                }
                message
            } else {
                let content = match selected_format.encoding.as_str() {
                    "utf8" => Ok(Content::Utf8 { value: text }),
                    "json" => {
                        crate::session_io::Data::parse(text.as_bytes(), &input.binding.limits)
                            .map(|value| Content::Json { value })
                    }
                    _ => Err(crate::session_io::IoError::new(
                        "invalid_delivery_contract",
                        "Resource outputs require the authorized delivery path",
                    )),
                };
                match content {
                    Ok(content) => Message {
                        format: selected_format.format(),
                        validation: "registered".into(),
                        content,
                    },
                    Err(failure) => {
                        event.topic = "session/io_state".into();
                        event
                            .payload
                            .insert("terminal_kind".into(), json!("failed"));
                        event
                            .payload
                            .insert("io_delivery_error".into(), json!(failure));
                        return Ok(());
                    }
                }
            };
            match crate::session_io::output::validate_output(&input, &message, &Limits::default()) {
                Ok(()) => {
                    outputs.push(message.clone());
                    text_message = Some(message);
                }
                Err(failure) => error = Some(failure),
            }
        }
        if error.is_none() && crate::session_io::output::missing_required(&input, &outputs) {
            error = Some(crate::session_io::IoError::new("required_output_missing", "Required structured output was not committed; physical operations were not retried"));
        }
        if let Some(error) = error {
            event.topic = "session/io_state".into();
            event
                .payload
                .insert("terminal_kind".into(), json!("failed"));
            event
                .payload
                .insert("io_delivery_error".into(), json!(error));
            event.payload.insert("text".into(), json!(error.message));
        } else if let Some(message) = text_message {
            let output_binding = input
                .binding
                .accept_formats
                .iter()
                .find(|format| {
                    format.format.id == message.format.id
                        && format.format.version == message.format.version
                        && format.format.encoding == message.content.encoding()
                })
                .expect("validated output binding");
            event
                .payload
                .insert("io_format_binding".into(), json!(output_binding));
            let output_id = event
                .payload
                .get("model_attempt_id")
                .and_then(serde_json::Value::as_str)
                .map(|id| format!("io_text_{id}"))
                .unwrap_or_else(|| event.id.clone());
            event.payload.insert("output_id".into(), json!(output_id));
            event.payload.insert("io_message".into(), json!(message));
            event
                .payload
                .insert("io_limits".into(), json!(input.binding.limits));
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn commit_and_dispatch_outcome(
        &self,
        attempt_id: &str,
        event: &Event,
    ) -> Result<bool, DynError> {
        let mut typed_event = event.clone();
        if matches!(
            event.topic.as_str(),
            "chat/reply" | "plan/infer_result" | "runtime/thread_result"
        ) {
            if let Some(route) = self.activation_route(attempt_id) {
                typed_event.payload.insert(
                    "return_delivery_id".into(),
                    json!(route.return_binding.delivery_id),
                );
            }
        }
        self.prepare_io_outcome(&mut typed_event).await?;
        let event = &typed_event;
        let Some(route) = self.activation_route(attempt_id) else {
            self.bus.publish(event.clone()).await?;
            return Ok(true);
        };
        let mut committed = None;
        for retry in 0..5u64 {
            let result = if let Some(kernel) = self.scheduler_kernel.as_ref() {
                kernel
                    .execute(
                        crate::controllers::DeliveryController::commit_thread_outcome(
                            &route.activation_id,
                            event.clone(),
                            event
                                .payload
                                .get("context_id")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("context-unknown"),
                            &self.runtime_claimant_id,
                        ),
                    )
                    .await
                    .map(|result| match result {
                        crate::scheduler::KernelResult::ThreadOutcomeCommitted(outcome) => outcome,
                        _ => unreachable!("CommitThreadOutcome command returned wrong result"),
                    })
                    .map_err(|error| Box::new(error) as DynError)
            } else {
                let session_store = self
                    .context_engine
                    .session_store()
                    .ok_or("Evaluation outcome requires a persistent SessionStore")?;
                session_store
                    .commit_activation_outcome_with_claim(
                        &route.activation_id,
                        event,
                        Some(&self.runtime_claimant_id),
                    )
                    .await
            };
            if result.is_err()
                && route.thread_kind == "delivery"
                && event.payload.contains_key("covers")
            {
                let session = required_payload_str(event, "session_id")?;
                if self
                    .superseded_delivery(session, &route.delivery_thread_ids, &event.id)
                    .await?
                {
                    Box::pin(self.finish_stale_delivery(session, attempt_id)).await?;
                    return Ok(false);
                }
            }
            match result {
                Ok(commit) => {
                    committed = Some(commit);
                    break;
                }
                Err(error) if retry < 4 => {
                    tracing::warn!(
                        activation_id = %route.activation_id,
                        event_id = %event.id,
                        %error,
                        retry,
                        event_code = "orchestrator.evaluation_outcome.persist_retrying",
                        "Evaluation outcome persistence failed; safely retrying the same idempotent commit"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(
                        50u64.saturating_mul(1 << retry),
                    ))
                    .await;
                }
                Err(error) => return Err(error),
            }
        }
        let commit = committed.ok_or("Evaluation outcome persistence produced no result")?;
        let requested_suspension = matches!(
            event
                .payload
                .get("disposition")
                .and_then(serde_json::Value::as_str),
            Some("provider_wait" | crate::user_input::DISPOSITION)
        );
        let mut dispatch_event = event.clone();
        let (
            should_dispatch,
            ready_signal_event_ids,
            ready_supervisor_event_ids,
            thread_terminal,
            recover_existing_handoffs,
        ) = match commit {
            ActivationOutcomeCommit::Committed {
                ready_signal_event_ids,
                ready_supervisor_event_ids,
            } => (
                true,
                ready_signal_event_ids,
                ready_supervisor_event_ids,
                true,
                false,
            ),
            ActivationOutcomeCommit::Suspended { ref dependency_id } => {
                tracing::info!(
                    activation_id = %route.activation_id,
                    thread_id = %route.thread_id,
                    dependency_id,
                disposition = ?event.payload.get("disposition"),
                event_code = "orchestrator.thread.suspension_persisted",
                "Thread durably entered a dependency wait while retaining an open lifecycle"
                );
                (true, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::Existing { ref event_id } if event_id == &event.id => {
                dispatch_event = self
                    .context_engine
                    .find_event(
                        event
                            .payload
                            .get("context_id")
                            .and_then(serde_json::Value::as_str)
                            .ok_or("Existing outcome has no Context")?,
                        event_id,
                    )
                    .await?
                    .ok_or("Existing outcome Event is missing")?;
                // The process may have committed the immutable outcome and
                // failed before dispatching it.  Redispatching that exact
                // Event is safe and closes the durable/live handoff.
                tracing::warn!(
                    activation_id = %route.activation_id,
                    event_id = %event.id,
                event_code = "orchestrator.evaluation_outcome.unconfirmed_dispatch_recovered",
                "Recovering a persisted Evaluation outcome whose dispatch was not confirmed"
                );
                (
                    true,
                    Vec::new(),
                    Vec::new(),
                    !requested_suspension,
                    !requested_suspension,
                )
            }
            ActivationOutcomeCommit::Existing { ref event_id } => {
                tracing::warn!(
                    activation_id = %route.activation_id,
                    duplicate_event_id = %event.id,
                    committed_event_id = %event_id,
                event_code = "orchestrator.evaluation_outcome.duplicate_suppressed",
                "Suppressed duplicate terminal output from the same Thread Activation"
                );
                (false, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::DeferredByDirectedInput => {
                Box::pin(
                    self.publish_steering_draft(
                        event
                            .payload
                            .get("session_id")
                            .and_then(|v| v.as_str())
                            .ok_or("Deferred outcome is missing its Session")?,
                        &route.activation_id,
                        event
                            .payload
                            .get("model_attempt_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or(attempt_id),
                        event
                            .payload
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or(""),
                        &[],
                    ),
                )
                .await?;
                if let Some(supervisor) = &self.objective_supervisor {
                    supervisor
                        .yield_to_directed_input(&route.activation_id)
                        .await?;
                }
                tracing::info!(activation_id = %route.activation_id, event_code = "orchestrator.input.terminal_commit_deferred", "Directed input arrived before terminal commit; preserved the open Thread for its pending Signal");
                (false, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::DeferredByDelegationReturn => {
                tracing::info!(
                    activation_id = %route.activation_id,
                    event_code = "orchestrator.delegation.terminal_deferred",
                    "Preserved the open Thread to consume a concurrent child result"
                );
                (false, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::DeferredByOpenThreadGroups { ref group_ids } => {
                tracing::info!(
                    activation_id = %route.activation_id,
                    event_id = %event.id,
                    thread_group_ids = ?group_ids,
                event_code = "orchestrator.thread_group.terminal_blocked",
                "Parent Thread generation still has required attached Threads; delaying terminal commit until the Group barrier wakes"
                );
                (false, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::StaleGeneration => {
                tracing::warn!(
                    activation_id = %route.activation_id,
                    event_id = %event.id,
                event_code = "orchestrator.evaluation_outcome.dialogue_generation_stale",
                "Suppressed stale terminal output fenced by DialogueTurn generation"
                );
                (false, Vec::new(), Vec::new(), false, false)
            }
            ActivationOutcomeCommit::StaleActivation => {
                tracing::warn!(
                    activation_id = %route.activation_id,
                    event_id = %event.id,
                event_code = "orchestrator.evaluation_outcome.activation_stale",
                "Suppressed stale output from a cancelled or terminal physical Activation"
                );
                (false, Vec::new(), Vec::new(), false, false)
            }
        };
        let event = &dispatch_event;
        if thread_terminal {
            // `commit_activation_outcome` atomically owns the real terminal
            // boundary. Record it before live EventBus handoff: dispatch can
            // legitimately outlive the durable user-visible reply, and a
            // process-local timeline must not remain `first_output` while the
            // Activation and Thread are already terminal in the Store.
            let terminal_kind = event
                .payload
                .get("terminal_kind")
                .and_then(serde_json::Value::as_str)
                .filter(|value| matches!(*value, "completed" | "failed" | "cancelled"))
                .unwrap_or_else(|| {
                    if event.topic == "chat/reply"
                        && event.payload.get("runtime_failure_kind").is_some()
                    {
                        "failed"
                    } else {
                        "completed"
                    }
                });
            let terminal_outcome = match terminal_kind {
                "completed" => ThreadActivationStatus::Succeeded.as_str(),
                "failed" => ThreadActivationStatus::Failed.as_str(),
                "cancelled" => ThreadActivationStatus::Cancelled.as_str(),
                _ => unreachable!("terminal kind was validated above"),
            };
            self.observability.record_turn_checkpoint(
                &route.root_turn_id,
                event
                    .payload
                    .get("context_id")
                    .and_then(serde_json::Value::as_str),
                event
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str),
                "scheduler.activation_terminal",
                terminal_outcome,
            );
        }
        if should_dispatch {
            let mut dispatched = false;
            let mut dispatch_error = None;
            for retry in 0..4u64 {
                match self.bus.dispatch_persisted(event.clone()).await {
                    Ok(()) => {
                        dispatched = true;
                        break;
                    }
                    Err(error) => {
                        dispatch_error = Some(error.to_string());
                        tracing::warn!(
                            activation_id = %route.activation_id,
                            event_id = %event.id,
                            %error,
                            retry,
                        event_code = "orchestrator.evaluation_outcome.dispatch_retrying",
                        "Durable Evaluation outcome dispatch failed; retaining and retrying the same Event"
                        );
                        tokio::time::sleep(std::time::Duration::from_millis(
                            50u64.saturating_mul(1 << retry),
                        ))
                        .await;
                    }
                }
            }
            if !dispatched {
                return Err(format!(
                    "Evaluation outcome '{}' was persisted but exhausted dispatch retries: {}",
                    event.id,
                    dispatch_error.unwrap_or_else(|| "unknown dispatch error".to_string())
                )
                .into());
            }
            // The outcome transaction may have made an exact parent Thread
            // Signal ready.  The Signal already exists durably and carries a
            // generation fence; dispatching its source Event is only a live
            // executor notification, never a second routing decision.
            for signal_event_id in ready_signal_event_ids {
                let signal_event = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(signal_event_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .find(|candidate| candidate.id == signal_event_id)
                    .ok_or_else(|| {
                        format!(
                            "Signal Event '{}' returned by the Outcome transaction does not exist",
                            signal_event_id
                        )
                    })?;
                self.bus.dispatch_persisted(signal_event).await?;
            }
            // Objective/Runtime supervisors do not consume Thread Signals.
            // Their terminal Group barrier is nevertheless a durable wake
            // fact and must cross the post-commit EventBus handoff. Startup
            // reconciliation remains the crash fallback for this notification.
            for supervisor_event_id in ready_supervisor_event_ids {
                let supervisor_event = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(supervisor_event_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .find(|candidate| candidate.id == supervisor_event_id)
                    .ok_or_else(|| {
                        format!(
                            "Supervisor Event '{}' returned by the Outcome transaction does not exist",
                            supervisor_event_id
                        )
                    })?;
                self.bus.dispatch_persisted(supervisor_event).await?;
            }
            if recover_existing_handoffs {
                let terminal_thread = self
                    .context_engine
                    .session_store()
                    .ok_or("Terminal-handoff recovery requires a persistent SessionStore")?
                    .get_thread(&route.thread_id)
                    .await?
                    .ok_or_else(|| {
                        format!(
                            "terminal handoff recovery for Activation '{}' references nonexistent Thread '{}'",
                            route.activation_id, route.thread_id
                        )
                    })?;
                self.wake_terminal_thread_supervisor(&terminal_thread)
                    .await?;
            }
            if thread_terminal {
                self.revoke_thread_capability_leases(
                    &route.thread_id,
                    "owning Thread reached a terminal outcome",
                )
                .await;
                if let Some(scheduler) = &self.thread_scheduler {
                    if let Err(error) = scheduler.dependency_completed(&route.thread_id).await {
                        // The terminal Thread and outcome are already durable.
                        // Startup recovery re-arms every queued schedule, so
                        // dependency notification failure must not suppress the
                        // user-visible terminal outcome.
                        tracing::error!(
                            thread_id = %route.thread_id,
                            %error,
                        event_code = "orchestrator.thread.schedule_wake_failed",
                        "Thread is terminal but its dependent Schedule could not be woken immediately; waiting for recovery replay"
                        );
                    }
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    pub(in crate::orchestrator::orchestrator) async fn revoke_thread_capability_leases(
        &self,
        thread_id: &str,
        reason: &str,
    ) {
        let Some(services) = &self.durable_approvals else {
            return;
        };
        let leases = match services
            .capability_leases
            .list_capability_leases(CapabilityLeaseFilter {
                scope: Some(CapabilityLeaseScope::Thread),
                thread_id: Some(thread_id.to_string()),
                active_at: Some(Utc::now()),
                limit: Some(1_000),
                ..CapabilityLeaseFilter::default()
            })
            .await
        {
            Ok(leases) => leases,
            Err(error) => {
                tracing::error!(event_code = "orchestrator.capability_lease.read_failed", thread_id, %error, "Failed to read Thread Capability Lease");
                return;
            }
        };
        for lease in leases {
            match services
                .capability_leases
                .revoke_capability_lease(&lease.id, lease.revision, reason)
                .await
            {
                Ok(
                    CapabilityLeaseMutation::Updated(_)
                    | CapabilityLeaseMutation::Existing(_)
                    | CapabilityLeaseMutation::NotFound,
                ) => {}
                Ok(CapabilityLeaseMutation::Conflict { current }) => {
                    tracing::debug!(
                        lease_id = %current.id,
                        revision = current.revision,
                        event_code = "orchestrator.capability_lease.concurrent_update",
                        "Capability Lease was concurrently modified; preserving the latest state"
                    );
                }
                Ok(CapabilityLeaseMutation::Created(_)) => {
                    tracing::error!(event_code = "orchestrator.capability_lease.revoke_created_record", lease_id = %lease.id, "Revoking a Capability Lease unexpectedly created a record");
                }
                Err(error) => {
                    tracing::error!(event_code = "orchestrator.capability_lease.revoke_failed", lease_id = %lease.id, %error, "Failed to revoke Thread Capability Lease");
                }
            }
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn yield_thread(
        &self,
        session_id: &str,
        attempt_id: &str,
        model_disposition: &str,
        state: ThreadYieldState,
        response: &crate::llm::Response,
        evidence: TerminalResponseEvidence<'_>,
    ) -> Result<(), DynError> {
        let TerminalResponseEvidence {
            direct_reply: _,
            model_attempt_id,
            annotation_bundle,
            context_view_manifest,
            provider_continuation,
            prompt_cache_transport_seed: _,
            prompt_cache_lineage_step,
        } = evidence;
        let route = self
            .activation_route(attempt_id)
            .ok_or_else(|| format!("Evaluation '{}' is missing its Thread route", attempt_id))?;
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread-phase projection requires a persistent SessionStore")?;
        let Some(current) = session_store.get_thread(&route.thread_id).await? else {
            return Err(format!("Thread '{}' does not exist", route.thread_id).into());
        };
        if current.lifecycle.is_terminal()
            || (!route.response_annotations.is_off()
                && current.generation != route.thread_generation)
        {
            return Ok(());
        }
        let context_id = self.context_id_for_session(session_id)?;
        let mut wait_timer = self.prepare_thread_wait(
            &context_id,
            session_id,
            &route.thread_id,
            attempt_id,
            state.wait_secs,
            state.wait_explicitly_requested,
        )?;
        // Wall clocks are not monotonic across owners or restarts. Advance
        // past the exact durable generation, even after cancellation; the
        // transaction still rejects a concurrent owner or a newer timer.
        if let Some(previous) = self.timer_engine.get(&wait_timer.id).await? {
            wait_timer.generation = wait_timer.generation.max(
                previous
                    .generation
                    .checked_add(1)
                    .ok_or("Thread wait generation exhausted")?,
            );
        }
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            (
                "active_background_tasks".to_string(),
                json!(state.active_background_tasks),
            ),
            (
                "pending_schedules".to_string(),
                json!(state.pending_schedules),
            ),
            (
                "pending_routed_inputs".to_string(),
                json!(state.pending_routed_inputs),
            ),
            ("model_disposition".to_string(), json!(model_disposition)),
            ("wait_secs".to_string(), json!(state.wait_secs)),
            (
                "wait_source".to_string(),
                json!(if state.wait_explicitly_requested {
                    "model"
                } else {
                    "runtime_default"
                }),
            ),
            ("wait_until".to_string(), json!(wait_timer.due_at)),
            ("wait_timer_id".to_string(), json!(wait_timer.id)),
            (
                "wait_timer_generation".to_string(),
                json!(wait_timer.generation),
            ),
        ];
        if state.has_pending_thread_group {
            payload.push(("has_pending_thread_group".to_string(), json!(true)));
        }
        if state.waiting_on_delegation {
            payload.push(("waiting_on_delegation".to_string(), json!(true)));
        }
        if let Some(step) = prompt_cache_lineage_step {
            payload.push(("prompt_cache_lineage_step".to_string(), json!(step)));
        }
        if let Some(bundle) = annotation_bundle {
            append_response_annotation_bundle(&mut payload, bundle, false);
            payload.extend([
                ("model_attempt_id".to_string(), json!(model_attempt_id)),
                (
                    "context_view_manifest".to_string(),
                    json!(context_view_manifest),
                ),
                ("text".to_string(), json!(response.content)),
                (
                    "tool_calls".to_string(),
                    json!(response_tool_calls(response)),
                ),
            ]);
            if let Some(continuation) = provider_continuation {
                payload.push(("provider_continuation".to_string(), json!(continuation)));
            }
        }
        self.append_activation_route(attempt_id, &mut payload);
        self.publish_recovery_boundary(
            Event::new(
                if annotation_bundle.is_some() {
                    format!("call_{attempt_id}_final")
                } else {
                    new_publication_event_id("thread_waiting")?
                },
                "Runtime".to_string(),
                TYPE_AGENT_CALL.to_string(),
                "runtime/thread_waiting".to_string(),
                payload.into_iter().collect(),
            ),
            Some(&wait_timer),
        )
        .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) fn append_objective_activation_route(
        &self,
        attempt_id: &str,
        payload: &mut Vec<(String, serde_json::Value)>,
    ) {
        let Some(active) = self.objective_evaluations.get_for_activation(attempt_id) else {
            return;
        };
        let mut route = serde_json::Map::new();
        active.stamp_route(&mut route);
        payload.extend(route);
    }

    pub(in crate::orchestrator::orchestrator) fn bind_embedded_objective_route(
        &self,
        activation_id: &str,
        event: &Event,
    ) {
        if let Some(route) = crate::objective::ActiveObjectiveEvaluation::from_event(event) {
            self.objective_evaluations
                .bind_activation(activation_id, route);
        }
    }

    /// An infer Event describes a new child, not a copy of its parent's
    /// continuation. Resolve authority through the durable Plan graph without
    /// rewriting that immutable Event or guessing from today's Objective wait.
    pub(in crate::orchestrator::orchestrator) async fn infer_objective_route(
        &self,
        activation: &ThreadActivationRecord,
        event: &Event,
    ) -> Result<crate::objective::ActiveObjectiveEvaluation, DynError> {
        let store = self
            .plan_store
            .as_ref()
            .ok_or("infer requires RuntimeStore")?;
        let plan_id = event
            .payload
            .get("plan_execution_id")
            .and_then(serde_json::Value::as_str)
            .ok_or("infer is missing its Plan identity")?;
        let plan = store
            .get_plan_execution(plan_id)
            .await?
            .ok_or("infer Plan does not exist")?;
        let child = store
            .get_thread_by_root(&activation.root_turn_id)
            .await?
            .ok_or("infer Thread does not exist")?;
        let parent = store
            .get_thread(&plan.thread_id)
            .await?
            .ok_or("infer parent Thread does not exist")?;
        let parent_activation = store
            .get_thread_activation(&plan.activation_id)
            .await?
            .ok_or("infer parent Activation does not exist")?;
        let signals = store.list_activation_signals(&activation.id).await?;
        let [signal] = signals.as_slice() else {
            return Err("infer must have one exact Signal".into());
        };
        let persisted = self
            .context_engine
            .find_event(&plan.context_id, &event.id)
            .await?
            .ok_or("infer Event is not durable")?;
        crate::memory::validate_plan_evaluation_activation_route(
            &plan,
            &persisted,
            &child,
            signal,
            activation,
            &parent,
            &parent_activation,
            None, // Live Objective admission cannot consume a closed-generation Outcome.
        )?;
        if !infer_dispatch_payload_matches(&persisted, event, &activation.id)
            || event
                .payload
                .get("objective_id")
                .and_then(serde_json::Value::as_str)
                != plan.objective_id.as_deref()
            || event
                .payload
                .get("objective_evaluation_id")
                .and_then(serde_json::Value::as_str)
                != plan.objective_evaluation_id.as_deref()
        {
            return Err("infer Objective route differs from its durable Plan".into());
        }
        let selected = store
            .query(QueryFilter {
                context_id: Some(plan.context_id.clone()),
                activation_id: Some(plan.activation_id.clone()),
                topic: Some("runtime/tool_calls_selected".into()),
                through_sequence: persisted.sequence,
                ..Default::default()
            })
            .await?;
        let mut binding: Option<crate::objective::ActiveObjectiveEvaluation> = None;
        for selected in selected {
            let Some(route) = crate::objective::ActiveObjectiveEvaluation::from_event(&selected)
            else {
                // Selection can precede an objective_create prelude. The
                // validated Plan graph still carries ordinary authority, but
                // grants no exception to a pending wait.
                continue;
            };
            if Some(route.objective_id.as_str()) != plan.objective_id.as_deref()
                || Some(route.evaluation_id.as_str()) != plan.objective_evaluation_id.as_deref()
                || selected
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(plan.session_id.as_str())
                || selected
                    .payload
                    .get("thread_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(plan.thread_id.as_str())
                || selected
                    .payload
                    .get("principal_id")
                    .and_then(serde_json::Value::as_str)
                    != plan.initiating_principal_id.as_deref()
            {
                return Err("infer parent tool selection has a mismatched Objective route".into());
            }
            if binding.as_ref().is_some_and(|existing| {
                existing.pending_dependency_id != route.pending_dependency_id
                    || existing.started_at != route.started_at
            }) {
                return Err("infer parent has conflicting continuation authority".into());
            }
            binding = Some(route);
        }
        binding
            .or_else(|| crate::objective::ActiveObjectiveEvaluation::from_event(&persisted))
            .ok_or_else(|| "infer Plan has no durable Objective authority".into())
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_progress(
        &self,
        session_id: &str,
        attempt_id: &str,
        content: String,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("text".to_string(), json!(content)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        self.bus
            .publish(Event::new(
                new_publication_event_id("progress")?,
                "Agent-Morphz".to_string(),
                TYPE_AGENT_CALL.to_string(),
                "chat/progress".to_string(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn publish_provider_wait(
        &self,
        context_id: &str,
        session_id: &str,
        attempt_id: &str,
        stage: &str,
        failure: &ModelFailure,
        parent_session_id: Option<&str>,
        provider_resource: &str,
        model_binding: Option<&ModelAttemptBinding>,
        error_text: &str,
        incident: &RuntimeFailureObservation,
        user_message: &str,
        request_policy: &EffectiveModelRequestPolicy,
    ) -> Result<(), DynError> {
        let route = self
            .activation_route(attempt_id)
            .ok_or("Provider wait is missing its Activation route")?;
        let mut wait_payload = vec![
            (
                "session_evaluation_policy".into(),
                json!(&request_policy.session_snapshot),
            ),
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("disposition".to_string(), json!("provider_wait")),
            (
                "text".to_string(),
                json!(if incident.should_notify_user {
                    user_message
                } else {
                    ""
                }),
            ),
            ("provider_resource".to_string(), json!(provider_resource)),
            (
                "thread_evaluation_policy_revision".into(),
                json!(request_policy.thread_control_revision),
            ),
            (
                "provider_wait_generation".to_string(),
                json!(route.trigger_sequence.max(1)),
            ),
            (
                "runtime_failure_kind".to_string(),
                json!(failure.kind.as_str()),
            ),
            ("runtime_failure_stage".to_string(), json!(stage)),
            ("runtime_failure_error".to_string(), json!(error_text)),
            (
                "runtime_failure_incident_id".to_string(),
                json!(&incident.id),
            ),
            (
                "runtime_failure_incident_occurrence".to_string(),
                json!(incident.occurrence),
            ),
            (
                "runtime_failure_user_notice_suppressed".to_string(),
                json!(!incident.should_notify_user),
            ),
        ];
        if let Some(parent_session_id) = parent_session_id {
            wait_payload.push(("parent_session_id".to_string(), json!(parent_session_id)));
        }
        if let Some(seconds) = failure.retry_after_secs {
            wait_payload.push(("retry_after_secs".to_string(), json!(seconds)));
        }
        self.append_activation_route(attempt_id, &mut wait_payload);
        let wait_event = Event::new(
            format!("provider_wait_{}", route.activation_id),
            "Runtime-Orchestrator".to_string(),
            TYPE_AGENT_CALL.to_string(),
            if incident.should_notify_user {
                "chat/progress".to_string()
            } else {
                "runtime/provider_wait".to_string()
            },
            wait_payload.into_iter().collect(),
        );
        if self
            .commit_and_dispatch_outcome(attempt_id, &wait_event)
            .await?
        {
            // Provider monitoring is normally armed at the physical failure
            // boundary. Re-arming after the durable dependency commit closes
            // the race where a fast probe publishes before the wait exists.
            self.record_provider_failure(
                context_id,
                provider_resource,
                model_binding.cloned(),
                failure,
            )
            .await;
            self.release_obsolete_thread_policy_wait(&route, provider_resource)
                .await?;
        }
        Ok(())
    }

    /// The operator update may precede the failed old request's wait commit.
    /// Re-read after commit so that either this path or the update publisher
    /// releases the exact old dependency; neither changes a physical request.
    pub(in crate::orchestrator::orchestrator) async fn release_obsolete_thread_policy_wait(
        &self,
        route: &ActivationRoute,
        resource: &str,
    ) -> Result<(), DynError> {
        self.release_obsolete_thread_policy_wait_for_thread(
            &route.thread_id,
            route.thread_generation,
            resource,
            &route.activation_id,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn release_obsolete_thread_policy_wait_for_thread(
        &self,
        thread_id: &str,
        thread_generation: u64,
        resource: &str,
        source_id: &str,
    ) -> Result<(), DynError> {
        let Some(store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let Some(current) = store.get_thread_evaluation_policy(thread_id).await? else {
            return Ok(());
        };
        let session = store.get_session(&current.thread.session_id).await?;
        if current.thread.generation != thread_generation
            || current.thread.lifecycle != ThreadLifecycle::Open
            || current.thread.control_state != crate::memory::ThreadControlState::Active
        {
            return Ok(());
        }
        let Some(dependency_store) = self.plan_store.as_ref() else {
            return Ok(());
        };
        let dependencies = dependency_store
            .list_scheduler_dependencies_for_owners(
                SchedulerDependencyOwnerKind::Thread,
                std::slice::from_ref(&current.thread.id),
            )
            .await?
            .into_iter()
            .filter(|dependency| {
                dependency.owner_generation == current.thread.generation
                    && dependency.status == SchedulerDependencyStatus::Pending
                    && dependency.required
                    && dependency.dependency_kind == SchedulerDependencyKind::Resource
                    && dependency.dependency_id == resource
            })
            .collect::<Vec<_>>();
        let mut ids = Vec::new();
        for dependency in dependencies {
            let Some(event_id) = dependency
                .metadata
                .get("wait_event_id")
                .and_then(serde_json::Value::as_str)
            else {
                continue;
            };
            let wait = self
                .store
                .query(QueryFilter {
                    event_ids: vec![event_id.to_string()],
                    context_id: Some(current.thread.context_id.clone()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next();
            if wait.as_ref().is_some_and(|wait| {
                current.supersedes_provider_wait(&dependency, wait)
                    || session.as_ref().is_some_and(|session| {
                        current.session_replaces_provider_wait(session, &dependency, wait)
                    })
            }) {
                ids.push(dependency.id);
            }
        }
        if ids.is_empty() {
            return Ok(());
        }
        let session_policy = session.as_ref().map(|session| {
            crate::model_selection::SessionEvaluationSnapshot::new(
                session.model_alias.as_deref(),
                session.reasoning_effort.as_deref(),
                true,
                true,
            )
        });
        self.bus.publish(Event::new(
            crate::scheduler::stable_command_id("thread-policy-late-wait", &format!("{source_id}\0{ids:?}\0{:?}\0{session_policy:?}", current.control_revision)),
            "Runtime-ThreadModelConfiguration".into(), "runtime_control".into(),
            "runtime/resource_available".into(),
            json!({
                "context_id": current.thread.context_id, "session_id": current.thread.session_id,
                "thread_id": current.thread.id, "thread_ids": [current.thread.id],
                "thread_generation": current.thread.generation,
                "thread_evaluation_policy_revision": current.control_revision,
                "scheduler_dependency_ids": ids,
                "objective_ids": [], "resource": resource,
                "recovery_phase": "thread_evaluation_policy_changed",
                "recovery_reason": "old_request_failed_after_task_or_session_policy_change",
            }).as_object().unwrap().clone(),
        )).await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_runtime_failure(
        &self,
        session_id: &str,
        attempt_id: &str,
        stage: &str,
        failure: &ModelFailure,
        parent_session_id: Option<&str>,
        request: FailedModelRequest<'_>,
    ) -> Result<(), DynError> {
        let FailedModelRequest {
            configuration_snapshot: model_configuration_snapshot,
            provider_resource_snapshot,
            policy: request_policy,
        } = request;
        let context_id = self.context_id_for_session(session_id)?;
        let error_text: String = failure.to_string().chars().take(2_000).collect();
        let provider_resource = model_configuration_snapshot
            .as_ref()
            .map(|(_, binding)| self.client.provider_resource_key_for_binding(binding))
            .or_else(|| provider_resource_snapshot.map(ToOwned::to_owned))
            .unwrap_or_else(|| {
                self.client
                    .provider_resource_key_for_requested_model(Some(&request_policy.model_alias))
            });
        let wait_resource = match failure.kind {
            ModelFailureKind::ContextLimit => {
                format!("context-maintenance:{context_id}")
            }
            kind if kind.uses_provider_recovery() => provider_resource.clone(),
            _ => String::new(),
        };
        let incident =
            self.register_runtime_failure_incident(&context_id, stage, failure, &wait_resource);
        // Incident coalescing may suppress repeated infrastructure notices,
        // but each user turn that terminates on a deterministic request or
        // quota error still needs its own visible outcome.
        let should_notify_user = incident.should_notify_user
            || matches!(
                failure.kind,
                ModelFailureKind::ProviderConfiguration
                    | ModelFailureKind::InvalidModelOrRequest
                    | ModelFailureKind::InvalidContinuation
                    | ModelFailureKind::QuotaExhausted
                    | ModelFailureKind::OutputLimit
                    | ModelFailureKind::IncompleteResponse
                    | ModelFailureKind::SafetyRefusal
            );
        let ordinary_provider_wait = failure.kind.uses_provider_recovery()
            && self.activation_route(attempt_id).is_some_and(|route| {
                self.objective_evaluations
                    .get_for_activation(&route.activation_id)
                    .is_none()
            });
        if should_notify_user && ordinary_provider_wait {
            tracing::warn!(
                session_id,
                attempt_id,
                incident_id = %incident.id,
                error = %error_text,
                failure_kind = failure.kind.as_str(),
                event_code = "orchestrator.model_request.provider_wait_entered",
                "LLM request failed after retries; Thread entered durable Provider wait"
            );
        } else if should_notify_user {
            tracing::error!(
                session_id,
                attempt_id,
                incident_id = %incident.id,
                error = %error_text,
                failure_kind = failure.kind.as_str(),
                event_code = "orchestrator.model_request.turn_failed",
                "LLM request failed after retries; terminating the turn and recording a recoverable failure Event"
            );
        } else {
            tracing::warn!(
                session_id,
                attempt_id,
                incident_id = %incident.id,
                occurrence = incident.occurrence,
                failure_kind = failure.kind.as_str(),
                event_code = "orchestrator.runtime_failure.duplicate_notice_suppressed",
                "The same Runtime failure is still occurring; suppressing duplicate user notices"
            );
        }
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("stage".to_string(), json!(stage)),
            ("error".to_string(), json!(&error_text)),
            ("failure_kind".to_string(), json!(failure.kind.as_str())),
            ("provider_resource".to_string(), json!(&provider_resource)),
            ("incident_id".to_string(), json!(&incident.id)),
            (
                "incident_occurrence".to_string(),
                json!(incident.occurrence),
            ),
        ];
        if !wait_resource.is_empty() {
            payload.push(("wait_resource".to_string(), json!(&wait_resource)));
        }
        if let Some(status) = failure.http_status {
            payload.push(("http_status".to_string(), json!(status)));
        }
        if let Some(code) = failure.provider_code.as_deref() {
            payload.push(("provider_code".to_string(), json!(code)));
        }
        if let Some(seconds) = failure.retry_after_secs {
            payload.push(("retry_after_secs".to_string(), json!(seconds)));
        }
        if should_notify_user && !ordinary_provider_wait {
            self.append_activation_route(attempt_id, &mut payload);
            self.bus
                .publish(Event::new(
                    new_publication_event_id("runtime_error")?,
                    "Runtime-Orchestrator".to_string(),
                    "runtime_error".to_string(),
                    "chat/runtime_error".to_string(),
                    payload.into_iter().collect(),
                ))
                .await?;
        }

        let user_message = match failure.kind {
            ModelFailureKind::ContextLimit
                if stage == "critical_maintenance_minimum_projection" =>
            {
                "The model interface still rejects the current Context size even with only the minimum maintenance projection. The Runtime stopped the automatic maintenance loop; increase the model Context or manually inspect non-prunable system contracts and protected Mind state.".to_string()
            }
            ModelFailureKind::ContextLimit => {
                "The model interface rejected the current Context size. The Runtime stopped this physical request and entered Context maintenance coordination; task state and committed changes were preserved.".to_string()
            }
            kind if kind.is_provider_transient() => {
                "The model service is temporarily unavailable. The Runtime preserved the current task and entered Provider backoff; it will continue after service recovery.".to_string()
            }
            ModelFailureKind::Authentication => {
                "Model Provider authentication is invalid. The Runtime preserved the current task and entered low-frequency Provider retry; it will continue automatically after credentials are fixed.".to_string()
            }
            ModelFailureKind::ProviderConfiguration => {
                format!(
                    "Model Provider configuration is incomplete. The Runtime stopped this turn and preserved the Session; health probes cannot repair Agent account bindings or model routes. Configure the Agent's Provider accounts or model route, then send a new message.\n\nOriginal error: {error_text}"
                )
            }
            ModelFailureKind::InvalidContinuation => {
                "Morphz could not safely match the signed model response to the tool calls. The follow-up request was not sent. Completed actions are preserved. Check their results before retrying.".to_string()
            }
            ModelFailureKind::InvalidModelOrRequest => {
                format!(
                    "The model or request parameters are invalid. The Runtime stopped this turn and preserved the Session; correct the model or reasoning settings before retrying.\n\nOriginal error: {error_text}"
                )
            }
            ModelFailureKind::QuotaExhausted => {
                format!(
                    "The model-service quota is exhausted. This request has ended and will not enter a wait queue; wait for quota recovery, upgrade the subscription, or switch models.\n\nService response: {error_text}"
                )
            }
            ModelFailureKind::HardDeadlineExceeded => {
                "The model request exceeded the Runtime's configured per-request hard deadline. This turn was cancelled instead of extending into an unbounded Provider recovery loop; the Session, Mind state, and committed changes were preserved.".to_string()
            }
            ModelFailureKind::ProviderQueueTimeout => {
                "The Runtime could not acquire a local model-request slot within the configured wait time. The request was not sent to the Provider and this turn ended; the Session, Mind state, and committed changes were preserved.".to_string()
            }
            ModelFailureKind::ReasoningContinuationExhausted => {
                "The model repeatedly returned only reasoning progress without producing final content or tool calls within the Runtime's configured safety boundary. This turn was stopped safely rather than misclassified as a Provider failure and retried indefinitely.".to_string()
            }
            ModelFailureKind::OutputLimit => {
                "The model reached its output-token boundary without returning any resumable text or reasoning state. The Runtime stopped this turn without treating the incomplete response as a Provider failure; committed work was preserved.".to_string()
            }
            ModelFailureKind::IncompleteResponse => {
                format!(
                    "The model returned an incomplete response boundary which the Runtime cannot resume automatically. This was not treated as a Provider outage.\n\nResponse boundary: {error_text}"
                )
            }
            ModelFailureKind::SafetyRefusal => {
                "The model explicitly refused this request at its safety boundary. The Runtime tried a bounded recent-evidence recovery and then stopped without treating the refusal as a Provider outage; the Session, Mind state, and committed changes were preserved.".to_string()
            }
            kind if kind.uses_provider_recovery() => {
                "The model request failed. The Runtime preserved the current task and entered Provider backoff; it will continue automatically when the Provider becomes available.".to_string()
            }
            _ if stage == "llm_completion" => {
                "The model request failed. The Runtime stopped this turn without executing additional tools; the current Session, Mind state, and committed file changes were preserved.".to_string()
            }
            _ => {
                "The Runtime's complete Attempt exceeded its execution deadline. This turn was cancelled to avoid indefinite user waiting; the current Session, Mind state, and committed file changes were preserved.".to_string()
            }
        };
        if ordinary_provider_wait {
            Box::pin(
                self.publish_provider_wait(
                    &context_id,
                    session_id,
                    attempt_id,
                    stage,
                    failure,
                    parent_session_id,
                    &provider_resource,
                    model_configuration_snapshot
                        .as_ref()
                        .map(|(_, binding)| *binding),
                    &error_text,
                    &incident,
                    &user_message,
                    request_policy,
                ),
            )
            .await?;
            return Ok(());
        }
        let mut attributes = vec![
            (
                "session_evaluation_policy".into(),
                json!(&request_policy.session_snapshot),
            ),
            (
                "thread_evaluation_policy_revision".to_string(),
                json!(request_policy.thread_control_revision),
            ),
            (
                "runtime_failure_kind".to_string(),
                json!(failure.kind.as_str()),
            ),
            ("runtime_failure_stage".to_string(), json!(stage)),
            ("provider_resource".to_string(), json!(&provider_resource)),
            (
                "runtime_failure_incident_id".to_string(),
                json!(&incident.id),
            ),
            (
                "runtime_failure_incident_occurrence".to_string(),
                json!(incident.occurrence),
            ),
        ];
        if !wait_resource.is_empty() {
            attributes.push(("wait_resource".to_string(), json!(wait_resource)));
        }
        if let Some(seconds) = failure.retry_after_secs {
            attributes.push(("retry_after_secs".to_string(), json!(seconds)));
        }
        let needs_unbound_retry =
            model_configuration_snapshot.is_none() && failure.kind.uses_provider_recovery();
        if let Some((started_at, model_binding)) = model_configuration_snapshot {
            attributes.push(("model_request_started_at".to_string(), json!(started_at)));
            attributes.push(("model_binding".to_string(), json!(model_binding)));
        }
        if should_notify_user {
            self.publish_reply_with_attributes(
                session_id,
                attempt_id,
                Some(attempt_id),
                user_message,
                parent_session_id,
                attributes,
            )
            .await?;
        } else {
            attributes.push((
                "runtime_failure_user_notice_suppressed".to_string(),
                json!(true),
            ));
            self.publish_no_reply_with_attributes(
                session_id,
                attempt_id,
                parent_session_id,
                attributes,
            )
            .await?;
        }
        if needs_unbound_retry {
            // Objective failure handling commits its resource wait while
            // publishing the outcome above. Arm recovery afterwards, just as
            // the ordinary Thread path does after its durable wait commit.
            self.record_provider_failure(&context_id, &provider_resource, None, failure)
                .await;
        }
        Ok(())
    }

    pub(super) async fn checkpoint_posture(
        &self,
        session_id: &str,
        attempt_id: &str,
        id: String,
        posture: SessionPosture,
        reason: &str,
    ) -> Result<(), DynError> {
        let mut payload = vec![
            (
                "context_id".to_string(),
                json!(self.context_id_for_session(session_id)?),
            ),
            ("session_id".to_string(), json!(session_id)),
            ("posture".to_string(), json!(posture.as_str())),
            ("reason".to_string(), json!(reason)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        self.publish_recovery_boundary(
            Event::new(
                id,
                "Runtime-Orchestrator".into(),
                "runtime_control".into(),
                "runtime/turn_posture".into(),
                payload.into_iter().collect(),
            ),
            None,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn record_model_attempt_started(
        &self,
        session_id: &str,
        attempt_id: &str,
        phase: &str,
        posture: SessionPosture,
        context: &ContextView,
        shape: ModelAttemptRequestShape,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut route = Vec::new();
        self.append_activation_route(attempt_id, &mut route);
        let mut request_shape = json!({
            "posture": posture.as_str(),
            "context_encoding_chars": shape.composed_context_chars,
            "observation_count": context.observations.len(),
            "input_signal_count": shape.input_signal_count,
        });
        if let Some(evidence) = shape.history {
            request_shape["history"] = evidence;
        }
        let mut attributes = vec![
            ("phase".to_string(), json!(phase)),
            ("posture".to_string(), json!(posture.as_str())),
            ("initial_posture".to_string(), json!(shape.initial_posture)),
            ("posture_reason".to_string(), json!(shape.posture_reason)),
            ("tool_view".to_string(), json!(shape.tool_view)),
            ("tool_count".to_string(), json!(shape.tool_count)),
            ("pressure".to_string(), json!(context.pressure)),
            ("turn_budget".to_string(), json!(context.turn_budget)),
            ("request_shape".to_string(), request_shape),
            (
                "provider_queue_timeout_secs".to_string(),
                json!(self
                    .orchestrator_config
                    .model_provider_queue_timeout_secs
                    .max(1)),
            ),
            (
                "hard_deadline_secs".to_string(),
                json!(self.orchestrator_config.model_attempt_hard_timeout_secs),
            ),
        ];
        if let Some(rom) = &context.custom {
            let attribute_key = if rom.compiler_hash == crate::context::legacy_compiler_hash() {
                "agent_rom"
            } else {
                "custom"
            };
            attributes.push((attribute_key.into(), json!({
                "thread_id":rom.thread_id,
                "manifest_hash":rom.manifest_hash,
                "compiler_hash":rom.compiler_hash,
                "versions":rom.entries.iter().map(|e| json!({"entry_id":e.entry_id,"revision":e.revision,"content_hash":e.content_hash,"schema_tag":e.schema_tag})).collect::<Vec<_>>(),
            })));
        }
        persist_model_attempt_state(
            &self.bus,
            (
                self.context_engine.session_store(),
                &self.runtime_claimant_id,
            ),
            &context_id,
            session_id,
            attempt_id,
            &route,
            "queued",
            false,
            false,
            Some("waiting for Provider admission"),
            &attributes,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn record_model_attempt_terminal_state(
        &self,
        session_id: &str,
        attempt_id: &str,
        state: &str,
        detail: Option<&str>,
    ) -> Result<(), DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        let mut route = Vec::new();
        self.append_activation_route(attempt_id, &mut route);
        persist_model_attempt_state(
            &self.bus,
            (
                self.context_engine.session_store(),
                &self.runtime_claimant_id,
            ),
            &context_id,
            session_id,
            attempt_id,
            &route,
            state,
            true,
            state == "continued",
            detail,
            &[],
        )
        .await?;
        if let Some(route) = self.activation_route(attempt_id) {
            self.active_model_attempts
                .remove_if(&route.activation_id, |_, active_attempt_id| {
                    active_attempt_id == attempt_id
                });
        }
        Ok(())
    }

    /// Close the physical stream whose evaluation future was dropped by an
    /// authoritative Activation cancellation. This transition is best-effort:
    /// the Scheduler tables already contain the durable cancellation, and a
    /// telemetry write failure must not resurrect or fail that cancellation.
    pub(in crate::orchestrator::orchestrator) async fn close_cancelled_model_attempt(
        &self,
        session_id: &str,
        activation_id: &str,
        reason: &str,
    ) {
        let Some((_, attempt_id)) = self.active_model_attempts.remove(activation_id) else {
            return;
        };
        if let Err(error) = self
            .record_model_attempt_terminal_state(session_id, &attempt_id, "cancelled", Some(reason))
            .await
        {
            tracing::warn!(
                session_id,
                activation_id,
                attempt_id,
                %error,
                event_code = "orchestrator.model_attempt.cancelled_persist_failed",
                "Activation was cancelled but the Model Attempt cancelled terminal state could not be persisted"
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn record_session_posture_changed(
        &self,
        session_id: &str,
        attempt_id: Option<&str>,
        from: SessionPosture,
        to: SessionPosture,
        trigger: &str,
        reason: &str,
        morph_count: u64,
    ) {
        let context_id = match self.context_id_for_session(session_id) {
            Ok(id) => id,
            Err(error) => {
                tracing::warn!(
                    session_id,
                    %error,
                    event_code = "orchestrator.session_posture.event_persist_failed",
                    "Failed to resolve context_id while recording session posture change"
                );
                return;
            }
        };
        let event_id = match new_random_prefixed_id("posture") {
            Ok(id) => id,
            Err(error) => {
                tracing::warn!(
                    session_id,
                    %error,
                    event_code = "orchestrator.session_posture.event_persist_failed",
                    "Failed to allocate event_id while recording session posture change"
                );
                return;
            }
        };
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("from".to_string(), json!(from.as_str())),
            ("to".to_string(), json!(to.as_str())),
            ("trigger".to_string(), json!(trigger)),
            ("reason".to_string(), json!(reason)),
            ("morph_count".to_string(), json!(morph_count)),
        ];
        if let Some(aid) = attempt_id {
            payload.push(("attempt_id".to_string(), json!(aid)));
            self.append_activation_route(aid, &mut payload);
        }
        if let Err(error) = self
            .bus
            .publish(Event::new(
                event_id,
                "Runtime-Orchestrator".to_string(),
                "runtime_control".to_string(),
                "runtime/session_posture_changed".to_string(),
                payload.into_iter().collect(),
            ))
            .await
        {
            tracing::warn!(
                session_id,
                from = from.as_str(),
                to = to.as_str(),
                trigger,
                %error,
                event_code = "orchestrator.session_posture.event_persist_failed",
                "Failed to publish runtime/session_posture_changed event"
            );
        }
    }
}
