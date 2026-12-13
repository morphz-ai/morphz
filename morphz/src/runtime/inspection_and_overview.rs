use super::*;

impl MorphzRuntime {
    /// Lists the persisted operator dispositions for a Context. Attention
    /// cases themselves stay derived from authoritative scheduler state, so a
    /// repaired source disappears automatically without mutating any persisted Event.
    pub async fn attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> Result<Vec<AttentionAcknowledgement>, RuntimeError> {
        if self.inner.store.get_context(context_id).await?.is_none() {
            return Err(format!("Context '{context_id}' does not exist").into());
        }
        self.inner
            .store
            .list_attention_acknowledgements_bounded(context_id, 500)
            .await
    }

    /// Reads a bounded acknowledgement page. Once the caller has an Event
    /// sequence cursor, only projection rows advanced after that cursor are
    /// returned; this keeps Dashboard polling independent of Context age.
    pub async fn attention_acknowledgements_page(
        &self,
        context_id: &str,
        after_sequence: Option<u64>,
        limit: usize,
    ) -> Result<AttentionAcknowledgementsPage, RuntimeError> {
        if self.inner.store.get_context(context_id).await?.is_none() {
            return Err(format!("Context '{context_id}' does not exist").into());
        }
        let limit = limit.clamp(1, 500);
        let mut acknowledgements = if let Some(sequence) = after_sequence {
            self.inner
                .store
                .list_attention_acknowledgements_after(context_id, sequence, limit + 1)
                .await?
        } else {
            self.inner
                .store
                .list_attention_acknowledgements_bounded(context_id, limit + 1)
                .await?
        };
        let has_more = acknowledgements.len() > limit;
        acknowledgements.truncate(limit);
        let latest_sequence = acknowledgements
            .iter()
            .map(|record| record.event_sequence)
            .max()
            .unwrap_or_else(|| after_sequence.unwrap_or(0));
        Ok(AttentionAcknowledgementsPage {
            acknowledgements,
            latest_sequence,
            has_more,
        })
    }

    /// Acknowledges one exact attention fingerprint without altering the
    /// Thread, Job, Approval or Delivery that produced it. This is an audited
    /// operator decision, not a repair and not deletion of failure evidence.
    pub async fn acknowledge_attention(
        &self,
        context_id: &str,
        command: AcknowledgeAttentionCommand,
    ) -> Result<AttentionAcknowledgement, RuntimeError> {
        if self.inner.store.get_context(context_id).await?.is_none() {
            return Err(format!("Context '{context_id}' does not exist").into());
        }
        let key = command.key.trim();
        let source_kind = command.source_kind.trim();
        let source_id = command.source_id.trim();
        if key.is_empty() || source_kind.is_empty() || source_id.is_empty() {
            return Err(
                "attention acknowledgement requires non-empty key, source_kind, and source_id"
                    .into(),
            );
        }
        if key.len() > 512 || source_kind.len() > 80 || source_id.len() > 256 {
            return Err("attention acknowledgement identifier exceeds the allowed length".into());
        }
        let acknowledged_at = chrono::Utc::now();
        let event_id = format!(
            "attention_ack_{}_{}",
            acknowledged_at.timestamp_nanos_opt().unwrap_or(0),
            RUNTIME_ID_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let rationale = command
            .rationale
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let record = AttentionAcknowledgement {
            event_id: event_id.clone(),
            event_sequence: 0,
            context_id: context_id.to_string(),
            key: key.to_string(),
            source_kind: source_kind.to_string(),
            source_id: source_id.to_string(),
            source_revision: command.source_revision,
            acknowledged_by: self.identity().principal_id.clone(),
            rationale,
            acknowledged_at,
        };
        let mut event = Event::new(
            event_id,
            "Runtime-Attention".to_string(),
            crate::event::TYPE_PROPOSAL.to_string(),
            "runtime/attention_acknowledged".to_string(),
            vec![
                ("context_id".to_string(), json!(record.context_id)),
                ("key".to_string(), json!(record.key)),
                ("source_kind".to_string(), json!(record.source_kind)),
                ("source_id".to_string(), json!(record.source_id)),
                ("source_revision".to_string(), json!(record.source_revision)),
                ("acknowledged_by".to_string(), json!(record.acknowledged_by)),
                ("rationale".to_string(), json!(record.rationale)),
            ]
            .into_iter()
            .collect(),
        );
        event.timestamp = acknowledged_at;
        self.publish(event).await?;
        self.inner
            .store
            .get_attention_acknowledgement(context_id, key)
            .await?
            .ok_or_else(|| {
                format!(
                    "attention acknowledgement Event '{}' was committed, but its projection has not converged",
                    record.event_id
                )
                .into()
            })
    }

    /// Returns one bounded Runtime-wide command-board projection.
    ///
    /// The storage reads are deliberately bulk queries. Product surfaces must
    /// not turn a Context or Session card into a separate database round trip,
    /// nor reconstruct scheduler state from immutable Events.
    pub async fn runtime_overview(
        &self,
        query: RuntimeOverviewQuery,
    ) -> Result<RuntimeOverview, RuntimeError> {
        const DEFAULT_CONTEXT_LIMIT: usize = 40;
        const MAX_CONTEXT_LIMIT: usize = 100;
        const DEFAULT_SESSIONS_PER_CONTEXT: usize = 6;
        const MAX_SESSIONS_PER_CONTEXT: usize = 200;
        const MAX_ACTIVITY_ROWS: usize = 4_000;

        let context_limit = query
            .context_limit
            .unwrap_or(DEFAULT_CONTEXT_LIMIT)
            .clamp(1, MAX_CONTEXT_LIMIT);
        let sessions_per_context = query
            .sessions_per_context
            .unwrap_or(DEFAULT_SESSIONS_PER_CONTEXT)
            .clamp(1, MAX_SESSIONS_PER_CONTEXT);
        // Fetch a wider, still bounded candidate window before applying the
        // product-facing card limit. Storage ranks attention and active work
        // ahead of mere recency; the Runtime then applies the same semantic
        // ordering after joining authoritative scheduler state.
        let session_candidate_limit = sessions_per_context.min((1000 / context_limit).max(1));
        let requested_context_rows = context_limit.saturating_add(1);
        let mut contexts = if let Some(context_id) = query.context_id.as_deref() {
            self.inner
                .store
                .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                    kind: crate::memory::RuntimeDirectoryKind::Contexts,
                    include_archived: query.include_archived,
                    ids: Some(vec![context_id.to_string()]),
                    limit: 1,
                    ..Default::default()
                })
                .await?
                .contexts
        } else {
            self.inner
                .store
                .list_recent_contexts(query.include_archived, requested_context_rows)
                .await?
        };
        let has_more_contexts = query.context_id.is_none() && contexts.len() > context_limit;
        if query.context_id.is_none() {
            contexts.truncate(context_limit);
        }
        if contexts.is_empty() {
            return Ok(RuntimeOverview {
                generated_at: chrono::Utc::now(),
                summary: RuntimeOverviewSummary::default(),
                contexts: Vec::new(),
                has_more_contexts,
            });
        }

