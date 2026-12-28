use super::*;

pub(super) enum DeltaLookup {
    Reuse(Box<ToolContinuationEnvelope>, Option<Box<EvaluationPatch>>),
    Start(DeltaReason),
}

fn has_native_media(event: &Event) -> bool {
    event
        .payload
        .get("model_attachments")
        .and_then(|v| v.as_array())
        .is_some_and(|items| !items.is_empty())
}

// The requester's first use cannot take over an already bound branch.
// Restrict the extra lookup to the in-flight interval of an older peer.
fn overlapping_seed_window<'a>(
    req: &'a SessionDeltaCacheRequest<'_>,
    latest: &Event,
) -> Option<crate::memory::prompt_cache_page::PromptCacheRead<'a>> {
    use crate::memory::prompt_cache_page::PromptCacheWindow;
    let peer = latest.payload.get("root_turn_id")?.as_str()?;
    let version = latest.payload.get("view_version")?.as_u64()?;
    let after = latest.payload.get("view_through")?.as_u64()?;
    let end = latest.sequence?;
    if !req.split_state
        || !req.allow_cross_turn
        || peer.is_empty()
        || peer == req.root_turn_id
        || version >= req.context_version
        || after == 0
        || after.saturating_add(1) >= end
        || end > req.event_sequence_upper_bound
    {
        return None;
    }
    let mut read = req.cache_read(PromptCacheWindow::ConcurrentSeed {
        after,
        context_version: req.context_version,
        contract: req.session_contract_digest,
    });
    read.through = end - 1;
    Some(read)
}

// Only after this root adopted the seed may it ignore later independent
// turns, and only when their *entire* exchange is absent from the active
// projection. Incomplete or retired input still goes through the normal
// visibility checks. The Context receipt proof is independent of this list.
pub(super) fn isolate_bound_lineage(
    events: &mut Vec<Event>,
    root_id: &str,
    current: &[ContextObservation],
    retired: &BTreeSet<String>,
    seed: &Event,
    bound: &str,
    split_state: bool,
) -> bool {
    fn root(event: &Event) -> Option<&str> {
        event
            .payload
            .get("root_turn_id")?
            .as_str()
            .filter(|s| !s.is_empty())
    }
    let Some(origin) = root(seed) else {
        return false;
    };
    let references_seed = |e: &Event| {
        e.payload
            .get("prompt_cache_lineage_step")
            .is_some_and(|step| {
                step.get("version").and_then(|v| v.as_u64())
                    == Some(u64::from(PROMPT_CACHE_TRANSPORT_SEED_VERSION))
                    && step.get("seed_event_id").and_then(|v| v.as_str()) == Some(seed.id.as_str())
                    && step.get("seed_event_sequence").and_then(|v| v.as_u64()) == seed.sequence
            })
    };
    let mut branch = events.iter().filter(|e| {
        root(e) == Some(root_id)
            && e.topic == "chat/assistant_call"
            && e.event_type == TYPE_AGENT_CALL
            && references_seed(e)
    });
    let Some(first) = branch.next() else {
        return false;
    };
    if first.id != bound && !branch.any(|e| e.id == bound) {
        return false;
    }
    let Some(start) = first.sequence else {
        return false;
    };
    // A sibling can finish *during* the first model request on this
    // branch. Its call may predate the first reply but still be outside
    // the captured view. Keep the full shared prefix. Only detach a peer's
    // subsequent suffix when no event in that suffix is visible or retired.
    let fork = first
        .payload
        .get("view_through")
        .and_then(|v| v.as_u64())
        .filter(|&n| split_state && n < start && seed.sequence.is_some_and(|s| s <= n));
    let visible = current
        .iter()
        .map(|o| o.id.as_str())
        .collect::<HashSet<_>>();
    let mut keep = HashSet::from([origin.to_owned(), root_id.to_owned()]);
    let mut shared_tail = HashSet::from([root_id.to_owned()]);
    let mut shared_calls = HashSet::new();
    for e in events.iter() {
        let Some(owner) = root(e) else {
            return false;
        };
        let needed = visible.contains(e.id.as_str())
            || retired.contains(&e.id)
            // A peer can now independently bind the same seed. Its link
            // alone does not make its later, entirely hidden branch ours.
            // Keep ambiguous ownership and partial branches for validation.
            || (references_seed(e)
                && !(split_state && e.payload["prompt_cache_lineage_step"]["root_turn_id"].as_str() == Some(owner)));
        if e.sequence.is_none_or(|n| n <= start) || needed {
            keep.insert(owner.to_owned());
        }
        if let Some(cut) = fork {
            let attempt = e.payload.get("attempt_id").and_then(|v| v.as_str());
            // Scheduled child input is stored as a tool_output, but it is
            // a wake, not a response to an outstanding tool call. It has
            // no attempt to pair. An invisible wake beyond this branch's
            // frontier cannot by itself pull the child's private suffix in.
            let scheduled_wake = e.event_type == TYPE_TOOL_OUTPUT
                && e.topic == "chat/schedule_due"
                && ["tool_call_id", "tool_name"]
                    .iter()
                    .all(|key| e.payload.get(*key).is_some_and(serde_json::Value::is_null));
            if e.sequence.is_some_and(|n| n <= cut) {
                if e.event_type == TYPE_AGENT_CALL {
                    shared_calls.insert((owner, attempt));
                }
            } else if needed
                || e.sequence.is_none()
                || (attempt.is_none() && !scheduled_wake)
                || (e.event_type == TYPE_TOOL_OUTPUT && shared_calls.contains(&(owner, attempt)))
            {
                // Never separate a late output from a shared call.
                shared_tail.insert(owner.to_owned());
            }
        }
    }
    events.retain(|e| {
        root(e).is_some_and(|owner| {
            if fork.zip(e.sequence).is_some_and(|(cut, n)| n > cut) {
                shared_tail.contains(owner)
            } else {
                keep.contains(owner)
            }
        })
    });
    true
}

