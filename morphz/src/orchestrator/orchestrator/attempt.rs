use super::{outcomes_and_delivery::ModelAttemptRequestShape, *};
use crate::context_economics::FinalBudget;

#[path = "thread_images.rs"]
mod thread_images;
#[path = "tx_completion.rs"]
mod tx_completion;

/// The canonical request already exists before Delta admission. Keep that
/// exact projection (including native tool receipts) for this attempt only.
/// Protocol retries and reasoning summaries live after the replaced User item.
struct DeltaFallback {
    model: String,
    effort: String,
    full_tail: Vec<Message>,
    encoded_len: usize,
    pressure_rescue: bool,
    replay_only_ids: HashSet<String>,
    full_upper_bound: u64,
    delta_upper_bound: u64,
}

impl DeltaFallback {
    /// Explain the rejected physical candidate, not the replacement sent
    /// to the model. Use the same calibration as the admission check.
    fn rejection(
        full: Option<&PromptTokenCount>,
        count: Option<&PromptTokenCount>,
        pressure: &ContextPressure,
        rescue: bool,
    ) -> (Option<FinalBudget>, Option<u64>) {
        let comparable = count
            .cloned()
            .and_then(|m| comparable_delta_measurement(full, m));
        let critical = pressure
            .hard_limit
            .saturating_sub(pressure.maintenance_reserve);
        let reason = match (full, count, comparable.as_ref()) {
            (None, _, _) | (_, None, _) => FinalBudget::MissingCount,
            (_, _, None) => FinalBudget::Incomparable,
            (Some(f), _, Some(d)) if d.tokens >= critical || f.tokens >= critical => {
                FinalBudget::Critical
            }
            (Some(f), _, Some(d)) if rescue && d.tokens > f.tokens => FinalBudget::RescueGrowth,
            _ => FinalBudget::WarningRequired,
        };
        (
            Some(reason),
            comparable.as_ref().or(count).map(|m| m.tokens as u64),
        )
    }

    fn capture(
        policy: &EffectiveModelRequestPolicy,
        messages: &mut Vec<Message>,
        encoded: Vec<Message>,
        pressure_rescue: bool,
        replay_only_ids: HashSet<String>,
        full_upper_bound: u64,
        delta_upper_bound: u64,
    ) -> Self {
        let encoded_len = encoded.len();
        let mut full = std::mem::replace(messages, encoded);
        full.remove(0);
        Self {
            model: policy.model_alias.clone(),
            effort: policy.reasoning_effort.clone(),
            full_tail: full,
            encoded_len,
            pressure_rescue,
            replay_only_ids,
            full_upper_bound,
            delta_upper_bound,
        }
    }

    // An initial rescue can merely postpone the rebase to the next request.
    // Keep its stricter guard even after the late receipt binding.
    fn fits_rescue_budget(
        rescue: bool,
        full: Option<&PromptTokenCount>,
        measured: &PromptTokenCount,
    ) -> bool {
        !rescue || full.is_some_and(|count| measured.tokens <= count.tokens)
    }

    fn full_request(&self, encoded: &[Message]) -> Vec<Message> {
        std::iter::once(&encoded[0])
            .chain(&self.full_tail)
            .chain(&encoded[self.encoded_len..])
            .cloned()
            .collect()
    }

    fn restore(
        self,
        base: &mut Vec<Message>,
        request: &mut Vec<Message>,
        routed_ids: &mut HashSet<String>,
        upper_bound: &mut u64,
    ) {
        // A correction or a post-morph exchange can already follow the User
        // item. Preserve it in both the retry base and the outgoing request.
        // Native media belongs to the replaced request as well. Full already
        // contains it in its original batch, before any retry suffix.
        base.splice(1..self.encoded_len, self.full_tail.iter().cloned());
        request.splice(1..self.encoded_len, self.full_tail);
        routed_ids.retain(|id| !self.replay_only_ids.contains(id));
        if *upper_bound <= self.delta_upper_bound {
            *upper_bound = self.full_upper_bound;
        }
    }
}

impl ToolContinuationEnvelope {
    fn has_persisted_evaluation(&self) -> bool {
        self.structured_deltas
            .get(..self.prompt_cache_persisted_delta_count)
            .is_some_and(|history| {
                history
                    .iter()
                    .any(|d| d.kind == PromptCacheDeltaKind::TurnEntry)
            })
    }
}

#[cfg(test)]
mod delta_fallback_tests {
    use super::*;

    #[test]
    fn delta_first_step_rescue_cannot_increase_the_calibrated_full_request() {
        let count = |tokens| PromptTokenCount {
            tokens,
            model: "fixture".into(),
            accuracy: PromptTokenAccuracy::UsageCalibratedEstimate,
            source: "fixture+durable-usage-anchor".into(),
            base_estimate_tokens: 100,
            calibration_key: None,
            calibration_shape: None,
        };
        let full = count(1000);
        let fits = |patched, tokens| {
            DeltaFallback::fits_rescue_budget(patched, Some(&full), &count(tokens))
        };
        assert!(fits(true, 999));
        assert!(fits(true, 1000));
        assert!(!fits(true, 1001));
        assert!(fits(false, 1001));
        assert!(!DeltaFallback::fits_rescue_budget(true, None, &full));
    }

    #[test]
    fn delta_established_lineage_can_keep_a_smaller_tail_below_the_notice_boundary() {
        let mut segment = ToolContinuationEnvelope::default();
        for kind in [
            PromptCacheDeltaKind::ToolOutput,
            PromptCacheDeltaKind::TurnEntry,
        ] {
            segment.structured_deltas.push(PromptCacheStructuredDelta {
                source_sequence: 1,
                observation_id: "id".into(),
                source_observation_id: None,
                kind,
                covered_assistant_call_id: None,
                text: String::new(),
            });
        }
        let count = |tokens| PromptTokenCount {
            tokens,
            model: "fixture".into(),
            accuracy: PromptTokenAccuracy::UsageCalibratedEstimate,
            source: "fixture+durable-usage-anchor".into(),
            base_estimate_tokens: tokens,
            calibration_key: Some(7),
            calibration_shape: Some(8),
        };
        let pressure = ContextPressure {
            level: "notice".into(),
            estimated_tokens: 194_689,
            token_source: "fixture".into(),
            token_accuracy: "estimate".into(),
            token_scope: "full-work-prompt".into(),
            token_model: Some("fixture".into()),
            soft_limit: 196_608,
            hard_limit: 262_144,
            maintenance_reserve: 32_768,
            active_frames: 0,
            active_observations: 135,
        };
        let full = count(194_689);
        let accepted = |segment: &ToolContinuationEnvelope, tokens| {
            receipt_delta_candidate_measurement(Some(&full), count(tokens), &pressure).is_some_and(
                |m| {
                    DeltaFallback::fits_rescue_budget(
                        !segment.has_persisted_evaluation(),
                        Some(&full),
                        &m,
                    )
                },
            )
        };
        // Initial outputs or the evaluation currently being constructed alone
        // must not be mistaken for a previous accepted step.
        segment.prompt_cache_persisted_delta_count = 1;
        assert!(!accepted(&segment, 196_366));
        segment.prompt_cache_persisted_delta_count = 2;
        assert!(accepted(&segment, 196_366));
        assert!(!accepted(&segment, 196_608));
        assert!(!accepted(&segment, 196_846));
        segment.prompt_cache_persisted_delta_count = 3;
        assert!(!segment.has_persisted_evaluation());
    }

    #[test]
    fn delta_image_retry_restores_one_native_batch_and_preserves_suffix() {
        let msg = |role: &str, content: &str| Message {
            role: role.into(),
            content: content.into(),
            name: None,
            tool_calls: None,
            tool_call_id: None,
        };
        let image = attachment_message(vec![crate::llm::ModelAttachment {
            name: "red.png".into(),
            media_type: "image/png".into(),
            data_base64: "AA==".into(),
        }])
        .unwrap();
        let system = msg("system", "stable");
        let mut base = vec![system.clone(), msg("user", "delta"), image.clone()];
        let correction = msg("user", "correction");
        let mut request = base.clone();
        request.push(correction.clone());
        let mut expected = vec![
            system,
            msg("user", "canonical"),
            msg("assistant", "call"),
            msg("tool", "result"),
            image,
        ];
        let fallback = DeltaFallback {
            model: "fixture".into(),
            effort: "high".into(),
            full_tail: expected[1..].to_vec(),
            encoded_len: base.len(),
            pressure_rescue: false,
            replay_only_ids: HashSet::from(["past".into()]),
            full_upper_bound: 4,
            delta_upper_bound: 6,
        };
        expected.push(correction);
        assert_eq!(fallback.full_request(&request), expected);
        let mut routed = HashSet::from(["now".into(), "past".into()]);
        let mut bound = 6;
        fallback.restore(&mut base, &mut request, &mut routed, &mut bound);
        assert_eq!(request, expected);
        assert_eq!(base, expected[..5]);
        assert_eq!(routed, HashSet::from(["now".into()]));
        assert_eq!(bound, 4);
    }
}