        let context_ids = contexts
            .iter()
            .map(|context| context.id.clone())
            .collect::<Vec<_>>();
        let context_id_set = context_ids.iter().cloned().collect::<HashSet<_>>();
        let activity_limit = context_limit
            .saturating_mul(session_candidate_limit)
            .saturating_mul(4)
            .clamp(100, MAX_ACTIVITY_ROWS);

        let (
            sessions,
            session_counts,
            mind_heads,
            open_threads,
            active_activations,
            active_execution_jobs,
            objectives,
            delegations,
        ) = tokio::try_join!(
            self.inner.store.list_context_sessions_bounded(
                &context_ids,
                query.include_archived,
                session_candidate_limit,
            ),
            self.inner.store.count_context_sessions(&context_ids),
            self.inner.store.list_context_state_summaries(&context_ids),
            self.inner
                .store
                .list_open_threads_for_contexts(&context_ids, activity_limit),
            self.inner
                .store
                .list_active_thread_activations_for_contexts(&context_ids, activity_limit),
            self.inner
                .store
                .list_active_execution_jobs_for_contexts(&context_ids, activity_limit),
            self.inner
                .store
                .list_recoverable_objectives_for_contexts(&context_ids, activity_limit),
            self.inner.store.list_delegations(DelegationFilter {
                related_context_ids: context_ids.clone(),
                include_terminal: true,
                newest_first: true,
                limit: Some(activity_limit),
                ..Default::default()
            }),
        )?;

        let objective_question_edges = self
            .inner
            .store
            .list_active_objective_user_input_dependencies(
                &objectives
                    .iter()
                    .map(|objective| objective.id.clone())
                    .collect::<Vec<_>>(),
            )
            .await?;
        let accepted_question_objectives = objective_question_edges
            .iter()
            .filter(|edge| {
                edge.metadata
                    .get("source")
                    .and_then(serde_json::Value::as_str)
                    == Some(crate::user_input::TOOL_NAME)
                    && edge
                        .metadata
                        .get("request_event_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(edge.dependency_id.as_str())
                    && edge
                        .metadata
                        .get("accepted_answer_event_id")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|id| !id.is_empty())
            })
            .map(|edge| edge.owner_id.clone())
            .collect::<HashSet<_>>();
        let question_edges = self
            .inner
            .store
            .list_pending_user_input_dependencies(
                &open_threads
                    .iter()
                    .map(|thread| thread.id.clone())
                    .collect::<Vec<_>>(),
            )
            .await?;
        let question_threads = open_threads
            .iter()
            .filter(|thread| {
                question_edges.iter().any(|edge| {
                    edge.owner_id == thread.id
                        && edge.owner_generation == thread.generation
                        && edge
                            .metadata
                            .get("source")
                            .and_then(serde_json::Value::as_str)
                            == Some(crate::user_input::TOOL_NAME)
                        && user_input::question_reply_allowed(
                            thread,
                            &edge.metadata,
                            &edge.dependency_id,
                            &objective_question_edges,
                        )
                })
            })
            .map(|thread| thread.id.clone())
            .collect::<HashSet<_>>();
        let displayed_session_ids = sessions
            .iter()
            .map(|session| session.id.clone())
            .collect::<Vec<_>>();
        let principal_bindings = self
            .inner
            .store
            .list_session_principal_bindings_bounded(&displayed_session_ids)
            .await?;

