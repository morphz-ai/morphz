use super::*;

impl Orchestrator {
    pub(crate) async fn reconcile_durable_plans(&self) -> Result<(), DynError> {
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(());
        };
        let mut coordinator =
            PlanExecutionCoordinator::new(Arc::clone(store), Arc::clone(&self.registry))
                .with_context_engine(Arc::clone(&self.context_engine));
        if let Some(supervisor) = self.objective_supervisor.as_ref() {
            coordinator = coordinator.with_objective_supervisor(Arc::clone(supervisor));
        }
        let recovered = coordinator
            .recover_expired_running(None, PLAN_RECONCILE_BATCH)
            .await?;
        let job_cursor = self.plan_job_reconcile_cursor.lock().await.clone();
        let jobs = coordinator
            .reconcile_waiting_execution_jobs_page(
                None,
                job_cursor.as_ref().map(|(updated_at, _)| *updated_at),
                job_cursor.as_ref().map(|(_, id)| id.clone()),
                PLAN_RECONCILE_BATCH,
            )
            .await?;
        let evaluation_cursor = self.plan_evaluation_reconcile_cursor.lock().await.clone();
        let evaluations = coordinator
            .reconcile_waiting_evaluations_page(
                None,
                evaluation_cursor
                    .as_ref()
                    .map(|(updated_at, _)| *updated_at),
                evaluation_cursor.as_ref().map(|(_, id)| id.clone()),
                PLAN_RECONCILE_BATCH,
            )
            .await?;
        let action_group_cursor = self.plan_action_group_reconcile_cursor.lock().await.clone();
        let parallel_parents = store
            .list_plan_executions(PlanExecutionFilter {
                status: Some(PlanExecutionStatus::Waiting),
                pending_kind: Some(PlanExecutionWaitKind::ActionGroup),
                include_terminal: false,
                oldest_first: true,
                after_updated_at: action_group_cursor
                    .as_ref()
                    .map(|(updated_at, _)| *updated_at),
                after_id: action_group_cursor.as_ref().map(|(_, id)| id.clone()),
                limit: Some(PLAN_RECONCILE_BATCH),
                ..PlanExecutionFilter::default()
            })
            .await?;
        let mut parallel_resumed = 0usize;
        let mut parallel_conflicts = 0usize;
        for parent in &parallel_parents {
            let children = match coordinator
                .ensure_parallel_children_for_waiting(parent)
                .await
            {
                Ok(children) => children,
                Err(error) => {
                    parallel_conflicts = parallel_conflicts.saturating_add(1);
                    tracing::warn!(
                        plan_execution_id = %parent.id,
                        %error,
                        event_code = "plan_execution.par_children_recovery_failed",
                        "Could not recover durable Yao par branches"
                    );
                    continue;
                }
            };
            // Recovery converges durable facts only. The owning Activation
            // replays its parent Plan and starts children after restoring the
            // complete execution route. Admission alone is too early, and a
            // global spawn could race with a parent's approval checkpoint.
            if children.iter().all(|child| child.status.is_terminal()) {
                let Some(group_id) = parent.pending_id.as_deref() else {
                    parallel_conflicts = parallel_conflicts.saturating_add(1);
                    continue;
                };
                match coordinator
                    .reconcile_action_group(&parent.id, group_id)
                    .await?
                {
                    PlanResumeReceipt::Queued(_) | PlanResumeReceipt::Existing(_) => {
                        parallel_resumed = parallel_resumed.saturating_add(1);
                    }
                    PlanResumeReceipt::Conflict { .. } => {
                        parallel_conflicts = parallel_conflicts.saturating_add(1);
                    }
                }
            }
        }
        let program_cursor = self.plan_program_reconcile_cursor.lock().await.clone();
        let program_parents = store
            .list_plan_executions(PlanExecutionFilter {
                status: Some(PlanExecutionStatus::Waiting),
                pending_kind: Some(PlanExecutionWaitKind::PlanExecution),
                include_terminal: false,
                oldest_first: true,
                after_updated_at: program_cursor.as_ref().map(|(updated_at, _)| *updated_at),
                after_id: program_cursor.as_ref().map(|(_, id)| id.clone()),
                limit: Some(PLAN_RECONCILE_BATCH),
                ..PlanExecutionFilter::default()
            })
            .await?;
        let mut programs_resumed = 0usize;
        let mut program_conflicts = 0usize;
        for parent in &program_parents {
            let child = match coordinator.ensure_program_child_for_waiting(parent).await {
                Ok(child) => child,
                Err(error) => {
                    program_conflicts = program_conflicts.saturating_add(1);
                    tracing::warn!(
                        plan_execution_id = %parent.id,
                        %error,
                        event_code = "plan_execution.program_child_recovery_failed",
                        "Could not recover durable Yao Program child"
                    );
                    continue;
                }
            };
            // The live owning parent, not this background scan, starts work.
            if child.status.is_terminal() {
                match coordinator
                    .reconcile_program_child(&parent.id, &child.id)
                    .await?
                {
                    PlanResumeReceipt::Queued(_) | PlanResumeReceipt::Existing(_) => {
                        programs_resumed = programs_resumed.saturating_add(1);
                    }
                    PlanResumeReceipt::Conflict { .. } => {
                        program_conflicts = program_conflicts.saturating_add(1);
                    }
                }
            }
        }
        let more_jobs = jobs.scanned == PLAN_RECONCILE_BATCH;
        let more_evaluations = evaluations.scanned == PLAN_RECONCILE_BATCH;
        let more_action_groups = parallel_parents.len() == PLAN_RECONCILE_BATCH;
        let more_programs = program_parents.len() == PLAN_RECONCILE_BATCH;
        *self.plan_job_reconcile_cursor.lock().await =
            more_jobs.then_some(jobs.next_cursor.clone()).flatten();
        *self.plan_evaluation_reconcile_cursor.lock().await = more_evaluations
            .then_some(evaluations.next_cursor.clone())
            .flatten();
        *self.plan_action_group_reconcile_cursor.lock().await = more_action_groups
            .then(|| {
                parallel_parents
                    .last()
                    .map(|plan| (plan.updated_at, plan.id.clone()))
            })
            .flatten();
        *self.plan_program_reconcile_cursor.lock().await = more_programs
            .then(|| {
                program_parents
                    .last()
                    .map(|plan| (plan.updated_at, plan.id.clone()))
            })
            .flatten();
        if more_jobs || more_evaluations || more_action_groups || more_programs {
            // The next page must not wait for the 30-second cross-process
            // fallback. Notify retains one permit even during startup before
            // the reconciler task begins.
            self.plan_reconcile_wakeup.notify_one();
        }
        if !recovered.is_empty()
            || !jobs.resumed.is_empty()
            || !evaluations.resumed.is_empty()
            || parallel_resumed > 0
            || programs_resumed > 0
            || !jobs.conflicts.is_empty()
            || !evaluations.conflicts.is_empty()
            || parallel_conflicts > 0
            || program_conflicts > 0
        {
            if !recovered.is_empty()
                || !jobs.resumed.is_empty()
                || !evaluations.resumed.is_empty()
                || parallel_resumed > 0
                || programs_resumed > 0
            {
                // Recovery may requeue a Plan while its owning Activation is
                // checkpointed and has no process-local waiter left to notify.
                // Retain a hint; startup still dispatches only after repairs.
                self.activation_admission.notify_durable_queue_change();
            }
            tracing::info!(
                expired_running_requeued = recovered.len(),
                execution_jobs_resumed = jobs.resumed.len(),
                evaluations_resumed = evaluations.resumed.len(),
                parallel_groups_resumed = parallel_resumed,
                program_children_resumed = programs_resumed,
                conflicts = jobs.conflicts.len()
                    + evaluations.conflicts.len()
                    + parallel_conflicts
                    + program_conflicts,
                event_code = "orchestrator.plan_execution.recovery_cycle_completed",
                "PlanExecution recovery cycle completed"
            );
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_pending_thread_signals(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let mut context_cursor = None;
        loop {
            let contexts = session_store
                .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                    kind: crate::memory::RuntimeDirectoryKind::Contexts,
                    identity_order: true,
                    cursor: context_cursor.clone(),
                    limit: 200,
                    ..Default::default()
                })
                .await?;
            for context in contexts.contexts {
                let mut after = String::new();
                loop {
                    let mut page = session_store
                        .read_scheduler_recovery_page(
                            crate::memory::SchedulerRecoverySource::PendingSignalThreads,
                            &context.id,
                            &after,
                            200,
                        )
                        .await?;
                    let has_more = page.len() > 200;
                    page.truncate(200);
                    let Some(tail) = page.last() else {
                        break;
                    };
                    let next = tail.cursor_id.clone();
                    if next <= after {
                        return Err("Signal recovery cursor did not advance".into());
                    }
                    let mut dispatched = HashSet::new();
                    for signal in page {
                        if signal.context_id != context.id {
                            return Err("Signal recovery scope changed".into());
                        }
                        if !dispatched.insert(signal.entity_id) {
                            continue;
                        }
                        let event_id = signal
                            .event_id
                            .ok_or("Signal recovery locator has no Event")?;
                        // One immutable Event at a time. An entire Context's
                        // pending tool/input payloads are not a startup page.
                        let event = self
                            .store
                            .query(QueryFilter {
                                event_id: Some(event_id.clone()),
                                context_id: Some(context.id.clone()),
                                top_k: Some(1),
                                ..Default::default()
                            })
                            .await?
                            .into_iter()
                            .next();
                        let Some(event) = event else {
                            tracing::error!(%event_id, event_code = "orchestrator.thread_signal.recovery_event_missing",
                                "Cannot recover pending Thread Signal because its Event was not persisted");
                            continue;
                        };
                        self.bus.dispatch_persisted(event).await?;
                    }
                    // The native mailbox owns the rest of this last Thread's
                    // Signals, exactly as the former all-then-distinct path.
                    after = next;
                    if !has_more {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }
            if !contexts.has_more {
                break;
            }
            let next = contexts
                .next_cursor
                .ok_or("Context recovery continuation is missing")?;
            if context_cursor.as_ref() == Some(&next) {
                return Err("Context recovery cursor did not advance".into());
            }
            context_cursor = Some(next);
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_action_groups(
        &self,
    ) -> Result<usize, DynError> {
        let Some(groups) = self.action_groups.as_ref() else {
            return Ok(0);
        };
        let cursor = self.action_group_reconcile_cursor.lock().await.clone();
        let running = groups
            .list_action_groups(ActionGroupFilter {
                include_terminal: false,
                newest_first: false,
                after_created_at: cursor.as_ref().map(|(created_at, _)| *created_at),
                after_id: cursor.as_ref().map(|(_, id)| id.clone()),
                limit: Some(ACTION_GROUP_RECONCILE_PAGE),
                ..Default::default()
            })
            .await?;
        if running.is_empty() {
            *self.action_group_reconcile_cursor.lock().await = None;
            return Ok(0);
        }

        let next_cursor = running
            .last()
            .map(|group| (group.created_at, group.id.clone()));
        *self.action_group_reconcile_cursor.lock().await = (running.len()
            == ACTION_GROUP_RECONCILE_PAGE)
            .then_some(next_cursor)
            .flatten();

        let group_ids = running
            .iter()
            .map(|group| group.id.clone())
            .collect::<Vec<_>>();
        let members = groups
            .list_action_group_members_for_groups(&group_ids)
            .await?;
        let mut members_by_group = HashMap::<String, Vec<ActionGroupMemberRecord>>::new();
        for member in members {
            members_by_group
                .entry(member.group_id.clone())
                .or_default()
                .push(member);
        }

        let mut evidence_ids = running
            .iter()
            .filter_map(|group| {
                group
                    .assistant_call_event_id
                    .strip_prefix("call_")
                    .map(|attempt_id| format!("tool_calls_selected_{attempt_id}"))
            })
            .collect::<Vec<_>>();
        evidence_ids.extend(
            running
                .iter()
                .map(|group| group.assistant_call_event_id.clone()),
        );
        for group in &running {
            if let Some(members) = members_by_group.get(&group.id) {
                evidence_ids.extend(
                    members
                        .iter()
                        .filter(|member| !member.status.is_terminal())
                        .map(|member| {
                            format!("output_{}_{}", group.activation_id, member.tool_call_id)
                        }),
                );
            }
        }
        evidence_ids.sort();
        evidence_ids.dedup();
        let mut evidence_by_id = HashMap::new();
        for event_ids in evidence_ids.chunks(500) {
            for event in self
                .store
                .query(QueryFilter {
                    event_ids: event_ids.to_vec(),
                    ..Default::default()
                })
                .await?
            {
                evidence_by_id.insert(event.id.clone(), event);
            }
        }

        let mut committed = 0usize;
        for group in running {
            let members = members_by_group.remove(&group.id).unwrap_or_default();
            match recover_action_group_from_prefetched_events(
                &group,
                groups.as_ref(),
                &members,
                &evidence_by_id,
            )
            .await
            {
                Ok(recovered) => committed = committed.saturating_add(recovered),
                Err(error) => tracing::error!(
                    action_group_id = %group.id,
                    %error,
                    event_code = "orchestrator.action_group.recovery_item_failed",
                    "One Action Group could not converge; continuing with independent Groups"
                ),
            }
        }
        Ok(committed)
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_dirty_action_groups(
        &self,
    ) -> Result<usize, DynError> {
        let Some(groups) = self.action_groups.as_ref() else {
            return Ok(0);
        };
        let group_ids = self
            .action_group_reconcile_dirty
            .iter()
            .take(ACTION_GROUP_RECONCILE_DIRTY_BATCH)
            .map(|entry| entry.key().clone())
            .collect::<Vec<_>>();
        let mut committed = 0usize;
        for group_id in group_ids {
            if self
                .action_group_reconcile_dirty
                .remove(&group_id)
                .is_none()
            {
                continue;
            }
            let group = match groups.get_action_group(&group_id).await {
                Ok(Some(group)) if !group.status.is_terminal() => group,
                Ok(_) => continue,
                Err(error) => {
                    self.action_group_reconcile_dirty
                        .insert(group_id.clone(), ());
                    tracing::error!(
                        action_group_id = %group_id,
                        %error,
                        event_code = "orchestrator.action_group.dirty_read_failed",
                        "Could not read a dirty Action Group; retaining it for retry"
                    );
                    continue;
                }
            };
            match recover_action_group_from_durable_events(
                self.context_engine.as_ref(),
                &group,
                groups.as_ref(),
            )
            .await
            {
                Ok(recovered) => committed = committed.saturating_add(recovered),
                Err(error) => {
                    self.action_group_reconcile_dirty
                        .insert(group_id.clone(), ());
                    tracing::error!(
                        action_group_id = %group_id,
                        %error,
                        event_code = "orchestrator.action_group.dirty_recovery_failed",
                        "One dirty Action Group could not converge; retaining it for retry"
                    );
                }
            }
        }
        if !self.action_group_reconcile_dirty.is_empty() {
            self.action_group_reconcile_wakeup.notify_one();
        }
        Ok(committed)
    }

    pub(crate) async fn reconcile_runnable_pending_thread_signals(
        &self,
    ) -> Result<usize, DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(0);
        };
        let mut selected_threads = HashSet::new();
        let signals = session_store
            .list_runnable_pending_thread_signals(PENDING_SIGNAL_RECONCILE_BATCH)
            .await?
            .into_iter()
            .filter(|signal| selected_threads.insert(signal.thread_id.clone()))
            .collect::<Vec<_>>();
        if signals.is_empty() {
            return Ok(0);
        }
        let event_ids = signals
            .iter()
            .map(|signal| signal.event_id.clone())
            .collect::<Vec<_>>();
        let mut events_by_id = HashMap::new();
        for event_ids in event_ids.chunks(500) {
            for event in self
                .store
                .query(QueryFilter {
                    event_ids: event_ids.to_vec(),
                    ..Default::default()
                })
                .await?
            {
                events_by_id.insert(event.id.clone(), event);
            }
        }
        // Dispatch is asynchronous: this records accepted redispatches, not
        // already-materialized Activations.
        let mut redispatched = 0usize;
        for signal in signals {
            let Some(event) = events_by_id.remove(&signal.event_id) else {
                tracing::error!(
                    signal_id = %signal.id,
                    event_id = %signal.event_id,
                    event_code = "orchestrator.thread_signal.runtime_recovery_event_missing",
                    "Cannot recover runnable Thread Signal because its Event was not persisted"
                );
                continue;
            };
            self.bus.dispatch_persisted(event).await?;
            redispatched = redispatched.saturating_add(1);
        }
        Ok(redispatched)
    }

    pub(in crate::orchestrator::orchestrator) async fn rebuild_activation_admission_queue(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let limit = self.activation_admission.limits().max_queued;
        let aging_ms = self
            .activation_admission
            .limits()
            .aging_promotion_interval_ms;
        let reserved_queue_slots = self
            .activation_admission
            .limits()
            .dialogue_delivery_queue_slots;
        for (activation, class) in session_store
            .list_queued_thread_activations_for_admission(limit, reserved_queue_slots, aging_ms)
            .await?
        {
            let outcome = self
                .activation_admission
                .restore_queued(activation_admission_key_for_class(&activation, class))?;
            if outcome == RestoreQueuedOutcome::DeferredWindowFull {
                tracing::debug!(
                    activation_id = %activation.id,
                    event_code = "orchestrator.activation.queued_waiting_for_admission",
                    "Activation remains queued in SQLite while waiting for bounded in-memory admission"
                );
            }
        }
        Ok(())
    }

    /// Recover through the same child lane as a live infer handoff. A waiting
    /// parent can occupy the last EventBus permit even after it releases its
    /// Activation admission slot. Event payload flags and approval state do
    /// not determine this lane: only the owning durable Thread does.
    async fn recovery_uses_child_handoff(
        &self,
        activation: &ThreadActivationRecord,
    ) -> Result<bool, DynError> {
        let thread = self
            .context_engine
            .session_store()
            .ok_or("Activation recovery requires a persistent SessionStore")?
            .get_thread_by_root(&activation.root_turn_id)
            .await?
            .ok_or("Activation recovery is missing its durable Thread")?;
        plan_children::recovery_uses_child_handoff(activation, &thread)
    }

    pub(in crate::orchestrator::orchestrator) async fn dispatch_recovered_activation(
        &self,
        activation: &ThreadActivationRecord,
        trigger: Event,
    ) -> Result<(), DynError> {
        let child = self.recovery_uses_child_handoff(activation).await?;
        dispatch_persisted_tool_handoff(self.bus.as_ref(), trigger, child).await
    }

    /// Fill newly available in-memory scheduling positions from SQLite.  Only
    /// rows actually entering the window are re-dispatched; overflow remains a
    /// durable queued fact and never becomes a synthetic failure reply.
    pub(in crate::orchestrator::orchestrator) async fn refill_activation_admission_queue(
        &self,
    ) -> Result<usize, DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(0);
        };
        let mut dispatched = 0usize;
        let limit = self.activation_admission.limits().max_queued;
        let aging_ms = self
            .activation_admission
            .limits()
            .aging_promotion_interval_ms;
        let reserved_queue_slots = self
            .activation_admission
            .limits()
            .dialogue_delivery_queue_slots;
        for (activation, class) in session_store
            .list_queued_thread_activations_for_admission(limit, reserved_queue_slots, aging_ms)
            .await?
        {
            if self.activation_admission.contains(&activation.id) {
                continue;
            }
            let Some(trigger) = self
                .store
                .query(QueryFilter {
                    event_id: Some(activation.trigger_event_id.clone()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .find(|event| event.id == activation.trigger_event_id)
            else {
                tracing::error!(
                    activation_id = %activation.id,
                    trigger_event_id = %activation.trigger_event_id,
                    event_code = "orchestrator.activation.rescan_trigger_missing",
                    "Cannot rescan queued Activation because its Trigger Event was not persisted"
                );
                continue;
            };
            // A restored row is skipped on every subsequent refill. Finish
            // the fallible reads before reserving a local position: there is
            // no handler yet whose cancellation could release it on error.
            let resuming_approval = session_store
                .get_thread_activation_approval_wait(&activation.id)
                .await?
                .is_some();
            let child = self.recovery_uses_child_handoff(&activation).await?;
            match self
                .activation_admission
                .restore_queued(activation_admission_key_for_class(&activation, class))?
            {
                RestoreQueuedOutcome::Restored => {
                    let mut trigger = trigger;
                    // A full admission window drops the in-memory recovery flags.
                    // A frozen Context means this Activation had already run.
                    if resuming_approval || activation.context_snapshot_version.is_some() {
                        trigger
                            .payload
                            .insert("runtime_force_evaluation".to_string(), json!(true));
                        trigger.payload.insert(
                            "runtime_recovery_activation_id".to_string(),
                            json!(&activation.id),
                        );
                    }
                    dispatch_persisted_tool_handoff(self.bus.as_ref(), trigger, child).await?;
                    dispatched = dispatched.saturating_add(1);
                }
                RestoreQueuedOutcome::AlreadyTracked | RestoreQueuedOutcome::DeferredWindowFull => {
                }
            }
        }
        Ok(dispatched)
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_thread_activations(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let mut context_cursor = None;
        loop {
            let contexts = session_store
                .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                    kind: crate::memory::RuntimeDirectoryKind::Contexts,
                    identity_order: true,
                    cursor: context_cursor.clone(),
                    limit: 200,
                    ..Default::default()
                })
                .await?;
            for context in contexts.contexts {
                let mut after = String::new();
                loop {
                    let mut page = session_store
                        .read_scheduler_recovery_page(
                            crate::memory::SchedulerRecoverySource::LiveActivations,
                            &context.id,
                            &after,
                            200,
                        )
                        .await?;
                    let has_more = page.len() > 200;
                    page.truncate(200);
                    let Some(tail) = page.last() else {
                        break;
                    };
                    let next = tail.cursor_id.clone();
                    if next <= after {
                        return Err("Activation recovery cursor did not advance".into());
                    }
                    for locator in page {
                        let Some(activation) = session_store
                            .get_thread_activation(&locator.entity_id)
                            .await?
                        else {
                            continue;
                        };
                        if activation.context_id != context.id {
                            return Err("Activation recovery scope changed".into());
                        }
                        if activation.status.is_terminal() {
                            continue;
                        }
                        let events = self
                            .store
                            .query(QueryFilter {
                                event_ids: vec![
                                    activation.trigger_event_id.clone(),
                                    format!("call_{}", activation.id),
                                    format!("call_{}_final", activation.id),
                                ],
                                context_id: Some(context.id.clone()),
                                top_k: Some(3),
                                ..Default::default()
                            })
                            .await?
                            .into_iter()
                            .map(|event| (event.id.clone(), event))
                            .collect::<HashMap<_, _>>();
                        let Some(trigger) = events.get(&activation.trigger_event_id).cloned()
                        else {
                            tracing::error!(activation_id=%activation.id,trigger_event_id=%activation.trigger_event_id,
                                event_code="orchestrator.activation.recovery_trigger_missing",
                                "Cannot recover Thread Activation because its Trigger Event was not persisted");
                            continue;
                        };
                        let recovery_owns_activation = recovery_owns_activation(
                            self.context_engine.worker_coordination_mode(),
                            &activation,
                            Utc::now(),
                        );
                        // A model request has no external side effect before an
                        // Assistant decision is durably recorded. Therefore a queued
                        // or lease-expired DialogueTurn is safe to resume after a
                        // Runtime restart; cancelling it forced users to resend and
                        // could race with delayed lease recovery into duplicate work.
                        // A persisted assistant decision is a durable recovery
                        // boundary. A running Activation may also have compiled its
                        // trigger into Context and entered model streaming without
                        // reaching that boundary. In both cases the original trigger
                        // can look "covered" by a later Context snapshot; force this
                        // one process-local redispatch so recovery either resumes the
                        // exact persisted decision or finishes the interrupted model
                        // continuation. dispatch_persisted never appends a new Event.
                        let mut trigger = trigger;
                        if events.contains_key(&format!("call_{}", activation.id))
                            || events.contains_key(&format!("call_{}_final", activation.id))
                            || activation.context_snapshot_version.is_some()
                            || session_store
                                .get_thread_activation_approval_wait(&activation.id)
                                .await?
                                .is_some()
                            || (recovery_owns_activation
                                && activation.status == ThreadActivationStatus::Running)
                        {
                            trigger
                                .payload
                                .insert("runtime_force_evaluation".to_string(), json!(true));
                            trigger.payload.insert(
                                "runtime_recovery_activation_id".to_string(),
                                json!(&activation.id),
                            );
                        }
                        match activation.status {
                            ThreadActivationStatus::Queued => {
                                if self.activation_admission.contains(&activation.id) {
                                    self.dispatch_recovered_activation(&activation, trigger)
                                        .await?;
                                }
                            }
                            ThreadActivationStatus::Running => {
                                if recovery_owns_activation {
                                    // A failed route read must leave the Running recovery
                                    // boundary intact, including its forced redispatch.
                                    let child =
                                        self.recovery_uses_child_handoff(&activation).await?;
                                    tracing::warn!(
                                        activation_id = %activation.id,
                                        claimed_by = ?activation.claimed_by,
                                        event_code = "orchestrator.activation.recovered_from_exited_runtime",
                                        "Recovering a Thread Activation held by an exited Runtime"
                                    );
                                    match self
                                        .transition_thread_activation(
                                            &activation,
                                            ThreadActivationStatus::Queued,
                                            None,
                                            None,
                                            None,
                                            &activation.trigger_event_id,
                                            "Runtime-Recovery",
                                        )
                                        .await?
                                    {
                                        ThreadActivationMutation::Updated(queued) => {
                                            // A peer may already have claimed this row and armed
                                            // its newer lease under the same timer ID. The old
                                            // timer checks status and revision on dispatch.
                                            if self.activation_admission.restore_queued(
                                                activation_admission_key(&queued, &trigger),
                                            )? == RestoreQueuedOutcome::Restored
                                            {
                                                dispatch_persisted_tool_handoff(
                                                    self.bus.as_ref(),
                                                    trigger,
                                                    child,
                                                )
                                                .await?;
                                            }
                                        }
                                        ThreadActivationMutation::Conflict { .. }
                                        | ThreadActivationMutation::NotFound => {}
                                    }
                                    continue;
                                }
                                self.arm_activation_lease(&activation).await?;
                            }
                            ThreadActivationStatus::Succeeded
                            | ThreadActivationStatus::Cancelled
                            | ThreadActivationStatus::Failed => {}
                        }
                    }
                    after = next;
                    if !has_more {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }
            if !contexts.has_more {
                break;
            }
            let next = contexts
                .next_cursor
                .ok_or("Context recovery continuation is missing")?;
            if context_cursor.as_ref() == Some(&next) {
                return Err("Context recovery cursor did not advance".into());
            }
            context_cursor = Some(next);
        }
        Ok(())
    }

    /// Close active Thread rows that cannot possibly make progress after a
    /// restart. Waiting Threads are excluded because a background result,
    /// dependency, timer, delegation or Objective supervisor may still own
    /// their next wake. A pending direct Signal is itself authoritative
    /// runnable state: the process may have crashed after committing the
    /// mailbox fact but before creating its Activation, so such a Thread must
    /// survive orphan reconciliation. Objective-supervised primary Execution
    /// Threads are reconciled
    /// against the Objective's one authoritative active Evaluation so old
    /// evaluations do not remain visible as parallel Objective supervisors
    /// after restart.
    pub(in crate::orchestrator::orchestrator) async fn reconcile_orphaned_threads(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let mut contexts = crate::memory::recovery::ContextRecoveryPages::default();
        while let Some(page) = contexts.next(session_store.as_ref()).await? {
            for context in page {
                let mut after = String::new();
                loop {
                    let mut locators = session_store
                        .read_scheduler_recovery_page(
                            crate::memory::SchedulerRecoverySource::OpenThreads,
                            &context.id,
                            &after,
                            200,
                        )
                        .await?;
                    let has_more = locators.len() > 200;
                    locators.truncate(200);
                    let Some(tail) = locators.last() else {
                        break;
                    };
                    let next = tail.cursor_id.clone();
                    if next <= after {
                        return Err("Thread recovery cursor did not advance".into());
                    }
                    let ids = locators
                        .iter()
                        .map(|row| row.entity_id.clone())
                        .collect::<Vec<_>>();
                    let owned = session_store
                        .recovery_owned_threads(&context.id, &ids)
                        .await?
                        .into_iter()
                        .collect::<HashSet<_>>();
                    for locator in locators {
                        if owned.contains(&locator.entity_id) {
                            continue;
                        }
                        let Some(thread) = session_store.get_thread(&locator.entity_id).await?
                        else {
                            continue;
                        };
                        if thread.context_id != context.id {
                            return Err("Thread recovery scope changed".into());
                        }
                        if thread.lifecycle != ThreadLifecycle::Open {
                            continue;
                        }
                        if thread.kind == ThreadKind::Execution
                            && thread.supervision.supervisor_kind
                                == crate::memory::ThreadSupervisorKind::Objective
                            && thread.supervision.origin_evaluation_id.is_none()
                        {
                            let objective = if let (Some(supervisor), Some(objective_id)) = (
                                self.objective_supervisor.as_ref(),
                                thread.supervision.supervisor_id.as_deref(),
                            ) {
                                supervisor.get(objective_id).await?
                            } else {
                                None
                            };
                            if objective_supervision_matches_state(
                                &thread.supervision,
                                objective.as_ref(),
                            ) {
                                continue;
                            }
                        }
                        let reason = "Runtime restart detected an active Thread with no non-terminal Thread Activation, pending schedule, or committed terminal state; the orphaned state was marked cancelled.";
                        let mutation = if let Some(kernel) = self.scheduler_kernel.as_ref() {
                            match kernel
                                .execute(crate::controllers::DialogueController::control_thread(
                                    &thread,
                                    &context.id,
                                    ThreadControlAction::Cancel,
                                    reason,
                                    "Runtime-Recovery",
                                ))
                                .await?
                            {
                                crate::scheduler::KernelResult::ThreadControlled(mutation) => {
                                    mutation
                                }
                                _ => unreachable!("ControlThread command returned wrong result"),
                            }
                        } else {
                            // Narrow recovery fixtures may assemble an Orchestrator
                            // without a Kernel. Production Runtime always injects it.
                            session_store
                                .control_thread(
                                    &thread.id,
                                    thread.revision,
                                    ThreadControlAction::Cancel,
                                    Some(reason),
                                    Some("Runtime-Recovery"),
                                )
                                .await?
                        };
                        match mutation {
                            ThreadMutation::Updated(_) => {
                                self.revoke_thread_capability_leases(
                                    &thread.id,
                                    "Runtime reconciled an orphan Thread as cancelled",
                                )
                                .await;
                                if let Some(scheduler) = &self.thread_scheduler {
                                    scheduler.dependency_completed(&thread.id).await?;
                                }
                                tracing::warn!(
                                    thread_id = %thread.id,
                                    root_turn_id = %thread.root_turn_id,
                                    event_code = "orchestrator.startup.orphan_thread_cancelled",
                                    "Closed an orphan Thread during Runtime startup"
                                );
                                self.bus
                                    .publish(Event::new(
                                        format!(
                                            "thread_reconciled_{}_g{}",
                                            thread.id, thread.generation
                                        ),
                                        "Runtime".to_string(),
                                        "runtime_control".to_string(),
                                        "runtime/thread_reconciled".to_string(),
                                        serde_json::json!({
                                            "agent_id": thread.agent_id,
                                            "context_id": thread.context_id,
                                            "session_id": thread.session_id,
                                            "thread_id": thread.id,
                                            "root_turn_id": thread.root_turn_id,
                                            "thread_generation": thread.generation,
                                            "terminal_kind": "cancelled",
                                            "wake_policy": "none",
                                            "text": reason,
                                        })
                                        .as_object()
                                        .cloned()
                                        .unwrap_or_default(),
                                    ))
                                    .await?;
                            }
                            ThreadMutation::Conflict { .. } | ThreadMutation::NotFound => {}
                        }
                    }
                    after = next;
                    if !has_more {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn reconcile_orphaned_execution_jobs(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let Some(manager) = self.execution_jobs.as_ref() else {
            return Ok(());
        };
        let jobs = manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                include_terminal: false,
                ..Default::default()
            })
            .await?;
        let mut reconciled_activations = HashSet::new();
        for job in jobs {
            let activation = session_store
                .get_thread_activation(&job.activation_id)
                .await?;
            let thread = session_store.get_thread(&job.thread_id).await?;
            let detached_background = job.tool_name == "exec/background"
                && job
                    .request
                    .get("keep_running")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
            let reason = match (&activation, &thread) {
                (None, _) if !detached_background => Some(format!(
                    "Runtime startup recovery found that Execution Job '{}' references nonexistent Activation '{}'",
                    job.id, job.activation_id
                )),
                (_, None) => Some(format!(
                    "Runtime startup recovery found that Execution Job '{}' references nonexistent Thread '{}'",
                    job.id, job.thread_id
                )),
                (Some(activation), _)
                    if activation.status.is_terminal() && !detached_background =>
                {
                    Some(format!(
                    "Runtime startup recovery found that Execution Job '{}' references Activation '{}', which is already in terminal state {}",
                    job.id,
                    activation.id,
                    activation.status.as_str()
                ))
                }
                (_, Some(thread)) if thread.lifecycle.is_terminal() => Some(format!(
                    "Runtime startup recovery found that Execution Job '{}' references Thread '{}', which is already in terminal state {}",
                    job.id,
                    thread.id,
                    thread.lifecycle.as_str()
                )),
                _ => None,
            };
            let Some(reason) = reason else {
                continue;
            };
            if !reconciled_activations.insert(job.activation_id.clone()) {
                continue;
            }
            let cancelled = self
                .request_cancel_execution_jobs_for_activation(&job.activation_id, &reason)
                .await?;
            tracing::warn!(
                activation_id = %job.activation_id,
                thread_id = %job.thread_id,
                cancelled_jobs = cancelled,
                reason,
                event_code = "orchestrator.startup.ownerless_execution_job_closed",
                "Closed an Execution Job whose causal owner was missing during Runtime startup"
            );
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_delegations(
        &self,
    ) -> Result<(), DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        const PAGE_SIZE: usize = 128;
        let mut cursor: Option<(chrono::DateTime<Utc>, String)> = None;
        loop {
            let page = session_store
                .list_delegations(DelegationFilter {
                    include_terminal: false,
                    newest_first: false,
                    after_updated_at: cursor.as_ref().map(|(updated_at, _)| *updated_at),
                    after_id: cursor.as_ref().map(|(_, id)| id.clone()),
                    limit: Some(PAGE_SIZE),
                    ..Default::default()
                })
                .await?;
            if page.is_empty() {
                break;
            }
            cursor = page
                .last()
                .map(|delegation| (delegation.updated_at, delegation.id.clone()));
            let page_len = page.len();
            for delegation in page {
                self.recover_delegation(session_store.as_ref(), delegation)
                    .await?;
            }
            if page_len < PAGE_SIZE {
                break;
            }
        }
        self.recover_misrouted_attached_delegation_results(session_store.as_ref())
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn delegation_return_route(
        &self,
        delegation: &crate::memory::DelegationRecord,
    ) -> Result<Option<DelegationReturnRoute>, DynError> {
        let Some(suffix) = delegation.id.strip_prefix("delegation_") else {
            return Ok(None);
        };
        let request_id = format!("delegate_request_{suffix}");
        let Some(request) = self
            .store
            .query(QueryFilter {
                event_id: Some(request_id.clone()),
                context_id: Some(delegation.parent_context_id.clone()),
                session_id: Some(delegation.parent_session_id.clone()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == request_id)
        else {
            // Programmatic/legacy Delegations created outside the delegate
            // Tool have no attached return route and retain the ordinary
            // Session-level result Thread behavior.
            return Ok(None);
        };
        if request.topic != "chat/delegate"
            || request
                .payload
                .get("delegation_id")
                .and_then(|value| value.as_str())
                != Some(delegation.id.as_str())
            || request
                .payload
                .get("parent_context_id")
                .and_then(|value| value.as_str())
                != Some(delegation.parent_context_id.as_str())
            || request
                .payload
                .get("parent_session_id")
                .and_then(|value| value.as_str())
                != Some(delegation.parent_session_id.as_str())
        {
            return Err(format!(
                "Delegation '{}' request Event '{}' does not match its durable parent route",
                delegation.id, request.id
            )
            .into());
        }
        attached_delegation_return_route(&request)
    }

    pub(in crate::orchestrator::orchestrator) async fn publish_delegation_return_event(
        &self,
        mut event: Event,
        return_route: Option<&DelegationReturnRoute>,
    ) -> Result<(), DynError> {
        let Some(route) = return_route else {
            self.bus.publish(event).await?;
            return Ok(());
        };
        route.apply(&mut event.payload);
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Attached Delegation return requires a persistent SessionStore")?;
        let thread = session_store
            .get_thread(&route.thread_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Attached Delegation return Thread '{}' does not exist",
                    route.thread_id
                )
            })?;
        if thread.root_turn_id != route.root_turn_id {
            return Err(format!(
                "Attached Delegation return Thread '{}' belongs to root '{}', not '{}'",
                route.thread_id, thread.root_turn_id, route.root_turn_id
            )
            .into());
        }
        crate::memory::stamp_thread_event_visibility(&mut event.payload, &thread);
        if thread.lifecycle.is_terminal() {
            // Cancellation/terminalization fences an attached child result.
            // Keep the immutable result fact without creating a fresh Session
            // root which could replay an interrupted turn much later.
            event
                .payload
                .insert("wake_policy".to_string(), json!("none"));
            self.store.append(event).await?;
            return Ok(());
        }
        self.store
            .append_to_thread(event.clone(), &route.thread_id)
            .await?;
        if session_store
            .thread_signal_for_event(&thread.context_id, &event.id)
            .await?
            .is_some_and(|signal| signal.status != crate::memory::ThreadSignalStatus::Acknowledged)
        {
            self.bus.dispatch_persisted(event).await?;
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_misrouted_attached_delegation_results(
        &self,
        session_store: &dyn SessionStore,
    ) -> Result<(), DynError> {
        const PAGE_SIZE: usize = 128;
        let mut cursor: Option<(chrono::DateTime<Utc>, String)> = None;
        let mut recovered = 0usize;
        loop {
            let page = session_store
                .list_delegations(DelegationFilter {
                    statuses: vec![DelegationStatus::Completed, DelegationStatus::Failed],
                    include_terminal: true,
                    newest_first: false,
                    after_updated_at: cursor.as_ref().map(|(updated_at, _)| *updated_at),
                    after_id: cursor.as_ref().map(|(_, id)| id.clone()),
                    limit: Some(PAGE_SIZE),
                    ..Default::default()
                })
                .await?;
            if page.is_empty() {
                break;
            }
            cursor = page
                .last()
                .map(|delegation| (delegation.updated_at, delegation.id.clone()));
            let page_len = page.len();
            for delegation in page {
                let Some(result_event_id) = delegation.result_event_id.as_deref() else {
                    continue;
                };
                let Some(result) = self
                    .store
                    .query(QueryFilter {
                        event_id: Some(result_event_id.to_string()),
                        context_id: Some(delegation.parent_context_id.clone()),
                        session_id: Some(delegation.parent_session_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .find(|event| event.id == result_event_id)
                else {
                    continue;
                };
                // Fixed builds persist the attached return route on the
                // original result Event. Only legacy results which became a
                // detached delegation-router root need a compensating wake.
                if result
                    .payload
                    .get("thread_id")
                    .and_then(|value| value.as_str())
                    .is_some()
                {
                    continue;
                }
                let Some(route) = self.delegation_return_route(&delegation).await? else {
                    continue;
                };
                let Some(thread) = session_store.get_thread(&route.thread_id).await? else {
                    return Err(format!(
                        "Attached Delegation '{}' return Thread '{}' does not exist",
                        delegation.id, route.thread_id
                    )
                    .into());
                };
                if thread.agent_id != delegation.agent_id
                    || thread.context_id != delegation.parent_context_id
                    || thread.session_id != delegation.parent_session_id
                    || thread.root_turn_id != route.root_turn_id
                {
                    return Err(format!(
                        "Attached Delegation '{}' return Thread route conflicts with its durable parent",
                        delegation.id
                    )
                    .into());
                }
                if thread.lifecycle.is_terminal()
                    || session_store
                        .get_thread_activation(&route.activation_id)
                        .await?
                        .is_none_or(|parent| parent.generation != thread.generation)
                {
                    continue;
                }
                let recovery_event_id =
                    format!("delegation_result_route_recovery_{}", delegation.id);
                if self
                    .store
                    .query(QueryFilter {
                        event_id: Some(recovery_event_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .any(|event| event.id == recovery_event_id)
                {
                    continue;
                }
                let mut payload = result.payload.clone();
                route.apply(&mut payload);
                payload.insert(
                    "recovered_from_event_id".to_string(),
                    json!(result_event_id),
                );
                payload.insert("delegation_route_recovered".to_string(), json!(true));
                let recovery = Event::new(
                    recovery_event_id,
                    "Runtime-DelegationRecovery".to_string(),
                    TYPE_TOOL_OUTPUT.to_string(),
                    "chat/tool_output".to_string(),
                    payload,
                );
                self.store
                    .append_to_thread(recovery, &route.thread_id)
                    .await?;
                recovered = recovered.saturating_add(1);
            }
            if page_len < PAGE_SIZE {
                break;
            }
        }
        if recovered > 0 {
            tracing::warn!(
                recovered,
                event_code = "orchestrator.delegation.attached_return_route_recovered",
                "Recovered legacy attached Delegation results which had been delivered to detached Session roots"
            );
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_delegation(
        &self,
        session_store: &dyn SessionStore,
        delegation: crate::memory::DelegationRecord,
    ) -> Result<(), DynError> {
        if delegation.context_scope == "cognitive_sealed" {
            return self.launch_fork(delegation);
        }
        if let Some(thread) = self.delegation_task_thread(&delegation).await? {
            if !thread.lifecycle.is_terminal()
                && !session_store
                    .recovery_owned_threads(
                        &delegation.child_context_id,
                        std::slice::from_ref(&thread.id),
                    )
                    .await?
                    .is_empty()
            {
                return Ok(());
            }
            // Recover the task's committed result by identity, not the latest
            // reply in its Session. Progress inquiries and Delivery Threads
            // may finish while the original delegated task is still running.
            if thread.lifecycle.is_terminal() {
                if let Some(result_event_id) = thread.result_event_id.as_ref() {
                    if let Some(terminal) = self
                        .store
                        .query(QueryFilter {
                            event_id: Some(result_event_id.clone()),
                            context_id: Some(delegation.child_context_id.clone()),
                            session_id: Some(delegation.child_session_id.clone()),
                            ..Default::default()
                        })
                        .await?
                        .into_iter()
                        .next()
                    {
                        if self
                            .complete_delegation_if_needed(&terminal, &delegation.child_session_id)
                            .await?
                        {
                            return Ok(());
                        }
                    }
                }
            }
        } else if session_store
            .has_active_thread_activation_for_session(
                &delegation.child_context_id,
                &delegation.child_session_id,
            )
            .await?
        {
            // Preserve active legacy/programmatic work without an identifiable
            // start Event, but never guess its result from unrelated replies.
            return Ok(());
        }

        let failure_id = new_publication_event_id("delegation_recovery_failed")?;
        let failure_event = Event::new(
            failure_id,
            "System-Delegation".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            vec![
                (
                    "context_id".to_string(),
                    json!(delegation.parent_context_id),
                ),
                (
                    "session_id".to_string(),
                    json!(delegation.parent_session_id),
                ),
                ("delegation_id".to_string(), json!(delegation.id)),
                ("tool_name".to_string(), json!("delegate")),
                ("tool_status".to_string(), json!("error")),
                (
                    "text".to_string(),
                    json!(json!({
                        "delegation_id": delegation.id,
                        "status": "failed",
                        "error": "No active Evaluation or committed terminal result for the original delegated task was found after Runtime restart; the stale running state was reclaimed without repeating external actions."
                    })
                    .to_string()),
                ),
            ]
            .into_iter()
            .collect(),
        );
        self.commit_delegation_return(&delegation, failure_event)
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn handle_delegate_event(
        &self,
        event: Event,
    ) -> Result<(), DynError> {
        let mut created = None;
        if let Err(error) = self.start_delegation_tracked(&event, &mut created).await {
            let return_route = attached_delegation_return_route(&event)?;
            let Some(parent_context_id) = event
                .payload
                .get("parent_context_id")
                .and_then(|value| value.as_str())
            else {
                return Err(error);
            };
            let Some(parent_session_id) = event
                .payload
                .get("parent_session_id")
                .and_then(|value| value.as_str())
            else {
                return Err(error);
            };
            let delegation_id = event
                .payload
                .get("delegation_id")
                .and_then(|value| value.as_str())
                .unwrap_or("unknown-delegation");
            let failure = Event::new(
                new_publication_event_id("delegation_failed")?,
                "System-Delegation".to_string(),
                TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                vec![
                    ("context_id".to_string(), json!(parent_context_id)),
                    ("session_id".to_string(), json!(parent_session_id)),
                    ("delegation_id".to_string(), json!(delegation_id)),
                    ("source_event_id".to_string(), json!(event.id)),
                    ("tool_name".to_string(), json!("delegate")),
                    ("tool_status".to_string(), json!("error")),
                    (
                        "text".to_string(),
                        json!(json!({
                            "delegation_id": delegation_id,
                            "status": "failed",
                            "error": error.to_string()
                        })
                        .to_string()),
                    ),
                ]
                .into_iter()
                .collect(),
            );
            if let Some(record) = created {
                if self.commit_delegation_return(&record, failure).await? {
                    if let Some(store) = self.context_engine.session_store() {
                        store
                            .update_session(
                                &record.child_session_id,
                                SessionUpdate {
                                    status: Some(SessionStatus::Archived),
                                    ..Default::default()
                                },
                            )
                            .await?;
                    }
                }
            } else {
                // A competing starter can own the scaffold. Never archive
                // another request's child or publish a second return for it.
                if let Some(store) = self.context_engine.session_store() {
                    if store.get_delegation(delegation_id).await?.is_some() {
                        return Err(error);
                    }
                }
                self.publish_delegation_return_event(failure, return_route.as_ref())
                    .await?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(in crate::orchestrator::orchestrator) async fn start_delegation(
        &self,
        event: &Event,
    ) -> Result<(), DynError> {
        self.start_delegation_tracked(event, &mut None).await
    }

    async fn start_delegation_tracked(
        &self,
        event: &Event,
        created: &mut Option<crate::memory::DelegationRecord>,
    ) -> Result<(), DynError> {
        self.start_checked(event, created, None).await
    }
    // The live caller chooses the workspace, not an observation in the
    // snapshot or a model argument. Only inherit a destination, never a
    // grant: child tools still pass normal authorization and availability.
    pub(super) async fn delegation_target(
        &self,
        thread: Option<&ThreadRecord>,
    ) -> Result<Option<(&'static str, String)>, DynError> {
        let Some(thread) = thread else {
            return Ok(None);
        };
        if let Some(id) = &thread.target_id {
            return Ok(Some(("target_id", id.clone())));
        }
        Ok(self
            .deferred_thread_target(&thread.session_id, &thread.root_turn_id)
            .await?
            .map(|id| ("deferred_target_id", id)))
    }

    pub(super) async fn start_checked(
        &self,
        event: &Event,
        created: &mut Option<crate::memory::DelegationRecord>,
        spec: Option<&crate::orchestrator::context::cognitive_version::sealed::Spec>,
    ) -> Result<(), DynError> {
        // Limit checks and record creation form one Runtime-local critical section so concurrent
        // delegate requests cannot all observe the same stale capacity.
        let mut guard = if spec.is_none() {
            Some(self.delegation_start_lock.lock().await)
        } else {
            None
        };
        let delegation_id = required_payload_str(event, "delegation_id")?.to_string();
        let parent_context_id = required_payload_str(event, "parent_context_id")?.to_string();
        let parent_session_id = required_payload_str(event, "parent_session_id")?.to_string();
        let child_context_id = required_payload_str(event, "child_context_id")?.to_string();
        let child_session_id = required_payload_str(event, "child_session_id")?.to_string();
        let mut initiating_principal_id = event
            .payload
            .get("principal_id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        let task = required_payload_str(event, "task")?.trim().to_string();
        let context_scope = required_payload_str(event, "context_scope")?.to_string();
        if matches!(
            context_scope.as_str(),
            "cognitive_sealed" | "cognitive_normal"
        ) != spec.is_some()
        {
            return Err("missing authenticated fork".into());
        }
        let return_route = attached_delegation_return_route(event)?;
        let success_when = event
            .payload
            .get("success_when")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("delegate requires a persistent SessionStore")?;
        if let Some(existing) = session_store.get_delegation(&delegation_id).await? {
            if existing.parent_context_id == parent_context_id
                && existing.parent_session_id == parent_session_id
                && existing.child_context_id == child_context_id
                && existing.child_session_id == child_session_id
                && existing.task == task
                && existing.context_scope == context_scope
                && existing.success_when == success_when
            {
                return Ok(());
            }
            return Err(format!("Delegation '{delegation_id}' request identity conflict").into());
        }
        if initiating_principal_id.is_none() {
            initiating_principal_id = match event
                .payload
                .get("activation_id")
                .and_then(|value| value.as_str())
            {
                Some(activation_id) => session_store
                    .get_thread_activation(activation_id)
                    .await?
                    .and_then(|activation| activation.initiating_principal_id),
                None => None,
            };
        }
        let parent = session_store
            .get_session(&parent_session_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "delegate parent Session '{}' does not exist",
                    parent_session_id
                )
            })?;
        if parent.context_id != parent_context_id {
            return Err(format!(
                "delegate parent-route mismatch: Session '{}' belongs to '{}', but the request specified '{}'",
                parent_session_id, parent.context_id, parent_context_id
            )
            .into());
        }
        let mut model_selection = crate::model_selection::ModelSelection {
            model: event
                .payload
                .get("model_alias")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            reasoning_effort: event
                .payload
                .get("reasoning_effort")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
        };
        // Only a committed, same-scope assistant call can confer the caller's
        // route. Never trust a model-provided route or a mutable session default.
        let calling_model = if let Some(attempt) = event
            .payload
            .get("model_attempt_id")
            .and_then(|v| v.as_str())
        {
            let call = self
                .context_engine
                .find_event(&parent_context_id, &format!("call_{attempt}"))
                .await?
                .ok_or("delegate has no originating model call")?;
            if call.topic != "chat/assistant_call"
                || call.payload.get("session_id").and_then(|v| v.as_str())
                    != Some(&parent_session_id)
                || call
                    .payload
                    .get("model_attempt_id")
                    .and_then(|v| v.as_str())
                    != Some(attempt)
                || ["thread_id", "activation_id", "root_turn_id"]
                    .iter()
                    .any(|key| call.payload.get(*key) != event.payload.get(*key))
            {
                return Err("delegate originating model call does not match the parent".into());
            }
            call.payload
                .get("calling_model")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        } else {
            None
        };
        model_selection.authorize_delegate(
            &self.context_engine.agent_allowed_evaluation_models(),
            calling_model.as_deref(),
        )?;
        let parent_thread = match event
            .payload
            .get("thread_id")
            .and_then(serde_json::Value::as_str)
        {
            Some(id) => {
                let thread = session_store
                    .get_thread(id)
                    .await?
                    .ok_or("delegate parent Thread does not exist")?;
                if thread.session_id != parent_session_id
                    || thread.context_id != parent_context_id
                    || thread.agent_id != parent.agent_id
                    || event
                        .payload
                        .get("root_turn_id")
                        .and_then(|v| v.as_str())
                        .is_some_and(|root| root != thread.root_turn_id)
                {
                    return Err("delegate parent Thread route mismatch".into());
                }
                Some(thread)
            }
            None => None,
        };
        model_selection.model = model_selection
            .model
            .or(calling_model)
            .or_else(|| {
                parent_thread
                    .as_ref()
                    .and_then(|thread| thread.model_alias.clone())
            })
            .or_else(|| parent.model_alias.clone());
        model_selection.reasoning_effort = model_selection
            .reasoning_effort
            .or_else(|| {
                parent_thread
                    .as_ref()
                    .and_then(|thread| thread.reasoning_effort.clone())
            })
            .or_else(|| parent.reasoning_effort.clone());
        self.context_engine.validate_task_reasoning(
            model_selection.model.as_deref(),
            model_selection.reasoning_effort.as_deref(),
        )?;
        if let Some(route) = return_route.as_ref() {
            let thread = parent_thread
                .as_ref()
                .ok_or("missing delegate parent Thread")?;
            let activation = session_store
                .get_thread_activation(&route.activation_id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "delegate attached return Activation '{}' does not exist",
                        route.activation_id
                    )
                })?;
            if thread.agent_id != parent.agent_id
                || thread.context_id != parent_context_id
                || thread.session_id != parent_session_id
                || thread.root_turn_id != route.root_turn_id
                || activation.agent_id != parent.agent_id
                || activation.context_id != parent_context_id
                || activation.session_id != parent_session_id
                || activation.root_turn_id != route.root_turn_id
            {
                return Err(
                    "delegate attached return route conflicts with its parent Session".into(),
                );
            }
        }
        // Reconstruction, route binding and provider token counting must
        // not hold the global lock shared with ordinary delegations.
        let admission = if let Some(spec) = spec {
            let a = Box::pin(self.preflight_fork(
                event,
                &parent,
                parent_thread.as_ref(),
                model_selection.clone(),
                spec,
            ))
            .await?;
            guard = Some(self.delegation_start_lock.lock().await);
            if session_store
                .get_delegation(&delegation_id)
                .await?
                .is_some()
            {
                return Ok(());
            }
            Some(a)
        } else {
            None
        };
        let _delegation_guard = guard;
        let active_limit = self
            .orchestrator_config
            .max_active_delegations_per_agent
            .max(1);
        let active_delegations = session_store
            .list_delegations(DelegationFilter {
                agent_id: Some(parent.agent_id.clone()),
                include_terminal: false,
                limit: Some(active_limit),
                ..Default::default()
            })
            .await?
            .len();
        if active_delegations >= active_limit {
            return Err(format!(
                "DELEGATION_CAPACITY_EXCEEDED: Agent '{}' already has {} active Sub Agents; the configured limit is {}. Wait for existing tasks to complete or cancel them explicitly before delegating again.",
                parent.agent_id, active_delegations, active_limit
            )
            .into());
        }
        let new_depth = self
            .delegation_depth_for_parent(session_store.as_ref(), &parent_session_id)
            .await?
            + 1;
        let depth_limit = self.orchestrator_config.max_delegation_depth.max(1);
        if new_depth > depth_limit {
            return Err(format!(
                "DELEGATION_DEPTH_EXCEEDED: the new Sub Agent depth would be {}; the configured limit is {}. Complete the task in the current Agent or return the result upward instead of delegating recursively.",
                new_depth, depth_limit
            )
            .into());
        }
        if let Some(a) = admission {
            if Box::pin(
                self.context_engine
                    .versions
                    .as_ref()
                    .ok_or("fork disabled")?
                    .install(a, event, &self.context_engine),
            )
            .await?
            {
                *created = session_store.get_delegation(&delegation_id).await?;
            }
            return Ok(());
        }
        if !matches!(
            context_scope.as_str(),
            "current_session" | "mind_only" | "blank"
        ) {
            return Err(format!("Unsupported delegate context_scope: {context_scope}").into());
        }
        let target = self.delegation_target(parent_thread.as_ref()).await?;
        let instruction = match success_when.as_deref() {
            Some(success_when) => format!(
                "You are a cognitively isolated Sub Agent delegated by Session '{parent_session_id}'. This is not a new process, container, or physical sandbox: you share the same Runtime workspace and permission boundary with the parent. Never modify Runtime configuration to manufacture isolation. Complete the task autonomously.\n\nTask:\n{task}\n\nSuccess condition:\n{success_when}\n\nWhen complete, return a self-contained final result. Your result will be delivered to the parent Session; do not address sibling Sessions."
            ),
            None => format!(
                "You are a cognitively isolated Sub Agent delegated by Session '{parent_session_id}'. This is not a new process, container, or physical sandbox: you share the same Runtime workspace and permission boundary with the parent. Never modify Runtime configuration to manufacture isolation. Complete the task autonomously.\n\nTask:\n{task}\n\nWhen complete, return a self-contained final result. Your result will be delivered to the parent Session; do not address sibling Sessions."
            ),
        };
        // Freeze and bound the active parent Session projection before any
        // child rows are created. A failed preflight must not leave an empty
        // Context/Session behind, and current_session must never fall back to
        // replaying the parent's immutable Events.
        let session_projection = if context_scope == "current_session" {
            Some(
                self.context_engine
                    .prepare_session_projection_seed(
                        &parent_context_id,
                        &parent_session_id,
                        &child_context_id,
                        &child_session_id,
                        &instruction,
                    )
                    .await?,
            )
        } else {
            None
        };
        // Publish the child routing scaffold as one durable fact. A Context
        // without its Session used to be visible for the whole cognitive-seed
        // operation, so Dashboard/API readers could cache a permanent-looking
        // "no Session" Delegation even though creation eventually continued.
        // Seed/import remains a later semantic operation; if it fails, the
        // existing error path can now mark an actual Delegation failed and
        // archive its actual child Session.
        *created = Some(
            session_store
                .create_delegation_scaffold(
                    NewCognitiveContext {
                        id: child_context_id.clone(),
                        agent_id: parent.agent_id.clone(),
                        title: format!("Delegation {}", delegation_id),
                    },
                    NewSession {
                        id: child_session_id.clone(),
                        agent_id: parent.agent_id.clone(),
                        context_id: child_context_id.clone(),
                        parent_session_id: None,
                        title: format!("Sub Agent for {}", parent_session_id),
                        mount_kind: if context_scope == "blank" {
                            SessionMountKind::NewBlankContext
                        } else {
                            SessionMountKind::DelegationProjection
                        },
                    },
                    NewDelegation {
                        id: delegation_id.clone(),
                        agent_id: parent.agent_id.clone(),
                        parent_context_id: parent_context_id.clone(),
                        parent_session_id: parent_session_id.clone(),
                        child_context_id: child_context_id.clone(),
                        child_session_id: child_session_id.clone(),
                        initiating_principal_id: initiating_principal_id.clone(),
                        task: task.clone(),
                        success_when: success_when.clone(),
                        context_scope: context_scope.clone(),
                    },
                )
                .await?,
        );
        // A delegated Sub Agent is a new cognitive Session, but it executes
        // inside the parent's physical permission boundary. Persist and
        // project the exact parent override (including an explicit per-request
        // permission preset) before the child's first Activation so a
        // Session-level or request-level switch cannot silently fall back to
        // the Runtime default during coordination.
        let inherited_permission_mode = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .try_with(|(scope, mode)| mode.filter(|_| scope == &parent_session_id))
            .ok()
            .flatten()
            .or(parent.permission_mode);
        let child = session_store
            .update_session(
                &child_session_id,
                SessionUpdate {
                    title: None,
                    status: None,
                    model_alias: Some(model_selection.model.clone()),
                    reasoning_effort: Some(model_selection.reasoning_effort.clone()),
                    permission_mode: Some(inherited_permission_mode),
                    sandbox_mode: if inherited_permission_mode.is_some()
                        && inherited_permission_mode != parent.permission_mode
                    {
                        Some(None)
                    } else {
                        Some(parent.sandbox_mode)
                    },
                    default_target_id: Some(
                        target
                            .as_ref()
                            .map(|(_, id)| id.clone())
                            .or(parent.default_target_id),
                    ),
                    ..Default::default()
                },
            )
            .await?
            .ok_or_else(|| {
                format!(
                    "delegate child Session '{}' disappeared before permission inheritance",
                    child_session_id
                )
            })?;
        if let Some(services) = &self.durable_approvals {
            services
                .broker
                .set_session_agent(&child.id, &child.agent_id);
            services
                .broker
                .set_session_permission_mode(&child.id, child.permission_mode);
            services
                .broker
                .set_session_sandbox_mode(&child.id, child.sandbox_mode);
        }
        if let Some(projection) = session_projection.as_ref() {
            self.context_engine
                .seed_context_from_mind_with_session_projection(
                    &parent_context_id,
                    Some(projection.source_mind_version),
                    &child_context_id,
                    projection,
                )
                .await?;
        } else if context_scope != "blank" {
            self.context_engine
                .seed_context_from_mind(&parent_context_id, None, &child_context_id)
                .await?;
        }
        if let Some(principal_id) = &initiating_principal_id {
            if session_store.get_principal(principal_id).await?.is_some() {
                session_store
                    .bind_session_principal(&child_session_id, principal_id)
                    .await?;
                if let Some(services) = &self.durable_approvals {
                    let bindings = session_store
                        .list_session_principals(&child_session_id)
                        .await
                        .unwrap_or_default();
                    let sole = if bindings.len() == 1 {
                        Some(bindings[0].principal_id.as_str())
                    } else {
                        None
                    };
                    services
                        .broker
                        .set_session_sole_principal(&child_session_id, sole);
                }
            } else {
                tracing::warn!(
                    delegation_id = %delegation_id,
                    principal_id,
                    event_code = "orchestrator.delegation.principal_not_in_directory",
                    "Delegation principal is absent from the identity directory; preserving causal identity without inferring a Session binding"
                );
            }
        }
        if let Some(projection) = session_projection {
            let active_observations = projection.active_observations;
            let source_estimated_tokens = projection.source_estimated_tokens;
            let target_estimated_tokens = projection.target_estimated_tokens;
            let imported = self
                .context_engine
                .import_prepared_session_projection(projection)
                .await?;
            tracing::info!(
                delegation_id,
                active_observations,
                imported,
                source_estimated_tokens,
                target_estimated_tokens,
                event_code = "orchestrator.sub_agent.snapshot_created",
                "Created a bounded cognitive snapshot for the Sub Agent from the parent Session active Projection"
            );
        }
        if session_store
            .update_delegation_status(&delegation_id, DelegationStatus::Running, None)
            .await?
            .is_none()
        {
            // Cancellation may have won while importing the parent's view.
            return Ok(());
        }
        self.register_session_context(&child_session_id, &child_context_id);
        let mut start_payload = vec![
            ("model_alias".to_string(), json!(model_selection.model)),
            (
                "reasoning_effort".to_string(),
                json!(model_selection.reasoning_effort),
            ),
            ("context_id".to_string(), json!(child_context_id)),
            ("session_id".to_string(), json!(child_session_id)),
            ("delegation_id".to_string(), json!(delegation_id)),
            ("return_context_id".to_string(), json!(parent_context_id)),
            ("return_session_id".to_string(), json!(parent_session_id)),
            ("text".to_string(), json!(instruction)),
        ];
        if let Some((key, id)) = target {
            start_payload.push((key.into(), json!(id)));
        }
        // Diagnostic only: never change the child's independent causal root.
        if let Some(parent) = parent_thread.as_ref() {
            start_payload.push(("cost_parent_root".into(), json!(&parent.root_turn_id)));
        }
        if let Some(parent) = parent_thread
            .as_ref()
            .filter(|parent| !parent.response_annotations.is_off())
        {
            start_payload.push((
                "response_annotations".to_string(),
                json!(parent.response_annotations),
            ));
        }
        if let Some(principal_id) = &initiating_principal_id {
            start_payload.push(("principal_id".to_string(), json!(principal_id)));
        }
        self.bus
            .publish(Event::new(
                new_publication_event_id("delegation_start")?,
                "System-Delegation".to_string(),
                TYPE_USER_MESSAGE.to_string(),
                "chat/user_message".to_string(),
                start_payload.into_iter().collect(),
            ))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn delegation_depth_for_parent(
        &self,
        session_store: &dyn SessionStore,
        parent_session_id: &str,
    ) -> Result<usize, DynError> {
        let mut depth = 0usize;
        let mut cursor = parent_session_id.to_string();
        let mut seen = HashSet::new();
        while let Some(delegation) = session_store
            .get_delegation_by_child_session(&cursor)
            .await?
        {
            if !seen.insert(delegation.id.clone()) {
                return Err(
                    "Delegation parent chain contains a cycle; refusing further derivation".into(),
                );
            }
            depth = depth.saturating_add(1);
            cursor = delegation.parent_session_id;
        }
        Ok(depth)
    }

    pub(in crate::orchestrator::orchestrator) async fn handle_chat_event(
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
        let context_id = event
            .payload
            .get("context_id")
            .and_then(|value| value.as_str())
            .ok_or_else(|| format!("Event '{}' is missing its context_id route", event.id))?
            .to_string();
        self.session_contexts
            .insert(session_id.clone(), context_id.clone());

        if event.event_type == TYPE_AGENT_CALL
            && matches!(
                event.topic.as_str(),
                "chat/reply" | "chat/no_reply" | "runtime/thread_result"
            )
        {
            if self
                .complete_delegation_if_needed(&event, &session_id)
                .await?
            {
                return Ok(());
            }
            return Ok(());
        }
        if !crate::event::is_input_event(&event)
            && event.event_type != TYPE_SESSION_SIGNAL
            && event.event_type != TYPE_RUNTIME_WAKE
            && event.event_type != TYPE_TOOL_OUTPUT
            && event.event_type != TYPE_INFER_REQUEST
            // A committed amendment wakes the Objective's existing primary
            // Thread. Keep its control type and route it through the same
            // durable claims and Objective interrupt fences as other wakes.
            && !(event.event_type == crate::objective::TYPE_OBJECTIVE_CONTROL
                && event.topic == "chat/objective_amended")
            && event.topic != "runtime/action_group_settled"
        {
            return Ok(());
        }

        // `wake_policy:none` suppresses the physical Tool Output from
        // ordinary chat scheduling. A Runtime Wake is already the controlled
        // Thread -> Session fallback and must remain schedulable even when a
        // legacy row inherited `wake_policy:none` from that physical result.
        if event.event_type == TYPE_TOOL_OUTPUT
            && event
                .payload
                .get("wake_policy")
                .and_then(|value| value.as_str())
                == Some("none")
        {
            return Ok(());
        }

        // An attached delegation's first receipt only confirms that the child
        // was queued. It is durable and observable, but it must not create a
        // successor Activation for the parent. The later delegation result is
        // a separate Tool Output without this marker and is the sole wakeup.
        // Keeping this distinction at the routing boundary also prevents the
        // queued receipt from consuming the child's next mocked/model reply.
        if event.event_type == TYPE_TOOL_OUTPUT
            && event
                .payload
                .get("wake_policy")
                .and_then(|value| value.as_str())
                == Some("delegation_result")
        {
            return Ok(());
        }

        // Action Group member results are durable semantic facts and remain
        // immediately visible to observers, but they are not continuation
        // boundaries. Routing an individual member here races the group's
        // deterministic settled barrier and can create a stale successor
        // Activation before every sibling result is available. Only the
        // runtime/action_group_settled Event may wake the Thread.
        if event.event_type == TYPE_TOOL_OUTPUT
            && event
                .payload
                .get("action_group_id")
                .and_then(|value| value.as_str())
                .is_some_and(|value| !value.is_empty())
        {
            return Ok(());
        }

        self.process_routed_event(event).await
    }

    /// Resolve the original task from its immutable Runtime-authored start
    /// Event. This also works for existing timestamp-suffixed start IDs; a
    /// Session is a container for multiple Threads, never a result owner.
    pub(in crate::orchestrator::orchestrator) async fn delegation_task_thread(
        &self,
        delegation: &crate::memory::DelegationRecord,
    ) -> Result<Option<ThreadRecord>, DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(None);
        };
        let starts = self
            .store
            .query(QueryFilter {
                context_id: Some(delegation.child_context_id.clone()),
                session_id: Some(delegation.child_session_id.clone()),
                actors: vec!["System-Delegation".to_string()],
                types: vec![TYPE_USER_MESSAGE.to_string()],
                topic: Some("chat/user_message".to_string()),
                latest_k: Some(2),
                ..Default::default()
            })
            .await?;
        let [start] = starts.as_slice() else {
            // Missing or ambiguous ownership must fail closed. Do not adopt
            // the first reply or a caller-supplied delegation_id as authority.
            return Ok(None);
        };
        if start
            .payload
            .get("delegation_id")
            .and_then(serde_json::Value::as_str)
            != Some(delegation.id.as_str())
            || start
                .payload
                .get("return_context_id")
                .and_then(serde_json::Value::as_str)
                != Some(delegation.parent_context_id.as_str())
            || start
                .payload
                .get("return_session_id")
                .and_then(serde_json::Value::as_str)
                != Some(delegation.parent_session_id.as_str())
        {
            return Ok(None);
        }
        Ok(session_store
            .get_thread_by_root(&start.id)
            .await?
            .filter(|thread| {
                thread.agent_id == delegation.agent_id
                    && thread.context_id == delegation.child_context_id
                    && thread.session_id == delegation.child_session_id
                    && thread.root_turn_id == start.id
            }))
    }

    pub(in crate::orchestrator::orchestrator) async fn complete_delegation_if_needed(
        &self,
        event: &Event,
        child_session_id: &str,
    ) -> Result<bool, DynError> {
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(false);
        };
        let Some(delegation) = session_store
            .get_delegation_by_child_session(child_session_id)
            .await?
        else {
            return Ok(false);
        };
        if matches!(
            delegation.status,
            DelegationStatus::Completed | DelegationStatus::Failed | DelegationStatus::Cancelled
        ) {
            return Ok(true);
        }
        let Some(thread) = self.delegation_task_thread(&delegation).await? else {
            return Ok(false);
        };
        let original_result = event.event_type == TYPE_AGENT_CALL
            && matches!(
                event.topic.as_str(),
                "chat/reply" | "chat/no_reply" | "runtime/thread_result"
            );
        let operator_cancel = event.event_type == "runtime_control"
            && event.topic == "runtime/thread_cancelled"
            && thread.lifecycle == ThreadLifecycle::Cancelled
            // Operator cancellation records the old generation's outcome,
            // then advances the Thread generation in the same transaction.
            && event
                .payload
                .get("thread_generation")
                .and_then(serde_json::Value::as_u64)
                .and_then(|generation| generation.checked_add(1))
                == Some(thread.generation);
        if !(original_result || operator_cancel)
            || event
                .payload
                .get("context_id")
                .and_then(serde_json::Value::as_str)
                != Some(delegation.child_context_id.as_str())
            || event
                .payload
                .get("session_id")
                .and_then(serde_json::Value::as_str)
                != Some(delegation.child_session_id.as_str())
            || event
                .payload
                .get("thread_id")
                .and_then(serde_json::Value::as_str)
                != Some(thread.id.as_str())
            || event
                .payload
                .get("root_turn_id")
                .and_then(serde_json::Value::as_str)
                != Some(thread.root_turn_id.as_str())
            || !thread.lifecycle.is_terminal()
            || thread.result_event_id.as_deref() != Some(event.id.as_str())
        {
            return Ok(false);
        }
        let result = event
            .payload
            .get("text")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let tool_status = match thread.lifecycle {
            ThreadLifecycle::Completed => "success",
            ThreadLifecycle::Failed => "error",
            ThreadLifecycle::Cancelled => "cancelled",
            ThreadLifecycle::Open => return Ok(false),
        };
        let mut resolved_model = thread.model_alias.clone();
        if let Some(attempt) = event
            .payload
            .get("model_attempt_id")
            .and_then(|v| v.as_str())
        {
            if let Some(usage) = self
                .context_engine
                .find_event(
                    &delegation.child_context_id,
                    &format!("model_usage_{attempt}"),
                )
                .await?
            {
                if usage.topic == "runtime/model_usage"
                    && usage.payload.get("session_id").and_then(|v| v.as_str())
                        == Some(&delegation.child_session_id)
                    && usage.payload.get("thread_id").and_then(|v| v.as_str()) == Some(&thread.id)
                    && usage.payload.get("root_turn_id").and_then(|v| v.as_str())
                        == Some(&thread.root_turn_id)
                {
                    resolved_model = usage
                        .payload
                        .get("requested_model")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned)
                        .or(resolved_model);
                }
            }
        }
        let result_payload = vec![
            (
                "context_id".to_string(),
                json!(delegation.parent_context_id),
            ),
            (
                "session_id".to_string(),
                json!(delegation.parent_session_id),
            ),
            ("delegation_id".to_string(), json!(delegation.id)),
            (
                "subagent_context_id".to_string(),
                json!(delegation.child_context_id),
            ),
            (
                "subagent_session_id".to_string(),
                json!(delegation.child_session_id),
            ),
            ("source_event_id".to_string(), json!(event.id)),
            ("tool_name".to_string(), json!("delegate")),
            ("tool_status".to_string(), json!(tool_status)),
            ("output_empty".to_string(), json!(result.trim().is_empty())),
            (
                "text".to_string(),
                json!(json!({
                    "delegation_id": delegation.id,
                    "status": thread.lifecycle.as_str(),
                    "subagent_session_id": delegation.child_session_id,
                    "resolved_model": resolved_model,
                    "result_event_id": event.id,
                    "result": result,
                    "guidance": "Verify the Sub Agent result before replying to the user or integrating it into the shared Mind with context_tx."
                })
                .to_string()),
            ),
        ];
        let result_event = Event::new(
            new_publication_event_id("delegation_result")?,
            format!("Sub-Agent-{}", delegation.child_session_id),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            result_payload.into_iter().collect(),
        );
        self.commit_delegation_return(&delegation, result_event)
            .await?;
        Ok(true)
    }

    pub(crate) async fn commit_delegation_return(
        &self,
        delegation: &crate::memory::DelegationRecord,
        mut result_event: Event,
    ) -> Result<bool, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("delegate requires a persistent SessionStore")?;
        let return_route = self.delegation_return_route(delegation).await?;
        let result_payload = &mut result_event.payload;
        if let Some(principal_id) = &delegation.initiating_principal_id {
            result_payload.insert("principal_id".to_string(), json!(principal_id));
        }
        let return_generation = if let Some(route) = return_route.as_ref() {
            route.apply(result_payload);
            let generation = session_store
                .get_thread_activation(&route.activation_id)
                .await?
                .ok_or("Attached Delegation return Activation does not exist")?
                .generation;
            if let Some(parent) = session_store.get_thread(&route.thread_id).await? {
                crate::memory::stamp_thread_event_visibility(result_payload, &parent);
                if !parent.response_annotations.is_off() {
                    result_payload.insert(
                        "response_annotations".to_string(),
                        json!(parent.response_annotations),
                    );
                    result_payload.insert("thread_generation".to_string(), json!(generation));
                }
            }
            Some(generation)
        } else {
            None
        };
        // Retry only PostgreSQL's explicit transaction aborts, never an
        // ambiguous commit or a bus dispatch. The model has already finished.
        let mut backoff = 5u64;
        let result_event = loop {
            match session_store
                .commit_routed_delegation_result(&delegation.id, result_event.clone())
                .await
            {
                Ok(Some(committed)) => break committed,
                Ok(None) => return Ok(false),
                Err(e)
                    if delegation.context_scope == "cognitive_sealed"
                        && backoff <= 320
                        && matches!(
                            e.downcast_ref::<sqlx::Error>()
                                .and_then(sqlx::Error::as_database_error)
                                .and_then(|db| db.code())
                                .as_deref(),
                            Some("55P03" | "40P01" | "40001")
                        ) =>
                {
                    tokio::time::sleep(Duration::from_millis(backoff)).await;
                    backoff *= 2;
                }
                Err(e) => return Err(e),
            }
        };
        let should_dispatch = match return_route.as_ref() {
            Some(route) => session_store
                .get_thread(&route.thread_id)
                .await?
                .is_some_and(|thread| {
                    !thread.lifecycle.is_terminal() && Some(thread.generation) == return_generation
                }),
            None => true,
        };
        if should_dispatch {
            self.bus.dispatch_persisted(result_event).await?;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod activation_recovery_tests {
    use super::super::tests::*;

    fn worker(store: &Arc<SqliteStore>, timers: Arc<SqliteStore>) -> Arc<Orchestrator> {
        let config = OrchestratorConfig::default();
        let context = ContextEngine::new(store.clone(), config.clone())
            .with_session_store(store.clone())
            .with_worker_coordination_mode(WorkerCoordinationMode::SharedLeases);
        Orchestrator::new_test_with_context_engine(
            Arc::new(InMemoryEventBus::new()),
            store.clone(),
            Some(store.clone()),
            store.clone(),
            Arc::new(NeverCalledClient),
            Arc::new(Registry::new()),
            config,
            Arc::new(context),
            Arc::new(TimerEngine::new(timers)),
            None,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn startup_requeue_cannot_cancel_the_replacement_lease() {
        let (directory, store, _, row) =
            group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
        // Pause only the recovering worker's timer I/O. Its Activation CAS
        // and a peer's claim and new timer use the same file via another pool.
        let timers = Arc::new(
            SqliteStore::new_with_config(
                directory.path().join("group-scope.db").to_str().unwrap(),
                &crate::config::SqliteStorageConfig {
                    max_connections: 1,
                    ..Default::default()
                },
            )
            .await
            .unwrap(),
        );
        let blocked = timers.pool().acquire().await.unwrap();
        let recovering = worker(&store, timers.clone());
        let peer = worker(&store, store.clone());
        assert!(matches!(
            store
                .update_thread_activation(
                    &row.id,
                    row.revision,
                    ThreadActivationStatus::Running,
                    Some("exited"),
                    Some(Utc::now() - chrono::Duration::seconds(1)),
                    None,
                )
                .await
                .unwrap(),
            ThreadActivationMutation::Updated(_)
        ));
        let startup = tokio::spawn(async move { recovering.recover_thread_activations().await });
        let queued = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let current = store.get_thread_activation(&row.id).await.unwrap().unwrap();
                if current.status == ThreadActivationStatus::Queued {
                    break current;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("startup did not requeue expired work");
        let ThreadActivationMutation::Updated(owner) = store
            .update_thread_activation(
                &row.id,
                queued.revision,
                ThreadActivationStatus::Running,
                Some(&peer.runtime_claimant_id),
                Some(Utc::now() + chrono::Duration::minutes(1)),
                None,
            )
            .await
            .unwrap()
        else {
            panic!("peer lost the queued claim");
        };
        peer.arm_activation_lease(&owner).await.unwrap();
        drop(blocked);
        startup.await.unwrap().unwrap();
        let timer = store
            .get_runtime_timer(&activation_lease_timer_id(&row.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(timer.generation, owner.revision);
        assert_eq!(timer.status, RuntimeTimerStatus::Pending);
    }

    #[tokio::test]
    async fn live_lease_retry_dispatches_once_after_handoff_repair() {
        assert_lease_retry_after_handoff_repair(false).await;
    }

    #[tokio::test]
    async fn startup_lease_retry_preserves_recovery_after_handoff_repair() {
        assert_lease_retry_after_handoff_repair(true).await;
    }

    async fn assert_lease_retry_after_handoff_repair(startup: bool) {
        let (_dir, store, _, row) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
        let recovery = worker(&store, store.clone());
        let ThreadActivationMutation::Updated(running) = store
            .update_thread_activation(
                &row.id,
                row.revision,
                ThreadActivationStatus::Running,
                Some("exited"),
                Some(Utc::now() - chrono::Duration::seconds(1)),
                None,
            )
            .await
            .unwrap()
        else {
            panic!("expected an expired lease");
        };
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        recovery.bus.subscribe(
            "*".into(),
            Arc::new(move |event| {
                if event.id == "group-trigger" {
                    sent.send(event).unwrap();
                }
                Box::pin(async { Ok(()) })
            }),
        );
        let timer_id = activation_lease_timer_id(&row.id);
        let wait_for_timer = async |status| {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let timer = store.get_runtime_timer(&timer_id).await.unwrap().unwrap();
                    if timer.status == status
                        && (status == RuntimeTimerStatus::Fired || timer.last_error.is_some())
                    {
                        break timer;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        };
        sqlx::query("UPDATE threads SET executor_kind='plan_infer' WHERE id='group-owner'")
            .execute(store.pool())
            .await
            .unwrap();
        let error = if startup {
            recovery
                .recover_thread_activations()
                .await
                .unwrap_err()
                .to_string()
        } else {
            recovery.arm_activation_lease(&running).await.unwrap();
            wait_for_timer(RuntimeTimerStatus::Pending)
                .await
                .last_error
                .unwrap()
        };
        assert!(
            error.contains("missing its parent Plan identity"),
            "{error}"
        );
        assert!(received.try_recv().is_err());
        sqlx::query("UPDATE threads SET executor_kind='self' WHERE id='group-owner'")
            .execute(store.pool())
            .await
            .unwrap();
        if startup {
            recovery.recover_thread_activations().await.unwrap();
        } else {
            wait_for_timer(RuntimeTimerStatus::Fired).await;
        }
        recovery.refill_activation_admission_queue().await.unwrap();
        let trigger = received
            .try_recv()
            .expect("expired activation stranded after retry");
        assert_eq!(
            trigger.payload.get("runtime_recovery_activation_id"),
            Some(&json!(row.id))
        );
        assert_eq!(
            trigger.payload.get("runtime_force_evaluation"),
            Some(&json!(true))
        );
        assert!(received.try_recv().is_err());
    }

    #[tokio::test]
    async fn refill_preserves_recovery_for_a_previously_running_activation() {
        let (_dir, store, _, row) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
        let recovery = worker(&store, store.clone());
        let ThreadActivationMutation::Updated(running) = store
            .update_thread_activation(
                &row.id,
                row.revision,
                ThreadActivationStatus::Running,
                Some("exited"),
                Some(Utc::now() - chrono::Duration::seconds(1)),
                Some(12),
            )
            .await
            .unwrap()
        else {
            panic!("expired claim")
        };
        // The admission window was full when recovery requeued this row.
        // The next refill sees only the durable row, not the redispatch flags.
        let ThreadActivationMutation::Updated(queued) = store
            .update_thread_activation(
                &row.id,
                running.revision,
                ThreadActivationStatus::Queued,
                None,
                None,
                None,
            )
            .await
            .unwrap()
        else {
            panic!("requeue")
        };
        assert_eq!(queued.context_snapshot_version, Some(12));
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        recovery.bus.subscribe(
            "*".into(),
            Arc::new(move |event| {
                if event.id == "group-trigger" {
                    sent.send(event).unwrap();
                }
                Box::pin(async { Ok(()) })
            }),
        );
        assert_eq!(
            recovery.refill_activation_admission_queue().await.unwrap(),
            1
        );
        let trigger = received.try_recv().unwrap();
        assert_eq!(
            trigger.payload.get("runtime_recovery_activation_id"),
            Some(&json!(row.id))
        );
        assert_eq!(
            trigger.payload.get("runtime_force_evaluation"),
            Some(&json!(true))
        );
        assert_eq!(
            recovery.refill_activation_admission_queue().await.unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn refill_retries_after_an_approval_read_fails() {
        // SQLite rewrites the candidate view to the temporary table name.
        // Only the subsequent exact checkpoint read loses its source.
        assert_refill_retries(
            "ALTER TABLE activation_approval_infer_waits RENAME TO hidden_infer_waits",
            "activation_approval_infer_waits",
            "ALTER TABLE hidden_infer_waits RENAME TO activation_approval_infer_waits",
        )
        .await;
    }

    #[tokio::test]
    async fn refill_retries_after_the_durable_handoff_route_is_repaired() {
        assert_refill_retries(
            "UPDATE threads SET executor_kind='plan_infer' WHERE id='group-owner'",
            "missing its parent Plan identity",
            "UPDATE threads SET executor_kind='self' WHERE id='group-owner'",
        )
        .await;
    }

    async fn assert_refill_retries(fault: &str, expected: &str, repair: &str) {
        let (_dir, store, _, row) = group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
        let recovery = worker(&store, store.clone());
        let dispatched = Arc::new(AtomicUsize::new(0));
        recovery.bus.subscribe("*".into(), {
            let dispatched = dispatched.clone();
            Arc::new(move |event| {
                if event.id == "group-trigger" {
                    dispatched.fetch_add(1, Ordering::SeqCst);
                }
                Box::pin(async { Ok(()) })
            })
        });
        sqlx::query(fault).execute(store.pool()).await.unwrap();
        let error = recovery
            .refill_activation_admission_queue()
            .await
            .unwrap_err();
        assert!(error.to_string().contains(expected), "{error}");
        sqlx::query(repair).execute(store.pool()).await.unwrap();
        assert_eq!(dispatched.load(Ordering::SeqCst), 0);
        assert_eq!(
            recovery.refill_activation_admission_queue().await.unwrap(),
            1,
            "a failed refill stranded {} in the local window",
            row.id
        );
        assert_eq!(
            recovery.refill_activation_admission_queue().await.unwrap(),
            0
        );
        assert_eq!(dispatched.load(Ordering::SeqCst), 1);
    }
}