impl Orchestrator {
    async fn project_route_tool_definitions(
        &self,
        tools: &mut [crate::llm::ToolDefinition],
        context_id: &str,
        session_id: &str,
        thread: &crate::memory::ThreadRecord,
        activation_id: &str,
    ) {
        let has_projection = tools.iter().any(|definition| {
            self.registry
                .get(&definition.name)
                .is_some_and(|tool| tool.has_route_definition_projection())
        });
        if !has_projection {
            return;
        }
        let route = crate::tool::ToolExecutionJobContext {
            parent_job_id: format!("tool-projection:{activation_id}"),
            activation_id: activation_id.to_string(),
            thread_id: thread.id.clone(),
            agent_id: thread.agent_id.clone(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: thread.initiating_principal_id.clone(),
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: "tool-projection".to_string(),
        };
        let host_delegation_store = self
            .context_engine
            .session_store()
            .map(|store| (store, self.orchestrator_config.max_delegation_depth));
        crate::host_tools::CURRENT_HOST_DELEGATION_STORE
            .scope(host_delegation_store, async {
                for definition in tools.iter_mut() {
                    let Some(tool) = self.registry.get(&definition.name) else {
                        continue;
                    };
                    if !tool.has_route_definition_projection() {
                        continue;
                    }
                    let original_name = definition.name.clone();
                    tool.project_definition_for_route(&route, definition).await;
                    if definition.name != original_name {
                        definition.name = original_name;
                    }
                }
            })
            .await;
    }

    pub(in crate::orchestrator::orchestrator) fn run_attempt<'a>(
        &'a self,
        session_id: &'a str,
        activation: &'a ThreadActivationRecord,
        fresh_activation: bool,
        schedule_receipt: bool,
        approval_resume_event_id: Option<&'a str>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), DynError>> + Send + 'a>>
    {
        Box::pin(async move {
            let permissions =
                crate::permission::RequestPermissions::resolve(&self.context_engine, activation)
                    .await?;
            let mut refresh_context_snapshot = false;
            loop {
                // Keep the large Evaluation state machine out of this outer
                // retry future's inline layout, including IO/steering and
                // physical-approval recovery on default Tokio worker stacks.
                let attempt = Box::pin(self.run_attempt_inner(
                    session_id,
                    activation,
                    refresh_context_snapshot,
                    fresh_activation,
                    schedule_receipt,
                    approval_resume_event_id,
                ));
                #[cfg(feature = "remote-store")]
                let attempt = crate::memory::remote::observe_attempt(
                    Arc::clone(&self.observability),
                    &activation.root_turn_id,
                    attempt,
                );
                let outcome = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
                    .scope(
                        (session_id.to_string(), permissions.mode),
                        crate::permission::write_roots::REQUEST
                            .scope(permissions.roots.clone(), attempt),
                    )
                    .await;
                match outcome {
                    Err(error)
                        if error
                            .downcast_ref::<RefreshContextAfterConcurrentMaintenance>()
                            .is_some() =>
                    {
                        refresh_context_snapshot = true;
                        continue;
                    }
                    result => return result,
                }
            }
        })
    }

    pub(in crate::orchestrator::orchestrator) async fn yield_to_pending_input(
        &self,
        activation: &ThreadActivationRecord,
        thread_id: &str,
        model_attempt_id: &str,
        public_text: &str,
    ) -> Result<bool, DynError> {
        let Some(store) = self.context_engine.session_store() else {
            return Ok(false);
        };
        let pending = store
            .list_context_thread_signals_for_threads(
                &activation.context_id,
                &[thread_id.to_owned()],
                Some(crate::memory::ThreadSignalStatus::Pending),
            )
            .await?;
        let pending_input_ids = pending
            .iter()
            .filter(|signal| signal.kind == "chat/steering")
            .map(|signal| signal.event_id.clone())
            .collect::<Vec<_>>();
        if pending_input_ids.is_empty() {
            if let Some(supervisor) = &self.objective_supervisor {
                if let Some(target) = supervisor.directed_input_thread(activation).await? {
                    let pending = store
                        .list_context_thread_signals_for_threads(
                            &activation.context_id,
                            std::slice::from_ref(&target.id),
                            Some(crate::memory::ThreadSignalStatus::Pending),
                        )
                        .await?;
                    if pending.iter().any(|signal| {
                        signal.kind == "chat/steering"
                            && signal.thread_generation == target.generation
                    }) {
                        // Close the source Dialogue with a Runtime handoff,
                        // not a fabricated model response or a cancelled Job.
                        // Finalize its Evaluation only after the terminal
                        // receipt is durable, so crash recovery can finish it.
                        Box::pin(self.publish_no_reply_with_attributes(
                            &activation.session_id,
                            &activation.id,
                            None,
                            vec![
                                ("runtime_handoff".into(), json!("directed_objective_input")),
                                ("handoff_thread_id".into(), json!(target.id)),
                            ],
                        ))
                        .await?;
                        // An unsettled Group can defer that terminal receipt.
                        // In that case the owner remains bound and must keep
                        // servicing its existing dependency, not disappear.
                        if store
                            .get_thread_activation(&activation.id)
                            .await?
                            .is_some_and(|current| current.status.is_terminal())
                        {
                            // The pending input belongs to a different root,
                            // so the normal source-Thread completion refill
                            // will not notify it. Reuse its durable Event.
                            self.dispatch_next_pending_thread_signal(&target.root_turn_id)
                                .await?;
                            return Ok(true);
                        }
                        // A same-Thread input may also have won the terminal
                        // commit race. Its existing handoff keeps this Thread
                        // open, but still ends the old model request.
                        return Ok(store
                            .list_context_thread_signals_for_threads(
                                &activation.context_id,
                                &[thread_id.to_owned()],
                                Some(crate::memory::ThreadSignalStatus::Pending),
                            )
                            .await?
                            .iter()
                            .any(|signal| signal.kind == "chat/steering"));
                    }
                }
            }
            return Ok(false);
        }
        // Keep the Event persistence future off the already deep recursive
        // Evaluation/physical-action stack (notably debug/test builds).
        Box::pin(self.publish_steering_draft(
            &activation.session_id,
            &activation.id,
            model_attempt_id,
            public_text,
            &pending_input_ids,
        ))
        .await?;
        if let Some(supervisor) = &self.objective_supervisor {
            supervisor.yield_to_directed_input(&activation.id).await?;
        }
        tracing::info!(%thread_id, activation_id = %activation.id,
            event_code = "orchestrator.input.safe_boundary_yield", "Yielded uncommitted model work to pending directed input");
        Ok(true)
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_steering_draft(
        &self,
        session_id: &str,
        activation_id: &str,
        model_attempt_id: &str,
        public_text: &str,
        pending_input_ids: &[String],
    ) -> Result<(), DynError> {
        if public_text.trim().is_empty() {
            return Ok(());
        }
        // Cross the durable text boundary BEFORE yielding/releasing the
        // Activation. This is a checkpoint, not an assistant_call (whose
        // proposed tools recovery would replay) or a terminal chat/reply.
        // A stable ID makes re-entry safe after persistence but before yield.
        let mut payload = vec![
            (
                "context_id".into(),
                json!(self.context_id_for_session(session_id)?),
            ),
            ("session_id".into(), json!(session_id)),
            ("attempt_id".into(), json!(activation_id)),
            ("model_attempt_id".into(), json!(model_attempt_id)),
            ("text".into(), json!(public_text)),
            ("disposition".into(), json!("steering_draft")),
            ("pending_input_event_ids".into(), json!(pending_input_ids)),
        ];
        self.append_activation_route(activation_id, &mut payload);
        self.bus
            .publish(Event::new(
                format!("steering_draft_{model_attempt_id}"),
                "Agent-Morphz".into(),
                TYPE_AGENT_CALL.into(),
                "chat/progress".into(),
                payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    async fn promote_dialogue_turn_to_execution(
        &self,
        session_store: &dyn SessionStore,
        mut thread: ThreadRecord,
        attempt_id: Option<&str>,
    ) -> Result<ThreadRecord, DynError> {
        if thread.kind == ThreadKind::DialogueTurn {
            match session_store
                .update_thread(
                    &thread.id,
                    thread.revision,
                    Some(ThreadKind::Execution),
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                .await?
            {
                ThreadMutation::Updated(updated) => thread = updated,
                ThreadMutation::Conflict { current } if current.kind == ThreadKind::Execution => {
                    thread = current;
                }
                ThreadMutation::Conflict { current } => {
                    return Err(format!(
                        "physical-execution upgrade for Thread '{}' encountered a concurrency conflict; current kind is '{}'",
                        current.id,
                        current.kind.as_str()
                    )
                    .into());
                }
                ThreadMutation::NotFound => {
                    return Err(format!(
                        "Thread '{}' disappeared during physical-execution promotion",
                        thread.id
                    )
                    .into());
                }
            }
        }
        if thread.kind == ThreadKind::Execution {
            if let Some(attempt_id) = attempt_id {
                if let Some(mut route) = self.activation_routes.get_mut(attempt_id) {
                    route.thread_kind = ThreadKind::Execution.as_str();
                }
            }
        }
        Ok(thread)
    }

    pub(in crate::orchestrator::orchestrator) async fn run_attempt_inner(
        &self,
        session_id: &str,
        activation: &ThreadActivationRecord,
        refresh_context_snapshot: bool,
        fresh_activation: bool,
        schedule_receipt: bool,
        approval_resume_event_id: Option<&str>,
    ) -> Result<(), DynError> {
        let recovery_scan_started = Instant::now();
        let attempt_id = activation.id.clone();
        // Resolve the approval-owned assistant identity first, then fetch the
        // immutable recovery boundary with the existing exact-ID batch query.
        // One bounded Store snapshot replaces separate assistant/final/trigger/
        // root/parent reads without caching authority or weakening recovery.
        let approval_checkpoint = self
            .context_engine
            .session_store()
            .ok_or("Approval recovery requires a persistent SessionStore")?
            .get_thread_activation_approval_wait(&activation.id)
            .await?;
        let assistant_call_event_id = approval_resume_event_id
            .or_else(|| {
                approval_checkpoint
                    .as_ref()
                    .map(|wait| wait.assistant_call_event_id.as_str())
            })
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("call_{}", activation.id));
        let final_response_event_id = format!("call_{}_final", activation.id);
        let parent_call_event_id = activation
            .parent_activation_id
            .as_ref()
            .map(|id| format!("call_{id}"));
        // A root has one Thread. Recover its fenced decision in the same indexed
        // lookup as its physical calls. No scan of neighbouring Session events.
        let key = crate::memory::stable_thread_id(&activation.root_turn_id);
        let initial_id = format!("posture_start_{key}_{}", activation.generation);
        let upgrade_id = format!("posture_work_{key}_{}", activation.generation);
        // Recover already committed decisions from older Runtimes. New roots
        // can upgrade in place, but never downgrade before they finish.
        let settle_id = format!("posture_maintenance_{key}_{}", activation.generation);
        let mut boundary_ids = vec![
            initial_id.as_str(),
            settle_id.as_str(),
            upgrade_id.as_str(),
            assistant_call_event_id.as_str(),
            final_response_event_id.as_str(),
            activation.trigger_event_id.as_str(),
            activation.root_turn_id.as_str(),
        ];
        if let Some(id) = parent_call_event_id.as_deref() {
            boundary_ids.push(id);
        }
        let boundary = self
            .context_engine
            .find_events_by_ids(&activation.context_id, &boundary_ids)
            .await?;
        let mut persisted_assistant_call = boundary.get(&assistant_call_event_id).cloned();
        let persisted_final_response = boundary.get(&final_response_event_id).cloned();
        // After a retry or takeover a work call is named for its physical
        // request. Recover the exact accepted call, never a Session neighbour.
        if persisted_assistant_call.is_none()
            && persisted_final_response.is_none()
            && activation.context_snapshot_version.is_some()
            && assistant_call_event_id == format!("call_{}", activation.id)
        {
            persisted_assistant_call = self
                .store
                .query(QueryFilter {
                    activation_id: Some(activation.id.clone()),
                    context_id: Some(activation.context_id.clone()),
                    session_id: Some(activation.session_id.clone()),
                    topic: Some("chat/assistant_call".into()),
                    latest_k: Some(1),
                    ..Default::default()
                })
                .await?
                .pop();
        }
        let trigger_event = boundary.get(&activation.trigger_event_id).cloned();
        // Preserve this Activation's own recovery boundary before resolving a
        // parent assistant plan for continuation semantics. Recovery used to
        // perform the same two point reads again inside
        // `resume_persisted_activation`, adding authority-free remote RTTs.
        let persisted_current_boundary = persisted_final_response
            .clone()
            .or_else(|| persisted_assistant_call.clone());
        let root_event = boundary.get(&activation.root_turn_id).cloned();
        if persisted_assistant_call.is_none() {
            persisted_assistant_call = parent_call_event_id
                .as_ref()
                .and_then(|id| boundary.get(id))
                .cloned();
        }
        // A durable continuation does not always retain the originating
        // Activation as its direct parent. Action Group settlement is the
        // canonical example: the barrier Event owns the next Signal, while
        // the Group remains the authority that links it to the assistant plan
        // which selected the physical tools. Resolve that exact durable link
        // before falling back to routing hints carried by the trigger Event.
        if persisted_assistant_call.is_none() {
            if let Some(trigger) = trigger_event.as_ref() {
                if let Some(group_id) = trigger
                    .payload
                    .get("action_group_id")
                    .and_then(serde_json::Value::as_str)
                {
                    if let Some(group_store) = self.action_groups.as_ref() {
                        if let Some(group) = group_store.get_action_group(group_id).await? {
                            persisted_assistant_call = self
                                .context_engine
                                .find_event(&activation.context_id, &group.assistant_call_event_id)
                                .await?;
                        }
                    }
                }
                if persisted_assistant_call.is_none() {
                    if let Some(call_event_id) = trigger
                        .payload
                        .get("assistant_call_event_id")
                        .and_then(serde_json::Value::as_str)
                    {
                        persisted_assistant_call = self
                            .context_engine
                            .find_event(&activation.context_id, call_event_id)
                            .await?;
                    }
                }
                if persisted_assistant_call.is_none() {
                    if let Some(origin_attempt_id) = trigger
                        .payload
                        .get("model_attempt_id")
                        .or_else(|| trigger.payload.get("activation_id"))
                        .or_else(|| trigger.payload.get("attempt_id"))
                        .and_then(serde_json::Value::as_str)
                    {
                        persisted_assistant_call = self
                            .context_engine
                            .find_event(
                                &activation.context_id,
                                &format!("call_{origin_attempt_id}"),
                            )
                            .await?;
                    }
                }
            }
        }
        let persisted_physical_plan = persisted_assistant_call
            .as_ref()
            .is_some_and(event_contains_physical_tool_plan);
        let persisted_terminal = persisted_final_response
            .as_ref()
            .or(persisted_assistant_call.as_ref())
            .is_some_and(|event| {
                event
                    .payload
                    .get("terminal_outcome")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false)
            });
        let root_dispatch_mode = root_event.as_ref().and_then(|event| {
            event
                .payload
                .get("dispatch_mode")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned)
        });
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&activation.context_id),
            Some(session_id),
            "scheduler.recovery_scan",
            recovery_scan_started.elapsed(),
            "ok",
            None,
        );
        let parallel_dialogue = root_dispatch_mode.as_deref() == Some("parallel");
        let dialogue_gate = self.dialogue_thread_gate(session_id);
        let dialogue_gate_started = Instant::now();
        let dialogue_bound = if parallel_dialogue {
            false
        } else if matches!(
            activation.trigger_kind.as_str(),
            "chat/user_message" | "chat/dialogue_retry"
        ) && !persisted_physical_plan
        {
            dialogue_gate.acquire(&activation.root_turn_id).await;
            true
        } else {
            dialogue_gate.owns(&activation.root_turn_id).await
        };
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&activation.context_id),
            Some(session_id),
            "scheduler.dialogue_gate",
            dialogue_gate_started.elapsed(),
            "ok",
            None,
        );
        let mut dialogue_lease = dialogue_bound.then(|| {
            DialogueThreadLease::new(Arc::clone(&dialogue_gate), activation.root_turn_id.clone())
        });
        let activation_policy_started = Instant::now();
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread requires a persistent SessionStore")?;
        let (thread_record, session_record) = tokio::try_join!(
            session_store.get_thread_by_root(&activation.root_turn_id),
            session_store.get_session(session_id),
        )?;
        let mut thread = thread_record.ok_or_else(|| {
            format!(
                "Root Turn '{}' is missing its Thread",
                activation.root_turn_id
            )
        })?;
        let session_record =
            session_record.ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
        let initial_objective_closure_review = activation.trigger_event_id
            == activation.root_turn_id
            && root_event.as_ref().is_some_and(|event| {
                event
                    .payload
                    .get("objective_phase")
                    .and_then(serde_json::Value::as_str)
                    == Some("closure-review")
            });
        // A physical assistant plan is the durable boundary at which the
        // current DialogueTurn becomes an Execution Thread. Gate ownership is
        // intentionally irrelevant: Context-maintenance continuations remain
        // DialogueTurns even if another durable turn is queued.
        if thread.kind == ThreadKind::DialogueTurn && persisted_physical_plan {
            thread = self
                .promote_dialogue_turn_to_execution(session_store.as_ref(), thread, None)
                .await?;
        }
        let thread_kind = thread.kind.as_str();
        let response_annotations = thread.response_annotations;
        let trigger_model_alias = trigger_event
            .as_ref()
            .and_then(|event| {
                event
                    .payload
                    .get("model_alias")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                    .map(ToOwned::to_owned)
            })
            .or_else(|| {
                thread
                    .model_alias
                    .clone()
                    .filter(|model| !model.trim().is_empty())
            });
        let trigger_reasoning_effort = trigger_event
            .as_ref()
            .and_then(|event| {
                event
                    .payload
                    .get("reasoning_effort")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|effort| !effort.is_empty())
                    .map(ToOwned::to_owned)
            })
            .or_else(|| thread.reasoning_effort.clone());
        // Empty legacy/default Session selections mean "inherit", not an
        // explicit empty model route. Unlabelled direct Clients still own a
        // valid fixed route and must reach the fallback below.
        let session_model_alias = session_record
            .model_alias
            .clone()
            .filter(|model| !model.trim().is_empty());
        let desired_model_alias = activation
            .model_alias
            .clone()
            .filter(|model| !model.trim().is_empty())
            .or_else(|| trigger_model_alias.clone())
            .or(session_model_alias)
            .or_else(|| self.client.model().filter(|model| !model.trim().is_empty()))
            // A third-party direct Client may intentionally expose no
            // operator-facing model alias. Its Client instance is already a
            // fixed physical route, so freeze the stable internal route name
            // instead of preventing the Evaluation from ever reaching it.
            .unwrap_or_else(|| "direct".to_string());
        let desired_reasoning_effort = activation
            .reasoning_effort
            .clone()
            .or_else(|| trigger_reasoning_effort.clone())
            .or_else(|| session_record.reasoning_effort.clone())
            .or_else(|| {
                self.client
                    .reasoning_effort()
                    .map(|effort| effort.as_str().to_string())
            })
            .unwrap_or_else(|| "provider_default".to_string());
        let bound_activation = session_store
            .bind_thread_activation_request_policy(
                &activation.id,
                &desired_model_alias,
                &desired_reasoning_effort,
            )
            .await?
            .ok_or_else(|| {
                format!(
                    "Thread Activation '{}' disappeared while binding its request policy",
                    activation.id
                )
            })?;
        let activation_model_alias = bound_activation.model_alias.clone().ok_or_else(|| {
            format!(
                "Thread Activation '{}' failed to persist its model binding",
                activation.id
            )
        })?;
        let activation_reasoning_effort =
            bound_activation.reasoning_effort.clone().ok_or_else(|| {
                format!(
                    "Thread Activation '{}' failed to persist its reasoning policy",
                    activation.id
                )
            })?;
        let delivery_thread_ids = if thread_kind == "delivery" {
            trigger_event
                .as_ref()
                .and_then(|event| {
                    event
                        .payload
                        .get("completed_thread_ids")
                        .and_then(serde_json::Value::as_array)
                        .map(|ids| {
                            ids.iter()
                                .filter_map(serde_json::Value::as_str)
                                .map(ToOwned::to_owned)
                                .collect::<Vec<_>>()
                        })
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut return_binding = crate::session_io::response::ReturnBinding::new(
            &thread.id,
            thread.generation,
            &activation.id,
            !thread.response_annotations.is_off(),
        )
        .with_formats(
            &root_event
                .as_ref()
                .and_then(|event| event.payload.get("session_io"))
                .and_then(|io| io.get("binding"))
                .and_then(|binding| binding.get("accept_formats"))
                .and_then(|formats| {
                    serde_json::from_value::<Vec<crate::session_io::FormatBinding>>(formats.clone())
                        .ok()
                })
                .unwrap_or_default(),
        );
        let mut input_context_source = root_event.clone();
        if thread.executor_kind == "plan_infer" {
            // Infer's declared business decoder, not the root Chat format,
            // owns this child return. Its built-in data/source carrier follows.
            return_binding.caller = None;
            let root = root_event.as_ref().ok_or("infer has no actual request")?;
            let plan_id = root
                .payload
                .get("plan_execution_id")
                .and_then(serde_json::Value::as_str)
                .ok_or("infer request has no parent Plan binding")?;
            let plan = self
                .plan_store
                .as_ref()
                .ok_or("infer requires PlanStore")?
                .get_plan_execution(plan_id)
                .await?
                .ok_or("infer parent Plan disappeared")?;
            if plan.context_id != activation.context_id || plan.session_id != session_id {
                return Err("infer caller format has a foreign Plan route".into());
            }
            // A Plan-owned infer has its own internal root. Follow its exact
            // persisted parent Thread to the actual caller input, not the
            // most recent message in the Session.
            let mut parent_id = plan.thread_id.clone();
            for depth in 0..crate::sexpr_eval::MAX_PROGRAM_DEPTH {
                let parent = session_store
                    .get_thread(&parent_id)
                    .await?
                    .filter(|parent| {
                        parent.context_id == plan.context_id && parent.session_id == plan.session_id
                    })
                    .ok_or("infer input context has a missing or foreign parent Thread")?;
                if parent.executor_kind != "plan_infer" {
                    input_context_source = self
                        .context_engine
                        .find_event(&plan.context_id, &parent.root_turn_id)
                        .await?;
                    break;
                }
                if depth + 1 == crate::sexpr_eval::MAX_PROGRAM_DEPTH {
                    return Err(
                        "infer input context ancestry exceeds the Plan nesting limit".into(),
                    );
                }
                parent_id = parent
                    .supervision
                    .parent_thread_id
                    .ok_or("infer input context has no owning Thread")?;
            }
            let machine: crate::sexpr_eval::PlanMachine = serde_json::from_value(plan.state_json)?;
            let Some(crate::sexpr_eval::PlanEffect::Infer {
                sequence, result, ..
            }) = machine.pending_effect()
            else {
                return Err("infer caller has no pending typed value".into());
            };
            if Some(*sequence)
                != root
                    .payload
                    .get("plan_effect_sequence")
                    .and_then(serde_json::Value::as_u64)
            {
                return Err("infer caller format belongs to another effect".into());
            }
            if let crate::sexpr_eval::InferResultKind::Json {
                ty, definitions, ..
            } = result
            {
                return_binding.body_value_schema = Some(
                    crate::yao::json::json_schema(ty, definitions).map_err(|error| {
                        format!("invalid admitted infer generation schema: {error}")
                    })?,
                );
            }
            if !matches!(
                result,
                crate::sexpr_eval::InferResultKind::Yao {
                    ty: crate::yao::Type::Program { .. },
                    ..
                }
            ) {
                // The model supplies a native business value. Runtime performs
                // the deterministic JSON transport encoding for the existing
                // Yao decoder, including String quoting and null/Bool values.
                return_binding.format = crate::session_io::OutputFormat {
                    id: "morphz.data".into(),
                    version: "1".into(),
                    encoding: "json".into(),
                    schema_hash: None,
                    contract_hash: None,
                };
            } else {
                return_binding.format.encoding = "utf8".into();
            }
        }
        let selected_input = input_context_source
            .filter(|event| {
                event
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    == Some(session_id)
            })
            .map(|event| {
                let frame_selection = event
                    .payload
                    .get("session_io")
                    .and_then(|io| io.pointer("/request/activation/input_context"))
                    .filter(|value| !value.is_null())
                    .cloned();
                let Some(value) = frame_selection else {
                    return Ok::<_, serde_json::Error>(None);
                };
                let scope: crate::session_io::InputContext = serde_json::from_value(value)?;
                let mut events = vec![event];
                for attached in [root_event.as_ref(), trigger_event.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    if !events.iter().any(|item| item.id == attached.id) {
                        events.push(attached.clone());
                    }
                }
                Ok(Some(SelectedInputContext {
                    frame_ids: scope.frame_ids,
                    events,
                }))
            })
            .transpose()?
            .flatten();
        // A recovered/continuing Execution must keep its frozen carrier,
        // including historical native output. Only an actually new return
        // boundary adopts native v3. IDs/eligible observations remain Runtime-owned
        // and are refreshed for the current Evaluation, not copied from prose.
        let mut tx_return = None;
        if let Some(source) = persisted_assistant_call.as_ref().filter(|source| {
            source
                .payload
                .get("thread_id")
                .and_then(serde_json::Value::as_str)
                == Some(thread.id.as_str())
                && source
                    .payload
                    .get("thread_generation")
                    .and_then(serde_json::Value::as_u64)
                    == Some(thread.generation)
        }) {
            if let Some(value) = source.payload.get(response_annotations::BUNDLE_PAYLOAD_KEY) {
                let bundle: PersistedAnnotations = serde_json::from_value(value.clone())?;
                if bundle.scope
                    != (ExecutionScope {
                        execution_id: thread.id.clone(),
                        generation: thread.generation,
                    })
                    || bundle.protocol != thread.response_annotations
                    || crate::memory::response_annotations_from_payload(&source.payload)?
                        != bundle.protocol
                {
                    return Err(
                        "Frozen Session IO source differs from its Execution scope or mode".into(),
                    );
                }
                if let Some(receipt) = trigger_event.as_ref() {
                    tx_return = tx_completion::pending_return(
                        activation, &thread, source, receipt, &bundle,
                    );
                }
                if let Some(frozen) = bundle.return_binding {
                    if frozen.annotations_enabled != !thread.response_annotations.is_off() {
                        return Err(
                            "Frozen Session IO annotation choice differs from its Execution".into(),
                        );
                    }
                    return_binding.format = frozen.format;
                    return_binding.caller = frozen.caller;
                    return_binding.body_value_schema = frozen.body_value_schema;
                    return_binding.output = frozen.output;
                    return_binding.carrier = frozen.carrier;
                }
            }
        } else {
            return_binding = return_binding.with_native_output();
        }
        let initial_posture = root_event
            .as_ref()
            .and_then(|e| e.payload.get("initial_posture"))
            .map(|v| serde_json::from_value::<crate::session_io::InitialPosture>(v.clone()))
            .transpose()?;
        let root_work_reason =
            work_contract_reason(&return_binding, root_event.as_ref()).or_else(|| {
                trigger_event
                    .as_ref()
                    .filter(|e| e.topic == "chat/user_message")
                    .and_then(|e| work_contract_reason(&return_binding, Some(e)))
            });
        let heat_key = posture_scope(&thread, root_event.as_ref());
        let accepted_sequence = root_event
            .as_ref()
            .and_then(|e| e.sequence)
            .unwrap_or(activation.trigger_sequence);
        let restored = boundary
            .get(&upgrade_id)
            .or_else(|| boundary.get(&settle_id))
            .or_else(|| boundary.get(&initial_id))
            .filter(|e| {
                e.topic == "runtime/turn_posture"
                    && e.payload.get("thread_id").and_then(|v| v.as_str())
                        == Some(thread.id.as_str())
                    && e.payload.get("thread_generation").and_then(|v| v.as_u64())
                        == Some(activation.generation)
            })
            .and_then(|e| match e.payload.get("posture")?.as_str()? {
                "work" => Some(SessionPosture::Work),
                "chat" => Some(SessionPosture::Chat),
                _ => None,
            });
        self.activation_routes.insert(
            attempt_id.clone(),
            ActivationRoute {
                return_binding,
                native_calls_allowed: false,
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                response_annotations: thread.response_annotations,
                activation_id: activation.id.clone(),
                root_turn_id: activation.root_turn_id.clone(),
                trigger_event_id: activation.trigger_event_id.clone(),
                trigger_sequence: activation.trigger_sequence,
                initiating_principal_id: activation.initiating_principal_id.clone(),
                context_snapshot_version: activation.context_snapshot_version,
                model_alias: activation_model_alias.clone(),
                explicit_model_alias: trigger_model_alias,
                explicit_reasoning_effort: trigger_reasoning_effort,
                reasoning_effort: activation_reasoning_effort,
                context_token_budget: None,
                thread_kind,
                internal_child_handoff: thread.executor_kind == "plan_infer",
                returns_to_parent: thread.supervision.supervisor_kind.returns_to_parent(),
                inference_source: if thread.executor_kind == "plan_infer" {
                    root_event.as_ref().and_then(|root| {
                        Some(json!({
                            "plan_execution_id": root.payload.get("plan_execution_id")?.as_str()?,
                            "effect_sequence": root.payload.get("plan_effect_sequence")?.as_u64()?,
                            "result_kind": root.payload.get("result_kind"),
                        }))
                    })
                } else {
                    None
                },
                delivery_thread_ids,
            },
        );
        let recovering_completion_intent = if let (Some(supervisor), Some(binding)) = (
            self.objective_supervisor.as_ref(),
            self.objective_evaluations
                .get_for_activation(&activation.id),
        ) {
            supervisor
                .get(&binding.objective_id)
                .await?
                .and_then(|objective| objective.completion_intent)
                .is_some_and(|intent| {
                    intent.activation_id == activation.id
                        && intent.evaluation_id == binding.evaluation_id
                })
        } else {
            false
        };
        // Recovery includes the same physical executor as normal work, plus
        // optional annotation validation. Keep that state machine off this
        // already large Evaluation future even when the protocol is Off.
        if (!recovering_completion_intent || persisted_final_response.is_some())
            && Box::pin(self.resume_persisted_activation(
                session_id,
                activation,
                &thread,
                persisted_current_boundary.as_ref(),
            ))
            .await?
        {
            if let Some(lease) = dialogue_lease.as_mut() {
                if persisted_terminal {
                    lease.release();
                } else {
                    lease.retain_for_continuation();
                }
            }
            return Ok(());
        }
        // A recovered physical Job must not traverse the fresh-model poll
        // frame. Keep the preparation, model/protocol loop, and physical tool
        // execution in sequential heap-boxed phases so each large debug poll
        // frame is dropped before the next begins. This remains inline on the
        // same task with identical leases, ordering, and error propagation.
        let model_directive_and_phase = Box::pin(async {
        if thread_kind == "delivery" && !self.delivery_snapshot_is_current(session_id,&attempt_id).await?
        {
            tracing::info!(
                session_id,
                activation_id = %activation.id,
                event_code = "orchestrator.completion_inbox.already_drained",
                "Completion Inbox was drained by a concurrent Delivery Thread; skipping duplicate model evaluation"
            );
            self.finish_stale_delivery(session_id, &attempt_id).await?;
            return Ok(None);
        }
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&activation.context_id),
            Some(session_id),
            "scheduler.activation_policy",
            activation_policy_started.elapsed(),
            "ok",
            None,
        );
        let context_id = activation.context_id.clone();
        let maintenance_epoch = self.context_maintenance_gates.get(&context_id)
            .map_or(0, |gate| gate.completed_epoch.load(Ordering::Acquire));
        // Tool protocol state is activation-local, not a second Context. Read
        // the latest Mind first, then build only the one-shot Provider envelope
        // for the tool batch that triggered this Activation. Earlier settled
        // outputs remain ordinary observations and are never replayed here.
        let mut context = self
            .build_activation_context(
                &context_id,
                &bound_activation,
                &HashSet::new(),
                Some(&activation_model_alias),
                selected_input.as_ref(),
            )
            .await?;
        let continuation_started = Instant::now();
        if let Some(mut route) = self.activation_routes.get_mut(&attempt_id) {
            route.context_token_budget = Some(context.token_budget_policy.clone());
        }
        // Preserve the full current Observation projection for the optional
        // ContextDelta encoder before the ordinary one-shot continuation path
        // excludes the same outputs from the canonical Context message.
        let delta_requested = self.client
            .prefers_structured_delta_cache_transport(Some(&activation_model_alias));
        let mut prompt_cache_context_observations = if delta_requested {
            context.observations.clone()
        } else {
            Vec::new()
        };
        // Ingress still grants no pixels. Only a successful explicit read
        // supplies reusable evidence, via its immutable tool output.
        let continuation = if fresh_activation && activation.trigger_kind != "chat/steering" {
            ToolContinuationEnvelope::default()
        } else {
            self.tool_continuation_for_trigger(
                &bound_activation,
                &context,
                trigger_event.as_ref(),
                &prompt_cache_context_observations,
                response_annotations,
            )
            .await?
        };
        let continuation_messages = continuation.messages.clone();
        let fresh_image_hashes = thread_images::fresh_hashes(&context, &continuation.media);
        let repeated_reads = thread_images::repeated_reads(&context);
        if !continuation.delivered_output_ids.is_empty() {
            let canonical = self
                .build_activation_context(
                    &context_id,
                    &bound_activation,
                    &continuation.delivered_output_ids,
                    Some(&activation_model_alias),
                    selected_input.as_ref(),
                )
                .await?;
            // The native results are no longer in the Inbox. Budgeting that
            // smaller Inbox can keep a shared Session that the preliminary
            // view had demoted. Validate Delta against the actual projection.
            if delta_requested
                && context.session_working_set.full_session_ids
                    != canonical.session_working_set.full_session_ids
            {
                align_continuation_sources(
                    &mut prompt_cache_context_observations,
                    &canonical.observations,
                    &canonical.active_session_id,
                    &canonical.state.retired,
                    &continuation.delivered_output_ids,
                );
            }
            context = canonical;
        }
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&context_id),
            Some(session_id),
            "request.continuation_load",
            continuation_started.elapsed(),
            "ok",
            None,
        );
        let activation_snapshot_started = Instant::now();
        if refresh_context_snapshot {
            self.rebind_activation_context_snapshot_after_maintenance(
                activation,
                context.state.version,
            )
            .await?;
        } else {
            self.record_activation_context_snapshot(activation, context.state.version)
                .await?;
        }
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&context_id),
            Some(session_id),
            "request.activation_snapshot",
            activation_snapshot_started.elapsed(),
            "ok",
            None,
        );
        if let Some(mut route) = self.activation_routes.get_mut(&attempt_id) {
            route.context_snapshot_version = Some(context.state.version);
        }
        let request_policy_started = Instant::now();
        let (context_tx_receipt, harness_activation, loaded_safety_refusal_recovery_state) = tokio::try_join!(
            self.context_tx_receipt(&context),
            self.harness_mount_for_activation(&context_id, activation),
            self.load_safety_refusal_recovery_state(&context_id, session_id),
        )?;
        let objective_control_available = self
            .objective_evaluations
            .get_for_activation(&activation.id)
            .is_some_and(|active| {
                context.objectives.iter().any(|objective| {
                    objective.id == active.objective_id
                        && objective.coordinator_session_id == session_id
                        && objective.status == crate::memory::ObjectiveStatus::Active
                })
            });
        let objective_amend_available = !objective_control_available
            && thread.kind == ThreadKind::DialogueTurn
            && activation.trigger_kind == "chat/user_message";
        let harness_context = harness_activation
            .as_ref()
            .map(|(_, _, rendered)| rendered.clone());
        let harness_function_sources = harness_activation
            .as_ref()
            .map(|(_, harness, _)| Arc::new(harness.function_sources()))
            .filter(|functions| !functions.is_empty());
        let harness_type_sources = harness_activation
            .as_ref()
            .map(|(_, harness, _)| Arc::new(harness.type_sources()))
            .filter(|types| !types.is_empty());
        let harness_entry_program = harness_activation
            .as_ref()
            .and_then(|(_, harness, _)| harness.entry_program())
            .map(|source| {
                validate_harness_entry_program(
                    &source,
                    harness_function_sources
                        .as_deref()
                        .map(Vec::as_slice)
                        .unwrap_or_default(),
                    self.registry.as_ref(),
                    &self.orchestrator_config.eval_callable_tools,
                    &self.tool_definitions,
                )
                .map(|program| (source, program))
                .map_err(|error| -> DynError {
                    format!("Bound Harness entry program failed complete validation: {error}")
                        .into()
                })
            })
            .transpose()?;
        let model_harness_tool_scope = harness_relay_tool_scope(
            harness_entry_program
                .as_ref()
                .map(|(_, program)| program.owner()),
            &thread.executor_kind,
            self.objective_evaluations
                .get_for_activation(&activation.id)
                .is_some(),
            model_harness_tool_scope(
                harness_entry_program
                    .as_ref()
                    .map(|(_, program)| (program.owner(), program.declared_tools())),
            ),
        );
        let plan_infer_tools = if thread.executor_kind == "plan_infer" {
            let request = self
                .context_engine
                .find_event(&context_id, &activation.root_turn_id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Plan infer Thread '{}' is missing root request Event '{}'",
                        thread.id, activation.root_turn_id
                    )
                })?;
            plan_infer_tool_scope(&request).map_err(|error| -> DynError { error.into() })?
        } else {
            None
        };
        let mut safety_refusal_recovery_limit = None;
        let mut safety_refusal_recovery_canary = None;
        let mut safety_refusal_recovery_active = false;
        if let Some(state) = loaded_safety_refusal_recovery_state {
            if state.model_alias != activation_model_alias {
                tracing::debug!(
                    context_id = %context_id,
                    session_id,
                    activation_id = %activation.id,
                    recovery_model_alias = %state.model_alias,
                    activation_model_alias = %activation_model_alias,
                    event_code = "orchestrator.safety_refusal.recovery_model_mismatch",
                    "Ignoring a safety-refusal recovery projection for a different logical model"
                );
            } else {
                let current_fingerprint =
                    observation_prefix_fingerprint(&context, state.failure_max_sequence);
                if current_fingerprint == state.failure_prefix_fingerprint {
                    let (total, visible) = self
                        .context_engine
                        .apply_safety_refusal_recovery_projection(
                            &mut context,
                            state.observation_limit,
                            CRITICAL_MAINTENANCE_PREVIEW_CHARS,
                        );
                    safety_refusal_recovery_limit = Some(state.observation_limit);
                    safety_refusal_recovery_active = true;
                    tracing::info!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        total_active_observations = total,
                        projected_observations = visible,
                        projection_limit = state.observation_limit,
                        event_code = "orchestrator.safety_refusal.recovery_projection_restored",
                        "Restored the durable safety-refusal recovery projection because the known failing historical evidence prefix is unchanged"
                    );
                } else {
                    safety_refusal_recovery_canary = Some(state);
                    tracing::info!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        event_code = "orchestrator.safety_refusal.full_projection_canary",
                        "Historical evidence changed after safety-refusal recovery; submitting one full-Context canary before clearing the durable projection"
                    );
                }
            }
        }
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&context_id),
            Some(session_id),
            "request.runtime_policy_load",
            request_policy_started.elapsed(),
            "ok",
            None,
        );
        let prompt_prepare_started = Instant::now();
        let (prompt_mode, _) = configured_system_prompt()?;
        let custom_rule = context
            .custom
            .as_ref()
            .map(|custom| crate::context::system_rule_for_compiler(&custom.compiler_hash))
            .transpose()?;
        let mut return_binding = self.activation_route(&attempt_id)
            .ok_or("Session IO return requires its actual Evaluation route")?.return_binding;
        if return_binding.annotations_enabled {
            for observation in context.observations.iter().filter(|observation|observation.kind==TYPE_TOOL_OUTPUT) {
                if let Some(event)=self.context_engine.find_event(&context_id,&observation.id).await? {
                    if event.payload.get("thread_id").and_then(serde_json::Value::as_str)==Some(thread.id.as_str())
                        && event.payload.get("thread_generation").and_then(serde_json::Value::as_u64)==Some(thread.generation)
                        && event.payload.get("session_id").and_then(serde_json::Value::as_str)==Some(session_id)
                        && !crate::session_io::response::is_annotations_event(&event) {
                        return_binding.annotation_observation_refs.push(observation.reference.clone());
                    }
                }
            }
            return_binding.annotation_observation_refs.sort();return_binding.annotation_observation_refs.dedup();
            if let Some(mut route)=self.activation_routes.get_mut(&attempt_id){route.return_binding=return_binding.clone();}
        }
        let context_message_prefix = "The Runtime provides the current Context Encoding below. It is not an ordinary user message. Execute the final evaluate entry and decide from protocol, inbox, and the current state that follows.";

        // Build the stable tool contract for this Evaluation route before assembling the Context
        // overlay so conditional protocol cards (such as yao::LANGUAGE_CARD when `eval` is absent)
        // stay consistent with offered capabilities.
        let mut stable_work_tools = self.tool_definitions.clone();
        crate::model_selection::project_model_choices(
            &mut stable_work_tools, &self.context_engine.agent_allowed_evaluation_models(), &activation_model_alias,
        );
        retain_context_bound_capability_tools(&mut stable_work_tools, &context.capability_bindings);
        if thread_kind == "delivery" {
            stable_work_tools.retain(|tool| tool.name == "deliver_message");
        }
        restrict_tools_to_scope(&mut stable_work_tools, plan_infer_tools.as_ref());
        restrict_tools_to_scope(&mut stable_work_tools, model_harness_tool_scope.as_ref());
        let tool_guide = self.context_engine.tool_guidance.get();
        if tool_guide.is_none_or(|g| g.has(crate::user_input::TOOL_NAME))
            && thread.executor_kind == "self" && thread_kind != "delivery"
            && thread.initiating_principal_id.is_some() && plan_infer_tools.is_none()
            && model_harness_tool_scope.as_ref().is_none_or(|scope| scope.contains(crate::user_input::TOOL_NAME)) {
            // Preserve the sorted work prefix and the existing no_reply tail
            // across physical requests; question availability is route-stable.
            let index = stable_work_tools.partition_point(|tool|
                tool.name.as_str() < crate::user_input::TOOL_NAME);
            stable_work_tools.insert(index, crate::user_input::definition());
        }
        if thread.executor_kind != "plan_infer" {
            stable_work_tools.push(no_reply_tool_definition());
        }
        if let Some(guide) = tool_guide {
            guide.project_definitions(&mut stable_work_tools);
        }
        let native_return_mode = return_binding.is_native();
        if native_return_mode {
            // Pure infer's actual requires scope excludes every action,
            // including independent publication. No text heuristic is used.
            if let Some(scope) = plan_infer_tools.as_ref() {
                stable_work_tools.retain(|tool| scope.contains(&tool.name));
            }
        }
        // The original definitions remain authoritative for execution and Yao.
        // Keep the same Work view across all physical fallbacks of this route.
        let projection_models = self.client.tool_projection_models(&activation_model_alias);
        let mut projected = false;
        let mut desktop_discovery = false;
        // Check the effective request, after Harness and plan restrictions.
        // A thread without exec must keep any separately granted read-only view.
        if stable_work_tools.iter().any(|tool| tool.name == "exec") {
            stable_work_tools.retain(|tool| {
                !self.registry.get(&tool.name).is_some_and(|registered| {
                    registered.redundant_with_exec(session_id, thread.initiating_principal_id.as_deref())
                })
            });
        }
        for tool in &mut stable_work_tools {
            if let Some(view) = self.registry.get(&tool.name).and_then(|t| t.model_projection(&projection_models)) {
                if tool.name != view.name {
                    return Err(Box::<dyn std::error::Error + Send + Sync>::from(
                        "Tool projection changed its identity",
                    ));
                }
                desktop_discovery |= tool.name == "host_morphz";
                *tool = view;
                projected = true;
            }
        }
        if desktop_discovery && native_return_mode && plan_infer_tools.is_none()
            && model_harness_tool_scope.is_none()
            && self.registry.get(crate::orchestrator::platform_tools::LOOKUP).is_none()
        {
            crate::orchestrator::platform_tools::project(&mut stable_work_tools);
        }
        crate::orchestrator::edit_barrier::project(&mut stable_work_tools);
        if native_return_mode {
            stable_work_tools = crate::session_io::native::model_tools(&stable_work_tools)?;
        }
        self.context_engine.project_target_directory(&mut context, &stable_work_tools);
        let mut stable_chat_tools = build_chat_tools(&self.tool_definitions, native_return_mode)?;
        // Only this scheduler-owned return lane can settle a transaction
        // receipt. Typed infer, objectives and delivery have their own finish
        // protocols. Keep the schema stable across pressure and cooldown.
        let can_return_on_commit = native_return_mode && thread.executor_kind == "self"
            && thread.kind != ThreadKind::Delivery
            && !objective_control_available && !recovering_completion_intent
            && !initial_objective_closure_review
            && harness_activation.is_none()
            && return_binding.format.id == "morphz.chat";
        if can_return_on_commit {
            crate::session_io::native::offer_tx_completion(&mut stable_work_tools)?;
            crate::session_io::native::offer_tx_completion(&mut stable_chat_tools)?;
        }
        // A pure dialogue may retire observations and then need more calls.
        // On successful completion compare the next root with the version at
        // entry, so the cleanup is not lost when its receipt wakes this root.
        // Real work resets the dialogue streak using the current version.
        let dialogue_version = delta_requested.then(|| {
            let start = boundary.get(&initial_id).filter(|event| {
                restored == Some(SessionPosture::Work)
                    && !boundary.contains_key(&upgrade_id)
                    && event.payload["reason"] == "cached_work"
                    && event.payload["context_id"] == context_id
            });
            start.and_then(|e| e.payload["context_snapshot_version"].as_u64())
                .filter(|v| *v <= context.state.version)
                .unwrap_or(context.state.version)
        });
        if delta_requested && self.orchestrator_config.session_posture.enabled
            && restored.is_none() && initial_posture.is_none() && root_work_reason.is_none()
            && thread.executor_kind == "self" && thread.kind == ThreadKind::DialogueTurn
            && activation.trigger_kind == "chat/user_message"
        {
            if let Some(root) = root_event.as_ref() {
                self.restore_work_hint(&heat_key, &thread, root, &context, accepted_sequence).await;
            }
        }
        let (active_posture, posture_reason) = self.determine_initial_posture(
            &heat_key,
            prompt_mode,
            &thread,
            &activation.trigger_kind,
            persisted_assistant_call.as_ref(),
            &context,
            harness_context.is_some(),
            plan_infer_tools.is_some(),
            model_harness_tool_scope.is_some(),
            recovering_completion_intent,
            schedule_receipt,
            safety_refusal_recovery_active,
            objective_control_available,
            root_work_reason,
            initial_posture,
            restored,
            accepted_sequence,
            delta_requested,
        );
        if restored.is_none()
            || (restored == Some(SessionPosture::Chat) && active_posture == SessionPosture::Work)
        {
            self.checkpoint_posture(
                session_id,
                &attempt_id,
                if restored.is_none() { initial_id } else { upgrade_id.clone() },
                active_posture,
                posture_reason,
            ).await?;
        }
        tracing::debug!(
            session_id,
            activation_id = %activation.id,
            posture = active_posture.as_str(),
            reason = posture_reason,
            event_code = "orchestrator.session_posture.selected",
            "Selected initial evaluation posture"
        );
        if matches!(posture_reason, "idle_ttl_settled" | "context_maintenance") {
            let morph_count = self
                .session_postures
                .get(&heat_key)
                .map(|state| state.morph_count)
                .unwrap_or(0);
            let (trigger, detail) = if posture_reason == "context_maintenance" {
                ("context_maintenance", format!("pure dialogue after maintenance at Mind version {}", context.state.version))
            } else {
                ("idle_ttl", format!("idle for >= {}s", self.orchestrator_config.session_posture.idle_ttl_secs))
            };
            self.record_session_posture_changed(
                session_id,
                Some(&attempt_id),
                SessionPosture::Work,
                SessionPosture::Chat,
                trigger,
                &detail,
                morph_count,
            )
            .await;
        }
        let stable_system_prompt =
            format_posture_system_prompt(prompt_mode, active_posture, custom_rule, tool_guide)?;
        let omit_language_card = harness_context.is_none()
            && activation.trigger_kind != "chat/infer_request"
            && thread.executor_kind != "plan_infer";

        // First measure a candidate request with the selected posture's contract. Pressure answers
        // whether the current Context can continue in that posture, avoiding oscillation near limits.
        let measurement_directive = if safety_refusal_recovery_active {
            Some(("safety-refusal-recovery", SAFETY_REFUSAL_RECOVERY_PROMPT))
        } else {
            None
        };
        let measurement_overlay = EvaluationContextOverlay {
            return_binding: Some(&return_binding),
            evaluation_profile: harness_context.as_ref().map(|item| item.profile.as_str()),
            harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
            runtime_directive: measurement_directive,
            omit_language_card,
            posture: active_posture,
        };
        // The preliminary Context has not seen the calibrated token count.
        // Do not drop the active user input (and invalidate the whole Delta
        // chain) solely because a local character estimate crossed the limit.
        let mut active_trial = if delta_requested && selected_input.is_none()
            && !safety_refusal_recovery_active && !recovering_completion_intent
        {
            self.context_engine.active_text_candidate(&context)
        } else {
            None
        };
        let mut measurement_messages = vec![
            Message {
                role: "system".to_string(),
                content: stable_system_prompt.clone(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            compose_segmented_context_message(
                context_message_prefix,
                &active_trial.as_ref().unwrap_or(&context).sexpr,
                measurement_overlay,
            )?,
        ];
        let mut retained_images = if safety_refusal_recovery_active || recovering_completion_intent {
            Vec::new()
        } else {
            self.retained_read_images(&context, &continuation, fresh_image_hashes).await?
        };
        measurement_messages.extend(retained_images.iter().map(|(_, m)| m.clone()));
        measurement_messages.extend_from_slice(&continuation_messages);
        // Pressure measurement and Provider requests use the same stable route
        // contract. Critical/final phases narrow execution admission below,
        // never the schema bytes measured here or offered to the Provider.
        let mut work_tools_route_projected = false;
        if active_posture == SessionPosture::Work {
            self.project_route_tool_definitions(
                &mut stable_work_tools,
                &context_id,
                session_id,
                &thread,
                &activation.id,
            )
            .await;
            work_tools_route_projected = true;
        }
        let measurement_tools = if active_posture == SessionPosture::Chat {
            stable_chat_tools.clone()
        } else {
            stable_work_tools.clone()
        };
        let mut prompt_measurement = self
            .refresh_context_pressure(
                active_trial.as_mut().unwrap_or(&mut context),
                &mut measurement_messages,
                &measurement_tools,
                Some(&activation_model_alias),
                context_message_prefix,
                measurement_overlay,
            )
            .await?;
        if let Some(trial) = active_trial {
            if prompt_measurement.is_some() && trial.pressure.level != "critical" {
                context = trial;
            } else {
                // No usable headroom. Keep the original page, image priority
                // and hard-budget recovery. A failed counter is not retried.
                measurement_messages[1] = compose_segmented_context_message(
                    context_message_prefix, &context.sexpr, measurement_overlay,
                )?;
                if prompt_measurement.is_some() {
                    prompt_measurement = self.refresh_context_pressure(
                        &mut context, &mut measurement_messages, &measurement_tools,
                        Some(&activation_model_alias), context_message_prefix, measurement_overlay,
                    ).await?;
                }
            }
        }
        // Never force a maintenance turn to carry old pixels. Prefer the
        // latest reads and remeasure the actual envelope including new media.
        while !retained_images.is_empty() && context.pressure.level == "critical" {
            let drop_count = retained_images.len().div_ceil(2);
            retained_images.drain(..drop_count);
            measurement_messages.drain(2..2+drop_count);
            prompt_measurement = self.refresh_context_pressure(
                &mut context, &mut measurement_messages, &measurement_tools,
                Some(&activation_model_alias), context_message_prefix, measurement_overlay,
            ).await?;
        }
        let retained_page = !safety_refusal_recovery_active && selected_input.is_none()
            && prompt_measurement.as_ref()
                .and_then(|count| self.recent_history_page(&context, count, delta_requested))
                .is_some_and(|page| context.retain_user_text_page(page));
        if retained_page {
            self.context_engine.rerender_context_view(&mut context);
            measurement_messages[1] = compose_segmented_context_message(
                context_message_prefix, &context.sexpr, measurement_overlay,
            )?;
            prompt_measurement = self.refresh_context_pressure(
                &mut context, &mut measurement_messages, &measurement_tools,
                Some(&activation_model_alias), context_message_prefix, measurement_overlay,
            ).await?;
        }
        // Never let a retained page skip the hard-budget fit.
        if prompt_measurement.is_some() && !safety_refusal_recovery_active
            && self.context_engine.fit_measured_user_text(&mut context)
        {
            measurement_messages[1] = compose_segmented_context_message(
                context_message_prefix, &context.sexpr, measurement_overlay,
            )?;
            prompt_measurement = self.refresh_context_pressure(
                &mut context, &mut measurement_messages, &measurement_tools,
                Some(&activation_model_alias), context_message_prefix, measurement_overlay,
            ).await?;
        }
        let critical_context_tx_available = critical_maintenance_transaction_available(
            context.turn_budget.context_transactions_used,
        );
        if context.pressure.level == "critical" {
            context.turn_budget.context_transactions_limit =
                CRITICAL_MAINTENANCE_TRANSACTION_SAFETY_LIMIT;
            context.turn_budget.context_tx_available = critical_context_tx_available;
        }
        let maintenance_budget_exhausted = should_force_final_for_maintenance(
            &context.turn_budget.phase,
            &context.pressure.level,
            context.turn_budget.context_tx_available,
        );
        let mut effective_phase = if maintenance_budget_exhausted {
            "final-reply".to_string()
        } else if context.pressure.level == "critical" {
            "critical-maintenance".to_string()
        } else {
            context.turn_budget.phase.clone()
        };
        if recovering_completion_intent {
            effective_phase = "objective-finalization".to_string();
        }
        if schedule_receipt {
            effective_phase = "schedule-receipt".to_string();
        }
        let bounded_critical_projection =
            context.pressure.level == "critical" && !safety_refusal_recovery_active;
        let mut recovery_observation_limit = 1usize;
        let mut critical_recovery_source = None;
        if bounded_critical_projection {
            // Reauthorize the whole working set, including just-delivered
            // results normally omitted from Context for the one-shot tool
            // envelope. This is the local proof, not a new wire snapshot.
            // Paging it before Delta admission would change old Inbox rows.
            let full_pressure = context.pressure.clone();
            let mut recovery_context = self
                .build_activation_context(
                    &context_id,
                    &bound_activation,
                    &HashSet::new(),
                    Some(&activation_model_alias),
                    selected_input.as_ref(),
                )
                .await?;
            self.context_engine.project_target_directory(&mut recovery_context, &stable_work_tools);
            recovery_observation_limit = recovery_context.observations.len().max(1);
            recovery_context.pressure = full_pressure;
            recovery_context.turn_budget = context.turn_budget.clone();
            critical::attribute_full_view(
                &mut recovery_context,
                context_message_prefix,
                measurement_overlay,
                &measurement_messages[0],
                &measurement_tools,
            )?;
            self.context_engine.rerender_context_view(&mut recovery_context);
            critical_recovery_source = Some(recovery_context.clone());
            context = recovery_context;
        }
        let context_tx_cooldown = effective_phase != "final-reply"
            && context.pressure.level != "critical"
            && context.turn_budget.context_tx_available
            && context_tx_receipt == ContextTxReceipt::Committed;
        if context_tx_cooldown {
            // Cooldown is transient turn state. A request directive would
            // change the session contract and invalidate both adjacent Deltas.
            context.turn_budget.context_tx_available = false;
            self.context_engine.rerender_context_view(&mut context);
        }
        // The projected wake can omit control events. A conditional return
        // uses the durable receipt itself, independently of the model's
        // maintenance policy and of which facts appear in its Inbox.
        if can_return_on_commit && context.pressure.level != "critical" && !safety_refusal_recovery_active {
            if let Some(pending) = tx_return {
                if Box::pin(self.finish_committed_tx(
                    activation, &thread, &context, session_store.as_ref(), &pending,
                )).await? {
                    if let Some(monitor) = self.economics.get() {
                        monitor.finish(&thread.id, &activation.root_turn_id, activation.generation);
                    }
                    if let Some(change) = self.record_posture_turn_outcome(
                        &heat_key, accepted_sequence, active_posture,
                        thread.kind == ThreadKind::DialogueTurn, false, false,
                        dialogue_version.map(|v| (context_id.as_str(), v)),
                    ) {
                        self.record_chat_settlement(session_id, &pending.model_attempt_id, change).await;
                    }
                    if let Some(lease) = dialogue_lease.as_mut() {
                        lease.release();
                    }
                    return Ok(None);
                }
            }
        }
        let runtime_directive = if safety_refusal_recovery_active {
            Some(("safety-refusal-recovery", SAFETY_REFUSAL_RECOVERY_PROMPT))
        } else {
            match effective_phase.as_str() {
                "schedule-receipt" => Some(("schedule-receipt", SCHEDULE_RECEIPT_PROMPT)),
                "final-reply" if maintenance_budget_exhausted => Some((
                    effective_phase.as_str(),
                    MAINTENANCE_BUDGET_EXHAUSTED_PROMPT,
                )),
                "critical-maintenance" => {
                    Some((effective_phase.as_str(), CRITICAL_MAINTENANCE_PROMPT))
                }
                _ => None,
            }
        };
        let request_overlay = EvaluationContextOverlay {
            return_binding: Some(&return_binding),
            evaluation_profile: harness_context.as_ref().map(|item| item.profile.as_str()),
            harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
            runtime_directive,
            omit_language_card,
            posture: active_posture,
        };
        let mut messages = vec![
            Message {
                role: "system".to_string(),
                content: stable_system_prompt.clone(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
            compose_segmented_context_message(
                context_message_prefix,
                &context.sexpr,
                request_overlay,
            )?,
        ];
        if bounded_critical_projection {
            retained_images.clear();
        }
        messages.extend(retained_images.iter().map(|(_, m)| m.clone()));
        messages.extend(continuation_messages_for_projection(
            &continuation_messages,
            bounded_critical_projection,
        ));

        // `allowed_tools` is the independent Runtime admission set. During an
        // ordinary work trajectory it can change without changing the
        // Provider-visible `stable_work_tools` schema.
        let mut allowed_tools = stable_work_tools.clone();
        if !objective_control_available {
            allowed_tools.retain(|tool| !is_objective_bound_tool(&tool.name));
        }
        if !objective_amend_available {
            allowed_tools.retain(|tool| !is_dialogue_objective_tool(&tool.name));
        }
        if effective_phase == "final-reply" {
            tracing::warn!(
                session_id,
                attempt = context.turn_budget.attempt,
                maintenance_budget_exhausted,
                event_code = "orchestrator.context_pressure.reply_only",
                "Context is critical and maintenance budget is exhausted; entering reply-only final response"
            );
            retain_final_reply_control_tools(
                &mut allowed_tools,
                objective_control_available,
                objective_amend_available,
            );
        } else {
            // Configured progress reporting is local. Do not create a signal,
            // change the prompt cache scope, or request an extra evaluation.
            let interval = self.orchestrator_config.attempt_soft_checkpoint_interval;
            if interval != 0 && context.turn_budget.attempt.is_multiple_of(interval) {
                tracing::info!(
                    session_id,
                    attempt = context.turn_budget.attempt,
                    event_code = "orchestrator.turn.progress",
                    "Continuing turn"
                );
            }
            if context.pressure.level == "critical" {
                tracing::warn!(
                    session_id,
                    event_code = "orchestrator.context_pressure.maintenance_required",
                    "Context pressure is critical; pausing costly external actions until the agent maintains Context"
                );
                retain_context_maintenance_tools(
                    &mut allowed_tools,
                    objective_control_available,
                    objective_amend_available,
                );
            }
            if !context.turn_budget.context_tx_available && !context_tx_cooldown {
                tracing::warn!(
                    session_id,
                    used = context.turn_budget.context_transactions_used,
                    limit = context.turn_budget.context_transactions_limit,
                    event_code = "orchestrator.context_transaction.budget_exhausted",
                    "Context-transaction budget is exhausted during ordinary work; preserving the physical work budget"
                );
                allowed_tools.retain(|tool| tool.name != "context_tx");
            }
            if context_tx_cooldown {
                tracing::info!(
                    session_id,
                    event_code = "orchestrator.context_transaction.cooldown_started",
                    "Standalone context_tx succeeded; disabling context_tx execution for this cooldown without changing the ordinary work schema"
                );
                allowed_tools.retain(|tool| tool.name != "context_tx");
            }
        }
        restrict_tools_to_scope(&mut allowed_tools, plan_infer_tools.as_ref());
        restrict_tools_to_scope(&mut allowed_tools, model_harness_tool_scope.as_ref());
        if thread.executor_kind != "plan_infer"
            && !allowed_tools
                .iter()
                .any(|tool| tool.name == NO_REPLY_TOOL_NAME)
        {
            allowed_tools.push(no_reply_tool_definition());
        }
        if recovering_completion_intent {
            let (assistant_call, call, output) = self
                .persisted_objective_completion_call(
                    &activation.context_id,
                    session_id,
                    &activation.id,
                )
                .await?
                .ok_or("Objective-finalization recovery is missing the persisted completion call or tool receipt")?;
            let persisted_bundle = assistant_call.payload.get(response_annotations::BUNDLE_PAYLOAD_KEY)
                .map(|value| serde_json::from_value::<PersistedAnnotations>(value.clone()))
                .transpose()?;
            let protocol_calls = persisted_bundle.as_ref().map(annotation_raw_tool_calls)
                .unwrap_or_else(|| vec![call.clone()]);
            let companions = crate::session_io::response::evaluation_publications(&assistant_call);
            if let Some(continuation) = assistant_call.payload.get("provider_continuation")
                .filter(|value| !value.is_null())
            {
                messages.push(provider_continuation_message(
                    serde_json::from_value::<ProviderContinuation>(continuation.clone())?,
                )?);
            }
            messages.push(Message {
                role: "assistant".to_string(),
                content: persisted_bundle.as_ref().map(|bundle| bundle.raw_response.content.clone()).unwrap_or_else(|| assistant_call
                    .payload
                    .get("text")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string()),
                name: None,
                tool_call_id: None,
                tool_calls: Some(protocol_calls.clone()),
            });
            for native_call in &protocol_calls {
                let receipt = if native_call.id == call.id {
                    output.clone()
                } else {
                    let companion = companions.iter().find(|event| event.payload.get("tool_call_id")
                        .and_then(serde_json::Value::as_str) == Some(native_call.id.as_str()))
                        .ok_or("Recovered native call has no bound IO receipt")?;
                    self.context_engine.find_event(&activation.context_id, &companion.id).await?
                        .ok_or("Recovered IO receipt is not durably committed")?
                };
                messages.push(self.standard_tool_result_message(native_call, &receipt));
            }
            if persisted_bundle.as_ref().is_some_and(annotation_uses_value_effects) {
                messages.push(self.session_io_result_message(&call, &output));
            }
            messages.push(Message {
                role: "user".to_string(),
                content: OBJECTIVE_FINALIZATION_PROMPT.to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            });
            allowed_tools.retain(|tool| {
                tool.name == NO_REPLY_TOOL_NAME || tool.name == "deliver_message"
            });
        }
        if schedule_receipt {
            allowed_tools.retain(|tool| {
                tool.name == NO_REPLY_TOOL_NAME || tool.name == "deliver_message"
            });
        }
        // Definition bytes are route-owned and immutable. Current-phase
        // admission is enforced separately by allowed_tool_names below.
        let tools = if active_posture == SessionPosture::Chat {
            stable_chat_tools
        } else {
            stable_work_tools.clone()
        };
        let work_allowed_tools = allowed_tools;
        let allowed_tools = if active_posture == SessionPosture::Chat {
            filter_chat_allowed_tools(
                &tools,
                &effective_phase,
                &context.pressure.level,
                context.turn_budget.context_tx_available,
                context_tx_cooldown,
            )
        } else {
            work_allowed_tools.clone()
        };
        // A Context-required coordinated Evaluation is the first evaluation
        // step for an ordinary user root. Dispatch it before a Runtime-owned
        // Harness entry so the Dashboard routing switch cannot be bypassed by
        // another mounted entry point. The participant results wake a
        // successor Activation, which performs the local synthesis exactly
        // once.
        if activation.trigger_event_id == activation.root_turn_id {
            let root = root_event.as_ref().ok_or_else(|| {
                format!(
                    "required coordination is missing root request Event '{}'",
                    activation.root_turn_id
                )
            })?;
            if let Some(response) =
                required_cognitive_coordination_response(root, &activation.root_turn_id)
            {
                tracing::info!(
                    context_id = %activation.context_id,
                    session_id,
                    activation_id = %activation.id,
                    root_turn_id = %activation.root_turn_id,
                    event_code = "orchestrator.cognitive_coordination.required_dispatched",
                    "Dispatching the Context-required coordinated Evaluation before local model synthesis"
                );
                if dialogue_lease.is_some()
                    && session_store
                        .release_dialogue_turn_activation(&activation.id, Utc::now())
                        .await?
                {
                    tracing::debug!(
                        activation_id = %activation.id,
                        session_id,
                        event_code = "orchestrator.dialogue_turn.channel_released",
                        "Required coordination durably left the dialogue channel while participant Evaluations run"
                    );
                }
                if let Some(lease) = dialogue_lease.as_mut() {
                    lease.release();
                }
                let _promoted_thread = self
                    .promote_dialogue_turn_to_execution(
                        session_store.as_ref(),
                        thread,
                        Some(&attempt_id),
                    )
                    .await?;
                self.refill_activation_admission_queue().await?;
                // `run_attempt_inner` already carries a large async state
                // machine. Keep the coordination tool executor behind a heap
                // boundary so enabling this optional path does not increase
                // every ordinary Evaluation's stack requirement.
                Box::pin(self.execute_tool_calls(
                    session_id,
                    &attempt_id,
                    response,
                    "required-coordination",
                    ToolExecutionOptions {
                        result_budget_chars: None,
                        response_annotation_bundle: None,
                        context_tx_allowed: false,
                        context_tx_cooldown: false,
                        wake_on_output: true,
                        plan_execution_id: None,
                        continuation_tool_calls: None,
                        allowed_tool_names: HashSet::from([
                            crate::experimental::COGNITIVE_COORDINATION_TOOL_NAME.to_string(),
                        ]),
                        record_assistant_call: true,
                        model_attempt_id: None,
                        calling_model: None,
                        provider_continuation: None,
                        prompt_cache_transport_seed: None,
                        prompt_cache_lineage_step: None,
                        context_view_manifest: None,
                        harness_functions: None,
                        harness_types: None,
                    },
                ))
                .await?;
                return Ok(None);
            }
        }
        // A bound Harness entry is the root program for the current
        // Evaluation. A `plan_infer` Thread is already a child node of that
        // program: re-dispatching the mounted entry here would short-circuit
        // the child model evaluation (the entry call is idempotently already
        // present) and leave the parent Plan without an infer result Event.
        // Only an explicit, validated Work binding uses the native loop below.
        // Both the presented and executable catalogs were restricted above.
        let native_work = harness_activation.as_ref().is_some_and(|(_, h, _)| h.native_work_entry());
        if !native_work && should_dispatch_runtime_harness_entry(&thread.executor_kind, &effective_phase) {
            if let (Some((binding, _, _)), Some((_, program))) =
                (harness_activation.as_ref(), harness_entry_program.as_ref())
            {
                if self
                    .evaluate_harness_root_program(
                        session_id,
                        activation,
                        &thread,
                        binding,
                        program,
                    )
                    .await?
                {
                    return Ok(None);
                }
            }
        }
        // The model protocol/correction phase has a large debug poll frame.
        // A Harness root never uses it, but an inline branch still reserves
        // that frame before dispatching the Harness. Return owned phase state
        // so this preparation future is dropped before the model phase starts.
        let model_directive = runtime_directive.map(|(phase, prompt)| (phase.to_owned(), prompt));
        Ok(Some(Box::new((
            dialogue_lease,
            thread,
            context_id,
            maintenance_epoch,
            context,
            delta_requested,
            prompt_cache_context_observations,
            continuation,
            continuation_messages,
            repeated_reads,
            objective_control_available,
            objective_amend_available,
            harness_context,
            harness_function_sources,
            harness_type_sources,
            prompt_prepare_started,
            prompt_mode,
            custom_rule,
            return_binding,
            context_message_prefix,
            stable_work_tools,
            dialogue_version,
            active_posture,
            posture_reason,
            stable_system_prompt,
            omit_language_card,
            retained_images,
            work_tools_route_projected,
            prompt_measurement,
            effective_phase,
            recovery_observation_limit,
            critical_recovery_source,
            context_tx_cooldown,
            model_directive,
            messages,
            allowed_tools,
            tools,
            work_allowed_tools,
            safety_refusal_recovery_limit,
            safety_refusal_recovery_canary,
            safety_refusal_recovery_active,
            bounded_critical_projection,
            projected,
            context_tx_receipt,
            plan_infer_tools,
        ))))
        })
        .await?;
        let Some(phase2) = model_directive_and_phase else {
            return Ok(());
        };
        let (
            mut dialogue_lease,
            thread,
            context_id,
            maintenance_epoch,
            mut context,
            delta_requested,
            mut prompt_cache_context_observations,
            mut continuation,
            continuation_messages,
            repeated_reads,
            objective_control_available,
            objective_amend_available,
            harness_context,
            harness_function_sources,
            harness_type_sources,
            prompt_prepare_started,
            prompt_mode,
            custom_rule,
            mut return_binding,
            context_message_prefix,
            mut stable_work_tools,
            dialogue_version,
            mut active_posture,
            mut posture_reason,
            mut stable_system_prompt,
            omit_language_card,
            retained_images,
            mut work_tools_route_projected,
            prompt_measurement,
            mut effective_phase,
            mut recovery_observation_limit,
            mut critical_recovery_source,
            context_tx_cooldown,
            model_directive,
            mut messages,
            allowed_tools,
            mut tools,
            work_allowed_tools,
            mut safety_refusal_recovery_limit,
            mut safety_refusal_recovery_canary,
            safety_refusal_recovery_active,
            mut bounded_critical_projection,
            projected,
            context_tx_receipt,
            plan_infer_tools,
        ) = *phase2;
        let tool_execution_phase = Box::pin(async {
        let delta_boundary = delta_requested.then_some((context_id.as_str(), context.state.version));
        // Rebuild borrowed views inside their owning phase. Only the short
        // directive label crosses the boundary as owned text; the Context,
        // Harness metadata and return binding are moved, not deep-cloned.
        let request_overlay = EvaluationContextOverlay {
            return_binding: Some(&return_binding),
            evaluation_profile: harness_context.as_ref().map(|item| item.profile.as_str()),
            harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
            runtime_directive: model_directive.as_ref().map(|(phase, prompt)| (phase.as_str(), *prompt)),
            omit_language_card,
            posture: active_posture,
        };
        let mut allowed_tool_names = allowed_tools
            .iter()
            .map(|tool| tool.name.clone())
            .collect::<HashSet<_>>();
        let (mut maintenance_assignment, mut maintenance_lease) = self.plan_maintenance(
            &context,
            prompt_measurement.as_ref(),
            allowed_tool_names.contains("context_tx") && !safety_refusal_recovery_active,
            maintenance_epoch,
        ).await?;
        let defer_warning = context.pressure.level == "warning" && maintenance_lease.is_none();
        // This label belongs solely to the emitted Seed/Delta. Admission and
        // later tool access continue to use the actual Context pressure.
        let mut projected_pressure = if defer_warning { "notice".to_string() } else { context.pressure.level.clone() };
        if defer_warning {
            messages[1] = prompts::compose_scheduled_context_message(
                context_message_prefix, &context.sexpr, request_overlay, true,
            )?;
        }
        let initial_request_policy = self
            .effective_model_request_policy(session_id, &attempt_id)
            .await?;
        let split_state = delta_requested && self.client.separates_delta_state(&activation_model_alias);
        let mut expanded_maintenance = false;
        let mut request_prompt_measurement = prompt_measurement.clone();
        let mut full_tokens = prompt_measurement.as_ref().map(|c|c.tokens as u64);
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&context_id),
            Some(session_id),
            "request.prompt_prepare",
            prompt_prepare_started.elapsed(),
            "ok",
            None,
        );
        let continuation_restore_started = Instant::now();
        let mut prompt_cache_transport_seed_to_persist = None;
        let mut prompt_cache_lineage_step_to_persist: Option<PromptCacheLineageStep> = None;
        let mut full_fallback = None;
        // A maintenance read is ephemeral. Require the unpaged projection,
        // the actual lease and the same stable model/tool contract. Native
        // attachments still use the evidence-preserving maintenance packer.
        let try_maintenance_delta = bounded_critical_projection && split_state
            && effective_phase == "critical-maintenance" && maintenance_lease.is_some()
            && critical_recovery_source.is_some() && continuation.media.is_empty()
            && messages.len() == 2;
        let mut maintenance_delta = false;
        let mut maintenance_mind_prefix = None;
        let transport_shape_is_safe = delta_requested
            && initial_request_policy.model_alias == activation_model_alias
            && request_prompt_measurement.is_some()
            && !safety_refusal_recovery_active
            && !recovering_completion_intent
            && messages.len() >= 2
            && (try_maintenance_delta || (!bounded_critical_projection
                && messages.len() == 2 + retained_images.len() + continuation_messages.len()))
            && segmented_model_text(&messages[1]).is_some()
            && (split_state || (continuation.media.is_empty() && retained_images.is_empty()))
            && continuation.fits_delta_seed();
        // Chat admission may replace this batch with a whole Chat lineage and
        // fold format definitions. Only the original, verified tool results
        // are absent from the canonical Work view on in-place promotion.
        let mut promotion_batch = (transport_shape_is_safe && !bounded_critical_projection && active_posture == SessionPosture::Chat)
            .then(|| continuation.structured_deltas.clone());
        let mut seed_request_index = 0;
        let mut delta_reason = if !delta_requested {
            DeltaReason::Disabled
        } else if initial_request_policy.model_alias != activation_model_alias {
            DeltaReason::PolicyChanged
        } else if bounded_critical_projection {
            DeltaReason::CriticalProjection
        } else if recovering_completion_intent || safety_refusal_recovery_active {
            DeltaReason::Recovery
        } else if request_prompt_measurement.is_none() {
            DeltaReason::MissingMeasurement
        } else {
            DeltaReason::UnsupportedShape
        };
        let mut append_execution = false;
        let mut require_bound_budget = false;
        let (mut initial_budget, mut initial_candidate_tokens) = (None, None);
        // At most one extra local pass to bind a coordinated warning.
        // This includes an earlier Full forecast that had room to wait.
        for pass in 0..if transport_shape_is_safe { 2 } else { 0 } {
            if try_maintenance_delta {
                prompt_cache_context_observations.clone_from(&context.observations);
            }
            let legacy_contract_digest = prompt_cache_transport_contract_digest_with_custom(
                &initial_request_policy.model_alias,
                &initial_request_policy.reasoning_effort,
                if try_maintenance_delta { "work" } else { &effective_phase },
                &messages[0],
                &tools,
                context.custom.as_ref(),
            );
            let contract_digest = if response_annotations.is_off() {
                legacy_contract_digest.clone()
            } else {
                receipt_cache_contract_digest(
                    legacy_contract_digest.clone(),
                    response_annotations,
                    &response_annotations::ExecutionScope { execution_id: thread.id.clone(), generation: thread.generation },
                    &receipt_cache_owner_binding(&thread),
                )
            };
            let (current_context_message, receipt_tail) = delta_context_projection(&messages[1])?;
            let mut contract_inputs = SessionDeltaContractInputs::for_view(
                &legacy_contract_digest, &thread, &context, request_overlay, response_annotations,
            )?;
            if try_maintenance_delta {
                // Look up the ordinary seed. The full critical directive is
                // required in the new evaluation, never in the stored seed.
                contract_inputs.runtime_directive = None;
            }
            let session_contract_digest = session_delta_contract_digest(&contract_inputs);
            let session_contract_digest = bind_user_text_projection(
                session_contract_digest, &context.observations, &mut prompt_cache_context_observations,
            );
            let session_directory_fingerprint =
                session_directory_structural_fingerprint(&context.sessions, session_id);
            let observation_state_fingerprint = context_section_fingerprint(
                &current_context_message,
                context_message_prefix,
                "observation-state",
            )?;
            let independent = thread.executor_kind == "self"
                && thread.kind != ThreadKind::Delivery
                && context.objectives.is_empty()
                && context.thread_groups.is_empty()
                && context.work_assignments.is_empty();
            let ordinary_turn = independent && context.schedules.is_empty();
            // Do not conflate eligibility to *omit* scheduler state with
            // eligibility to replace that state in a new evaluation tail.
            let (allow_cross_turn, allow_bound_turn) = schedule_permissions(
                &thread, &context, ordinary_turn, split_state, objective_control_available,
                session_id, &activation.root_turn_id,
            );
            if !try_maintenance_delta && !continuation.structured_deltas.is_empty() {
                let mut seed_known_refs = extract_known_format_definition_refs(
                    &current_context_message,
                    context_message_prefix,
                    &[],
                );
                strip_known_format_definitions_from_deltas(
                    &mut continuation.structured_deltas,
                    &mut seed_known_refs,
                    active_posture == SessionPosture::Chat,
                );
            }
            let prior_output_ids = continuation.delivered_output_ids.clone();
            let structured = self
                .structured_delta_cache_transport_for_session(SessionDeltaCacheRequest {
                    // Bound stored JSON by the active text window, not by
                    // attachment limits or by the size of an I/O fragment.
                    context_id: &context_id,
                    principal_id: thread.initiating_principal_id.as_deref(),
                    max_bytes: cache_projection_budget(context.pressure.hard_limit, &current_context_message),
                    session_id,
                    root_turn_id: &activation.root_turn_id,
                    activation_id: &activation.id,
                    event_sequence_upper_bound: context.event_sequence_upper_bound,
                    event_visibility_snapshot: context.event_visibility_snapshot.as_deref(),
                    legacy_contract_digest: &contract_digest,
                    session_contract_digest: &session_contract_digest,
                    posture: active_posture,
                    allow_cross_turn,
                    allow_bound_turn,
                    split_state,
                    context_version: context.state.version,
                    session_directory_fingerprint: &session_directory_fingerprint,
                    observation_state_fingerprint: &observation_state_fingerprint,
                    pressure_level: &projected_pressure,
                    retired_observation_ids: &context.state.retired,
                    mind_source_labels: Some(context.mind_source_labels()),
                    context_observations: &prompt_cache_context_observations,
                    media: &continuation.media,
                    protocol: response_annotations,
                    current_context_message: &current_context_message,
                    context_message_prefix,
                })
                .await?;
            // Keep adoption policy above unchanged. Scheduled work can only
            // share a step if the actual immutable seed already describes it.
            append_execution = split_state && !try_maintenance_delta && independent
                && (ordinary_turn || (active_posture == SessionPosture::Work
                    && allow_cross_turn && context.schedules.iter().all(|s|
                        s.thread_id != thread.id && s.source_turn_id != activation.root_turn_id)))
                && (active_posture == SessionPosture::Work || thread.kind == ThreadKind::DialogueTurn)
                && continuation.media.values().all(|m| m.owned_images)
                && context.background_tasks.is_empty()
                // A visible peer may be recorded as read-only activity, never
                // as a second owner. The projection must prove the exact rows
                // and the ordinary input binding before it can drop the tail.
                && (context.concurrent_activations.is_empty()
                    || (active_posture == SessionPosture::Work && ordinary_turn && allow_cross_turn
                        && thread.kind == ThreadKind::DialogueTurn
                        && context.concurrent_activations.iter().all(|peer|
                            peer.session_id != session_id && peer.thread_kind == "dialogue_turn"
                                && peer.pending_tools.is_empty())));
            let routing_scope = split_state.then(|| delta_provider_scope(&contract_inputs, &session_contract_digest));
            let encode = |base: &Message, blocks: &[PromptCacheStructuredDelta], patch: Option<&PromptCacheStructuredDelta>, peers: Option<&SessionActivity>| {
                if let Some(scope) = &routing_scope {
                    split_state_with_activity(base, blocks, receipt_tail.as_ref(), scope, patch, peers)
                } else {
                    if active_posture == SessionPosture::Chat {
                        if let Some(current) = compact_delta_message(base, blocks, receipt_tail.as_ref())? {
                            return Ok(current);
                        }
                    }
                    structured_context_delta_message(base, blocks, receipt_tail.as_ref())
                }
            };
            let candidate = match structured {
                DeltaLookup::Start(reason) => {
                    delta_reason = reason;
                    None
                }
                DeltaLookup::Reuse(candidate, patch) if prior_output_ids.is_subset(&candidate.delivered_output_ids) => Some((*candidate, patch.map(|p| *p))),
                DeltaLookup::Reuse(..) => {
                    delta_reason = DeltaReason::MissingOutput;
                    None
                }
            };
            if let Some((mut structured, mut patch)) = candidate {
                append_execution &= patch.as_ref().is_some_and(|p| p.stable_schedule);
                if append_execution {
                    if let Some(event) = trigger_event.as_ref() {
                        bind_settled_batch(&mut structured.structured_deltas, event);
                    }
                }
                let seed = structured
                    .prompt_cache_transport_seed
                    .as_ref()
                    .expect("Structured ContextDelta transport must carry its Context seed");
                let peers = patch.as_mut().and_then(|p| p.peers.take());
                let patch = patch.filter(|_| split_state && !try_maintenance_delta).and_then(|p|
                    compact_split_evaluation(p, structured.structured_deltas.last()?));
                // After an admitted continuation the compact volatile item
                // participates in normal admission, just like the larger one.
                // On a first step keep the stricter pressure-rescue rule.
                let established = structured.has_persisted_evaluation();
                let mut pressure_rescue = false;
                let mut candidate_messages = continuation.delta_request(
                    &messages[0],
                    encode(&seed.context_message, &structured.structured_deltas, patch.as_ref().filter(|_| established), peers.as_ref())?,
                    &structured.structured_deltas,
                    &retained_images,
                );
                let baseline = request_prompt_measurement.as_ref();
                let count = self.count_encoding_tokens(&context, &candidate_messages, &tools,
                    &initial_request_policy.model_alias).await;
                if try_maintenance_delta {
                    if let Some(measured) = critical::admitted_measurement(&context, baseline, count) {
                        maintenance_delta = true;
                        expanded_maintenance = true;
                        messages = candidate_messages;
                        request_prompt_measurement = Some(measured);
                        delta_reason = DeltaReason::Reuse;
                    } else {
                        // Oversized: never send the old material. Only its
                        // section order can guide a freshly authorized page.
                        maintenance_mind_prefix = segmented_model_text(&candidate_messages[1])
                            .map(|s| s.mind_prefix);
                    }
                    break;
                }
                // A stable execution may drop the entire evaluation tail, but
                // only after binding the physical receipts. Stage it locally
                // with its canonical fallback. Always recheck the final body,
                // even if receipt validation prevents the compact encoding.
                let pressure = &context.pressure;
                let critical = pressure.hard_limit.saturating_sub(pressure.maintenance_reserve);
                let mut provisional = count.clone()
                    .filter(|_| pass == 0 && append_execution && established
                        && candidate_messages.len() == 2 + retained_images.len() + continuation.media.len()
                        && structured.prompt_cache_seed_event_id.is_some()
                        && structured.prompt_cache_seed_event_sequence.is_some()
                        && baseline.is_some_and(|f| f.tokens < critical))
                    .and_then(|m| comparable_delta_measurement(baseline, m))
                    .filter(|m| m.tokens >= pressure.soft_limit);
                // If even the compact preview cannot fit, take the ordinary
                // new-seed path now. A late Full fallback cannot persist an
                // unverified seed and would pin the next turn to the old one.
                if provisional.as_ref().is_some_and(|m| m.tokens >= critical) {
                    provisional = if let Some(preview) = append_execution_message(
                        &candidate_messages[1], &structured.structured_deltas, active_posture,
                    ) {
                        let original = std::mem::replace(&mut candidate_messages[1], preview);
                        let compact = self.count_encoding_tokens(
                            &context, &candidate_messages, &tools, &initial_request_policy.model_alias,
                        ).await;
                        candidate_messages[1] = original;
                        compact.and_then(|m| comparable_delta_measurement(baseline, m))
                            .filter(|m| m.tokens < critical)
                    } else {
                        None
                    };
                }
                require_bound_budget = provisional.is_some();
                if pass == 0 && split_state && !require_bound_budget {
                    if let Some(measured) = self.delta_maintenance_measurement(
                        &context, baseline, count.as_ref(), maintenance_assignment,
                    ) {
                        self.context_engine.apply_prompt_token_count(&mut context, &measured).await?;
                        (maintenance_assignment, maintenance_lease) = self.plan_maintenance(
                            &context,
                            Some(&measured),
                            allowed_tool_names.contains("context_tx") && !safety_refusal_recovery_active,
                            maintenance_epoch,
                        ).await?;
                        let defer = maintenance_lease.is_none();
                        projected_pressure = if defer { "notice".into() } else { "warning".into() };
                        messages[1] = prompts::compose_scheduled_context_message(
                            context_message_prefix, &context.sexpr, request_overlay, defer,
                        )?;
                        request_prompt_measurement = remeasure_full(baseline, self.count_encoding_tokens(
                            &context, &messages, &tools, &initial_request_policy.model_alias
                        ).await);
                        full_tokens = request_prompt_measurement.as_ref().map(|c| c.tokens as u64);
                        continue;
                    }
                }
                let oversized = count.as_ref().zip(baseline).is_some_and(|(new, full)| {
                    new.tokens > full.tokens || new.base_estimate_tokens > full.base_estimate_tokens
                });
                delta_reason = if count.is_none() { DeltaReason::MissingMeasurement } else { DeltaReason::Budget };
                let mut measured = provisional.or_else(|| count.clone().and_then(|value|
                    receipt_delta_candidate_measurement(baseline, value, &context.pressure)));
                // The first step can already refer to the seed. Measure the
                // ordinary representation first to distinguish a saving from
                // a pressure rescue. Never turn a rejected step into a larger
                // request, and retain an admitted original if unsure.
                if let Some(first) = patch.as_ref().filter(|_| !established && (measured.is_some() || oversized)) {
                    pressure_rescue = measured.is_none();
                    let short = encode(&seed.context_message, &structured.structured_deltas, Some(first), peers.as_ref())?;
                    let original = std::mem::replace(&mut candidate_messages[1], short);
                    let smaller = self.measure_receipt_delta_candidate(&context, &candidate_messages, &tools,
                        &initial_request_policy.model_alias, baseline).await
                        .filter(|m| DeltaFallback::fits_rescue_budget(pressure_rescue, baseline, m))
                        .filter(|m| measured.as_ref().is_none_or(|prior| m.tokens < prior.tokens));
                    if smaller.is_some() {
                        measured = smaller;
                    } else {
                        candidate_messages[1] = original;
                    }
                } else if measured.is_none() && oversized && !split_state && active_posture != SessionPosture::Chat {
                    if let Some(compact) = compact_delta_message(&seed.context_message, &structured.structured_deltas, receipt_tail.as_ref())? {
                        candidate_messages[1] = compact;
                        measured = self.measure_receipt_delta_candidate(&context, &candidate_messages, &tools,
                            &initial_request_policy.model_alias, baseline).await;
                    }
                }
                if measured.is_none() {
                    (initial_budget, initial_candidate_tokens) =
                        DeltaFallback::rejection(baseline, count.as_ref(), &context.pressure, false);
                }
                if let Some(measured) = measured {
                    delta_reason = if structured.structured_deltas.iter()
                        .skip(structured.prompt_cache_persisted_delta_count)
                        .any(|d| d.kind == PromptCacheDeltaKind::MindAppend) {
                        DeltaReason::AppendMind
                    } else {
                        DeltaReason::Reuse
                    };
                    full_fallback = Some(DeltaFallback::capture(
                        &initial_request_policy, &mut messages, candidate_messages, pressure_rescue,
                        structured.delivered_output_ids.difference(&prior_output_ids).cloned().collect(),
                        context.event_sequence_upper_bound.max(continuation.delivered_output_sequence_upper_bound),
                        context.event_sequence_upper_bound.max(structured.delivered_output_sequence_upper_bound),
                    ));
                    continuation.delivered_output_ids = structured.delivered_output_ids;
                    continuation.delivered_output_sequence_upper_bound =
                        structured.delivered_output_sequence_upper_bound;
                    continuation.structured_deltas = structured.structured_deltas;
                    if let (Some(seed_event_id), Some(seed_event_sequence)) = (
                        structured.prompt_cache_seed_event_id,
                        structured.prompt_cache_seed_event_sequence,
                    ) {
                        prompt_cache_lineage_step_to_persist = Some(PromptCacheLineageStep {
                            version: PROMPT_CACHE_TRANSPORT_SEED_VERSION,
                            seed_event_id,
                            seed_event_sequence,
                            root_turn_id: activation.root_turn_id.clone(),
                            activation_id: activation.id.clone(),
                            appended_deltas: continuation
                                .structured_deltas
                                .get(structured.prompt_cache_persisted_delta_count..)
                                .unwrap_or_default()
                                .to_vec(),
                        });
                    }
                    request_prompt_measurement = Some(measured);
                    tracing::info!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        context_delta_blocks = continuation.structured_deltas.len(),
                        replayed_output_count = continuation.delivered_output_ids.len(),
                        cross_turn = seed.root_turn_id.as_deref() != Some(activation.root_turn_id.as_str()),
                        contract_digest = %contract_digest,
                        event_code = "orchestrator.prompt_cache.structured_delta_reused",
                        "Reused one Event-backed canonical Context seed and projected ordered Structured ContextDelta blocks"
                    );
                }
            }
            // A maintenance request can read a verified seed but cannot
            // start a generation or persist an evaluation.
            if try_maintenance_delta {
                break;
            }
            // A rejected long segment must not pin the following steps to it.
            // Try the current snapshot once under the same admission gate.
            if full_fallback.is_none() {
                let mut snapshot = encode(&current_context_message, &continuation.structured_deltas, None, None)?;
                // An appended observation can be retired without belonging to
                // the old seed. Its verified commit describes the rebase more
                // precisely than a general projection/receipt mismatch.
                if matches!(
                    delta_reason,
                    DeltaReason::Retired | DeltaReason::MindProjectionChanged
                        | DeltaReason::MindReceiptMismatch | DeltaReason::SourceUnavailable
                ) && trigger_event.as_ref().is_some_and(|e| {
                    retired_by_trigger(e, context.state.version, &context.state.retired)
                }) {
                    delta_reason = DeltaReason::Retired;
                    if split_state && (receipt_tail.is_some() || !retained_images.is_empty())
                        && continuation.structured_deltas.is_empty() {
                        snapshot.name = Some(crate::llm::MODEL_RETIRED_SEED_NAME.into());
                    }
                }
                let candidate_messages = continuation.delta_request(
                    &messages[0],
                    snapshot,
                    &continuation.structured_deltas,
                    &retained_images,
                );
                if let Some(measured) = self.measure_receipt_delta_candidate(&context, &candidate_messages, &tools,
                    &initial_request_policy.model_alias, request_prompt_measurement.as_ref()).await {
                    full_fallback = Some(DeltaFallback::capture(
                        &initial_request_policy, &mut messages, candidate_messages, false,
                        HashSet::new(),
                        context.event_sequence_upper_bound.max(continuation.delivered_output_sequence_upper_bound),
                        context.event_sequence_upper_bound.max(continuation.delivered_output_sequence_upper_bound),
                    ));
                    let current_seed = prompt_cache_transport_seed(
                        contract_digest.clone(),
                        &current_context_message,
                        context
                            .observations
                            .iter()
                            .map(|observation| observation.id.clone())
                            .collect(),
                        continuation.structured_deltas.clone(),
                    )
                    .with_session_metadata(PromptCacheSessionSeedMetadata {
                        session_contract_digest: Some(session_contract_digest.clone()),
                        root_turn_id: Some(activation.root_turn_id.clone()),
                        context_version: Some(context.state.version),
                        session_directory_fingerprint: Some(session_directory_fingerprint.clone()),
                        observation_state_fingerprint: Some(observation_state_fingerprint.clone()),
                        pressure_level: Some(projected_pressure.to_owned()),
                        seed_max_observation_sequence: context
                            .observations
                            .iter()
                            .map(|observation| observation.sequence)
                            .max(),
                    });
                    prompt_cache_transport_seed_to_persist = Some(current_seed);
                    request_prompt_measurement = Some(measured);
                    tracing::info!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        context_delta_blocks = continuation.structured_deltas.len(),
                        contract_digest = %contract_digest,
                        event_code = "orchestrator.prompt_cache.structured_delta_started",
                        "Started a canonical Context plus Structured ContextDelta cache generation"
                    );
                }
            }
            break;
        }
        if let Some(source) = critical_recovery_source.as_ref().filter(|_| !maintenance_delta) {
            tracing::debug!(
                reason = ?delta_reason,
                event_code = "orchestrator.context_pressure.critical_projection_enabled",
                "Using a bounded maintenance projection"
            );
            delta_reason = DeltaReason::CriticalProjection;
            let scope = (split_state && initial_request_policy.model_alias == activation_model_alias
                && effective_phase == "critical-maintenance").then(|| critical::maintenance_scope(
                    &initial_request_policy, &thread, source, request_overlay, response_annotations,
                    &messages[0], &tools,
                )).transpose()?;
            let packed = Box::pin(self.pack_maintenance_request(
                source, &messages, &tools, &initial_request_policy.model_alias, context_message_prefix,
                request_overlay, scope.as_deref().map(|scope| critical::MaintenanceLayout {
                    scope, mind_prefix: maintenance_mind_prefix,
                }), prompt_measurement.as_ref(),
            )).await?;
            recovery_observation_limit = packed.limit;
            expanded_maintenance = packed.expanded;
            context = packed.view;
            messages = packed.messages;
            request_prompt_measurement = packed.measurement;
        }
        let mut base_protocol_messages = messages;
        let restored_reasoning = if fresh_activation {
            DurableReasoningContinuationState {
                provider_continuation_chain_complete: true,
                ..Default::default()
            }
        } else {
            self.restore_reasoning_continuation_state(&context_id, session_id, &activation.id)
                .await?
        };
        let mut protocol_messages = base_protocol_messages.clone();
        // New records persist the exact physical model that owns the opaque
        // continuation. Legacy records predate request-boundary switching, so
        // their Activation snapshot is the correct fallback owner.
        let restored_continuation_model_alias = restored_reasoning
            .last_model_alias
            .clone()
            .unwrap_or_else(|| activation_model_alias.clone());
        let mut reasoning_provider_continuation_chain_complete =
            restored_reasoning.provider_continuation_chain_complete;
        let mut restored_provider_continuations = restored_reasoning.provider_continuations;
        if restored_reasoning.physical_continuations > 0
            && initial_request_policy.model_alias != restored_continuation_model_alias
        {
            restored_provider_continuations.clear();
            reasoning_provider_continuation_chain_complete = false;
            tracing::info!(
                session_id,
                activation_id = %activation.id,
                previous_model = %restored_continuation_model_alias,
                current_model = %initial_request_policy.model_alias,
                event_code = "orchestrator.reasoning_continuation.model_changed",
                "Discarded opaque Provider continuation state after an explicit model switch; portable reasoning summaries remain available"
            );
        }
        if restored_reasoning.physical_continuations > 0 {
            append_reasoning_continuation_input(
                &mut protocol_messages,
                &restored_provider_continuations,
                reasoning_provider_continuation_chain_complete,
                &restored_reasoning.summaries,
                &restored_reasoning.public_text,
            )?;
            // The restored protocol envelope is part of the next physical
            // request. Re-measure it instead of reporting the pre-restart base
            // Context as the request size.
            request_prompt_measurement = self
                .count_projected_prompt_tokens(&context, &protocol_messages, &tools)
                .await;
        }
        if let Some(supervisor) = &self.objective_supervisor {
            let tokens = request_prompt_measurement
                .as_ref()
                .map(|measurement| measurement.tokens)
                .unwrap_or(context.pressure.estimated_tokens);
            if let Err(error) = supervisor
                .record_prompt_tokens_for_activation(&activation.id, tokens)
                .await
            {
                tracing::warn!(
                    session_id,
                    activation_id = %activation.id,
                    error = %error,
                    event_code = "orchestrator.objective.prompt_accounting_failed",
                    "Objective Prompt-token accounting failed; continuing the current Evaluation"
                );
            }
        }
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&context_id),
            Some(session_id),
            "request.continuation_restore",
            continuation_restore_started.elapsed(),
            "ok",
            None,
        );
        let no_delivered_output_ids = HashSet::new();
        let mut visible_routed_input_ids = if bounded_critical_projection {
            no_delivered_output_ids.clone()
        } else {
            continuation.delivered_output_ids.clone()
        };
        let mut visible_routed_input_sequence_upper_bound = if bounded_critical_projection {
            context.event_sequence_upper_bound
        } else {
            context
                .event_sequence_upper_bound
                .max(continuation.delivered_output_sequence_upper_bound)
        };
        let mut protocol_errors = 0usize;
        let mut waiting_on_delegation = false;
        let mut safety_refusal_retries = 0usize;
        let mut model_request_index = restored_reasoning.physical_continuations;
        let mut reasoning_continuations = restored_reasoning.continuation_count;
        let mut stalled_reasoning_continuations = restored_reasoning.stalled_count;
        let mut previous_reasoning_summary = restored_reasoning.last_progress_key;
        let mut reasoning_history = restored_reasoning.summaries;
        let mut reasoning_provider_continuations = restored_provider_continuations;
        let mut last_request_model_alias = restored_reasoning
            .physical_continuations
            .gt(&0)
            .then(|| initial_request_policy.model_alias.clone());
        // `initial_request_policy` was resolved immediately before entering
        // this request loop. Re-reading the same Session before its first
        // iteration cannot observe an intervening Runtime action and used to
        // add one redundant remote round trip to every Evaluation.
        let mut first_request_policy = Some(initial_request_policy.clone());
        let mut interrupted_public_text = restored_reasoning.public_text;
        let mut pending_input_draft = String::new();
        let mut last_model_attempt_id = attempt_id.clone();
        let mut completion_prepared = recovering_completion_intent;
        let mut morphed_this_activation = false;
        let (
            response,
            terminal_decision,
            terminal_model_attempt_id,
            terminal_provider_continuation,
            terminal_context_view_manifest,
            terminal_result_budget_chars,
            terminal_response_annotations,
        ) = loop {
            if self
                .yield_to_pending_input(
                    activation,
                    &thread.id,
                    &last_model_attempt_id,
                    if interrupted_public_text.is_empty() {
                        &pending_input_draft
                    } else {
                        &interrupted_public_text
                    },
                )
                .await?
            {
                return Ok(None);
            }
            let request_index = model_request_index;
            model_request_index = model_request_index.saturating_add(1);
            let model_attempt_id = if activation.context_snapshot_version.is_some() {
                // A prior claim reached the request boundary. Preserve its
                // immutable usage, draft and reasoning under their own IDs.
                format!("{attempt_id}_response_retry_claim_{}_{}", activation.revision, request_index)
            } else if request_index == 0 {
                attempt_id.clone()
            } else {
                format!("{attempt_id}_response_retry_{request_index}")
            };
            last_model_attempt_id = model_attempt_id.clone();
            let request_policy_resolve_started = Instant::now();
            let request_policy = match first_request_policy.take() {
                Some(policy) => policy,
                None => {
                    self.effective_model_request_policy(session_id, &model_attempt_id)
                        .await?
                }
            };
            self.observability.record_turn_stage(
                &activation.root_turn_id,
                Some(&context_id),
                Some(session_id),
                "request.policy_resolve",
                request_policy_resolve_started.elapsed(),
                "ok",
                None,
            );
            let mut restored_full = false;
            let model_choices_changed = crate::model_selection::project_model_choices(
                &mut tools, &self.context_engine.agent_allowed_evaluation_models(), &request_policy.model_alias,
            );
            if let Some(fallback) = full_fallback.take() {
                if model_choices_changed || fallback.model != request_policy.model_alias
                    || fallback.effort != request_policy.reasoning_effort
                    || !self.client.prefers_structured_delta_cache_transport(Some(&request_policy.model_alias))
                    || self.client.separates_delta_state(&request_policy.model_alias) != split_state
                {
                    fallback.restore(
                        &mut base_protocol_messages,
                        &mut protocol_messages,
                        &mut visible_routed_input_ids,
                        &mut visible_routed_input_sequence_upper_bound,
                    );
                    prompt_cache_transport_seed_to_persist = None;
                    prompt_cache_lineage_step_to_persist = None;
                    delta_reason = DeltaReason::PolicyChanged;
                    restored_full = true;
                } else {
                    full_fallback = Some(fallback);
                }
            }
            let previous_alias = last_request_model_alias.as_deref().unwrap_or(&activation_model_alias);
            if previous_alias != request_policy.model_alias || (request_index == 0 && request_policy.model_alias != activation_model_alias) {
                // A restored native tool batch can also contain an opaque
                // Provider item. It belongs to the previous model only.
                for batch in [&mut base_protocol_messages, &mut protocol_messages] {
                    batch.retain(|item| item.name.as_deref() != Some(crate::llm::PROVIDER_CONTINUATION_MESSAGE_NAME));
                    if let Some(message) = batch.get_mut(1) {
                        *message = super::prompts::rebind_full_route(message, &request_policy.model_alias)?;
                    }
                }
                restored_full = true;
            }
            if last_request_model_alias.as_deref() != Some(request_policy.model_alias.as_str())
                && reasoning_continuations > 0
            {
                let previous_model = last_request_model_alias.as_deref().unwrap_or("unknown");
                reasoning_provider_continuations.clear();
                reasoning_provider_continuation_chain_complete = false;
                protocol_messages = base_protocol_messages.clone();
                append_reasoning_continuation_input(
                    &mut protocol_messages,
                    &reasoning_provider_continuations,
                    reasoning_provider_continuation_chain_complete,
                    &reasoning_history,
                    &interrupted_public_text,
                )?;
                tracing::info!(
                    session_id,
                    activation_id = %activation.id,
                    previous_model,
                    current_model = %request_policy.model_alias,
                    event_code = "orchestrator.reasoning_continuation.model_changed",
                    "Discarded opaque Provider continuation state after an explicit model switch; portable reasoning summaries remain available"
                );
            }
            last_request_model_alias = Some(request_policy.model_alias.clone());
            let mut binding_changed = model_choices_changed;
            // Bind receipts before claiming signals. If the actual maintenance
            // body no longer fits, page it once and bind only the visible rows.
            loop {
                if return_binding.annotations_enabled {
                    let mut physical_binding = return_binding.clone();
                    physical_binding.annotation_observation_refs.clear();
                    let supplied_ids = context.observations.iter()
                        .filter(|observation| observation.kind == TYPE_TOOL_OUTPUT)
                        .map(|observation| observation.id.clone())
                        .chain(visible_routed_input_ids.iter().cloned())
                        .collect::<HashSet<_>>();
                    for id in supplied_ids {
                        if let Some(event) = self.context_engine.find_event(&context_id, &id).await? {
                            if event.event_type == TYPE_TOOL_OUTPUT
                                && !crate::session_io::response::is_annotations_event(&event)
                                && event.sequence.is_some_and(|sequence| sequence <= visible_routed_input_sequence_upper_bound)
                                && event.payload.get("session_id").and_then(serde_json::Value::as_str) == Some(session_id)
                                && event.payload.get("thread_id").and_then(serde_json::Value::as_str) == Some(thread.id.as_str())
                                && event.payload.get("thread_generation").and_then(serde_json::Value::as_u64) == Some(thread.generation)
                            {
                                physical_binding.annotation_observation_refs.push(self.context_engine.event_reference(&event));
                            }
                        }
                    }
                    physical_binding.annotation_observation_refs.sort();
                    physical_binding.annotation_observation_refs.dedup();
                    if physical_binding.annotation_observation_refs != return_binding.annotation_observation_refs {
                        protocol_messages[1] = super::prompts::rebind_context_return(
                            &protocol_messages[1], context_message_prefix, &physical_binding, Some(&return_binding),
                        )?;
                        if let Some(step) = prompt_cache_lineage_step_to_persist.as_mut() {
                            let last = step.appended_deltas.last_mut()
                                .filter(|delta| delta.kind == PromptCacheDeltaKind::TurnEntry)
                                .ok_or("Missing current evaluation for structured continuation")?;
                            last.text = update_delta_return_binding_text(&last.text, &physical_binding)?;
                        } else if let Some(seed) = prompt_cache_transport_seed_to_persist.as_mut() {
                            seed.context_message = replace_context_return_binding(
                                &seed.context_message, context_message_prefix, &physical_binding,
                            )?;
                        }
                        if let Some(fallback) = full_fallback.as_mut() {
                            fallback.full_tail[0] = replace_context_return_binding(
                                &fallback.full_tail[0], context_message_prefix, &physical_binding,
                            )?;
                        }
                        if protocol_errors == 0 {
                            base_protocol_messages[1] = protocol_messages[1].clone();
                        }
                        binding_changed = true;
                    }
                    for key in [&attempt_id, &model_attempt_id] {
                        if let Some(mut route) = self.activation_routes.get_mut(key) { route.return_binding = physical_binding.clone(); }
                    }
                    return_binding = physical_binding;
                }
                if !maintenance_delta { break; }
                if !model_choices_changed && request_index == 0 && protocol_messages.len() == 2
                    && request_policy.model_alias == initial_request_policy.model_alias
                    && request_policy.reasoning_effort == initial_request_policy.reasoning_effort
                {
                    if !binding_changed { break; }
                    let count = self.count_encoding_tokens(
                        &context, &protocol_messages, &tools, &request_policy.model_alias,
                    ).await;
                    if let Some(measured) = critical::admitted_measurement(&context, prompt_measurement.as_ref(), count) {
                        request_prompt_measurement = Some(measured);
                        binding_changed = false;
                        break;
                    }
                }

                // A policy change, retry or oversized rebound return must not
                // inherit this one-shot admission. Keep any correction suffix.
                maintenance_delta = false;
                delta_reason = DeltaReason::CriticalProjection;
                let source = critical_recovery_source.as_ref().ok_or("Missing maintenance view")?;
                let overlay = EvaluationContextOverlay {
                    return_binding: Some(&return_binding),
                    evaluation_profile: harness_context.as_ref().map(|item| item.profile.as_str()),
                    harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
                    runtime_directive: Some(("critical-maintenance", CRITICAL_MAINTENANCE_PROMPT)),
                    omit_language_card,
                    posture: active_posture,
                };
                let packed = Box::pin(self.pack_maintenance_request(
                    source, &protocol_messages, &tools, &request_policy.model_alias,
                    context_message_prefix, overlay, None, prompt_measurement.as_ref(),
                )).await?;
                recovery_observation_limit = packed.limit;
                expanded_maintenance = packed.expanded;
                context = packed.view;
                protocol_messages = packed.messages;
                base_protocol_messages[1] = protocol_messages[1].clone();
                request_prompt_measurement = packed.measurement;
                binding_changed = false;
            }

            let mut signal_input_ids = Vec::new();
            if let Some(focus) = context.activation.as_ref() {
                signal_input_ids.extend(
                    focus
                        .signal_batch
                        .iter()
                        .map(|signal| signal.event_id.clone()),
                );
            }
            let visible_observation_ids = context
                .observations
                .iter()
                .map(|observation| observation.id.as_str())
                .collect::<HashSet<_>>();
            signal_input_ids.extend(
                context
                    .thread_signals
                    .iter()
                    .filter(|signal| {
                        signal.thread_id == thread.id
                            && visible_observation_ids.contains(signal.event_id.as_str())
                    })
                    .map(|signal| signal.event_id.clone()),
            );
            // A coalesced media output is excluded from the rebuilt Inbox
            // because the native request carries it. Bind its signal as well.
            signal_input_ids.extend(continuation.media.keys().cloned());
            signal_input_ids.sort();
            signal_input_ids.dedup();
            let signal_binding_started = Instant::now();
            let bound_signals = session_store
                .bind_activation_input_signals(&activation.id, &signal_input_ids)
                .await?;
            self.observability.record_turn_stage(
                &activation.root_turn_id,
                Some(&context_id),
                Some(session_id),
                "request.signal_binding",
                signal_binding_started.elapsed(),
                "ok",
                None,
            );

            // Only now has Runtime verified which tool results are eligible
            // for annotations. Keep the original retry base, audit records
            // and fallback intact. Remeasure the actual outgoing envelope.
            if append_execution && request_index == 0 && protocol_errors == 0
                && prompt_cache_lineage_step_to_persist.is_some()
                // The admitted Delta includes all bound attachments. Never
                // remove the evaluation across a correction or retry suffix.
                && full_fallback.as_ref().is_some_and(|d| protocol_messages.len() == d.encoded_len)
            {
                if let Some(projected) = append_execution_message(&protocol_messages[1], &continuation.structured_deltas, active_posture) {
                    protocol_messages[1] = projected;
                    binding_changed = true;
                }
            }
            let mut physical = thread_images::PhysicalRequest::plain(&protocol_messages, &retained_images);
            if let Some(delta) = full_fallback.as_ref().filter(|d| split_state && d.encoded_len > 2) {
                physical.interleave(&retained_images, &continuation, &repeated_reads, delta.encoded_len)?;
                binding_changed = true;
            }
            let mut final_budget = None;
            let mut final_candidate_tokens = None;
            // Returning a receipt or adding a correction/reasoning suffix can
            // change admission *after* the original Context was measured.
            // Compare both encodings with the very same physical suffix.
            if let Some(fallback) = full_fallback.as_ref()
                .filter(|full| require_bound_budget || binding_changed || protocol_messages.len() != full.encoded_len)
            {
                let canonical = fallback.full_request(&protocol_messages);
                let full_count = remeasure_full(prompt_measurement.as_ref(), self.count_encoding_tokens(
                    &context, &canonical, &tools, &request_policy.model_alias,
                ).await);
                let count = self.count_encoding_tokens(
                    &context, &physical.messages, &tools, &request_policy.model_alias,
                ).await;
                let full = full_count.as_ref();
                let mut candidate = count.clone()
                    .and_then(|m| receipt_delta_candidate_measurement(full, m, &context.pressure))
                    .filter(|m| DeltaFallback::fits_rescue_budget(fallback.pressure_rescue, full, m));
                if candidate.is_none() {
                    (final_budget, final_candidate_tokens) =
                        DeltaFallback::rejection(full, count.as_ref(), &context.pressure, fallback.pressure_rescue);
                }
                // Binding an annotation receipt or placing images can push
                // an otherwise admissible Delta out of forecast headroom.
                if split_state && request_index == 0 && protocol_errors == 0
                    && !fallback.pressure_rescue
                    && prompt_cache_lineage_step_to_persist.is_some()
                {
                    if let Some(measured) = self.delta_maintenance_measurement(
                        &context, full, count.as_ref(), maintenance_assignment,
                    ) {
                        let measured_tokens = measured.tokens as u64;
                        let mut proposed = context.clone();
                        self.context_engine.apply_prompt_token_count(&mut proposed, &measured).await?;
                        let (assignment, lease) = self.plan_maintenance(
                            &proposed, Some(&measured),
                            allowed_tool_names.contains("context_tx") && !safety_refusal_recovery_active,
                            maintenance_epoch,
                        ).await?;
                        // The earlier unmodified candidate cannot be sent
                        // if this request has just become the owner.
                        candidate = None;
                        if lease.is_none() && assignment.is_some() {
                            candidate = Some(measured);
                        } else if let Some(entry) = prompt_cache_lineage_step_to_persist.as_mut()
                            .and_then(|step| step.appended_deltas.last_mut())
                        {
                            if let Some((updated, logical)) = bind_late_warning(
                                &base_protocol_messages[1], entry, &proposed.sexpr,
                            ) {
                                let mut amended = protocol_messages.clone();
                                amended[1] = updated;
                                let mut actual = thread_images::PhysicalRequest::plain(&amended, &retained_images);
                                actual.interleave(&retained_images, &continuation, &repeated_reads, fallback.encoded_len)?;
                                let checked = self.count_encoding_tokens(
                                    &proposed, &actual.messages, &tools, &request_policy.model_alias,
                                ).await;
                                candidate = checked.clone().and_then(|m|
                                    receipt_delta_candidate_measurement(full, m, &proposed.pressure));
                                if candidate.is_some() {
                                    base_protocol_messages[1] = amended[1].clone();
                                    protocol_messages = amended;
                                    physical = actual;
                                    entry.text = logical;
                                } else {
                                    (final_budget, final_candidate_tokens) =
                                        DeltaFallback::rejection(full, checked.as_ref(), &proposed.pressure, false);
                                }
                            }
                        }
                        if candidate.is_some() {
                            final_budget = Some(FinalBudget::Coordinated);
                            final_candidate_tokens = Some(measured_tokens);
                            maintenance_assignment = assignment;
                            maintenance_lease = lease;
                            context = proposed;
                        } else if final_budget.is_none() {
                            final_budget = Some(FinalBudget::WarningRequired);
                            final_candidate_tokens = Some(measured_tokens);
                        }
                    }
                }
                if candidate.is_some() {
                    full_tokens = full_count.as_ref().map(|c|c.tokens as u64);
                    request_prompt_measurement = candidate;
                } else {
                    if let Some(fallback) = full_fallback.take() {
                        fallback.restore(
                            &mut base_protocol_messages, &mut protocol_messages,
                            &mut visible_routed_input_ids, &mut visible_routed_input_sequence_upper_bound,
                        );
                    }
                    prompt_cache_transport_seed_to_persist = None;
                    prompt_cache_lineage_step_to_persist = None;
                    delta_reason = DeltaReason::LateBudget;
                    request_prompt_measurement = full_count;
                    physical = thread_images::PhysicalRequest::plain(&protocol_messages, &retained_images);
                }
            } else if restored_full || binding_changed {
                request_prompt_measurement = self.count_encoding_tokens(
                    &context, &protocol_messages, &tools, &request_policy.model_alias,
                ).await;
            }
            // A physical request can still see causal input whose scheduler
            // Signal belongs to an earlier Activation (for example, the
            // original user turn during Provider recovery). Keep that broader
            // diagnostic set separate from the authoritative ownership set.
            let mut request_input_ids =
                visible_routed_input_ids.iter().cloned().collect::<Vec<_>>();
            request_input_ids.extend(signal_input_ids);
            if let Some(wake_event_id) = context.wake.event_id.as_deref() {
                request_input_ids.push(wake_event_id.to_string());
            }
            request_input_ids.sort();
            request_input_ids.dedup();
            let mut request_context_view_manifest =
                ContextViewManifest::from_view(&context, visible_routed_input_ids.iter().cloned());
            request_context_view_manifest.event_sequence_upper_bound =
                request_context_view_manifest
                    .event_sequence_upper_bound
                    .max(visible_routed_input_sequence_upper_bound);
            self.publish_model_request_snapshot(
                session_id,
                &model_attempt_id,
                &context,
                &physical.messages,
                &tools,
                &request_input_ids,
            )
            .await;
            // Register ownership before publishing the first non-terminal
            // state. Cancellation may race this await; the cancellation owner
            // must already know which physical Attempt to close.
            self.active_model_attempts
                .insert(activation.id.clone(), model_attempt_id.clone());
            let attempt_state_started = Instant::now();
            let composed_context_chars = protocol_messages
                .get(1)
                .map(|message| model_visible_message_text(message).chars().count())
                .unwrap_or_else(|| context.sexpr.chars().count());
            self.record_model_attempt_started(
                session_id,
                &model_attempt_id,
                &effective_phase,
                active_posture,
                &context,
                ModelAttemptRequestShape {
                    initial_posture,
                    posture_reason,
                    tool_view: if active_posture == SessionPosture::Chat {
                        "chat"
                    } else if projected {
                        "discovery-v1"
                    } else {
                        "full"
                    },
                    composed_context_chars,
                    tool_count: tools.len(),
                    input_signal_count: bound_signals.len(),
                    history: crate::orchestrator::context::cognitive_version::historical::evidence(
                        &self.context_engine, &context, &visible_routed_input_ids, &bound_signals,
                    ),
                },
            )
            .await?;
            self.observability.record_turn_stage(
                &activation.root_turn_id,
                Some(&context_id),
                Some(session_id),
                "request.attempt_state_persist",
                attempt_state_started.elapsed(),
                "ok",
                None,
            );
            if let Some(mut route) = self.activation_routes.get_mut(&attempt_id) {
                route.native_calls_allowed = !allowed_tool_names.is_empty();
            }
            // Only the final admitted Delta may certify a result. Full and
            // recovery requests keep their existing native continuation.
            let work = (split_state
                && active_posture == SessionPosture::Work
                && (full_fallback.is_some() || prompt_cache_transport_seed_to_persist.is_some())
                && effective_phase != "critical-maintenance")
                .then(|| {
                    let results = continuation.structured_deltas.iter().filter_map(|d| {
                        if !d.kind.is_tool_output() {
                            return None;
                        }
                        Some((
                            d.observation_id.clone(),
                            (d.covered_assistant_call_id.clone()?, d.source_sequence),
                        ))
                    });
                    // Late Session IO rebinding updates the durable step. Its
                    // final form must win over the pre-binding working copy.
                    let turns = continuation.structured_deltas.iter()
                        .chain(prompt_cache_lineage_step_to_persist.iter()
                            .flat_map(|step| step.appended_deltas.iter()))
                        .filter(|d| d.kind == PromptCacheDeltaKind::TurnEntry)
                        .map(|d| (d.observation_id.as_str(), d.text.as_str()));
                    let headroom = request_prompt_measurement.as_ref().map_or(0, |count| {
                        (context.pressure.hard_limit as u64)
                            .saturating_sub(context.pressure.maintenance_reserve as u64)
                            .saturating_sub(count.tokens as u64)
                    });
                    // Only the actual post-admission projection can certify a
                    // final step. A late warning or fallback may have replaced it.
                    let final_step = physical.has_final_step();
                    use crate::provider::responses_work::{Evaluation, Work};
                    let evaluation = if final_step {
                        Evaluation::FinalStep
                    } else if local_work_history(session_id, &activation.root_turn_id,
                        &context.background_tasks, &[]) {
                        Evaluation::attached_group(&thread, &context).unwrap_or_else(|| {
                            if context.concurrent_activations.is_empty() {
                                Evaluation::Local
                            } else {
                                Evaluation::with_peers(session_id, &context.concurrent_activations)
                            }
                        })
                    } else {
                        Evaluation::Transient
                    };
                    // The regular one-shot view excludes just-delivered outputs.
                    // Use the same admitted observations as the Delta encoder.
                    Work::new(
                        activation, &thread.id, &model_attempt_id, results, turns, headroom, evaluation,
                    ).with_file_changes(crate::orchestrator::context::file_commit::receipt_changes(
                        &prompt_cache_context_observations,
                    ))
                });
            let request = self
                .request_model_completion_with_policy(
                    session_id,
                    &model_attempt_id,
                    ModelCompletionInput {
                        retained_images: &physical.retained,
                        peer_activations: &context.concurrent_activations,
                        history_page: if request_index == 0 && !bounded_critical_projection
                            && !safety_refusal_recovery_active && selected_input.is_none() {
                            context.user_text_page()
                        } else { None },
                        cost_view: Some(crate::context_economics::View {
                            full: if full_fallback.is_some() || bounded_critical_projection {
                                full_tokens
                            } else {
                                request_prompt_measurement.as_ref().map(|c| c.tokens as u64)
                            },
                            encoded: request_prompt_measurement.as_ref().map(|c|c.tokens as u64),
                            delta: full_fallback.is_some() || maintenance_delta,
                            work: active_posture == SessionPosture::Work,
                            after_commit: request_index == 0 && (context_tx_receipt == ContextTxReceipt::Committed
                                || trigger_event.as_ref().is_some_and(context_tx_output_succeeded)),
                            new_seed: prompt_cache_transport_seed_to_persist.is_some() && request_index == seed_request_index,
                            delta_reason: Some(delta_reason),
                            initial_budget: (request_index == 0).then_some(initial_budget).flatten(),
                            initial_candidate_tokens: (request_index == 0).then_some(initial_candidate_tokens).flatten(),
                            final_budget,
                            final_candidate_tokens,
                            maintenance_assignment,
                            maintenance_space: if selected_input.is_none() && request_index == 0 {
                                context.maintenance_space()
                            } else {
                                None
                            },
                            critical_at: context.pressure.hard_limit.saturating_sub(context.pressure.maintenance_reserve) as u64,
                            // Reclaiming a frozen Activation starts a new physical
                            // attempt even when the local loop restarts at zero.
                            // A preflight maintenance projection can be the
                            // first and only physical request for this attempt.
                            retry: model_attempt_id != attempt_id,
                        }),
                        messages: physical.messages,
                        tools: tools.clone(),
                        prompt_measurement: (request_index == 0)
                            .then(|| request_prompt_measurement.clone())
                            .flatten(),
                        internal_return: None,
                    },
                    &request_policy,
                );
            let completion = match work {
                Some(work) => work.run(request).await,
                None => request.await,
            };
            if let Err(error) = &completion {
                // A resumable Provider boundary may have already streamed
                // public text even though it did not return a full Response.
                if !error.is_runtime_failure() && !error.partial_text.is_empty() {
                    let draft = format!("{interrupted_public_text}{}", error.partial_text);
                    if self
                        .yield_to_pending_input(activation, &thread.id, &model_attempt_id, &draft)
                        .await?
                    {
                        self.record_model_attempt_terminal_state(
                            session_id,
                            &model_attempt_id,
                            "completed",
                            Some("Public draft preserved before directed input continuation"),
                        )
                        .await?;
                        return Ok(None);
                    }
                }
            }
            let result_budget_chars = crate::orchestrator::context::tool_budget::batch_chars(
                &context.pressure,
                request_prompt_measurement.as_ref().map(|count| count.tokens),
                completion.as_ref().ok().map(|c| c.reported_tokens).unwrap_or_default(),
            );
            let (mut response, provider_continuation, mut annotation_bundle, restored_public_prefix) =
                match completion {
                Ok(ModelCompletion {
                    reported_tokens: _,
                    mut response,
                    provider_continuation,
                    native_response,
                    legacy_v2_return,
                }) => {
                    let annotation_bundle = match Box::pin(self.normalize_delivery_for_attempt(
                        &attempt_id,
                        &model_attempt_id,
                        &thread,
                        &context,
                        &request_context_view_manifest,
                        &visible_routed_input_ids,
                        &response,
                        native_response.as_ref(),
                        legacy_v2_return.as_ref(),
                    ))
                    .await?
                    {
                        Ok((execution_response, bundle)) => {
                            response = execution_response;
                            Some(bundle)
                        }
                        Err(error) => {
                            // The primary return and work/control
                            // structure remain strict. Preserve the
                            // rejected source; never fabricate or repair.
                            self.record_model_attempt_terminal_state(
                                session_id,
                                &model_attempt_id,
                                "protocol_invalid",
                                Some("Invalid Session IO return contract"),
                            )
                            .await?;
                            self.record_response_protocol_error(
                                session_id,
                                &model_attempt_id,
                                1,
                                "session_io_return",
                                &error.to_string(),
                                Some(&response),
                            )
                            .await?;
                            return Box::pin(self.publish_response_return_protocol_failure(
                                session_id,
                                &model_attempt_id,
                                context.parent_session_id.as_deref(),
                            ))
                            .await
                            .map(|()| None);
                        }
                    };
                    let restored_public_prefix = std::mem::take(&mut interrupted_public_text);
                    if !restored_public_prefix.is_empty() {
                        response.content = format!("{restored_public_prefix}{}", response.content);
                    }
                    pending_input_draft = response.content.clone();
                    if self
                        .yield_to_pending_input(
                            activation,
                            &thread.id,
                            &model_attempt_id,
                            &response.content,
                        )
                        .await?
                    {
                        self.record_model_attempt_terminal_state(session_id, &model_attempt_id,
                            "completed", Some("Public draft preserved; unadmitted actions yielded to directed input")).await?;
                        return Ok(None);
                    }
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "completed",
                        Some("provider response received"),
                    )
                    .await?;
                    (
                        response,
                        provider_continuation,
                        annotation_bundle,
                        restored_public_prefix,
                    )
                }
                Err(error) if error.source.is::<response_annotations::ProtocolError>() => {
                    self.record_model_attempt_terminal_state(
                        session_id, &model_attempt_id, "protocol_invalid", Some(&error.to_string()),
                    ).await?;
                    self.record_response_protocol_error(
                        session_id, &model_attempt_id, 1, "session_io_return",
                        &error.to_string(), error.rejected_response.as_ref(),
                    ).await?;
                    return Box::pin(self.publish_response_return_protocol_failure(
                        session_id, &model_attempt_id, context.parent_session_id.as_deref(),
                    ))
                    .await
                    .map(|()| None);
                }
                Err(error) if error.is_runtime_failure() => {
                    let failure_origin = match error.origin {
                        ModelCompletionErrorOrigin::RuntimePersistence => "runtime_persistence",
                        ModelCompletionErrorOrigin::RuntimeInternal => "runtime_internal",
                        ModelCompletionErrorOrigin::RuntimeInput => "input_rejected",
                        ModelCompletionErrorOrigin::Provider => unreachable!(
                            "Provider failures are handled by the following model branches"
                        ),
                    };
                    let detail = error.to_string();
                    // This is not a Provider outcome. In particular, a
                    // successful response followed by a usage/reasoning Event
                    // persistence error must not poison the Provider circuit,
                    // enter reasoning continuation, or block the Objective as
                    // an unknown model failure. Returning an Activation error
                    // leaves the durable Objective active so its lease/recovery
                    // path can replay after storage recovers.
                    if let Err(state_error) = self
                        .record_model_attempt_terminal_state(
                            session_id,
                            &model_attempt_id,
                            failure_origin,
                            Some(&detail),
                        )
                        .await
                    {
                        tracing::warn!(
                            session_id,
                            attempt_id = %model_attempt_id,
                            error = %state_error,
                            event_code = "orchestrator.model_attempt.runtime_failure_persist_failed",
                            "Could not persist the Model Attempt terminal state after a Runtime failure"
                        );
                    }
                    tracing::error!(
                        session_id,
                        attempt_id = %model_attempt_id,
                        origin = failure_origin,
                        error = %detail,
                        event_code = "orchestrator.model_evaluation.runtime_boundary_failure",
                        "Runtime failure occurred at the model-evaluation boundary and is not classified as a Provider failure"
                    );
                    return Err(error.into_source());
                }
                Err(error) if error.failure().kind == ModelFailureKind::ContextLimit => {
                    let failure = error.failure();
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "context_limit",
                        Some(&failure.to_string()),
                    )
                    .await?;

                    if maintenance_lease.is_none() {
                        maintenance_lease = self.maintenance_gate(&context_id)
                            .claim(maintenance_epoch, true).await?;
                    }
                    maintenance_assignment = Some(crate::context_economics::MaintenanceAssignment::Critical);

                    if bounded_critical_projection {
                        // Even a one-observation view can still be reduced if
                        // the current user message was sent intact.
                        if recovery_observation_limit <= 1 && !expanded_maintenance {
                            return Box::pin(self.publish_runtime_failure(
                                session_id,
                                &model_attempt_id,
                                "critical_maintenance_minimum_projection",
                                &failure,
                                context.parent_session_id.as_deref(),
                                FailedModelRequest::from_completion(&error, &request_policy),
                            ))
                            .await
                            .map(|()| None);
                        }
                        if expanded_maintenance {
                            expanded_maintenance = false;
                        } else {
                            recovery_observation_limit = (recovery_observation_limit / 2).max(1);
                        }
                    } else {
                        let mut recovery_context = self
                            .build_activation_context(
                                &context_id,
                                &bound_activation,
                                &HashSet::new(),
                                Some(&activation_model_alias),
                                selected_input.as_ref(),
                            )
                            .await?;
                        self.context_engine.project_target_directory(&mut recovery_context, &stable_work_tools);
                        recovery_observation_limit = recovery_context.observations.len().max(1);
                        recovery_context.pressure.level = "critical".to_string();
                        recovery_context.pressure.estimated_tokens = recovery_context
                            .pressure
                            .estimated_tokens
                            .max(recovery_context.pressure.hard_limit);
                        recovery_context.turn_budget.context_transactions_limit =
                            CRITICAL_MAINTENANCE_TRANSACTION_SAFETY_LIMIT;
                        recovery_context.turn_budget.context_tx_available =
                            critical_maintenance_transaction_available(
                                recovery_context.turn_budget.context_transactions_used,
                            );
                        critical::attribute_full_view(
                            &mut recovery_context,
                            context_message_prefix,
                            EvaluationContextOverlay {
                                return_binding: Some(&return_binding),
                                evaluation_profile: harness_context.as_ref().map(|h| h.profile.as_str()),
                                harness_binding: harness_context.as_ref().map(|h| h.binding.as_str()),
                                runtime_directive: None,
                                omit_language_card,
                                posture: active_posture,
                            },
                            &base_protocol_messages[0],
                            &tools,
                        )?;
                        critical_recovery_source = Some(recovery_context);
                        bounded_critical_projection = true;
                    }

                    let mut recovery_context = critical_recovery_source
                        .as_ref()
                        .expect("Provider-triggered maintenance source must exist")
                        .clone();
                    let (total, visible) =
                        self.context_engine.apply_critical_maintenance_projection(
                            &mut recovery_context,
                            recovery_observation_limit,
                            CRITICAL_MAINTENANCE_PREVIEW_CHARS,
                        );
                    context = recovery_context;
                    effective_phase = if schedule_receipt {
                        "schedule-receipt"
                    } else {
                        "critical-maintenance"
                    }
                    .to_string();
                    let recovery_overlay = EvaluationContextOverlay {
                        return_binding: Some(&return_binding),
                        evaluation_profile: harness_context
                            .as_ref()
                            .map(|item| item.profile.as_str()),
                        harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
                        runtime_directive: Some((
                            effective_phase.as_str(),
                            if schedule_receipt {
                                SCHEDULE_RECEIPT_PROMPT
                            } else {
                                CRITICAL_MAINTENANCE_PROMPT
                            },
                        )),
                        omit_language_card,
                        posture: active_posture,
                    };
                    full_fallback = None;
                    maintenance_delta = false;
                    delta_reason = DeltaReason::Recovery;
                    prompt_cache_transport_seed_to_persist = None;
                    prompt_cache_lineage_step_to_persist = None;
                    let recovery_system = Message {
                        role: "system".to_string(),
                        content: stable_system_prompt.to_string(),
                        name: None,
                        tool_call_id: None,
                        tool_calls: None,
                    };
                    let scope = (split_state && request_policy.model_alias == activation_model_alias
                        && effective_phase == "critical-maintenance").then(|| critical::maintenance_scope(
                            &request_policy, &thread, &context, recovery_overlay, response_annotations,
                            &recovery_system, &tools,
                        )).transpose()?;
                    base_protocol_messages = vec![
                        recovery_system,
                        critical::maintenance_message(
                            context_message_prefix, &context, recovery_overlay,
                            scope.as_deref().map(|scope| critical::MaintenanceLayout {
                                scope, mind_prefix: None,
                            }),
                        )?,
                    ];
                    protocol_messages = base_protocol_messages.clone();
                    let mut recovery_allowed_tools = self.tool_definitions.clone();
                    retain_context_bound_capability_tools(
                        &mut recovery_allowed_tools,
                        &context.capability_bindings,
                    );
                    if !objective_control_available {
                        recovery_allowed_tools.retain(|tool| !is_objective_bound_tool(&tool.name));
                    }
                    if !objective_amend_available {
                        recovery_allowed_tools
                            .retain(|tool| !is_dialogue_objective_tool(&tool.name));
                    }
                    retain_context_maintenance_tools(
                        &mut recovery_allowed_tools,
                        objective_control_available,
                        objective_amend_available,
                    );
                    restrict_tools_to_scope(&mut recovery_allowed_tools, plan_infer_tools.as_ref());
                    recovery_allowed_tools.push(no_reply_tool_definition());
                    if schedule_receipt {
                        recovery_allowed_tools.retain(|tool| tool.name == NO_REPLY_TOOL_NAME || tool.name == "deliver_message");
                    }
                    allowed_tool_names = recovery_allowed_tools
                        .iter()
                        .map(|tool| tool.name.clone())
                        .collect();
                    // A changed Projection does not rewrite tool definitions;
                    // the updated allowed_tool_names enforces maintenance.
                    request_prompt_measurement = self
                        .count_projected_prompt_tokens(&context, &protocol_messages, &tools)
                        .await;
                    visible_routed_input_ids.clear();
                    protocol_errors = 0;
                    reasoning_continuations = 0;
                    stalled_reasoning_continuations = 0;
                    previous_reasoning_summary = None;
                    reasoning_history.clear();
                    reasoning_provider_continuations.clear();
                    reasoning_provider_continuation_chain_complete = true;
                    interrupted_public_text.clear();
                    tracing::warn!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        total_active_observations = total,
                        projected_observations = visible,
                        projection_limit = recovery_observation_limit,
                        event_code = "orchestrator.context_pressure.maintenance_owner_acquired",
                        "Provider confirmed Context overflow; current Activation acquired sole maintenance ownership"
                    );
                    continue;
                }
                Err(error)
                    if (!error.reasoning_summary.trim().is_empty()
                        || error.provider_continuation.is_some()
                        || !error.partial_text.is_empty()
                        || error.failure().kind == ModelFailureKind::OutputLimit)
                        && (error.partial_text.is_empty() || return_binding.output.is_none())
                        && (error.failure().kind.is_resumable_request_boundary()
                            || error.failure().kind == ModelFailureKind::EmptyResponse) =>
                {
                    let provider_error = error.to_string();
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "continued",
                        Some(&provider_error),
                    )
                    .await?;
                    reasoning_continuations = reasoning_continuations.saturating_add(1);
                    let reasoning_summary = error.reasoning_summary.trim().to_string();
                    let progress_key = continuation_progress_key(&reasoning_summary, error.provider_continuation.as_ref(), &error.partial_text);
                    if previous_reasoning_summary.as_deref() == Some(progress_key.as_str()) {
                        stalled_reasoning_continuations =
                            stalled_reasoning_continuations.saturating_add(1);
                    } else {
                        stalled_reasoning_continuations = 0;
                    }
                    previous_reasoning_summary = Some(progress_key);
                    let checkpoint = ReasoningContinuationCheckpoint {
                        continuation_count: reasoning_continuations,
                        reasoning_chars: reasoning_summary.chars().count(),
                        provider_error: &provider_error,
                        provider_continuation: error.provider_continuation.as_ref(),
                        model_alias: &request_policy.model_alias,
                        partial_text: &error.partial_text,
                        boundary_kind: error.failure().kind,
                    };
                    self.record_reasoning_continuation(session_id, &model_attempt_id, &checkpoint)
                        .await?;
                    let continuation_exhausted = self
                        .orchestrator_config
                        .reasoning_continuation_safety_limit
                        .is_some_and(|limit| reasoning_continuations > limit);
                    let reasoning_stalled =
                        self.orchestrator_config.max_stalled_reasoning_continuations > 0
                            && stalled_reasoning_continuations
                                >= self.orchestrator_config.max_stalled_reasoning_continuations;
                    if continuation_exhausted || reasoning_stalled {
                        let reason = if reasoning_stalled {
                            format!(
                                "reasoning continuation stalled after {} identical segment(s)",
                                stalled_reasoning_continuations
                            )
                        } else {
                            format!(
                                "reasoning continuation exceeded configured limit {}",
                                self.orchestrator_config
                                    .reasoning_continuation_safety_limit
                                    .expect("continuation exhaustion requires a configured limit")
                            )
                        };
                        self.record_reasoning_continuation_exhausted(
                            session_id,
                            &model_attempt_id,
                            reasoning_continuations,
                            stalled_reasoning_continuations,
                            &reason,
                        )
                        .await?;
                        let failure = ModelFailure::new(
                            ModelFailureKind::ReasoningContinuationExhausted,
                            reason,
                        );
                        return Box::pin(self.publish_runtime_failure(
                            session_id,
                            &model_attempt_id,
                            "reasoning_continuation",
                            &failure,
                            context.parent_session_id.as_deref(),
                            FailedModelRequest { configuration_snapshot: None, provider_resource_snapshot: None, policy: &request_policy },
                        ))
                        .await
                        .map(|()| None);
                    }
                    // This is a continuation, not a fresh protocol retry: the
                    // next physical request receives the latest saved
                    // reasoning progress. Keep the configured reasoning level
                    // unchanged so the model can finish its reasoning on its
                    // own terms. Replace older recovery prompts to avoid
                    // repeatedly inflating Context across retries.
                    if !reasoning_summary.is_empty() {
                        reasoning_history.push(reasoning_summary);
                    }
                    // Preserve the complete native reasoning-item
                    // chain. If this boundary has no replayable item, discard
                    // the partial native chain and use every portable summary;
                    // a later item cannot fill the missing causal boundary.
                    if reasoning_provider_continuation_chain_complete {
                        match error.provider_continuation {
                            Some(provider_continuation) if replayable_reasoning(&provider_continuation) => {
                                reasoning_provider_continuations.push(provider_continuation);
                            }
                            _ => {
                                reasoning_provider_continuations.clear();
                                reasoning_provider_continuation_chain_complete = false;
                            }
                        }
                    }
                    if !error.partial_text.is_empty() {
                        interrupted_public_text.push_str(&error.partial_text);
                    }
                    protocol_messages = base_protocol_messages.clone();
                    append_reasoning_continuation_input(
                        &mut protocol_messages,
                        &reasoning_provider_continuations,
                        reasoning_provider_continuation_chain_complete,
                        &reasoning_history,
                        &interrupted_public_text,
                    )?;
                    continue;
                }
                Err(error) if error.failure().kind == ModelFailureKind::SafetyRefusal => {
                    let failure = error.failure();
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "safety_refusal",
                        Some(&failure.to_string()),
                    )
                    .await?;
                    safety_refusal_retries = safety_refusal_retries.saturating_add(1);
                    if safety_refusal_retries > MAX_SAFETY_REFUSAL_RECOVERY_RETRIES {
                        return Box::pin(self.publish_runtime_failure(
                            session_id,
                            &model_attempt_id,
                            "safety_refusal",
                            &failure,
                            context.parent_session_id.as_deref(),
                            FailedModelRequest::from_completion(&error, &request_policy),
                        ))
                        .await
                        .map(|()| None);
                    }

                    let recovery_limit = safety_refusal_recovery_limit
                        .map(|limit: usize| (limit / 2).max(1))
                        .unwrap_or(SAFETY_REFUSAL_RECOVERY_OBSERVATIONS);
                    safety_refusal_recovery_limit = Some(recovery_limit);
                    let mut recovery_context = self
                        .build_activation_context(
                            &context_id,
                            &bound_activation,
                            &HashSet::new(),
                            Some(&activation_model_alias),
                            selected_input.as_ref(),
                        )
                        .await?;
                    self.context_engine.project_target_directory(&mut recovery_context, &stable_work_tools);
                    let recovery_model_alias = error
                        .model_configuration_snapshot()
                        .map(|(_, binding)| binding.requested_alias.as_str())
                        .unwrap_or(activation_model_alias.as_str());
                    let recovery_state = safety_refusal_recovery_state(
                        &recovery_context,
                        recovery_limit,
                        recovery_model_alias,
                    );
                    self.record_safety_refusal_recovery_state(
                        session_id,
                        &model_attempt_id,
                        &recovery_state,
                        false,
                    )
                    .await?;
                    safety_refusal_recovery_canary = None;
                    let (total, visible) = self
                        .context_engine
                        .apply_safety_refusal_recovery_projection(
                            &mut recovery_context,
                            recovery_limit,
                            CRITICAL_MAINTENANCE_PREVIEW_CHARS,
                        );
                    context = recovery_context;
                    let recovery_overlay = EvaluationContextOverlay {
                        return_binding: Some(&return_binding),
                        evaluation_profile: harness_context
                            .as_ref()
                            .map(|item| item.profile.as_str()),
                        harness_binding: harness_context.as_ref().map(|item| item.binding.as_str()),
                        runtime_directive: Some((
                            "safety-refusal-recovery",
                            SAFETY_REFUSAL_RECOVERY_PROMPT,
                        )),
                        omit_language_card,
                        posture: active_posture,
                    };
                    full_fallback = None;
                    maintenance_delta = false;
                    delta_reason = DeltaReason::Recovery;
                    prompt_cache_transport_seed_to_persist = None;
                    prompt_cache_lineage_step_to_persist = None;
                    base_protocol_messages[1] = compose_segmented_context_message(
                        context_message_prefix,
                        &context.sexpr,
                        recovery_overlay,
                    )?;
                    protocol_messages = base_protocol_messages.clone();
                    request_prompt_measurement = self
                        .count_projected_prompt_tokens(&context, &protocol_messages, &tools)
                        .await;
                    visible_routed_input_ids.clear();
                    reasoning_continuations = 0;
                    stalled_reasoning_continuations = 0;
                    previous_reasoning_summary = None;
                    reasoning_history.clear();
                    reasoning_provider_continuations.clear();
                    reasoning_provider_continuation_chain_complete = true;
                    interrupted_public_text.clear();
                    tracing::warn!(
                        context_id = %context_id,
                        session_id,
                        activation_id = %activation.id,
                        total_active_observations = total,
                        projected_observations = visible,
                        projection_limit = recovery_limit,
                        refusal_retry = safety_refusal_retries,
                        event_code = "orchestrator.safety_refusal.recovery_projection_enabled",
                        "Provider explicitly refused this evidence combination; retrying from the current causal root and recent evidence instead of replaying the identical historical Inbox"
                    );
                    continue;
                }
                Err(error) if error.failure().kind == ModelFailureKind::EmptyResponse => {
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "protocol_invalid",
                        Some(EMPTY_RESPONSE_DETAIL),
                    )
                    .await?;
                    protocol_errors += 1;
                    self.record_response_protocol_error(
                        session_id,
                        &model_attempt_id,
                        protocol_errors,
                        "empty",
                        "Model returned an empty response",
                        None,
                    )
                    .await?;
                    if protocol_errors > MAX_RESPONSE_PROTOCOL_RETRIES {
                        return self
                            .publish_response_protocol_failure(
                                session_id,
                                &model_attempt_id,
                                context.parent_session_id.as_deref(),
                            )
                            .await
                            .map(|()| None);
                    }
                    protocol_messages = base_protocol_messages.clone();
                    append_response_protocol_correction_input(
                        &mut protocol_messages,
                        None,
                        None,
                        "Model returned an empty response",
                    )?;
                    continue;
                }
                Err(error) => {
                    let provider_error = error.to_string();
                    let failure = error.failure();
                    self.record_model_attempt_terminal_state(
                        session_id,
                        &model_attempt_id,
                        "failed",
                        Some(&provider_error),
                    )
                    .await?;
                    return Box::pin(self.publish_runtime_failure(
                        session_id,
                        &model_attempt_id,
                        "llm_completion",
                        &failure,
                        context.parent_session_id.as_deref(),
                        FailedModelRequest::from_completion(&error, &request_policy),
                    ))
                    .await
                    .map(|()| None);
                }
            };

            let native_arguments = annotation_bundle
                .as_ref()
                .is_some_and(|bundle| bundle.native_response.is_some());
            let explicit_morph = if response
                .tool_calls
                .iter()
                .any(|call| call.func_name == MORPH_TOOL_NAME)
            {
                Some(classify_morph_call(&response, native_arguments))
            } else {
                None
            };
            let implicit_work_trigger = explicit_morph.is_none()
                && active_posture == SessionPosture::Chat
                && effective_phase != "final-reply"
                && context.pressure.level != "critical"
                && response
                    .tool_calls
                    .iter()
                    .any(|call| !is_chat_cognitive_tool(&call.func_name));
            let chat_escalation = if matches!(explicit_morph, Some(Ok(Some(_))))
                && active_posture == SessionPosture::Chat
                && allowed_tool_names.contains(MORPH_TOOL_NAME)
            {
                let reason = match explicit_morph {
                    Some(Ok(Some(ref reason))) => reason.clone(),
                    _ => unreachable!(),
                };
                Some((true, false, reason))
            } else if implicit_work_trigger {
                let requested_tools = response
                    .tool_calls
                    .iter()
                    .map(|call| call.func_name.as_str())
                    .collect::<Vec<_>>()
                    .join(",");
                let all_work_admitted = response.tool_calls.iter().all(|call| {
                    work_allowed_tools
                        .iter()
                        .any(|tool| tool.name == call.func_name)
                });
                Some((false, all_work_admitted, requested_tools))
            } else {
                None
            };
            if let Some((is_explicit, execute_directly, detail)) = chat_escalation {
                maintenance_delta = false;
                delta_reason = DeltaReason::WorkEscalation;
                prompt_cache_transport_seed_to_persist = None;
                prompt_cache_lineage_step_to_persist = None;
                if let Some(fallback) = full_fallback.take() {
                    fallback.restore(
                        &mut base_protocol_messages, &mut protocol_messages,
                        &mut visible_routed_input_ids, &mut visible_routed_input_sequence_upper_bound,
                    );
                }
                let trigger = if is_explicit {
                    "explicit_morph"
                } else if execute_directly {
                    "implicit_tool_call_direct"
                } else {
                    "implicit_tool_call_reprompt"
                };
                self.checkpoint_posture(session_id, &attempt_id, upgrade_id.clone(),
                    SessionPosture::Work, trigger).await?;
                posture_reason = trigger;
                active_posture = SessionPosture::Work;
                morphed_this_activation = true;
                let morph_count = {
                    let mut entry = self.session_postures.entry(heat_key.clone()).or_default();
                    entry.morph_count = entry.morph_count.saturating_add(1);
                    entry.morph_count
                };
                tracing::info!(
                    session_id,
                    activation_id = %activation.id,
                    trigger,
                    detail = %detail,
                    event_code = "orchestrator.session_posture.morphed",
                    "Switched session posture from chat to work in place"
                );
                self.record_session_posture_changed(
                    session_id,
                    Some(&model_attempt_id),
                    SessionPosture::Chat,
                    SessionPosture::Work,
                    trigger,
                    &detail,
                    morph_count,
                )
                .await;
                if !work_tools_route_projected {
                    self.project_route_tool_definitions(
                        &mut stable_work_tools,
                        &context_id,
                        session_id,
                        &thread,
                        &activation.id,
                    )
                    .await;
                    work_tools_route_projected = true;
                }
                tools = stable_work_tools.clone();
                allowed_tool_names = work_allowed_tools
                    .iter()
                    .map(|tool| tool.name.clone())
                    .collect();
                if execute_directly {
                    if let Some(existing_bundle) = annotation_bundle.as_ref() {
                        if let Some(existing_evidence) = existing_bundle.native_response.as_ref() {
                            let mut work_evidence = existing_evidence.clone();
                            for tool in &stable_work_tools {
                                if tool.name != "deliver_message"
                                    && tool.name != MORPH_TOOL_NAME
                                    && !work_evidence
                                        .binding
                                        .metadata_tools
                                        .iter()
                                        .any(|name| name == &tool.name)
                                {
                                    work_evidence.binding.metadata_tools.push(tool.name.clone());
                                }
                            }
                            let raw_response = existing_bundle.raw_response.clone();
                            match Box::pin(self.normalize_delivery_for_attempt(
                                &attempt_id,
                                &model_attempt_id,
                                &thread,
                                &context,
                                &request_context_view_manifest,
                                &visible_routed_input_ids,
                                &raw_response,
                                Some(&work_evidence),
                                None,
                            ))
                            .await?
                            {
                                Ok((mut execution_response, bundle)) => {
                                    if !restored_public_prefix.is_empty() {
                                        execution_response.content = format!(
                                            "{restored_public_prefix}{}",
                                            execution_response.content
                                        );
                                    }
                                    response = execution_response;
                                    annotation_bundle = Some(bundle);
                                }
                                Err(error) => {
                                    self.record_model_attempt_terminal_state(
                                        session_id,
                                        &model_attempt_id,
                                        "protocol_invalid",
                                        Some("Invalid Session IO return contract"),
                                    )
                                    .await?;
                                    self.record_response_protocol_error(
                                        session_id,
                                        &model_attempt_id,
                                        1,
                                        "session_io_return",
                                        &error.to_string(),
                                        Some(&raw_response),
                                    )
                                    .await?;
                                    return Box::pin(self.publish_response_return_protocol_failure(
                                        session_id,
                                        &model_attempt_id,
                                        context.parent_session_id.as_deref(),
                                    ))
                                    .await
                                    .map(|()| None);
                                }
                            }
                        }
                    }
                }
                if !execute_directly {
                    stable_system_prompt =
                        format_posture_system_prompt(prompt_mode, SessionPosture::Work, custom_rule, self.context_engine.tool_guidance.get())?;
                    let work_context_msg = {
                        let work_overlay = EvaluationContextOverlay {
                            return_binding: Some(&return_binding),
                            evaluation_profile: harness_context
                                .as_ref()
                                .map(|item| item.profile.as_str()),
                            harness_binding: harness_context
                                .as_ref()
                                .map(|item| item.binding.as_str()),
                            runtime_directive: model_directive
                                .as_ref()
                                .map(|(phase, prompt)| (phase.as_str(), *prompt)),
                            omit_language_card,
                            posture: SessionPosture::Work,
                        };
                        prompts::compose_scheduled_context_message(
                            context_message_prefix,
                            &context.sexpr,
                            work_overlay,
                            defer_warning,
                        )?
                    };
                    base_protocol_messages[0].content = stable_system_prompt.clone();
                    base_protocol_messages[1] = work_context_msg;
                    // Replace only the exact canonical batch. A correction,
                    // recovery suffix or different model must keep its Full
                    // protocol, including native call/result pairs.
                    if let Some(mut batch) = promotion_batch.take().filter(|_| {
                        request_policy.model_alias == activation_model_alias
                            && protocol_errors == 0
                            && !bounded_critical_projection
                            && !continuation_messages.iter().any(|message|
                                message.name.as_deref() == Some(crate::llm::PROVIDER_CONTINUATION_MESSAGE_NAME))
                            && self.client.prefers_structured_delta_cache_transport(Some(&request_policy.model_alias))
                            && base_protocol_messages[2..].iter().eq(
                                retained_images.iter().map(|(_, image)| image).chain(&continuation_messages)
                            )
                    }) {
                        let work_legacy_digest = prompt_cache_transport_contract_digest_with_custom(
                            &request_policy.model_alias,
                            &request_policy.reasoning_effort,
                            &effective_phase,
                            &base_protocol_messages[0],
                            &tools,
                            context.custom.as_ref(),
                        );
                        let work_contract_digest = if response_annotations.is_off() {
                            work_legacy_digest.clone()
                        } else {
                            receipt_cache_contract_digest(
                                work_legacy_digest.clone(),
                                response_annotations,
                                &response_annotations::ExecutionScope {
                                    execution_id: thread.id.clone(),
                                    generation: thread.generation,
                                },
                                &receipt_cache_owner_binding(&thread),
                            )
                        };
                        let work_inputs = SessionDeltaContractInputs {
                            legacy_contract_digest: &work_legacy_digest,
                            agent_id: &thread.agent_id,
                            context_id: &context_id,
                            session_id,
                            initiating_principal_id: thread
                                .initiating_principal_id
                                .as_deref(),
                            posture: SessionPosture::Work,
                            omit_language_card,
                            response_annotations,
                            harness_profile: harness_context
                                .as_ref()
                                .map(|item| item.profile.as_str()),
                            harness_binding: harness_context
                                .as_ref()
                                .map(|item| item.binding.as_str()),
                            runtime_directive: model_directive
                                .as_ref()
                                .map(|(phase, prompt)| (phase.as_str(), *prompt)),
                            return_binding: &return_binding,
                            capability_bindings: &context.capability_bindings,
                            execution_targets: &context.execution_targets,
                            execution_target_access: &context.execution_target_access,
                            evaluation_model_policy: &context.evaluation_model_policy,
                        };
                        let work_session_digest = bind_user_text_projection(
                            session_delta_contract_digest(&work_inputs),
                            &context.observations, &mut prompt_cache_context_observations,
                        );
                        let work_session_dir_fp =
                            session_directory_structural_fingerprint(&context.sessions, session_id);
                        let work_obs_state_fp = context_section_fingerprint(
                            &base_protocol_messages[1],
                            context_message_prefix,
                            "observation-state",
                        )?;
                        let (work_base, work_receipts) = delta_context_projection(&base_protocol_messages[1])?;
                        if !batch.is_empty() {
                            let mut known = extract_known_format_definition_refs(
                                &work_base, context_message_prefix, &[],
                            );
                            strip_known_format_definitions_from_deltas(&mut batch, &mut known, false);
                        }
                        let work_delta_msg = if split_state {
                            let scope = delta_provider_scope(&work_inputs, &work_session_digest);
                            split_state_delta_message(&work_base, &batch, work_receipts.as_ref(), &scope, None)?
                        } else {
                            structured_context_delta_message(&work_base, &batch, work_receipts.as_ref())?
                        };
                        let encoded = continuation.delta_request(
                            &base_protocol_messages[0], work_delta_msg, &batch, &retained_images,
                        );
                        let can_adopt_work_seed = {
                            let work_baseline = self
                                .count_encoding_tokens(
                                    &context,
                                    &base_protocol_messages,
                                    &tools,
                                    &request_policy.model_alias,
                                )
                                .await;
                            self.measure_receipt_delta_candidate(
                                &context,
                                &encoded,
                                &tools,
                                &request_policy.model_alias,
                                work_baseline.as_ref(),
                            )
                            .await
                            .is_some()
                        };
                        if can_adopt_work_seed {
                            let work_seed = prompt_cache_transport_seed(
                                work_contract_digest.clone(),
                                &work_base,
                                context
                                    .observations
                                    .iter()
                                    .map(|observation| observation.id.clone())
                                    .collect(),
                                batch.clone(),
                            )
                            .with_session_metadata(PromptCacheSessionSeedMetadata {
                                session_contract_digest: Some(work_session_digest),
                                root_turn_id: Some(activation.root_turn_id.clone()),
                                context_version: Some(context.state.version),
                                session_directory_fingerprint: Some(work_session_dir_fp),
                                observation_state_fingerprint: Some(work_obs_state_fp),
                                pressure_level: Some(projected_pressure.to_owned()),
                                seed_max_observation_sequence: context
                                    .observations
                                    .iter()
                                    .map(|observation| observation.sequence)
                                    .max(),
                            });
                            prompt_cache_transport_seed_to_persist = Some(work_seed);
                            seed_request_index = model_request_index;
                            continuation.structured_deltas = batch;
                            // Late binding and budget fallback must restore the
                            // native batch and retain the morph exchange once.
                            full_fallback = Some(DeltaFallback::capture(
                                &request_policy, &mut base_protocol_messages, encoded, false, HashSet::new(),
                                visible_routed_input_sequence_upper_bound, visible_routed_input_sequence_upper_bound,
                            ));
                            tracing::info!(
                                context_id = %context_id,
                                session_id,
                                activation_id = %activation.id,
                                contract_digest = %work_contract_digest,
                                event_code = "orchestrator.prompt_cache.structured_delta_morphed_work_seed",
                                "Rebuilt a clean Work-posture Structured ContextDelta seed after in-place morph escalation"
                            );
                        }
                    }
                    protocol_messages = base_protocol_messages.clone();
                    if is_explicit {
                        if let Some(provider_continuation) = provider_continuation {
                            protocol_messages.push(provider_continuation_message(
                                provider_continuation,
                            )?);
                        }
                        let protocol_text = annotation_bundle
                            .as_ref()
                            .map(|bundle| bundle.raw_response.content.clone())
                            .unwrap_or_else(|| response.content.clone());
                        let protocol_calls = annotation_bundle
                            .as_ref()
                            .map(annotation_raw_tool_calls)
                            .unwrap_or_else(|| {
                                response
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
                                    .collect()
                            });
                        protocol_messages.push(Message {
                            role: "assistant".to_string(),
                            content: protocol_text,
                            name: None,
                            tool_call_id: None,
                            tool_calls: Some(protocol_calls.clone()),
                        });
                        let mut morph_receipt_obj = json!({
                            "status": "morphed",
                            "from": "chat",
                            "to": "work",
                            "reason": detail,
                            "next_step": "Full work contracts and tool schemas are now loaded; invoke the required work tool(s) using their exact schemas.",
                        });
                        if !response_annotations.is_off() {
                            morph_receipt_obj["annotations"] = json!(
                                "enabled: include the `_morphz` annotation object on every applicable non-control work tool call per application-format-definitions and each tool schema."
                            );
                        }
                        let morph_receipt = morph_receipt_obj.to_string();
                        for call in &protocol_calls {
                            protocol_messages.push(Message {
                                role: "tool".to_string(),
                                content: morph_receipt.clone(),
                                name: None,
                                tool_call_id: Some(call.id.clone()),
                                tool_calls: None,
                            });
                        }
                    } else {
                        let implicit_notice = if response_annotations.is_off() {
                            "Posture automatically switched from chat to work after a work tool was requested; full work contracts and tool schemas are now loaded. Proceed with the required tool call(s) using their exact schemas."
                        } else {
                            "Posture automatically switched from chat to work after a work tool was requested; full work contracts and tool schemas are now loaded. Proceed with the required tool call(s) using their exact schemas, including the enabled `_morphz` annotation object on every applicable non-control work tool call."
                        };
                        protocol_messages.push(Message {
                            role: "user".to_string(),
                            content: implicit_notice.to_string(),
                            name: None,
                            tool_call_id: None,
                            tool_calls: None,
                        });
                    }
                    base_protocol_messages = protocol_messages.clone();
                    request_prompt_measurement = self
                        .count_projected_prompt_tokens(&context, &protocol_messages, &tools)
                        .await;
                    continue;
                }
            }
            let classification = match explicit_morph {
                Some(Err(error)) => Err(error),
                Some(Ok(Some(_))) => Err(
                    "morph is only valid in chat posture outside critical maintenance or final-reply"
                        .to_string(),
                ),
                Some(Ok(None)) | None => Ok(()),
            }
            .and_then(|_| tx_completion::validate_batch(annotation_bundle.as_ref()))
            .and_then(|_| validate_schedule_tx_response(&response, native_arguments))
                .and_then(|_| validate_objective_completion_call(&response, native_arguments))
                .and_then(|_| classify_terminal_response(&response, native_arguments))
                .and_then(|decision| {
                    if matches!(decision, Some(TerminalDecision::UserInput(_))) && !allowed_tool_names.contains(crate::user_input::TOOL_NAME) {
                        Err("request_user_input is not available in this execution route or phase".into())
                    } else { Ok(decision) }
                })
                .and_then(|decision| {
                    validate_objective_closure_review_response(
                        initial_objective_closure_review && !completion_prepared,
                        decision,
                    )
                })
                .and_then(|decision| {
                    validate_final_reply_response(
                        &effective_phase,
                        objective_control_available,
                        &response,
                        decision,
                    )
                });
            match classification {
                Ok(None) if !completion_prepared && completed_objective_update_call(&response, native_arguments) => {
                    let protocol_text = annotation_bundle.as_ref()
                        .map(|bundle| bundle.raw_response.content.clone())
                        .unwrap_or_else(|| response.content.clone());
                    let call = response.tool_calls[0].clone();
                    let protocol_call = crate::llm::ToolCall {
                        id: call.id.clone(),
                        r#type: call.r#type.clone(),
                        function: crate::llm::FunctionCall {
                            name: call.func_name.clone(),
                            arguments: call.arguments.clone(),
                        },
                    };
                    // Keep every tool-execution branch behind the same heap
                    // boundary. Linux test workers use a smaller default
                    // stack than the process main thread, and leaving this
                    // branch inline still made the enclosing Evaluation
                    // future exceed that stack even though the required-
                    // coordination branch was already boxed.
                    let outcome = Box::pin(self.execute_tool_calls(
                        session_id,
                        &attempt_id,
                        response,
                        &effective_phase,
                        ToolExecutionOptions {
                            result_budget_chars: Some(result_budget_chars),
                            response_annotation_bundle: annotation_bundle.clone(),
                            context_tx_allowed: false,
                            context_tx_cooldown: false,
                            wake_on_output: false,
                            plan_execution_id: None,
                            continuation_tool_calls:
                                annotation_bundle.as_ref().map(annotation_raw_tool_calls),
                            allowed_tool_names: allowed_tool_names.clone(),
                            record_assistant_call: true,
                            model_attempt_id: Some(model_attempt_id.clone()),
                            calling_model: Some(request_policy.model_alias.clone()),
                            provider_continuation: provider_continuation.clone(),
                            prompt_cache_transport_seed: None,
                            prompt_cache_lineage_step: None,
                            context_view_manifest: Some(request_context_view_manifest.clone()),
                            harness_functions: harness_function_sources.clone(),
                            harness_types: harness_type_sources.clone(),
                        },
                    ))
                    .await?;
                    let outputs=outcome.outputs;
                    let output=outputs.iter().find(|output|output.payload.get("tool_call_id").and_then(serde_json::Value::as_str)==Some(protocol_call.id.as_str()))
                        .ok_or("Objective completion tool produced no matching persistent result")?;
                    if let Some(provider_continuation)=provider_continuation {
                        protocol_messages.push(provider_continuation_message(provider_continuation)?);
                    }
                    let protocol_calls=annotation_bundle.as_ref().map(annotation_raw_tool_calls).unwrap_or_else(||vec![protocol_call.clone()]);
                    protocol_messages.push(Message{
                        role:"assistant".into(),content:protocol_text,
                        name:None,tool_call_id:None,tool_calls:Some(protocol_calls.clone()),
                    });
                    for call in &protocol_calls {
                        let receipt=outputs.iter().find(|output|output.payload.get("tool_call_id").and_then(serde_json::Value::as_str)==Some(call.id.as_str()))
                            .ok_or("Native call is missing its actual IO/work receipt")?;
                        protocol_messages.push(self.standard_tool_result_message(call,receipt));
                        visible_routed_input_ids.insert(receipt.id.clone());
                        visible_routed_input_sequence_upper_bound=visible_routed_input_sequence_upper_bound.max(receipt.sequence.unwrap_or(0));
                    }
                    if annotation_bundle.as_ref().is_some_and(annotation_uses_value_effects) {
                        protocol_messages.push(self.session_io_result_message(&protocol_call, output));
                        visible_routed_input_ids.insert(output.id.clone());
                        visible_routed_input_sequence_upper_bound=visible_routed_input_sequence_upper_bound.max(output.sequence.unwrap_or(0));
                    }
                    let completion_committed = output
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
                    if completion_committed {
                        completion_prepared = true;
                        effective_phase = "objective-finalization".to_string();
                        allowed_tool_names = HashSet::from([NO_REPLY_TOOL_NAME.to_string(), "deliver_message".into()]);
                        protocol_messages.push(Message {
                            role: "user".to_string(),
                            content: OBJECTIVE_FINALIZATION_PROMPT.to_string(),
                            name: None,
                            tool_call_id: None,
                            tool_calls: None,
                        });
                    } else {
                        protocol_messages.push(Message {
                            role: "user".to_string(),
                            content: "The Objective completion request did not enter finalizing; reassess using the tool receipt and latest revision.".to_string(),
                            name: None,
                            tool_call_id: None,
                            tool_calls: None,
                        });
                    }
                    base_protocol_messages = protocol_messages.clone();
                    continue;
                }
                Ok(Some(decision @ TerminalDecision::NoReply(NoReplyMode::Wait { .. }))) => {
                    let active_root_tasks = self
                        .owed_background_jobs_for_thread(
                            session_id,
                            &activation.context_id,
                            &thread,
                        )
                        .await?;
                    let pending_schedules = session_store
                        .list_schedules(Some(&thread.id), Some(ScheduleStatus::Queued))
                        .await?
                        .len();
                    // Group settlement atomically closes the Group and adds
                    // its owner's Signal. Read the Group before the mailbox:
                    // either the still-open fact or its newly queued wake is
                    // visible across that commit boundary.
                    let has_pending_thread_group =
                        has_pending_owned_thread_group(session_store.as_ref(), activation).await?;
                    // Settlement commits the child status and parent signal together.
                    // Read the live route before the mailbox to cover that transition.
                    let attached = thread_kind == "execution"
                        && session_store.has_pending_attached_delegation(activation).await?;
                    let pending_routed_inputs = self.pending_routed_inputs(activation).await?;
                    if thread_kind != "execution"
                        || (active_root_tasks == 0
                            && pending_schedules == 0
                            && !has_pending_thread_group
                            && !attached
                            && pending_routed_inputs == 0)
                    {
                        let reason = if thread_kind != "execution" {
                            "no_reply(mode=wait) was rejected: the current Thread is not an Execution Thread that can suspend while waiting for a physical event. Reply to the current Session directly (or use mode=silent when intentional); if you need follow-up after another running Thread finishes, call schedule_tx with op=spawn, lifetime=detached, and after=[\"<thread_id>\"] (without delay_seconds) first, then acknowledge in this Session"
                        } else {
                            "no_reply(mode=wait) was rejected: this Thread has no running background task, attached Sub Agent, queued schedule, open owned Thread Group, or pending event. To wait for another running Thread in this Context to complete, call schedule_tx with op=enqueue (on this thread_id) and after=[\"<thread_id>\"] without delay_seconds instead of polling; otherwise handle completed/failed results, reply, continue acting, or use mode=silent only when silence is genuinely intended"
                        };
                        protocol_errors += 1;
                        self.record_response_protocol_error(
                            session_id,
                            &model_attempt_id,
                            protocol_errors,
                            "invalid_wait",
                            reason,
                            Some(&response),
                        )
                        .await?;
                        if protocol_errors > MAX_RESPONSE_PROTOCOL_RETRIES {
                            return self
                                .publish_response_protocol_failure(
                                    session_id,
                                    &model_attempt_id,
                                    context.parent_session_id.as_deref(),
                                )
                                .await
                                .map(|()| None);
                        }
                        protocol_messages = base_protocol_messages.clone();
                        append_response_protocol_correction_input(
                            &mut protocol_messages,
                            provider_continuation.as_ref(),
                            Some(
                                annotation_bundle
                                    .as_ref()
                                    .map(|bundle| &bundle.raw_response)
                                    .unwrap_or(&response),
                            ),
                            reason,
                        )?;
                        continue;
                    }
                    waiting_on_delegation = attached;
                    break (
                        response,
                        Some(decision),
                        model_attempt_id,
                        provider_continuation,
                        request_context_view_manifest,
                        result_budget_chars,
                        annotation_bundle,
                    );
                }
                Ok(decision) => {
                    break (
                        response,
                        decision,
                        model_attempt_id,
                        provider_continuation,
                        request_context_view_manifest,
                        result_budget_chars,
                        annotation_bundle,
                    )
                }
                Err(reason) => {
                    protocol_errors += 1;
                    self.record_response_protocol_error(
                        session_id,
                        &model_attempt_id,
                        protocol_errors,
                        "invalid",
                        &reason,
                        Some(&response),
                    )
                    .await?;
                    if protocol_errors > MAX_RESPONSE_PROTOCOL_RETRIES {
                        return self
                            .publish_response_protocol_failure(
                                session_id,
                                &model_attempt_id,
                                context.parent_session_id.as_deref(),
                            )
                            .await
                            .map(|()| None);
                    }
                    protocol_messages = base_protocol_messages.clone();
                    append_response_protocol_correction_input(
                        &mut protocol_messages,
                        provider_continuation.as_ref(),
                        Some(
                            annotation_bundle
                                .as_ref()
                                .map(|bundle| &bundle.raw_response)
                                .unwrap_or(&response),
                        ),
                        &reason,
                    )?;
                }
            }
        };

        // The model response has not been committed as an Action yet. A
        // durable human correction takes precedence here; never cancel or
        // replay a Job that has already crossed its side-effect boundary.
        if self
            .yield_to_pending_input(
                activation,
                &thread.id,
                &terminal_model_attempt_id,
                &response.content,
            )
            .await?
        {
            return Ok(None);
        }

        if let Some(state) = safety_refusal_recovery_canary.take() {
            self.record_safety_refusal_recovery_state(
                session_id,
                &terminal_model_attempt_id,
                &state,
                true,
            )
            .await?;
            tracing::info!(
                context_id = %context_id,
                session_id,
                activation_id = %activation.id,
                event_code = "orchestrator.safety_refusal.recovery_cleared",
                "Full-Context canary produced a valid response boundary; cleared the durable safety-refusal recovery projection"
            );
        }

        if let Some(decision) = terminal_decision {
            if let TerminalDecision::UserInput(request) = &decision {
                let call_id = self.record_terminal_response(session_id, &attempt_id, &effective_phase,
                    &response, &decision, TerminalResponseEvidence {
                        direct_reply: false,
                        model_attempt_id: &terminal_model_attempt_id,
                        annotation_bundle: terminal_response_annotations.as_ref(),
                        context_view_manifest: &terminal_context_view_manifest,
                        provider_continuation: terminal_provider_continuation.as_ref(),
                        prompt_cache_transport_seed: prompt_cache_transport_seed_to_persist.as_ref(),
                        prompt_cache_lineage_step: prompt_cache_lineage_step_to_persist.as_ref(),
                    }).await?;
                let call = self.context_engine.find_event(&activation.context_id, &call_id).await?
                    .ok_or("Question native-call boundary is not durable")?;
                // Keep the question outcome's state machine off the already
                // large Evaluation frame on ordinary Tokio worker stacks.
                Box::pin(self.publish_user_input_request(activation, &thread, &call, request)).await?;
                self.record_work_activity(&heat_key, accepted_sequence, delta_boundary);
                if let Some(lease) = dialogue_lease.as_mut() { lease.release(); }
                return Ok(None);
            }
            // A lifecycle control does not silence a progress explanation.
            // Preserve the model's text as progress while the independently
            // validated control decides waiting or non-delivery of a final reply.
            if matches!(decision, TerminalDecision::NoReply(_))
                && !response.content.trim().is_empty()
            {
                self.publish_progress(session_id, &attempt_id, response.content.clone())
                    .await?;
            }
            let active_root_tasks = self
                .owed_background_jobs_for_thread(session_id, &activation.context_id, &thread)
                .await?;
            let pending_schedules = session_store
                .list_schedules(Some(&thread.id), Some(ScheduleStatus::Queued))
                .await?
                .len();
            let has_pending_thread_group =
                has_pending_owned_thread_group(session_store.as_ref(), activation).await?;
            let pending_routed_inputs = self.pending_routed_inputs(activation).await?;
            let explicit_wait = decision.wait_spec().is_some();
            let (mut wait_secs, wait_explicitly_requested) = decision
                .wait_spec()
                .unwrap_or((DEFAULT_NO_REPLY_WAIT_SECS, false));
            if !wait_explicitly_requested
                && has_pending_thread_group
                && active_root_tasks == 0
                && pending_schedules == 0
                && pending_routed_inputs == 0
            {
                if let Some(scheduled_wait) =
                    owned_group_next_schedule_wait_secs(session_store.as_ref(), activation).await?
                {
                    wait_secs = wait_secs.max(scheduled_wait);
                }
            }
            if !completion_prepared
                && (explicit_wait
                    || (thread_kind != "dialogue_turn"
                        && (active_root_tasks > 0
                            || pending_schedules > 0
                            || has_pending_thread_group
                            || pending_routed_inputs > 0)))
            {
                let mut waiting_annotations = terminal_response_annotations.as_ref();
                if let TerminalDecision::Deliver(content) = &decision {
                    // `reply(deliver)` is the model's own judgement that the
                    // turn is answered, and yielding does not overrule it.
                    // Reporting it as progress instead left a finished answer
                    // looking interim for good whenever the Agent had started a
                    // long-lived process: a dev server never exits, so the
                    // follow-up that the downgrade implied could never arrive.
                    //
                    // The question here is whether a person is waiting on this
                    // turn, not how a finished Execution result would be
                    // routed: `execution_result_is_interactive` answers the
                    // latter and reports false as soon as the Thread holds a
                    // detached job, which is exactly the case this fixes.
                    // Work rooted in anything but a user message has no one
                    // waiting, so it keeps reporting progress.
                    let answers_a_waiting_user = self
                        .context_engine
                        .find_event(&activation.context_id, &activation.root_turn_id)
                        .await?
                        .is_some_and(|root| crate::event::is_input_event(&root));
                    if answers_a_waiting_user {
                        // Persist the response at the interactive delivery
                        // boundary, independently of any remaining owned work.
                        // A completed Thread needs no wait; an attached Group
                        // may still need one without duplicating this source.
                        // Off keeps its original Event and lifecycle behavior.
                        if terminal_response_annotations.is_some() {
                            self.record_terminal_response(
                                session_id,
                                &attempt_id,
                                &effective_phase,
                                &response,
                                &decision,
                                TerminalResponseEvidence {
                                    direct_reply: true,
                                    model_attempt_id: &terminal_model_attempt_id,
                                    annotation_bundle: terminal_response_annotations.as_ref(),
                                    context_view_manifest: &terminal_context_view_manifest,
                                    provider_continuation: terminal_provider_continuation.as_ref(),
                                    prompt_cache_transport_seed: prompt_cache_transport_seed_to_persist.as_ref(),
                                    prompt_cache_lineage_step: prompt_cache_lineage_step_to_persist.as_ref(),
                                },
                            )
                            .await?;
                            // Delivery may leave an attached child Group open.
                            // Its subsequent wait is a lifecycle fact, not a
                            // second publication of this same model response.
                            waiting_annotations = None;
                        }
                        self.publish_reply_for_model_attempt(
                            session_id,
                            &attempt_id,
                            Some(&terminal_model_attempt_id),
                            content.clone(),
                            context.parent_session_id.as_deref(),
                        )
                        .await?;
                    } else {
                        self.publish_progress(session_id, &attempt_id, content.clone())
                            .await?;
                    }
                }
                self.yield_thread(
                    session_id,
                    &attempt_id,
                    decision.disposition(),
                    ThreadYieldState {
                        active_background_tasks: active_root_tasks,
                        pending_schedules,
                        has_pending_thread_group,
                        waiting_on_delegation,
                        pending_routed_inputs,
                        wait_secs,
                        wait_explicitly_requested,
                    },
                    &response,
                    TerminalResponseEvidence {
                        direct_reply: false,
                        model_attempt_id: &terminal_model_attempt_id,
                        annotation_bundle: waiting_annotations,
                        context_view_manifest: &terminal_context_view_manifest,
                        provider_continuation: terminal_provider_continuation.as_ref(),
                        prompt_cache_transport_seed: None,
                        // A wait has no assistant_call. Commit the already sent
                        // step with the timer, never a second copy of a delivery.
                        prompt_cache_lineage_step: prompt_cache_lineage_step_to_persist
                            .as_ref().filter(|_| split_state && explicit_wait),
                    },
                )
                .await?;
                if let Some(lease) = dialogue_lease.as_mut() {
                    lease.release();
                }
                return Ok(None);
            }
            self.record_terminal_response(
                session_id,
                &attempt_id,
                &effective_phase,
                &response,
                &decision,
                TerminalResponseEvidence {
                    direct_reply: false,
                    model_attempt_id: &terminal_model_attempt_id,
                    annotation_bundle: terminal_response_annotations.as_ref(),
                    context_view_manifest: &terminal_context_view_manifest,
                    provider_continuation: terminal_provider_continuation.as_ref(),
                    prompt_cache_transport_seed: prompt_cache_transport_seed_to_persist.as_ref(),
                    prompt_cache_lineage_step: prompt_cache_lineage_step_to_persist.as_ref(),
                },
            )
            .await?;
            let result = match decision {
                TerminalDecision::Deliver(content) => {
                    self.publish_evaluation_result(
                        session_id, activation, &thread,
                        Some(&terminal_model_attempt_id), content,
                        context.parent_session_id.as_deref(), Vec::new(),
                    ).await
                }
                TerminalDecision::NoReply(_) => {
                    self.publish_no_reply(
                        session_id,
                        &attempt_id,
                        context.parent_session_id.as_deref(),
                    )
                    .await
                }
                TerminalDecision::UserInput(_) => unreachable!("questions suspend before terminal delivery"),
            };
            if result.is_ok() {
                if let Some(monitor)=self.economics.get() {
                    monitor.finish(&thread.id, &activation.root_turn_id, activation.generation);
                }
            }
            let has_active_work_state = active_root_tasks > 0
                || pending_schedules > 0
                || has_pending_thread_group
                || objective_control_available;
            if let Some(change) = self.record_posture_turn_outcome(
                &heat_key,
                accepted_sequence,
                active_posture,
                result.is_ok() && thread.kind == ThreadKind::DialogueTurn,
                morphed_this_activation,
                has_active_work_state,
                dialogue_version.map(|v| (context_id.as_str(), v)),
            ) {
                self.record_chat_settlement(session_id, &terminal_model_attempt_id, change).await;
            }
            if let Some(lease) = dialogue_lease.as_mut() {
                lease.release();
            }
            return result.map(|()| None);
        }

        debug_assert_ne!(effective_phase, "final-reply");

        Ok(Some(Box::new((
            dialogue_lease,
            maintenance_lease,
            thread,
            context_id,
            context.state.version,
            delta_requested,
            context.turn_budget.context_tx_available,
            context_tx_cooldown,
            effective_phase,
            response,
            allowed_tool_names,
            terminal_response_annotations,
            terminal_model_attempt_id,
            last_request_model_alias,
            terminal_provider_continuation,
            prompt_cache_transport_seed_to_persist,
            prompt_cache_lineage_step_to_persist,
            terminal_context_view_manifest,
            terminal_result_budget_chars,
            harness_function_sources,
            harness_type_sources,
        ))))
        })
        .await?;
        let Some(phase3) = tool_execution_phase else {
            return Ok(());
        };
        let (
            mut dialogue_lease,
            mut maintenance_lease,
            thread,
            context_id,
            context_version,
            delta_requested,
            context_tx_available,
            context_tx_cooldown,
            effective_phase,
            response,
            allowed_tool_names,
            terminal_response_annotations,
            terminal_model_attempt_id,
            last_request_model_alias,
            terminal_provider_continuation,
            prompt_cache_transport_seed_to_persist,
            prompt_cache_lineage_step_to_persist,
            terminal_context_view_manifest,
            terminal_result_budget_chars,
            harness_function_sources,
            harness_type_sources,
        ) = *phase3;
        let delta_boundary = delta_requested.then_some((context_id.as_str(), context_version));

        if !response
            .tool_calls
            .iter()
            .any(|call| call.func_name == "context_tx")
        {
            // Don't keep other threads waiting behind unrelated physical work.
            drop(maintenance_lease.take());
        }
        if !response.tool_calls.is_empty() {
            if !response.content.trim().is_empty() {
                self.publish_progress(session_id, &attempt_id, response.content.clone())
                    .await?;
            }
            let context_maintenance_only = response
                .tool_calls
                .iter()
                .all(|call| call.func_name == "context_tx");
            let used_work_tools = response
                .tool_calls
                .iter()
                .any(|call| !is_chat_cognitive_tool(&call.func_name));
            if used_work_tools
                && !response.tool_calls.iter().all(|call| {
                    (call.func_name == "host_morphz" && discovery_only(&call.arguments))
                        || call.func_name == crate::orchestrator::platform_tools::LOOKUP
                })
            {
                self.record_work_activity(&heat_key, accepted_sequence, delta_boundary);
            }
            if !context_maintenance_only {
                if dialogue_lease.is_some()
                    && session_store
                        .release_dialogue_turn_activation(&activation.id, Utc::now())
                        .await?
                {
                    tracing::debug!(
                        activation_id = %activation.id,
                        session_id,
                    event_code = "orchestrator.dialogue_turn.channel_released",
                    "DialogueTurn durably left the dialogue channel while physical tools continue in the original Activation"
                    );
                }
                if let Some(lease) = dialogue_lease.as_mut() {
                    lease.release();
                }
                if used_work_tools {
                    let _promoted_thread = self
                        .promote_dialogue_turn_to_execution(
                            session_store.as_ref(),
                            thread,
                            Some(&attempt_id),
                        )
                        .await?;
                }
                // A later user message may already be durably queued behind
                // this Activation. Releasing the process-local gate alone
                // cannot wake the DB-backed admission queue, so refill it at
                // the same semantic boundary.
                self.refill_activation_admission_queue().await?;
            }
            let result = Box::pin(
                self.execute_tool_calls(
                    session_id,
                    &attempt_id,
                    response,
                    &effective_phase,
                    ToolExecutionOptions {
                        result_budget_chars: Some(terminal_result_budget_chars),
                        response_annotation_bundle: terminal_response_annotations.clone(),
                        context_tx_allowed: context_tx_available,
                        context_tx_cooldown,
                        wake_on_output: true,
                        plan_execution_id: None,
                        continuation_tool_calls: terminal_response_annotations
                            .as_ref()
                            .map(annotation_raw_tool_calls),
                        allowed_tool_names,
                        record_assistant_call: true,
                        model_attempt_id: Some(terminal_model_attempt_id.clone()),
                        calling_model: last_request_model_alias.clone(),
                        provider_continuation: terminal_provider_continuation,
                        prompt_cache_transport_seed: prompt_cache_transport_seed_to_persist,
                        prompt_cache_lineage_step: prompt_cache_lineage_step_to_persist,
                        context_view_manifest: Some(terminal_context_view_manifest),
                        harness_functions: harness_function_sources.clone(),
                        harness_types: harness_type_sources.clone(),
                    },
                ),
            )
            .await;
            let outcome = result?;
            if outcome.context_tx_succeeded {
                if let (Some(monitor), Some(route)) =
                    (self.economics.get(), self.activation_route(&attempt_id))
                {
                    monitor.committed(
                        &route.thread_id,
                        &route.root_turn_id,
                        route.thread_generation,
                    );
                }
                if let Some(lease) = maintenance_lease.take() {
                    lease.committed();
                    tracing::info!(
                        context_id = %context_id,
                        activation_id = %activation.id,
                    event_code = "orchestrator.context_maintenance.transaction_committed",
                    "Context maintenance owner committed a transaction; waiters will re-evaluate from the new Projection"
                    );
                }
                if context_maintenance_only {
                    // The context_tx receipt was appended as a durable Signal
                    // while this Activation still owned Thread single-flight.
                    // A successor therefore cannot be claimed until the
                    // current Activation is terminal. Complete it first and
                    // redispatch that exact pending Signal. Do not wait for
                    // the successor row here: this caller still owns the
                    // root Thread gate that the successor must acquire before
                    // it can materialize. Durability remains in the pending
                    // Signal, and the outer completion path is idempotent.
                    self.finish_thread_activation(activation, ThreadActivationStatus::Succeeded)
                        .await?;
                    self.dispatch_next_pending_thread_signal(&activation.root_turn_id)
                        .await?;
                }
            }
            if context_maintenance_only {
                if let Some(lease) = dialogue_lease.as_mut() {
                    // The successor Signal is durable above. Keep the
                    // process-local lane for that same root so a later user
                    // turn cannot overtake its final reply while the Thread
                    // gate is handed to the successor.
                    lease.retain_for_continuation();
                }
            }
            return Ok(());
        }

        unreachable!("A tool-free response must be handled by terminal-protocol classification, correction, or the circuit breaker")
    }

    #[allow(clippy::too_many_arguments)]
    async fn normalize_delivery_for_attempt(
        &self,
        attempt_id: &str,
        model_attempt_id: &str,
        thread: &ThreadRecord,
        context: &ContextView,
        request_context_view_manifest: &ContextViewManifest,
        visible_routed_input_ids: &HashSet<String>,
        response: &crate::llm::Response,
        native_response: Option<&crate::session_io::native::Evidence>,
        legacy_v2_return: Option<&crate::session_io::response::ReturnBinding>,
    ) -> Result<
        Result<(crate::llm::Response, PersistedAnnotations), response_annotations::ProtocolError>,
        DynError,
    > {
        let bound = match legacy_v2_return {
            Some(bound) => bound.clone(),
            None => {
                self.activation_route(model_attempt_id)
                    .ok_or("Response has no active return binding")?
                    .return_binding
            }
        };
        let parts = if let Some(evidence) = native_response {
            crate::session_io::native::decode_messages(
                response,
                &evidence.messages,
                &evidence.binding,
                model_attempt_id,
            )
        } else {
            crate::session_io::response::split_response(response, &bound)
        };
        let terminal_carrier = parts.is_ok_and(|parts| {
            parts.response.tool_calls.is_empty()
                || parts
                    .response
                    .tool_calls
                    .iter()
                    .any(|call| call.func_name == "no_reply")
        });
        let event_id = if terminal_carrier {
            // A control tool may have already persisted a work decision in
            // this same Activation. Keep its immutable source separate from
            // delivery or waiting, including failed completion.
            format!("call_{attempt_id}_final")
        } else {
            format!("call_{model_attempt_id}")
        };
        let provided_event_ids = context
            .observations
            .iter()
            .map(|item| item.id.clone())
            .chain(visible_routed_input_ids.iter().cloned());
        let mut annotation_context = Box::pin(self.response_annotation_context(
            thread,
            request_context_view_manifest,
            provided_event_ids,
            Producer {
                event_id,
                attempt_id: model_attempt_id.to_string(),
                sequence: None,
            },
            None,
        ))
        .await?;
        annotation_context.return_binding = Some(bound);
        let normalized = match response_annotations::normalize_delivery(
            response,
            &annotation_context,
            native_response,
        ) {
            Ok(normalized) => normalized,
            Err(error) => return Ok(Err(error)),
        };
        let bundle = PersistedAnnotations::from_normalized(
            annotation_context.scope.expect("trusted Thread scope"),
            &normalized,
        );
        Ok(Ok((normalized.execution_response, bundle)))
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) fn determine_initial_posture(
        &self,
        session_id: &str,
        prompt_mode: SystemPromptMode,
        thread: &ThreadRecord,
        activation_trigger_kind: &str,
        persisted_assistant_call: Option<&Event>,
        context: &ContextView,
        has_harness_context: bool,
        has_plan_infer_tools: bool,
        has_model_harness_tool_scope: bool,
        recovering_completion_intent: bool,
        schedule_receipt: bool,
        safety_refusal_recovery_active: bool,
        objective_control_available: bool,
        root_work_reason: Option<&'static str>,
        initial: Option<crate::session_io::InitialPosture>,
        restored: Option<SessionPosture>,
        accepted_sequence: u64,
        delta_requested: bool,
    ) -> (SessionPosture, &'static str) {
        if !self.orchestrator_config.session_posture.enabled {
            return (SessionPosture::Work, "disabled");
        }
        if prompt_mode != SystemPromptMode::SemanticSexprVm {
            return (SessionPosture::Work, "non_semantic_prompt_mode");
        }
        if thread.executor_kind != "self"
            || has_harness_context
            || has_plan_infer_tools
            || has_model_harness_tool_scope
            || recovering_completion_intent
            || schedule_receipt
            || safety_refusal_recovery_active
            || context
                .capability_bindings
                .iter()
                .any(|binding| binding.enabled)
        {
            return (SessionPosture::Work, "specialized_route");
        }
        if let Some(reason) = root_work_reason {
            return (SessionPosture::Work, reason);
        }
        if objective_control_available || thread.kind == ThreadKind::Delivery {
            return (SessionPosture::Work, "related_work");
        }
        if restored == Some(SessionPosture::Work) {
            return (SessionPosture::Work, "resumed_work");
        }
        if persisted_assistant_call.is_some_and(|e| !event_calls_only_chat_cognitive(e)) {
            return (SessionPosture::Work, "related_work");
        }
        if thread.kind == ThreadKind::Execution {
            return if activation_trigger_kind == "chat/tool_output"
                && persisted_assistant_call.is_some_and(event_calls_only_chat_cognitive)
            {
                (SessionPosture::Chat, "chat_cognitive_continuation")
            } else {
                (SessionPosture::Work, "execution_thread")
            };
        }
        if restored == Some(SessionPosture::Chat) {
            return (SessionPosture::Chat, "resumed_chat");
        }
        match initial {
            Some(crate::session_io::InitialPosture::Chat) => (SessionPosture::Chat, "caller_chat"),
            Some(crate::session_io::InitialPosture::Work) => (SessionPosture::Work, "caller_work"),
            None => {
                let policy = &self.orchestrator_config.session_posture;
                let idle_ttl_secs = policy.idle_ttl_secs;
                if let Some(mut state) = self.session_postures.get_mut(session_id) {
                    if state.posture == SessionPosture::Work {
                        // Do not let idle time or a small run of chat replies
                        // alone invalidate a reusable Work prefix.
                        if !state.observe(accepted_sequence) {
                            return (SessionPosture::Work, "cached_work");
                        }
                        if delta_requested {
                            if thread.kind == ThreadKind::DialogueTurn
                                && activation_trigger_kind == "chat/user_message"
                                && state.maintenance_boundary(
                                    policy,
                                    &context.context_id,
                                    &context.state,
                                )
                                && !context_has_active_work_state(context, &thread.id, false)
                            {
                                state.settle();
                                return (SessionPosture::Chat, "context_maintenance");
                            }
                        } else if state.work_expired(Utc::now(), idle_ttl_secs) {
                            state.settle();
                            tracing::info!(
                                session_id,
                                idle_ttl_secs,
                                reason = "idle_ttl",
                                event_code = "orchestrator.session_posture.settled",
                                "Settled session posture from work back to chat after idle TTL"
                            );
                            return (SessionPosture::Chat, "idle_ttl_settled");
                        }
                        return (SessionPosture::Work, "cached_work");
                    }
                }
                (SessionPosture::Chat, "default_chat")
            }
        }
    }

    pub fn session_posture_snapshot(&self, session_id: &str) -> (String, u64, u32) {
        if let Some(state) = self.session_postures.get(session_id) {
            (
                state.posture.as_str().to_string(),
                state.morph_count,
                state.consecutive_pure_chat_turns,
            )
        } else {
            let initial = if self.orchestrator_config.session_posture.enabled {
                SessionPosture::Chat
            } else {
                SessionPosture::Work
            };
            (initial.as_str().to_string(), 0, 0)
        }
    }

    // Work warmth is a routing hint only. A process restart loses the map,
    // but not the per-root decisions. Anchor on the latest accepted user
    // input, not the last thread to emit a posture. A detached callback can
    // finish later. Never search past a newer input, principal or lane.
    async fn restore_work_hint(
        &self,
        key: &str,
        thread: &ThreadRecord,
        root: &Event,
        context: &ContextView,
        accepted: u64,
    ) {
        if self.session_postures.contains_key(key) || accepted == 0 {
            return;
        }
        let Some(principal) = thread.initiating_principal_id.as_deref() else {
            return;
        };
        let lane = root
            .payload
            .get("session_io")
            .and_then(|io| io.pointer("/request/lane/id"))
            .and_then(|id| id.as_str());
        let through = context.event_sequence_upper_bound.min(accepted - 1);
        use crate::memory::prompt_cache_page::{PromptCacheRead, PromptCacheWindow};
        // The route is metadata only, including when the input was retired.
        // Keep both seeks within the same admission frontier and snapshot.
        let read = PromptCacheRead {
            session_id: &thread.session_id,
            through,
            visibility_snapshot: context.event_visibility_snapshot.as_deref(),
            max_bytes: context.pressure.hard_limit.saturating_mul(4),
            window: PromptCacheWindow::LatestUserRoute,
        };
        let Ok(Some(routes)) = self.store.read_prompt_cache_events(read).await else {
            return;
        };
        let [route] = routes.as_slice() else { return };
        let Some(previous_sequence) = route.sequence else {
            return;
        };
        if previous_sequence >= through
            || route.topic != "chat/user_message"
            || !matches!(
                route.event_type.as_str(),
                crate::event::TYPE_USER_MESSAGE | crate::event::TYPE_SESSION_MESSAGE
            )
            || route.payload.get("context_id").and_then(|v| v.as_str()) != Some(&context.context_id)
            || route.payload.get("principal_id").and_then(|v| v.as_str()) != Some(principal)
            || route.payload.get("lane_id") != Some(&json!(lane))
        {
            return;
        }
        let previous = route.id.as_str();
        if !context.state.retired.contains(previous)
            && !context.observations.iter().any(|input| {
                input.sequence == previous_sequence
                    && input.id == previous
                    && input.topic == "chat/user_message"
                    && input.session_id.as_deref() == Some(&thread.session_id)
                    && input.principal_id.as_deref() == Some(principal)
                    && input
                        .session_io
                        .as_ref()
                        .and_then(|io| io.request.lane.as_ref())
                        .map(|l| l.id.as_str())
                        == lane
            })
        {
            return;
        }
        let previous_thread = crate::memory::stable_thread_id(previous);
        let Ok(Some(decisions)) = self
            .store
            .read_prompt_cache_events(PromptCacheRead {
                window: PromptCacheWindow::UserPosture {
                    context_id: &context.context_id,
                    thread_id: &previous_thread,
                    after: previous_sequence,
                },
                ..read
            })
            .await
        else {
            return;
        };
        let [e] = decisions.as_slice() else { return };
        let p = &e.payload;
        if e.actor != "Runtime-Orchestrator"
            || e.event_type != "runtime_control"
            || e.topic != "runtime/turn_posture"
            || p.get("session_id").and_then(|v| v.as_str()) != Some(&thread.session_id)
            || p.get("context_id").and_then(|v| v.as_str()) != Some(&context.context_id)
            || p.get("principal_id").and_then(|v| v.as_str()) != Some(principal)
            || p.get("root_turn_id").and_then(|v| v.as_str()) != Some(previous)
            || p.get("thread_id").and_then(|v| v.as_str()) != Some(&previous_thread)
            || p.get("posture").and_then(|v| v.as_str()) != Some("work")
            || !matches!(
                p.get("reason").and_then(|v| v.as_str()),
                Some(
                    "cached_work"
                        | "explicit_morph"
                        | "implicit_tool_call_direct"
                        | "implicit_tool_call_reprompt"
                )
            )
        {
            return;
        }
        if e.sequence
            .is_none_or(|n| n <= previous_sequence || n > through)
        {
            return;
        }
        // A late completion cannot overwrite a live decision. Do not
        // reconstruct an unproved pure-chat streak or any tool authority.
        self.session_postures
            .entry(key.to_owned())
            .or_insert_with(|| SessionPostureState {
                posture: SessionPosture::Work,
                accepted_sequence: previous_sequence,
                last_work_activity_at: Some(e.timestamp),
                delta_boundary: Some((context.context_id.clone(), context.state.version)),
                ..Default::default()
            });
    }

    fn record_work_activity(&self, session_id: &str, sequence: u64, delta: Option<(&str, u64)>) {
        if self.orchestrator_config.session_posture.enabled {
            let mut state = self
                .session_postures
                .entry(session_id.to_owned())
                .or_default();
            if !state.observe(sequence) {
                return;
            }
            state.note_work(delta);
        }
    }

    async fn record_chat_settlement(
        &self,
        session_id: &str,
        model_attempt_id: &str,
        (morph_count, settle_after): (u64, u32),
    ) {
        self.record_session_posture_changed(
            session_id,
            Some(model_attempt_id),
            SessionPosture::Work,
            SessionPosture::Chat,
            "pure_chat_hysteresis",
            &format!("{settle_after} consecutive pure-chat turns"),
            morph_count,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    fn record_posture_turn_outcome(
        &self,
        session_id: &str,
        sequence: u64,
        active_posture: SessionPosture,
        is_dialogue_turn: bool,
        used_work_tools: bool,
        has_active_work_state: bool,
        delta: Option<(&str, u64)>,
    ) -> Option<(u64, u32)> {
        if !self.orchestrator_config.session_posture.enabled {
            return None;
        }
        if used_work_tools {
            self.record_work_activity(session_id, sequence, delta);
            return None;
        }
        if !is_dialogue_turn {
            return None;
        }
        let policy = &self.orchestrator_config.session_posture;
        let mut state = self
            .session_postures
            .entry(session_id.to_string())
            .or_default();
        if !state.observe(sequence)
            || active_posture != SessionPosture::Work
            || state.posture != SessionPosture::Work
        {
            return None;
        }
        if has_active_work_state {
            state.posture = SessionPosture::Work;
            state.consecutive_pure_chat_turns = 0;
            return None;
        }
        if let Some(settle_after) = state.finish_dialogue(policy, delta) {
            tracing::info!(
                session_id,
                settle_after,
                reason = "pure_chat_hysteresis",
                event_code = "orchestrator.session_posture.settled",
                "Settled session posture from work back to chat after pure-chat hysteresis"
            );
            return Some((state.morph_count, settle_after));
        }
        None
    }
}

fn discovery_only(arguments: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(arguments).is_ok_and(|value| {
        value["action"] == "operations"
            && matches!(
                value["operations"]["action"].as_str(),
                Some("list" | "describe" | "schema")
            )
    })
}

fn posture_scope(thread: &ThreadRecord, root: Option<&Event>) -> String {
    let lane = root
        .and_then(|e| e.payload.get("session_io"))
        .and_then(|io| io.pointer("/request/lane/id"))
        .and_then(|id| id.as_str());
    let principal = thread
        .initiating_principal_id
        .as_deref()
        .unwrap_or("principal-default");
    if lane.is_none() && principal == "principal-default" {
        return thread.session_id.clone();
    }
    json!([thread.agent_id, principal, thread.session_id, lane]).to_string()
}

fn work_contract_reason(
    binding: &crate::session_io::response::ReturnBinding,
    root: Option<&Event>,
) -> Option<&'static str> {
    if binding.format.id != "morphz.chat" {
        return Some("required_business_format");
    }
    let payload = &root?.payload;
    if ["attachments", "io_resources"].iter().any(|key| {
        payload
            .get(*key)
            .and_then(|v| v.as_array())
            .is_some_and(|v| !v.is_empty())
    }) || payload.contains_key("request_write_roots")
    {
        return Some("input_resources");
    }
    let io = payload.get("session_io")?;
    if io
        .pointer("/binding/resources")
        .and_then(|v| v.as_array())
        .is_some_and(|v| !v.is_empty())
        || io
            .pointer("/request/message/content/encoding")
            .and_then(|v| v.as_str())
            == Some("resource")
    {
        return Some("input_resources");
    }
    if io
        .pointer("/request/delivery/required_formats")
        .and_then(|v| v.as_array())
        .is_some_and(|items| {
            items.iter().any(|item| {
                !matches!(
                    item.get("id").and_then(|v| v.as_str()),
                    Some("morphz.chat" | crate::session_io::response::ANNOTATIONS_FORMAT)
                )
            })
        })
    {
        return Some("required_business_format");
    }
    if !matches!(
        io.pointer("/request/message/content/encoding")
            .and_then(|v| v.as_str()),
        Some("utf8" | "json")
    ) {
        return Some("chat_projection_unavailable");
    }
    None
}