        let counts_by_context = session_counts
            .into_iter()
            .map(|count| (count.context_id.clone(), count))
            .collect::<HashMap<_, _>>();
        let heads_by_context = mind_heads
            .into_iter()
            .map(|head| (head.context_id.clone(), head))
            .collect::<HashMap<String, ContextStateSummary>>();
        let bindings_by_session = runtime_overview_principals_by_session(principal_bindings);
        let principal_counts = self
            .inner
            .store
            .count_session_principals(&displayed_session_ids)
            .await?
            .into_iter()
            .collect::<HashMap<_, _>>();

        let mut threads_by_session: HashMap<String, Vec<ThreadRecord>> = HashMap::new();
        let mut thread_by_root = HashMap::new();
        let mut open_thread_count_by_context: HashMap<String, usize> = HashMap::new();
        for thread in open_threads
            .into_iter()
            .filter(|thread| context_id_set.contains(&thread.context_id))
        {
            *open_thread_count_by_context
                .entry(thread.context_id.clone())
                .or_default() += 1;
            thread_by_root.insert(thread.root_turn_id.clone(), thread.clone());
            threads_by_session
                .entry(thread.session_id.clone())
                .or_default()
                .push(thread);
        }
        for threads in threads_by_session.values_mut() {
            threads.sort_by(|left, right| {
                right
                    .updated_at
                    .cmp(&left.updated_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
        }

        let mut activations_by_session: HashMap<String, Vec<ThreadActivationRecord>> =
            HashMap::new();
        let mut running_activation_count_by_context: HashMap<String, usize> = HashMap::new();
        for activation in active_activations
            .into_iter()
            .filter(|activation| context_id_set.contains(&activation.context_id))
        {
            if activation.status == ThreadActivationStatus::Running {
                *running_activation_count_by_context
                    .entry(activation.context_id.clone())
                    .or_default() += 1;
            }
            activations_by_session
                .entry(activation.session_id.clone())
                .or_default()
                .push(activation);
        }

        let mut attention_sessions_by_context: HashMap<String, HashSet<String>> = HashMap::new();
        let mut execution_jobs_by_session: HashMap<String, Vec<ExecutionJobMonitorRecord>> =
            HashMap::new();
        let mut execution_job_count_by_context: HashMap<String, usize> = HashMap::new();
        for job in active_execution_jobs
            .into_iter()
            .filter(|job| context_id_set.contains(&job.context_id))
        {
            *execution_job_count_by_context
                .entry(job.context_id.clone())
                .or_default() += 1;
            if job.status == ExecutionJobStatus::WaitingApproval {
                attention_sessions_by_context
                    .entry(job.context_id.clone())
                    .or_default()
                    .insert(job.session_id.clone());
            }
            execution_jobs_by_session
                .entry(job.session_id.clone())
                .or_default()
                .push(job);
        }
        for jobs in execution_jobs_by_session.values_mut() {
            jobs.sort_by(|left, right| {
                right
                    .updated_at
                    .cmp(&left.updated_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
        }

        let mut objectives_by_session: HashMap<String, Vec<ObjectiveRecord>> = HashMap::new();
        let mut objectives_by_context: HashMap<String, usize> = HashMap::new();
        for objective in objectives
            .into_iter()
            .filter(|objective| context_id_set.contains(&objective.context_id))
        {
            *objectives_by_context
                .entry(objective.context_id.clone())
                .or_default() += 1;
            if objective.status == ObjectiveStatus::Blocked
                || matches!(
                    objective.wait_condition.as_ref(),
                    Some(ObjectiveWaitCondition::Permission { .. })
                )
                || (matches!(
                    objective.wait_condition.as_ref(),
                    Some(ObjectiveWaitCondition::UserInput { .. })
                ) && !accepted_question_objectives.contains(&objective.id))
            {
                let attention_sessions = attention_sessions_by_context
                    .entry(objective.context_id.clone())
                    .or_default();
                attention_sessions.insert(objective.coordinator_session_id.clone());
                attention_sessions.insert(objective.delivery_session_id.clone());
            }
            objectives_by_session
                .entry(objective.coordinator_session_id.clone())
                .or_default()
                .push(objective.clone());
            if objective.delivery_session_id != objective.coordinator_session_id {
                objectives_by_session
                    .entry(objective.delivery_session_id.clone())
                    .or_default()
                    .push(objective);
            }
        }
        for objectives in objectives_by_session.values_mut() {
            objectives.sort_by(|left, right| {
                right
                    .updated_at
                    .cmp(&left.updated_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
        }
        for threads in threads_by_session.values() {
            for thread in threads
                .iter()
                .filter(|thread| question_threads.contains(&thread.id))
            {
                attention_sessions_by_context
                    .entry(thread.context_id.clone())
                    .or_default()
                    .insert(thread.session_id.clone());
            }
        }

        let delegation_by_child_context = delegations
            .into_iter()
            .filter(|delegation| context_id_set.contains(&delegation.child_context_id))
            .fold(HashMap::new(), |mut map, delegation| {
                map.entry(delegation.child_context_id.clone())
                    .or_insert(delegation);
                map
            });
        let mut sessions_by_context: HashMap<String, Vec<SessionRecord>> = HashMap::new();
        for session in sessions {
            sessions_by_context
                .entry(session.context_id.clone())
                .or_default()
                .push(session);
        }

        let mut projected_contexts = Vec::with_capacity(contexts.len());
        let mut overview_intents = HashMap::new();
        let mut roots_by_context = HashMap::<String, Vec<String>>::new();
        for (root, thread) in &thread_by_root {
            roots_by_context
                .entry(thread.context_id.clone())
                .or_default()
                .push(root.clone());
        }
        for (context, roots) in roots_by_context {
            for ids in roots.chunks(200) {
                for (root, intent) in self.inner.store.event_input_previews(&context, ids).await? {
                    if let Some(thread) = thread_by_root.get(&root) {
                        overview_intents.insert(thread.id.clone(), intent);
                    }
                }
            }
        }
        for context in contexts {
            let count = counts_by_context.get(&context.id);
            let mut projected_sessions = sessions_by_context
                .remove(&context.id)
                .unwrap_or_default()
                .into_iter()
                .map(|session| {
                    let threads = threads_by_session
                        .get(&session.id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let activations = activations_by_session
                        .get(&session.id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let objectives = objectives_by_session
                        .get(&session.id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let execution_jobs = execution_jobs_by_session
                        .get(&session.id)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let principal_ids = bindings_by_session
                        .get(&session.id)
                        .cloned()
                        .unwrap_or_default();
                    let principal_count = principal_counts
                        .get(&session.id)
                        .copied()
                        .unwrap_or_default();
                    let mut projected = runtime_overview_session(
                        session,
                        principal_ids,
                        threads,
                        activations,
                        execution_jobs,
                        objectives,
                        &thread_by_root,
                    );
                    projected.principal_count = principal_count;
                    for thread in &mut projected.threads {
                        if question_threads.contains(&thread.id)
                            && !matches!(
                                thread.state,
                                RuntimeSessionState::Running | RuntimeSessionState::NeedsAttention
                            )
                        {
                            thread.phase = ThreadPhase::Waiting;
                            thread.state = RuntimeSessionState::WaitingUser;
                        }
                        thread.intent = overview_intents.get(&thread.id).cloned().or_else(|| {
                            objectives
                                .iter()
                                .find(|objective| {
                                    thread.supervision.origin_evaluation_id.is_none()
                                        && Some(&objective.id) == thread.objective_id.as_ref()
                                })
                                .map(|objective| objective.stated_objective.clone())
                        });
                    }
                    if let Some(current) = projected.current_thread.as_mut() {
                        current.intent = projected
                            .threads
                            .iter()
                            .find(|thread| thread.id == current.id)
                            .and_then(|thread| thread.intent.clone());
                    }
                    for objective in &mut projected.objectives {
                        if accepted_question_objectives.contains(&objective.id)
                            && matches!(
                                objective.wait_condition,
                                Some(ObjectiveWaitCondition::UserInput { .. })
                            )
                        {
                            objective.state = RuntimeSessionState::Waiting;
                        }
                    }
                    projected.state = runtime_overview_effective_session_state(
                        &projected.objectives,
                        &projected.threads,
                        &projected.execution_jobs,
                        projected.pending_dialogue_turns,
                    );
                    projected.attention_required = matches!(
                        projected.state,
                        RuntimeSessionState::NeedsAttention | RuntimeSessionState::WaitingUser
                    );
                    if projected
                        .threads
                        .iter()
                        .any(|thread| question_threads.contains(&thread.id))
                    {
                        projected.current_thread = projected
                            .threads
                            .iter()
                            .max_by_key(|thread| thread.state.priority())
                            .cloned();
                    }
                    projected
                })
                .collect::<Vec<_>>();
            projected_sessions.sort_by(|left, right| {
                right
                    .attention_required
                    .cmp(&left.attention_required)
                    .then_with(|| right.state.priority().cmp(&left.state.priority()))
                    .then_with(|| {
                        right
                            .session
                            .last_activity_at
                            .cmp(&left.session.last_activity_at)
                    })
                    .then_with(|| left.session.id.cmp(&right.session.id))
            });
            projected_sessions.truncate(sessions_per_context);

            // Context counters describe the complete bounded Runtime
            // projection, not only the Session cards currently displayed.
            let open_thread_count = open_thread_count_by_context
                .get(&context.id)
                .copied()
                .unwrap_or_default();
            let running_activation_count = running_activation_count_by_context
                .get(&context.id)
                .copied()
                .unwrap_or_default();
            let active_execution_job_count = execution_job_count_by_context
                .get(&context.id)
                .copied()
                .unwrap_or_default();
            let attention_count = attention_sessions_by_context
                .get(&context.id)
                .map(HashSet::len)
                .unwrap_or_default();
            let total_session_count = count
                .map(|count| count.total_sessions)
                .unwrap_or(projected_sessions.len() as u64);
            let active_session_count = count
                .map(|count| count.active_sessions)
                .unwrap_or(projected_sessions.len() as u64);
            let last_activity_at = count
                .and_then(|count| count.last_activity_at)
                .unwrap_or(context.updated_at)
                .max(context.updated_at);
            let delegation = delegation_by_child_context
                .get(&context.id)
                .map(|delegation| RuntimeOverviewDelegation {
                    id: delegation.id.clone(),
                    parent_context_id: delegation.parent_context_id.clone(),
                    parent_session_id: delegation.parent_session_id.clone(),
                    child_session_id: delegation.child_session_id.clone(),
                    task: delegation.task.clone(),
                    status: delegation.status.clone(),
                });
            projected_contexts.push(RuntimeOverviewContext {
                mind_revision: heads_by_context.get(&context.id).map(|head| head.revision),
                delegation,
                active_session_count,
                total_session_count,
                hidden_session_count: total_session_count
                    .saturating_sub(projected_sessions.len() as u64),
                objective_count: objectives_by_context.get(&context.id).copied().unwrap_or(0),
                open_thread_count,
                running_activation_count,
                active_execution_job_count,
                attention_count,
                last_activity_at,
                sessions: projected_sessions,
                context,
            });
        }
        projected_contexts.sort_by(|left, right| {
            right
                .attention_count
                .cmp(&left.attention_count)
                .then_with(|| {
                    right
                        .running_activation_count
                        .cmp(&left.running_activation_count)
                })
                .then_with(|| right.last_activity_at.cmp(&left.last_activity_at))
                .then_with(|| left.context.id.cmp(&right.context.id))
        });

        let summary = RuntimeOverviewSummary {
            contexts: projected_contexts.len(),
            active_sessions: projected_contexts
                .iter()
                .map(|context| context.active_session_count)
                .sum(),
            total_sessions: projected_contexts
                .iter()
                .map(|context| context.total_session_count)
                .sum(),
            objectives: projected_contexts
                .iter()
                .map(|context| context.objective_count)
                .sum(),
            open_threads: projected_contexts
                .iter()
                .map(|context| context.open_thread_count)
                .sum(),
            running_activations: projected_contexts
                .iter()
                .map(|context| context.running_activation_count)
                .sum(),
            active_execution_jobs: projected_contexts
                .iter()
                .map(|context| context.active_execution_job_count)
                .sum(),
            waiting: projected_contexts
                .iter()
                .flat_map(|context| &context.sessions)
                .filter(|session| {
                    matches!(
                        session.state,
                        RuntimeSessionState::Waiting | RuntimeSessionState::WaitingUser
                    )
                })
                .count(),
            queued: projected_contexts
                .iter()
                .flat_map(|context| &context.sessions)
                .filter(|session| session.state == RuntimeSessionState::Queued)
                .count(),
            paused: projected_contexts
                .iter()
                .flat_map(|context| &context.sessions)
                .filter(|session| session.state == RuntimeSessionState::Paused)
                .count(),
            attention_required: projected_contexts
                .iter()
                .map(|context| context.attention_count)
                .sum(),
        };
        Ok(RuntimeOverview {
            generated_at: chrono::Utc::now(),
            summary,
            contexts: projected_contexts,
            has_more_contexts,
        })
    }

    pub async fn context_overview(
        &self,
        context_id: &str,
        query: ContextOverviewQuery,
    ) -> Result<ContextOverview, RuntimeError> {
        let context = self
            .inner
            .store
            .read_runtime_directory_page(crate::memory::RuntimeDirectoryQuery {
                kind: crate::memory::RuntimeDirectoryKind::Contexts,
                ids: Some(vec![context_id.to_string()]),
                include_archived: true,
                limit: 1,
                ..Default::default()
            })
            .await?
            .contexts
            .into_iter()
            .next()
            .ok_or_else(|| format!("Context '{context_id}' does not exist"))?;
        let agent = self.inner.store.get_agent(&context.agent_id).await?;
        let objective_status_counts = self
            .inner
            .store
            .count_context_objectives_by_status(context_id)
            .await?;
        let scheduler_summary = if query.include_scheduler_summary.unwrap_or(true) {
            self.scheduler_snapshot(
                context_id,
                SchedulerQuery {
                    include_job_details: false,
                    include_terminal: false,
                    limit: 100,
                    ..Default::default()
                },
            )
            .await?
            .summary
        } else {
            SchedulerSummary::default()
        };

        let view = if let Some(session_id) = query.active_session_id.as_deref() {
            let session = self
                .inner
                .store
                .get_session(session_id)
                .await?
                .ok_or_else(|| format!("Session '{session_id}' does not exist"))?;
            if session.context_id != context_id {
                return Err(format!(
                    "Session '{session_id}' does not belong to Context '{context_id}'"
                )
                .into());
            }
            Some(
                self.inner
                    .orchestrator
                    .get_context_projection(context_id, session_id)
                    .await?,
            )
        } else {
            None
        };

        let (
            active_session_id,
            sessions,
            working_set,
            mind_revision,
            active_frames,
            retiring_frames,
            retired_items,
            pressure,
            attribution,
        ) = if let Some(view) = view {
            let attribution =
                (view.attribution.total_weight_units > 0).then(|| view.attribution.clone());
            let retired = &view.state.retired;
            (
                Some(view.active_session_id),
                view.sessions,
                Some(view.session_working_set),
                view.state.version,
                view.state
                    .frames
                    .iter()
                    .filter(|frame| !retired.contains(&frame.id))
                    .count(),
                view.state.retiring.len(),
                retired.len(),
                Some(view.pressure),
                attribution,
            )
        } else {
            (
                None,
                Vec::new(),
                None,
                self.mind_version(context_id).await?,
                0,
                0,
                0,
                None,
                None,
            )
        };

        Ok(ContextOverview {
            context,
            agent,
            generated_at: chrono::Utc::now(),
            active_session_id,
            sessions,
            working_set,
            mind_revision,
            active_frames,
            retiring_frames,
            retired_items,
            pressure,
            attribution,
            objective_status_counts,
            scheduler: scheduler_summary,
        })
    }

    /// Whole-thread cache totals are independent of the paged usage ledger.
    pub async fn thread_cache_usage(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> Result<crate::memory::thread_cache::ThreadCacheUsage, RuntimeError> {
        self.inner
            .store
            .get_thread_cache_usage(context_id, thread_id)
            .await
    }

    /// Query exact Provider-returned usage facts. Component attribution and
    /// Context pressure are intentionally absent from this accounting API.
    pub async fn model_usage(
        &self,
        context_id: &str,
        query: ModelUsageQuery,
    ) -> Result<ModelUsagePage, RuntimeError> {
        let limit = query.limit.unwrap_or(100).clamp(1, 1_000);
        let events = self
            .inner
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                session_id: query.session_id,
                before_sequence: query.before_sequence,
                topic: Some("runtime/model_usage".to_string()),
                latest_k: Some(limit),
                ..Default::default()
            })
            .await?;
        let mut records = events
            .into_iter()
            .filter_map(model_usage_record_from_event)
            .collect::<Vec<_>>();
        records.reverse();
        let mut totals = ModelUsageTotals::default();
        let mut cost_totals = BTreeMap::<(String, String), (f64, u64)>::new();
        for record in &mut records {
            record.price(&self.inner.config.usage_pricing);
            totals.attempts = totals.attempts.saturating_add(1);
            totals.input_tokens = totals
                .input_tokens
                .saturating_add(record.usage.input_tokens.unwrap_or(0));
            totals.uncached_input_tokens = totals
                .uncached_input_tokens
                .saturating_add(record.usage.uncached_input_tokens.unwrap_or(0));
            totals.cached_input_tokens = totals
                .cached_input_tokens
                .saturating_add(record.usage.cached_input_tokens.unwrap_or(0));
            totals.cache_write_input_tokens = totals
                .cache_write_input_tokens
                .saturating_add(record.usage.cache_write_input_tokens.unwrap_or(0));
            totals.output_tokens = totals
                .output_tokens
                .saturating_add(record.usage.output_tokens.unwrap_or(0));
            totals.reasoning_tokens = totals
                .reasoning_tokens
                .saturating_add(record.usage.reasoning_tokens.unwrap_or(0));
            totals.total_tokens = totals
                .total_tokens
                .saturating_add(record.usage.total_tokens.unwrap_or(0));
            if let Some(cost) = record.cost.as_ref() {
                let total = cost_totals
                    .entry((cost.currency.clone(), cost.pricing_version.clone()))
                    .or_insert((0.0, 0));
                total.0 += cost.amount;
                total.1 = total.1.saturating_add(1);
            }
        }
        let next_before_sequence = (records.len() == limit)
            .then(|| records.last().and_then(|record| record.sequence))
            .flatten();
        Ok(ModelUsagePage {
            records,
            totals,
            cost_totals: cost_totals
                .into_iter()
                .map(|((currency, pricing_version), (amount, priced_attempts))| {
                    ModelUsageCostTotal {
                        amount,
                        currency,
                        pricing_version,
                        priced_attempts,
                    }
                })
                .collect(),
            next_before_sequence,
        })
    }
}

pub(in crate::runtime) fn new_runtime_instance_id() -> String {
    static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(0);
    let instance = NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed);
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
    format!("{}:{nonce}:{instance}", std::process::id())
}

pub(in crate::runtime) fn runtime_overview_principals_by_session(
    bindings: Vec<SessionPrincipalBinding>,
) -> HashMap<String, Vec<String>> {
    let mut by_session: HashMap<String, Vec<String>> = HashMap::new();
    for binding in bindings
        .into_iter()
        .filter(|binding| binding.unbound_at.is_none())
    {
        by_session
            .entry(binding.session_id)
            .or_default()
            .push(binding.principal_id);
    }
    for principal_ids in by_session.values_mut() {
        principal_ids.sort();
        principal_ids.dedup();
    }
    by_session
}

pub(in crate::runtime) fn runtime_overview_session(
    session: SessionRecord,
    principal_ids: Vec<String>,
    threads: &[ThreadRecord],
    activations: &[ThreadActivationRecord],
    execution_jobs: &[ExecutionJobMonitorRecord],
    objectives: &[ObjectiveRecord],
    thread_by_root: &HashMap<String, ThreadRecord>,
) -> RuntimeOverviewSession {
    let running_activation_count = activations
        .iter()
        .filter(|activation| activation.status == ThreadActivationStatus::Running)
        .count();
    let pending_dialogue_turns = activations
        .iter()
        .filter(|activation| activation.status == ThreadActivationStatus::Queued)
        .filter(|activation| {
            thread_by_root
                .get(&activation.root_turn_id)
                .is_some_and(|thread| thread.kind == ThreadKind::DialogueTurn)
        })
        .count();
    let projected_objectives = objectives
        .iter()
        .map(|objective| RuntimeOverviewObjective {
            id: objective.id.clone(),
            coordinator_session_id: objective.coordinator_session_id.clone(),
            delivery_session_id: objective.delivery_session_id.clone(),
            stated_objective: objective.stated_objective.clone(),
            status: objective.status,
            state: runtime_overview_objective_state(objective),
            status_reason: objective.status_reason.clone(),
            wait_condition: objective.wait_condition.clone(),
            revision: objective.revision,
            updated_at: objective.updated_at,
        })
        .collect::<Vec<_>>();
    let projected_execution_jobs = execution_jobs
        .iter()
        .map(|job| RuntimeOverviewExecutionJob {
            id: job.id.clone(),
            activation_id: job.activation_id.clone(),
            thread_id: job.thread_id.clone(),
            status: job.status,
            tool_name: job.tool_name.clone(),
            target_id: job.target_id.clone(),
            progress_ref: job.progress_ref.clone(),
            error: job.error.clone(),
            updated_at: job.updated_at,
            checkpoint_generation: job.checkpoint_generation,
            checkpoint_due_at: job.checkpoint_due_at,
        })
        .collect::<Vec<_>>();
    let projected_threads = threads
        .iter()
        .map(|thread| {
            let thread_activations = activations
                .iter()
                .filter(|activation| activation.root_turn_id == thread.root_turn_id)
                .collect::<Vec<_>>();
            let thread_job_records = execution_jobs
                .iter()
                .filter(|job| job.thread_id == thread.id)
                .collect::<Vec<_>>();
            let thread_jobs = projected_execution_jobs
                .iter()
                .filter(|job| job.thread_id == thread.id)
                .collect::<Vec<_>>();
            let activation_statuses = thread_activations
                .iter()
                .map(|activation| activation.status)
                .collect::<Vec<_>>();
            let phase = if activation_statuses.contains(&ThreadActivationStatus::Running) {
                ThreadPhase::Running
            } else if activation_statuses.contains(&ThreadActivationStatus::Queued) {
                ThreadPhase::Runnable
            } else if thread.control_state == ThreadControlState::Paused {
                ThreadPhase::Waiting
            } else {
                ThreadPhase::Idle
            };
            RuntimeOverviewThread {
                intent: None,
                id: thread.id.clone(),
                revision: thread.revision,
                generation: thread.generation,
                kind: thread.kind,
                lifecycle: thread.lifecycle,
                phase,
                state: runtime_overview_thread_state(
                    thread,
                    &thread_activations,
                    &thread_job_records,
                ),
                control_state: thread.control_state,
                supervision: thread.supervision.clone(),
                objective_id: (thread.supervision.supervisor_kind
                    == ThreadSupervisorKind::Objective)
                    .then(|| thread.supervision.supervisor_id.clone())
                    .flatten(),
                target_id: thread.target_id.clone(),
                activations: thread_activations
                    .into_iter()
                    .map(|activation| RuntimeOverviewActivation {
                        id: activation.id.clone(),
                        status: activation.status,
                        trigger_kind: activation.trigger_kind.clone(),
                        parent_activation_id: activation.parent_activation_id.clone(),
                        updated_at: activation.updated_at,
                    })
                    .collect(),
                execution_jobs: thread_jobs.into_iter().cloned().collect(),
                updated_at: thread.updated_at,
            }
        })
        .collect::<Vec<_>>();
    let current_objective = projected_objectives.first().cloned();
    let current_thread = projected_threads.first().cloned();

    let state = runtime_overview_effective_session_state(
        &projected_objectives,
        &projected_threads,
        &projected_execution_jobs,
        pending_dialogue_turns,
    );
    let attention_required = matches!(
        state,
        RuntimeSessionState::NeedsAttention | RuntimeSessionState::WaitingUser
    );

    RuntimeOverviewSession {
        session,
        principal_count: principal_ids.len(),
        principal_ids,
        state,
        attention_required,
        pending_dialogue_turns,
        open_thread_count: threads.len(),
        running_activation_count,
        active_execution_job_count: execution_jobs.len(),
        objectives: projected_objectives,
        threads: projected_threads,
        execution_jobs: projected_execution_jobs,
        current_thread,
        current_objective,
    }
}

pub(in crate::runtime) fn runtime_overview_effective_session_state(
    objectives: &[RuntimeOverviewObjective],
    threads: &[RuntimeOverviewThread],
    execution_jobs: &[RuntimeOverviewExecutionJob],
    pending_dialogue_turns: usize,
) -> RuntimeSessionState {
    objectives
        .iter()
        .map(|objective| objective.state)
        .chain(threads.iter().map(|thread| thread.state))
        .chain(
            execution_jobs
                .iter()
                .map(|job| runtime_overview_execution_job_state(job.status)),
        )
        .chain((pending_dialogue_turns > 0).then_some(RuntimeSessionState::Queued))
        .max_by_key(|state| state.priority())
        .unwrap_or(RuntimeSessionState::Idle)
}

pub(in crate::runtime) fn runtime_overview_execution_job_state(
    status: ExecutionJobStatus,
) -> RuntimeSessionState {
    match status {
        ExecutionJobStatus::WaitingApproval => RuntimeSessionState::WaitingUser,
        ExecutionJobStatus::Running => RuntimeSessionState::Running,
        ExecutionJobStatus::Queued => RuntimeSessionState::Queued,
        // The overview only receives active Jobs. Keep this exhaustive mapping
        // defensive so an inconsistent Store row cannot manufacture activity.
        ExecutionJobStatus::Succeeded
        | ExecutionJobStatus::Failed
        | ExecutionJobStatus::Cancelled
        | ExecutionJobStatus::Lost => RuntimeSessionState::Idle,
    }
}

pub(in crate::runtime) fn runtime_overview_objective_state(
    objective: &ObjectiveRecord,
) -> RuntimeSessionState {
    if objective.status == ObjectiveStatus::Blocked {
        RuntimeSessionState::NeedsAttention
    } else if matches!(
        objective.wait_condition,
        Some(ObjectiveWaitCondition::UserInput { .. })
            | Some(ObjectiveWaitCondition::Permission { .. })
    ) {
        RuntimeSessionState::WaitingUser
    } else if objective.status == ObjectiveStatus::Paused {
        RuntimeSessionState::Paused
    } else if objective.wait_condition.is_some() {
        RuntimeSessionState::Waiting
    } else if objective.active_evaluation_id.is_some() || objective.completion_intent.is_some() {
        RuntimeSessionState::Running
    } else {
        RuntimeSessionState::Queued
    }
}

pub(in crate::runtime) fn runtime_overview_thread_state(
    thread: &ThreadRecord,
    activations: &[&ThreadActivationRecord],
    execution_jobs: &[&ExecutionJobMonitorRecord],
) -> RuntimeSessionState {
    if execution_jobs
        .iter()
        .any(|job| job.status == ExecutionJobStatus::WaitingApproval)
    {
        RuntimeSessionState::WaitingUser
    } else if activations
        .iter()
        .any(|activation| activation.status == ThreadActivationStatus::Running)
        || execution_jobs
            .iter()
            .any(|job| job.status == ExecutionJobStatus::Running)
    {
        RuntimeSessionState::Running
    } else if activations
        .iter()
        .any(|activation| activation.status == ThreadActivationStatus::Queued)
        || execution_jobs
            .iter()
            .any(|job| job.status == ExecutionJobStatus::Queued)
    {
        RuntimeSessionState::Queued
    } else if thread.control_state == ThreadControlState::Paused {
        RuntimeSessionState::Paused
    } else {
        RuntimeSessionState::Waiting
    }
}

pub(in crate::runtime) fn event_matches_causal_scope(
    event: &Event,
    query: &EventHistoryQuery,
) -> bool {
    fn payload_string<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
        event
            .payload
            .get(key)
            .and_then(|value| value.as_str())
            .or_else(|| {
                event
                    .payload
                    .get("route")
                    .and_then(|value| value.as_object())
                    .and_then(|route| route.get(key))
                    .and_then(|value| value.as_str())
            })
    }

    query
        .principal_id
        .as_deref()
        .is_none_or(|expected| payload_string(event, "principal_id") == Some(expected))
        && query
            .thread_id
            .as_deref()
            .is_none_or(|expected| payload_string(event, "thread_id") == Some(expected))
        && query
            .activation_id
            .as_deref()
            .is_none_or(|expected| payload_string(event, "activation_id") == Some(expected))
}