impl Orchestrator {
    pub(in crate::orchestrator::orchestrator) async fn process_routed_event(
        &self,
        event: Event,
    ) -> Result<(), DynError> {
        let Some(session_id) = event
            .payload
            .get("session_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned)
        else {
            return Ok(());
        };

        if let Some(cancelled_at) = self.cancelled_at.get(&session_id).map(|value| *value) {
            if matches!(
                event.event_type.as_str(),
                TYPE_USER_MESSAGE
                    | crate::event::TYPE_SESSION_MESSAGE
                    | TYPE_SESSION_SIGNAL
                    | TYPE_RUNTIME_WAKE
            ) && event.timestamp > cancelled_at
            {
                // A later directed user or internal coordination message
                // resumes a cancelled Session. Tool completions never resume
                // it on their own.
                self.cancelled_at.remove(&session_id);
            } else {
                tracing::info!(
                    session_id,
                    event_id = %event.id,
                    event_code = "orchestrator.session.cancelled_event_ignored",
                    "Ignored an Event queued before Session cancellation or a background-tool wake after cancellation"
                );
                return Ok(());
            }
        }
        // Serialize every durable event belonging to one root turn before it
        // materializes or claims a successor Activation. The original user
        // Activation holds this gate through terminal persistence and the
        // pending-signal handoff below. A physical result that arrives during
        // that window therefore cannot observe the old Activation as running,
        // leave its Signal pending, and race the terminal side's one-shot scan.
        let routed_root_turn_id = event
            .payload
            .get("root_turn_id")
            .and_then(|value| value.as_str())
            .unwrap_or(event.id.as_str())
            .to_string();
        let _thread_guard = self.thread_gate(&routed_root_turn_id).lock_owned().await;

        let Some(admitted) = self.claim_thread_activation(&event).await? else {
            tracing::debug!(
                session_id,
                event_id = %event.id,
                event_code = "orchestrator.activation.claim_unavailable",
                "Thread Activation was claimed by another worker or is already terminal"
            );
            return Ok(());
        };
        let fresh_activation = admitted.fresh_activation;
        let activation = admitted.record;
        let activation_admission = Arc::new(ActivationAdmissionSlot::new(admitted._permit));

        // Bind an Objective continuation before any await in the Evaluation
        // body. A concurrent pause/cancel can therefore target this exact
        // Activation instead of falling back to the enclosing Session.
        if event.event_type == TYPE_INFER_REQUEST && event.payload.contains_key("objective_id") {
            match self.infer_objective_route(&activation, &event).await {
                Ok(route) => self
                    .objective_evaluations
                    .bind_activation(&activation.id, route),
                Err(error) => {
                    tracing::warn!(event_code = "orchestrator.infer.objective_route_rejected", activation_id = %activation.id, %error, "Rejected an infer child without its exact durable Objective authority");
                    self.finish_thread_activation(&activation, ThreadActivationStatus::Cancelled)
                        .await?;
                    return Ok(());
                }
            }
        } else {
            self.bind_embedded_objective_route(&activation.id, &event);
        }
        // An ordinary dialogue can create/adopt its Objective after its
        // immutable trigger was written. On approval recovery, the saved
        // assistant batch carries the durable late binding.
        if self
            .objective_evaluations
            .get_for_activation(&activation.id)
            .is_none()
        {
            if let Some(wait) = self
                .context_engine
                .session_store()
                .ok_or("Approval recovery requires SessionStore")?
                .get_thread_activation_approval_wait(&activation.id)
                .await?
            {
                if let Some(call) = self
                    .context_engine
                    .find_event(&activation.context_id, &wait.assistant_call_event_id)
                    .await?
                {
                    let outputs = self
                        .store
                        .query(QueryFilter {
                            context_id: Some(activation.context_id.clone()),
                            activation_id: Some(activation.id.clone()),
                            topic: Some("chat/tool_output".into()),
                            ..Default::default()
                        })
                        .await?;
                    if let Some(binding) =
                        crate::memory::approval_checkpoint_objective_binding(&call, &outputs)?
                    {
                        self.bind_embedded_objective_route(&activation.id, binding);
                    }
                }
            }
        }
        let schedule_receipt_dependency = if let Some(supervisor) = &self.objective_supervisor {
            supervisor.schedule_receipt_dependency(&event).await?
        } else {
            None
        };
        let objective_route = self
            .objective_evaluations
            .get_for_activation(&activation.id);
        if let (Some(supervisor), Some(objective_route)) =
            (self.objective_supervisor.as_ref(), objective_route.as_ref())
        {
            let objective_id = &objective_route.objective_id;
            let evaluation_id = &objective_route.evaluation_id;
            let objective_control_receipt = event
                .payload
                .get("tool_name")
                .and_then(|value| value.as_str())
                == Some("objective_update");
            if !supervisor
                .admit_routed_evaluation(
                    objective_id,
                    evaluation_id,
                    objective_control_receipt,
                    &activation.id,
                    &self.runtime_claimant_id,
                )
                .await?
                && schedule_receipt_dependency.is_none()
            {
                tracing::info!(
                    session_id,
                    objective_id,
                    evaluation_id,
                    activation_id = %activation.id,
                    event_code = "orchestrator.objective_evaluation.suppressed",
                    "Suppressed an Objective Evaluation that was paused, cancelled, or superseded"
                );
                self.finish_thread_activation(&activation, ThreadActivationStatus::Cancelled)
                    .await?;
                self.objective_evaluations.remove_activation(&activation.id);
                return Ok(());
            }
        }
        if let Some(supervisor) = &self.objective_supervisor {
            // Admission finishes before Evaluation begins. Do not reserve
            // its question/recovery frame throughout the later model/Plan
            // poll stack, including when the event needs no Objective route.
            if Box::pin(supervisor.prepare_routed_event(&event, &activation.id)).await?
                == crate::objective::RoutedObjectiveEventDisposition::Suppressed
            {
                tracing::info!(
                    session_id,
                    activation_id = %activation.id,
                    event_id = %event.id,
                    event_code = "orchestrator.objective_interrupt.suppressed",
                    "Suppressed a stale or concurrently superseded Objective interrupt Activation"
                );
                self.finish_thread_activation(&activation, ThreadActivationStatus::Cancelled)
                    .await?;
                self.objective_evaluations.remove_activation(&activation.id);
                return Ok(());
            }
        }

        let mut cancellation = self.cancellation_sender(&session_id).subscribe();
        let start_epoch = *cancellation.borrow();
        self.activation_admission_slots
            .insert(activation.id.clone(), Arc::clone(&activation_admission));
        let active_counter = self.active_counter(&session_id);
        active_counter.fetch_add(1, Ordering::SeqCst);
        let objective_lease_maintenance = async {
            let Some(supervisor) = self.objective_supervisor.as_ref() else {
                return std::future::pending::<
                    Result<crate::objective::ActiveObjectiveEvaluation, DynError>,
                >()
                .await;
            };
            // An ordinary dialogue Activation can adopt a newly-created
            // Objective later in the same model response. Observe that late
            // binding instead of deciding once at Activation admission that
            // this work will never need an Objective heartbeat.
            while self
                .objective_evaluations
                .get_for_activation(&activation.id)
                .is_none()
            {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            supervisor
                .maintain_activation_lease_with_receipt(
                    &activation.id,
                    schedule_receipt_dependency.as_deref(),
                )
                .await
        };
        tokio::pin!(objective_lease_maintenance);
        let mut approval_resume_event_id = None;
        let attempt = loop {
            let attempt = tokio::select! {
                biased;
                cancelled = self.objective_evaluations.wait_for_activation_cancellation(&activation.id) => {
                    (None, Some(cancelled), None)
                }
                reason = self.activation_cancellations.wait(&activation.id) => {
                    (None, None, Some(reason))
                }
                reason = self.wait_for_durable_activation_revocation(&activation.id) => {
                    (None, None, Some(reason))
                }
                lease = &mut objective_lease_maintenance => {
                    match lease {
                        Ok(revoked) => (None, Some(revoked), None),
                        Err(error) => (Some(Err(error)), None, None),
                    }
                }
                _ = cancellation.changed() => {
                    debug_assert_ne!(*cancellation.borrow(), start_epoch);
                    (None, None, None)
                }
                result = async {
                if !fresh_activation {
                    if let Some(thread) = self
                        .context_engine
                        .session_store()
                        .ok_or("Thread requires a persistent SessionStore")?
                        .get_thread_by_root(&activation.root_turn_id)
                        .await?
                    {
                        if thread.lifecycle.is_terminal() {
                            tracing::debug!(
                                root_turn_id = %activation.root_turn_id,
                                event_id = %event.id,
                                event_code = "orchestrator.mailbox_wake.thread_terminal",
                                "Suppressed a late mailbox wake for a terminal Thread"
                            );
                            return Ok(());
                        }
                    }
                }
                self.run_attempt(&session_id, &activation, fresh_activation, schedule_receipt_dependency.is_some(), approval_resume_event_id.as_deref()).await
                } => (Some(result), None, None),
            };
            if let (Some(Err(error)), _, _) = &attempt {
                if error.is::<LostActivationClaim>() {
                    break (None, None, Some(error.to_string()));
                }
                if let Some(batch) = error.downcast_ref::<ReadyToSuspendApprovalBatch>() {
                    // The evaluation future has returned and every started sibling
                    // has joined. Commit outside the cancellation select so our own
                    // running->queued transition cannot look like owner revocation.
                    match self
                        .checkpoint_tool_approval_wait(&activation.id, batch)
                        .await
                    {
                        Ok(true) => {
                            active_counter.fetch_sub(1, Ordering::SeqCst);
                            self.activation_cancellations.clear(&activation.id);
                            self.active_model_attempts.remove(&activation.id);
                            self.activation_routes.remove(&activation.id);
                            self.objective_evaluations.remove_activation(&activation.id);
                            self.activation_admission_slots.remove(&activation.id);
                            self.release_dialogue_thread(&session_id, &activation.root_turn_id)
                                .await;
                            return Ok(());
                        }
                        Ok(false) => {
                            approval_resume_event_id = Some(batch.assistant_call_event_id.clone());
                            continue;
                        }
                        Err(error) => break (Some(Err(error)), None, None),
                    }
                }
            }
            break attempt;
        };
        active_counter.fetch_sub(1, Ordering::SeqCst);
        let (mut result, final_status, cancel_reason) = match attempt {
            (Some(result), _, _) => {
                let status = if result.is_ok() {
                    ThreadActivationStatus::Succeeded
                } else {
                    ThreadActivationStatus::Failed
                };
                (result, status, None)
            }
            (None, Some(cancelled), _) => {
                let reason = format!(
                    "Objective '{}' Evaluation '{}' was cancelled or lost its durable execution fence (lease, Evaluation ownership, or wait dependency)",
                    cancelled.objective_id, cancelled.evaluation_id
                );
                tracing::info!(
                    session_id,
                    objective_id = %cancelled.objective_id,
                    evaluation_id = %cancelled.evaluation_id,
                    activation_id = %activation.id,
                    event_code = "orchestrator.objective_evaluation.cancelled",
                    "Current Objective Evaluation was cancelled; the Session and other Evaluations continue"
                );
                (Ok(()), ThreadActivationStatus::Cancelled, Some(reason))
            }
            (None, None, Some(reason)) => {
                tracing::info!(
                    session_id,
                    activation_id = %activation.id,
                    %reason,
                    event_code = "orchestrator.activation.runtime_cancelled",
                    "Current Thread Activation was cancelled by Runtime control"
                );
                (Ok(()), ThreadActivationStatus::Cancelled, Some(reason))
            }
            (None, None, None) => {
                let reason = format!("Session '{session_id}' was cancelled by the user");
                tracing::info!(
                    event_code = "orchestrator.session.user_cancelled",
                    session_id,
                    "Current Session execution was cancelled by the user"
                );
                (Ok(()), ThreadActivationStatus::Cancelled, Some(reason))
            }
        };
        if let Err(error) = &result {
            tracing::error!(
                session_id,
                activation_id = %activation.id,
                root_turn_id = %activation.root_turn_id,
                error = %error,
                event_code = "orchestrator.activation.evaluation_failed",
                "Thread Activation evaluation failed"
            );
            if self.activation_route(&activation.id).is_some() {
                if let Err(outcome_error) = self
                    .publish_activation_evaluation_failure(
                        &session_id,
                        &activation.id,
                        error.as_ref(),
                    )
                    .await
                {
                    tracing::error!(
                        session_id,
                        activation_id = %activation.id,
                        original_error = %error,
                        error = %outcome_error,
                        event_code = "orchestrator.activation.failure_outcome_commit_failed",
                        "Could not commit a user-visible Thread terminal state after Activation evaluation failed"
                    );
                }
            }
            #[cfg(test)]
            eprintln!(
                "Thread Activation '{}' evaluation failed: {error}",
                activation.id
            );
        }
        if matches!(
            final_status,
            ThreadActivationStatus::Cancelled | ThreadActivationStatus::Failed
        ) {
            self.release_dialogue_thread(&session_id, &activation.root_turn_id)
                .await;
        }
        // Worker revocation also fires on requeue and peer takeover. Its
        // local model future must stop, but the same Activation ID can now
        // own the replacement worker's Jobs and first model attempt. Only a
        // durable terminal fence can authorize closing those children.
        let finished = self
            .finish_thread_activation(&activation, final_status)
            .await;
        if let Err(error) = &finished {
            tracing::warn!(
                activation_id = %activation.id,
                error = %error,
                event_code = "orchestrator.activation.terminal_commit_failed",
                "Thread Activation terminal-state commit failed"
            );
        }
        if finished
            .as_ref()
            .is_ok_and(|row| row.status == final_status)
            && matches!(
                final_status,
                ThreadActivationStatus::Cancelled | ThreadActivationStatus::Failed
            )
        {
            let reason = cancel_reason.unwrap_or_else(|| format!(
                "Activation '{}' evaluation failed; unfinished physical Actions no longer have a causal Owner that can receive their results",
                activation.id
            ));
            if final_status == ThreadActivationStatus::Cancelled {
                self.close_cancelled_model_attempt(&session_id, &activation.id, &reason)
                    .await;
            }
            if let Err(error) = self
                .request_cancel_execution_jobs_for_activation(&activation.id, &reason)
                .await
            {
                tracing::error!(
                    activation_id = %activation.id,
                    %error,
                    event_code = "orchestrator.activation.execution_jobs_close_failed",
                    "Terminal Activation's non-terminal Execution Jobs could not be fully closed"
                );
                result = result.and(Err(error));
            }
        }
        self.activation_cancellations.clear(&activation.id);
        self.active_model_attempts.remove(&activation.id);
        self.activation_routes.remove(&activation.id);
        self.objective_evaluations.remove_activation(&activation.id);
        self.activation_admission_slots.remove(&activation.id);
        if finished.as_ref().is_ok_and(|row| row.status.is_terminal())
            && matches!(
                final_status,
                ThreadActivationStatus::Succeeded | ThreadActivationStatus::Failed
            )
        {
            self.dispatch_next_pending_thread_signal(&activation.root_turn_id)
                .await?;
        }
        result.and(finished.map(|_| ()))
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_activation_evaluation_failure(
        &self,
        session_id: &str,
        activation_id: &str,
        error: &(dyn std::error::Error + Send + Sync + 'static),
    ) -> Result<(), DynError> {
        let execution_target_required =
            error.downcast_ref::<crate::execution_target::ExecutionTargetRequired>();
        let storage_contention = is_transient_storage_contention(error);
        let failure_kind = if execution_target_required.is_some() {
            "execution_target_required"
        } else if storage_contention {
            "storage_contention"
        } else {
            "runtime_internal"
        };
        let message = if let Some(required) = execution_target_required {
            if let Some(target_id) = required.selected_target_id.as_deref() {
                let target_label = match required
                    .selected_target_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|name| !name.is_empty() && *name != target_id)
                {
                    Some(name) => format!("{name} ({target_id})"),
                    None => target_id.to_string(),
                };
                let status = required
                    .selected_target_status
                    .as_deref()
                    .unwrap_or("offline");
                format!(
                    "This task needs to run physical tools on Execution Target '{target_label}', which is currently {status}. Bring that computer back online or select an online Execution Target for this Session, and continue this same task; no physical action was started."
                )
            } else {
                "This task needs a connected computer before it can run physical tools. Connect morphz-edge, select that computer for this Session, and continue this same task; no physical action was started.".to_string()
            }
        } else if storage_contention {
            "Runtime storage remained busy, so this request could not begin. The turn has been closed and was not left running; please send the message again.".to_string()
        } else {
            "Runtime encountered an internal error while processing this request. The turn has been closed and was not left running; please retry or inspect the service logs.".to_string()
        };
        let failure_stage = if execution_target_required.is_some() {
            "execution_target_preflight"
        } else {
            "activation_evaluation"
        };
        let mut attributes = vec![
            ("runtime_failure_kind".to_string(), json!(failure_kind)),
            ("runtime_failure_stage".to_string(), json!(failure_stage)),
            ("terminal_kind".to_string(), json!("failed")),
            ("unresolved_failures".to_string(), json!([failure_kind])),
        ];
        if let Some(required) = execution_target_required {
            attributes.extend([
                ("recoverable".to_string(), json!(true)),
                (
                    "recovery_action".to_string(),
                    json!("connect_execution_target"),
                ),
                ("physical_action_started".to_string(), json!(false)),
                (
                    "rejection_code".to_string(),
                    json!("EXECUTION_TARGET_REQUIRED"),
                ),
            ]);
            if let Some(target_id) = required.selected_target_id.as_deref() {
                attributes.push(("selected_target_id".to_string(), json!(target_id)));
                attributes.push((
                    "selected_target_status".to_string(),
                    json!(required
                        .selected_target_status
                        .as_deref()
                        .unwrap_or("offline")),
                ));
            }
        }
        self.publish_reply_with_attributes(
            session_id,
            activation_id,
            None,
            message,
            None,
            attributes,
        )
        .await
    }

    pub(in crate::orchestrator::orchestrator) async fn dispatch_next_pending_thread_signal(
        &self,
        root_turn_id: &str,
    ) -> Result<(), DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread Signal dispatch requires a persistent SessionStore")?;
        let Some(thread) = session_store.get_thread_by_root(root_turn_id).await? else {
            return Ok(());
        };
        let Some(signal) = session_store.next_pending_thread_signal(&thread.id).await? else {
            return Ok(());
        };
        let Some(event) = self
            .store
            .query(QueryFilter {
                event_id: Some(signal.event_id.clone()),
                context_id: Some(thread.context_id),
                session_id: Some(thread.session_id),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == signal.event_id)
        else {
            return Err(format!(
                "Pending Thread Signal '{}' references Event '{}', which does not exist",
                signal.id, signal.event_id
            )
            .into());
        };
        self.bus.dispatch_persisted(event).await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn claim_thread_activation(
        &self,
        event: &Event,
    ) -> Result<Option<AdmittedThreadActivation>, DynError> {
        let activation_route_started = Instant::now();
        let session_id = required_payload_str(event, "session_id")?;
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread Activation requires a persistent SessionStore")?;
        let enforces_principal_binding = crate::event::is_input_event(event)
            || event.event_type == crate::event::TYPE_SESSION_SIGNAL;
        let asserted_principal_id = enforces_principal_binding
            .then(|| {
                event
                    .payload
                    .get("principal_id")
                    .and_then(|value| value.as_str())
            })
            .flatten();
        let (session, principal_verified) =
            tokio::try_join!(session_store.get_session(session_id), async {
                match asserted_principal_id {
                    Some(principal_id) => {
                        session_store
                            .verify_session_principal(session_id, principal_id)
                            .await
                    }
                    None => Ok(true),
                }
            },)?;
        let mut session =
            session.ok_or_else(|| format!("Session '{session_id}' does not exist"))?;

        // A user-message Principal is an ingress authentication fact, not a
        // model-supplied routing hint.  SessionHandle already performs this
        // check before committing normal SDK/CLI/Web messages, but the
        // scheduler must defend the durable boundary as well because trusted
        // adapters can publish Events directly.  Legacy/system-generated user
        // Events without a Principal remain readable as unattributed facts;
        // an explicit, conflicting Principal is never evaluated.
        if enforces_principal_binding {
            if let Some(principal_id) = asserted_principal_id {
                if !principal_verified {
                    return Err(format!(
                        "Event '{}' claims Principal '{}', which is not bound to Session '{}'; Activation creation was rejected",
                        event.id, principal_id, session_id
                    )
                    .into());
                }
            }
        }

        // Directed events are physical activity. A retired Session must be restored
        // before it participates in Context Encoding again. User messages already do
        // this atomically in `claim_message`; this branch covers tool/background wakes.
        if session.attention_state == SessionAttentionState::Retired {
            let restore_event_id = new_publication_event_id("session_restored")?;
            let mut restore_event = Event::new(
                restore_event_id.clone(),
                "Runtime-Orchestrator".to_string(),
                "session_lifecycle".to_string(),
                "runtime/session_restored".to_string(),
                vec![
                    ("agent_id".to_string(), json!(session.agent_id)),
                    ("context_id".to_string(), json!(session.context_id)),
                    ("session_id".to_string(), json!(session.id)),
                    ("trigger_event_id".to_string(), json!(event.id)),
                    ("reason".to_string(), json!("directed_event")),
                ]
                .into_iter()
                .collect(),
            );
            let attention_update = SessionAttentionUpdate {
                session_id: session.id.clone(),
                context_id: session.context_id.clone(),
                expected_revision: session.attention_revision,
                state: SessionAttentionState::Active,
                reason: Some("directed_event".to_string()),
                changed_at: restore_event.timestamp,
                event_id: restore_event_id,
            };
            match session_store
                .commit_context_transaction(&restore_event, &[attention_update])
                .await
            {
                Ok(()) => {
                    // The audit fact is already durable; dispatch it without crossing the
                    // persistence boundary a second time.
                    self.bus.publish_ephemeral(restore_event.clone()).await?;
                    session.attention_state = SessionAttentionState::Active;
                    session.attention_revision = session.attention_revision.saturating_add(1);
                }
                Err(error) => {
                    session = session_store
                        .get_session(session_id)
                        .await?
                        .ok_or_else(|| {
                            format!("Session '{session_id}' disappeared during recovery")
                        })?;
                    if session.attention_state != SessionAttentionState::Active {
                        return Err(error);
                    }
                    // A concurrent worker won the restore CAS. The event it committed is
                    // already the authoritative audit record.
                    restore_event
                        .payload
                        .insert("restore_race_lost".to_string(), json!(true));
                }
            }
        }

        if !crate::event::is_input_event(event) {
            session_store
                .touch_session(session_id, event.timestamp)
                .await?;
        }

        let trigger_sequence = match event.sequence {
            Some(sequence) => sequence,
            None => self
                .store
                .query(QueryFilter {
                    event_id: Some(event.id.clone()),
                    session_id: Some(session_id.to_string()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .find(|stored| stored.id == event.id)
                .and_then(|stored| stored.sequence)
                .ok_or_else(|| {
                    format!(
                        "Trigger Event '{}' has not been persisted, so a Thread Activation cannot be created",
                        event.id
                    )
                })?,
        };
        let explicit_parent_activation_id = event
            .payload
            .get("parent_activation_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        // A Runtime Wake is a fresh Session DialogueTurn root. Older builds
        // copied the physical Tool Output's `activation_id` into the wake;
        // only an explicit parent route may parent this fresh turn.
        let causal_activation_id = if event.event_type == TYPE_RUNTIME_WAKE {
            explicit_parent_activation_id.clone()
        } else {
            explicit_parent_activation_id.clone().or_else(|| {
                event
                    .payload
                    .get("activation_id")
                    .and_then(|value| value.as_str())
                    .map(ToOwned::to_owned)
            })
        };
        let parent = match causal_activation_id.as_deref() {
            Some(id) => session_store.get_thread_activation(id).await?,
            None => None,
        };
        if explicit_parent_activation_id.is_some() && parent.is_none() {
            return Err(format!(
                "Trigger Event '{}' references explicit parent Activation '{}', which does not exist",
                event.id,
                explicit_parent_activation_id.as_deref().unwrap_or_default()
            )
            .into());
        }
        // Generic tool receipts also carry their producing `activation_id`.
        // Preserve it as a causal parent only when that durable Activation is
        // present; legacy/imported Events may retain an informational ID that
        // was never materialized in this Store. Explicit parent routes are
        // strict because child infer handoffs depend on that ancestry.
        let parent_activation_id = parent.as_ref().map(|record| record.id.clone());
        let initiating_principal_id = event
            .payload
            .get("principal_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned)
            .or_else(|| {
                parent
                    .as_ref()
                    .and_then(|activation| activation.initiating_principal_id.clone())
            });
        let root_turn_id = if event.event_type == TYPE_RUNTIME_WAKE {
            event.id.clone()
        } else {
            event
                .payload
                .get("root_turn_id")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned)
                .or_else(|| parent.as_ref().map(|item| item.root_turn_id.clone()))
                .unwrap_or_else(|| event.id.clone())
        };
        let objective_route = event
            .payload
            .get("objective_id")
            .and_then(|value| value.as_str())
            .zip(
                event
                    .payload
                    .get("objective_evaluation_id")
                    .and_then(|value| value.as_str()),
            );
        self.observability.record_turn_stage(
            &root_turn_id,
            Some(&session.context_id),
            Some(&session.id),
            "scheduler.resolve_activation_route",
            activation_route_started.elapsed(),
            "ok",
            None,
        );
        let derived_thread_kind = derived_thread_kind(event, objective_route.is_some());
        let plan_execution_id = event
            .payload
            .get("plan_execution_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        // A Thread's supervision route is immutable for its entire logical
        // root. In particular, an Objective control tool can bump the
        // Objective revision before its tool result is routed; recomputing the
        // supervision generation here would make the continuation appear to be
        // a different owner and strand the Evaluation after the tool call.
        //
        // Thread kind has exactly one legacy-compatible transition:
        // DialogueTurn -> Execution after a physical assistant plan is durable.
        // That transition is performed in run_attempt from the persisted plan,
        // never inferred from a process-local gate.
        let existing_thread = session_store.get_thread_by_root(&root_turn_id).await?;
        let thread_preexisted = existing_thread.is_some();
        let requested_target_id = if crate::event::is_input_event(event) {
            event
                .payload
                .get("target_id")
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned)
        } else {
            None
        };
        if let (Some(existing), Some(requested)) =
            (existing_thread.as_ref(), requested_target_id.as_ref())
        {
            if existing.target_id.as_deref() != Some(requested.as_str()) {
                return Err(format!(
                    "Dialogue Thread '{}' is already bound to Execution Target '{}'; Event '{}' cannot redirect it to '{}'",
                    existing.id,
                    existing.target_id.as_deref().unwrap_or("unbound"),
                    event.id,
                    requested
                )
                .into());
            }
        }
        let initial_target_id = existing_thread
            .as_ref()
            .and_then(|thread| thread.target_id.clone())
            .or(requested_target_id);
        let initial_thread_kind = existing_thread
            .as_ref()
            .map(|thread| thread.kind)
            .unwrap_or(derived_thread_kind);
        let supervision = if let Some(thread) = existing_thread.as_ref() {
            thread.supervision.clone()
        } else if let Some((objective_id, evaluation_id)) = objective_route {
            let objective = self
                .objective_supervisor
                .as_ref()
                .ok_or(
                    "Cannot resolve Objective Thread generation without an Objective supervisor",
                )?
                .get(objective_id)
                .await?
                .ok_or_else(|| format!("Objective '{objective_id}' does not exist"))?;
            let generation = match objective_generation_for_new_thread(
                &objective,
                evaluation_id,
                event
                    .payload
                    .get("objective_generation")
                    .and_then(|value| value.as_u64()),
            ) {
                Ok(generation) => generation,
                Err(_) => {
                    // Reject before creating a Thread/Signal/Activation, while
                    // retaining one durable, replay-safe audit of the input.
                    self.store
                        .append(objective_event_rejection(
                            event,
                            &session,
                            objective_id,
                            evaluation_id,
                        ))
                        .await?;
                    tracing::warn!(event_id = %event.id, objective_id, evaluation_id,
                        event_code = "orchestrator.objective_event.rejected",
                        "Rejected a stale Objective Event before materializing a new Thread");
                    return Ok(None);
                }
            };
            ThreadSupervision::objective(
                objective_id,
                evaluation_id,
                generation,
                parent
                    .as_ref()
                    .map(|activation| stable_thread_id(&activation.root_turn_id)),
            )
        } else {
            ThreadSupervision::runtime(match initial_thread_kind {
                ThreadKind::DialogueTurn => "dialogue-router",
                ThreadKind::Delivery => "delivery-router",
                ThreadKind::Execution => "event-router",
            })
        };
        let ensure_thread_started = Instant::now();
        let new_thread = NewThread {
            response_annotations: if let Some(existing) = existing_thread.as_ref() {
                existing.response_annotations
            } else {
                crate::memory::response_annotations_from_payload(&event.payload)?
            },
            model_alias: event
                .payload
                .get("model_alias")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            reasoning_effort: event
                .payload
                .get("reasoning_effort")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            id: stable_thread_id(&root_turn_id),
            agent_id: session.agent_id.clone(),
            context_id: session.context_id.clone(),
            session_id: session.id.clone(),
            initiating_principal_id: initiating_principal_id.clone(),
            root_turn_id: root_turn_id.clone(),
            kind: initial_thread_kind,
            executor_kind: if plan_execution_id.is_some() {
                "plan_infer".to_string()
            } else {
                "self".to_string()
            },
            executor_id: plan_execution_id,
            target_id: initial_target_id,
            supervision,
        };
        let thread = if event.payload.contains_key("input_destination") {
            let existing = existing_thread.ok_or("Directed input is missing its durable Thread")?;
            if event
                .payload
                .get("thread_id")
                .and_then(serde_json::Value::as_str)
                != Some(existing.id.as_str())
                || event
                    .payload
                    .get("thread_generation")
                    .and_then(serde_json::Value::as_u64)
                    != Some(existing.generation)
            {
                return Ok(None);
            }
            existing
        } else if crate::event::is_input_event(event) {
            // Normal user ingress creates the root Thread in the same durable
            // transaction as the Event. Re-running `ensure_thread` here was a
            // redundant database round trip. The scheduler may trust that
            // fact only after proving every immutable routing field matches;
            // direct/trusted Event publishers without that Thread retain the
            // authoritative `ensure_thread` fallback below.
            match existing_thread {
                Some(existing)
                    // The root route is authoritative. Legacy and imported
                    // Threads may predate the current deterministic ID
                    // derivation, so their physical ID is not an immutable
                    // routing field and must not block startup recovery.
                    if existing.agent_id == new_thread.agent_id
                        && existing.context_id == new_thread.context_id
                        && existing.session_id == new_thread.session_id
                        && existing.initiating_principal_id
                            == new_thread.initiating_principal_id
                        && existing.root_turn_id == new_thread.root_turn_id
                        && existing.kind == new_thread.kind
                        && existing.executor_kind == new_thread.executor_kind
                        && existing.executor_id == new_thread.executor_id
                        && existing.target_id == new_thread.target_id
                        && existing.supervision == new_thread.supervision =>
                {
                    existing
                }
                Some(existing) => {
                    return Err(format!(
                        "User Message Event '{}' resolved to incompatible existing Thread '{}'",
                        event.id, existing.id
                    )
                    .into());
                }
                None => session_store.ensure_thread(new_thread).await?,
            }
        } else {
            session_store.ensure_thread(new_thread).await?
        };
        self.observability.record_turn_stage(
            &root_turn_id,
            Some(&session.context_id),
            Some(&session.id),
            "scheduler.ensure_thread",
            ensure_thread_started.elapsed(),
            "ok",
            None,
        );
        // A real signal wins the race with the Thread's fallback clock as
        // soon as it is routed, even if another Activation currently owns the
        // Thread and this signal must remain queued. Cancelling before claim
        // prevents the old timer from manufacturing a second wake while that
        // legitimate signal waits for admission. The timeout Event itself is
        // already owned by the claimed Timer and must not cancel itself.
        let activation_id = stable_thread_activation_id(&event.id);
        let signal_id = crate::memory::stable_thread_signal_id(&event.id);
        // Startup redispatch of an already owned input is not a fresh signal.
        // In particular it must not cancel the fallback clock durably armed
        // by that same Activation immediately before the process exited.
        let recovering_owned_input = {
            if let Some(recovery_id) = event
                .payload
                .get("runtime_recovery_activation_id")
                .and_then(serde_json::Value::as_str)
            {
                match session_store.get_thread_activation(recovery_id).await? {
                    Some(owner)
                        if owner.context_id == thread.context_id
                            && owner.session_id == thread.session_id
                            && owner.agent_id == thread.agent_id
                            && owner.root_turn_id == thread.root_turn_id
                            && owner.generation == thread.generation
                            && owner.initiating_principal_id == thread.initiating_principal_id
                            && owner.trigger_event_id == event.id
                            && owner.trigger_sequence == trigger_sequence =>
                    {
                        session_store
                            .list_activation_signals(recovery_id)
                            .await?
                            .iter()
                            .any(|signal| {
                                signal.thread_id == thread.id
                                    && signal.thread_generation == thread.generation
                                    && signal.event_id == event.id
                                    && signal.sequence == trigger_sequence
                                    && signal.principal_id == thread.initiating_principal_id
                                    && signal.status != crate::memory::ThreadSignalStatus::Pending
                            })
                    }
                    _ => false,
                }
            } else {
                false
            }
        };
        // Cancellation and durable signal claim are independent operations.
        // Start both immediately: the real signal still races the fallback
        // timer at routing time, while neither database round trip serially
        // delays the other.
        let cancel_wait = async {
            let started = Instant::now();
            let result = if thread_preexisted
                && !recovering_owned_input
                && event
                    .payload
                    .get("wake_kind")
                    .and_then(serde_json::Value::as_str)
                    != Some("thread_wait_timeout")
            {
                self.cancel_thread_wait(&thread.id).await
            } else {
                Ok(())
            };
            self.observability.record_turn_stage(
                &root_turn_id,
                Some(&session.context_id),
                Some(&session.id),
                "scheduler.cancel_thread_wait",
                started.elapsed(),
                if result.is_ok() { "ok" } else { "error" },
                None,
            );
            result
        };
        let claim_signal = async {
            let started = Instant::now();
            let result = session_store
                .claim_thread_signal_batch_observed(
                    NewThreadSignal {
                        id: signal_id,
                        thread_id: thread.id.clone(),
                        thread_generation: thread.generation,
                        event_id: event.id.clone(),
                        principal_id: initiating_principal_id.clone(),
                        sequence: trigger_sequence,
                        kind: event.topic.clone(),
                        parent_activation_id: parent_activation_id.clone(),
                    },
                    NewThreadActivation {
                        id: activation_id,
                        agent_id: session.agent_id.clone(),
                        context_id: session.context_id.clone(),
                        session_id: session.id.clone(),
                        initiating_principal_id,
                        trigger_event_id: event.id.clone(),
                        trigger_sequence,
                        trigger_kind: event.topic.clone(),
                        parent_activation_id,
                        root_turn_id: root_turn_id.clone(),
                    },
                    crate::memory::DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
                )
                .await;
            let detail = result
                .as_ref()
                .ok()
                .map(|claim| claim.execution_path.as_str());
            self.observability.record_turn_stage(
                &root_turn_id,
                Some(&session.context_id),
                Some(&session.id),
                "scheduler.claim_signal_batch",
                started.elapsed(),
                if result.is_ok() { "ok" } else { "error" },
                detail,
            );
            result
        };
        let (cancel_result, claim_result) = tokio::join!(cancel_wait, claim_signal);
        if let Err(error) = cancel_result {
            tracing::warn!(
                thread_id = %thread.id,
                event_id = %event.id,
                %error,
                event_code = "orchestrator.thread_wait.cancel_failed",
                "A real Thread signal arrived but its fallback wait Timer could not be cancelled"
            );
        }
        let claim = claim_result?;
        let fresh_activation = claim.fresh_activation;
        let Some(activation) = claim.activation else {
            return Ok(None);
        };
        if activation.status.is_terminal() {
            self.activation_admission.forget(&activation.id);
            return Ok(None);
        }
        let now = Utc::now();
        if activation.status == ThreadActivationStatus::Running
            && activation
                .lease_expires_at
                .is_some_and(|expires_at| expires_at > now)
        {
            self.activation_admission.forget(&activation.id);
            return Ok(None);
        }
        // Runnable selection and the queued->running mutation are one durable
        // Session-lane transaction in `update_thread_activation`. A separate
        // preflight query here duplicated the same predecessor/running/oldest
        // checks without adding authority and widened the race between check
        // and mutation. A losing transition remains queued and is selected by
        // the normal refill after the current lane owner releases it.
        self.observability.record_turn_stage_since_boundary(
            &activation.root_turn_id,
            Some(&activation.context_id),
            Some(&activation.session_id),
            "ingress.claim_message.completed",
            "scheduler.await_activation_admission",
            "ok",
            Some("from=ingress.claim_message.completed,to=scheduler.activation_admission"),
        );
        let admission_started = Instant::now();
        let admission_permit = match self
            .activation_admission
            .acquire(activation_admission_key(&activation, event))
            .await
        {
            Ok(permit) => permit,
            Err(ActivationAdmissionError::AlreadyLocal(_)) => return Ok(None),
            Err(error @ ActivationAdmissionError::WindowFull { .. }) => {
                // The Activation and its claimed Signal batch remain durably
                // queued. A permit/window change wakes the refill loop, which
                // re-dispatches this Trigger when it can enter the window.
                tracing::info!(
                    activation_id = %activation.id,
                    session_id = %activation.session_id,
                    %error,
                    event_code = "orchestrator.activation.backpressure_delayed",
                    "Activation encountered bounded backpressure and was delayed rather than failed"
                );
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        self.observability.record_turn_stage(
            &activation.root_turn_id,
            Some(&activation.context_id),
            Some(&activation.session_id),
            "scheduler.activation_admission",
            admission_started.elapsed(),
            "ok",
            None,
        );
        self.observability.mark_turn_status(
            &activation.root_turn_id,
            crate::observability::TurnTraceStatus::InFlight,
        );
        // Admission can wait longer than an entire lease. Only the worker
        // leaving that queue is about to own physical execution.
        let lease_expires_at = Utc::now() + self.activation_lease_duration();
        let transition_started = Instant::now();
        match self
            .transition_thread_activation(
                &activation,
                ThreadActivationStatus::Running,
                Some(self.runtime_claimant_id.clone()),
                Some(lease_expires_at),
                None,
                &activation.trigger_event_id,
                "ActivationAdmission",
            )
            .await?
        {
            ThreadActivationMutation::Updated(claimed) => {
                self.observability.record_operation(
                    "storage",
                    "activation_to_running",
                    transition_started.elapsed(),
                    "ok",
                );
                self.observability.record_turn_checkpoint(
                    &claimed.root_turn_id,
                    Some(&claimed.context_id),
                    Some(&claimed.session_id),
                    "scheduler.to_activation_running",
                    "ok",
                );
                self.observability
                    .mark_turn_boundary(&claimed.root_turn_id, "scheduler.activation_running");
                self.arm_activation_lease(&claimed).await?;
                match new_publication_event_id("thread_activation_state") {
                    Ok(event_id) => {
                        let event = Event::new(
                            event_id,
                            "Runtime-Orchestrator".to_string(),
                            "runtime_ephemeral".to_string(),
                            "runtime/thread_activation_state".to_string(),
                            vec![
                                ("context_id".to_string(), json!(claimed.context_id)),
                                ("session_id".to_string(), json!(claimed.session_id)),
                                ("thread_id".to_string(), json!(thread.id)),
                                ("root_turn_id".to_string(), json!(claimed.root_turn_id)),
                                ("activation_id".to_string(), json!(claimed.id)),
                                ("status".to_string(), json!("running")),
                            ]
                            .into_iter()
                            .collect(),
                        );
                        if let Err(error) = self.bus.publish_ephemeral(event).await {
                            tracing::debug!(
                                session_id = %claimed.session_id,
                                activation_id = %claimed.id,
                                %error,
                                event_code = "orchestrator.activation.ephemeral_state_publish_failed",
                                "Failed to publish ephemeral thread_activation_state event"
                            );
                        }
                    }
                    Err(error) => {
                        tracing::debug!(
                            session_id = %claimed.session_id,
                            activation_id = %claimed.id,
                            %error,
                            event_code = "orchestrator.activation.ephemeral_state_identity_failed",
                            "Failed to create ephemeral thread_activation_state event identity"
                        );
                    }
                }
                Ok(Some(AdmittedThreadActivation {
                    record: claimed,
                    fresh_activation,
                    _permit: admission_permit,
                }))
            }
            ThreadActivationMutation::Conflict { .. } => Ok(None),
            ThreadActivationMutation::NotFound => Err(format!(
                "Thread Activation '{}' disappeared during claim",
                activation.id
            )
            .into()),
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn finish_thread_activation(
        &self,
        activation: &ThreadActivationRecord,
        status: ThreadActivationStatus,
    ) -> Result<ThreadActivationRecord, DynError> {
        self.finish_activation_with_authority(activation, status, Some(&self.runtime_claimant_id))
            .await
    }

    // Objective control addresses the exact registered Activation even when
    // it is parked on approval or held by another worker.
    pub(in crate::orchestrator::orchestrator) async fn cancel_objective_activation(
        &self,
        activation: &ThreadActivationRecord,
    ) -> Result<ThreadActivationRecord, DynError> {
        self.finish_activation_with_authority(activation, ThreadActivationStatus::Cancelled, None)
            .await
    }

    async fn finish_activation_with_authority(
        &self,
        activation: &ThreadActivationRecord,
        status: ThreadActivationStatus,
        expected_claimant: Option<&str>,
    ) -> Result<ThreadActivationRecord, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread Activation requires a persistent SessionStore")?;
        let mut last_error = None;
        for retry in 0..5u64 {
            let current = match session_store.get_thread_activation(&activation.id).await {
                Ok(Some(current)) => current,
                Ok(None) => {
                    return Err(format!(
                        "Thread Activation '{}' disappeared during completion",
                        activation.id
                    )
                    .into());
                }
                Err(error) => {
                    last_error = Some(error.to_string());
                    tokio::time::sleep(std::time::Duration::from_millis(
                        25u64.saturating_mul(1 << retry),
                    ))
                    .await;
                    continue;
                }
            };
            if current.status.is_terminal() {
                if let Err(error) = self.cancel_activation_lease(&current.id).await {
                    tracing::warn!(event_code = "orchestrator.activation.lease_timer_cancel_failed", activation_id = %current.id, %error, "Activation is terminal but its lease Timer could not be cancelled");
                }
                return Ok(current);
            }
            if expected_claimant.is_some()
                && (current.status != ThreadActivationStatus::Running
                    || current.claimed_by.as_deref() != expected_claimant
                    || current.generation != activation.generation)
            {
                // Recovery retained the Activation ID, not this worker's
                // authority. Leave the replacement's lease timer armed.
                return Ok(current);
            }
            match self
                .transition_thread_activation(
                    &current,
                    status,
                    None,
                    None,
                    current.context_snapshot_version,
                    &current.trigger_event_id,
                    "ActivationCompletion",
                )
                .await
            {
                Ok(ThreadActivationMutation::Updated(updated)) => {
                    self.observability.record_turn_checkpoint(
                        &updated.root_turn_id,
                        Some(&updated.context_id),
                        Some(&updated.session_id),
                        "scheduler.activation_terminal",
                        status.as_str(),
                    );
                    if let Err(error) = self.cancel_activation_lease(&updated.id).await {
                        tracing::warn!(event_code = "orchestrator.activation.lease_timer_cancel_failed", activation_id = %updated.id, %error, "Activation is terminal but its lease Timer could not be cancelled");
                    }
                    return Ok(updated);
                }
                Ok(ThreadActivationMutation::Conflict { current })
                    if current.status.is_terminal() =>
                {
                    if let Err(error) = self.cancel_activation_lease(&current.id).await {
                        tracing::warn!(event_code = "orchestrator.activation.lease_timer_cancel_failed", activation_id = %current.id, %error, "Activation is terminal but its lease Timer could not be cancelled");
                    }
                    return Ok(current);
                }
                Ok(ThreadActivationMutation::Conflict { current }) => {
                    // Lease heartbeats and recovery both advance revision.
                    // Reload and retry the terminal CAS instead of stranding a
                    // healthy completed evaluation as `running`.
                    last_error = Some(format!(
                        "revision={} status={}",
                        current.revision,
                        current.status.as_str()
                    ));
                }
                Ok(ThreadActivationMutation::NotFound) => {
                    return Err(format!(
                        "Thread Activation '{}' disappeared during completion",
                        activation.id
                    )
                    .into());
                }
                Err(error) => {
                    last_error = Some(error.to_string());
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                25u64.saturating_mul(1 << retry),
            ))
            .await;
        }
        Err(format!(
            "Thread Activation '{}' exhausted retries while persisting its terminal state: {}",
            activation.id,
            last_error.unwrap_or_else(|| "unknown persistence error".to_string())
        )
        .into())
    }

    fn ensure_snapshot_claim(&self, current: &ThreadActivationRecord) -> Result<(), DynError> {
        if current.status != ThreadActivationStatus::Running
            || current.claimed_by.as_deref() != Some(self.runtime_claimant_id.as_str())
        {
            return Err(format!(
                "Thread Activation '{}' lost its claim before recording the Context snapshot",
                current.id
            )
            .into());
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn record_activation_context_snapshot(
        &self,
        activation: &ThreadActivationRecord,
        context_version: u64,
    ) -> Result<(), DynError> {
        let mut last_conflict = None;
        let mut current = activation.clone();
        for retry in 0..5u64 {
            self.ensure_snapshot_claim(&current)?;
            if current.context_snapshot_version == Some(context_version) {
                return Ok(());
            }
            if let Some(recorded_version) = current.context_snapshot_version {
                return Err(format!(
                    "Thread Activation '{}' Context snapshot version conflict: recorded version={} but attempted version={}",
                    current.id, recorded_version, context_version
                )
                .into());
            }
            match self
                .transition_thread_activation(
                    &current,
                    current.status,
                    current.claimed_by.clone(),
                    current.lease_expires_at,
                    Some(context_version),
                    &current.trigger_event_id,
                    "ContextSnapshot",
                )
                .await?
            {
                ThreadActivationMutation::Updated(updated) => {
                    self.arm_activation_lease(&updated).await?;
                    return Ok(());
                }
                ThreadActivationMutation::Conflict {
                    current: conflict_current,
                } => {
                    self.ensure_snapshot_claim(&conflict_current)?;
                    if conflict_current.context_snapshot_version == Some(context_version) {
                        return Ok(());
                    }
                    // Lease heartbeats and concurrent tool-result wakes advance
                    // the Activation revision without changing the Context
                    // snapshot. Reload the latest record and retry the CAS
                    // instead of turning a healthy execution into an internal
                    // terminal failure.
                    last_conflict = Some(conflict_current.revision);
                    // The mutation returns the authoritative current row, so a
                    // separate reload before retry would only add another
                    // database round trip.
                    current = conflict_current;
                }
                ThreadActivationMutation::NotFound => {
                    return Err(format!(
                        "Thread Activation '{}' disappeared while recording its Context snapshot",
                        activation.id
                    )
                    .into());
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                25u64.saturating_mul(1 << retry),
            ))
            .await;
        }
        Err(format!(
            "Thread Activation '{}' exhausted retries while committing its Context snapshot: last_revision={:?}",
            activation.id, last_conflict
        )
        .into())
    }

    pub(in crate::orchestrator::orchestrator) async fn rebind_activation_context_snapshot_after_maintenance(
        &self,
        activation: &ThreadActivationRecord,
        context_version: u64,
    ) -> Result<(), DynError> {
        let mut last_conflict = None;
        // `run_attempt` deliberately keeps the original Activation immutable
        // across retries. Its first Provider request has already persisted the
        // pre-maintenance Context snapshot, so the exceptional rebind must
        // begin from the authoritative row rather than treating that durable
        // vN binding as a conflicting first bind of vN+1.
        let mut current = self
            .context_engine
            .session_store()
            .ok_or("Context snapshot rebind requires a persistent SessionStore")?
            .get_thread_activation(&activation.id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Thread Activation '{}' disappeared before rebinding its Context snapshot after maintenance",
                    activation.id
                )
            })?;
        for retry in 0..5u64 {
            self.ensure_snapshot_claim(&current)?;
            if current.context_snapshot_version == Some(context_version) {
                return Ok(());
            }
            let Some(recorded_version) = current.context_snapshot_version else {
                return self
                    .record_activation_context_snapshot(&current, context_version)
                    .await;
            };
            if context_version <= recorded_version {
                return Err(format!(
                    "Thread Activation '{}' has a non-monotonic post-maintenance Context snapshot: recorded version={} but attempted to rebind version={}",
                    current.id, recorded_version, context_version
                )
                .into());
            }
            match self
                .transition_thread_activation(
                    &current,
                    current.status,
                    current.claimed_by.clone(),
                    current.lease_expires_at,
                    Some(context_version),
                    &current.trigger_event_id,
                    "ContextSnapshotAfterMaintenance",
                )
                .await?
            {
                ThreadActivationMutation::Updated(updated) => {
                    self.arm_activation_lease(&updated).await?;
                    return Ok(());
                }
                ThreadActivationMutation::Conflict {
                    current: conflict_current,
                } => {
                    self.ensure_snapshot_claim(&conflict_current)?;
                    if conflict_current.context_snapshot_version == Some(context_version) {
                        return Ok(());
                    }
                    last_conflict = Some(conflict_current.revision);
                    current = conflict_current;
                }
                ThreadActivationMutation::NotFound => {
                    return Err(format!(
                        "Thread Activation '{}' disappeared while rebinding its Context snapshot after maintenance",
                        activation.id
                    )
                    .into());
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                25u64.saturating_mul(1 << retry),
            ))
            .await;
        }
        Err(format!(
            "Thread Activation '{}' exhausted retries while rebinding its post-maintenance Context snapshot: last_revision={:?}",
            activation.id, last_conflict
        )
        .into())
    }

    pub(in crate::orchestrator::orchestrator) async fn pending_routed_inputs(
        &self,
        activation: &ThreadActivationRecord,
    ) -> Result<usize, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread pending-input check requires a persistent SessionStore")?;
        Ok(usize::from(
            session_store
                .next_pending_thread_signal(
                    &session_store
                        .get_thread_by_root(&activation.root_turn_id)
                        .await?
                        .ok_or_else(|| {
                            format!(
                                "Activation '{}' belongs to Thread '{}', which does not exist",
                                activation.id, activation.root_turn_id
                            )
                        })?
                        .id,
                )
                .await?
                .is_some(),
        ))
    }

    // The first signal is the scheduler wake-up, not necessarily the tool
    // result that carries the image. Resolve only this activation's receipts.
    // No historical cache entry or other thread can grant native media.
    async fn continuation_events(
        &self,
        activation: &ThreadActivationRecord,
        view: &ContextView,
        trigger: Option<&Event>,
        primary: Option<String>,
    ) -> Result<Vec<Event>, DynError> {
        let scope = || QueryFilter {
            session_id: Some(activation.session_id.clone()),
            root_turn_id: Some(activation.root_turn_id.clone()),
            through_sequence: Some(view.event_sequence_upper_bound),
            event_visibility_snapshot: view.event_visibility_snapshot.clone(),
            ..Default::default()
        };
        let mut attempts = Vec::new();
        let mut selected = HashSet::new();
        let mut groups = HashSet::new();
        if let Some(id) = primary.as_ref() {
            attempts.push(id.clone());
        }
        let thread = view
            .activation
            .as_ref()
            .and_then(|f| f.thread_id.clone())
            .unwrap_or_else(|| stable_thread_id(&activation.root_turn_id));
        let mut extra = BTreeSet::new();
        if let Some(focus) = view.activation.as_ref() {
            for signal in &focus.signal_batch {
                if signal.event_id != activation.trigger_event_id
                    && matches!(
                        signal.kind.as_str(),
                        "chat/tool_output" | "runtime/action_group_settled"
                    )
                {
                    extra.insert(signal.event_id.clone());
                }
            }
        }
        // Pending visible outputs will be atomically claimed at admission.
        let pending = view
            .thread_signals
            .iter()
            .filter(|signal| {
                signal.thread_id == thread
                    && signal.thread_generation == activation.generation
                    && signal.status == crate::memory::ThreadSignalStatus::Pending
                    && signal.kind == "chat/tool_output"
            })
            .map(|signal| signal.event_id.as_str())
            .collect::<HashSet<_>>();
        if !pending.is_empty() {
            extra.extend(
                view.observations
                    .iter()
                    .filter(|o| pending.contains(o.id.as_str()))
                    .map(|o| o.id.clone()),
            );
        }
        extra.retain(|id| !view.state.retired.contains(id));
        if !extra.is_empty() {
            let signals = self
                .store
                .query(QueryFilter {
                    thread_id: Some(thread.clone()),
                    event_ids: extra.into_iter().collect(),
                    ..scope()
                })
                .await?;
            for signal in signals {
                let Some(id) = signal.payload.get("attempt_id").and_then(|v| v.as_str()) else {
                    continue;
                };
                if signal.topic == "runtime/action_group_settled" {
                    groups.insert(id.to_owned());
                } else if signal.event_type == TYPE_TOOL_OUTPUT && has_native_media(&signal) {
                    selected.insert(signal.id.clone());
                } else {
                    continue;
                }
                if !attempts.iter().any(|a| a == id) {
                    attempts.push(id.to_owned());
                }
            }
        }
        let deferred = trigger.is_some_and(|e| {
            e.payload.get("tool_name").and_then(|v| v.as_str()) == Some("exec/background")
        });
        let mut events = Vec::new();
        for id in attempts {
            // One indexed, immutable physical tool batch, including its call.
            let batch = self
                .store
                .query(QueryFilter {
                    attempt_id: Some(id.clone()),
                    types: vec![TYPE_AGENT_CALL.to_string(), TYPE_TOOL_OUTPUT.to_string()],
                    excluded_topics: vec!["chat/context_inspect".to_string()],
                    ..scope()
                })
                .await?;
            let main = primary.as_ref() == Some(&id);
            if !main
                && !batch
                    .iter()
                    .any(|e| e.event_type == TYPE_TOOL_OUTPUT && has_native_media(e))
            {
                continue;
            }
            for e in batch {
                if e.event_type == TYPE_TOOL_OUTPUT {
                    if view.state.retired.contains(&e.id) {
                        continue;
                    }
                    if !main && !groups.contains(&id) && !selected.contains(&e.id) {
                        continue;
                    }
                    if has_native_media(&e) {
                        // A later completion of an asynchronous command cannot
                        // replay an image from the original invocation.
                        if main && deferred && !selected.contains(&e.id) && !groups.contains(&id) {
                            continue;
                        }
                        if e.payload
                            .get("thread_id")
                            .and_then(|x| x.as_str())
                            .is_some_and(|t| t != thread)
                            || e.payload
                                .get("thread_generation")
                                .and_then(|x| x.as_u64())
                                .is_some_and(|g| g != activation.generation)
                        {
                            return Err(
                                "Media output belongs to a different thread generation".into()
                            );
                        }
                    }
                }
                events.push(e);
            }
        }
        Ok(events)
    }

    /// Build only the current native function-call handshake. Historical
    /// results remain ordinary observations in the compiled Context.
    pub(in crate::orchestrator::orchestrator) async fn tool_continuation_for_trigger(
        &self,
        activation: &ThreadActivationRecord,
        view: &ContextView,
        trigger: Option<&Event>,
        context_observations: &[ContextObservation],
        protocol: ResponseAnnotationProtocol,
    ) -> Result<ToolContinuationEnvelope, DynError> {
        let session_id = activation.session_id.as_str();
        let retired_observation_ids = &view.state.retired;
        // A Human answer owns a new Activation, but closes the *original*
        // native question call. Restore only its durable correlated receipt,
        // never an attempt_id or Objective supplied by a caller.
        let answer_attempt = if let Some(answer) = trigger {
            if let Some(reply) =
                crate::steering::destination(answer)?.and_then(|value| value.user_input_reply())
            {
                let request = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(reply.request_id.clone()),
                        session_id: Some(session_id.to_owned()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .next()
                    .ok_or("Accepted question reply has no saved native request")?;
                let expected = crate::user_input::answer_receipt(&request, answer)?;
                let receipt = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(expected.id.clone()),
                        session_id: Some(session_id.to_owned()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .next()
                    .ok_or("Accepted question reply has no durable native result")?;
                if !crate::user_input::is_answer_receipt(&receipt)
                    || receipt.payload != expected.payload
                    || receipt.timestamp != expected.timestamp
                {
                    return Err(
                        "Question reply continuation does not match its committed Human receipt"
                            .into(),
                    );
                }
                receipt
                    .payload
                    .get("attempt_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            } else {
                None
            }
        } else {
            None
        };
        let trigger_attempt_id = answer_attempt.or_else(|| {
            trigger
                .and_then(|event| event.payload.get("attempt_id"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        });
        let events = self
            .continuation_events(activation, view, trigger, trigger_attempt_id)
            .await?;
        let mut outputs = HashMap::<(String, String), Event>::new();
        for event in &events {
            if event.event_type != TYPE_TOOL_OUTPUT {
                continue;
            }
            let Some(attempt_id) = event
                .payload
                .get("attempt_id")
                .and_then(|value| value.as_str())
            else {
                continue;
            };
            let Some(tool_call_id) = event
                .payload
                .get("tool_call_id")
                .and_then(|value| value.as_str())
            else {
                continue;
            };
            outputs.insert(
                (attempt_id.to_string(), tool_call_id.to_string()),
                event.clone(),
            );
        }

        let mut continuation = ToolContinuationEnvelope::default();
        let mut known_format_refs = BTreeSet::new();
        let observations = context_observations
            .iter()
            .map(|observation| (observation.id.as_str(), observation))
            .collect::<HashMap<_, _>>();
        for event in &events {
            if event.topic != "chat/assistant_call" || retired_observation_ids.contains(&event.id) {
                continue;
            }
            let Some(attempt_id) = event
                .payload
                .get("attempt_id")
                .and_then(|value| value.as_str())
            else {
                continue;
            };
            let calls_value = event
                .payload
                .get("continuation_tool_calls")
                // Read Events written before
                // the one-shot continuation envelope replaced turn transcripts.
                .or_else(|| event.payload.get("transcript_tool_calls"))
                .or_else(|| event.payload.get("tool_calls"));
            let Some(calls_value) = calls_value else {
                continue;
            };
            let native = event
                .payload
                .get("provider_continuation")
                .and_then(|v| serde_json::from_value::<ProviderContinuation>(v.clone()).ok());
            let calls = retain_pending_continuation_calls(
                attempt_id,
                serde_json::from_value::<Vec<crate::llm::ToolCall>>(calls_value.clone())?,
                &outputs,
                retired_observation_ids,
                native.as_ref(),
            );
            if calls.is_empty() {
                continue;
            }

            if let Some(provider_continuation) = native {
                continuation
                    .messages
                    .push(provider_continuation_message(provider_continuation)?);
            }
            continuation.messages.push(Message {
                role: "assistant".to_string(),
                content: event
                    .payload
                    .get("raw_text")
                    .or_else(|| event.payload.get("text"))
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string(),
                name: None,
                tool_call_id: None,
                tool_calls: Some(calls.clone()),
            });
            for call in calls {
                let Some(output) = outputs.get(&(attempt_id.to_string(), call.id.clone())) else {
                    continue;
                };
                if context_tx_output_succeeded(output) {
                    // Only the signed handshake needs this acknowledgment. Mind already
                    // contains the commit. Do not inject the transaction as a new Delta.
                    continuation.messages.push(Message {
                        role: "tool".into(),
                        content: r#"{"status":"committed"}"#.into(),
                        name: None,
                        tool_call_id: Some(call.id),
                        tool_calls: None,
                    });
                    continue;
                }
                continuation.delivered_output_ids.insert(output.id.clone());
                continuation.delivered_output_sequence_upper_bound = continuation
                    .delivered_output_sequence_upper_bound
                    .max(output.sequence.unwrap_or(0));
                if let Some(delta) = observations
                    .get(output.id.as_str())
                    .and_then(|observation| {
                        prompt_cache_structured_delta(
                            event,
                            &call,
                            observation,
                            observations.get(event.id.as_str()).copied(),
                            protocol,
                            &mut known_format_refs,
                            false,
                        )
                    })
                {
                    continuation.structured_deltas.push(delta);
                }
                continuation
                    .messages
                    .push(self.standard_tool_result_message(&call, output));
                if let Some(items) = output
                    .payload
                    .get("model_attachments")
                    .and_then(serde_json::Value::as_array)
                {
                    if let Some(message) = crate::model_input::attachment_message_from_metadata(
                        &self.message_attachment_root,
                        items,
                        self.model_input_config.request_limits(),
                    )
                    .await?
                    {
                        // Require the same ownership and generation as retained
                        // images. A mixed or unbound attachment still needs an
                        // explicit evaluation, even when its tool succeeded.
                        let owned_images = call.function.name == "read"
                            && view
                                .activation
                                .as_ref()
                                .and_then(|a| a.thread_id.as_deref())
                                .is_some_and(|id| {
                                    crate::orchestrator::context::owned_image_step(
                                        output, activation, id,
                                    )
                                });
                        continuation.media.insert(
                            output.id.clone(),
                            DeltaMedia {
                                index: continuation.messages.len(),
                                count: items.len(),
                                owned_images,
                            },
                        );
                        continuation.messages.push(message);
                    }
                }
            }
        }
        Ok(continuation)
    }

    async fn resolve_session_seed_from_call(
        &self,
        req: &SessionDeltaCacheRequest<'_>,
        call: &Event,
    ) -> Result<Option<(Event, PromptCacheTransportSeed)>, DynError> {
        let version = Some(u64::from(PROMPT_CACHE_TRANSPORT_SEED_VERSION));
        let (id, sequence) = if call.payload.get("seed_version").and_then(|v| v.as_u64()) == version
        {
            (call.id.as_str(), call.sequence)
        } else if call.payload.get("step_version").and_then(|v| v.as_u64()) == version {
            let Some(id) = call.payload.get("seed_event_id").and_then(|v| v.as_str()) else {
                return Ok(None);
            };
            let sequence = call
                .payload
                .get("seed_event_sequence")
                .and_then(|v| v.as_u64());
            if sequence >= call.sequence {
                return Ok(None);
            }
            (id, sequence)
        } else {
            return Ok(None);
        };
        let Some(seq) = sequence.filter(|n| *n > 0 && *n <= req.event_sequence_upper_bound) else {
            return Ok(None);
        };
        let Some(mut rows) = self
            .store
            .read_prompt_cache_events(req.cache_read(
                crate::memory::prompt_cache_page::PromptCacheWindow::Seed(id),
            ))
            .await?
        else {
            return Ok(None);
        };
        let Some(mut seed_event) = rows.pop() else {
            return Ok(None);
        };
        if seed_event.id != id
            || seed_event.sequence != Some(seq)
            || seed_event
                .payload
                .get("session_id")
                .and_then(|v| v.as_str())
                != Some(req.session_id)
        {
            return Ok(None);
        }
        let Some(seed) = seed_event
            .payload
            .remove("prompt_cache_transport_seed")
            .and_then(|v| serde_json::from_value::<PromptCacheTransportSeed>(v).ok())
        else {
            return Ok(None);
        };
        Ok(Some((seed_event, seed)))
    }

    async fn concurrent_seed(
        &self,
        req: &SessionDeltaCacheRequest<'_>,
        latest: &Event,
    ) -> Result<Option<(Event, PromptCacheTransportSeed, DeltaEvaluation)>, DynError> {
        let Some(read) = overlapping_seed_window(req, latest) else {
            return Ok(None);
        };
        let Some(pointer) = self
            .store
            .read_prompt_cache_events(read)
            .await?
            .and_then(|mut rows| rows.pop())
        else {
            return Ok(None);
        };
        let Some((event, seed)) = self.resolve_session_seed_from_call(req, &pointer).await? else {
            return Ok(None);
        };
        if seed.context_version != Some(req.context_version) {
            return Ok(None);
        }
        let Ok((false, forms)) = Self::compatible_seed_evaluation(req, &event, &seed, false) else {
            return Ok(None);
        };
        Ok(Some((event, seed, forms)))
    }

    pub(super) fn compatible_seed_evaluation(
        req: &SessionDeltaCacheRequest<'_>,
        seed_event: &Event,
        seed: &PromptCacheTransportSeed,
        bound: bool,
    ) -> Result<(bool, DeltaEvaluation), DeltaReason> {
        let version = seed.context_version.ok_or(DeltaReason::SeedUnavailable)?;
        let advance = (version < req.context_version).then_some((version, req.context_version));
        let prior_pressure = seed
            .pressure_level
            .as_deref()
            .ok_or(DeltaReason::SeedUnavailable)?;
        let ordinary = |level: &str| matches!(level, "normal" | "notice" | "warning");
        let pressure_changed = prior_pressure != req.pressure_level;
        if seed.version != PROMPT_CACHE_TRANSPORT_SEED_VERSION
            || seed.session_contract_digest.as_deref() != Some(req.session_contract_digest)
            || version > req.context_version
        {
            return Err(DeltaReason::ContractChanged);
        }
        // Only the request-local split evaluation can switch to maintenance.
        // Never replay a maintenance projection as a baseline.
        let maintenance = req.split_state && req.pressure_level == "critical";
        if !ordinary(prior_pressure) || !(ordinary(req.pressure_level) || maintenance) {
            return Err(DeltaReason::CriticalProjection);
        }
        if prompt_cache_seed_requires_rebase(seed, req.retired_observation_ids) {
            return Err(DeltaReason::Retired);
        }
        if !receipt_cache_seed_sources_visible(seed, req.context_observations) {
            return Err(DeltaReason::SourceUnavailable);
        }
        let seed_root = seed.root_turn_id.as_deref().or_else(|| {
            seed_event
                .payload
                .get("root_turn_id")
                .and_then(serde_json::Value::as_str)
        });
        let is_same_root = seed_root == Some(req.root_turn_id);
        let state_changed = advance.is_none()
            && seed.observation_state_fingerprint.as_deref()
                != Some(req.observation_state_fingerprint);
        if is_same_root {
            if seed.contract_digest != req.legacy_contract_digest {
                return Err(DeltaReason::ContractChanged);
            }
        } else {
            if !(req.allow_cross_turn || (bound && req.allow_bound_turn)) {
                return Err(DeltaReason::CrossTurnBlocked);
            }
            if state_changed
                || req.context_observations.iter().any(|obs| {
                    seed.context_observation_ids.contains(&obs.id)
                        && !context_observation_is_reusable(obs)
                })
            {
                return Err(DeltaReason::ObservationChanged);
            }
        }
        // Check the rendered seed prefix while parsing both views for this
        // evaluation. A matching usage counter alone cannot prove visibility.
        let forms = current_evaluation_forms(
            &seed.context_message,
            req.current_context_message,
            req.context_message_prefix,
            (!is_same_root || advance.is_some() || pressure_changed)
                .then_some(seed.context_observation_ids.len()),
            advance,
            (req.split_state && (!is_same_root || advance.is_some())).then_some((seed, req)),
        )
        .ok_or(if advance.is_some() {
            DeltaReason::MindProjectionChanged
        } else {
            DeltaReason::ProjectionChanged
        })?;
        if forms.visibility.is_none() {
            return Err(DeltaReason::DirectoryChanged);
        }
        if !is_same_root
            && seed.session_directory_fingerprint.as_deref()
                != Some(req.session_directory_fingerprint)
            && !forms.refreshed_directory
        {
            return Err(DeltaReason::DirectoryChanged);
        }
        // On a transition require a verified replacement in the actual tail.
        // The subsequent Full vs Delta measurement gate still applies.
        if maintenance && !forms.has_maintenance_directive() {
            return Err(DeltaReason::CriticalProjection);
        }
        if pressure_changed && !forms.reports_pressure(req.pressure_level) {
            return Err(DeltaReason::PressureChanged);
        }
        Ok((is_same_root, forms))
    }

    /// Bounded, indexed reconstruction of an immutable Context seed plus ordered
    /// delta blocks across attempts and user turns within one Session.
    pub(in crate::orchestrator::orchestrator) async fn structured_delta_cache_transport_for_session(
        &self,
        req: SessionDeltaCacheRequest<'_>,
    ) -> Result<DeltaLookup, DynError> {
        use crate::memory::prompt_cache_page::PromptCacheWindow;

        let Some(recent_calls) = self
            .store
            .read_prompt_cache_events(req.cache_read(PromptCacheWindow::CallPointers {
                root_turn_id: req.root_turn_id,
                version: PROMPT_CACHE_TRANSPORT_SEED_VERSION,
            }))
            .await?
        else {
            return Ok(DeltaLookup::Start(DeltaReason::DirectoryUnavailable));
        };
        // Prefer the bound root when a sibling finished later. A new root
        // can adopt a session branch only after the full admission proof.
        let mut candidate = None;
        let mut reason = DeltaReason::SeedUnavailable;
        let Some((latest, earlier)) = recent_calls.split_last() else {
            return Ok(DeltaLookup::Start(DeltaReason::Initial));
        };
        let same_root = earlier.iter().rev().find(|call| {
            call.payload.get("root_turn_id").and_then(|v| v.as_str()) == Some(req.root_turn_id)
                && ["seed_version", "step_version"].iter().any(|key| {
                    call.payload.get(*key).and_then(|v| v.as_u64())
                        == Some(u64::from(PROMPT_CACHE_TRANSPORT_SEED_VERSION))
                })
        });
        let own = same_root.filter(|_| {
            latest.payload.get("root_turn_id").and_then(|v| v.as_str()) != Some(req.root_turn_id)
        });
        for (call, allow_cross_turn) in own
            .map(|call| (call, false))
            .into_iter()
            .chain(std::iter::once((latest, true)))
            .chain(
                same_root
                    .filter(|_| own.is_none())
                    .map(|call| (call, false)),
            )
        {
            if let Some((event, seed)) = self.resolve_session_seed_from_call(&req, call).await? {
                // A current-root step already referencing this exact seed
                // continues its own branch. Never adopt a peer's branch to
                // work around the first-use cross-turn check.
                // A newer call may be a sibling that adopted this same seed.
                // The directory already holds our own pointer, so proving the
                // binding never requires another history read.
                let bound = std::iter::once(call)
                    .chain(same_root.filter(|_| req.split_state))
                    .find(|call| {
                        call.payload.get("root_turn_id").and_then(|v| v.as_str())
                            == Some(req.root_turn_id)
                            && call.payload.get("step_version").and_then(|v| v.as_u64())
                                == Some(u64::from(PROMPT_CACHE_TRANSPORT_SEED_VERSION))
                            && call.payload.get("seed_event_id").and_then(|v| v.as_str())
                                == Some(event.id.as_str())
                            && call
                                .payload
                                .get("seed_event_sequence")
                                .and_then(|v| v.as_u64())
                                == event.sequence
                    })
                    .map(|call| call.id.as_str());
                match Self::compatible_seed_evaluation(&req, &event, &seed, bound.is_some()) {
                    Ok((same, forms)) if same || allow_cross_turn || bound.is_some() => {
                        candidate = Some((event, seed, same, forms, bound));
                        break;
                    }
                    Ok(_) => reason = DeltaReason::CrossTurnBlocked,
                    Err(rejected) => reason = rejected,
                }
            }
        }
        // An effort/tool switch or a terminal objective call without a cache
        // pointer must not evict a different contract's most recent Seed.
        // Seek only this exact Session + contract under the same snapshot.
        // Never cross a retirement, corrupt lineage or revocation by trying
        // progressively older seeds. The normal history proof still follows.
        if candidate.is_none()
            && req.split_state
            && req.allow_cross_turn
            && matches!(
                reason,
                DeltaReason::ContractChanged | DeltaReason::SeedUnavailable
            )
        {
            if let Some(pointer) = self
                .store
                .read_prompt_cache_events(req.cache_read(PromptCacheWindow::BranchSeed {
                    contract: req.session_contract_digest,
                }))
                .await?
                .and_then(|mut rows| rows.pop())
            {
                if let Some((event, seed)) =
                    self.resolve_session_seed_from_call(&req, &pointer).await?
                {
                    match Self::compatible_seed_evaluation(&req, &event, &seed, false) {
                        Ok((false, forms)) => candidate = Some((event, seed, false, forms, None)),
                        Ok((true, _)) => {} // Same-root recovery needs its original call pointer.
                        Err(rejected) => reason = rejected,
                    }
                }
            }
        }
        // A late completion may point back through a retirement even though
        // another request already published a clean seed. A pointer is only
        // a hint. Apply the same admission, lineage, media and budget checks.
        if candidate.is_none() && same_root.is_none() && reason == DeltaReason::Retired {
            if let Some((event, seed, forms)) = self.concurrent_seed(&req, latest).await? {
                candidate = Some((event, seed, false, forms, None));
            }
        }
        let Some((seed_event, seed, is_same_root, evaluation, bound)) = candidate else {
            return Ok(DeltaLookup::Start(reason));
        };
        let Some(seed_sequence) = seed_event.sequence else {
            return Ok(DeltaLookup::Start(DeltaReason::SeedUnavailable));
        };
        let Some(mut events) = self
            .store
            .read_prompt_cache_events(req.cache_read(PromptCacheWindow::Lineage {
                from: seed_sequence,
                root_turn_id: is_same_root.then_some(req.root_turn_id),
            }))
            .await?
        else {
            return Ok(DeltaLookup::Start(DeltaReason::LineageUnavailable));
        };
        // A filtered, unavailable, or over-budget page is not valid lineage.
        if events.first().map(|event| event.id.as_str()) != Some(seed_event.id.as_str()) {
            return Ok(DeltaLookup::Start(DeltaReason::LineageUnavailable));
        }
        if !is_same_root {
            if let Some(bound) = bound {
                if !isolate_bound_lineage(
                    &mut events,
                    req.root_turn_id,
                    req.context_observations,
                    req.retired_observation_ids,
                    &seed_event,
                    bound,
                    req.split_state,
                ) {
                    return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
                }
            }
        }
        // An adopted branch needs the observations at their original position,
        // including those preceding a completed wait. Do not import a sibling's
        // pending wait just because it used the same seed. Only a subsequent
        // assistant event on that root and seed can close the gap.
        if !is_same_root && events.iter().any(|e| e.topic == "runtime/thread_waiting") {
            let mut resumed = HashMap::new();
            for e in events.iter().rev() {
                if e.topic == "chat/assistant_call" {
                    if let (Some(root), Some(step)) = (
                        e.payload.get("root_turn_id").and_then(|v| v.as_str()),
                        e.payload.get("prompt_cache_lineage_step"),
                    ) {
                        if step["seed_event_id"] == seed_event.id
                            && step["seed_event_sequence"] == seed_sequence
                            && step["root_turn_id"] == root
                        {
                            resumed
                                .entry(root.to_owned())
                                .or_insert(e.sequence.unwrap_or(0));
                        }
                    }
                }
            }
            events.retain(|e| {
                e.topic != "runtime/thread_waiting"
                    || e.payload
                        .get("root_turn_id")
                        .and_then(|v| v.as_str())
                        .is_some_and(|root| {
                            root == req.root_turn_id
                                || resumed
                                    .get(root)
                                    .is_some_and(|&last| e.sequence.is_some_and(|seq| seq < last))
                        })
            });
        }
        // The Session lineage is the only source for executable tool history.
        // Read a bounded Context proof only when a version would otherwise
        // be missing. The same owner and database snapshot must see it.
        let DeltaEvaluation {
            mut forms,
            visibility,
            mut mind,
            mut patch,
            late,
            ..
        } = evaluation;
        if let Some(labels) = req.mind_source_labels {
            if !mind.bind_source_labels(labels) {
                return Ok(DeltaLookup::Start(DeltaReason::MindReceiptMismatch));
            }
        }
        let mut verified = if let Some(v) = mind.verify(&events, req.context_observations) {
            v
        } else if mind.has_missing_receipts(&events) {
            let Some(principal_id) = req.principal_id.filter(|s| !s.is_empty()) else {
                return Ok(DeltaLookup::Start(DeltaReason::MindReceiptMissing));
            };
            // The seed describes what the reader saw before inference. Another
            // root can commit between that frontier and the reader's reply.
            // Extend only the bounded, principal-scoped proof, never the tool
            // transcript. Older seeds lacking the frontier stay conservative.
            let from = seed_event
                .payload
                .get("view_through")
                .and_then(serde_json::Value::as_u64)
                .filter(|v| {
                    req.split_state
                        && *v != 0
                        && *v >= seed.seed_max_observation_sequence.unwrap_or(0)
                        && *v < seed_sequence
                })
                .map_or(seed_sequence, |v| v + 1);
            let proof = self
                .store
                .read_prompt_cache_events(req.cache_read(PromptCacheWindow::MindEvidence {
                    from,
                    context_id: req.context_id,
                    principal_id,
                }))
                .await?;
            let Some(proof) = proof else {
                return Ok(DeltaLookup::Start(DeltaReason::LineageUnavailable));
            };
            let Some(v) = mind.verify_shared(&proof, &events, &req) else {
                return Ok(DeltaLookup::Start(DeltaReason::MindReceiptMissing));
            };
            v
        } else {
            return Ok(DeltaLookup::Start(DeltaReason::MindReceiptMismatch));
        };
        let mut represented_versions = 0;
        let mut commit_sources = HashSet::new();

        let observations = req
            .context_observations
            .iter()
            .map(|obs| (obs.id.as_str(), obs))
            .collect::<HashMap<_, _>>();
        // Storage bounds the encoded history by bytes. Only the final, measured
        // request can tell how much of it will be sent after state folding.
        if seed.initial_deltas.iter().any(|delta| {
            delta.kind != PromptCacheDeltaKind::ToolOutput
                || !delta.is_valid_cached_form()
                || !observations.contains_key(delta.observation_id.as_str())
                || req.retired_observation_ids.contains(&delta.observation_id)
        }) {
            return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
        }
        let mut deltas = active_prompt_cache_seed_deltas(&seed, req.retired_observation_ids);
        let mut emitted_obs_ids = deltas
            .iter()
            .map(|delta| delta.observation_id.clone())
            .collect::<HashSet<_>>();
        let mut covered_assistant_call_ids = deltas
            .iter()
            .filter_map(|delta| delta.covered_assistant_call_id.clone())
            .collect::<HashSet<_>>();
        let mut delivered_output_ids = deltas
            .iter()
            .filter(|delta| delta.kind == PromptCacheDeltaKind::ToolOutput)
            .map(|delta| delta.observation_id.clone())
            .collect::<HashSet<_>>();
        let mut delivered_output_sequence_upper_bound = deltas
            .iter()
            .filter(|delta| delta.kind == PromptCacheDeltaKind::ToolOutput)
            .map(|delta| delta.source_sequence)
            .max()
            .unwrap_or(0);

        for event in events
            .iter()
            .filter(|event| {
                event.topic == "chat/assistant_call"
                    || (req.split_state
                        && event.topic == "runtime/thread_waiting"
                        && event.actor == "Runtime"
                        && event.event_type == TYPE_AGENT_CALL)
            })
            .filter(|event| event.sequence.unwrap_or(0) > seed_sequence)
        {
            let Some(step) = event
                .payload
                .get("prompt_cache_lineage_step")
                .and_then(|value| {
                    serde_json::from_value::<PromptCacheLineageStep>(value.clone()).ok()
                })
            else {
                continue;
            };
            if step.seed_event_id != seed_event.id || step.seed_event_sequence != seed_sequence {
                continue;
            }
            if step.version != PROMPT_CACHE_TRANSPORT_SEED_VERSION {
                return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
            }
            // A lifecycle event can restore the already evaluated step only.
            // It is neither a native call nor evidence of a tool result.
            if event.topic == "runtime/thread_waiting"
                && (step.root_turn_id.is_empty()
                    || event.payload.get("root_turn_id").and_then(|v| v.as_str())
                        != Some(step.root_turn_id.as_str())
                    || event.payload.get("attempt_id").and_then(|v| v.as_str())
                        != Some(step.activation_id.as_str())
                    || !step.appended_deltas.last().is_some_and(|last| {
                        last.kind == PromptCacheDeltaKind::TurnEntry
                            && last.observation_id
                                == format!(
                                    "turn-entry:{}:{}",
                                    step.root_turn_id, step.activation_id
                                )
                    }))
            {
                return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
            }
            for delta in step.appended_deltas {
                if delta.kind == PromptCacheDeltaKind::MindAppend {
                    // Re-prove saved additions using this view. Missing, duplicated
                    // or altered historical patches cannot grant visibility.
                    if verified.blocks.get(represented_versions) != Some(&delta) {
                        return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
                    }
                    represented_versions += 1;
                    deltas.push(delta);
                    continue;
                }
                // Split requests drop superseded evaluations. SessionActivity
                // rechecks retained peer rows against both seed and current
                // visibility. Other layouts can retain an entire directory
                // added after the seed, so check its scope here.
                let retained_scope = if req.split_state {
                    None
                } else {
                    visibility.as_ref()
                };
                if !delta.valid_in_visibility(retained_scope) {
                    return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
                }
                if matches!(
                    delta.kind,
                    PromptCacheDeltaKind::ToolOutput | PromptCacheDeltaKind::Observation
                ) {
                    if req.retired_observation_ids.contains(&delta.observation_id)
                        || delta.covers_retired_call(req.retired_observation_ids)
                    {
                        return Ok(DeltaLookup::Start(DeltaReason::Retired));
                    }
                    let Some(obs) = observations.get(delta.observation_id.as_str()) else {
                        return Ok(DeltaLookup::Start(DeltaReason::SourceUnavailable));
                    };
                    if !mind.supports(obs) {
                        return Ok(DeltaLookup::Start(DeltaReason::ObservationChanged));
                    }
                    if !req.protocol.is_off()
                        && delta.source_observation_id.as_deref().is_some_and(|src| {
                            req.retired_observation_ids.contains(src)
                                || !observations.contains_key(src)
                        })
                    {
                        return Ok(DeltaLookup::Start(DeltaReason::SourceUnavailable));
                    }
                }
                if !emitted_obs_ids.insert(delta.observation_id.clone()) {
                    continue;
                }
                if delta.kind == PromptCacheDeltaKind::ToolOutput {
                    delivered_output_ids.insert(delta.observation_id.clone());
                    delivered_output_sequence_upper_bound =
                        delivered_output_sequence_upper_bound.max(delta.source_sequence);
                }
                if let Some(call_id) = &delta.covered_assistant_call_id {
                    covered_assistant_call_ids.insert(call_id.clone());
                }
                deltas.push(delta);
            }
        }
        let persisted_delta_count = deltas.len();

        let outputs = events
            .iter()
            .filter(|event| event.event_type == TYPE_TOOL_OUTPUT)
            .filter(|event| event.sequence.unwrap_or(0) >= seed_sequence)
            .filter_map(|event| {
                Some((
                    (
                        event.payload.get("attempt_id")?.as_str()?.to_string(),
                        event.payload.get("tool_call_id")?.as_str()?.to_string(),
                    ),
                    event.clone(),
                ))
            })
            .collect::<HashMap<_, _>>();
        enum PendingNewDelta<'a> {
            ToolOutput {
                assistant_call: &'a Event,
                call: crate::llm::ToolCall,
                observation: &'a ContextObservation,
                source_observation: Option<&'a ContextObservation>,
            },
            Observation {
                observation: &'a ContextObservation,
            },
        }
        impl PendingNewDelta<'_> {
            fn source_sequence(&self) -> u64 {
                match self {
                    Self::ToolOutput { observation, .. } | Self::Observation { observation } => {
                        observation.sequence
                    }
                }
            }
            fn observation_id(&self) -> &str {
                match self {
                    Self::ToolOutput { observation, .. } | Self::Observation { observation } => {
                        &observation.id
                    }
                }
            }
        }

        let mut known_format_refs = extract_known_format_definition_refs(
            &seed.context_message,
            req.context_message_prefix,
            &deltas,
        );
        let omit_default_chat_format = req.posture == SessionPosture::Chat;
        let mut pending = Vec::<PendingNewDelta<'_>>::new();
        for event in events
            .iter()
            .filter(|event| event.topic == "chat/assistant_call")
            .filter(|event| event.sequence.unwrap_or(0) >= seed_sequence)
        {
            let Some(attempt_id) = event
                .payload
                .get("attempt_id")
                .and_then(|value| value.as_str())
            else {
                continue;
            };
            let calls_value = event
                .payload
                .get("continuation_tool_calls")
                .or_else(|| event.payload.get("transcript_tool_calls"))
                .or_else(|| event.payload.get("tool_calls"));
            let Some(calls_value) = calls_value else {
                continue;
            };
            let calls = serde_json::from_value::<Vec<crate::llm::ToolCall>>(calls_value.clone())?;
            for call in &calls {
                if call.function.name == "context_tx"
                    && verified
                        .calls
                        .remove(&(attempt_id.to_owned(), call.id.clone()))
                {
                    // Its successful output is represented by Mind. Keep the
                    // authorized call Observation exactly as in the Inbox.
                    if !observations.contains_key(event.id.as_str())
                        || req.retired_observation_ids.contains(&event.id)
                    {
                        return Ok(DeltaLookup::Start(DeltaReason::MissingCommitSource));
                    }
                    commit_sources.insert(event.id.as_str());
                }
            }
            let calls = retain_pending_continuation_calls(
                attempt_id,
                calls,
                &outputs,
                req.retired_observation_ids,
                None,
            );
            for call in calls {
                let Some(output) = outputs.get(&(attempt_id.to_string(), call.id.clone())) else {
                    continue;
                };
                // A new media-bearing result must be backed by the current
                // authorized, digest-checked native batch. Historical results
                // already represented by a typed tool delta are text only.
                let attachments = output
                    .payload
                    .get("has_attachments")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or_default();
                // Only the requesting thread can receive native bytes. A
                // peer can see an authorized text observation after normal
                // projection checks below, never the owner's attachment.
                let peer_result = event
                    .payload
                    .get("root_turn_id")
                    .and_then(|v| v.as_str())
                    .is_some_and(|owner| {
                        !owner.is_empty()
                            && owner != req.root_turn_id
                            && output.payload.get("root_turn_id").and_then(|v| v.as_str())
                                == Some(owner)
                    });
                if attachments > 0
                    && !peer_result
                    && !delivered_output_ids.contains(&output.id)
                    && req
                        .media
                        .get(&output.id)
                        .is_none_or(|media| media.count as u64 != attachments)
                {
                    return Ok(DeltaLookup::Start(DeltaReason::MissingMedia));
                }
                if crate::session_io::response::is_annotations_event(output) {
                    delivered_output_ids.insert(output.id.clone());
                    continue;
                }
                if req.retired_observation_ids.contains(&event.id) {
                    // A late result cannot authorize replay of a retired call.
                    // Keep the result as an ordinary visible observation.
                    return Ok(DeltaLookup::Start(DeltaReason::Retired));
                }
                if !emitted_obs_ids.insert(output.id.clone()) {
                    delivered_output_ids.insert(output.id.clone());
                    delivered_output_sequence_upper_bound =
                        delivered_output_sequence_upper_bound.max(output.sequence.unwrap_or(0));
                    covered_assistant_call_ids.insert(event.id.clone());
                    continue;
                }
                let Some(observation) = observations.get(output.id.as_str()).copied() else {
                    return Ok(DeltaLookup::Start(DeltaReason::SourceUnavailable));
                };
                let source_observation = observations.get(event.id.as_str()).copied();
                if !context_observation_supports_delta(observation)
                    || ((!req.protocol.is_off() || (attachments > 0 && peer_result))
                        && source_observation.is_none())
                {
                    return Ok(DeltaLookup::Start(DeltaReason::ObservationChanged));
                }
                covered_assistant_call_ids.insert(event.id.clone());
                delivered_output_ids.insert(output.id.clone());
                delivered_output_sequence_upper_bound =
                    delivered_output_sequence_upper_bound.max(output.sequence.unwrap_or(0));
                pending.push(PendingNewDelta::ToolOutput {
                    assistant_call: event,
                    call,
                    observation,
                    source_observation,
                });
            }
        }
        if !verified.calls.is_empty() {
            return Ok(DeltaLookup::Start(DeltaReason::MissingCommitSource));
        }
        if !is_same_root || seed.seed_max_observation_sequence.is_some() {
            let seed_max_obs_seq = seed.seed_max_observation_sequence.unwrap_or(0);
            for obs in req.context_observations {
                if seed.context_observation_ids.contains(&obs.id)
                    || emitted_obs_ids.contains(&obs.id)
                    || (obs.topic == "chat/assistant_call"
                        && covered_assistant_call_ids.contains(&obs.id))
                {
                    continue;
                }
                if obs.sequence <= seed_max_obs_seq && !late.contains(obs) {
                    return Ok(DeltaLookup::Start(DeltaReason::ObservationChanged));
                }
                if obs.topic == "chat/assistant_call"
                    && obs.response_disposition.as_deref().is_none()
                    && !commit_sources.contains(obs.id.as_str())
                    && events.iter().any(|ev| {
                        ev.id == obs.id
                            && ev.payload.get("terminal_outcome")
                                != Some(&serde_json::Value::Bool(true))
                    })
                {
                    // An uncovered intermediate tool-calling call (for example due
                    // to partial output retirement) rebases cleanly.
                    return Ok(DeltaLookup::Start(DeltaReason::MissingOutput));
                }
                if !mind.supports(obs) {
                    return Ok(DeltaLookup::Start(DeltaReason::ObservationChanged));
                }
                emitted_obs_ids.insert(obs.id.clone());
                pending.push(PendingNewDelta::Observation { observation: obs });
            }
        }
        pending.sort_by_key(|item| item.source_sequence());
        pending.dedup_by(|right, left| right.observation_id() == left.observation_id());
        // Project only this newly admitted batch. Stored steps, including
        // their original argument owner, remain immutable across restarts.
        let files = crate::orchestrator::context::file_commit::FileViews::for_batch(
            pending.iter().map(|item| match item {
                PendingNewDelta::Observation { observation } => (*observation, None),
                PendingNewDelta::ToolOutput {
                    observation, call, ..
                } => (*observation, Some(call)),
            }),
        );
        let mut new_deltas = Vec::with_capacity(pending.len());
        for item in pending {
            let delta = match item {
                PendingNewDelta::ToolOutput {
                    assistant_call,
                    call,
                    observation,
                    source_observation,
                } => prompt_cache_structured_delta(
                    assistant_call,
                    &call,
                    &files.view(observation),
                    source_observation,
                    req.protocol,
                    &mut known_format_refs,
                    omit_default_chat_format,
                ),
                PendingNewDelta::Observation { observation } => prompt_cache_observation_delta(
                    &files.view(observation),
                    &mut known_format_refs,
                    omit_default_chat_format,
                    &mind,
                ),
            };
            let Some(delta) = delta else {
                return Ok(DeltaLookup::Start(DeltaReason::InvalidHistory));
            };
            new_deltas.push(delta);
        }
        if represented_versions < verified.blocks.len() {
            new_deltas.extend(verified.blocks.into_iter().skip(represented_versions));
            new_deltas.sort_by_key(|d| d.source_sequence);
        }
        deltas.extend(new_deltas);
        if req.split_state && !is_same_root && !late.finish(&deltas, &observations, &mut forms) {
            return Ok(DeltaLookup::Start(DeltaReason::ObservationChanged));
        }

        // Preserve a full logical step for recovery, even when the model
        // only receives a tool observation. A previous warning can belong
        // to a step rather than the seed itself.
        if req.split_state && matches!(req.pressure_level, "normal" | "notice") {
            acknowledge_pressure_recovery(&mut forms, &deltas[..persisted_delta_count]);
            // A mid-execution Seed already has the active row. Preserve
            // the proof in the logical TurnEntry for ordinary tool steps,
            // without resending an unchanged scheduler on other transports.
            if req.media.values().all(|m| m.owned_images)
                && deltas
                    .last()
                    .is_some_and(|d| d.kind == PromptCacheDeltaKind::ToolOutput)
            {
                if let Some(patch) = &mut patch {
                    patch.preserve_execution(&mut forms);
                }
            }
        }
        let anchor_sequence = req
            .context_observations
            .iter()
            .map(|obs| obs.sequence)
            .max()
            .unwrap_or(seed_sequence);
        deltas.push(prompt_cache_turn_entry_delta(
            req.root_turn_id,
            req.activation_id,
            anchor_sequence,
            forms,
        ));
        Ok(DeltaLookup::Reuse(
            Box::new(ToolContinuationEnvelope {
                messages: Vec::new(),
                media: HashMap::new(),
                delivered_output_ids,
                delivered_output_sequence_upper_bound,
                structured_deltas: deltas,
                prompt_cache_transport_seed: Some(seed),
                prompt_cache_seed_event_id: Some(seed_event.id),
                prompt_cache_seed_event_sequence: Some(seed_sequence),
                prompt_cache_persisted_delta_count: persisted_delta_count,
            }),
            patch.map(Box::new),
        ))
    }

    pub(in crate::orchestrator::orchestrator) fn standard_tool_result_message(
        &self,
        call: &crate::llm::ToolCall,
        output: &Event,
    ) -> Message {
        let text = output
            .payload
            .get("text")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        if crate::session_io::response::is_annotations_event(output)
            || crate::user_input::is_answer_receipt(output)
        {
            // An IO acknowledgement closes its actual native call; it is not
            // an external Observation and cannot mint a Recall reference.
            return Message {
                role: "tool".into(),
                content: text.to_string(),
                name: None,
                tool_call_id: Some(call.id.clone()),
                tool_calls: None,
            };
        }
        let status = output
            .payload
            .get("tool_status")
            .and_then(|value| value.as_str())
            .unwrap_or_else(|| infer_tool_status(text));
        let output_state = if text.trim().is_empty() {
            "empty"
        } else {
            "content"
        };
        let total_chars = text.chars().count();
        let (preview, truncated) = self.context_engine.tool_result_preview(output, text);
        let recallable = call.function.name != "context_tx"
            || text.starts_with("Tool execution failed:")
            || text.starts_with("Tool execution rejected:")
            // Legacy persisted output compatibility. New producers emit English.
            || text.starts_with("执行失败:")
            || text.starts_with("执行拒绝:");
        let observation_ref = recallable.then(|| self.context_engine.event_reference(output));
        let guidance = if truncated && recallable {
            Some("This is a bounded tool-result preview, not the full output. Use recall with observation_ref to read the original Event in pages; do not repeat a side-effecting tool just to see more output.")
        } else if truncated {
            Some("This is a bounded context-transaction receipt preview. Read the current Context for committed state; this receipt has no recall observation_ref. Do not repeat the transaction merely to see more output.")
        } else if status == "success" && output_state == "empty" {
            Some("The tool completed successfully without text output. Do not repeat it merely because output is empty; for side-effecting tools, use subsequent file_change or state evidence.")
        } else {
            None
        };
        let content = serde_json::to_string(&json!({
            "session_id": output.payload.get("session_id").and_then(|value| value.as_str()),
            "status": status,
            "output_state": output_state,
            "observation_ref": observation_ref,
            "tool_name": call.function.name,
            "result": preview,
            "truncated": truncated,
            "total_chars": total_chars,
            "guidance": guidance,
        }))
        .expect("bounded tool-result receipt is serializable");
        Message {
            role: "tool".to_string(),
            content,
            name: None,
            tool_call_id: Some(call.id.clone()),
            tool_calls: None,
        }
    }

    /// A result for a Session IO effect is an actual Runtime observation, not
    /// a response to a Provider-native function call that never occurred.
    pub(in crate::orchestrator::orchestrator) fn session_io_result_message(
        &self,
        call: &crate::llm::ToolCall,
        output: &Event,
    ) -> Message {
        let bounded = self.standard_tool_result_message(call, output);
        let data = crate::session_io::Data::parse(
            bounded.content.as_bytes(),
            &crate::session_io::Limits::default(),
        )
        .expect("Runtime's bounded result is JSON");
        let registry = crate::session_io::Registry::default();
        let format = registry
            .resolve(
                &crate::session_io::Format::new("morphz.data", "1"),
                "json",
                "registered",
            )
            .expect("built-in observation carrier");
        let message = crate::session_io::Message {
            format: format.format.format(),
            validation: "registered".into(),
            content: crate::session_io::Content::Json { value: data },
        };
        Message {
            role: "user".into(),
            content: crate::session_io::projection::render(
                &message,
                &output.id,
                Some(&format),
                crate::session_io::Limits::default().max_projection_bytes,
            )
            .to_string(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn parent_session_for(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<Option<String>, DynError> {
        Ok(self
            .context_engine
            .build_context_encoding(context_id, session_id, &HashSet::new())
            .await?
            .parent_session_id)
    }

    /// Resolve only observations resident in the actual request. Text from a
    /// model cannot mint a ref or broaden the current Execution's authority.
    pub(in crate::orchestrator::orchestrator) async fn response_annotation_context(
        &self,
        thread: &ThreadRecord,
        manifest: &ContextViewManifest,
        provided_event_ids: impl IntoIterator<Item = String>,
        producer: Producer,
        restored_title_revision: Option<Option<response_annotations::TitleInputRevision>>,
    ) -> Result<NormalizationContext, DynError> {
        let scope = ExecutionScope {
            execution_id: thread.id.clone(),
            generation: thread.generation,
        };
        if thread.response_annotations.is_off() {
            return Ok(NormalizationContext {
                protocol: thread.response_annotations,
                return_binding: self
                    .activation_route(&producer.attempt_id)
                    .map(|route| route.return_binding),
                scope: Some(scope),
                producer: Some(producer),
                ..Default::default()
            });
        }
        let mut observations = HashMap::new();
        // Input ownership belongs to the logical Thread, not just its latest
        // physical Activation. A consumed supplement remains the same input
        // revision when a subsequent tool receipt opens another Activation.
        let input_signals = self
            .context_engine
            .session_store()
            .ok_or("annotation input revision requires SessionStore")?
            .list_context_thread_signals_for_threads(
                &thread.context_id,
                std::slice::from_ref(&thread.id),
                None,
            )
            .await?
            .into_iter()
            .filter(|signal| {
                signal.thread_generation == thread.generation
                    && signal.principal_id == thread.initiating_principal_id
                    && signal.kind == "chat/steering"
                    && signal.status != crate::memory::ThreadSignalStatus::Pending
            })
            .map(|signal| (signal.event_id.clone(), signal))
            .collect::<HashMap<_, _>>();
        let input_revision = |event: &Event| {
            let signal = input_signals.get(&event.id)?;
            let sequence = event.sequence?;
            if event.topic != "chat/steering"
                || signal.sequence != sequence
                || sequence > manifest.event_sequence_upper_bound
                || event
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(thread.session_id.as_str())
                || event
                    .payload
                    .get("thread_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(thread.id.as_str())
                || event
                    .payload
                    .get("thread_generation")
                    .and_then(serde_json::Value::as_u64)
                    != Some(thread.generation)
                || event
                    .payload
                    .get("principal_id")
                    .and_then(serde_json::Value::as_str)
                    != thread.initiating_principal_id.as_deref()
            {
                return None;
            }
            let revision = response_annotations::TitleInputRevision {
                event_id: event.id.clone(),
                sequence,
            };
            revision.is_valid().then_some(revision)
        };
        let mut title_input_revision = None;
        // An already verified host revision survives Context compaction. This
        // is a bounded read of prior immutable response boundaries for this
        // exact Thread/Session, never a scan for today's newest input. Every
        // normal annotated response carries the revision even if it has no title.
        if restored_title_revision.is_none() {
            for source in self
                .store
                .query(QueryFilter {
                    context_id: Some(thread.context_id.clone()),
                    session_id: Some(thread.session_id.clone()),
                    thread_id: Some(thread.id.clone()),
                    topics: vec![
                        "chat/assistant_call".into(),
                        "runtime/thread_waiting".into(),
                    ],
                    through_sequence: Some(manifest.event_sequence_upper_bound),
                    event_visibility_snapshot: manifest.event_visibility_snapshot.clone(),
                    latest_k: Some(32),
                    ..Default::default()
                })
                .await?
            {
                let Ok(Some(bundle)) =
                    response_annotations::annotations_from_authorized_event(&source, &scope)
                else {
                    continue;
                };
                if bundle.protocol != thread.response_annotations {
                    continue;
                }
                let Some(revision) = bundle.title_input_revision else {
                    continue;
                };
                // Historical display evidence is optional. A corrupt old
                // candidate must not fail a legitimate new work response;
                // the current recovery boundary remains fail-closed below.
                let Ok(Some(source_manifest)) = persisted_context_view_manifest(&source) else {
                    continue;
                };
                if revision.sequence > source_manifest.event_sequence_upper_bound {
                    continue;
                }
                let Some(event) = self
                    .context_engine
                    .find_event(&thread.context_id, &revision.event_id)
                    .await?
                else {
                    continue;
                };
                if input_revision(&event).as_ref() == Some(&revision)
                    && title_input_revision.as_ref().is_none_or(
                        |old: &response_annotations::TitleInputRevision| {
                            old.sequence < revision.sequence
                        },
                    )
                {
                    title_input_revision = Some(revision);
                }
            }
        }
        for id in provided_event_ids.into_iter().collect::<HashSet<_>>() {
            let Some(event) = self
                .context_engine
                .find_event(&thread.context_id, &id)
                .await?
            else {
                continue;
            };
            if restored_title_revision.is_none() {
                if let Some(revision) = input_revision(&event) {
                    if title_input_revision.as_ref().is_none_or(
                        |old: &response_annotations::TitleInputRevision| {
                            old.sequence < revision.sequence
                        },
                    ) {
                        title_input_revision = Some(revision);
                    }
                }
            }
            if event.event_type != TYPE_TOOL_OUTPUT
                || crate::session_io::response::is_annotations_event(&event)
                || event
                    .sequence
                    .is_none_or(|sequence| sequence > manifest.event_sequence_upper_bound)
                || event
                    .payload
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(thread.session_id.as_str())
                || event
                    .payload
                    .get("thread_id")
                    .and_then(serde_json::Value::as_str)
                    != Some(thread.id.as_str())
                || event
                    .payload
                    .get("thread_generation")
                    .and_then(serde_json::Value::as_u64)
                    != Some(thread.generation)
            {
                continue;
            }
            observations.insert(
                self.context_engine.event_reference(&event),
                TrustedObservation {
                    event_id: event.id,
                    scope: scope.clone(),
                    provided: true,
                    allowed: true,
                },
            );
        }
        if let Some(saved_revision) = restored_title_revision {
            // The validated immutable host boundary is the seen-input witness.
            // Do not turn its revision ID into a newly "provided" model Event
            // or upgrade an old response from Signals accepted after it.
            title_input_revision = match saved_revision {
                Some(revision) => {
                    let event = self
                        .context_engine
                        .find_event(&thread.context_id, &revision.event_id)
                        .await?
                        .ok_or("recovered annotation input revision disappeared")?;
                    if input_revision(&event).as_ref() != Some(&revision) {
                        return Err(
                            "recovered annotation input revision is outside its original boundary"
                                .into(),
                        );
                    }
                    Some(revision)
                }
                None => None,
            };
        }
        Ok(NormalizationContext {
            return_binding: self
                .activation_route(&producer.attempt_id)
                .map(|route| route.return_binding),
            protocol: thread.response_annotations,
            scope: Some(scope.clone()),
            producer: Some(producer),
            observations,
            title_input_revision,
            // A valid delivery is not necessarily a terminal Execution. Only
            // the subsequent existing termination/wait boundary sets this.
            execution_fact: Some(ExecutionFact {
                scope,
                status: thread.lifecycle.as_str().to_string(),
                terminal: false,
                terminal_sequence: None,
            }),
        })
    }
}