#[cfg(test)]
mod posture_tests {
    use super::*;
    use crate::session_io::response::ReturnBinding;

    #[test]
    fn posture_routes_by_resources_and_delivery_not_application_name_or_annotations() {
        let binding = ReturnBinding::new("t", 1, "e", true);
        let mut event = Event::new(
            "e".into(),
            "Human".into(),
            "message".into(),
            "chat/user_message".into(),
            Default::default(),
        );
        event.payload.insert("session_io".into(),json!({
            "binding":{"input":{"format":{"id":"third-party.note"}},
                "accept_formats":[{"format":{"id":"third-party.report"}},{"format":{"id":"morphz.response.annotations"}}]},
            "request":{"message":{"content":{"encoding":"json","value":{"initial_posture":"work"}}},
                "delivery":{"required_formats":[]}}
        }));
        assert_eq!(work_contract_reason(&binding, Some(&event)), None);
        event.payload.get_mut("session_io").unwrap()["request"]["delivery"]["required_formats"] =
            json!([{"id":"result"}]);
        assert_eq!(
            work_contract_reason(&binding, Some(&event)),
            Some("required_business_format")
        );
        event
            .payload
            .insert("attachments".into(), json!([{"name":"example.pdf"}]));
        assert_eq!(
            work_contract_reason(&binding, Some(&event)),
            Some("input_resources")
        );
    }

    #[test]
    fn only_real_invocations_refresh_the_warm_deadline() {
        assert!(discovery_only(
            r#"{"action":"operations","operations":{"action":"list"}}"#
        ));
        assert!(discovery_only(
            r#"{"action":"operations","operations":{"action":"describe"}}"#
        ));
        assert!(discovery_only(
            r#"{"action":"operations","operations":{"action":"schema","field":"script"}}"#
        ));
        assert!(!discovery_only(
            r#"{"action":"operations","operations":{"action":"invoke"}}"#
        ));
        let mut state = SessionPostureState::default();
        assert!(state.observe(100));
        assert!(!state.observe(98));
        assert!(state.observe(100));
    }
}
