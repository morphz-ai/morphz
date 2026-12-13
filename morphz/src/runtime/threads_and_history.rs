use super::*;

impl MorphzRuntime {
    /// Exact Session/root read for client-owned turn controls. Does not traverse
    /// another Session or expose the global scheduler projection.
    pub async fn session_thread_by_root(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::memory::ThreadRecord>, RuntimeError> {
        let thread = self.inner.store.get_thread_by_root(root_turn_id).await?;
        Ok(thread.filter(|thread| thread.session_id == session_id))
    }

    /// Original Thread cancellation and original input cancellation are not
    /// equivalent. Only the durable mailbox edge proves that interrupt carried
    /// this input into a different Thread's next batch.
    pub async fn session_input_handoff(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<serde_json::Value>, RuntimeError> {
        let Some(original) = self
            .session_thread_by_root(session_id, root_turn_id)
            .await?
        else {
            return Ok(None);
        };
        if original.kind != crate::memory::ThreadKind::DialogueTurn {
            return Ok(None);
        }
        let Some(signal) = self
            .inner
            .store
            .thread_signal_for_event(&original.context_id, root_turn_id)
            .await?
        else {
            return Err("Input Signal ownership is unavailable".into());
        };
        if signal.thread_id == original.id {
            return Ok(None);
        }
        let owner = self
            .inner
            .store
            .get_thread(&signal.thread_id)
            .await?
            .ok_or("Input destination Thread is unavailable")?;
        if owner.session_id != session_id
            || owner.context_id != original.context_id
            || owner.initiating_principal_id != original.initiating_principal_id
            || original.initiating_principal_id.is_none()
            || signal.principal_id != original.initiating_principal_id
            || owner.generation < signal.thread_generation
            || signal.event_id != root_turn_id
            || owner.root_turn_id == root_turn_id
            || signal.kind != "chat/user_message"
        {
            return Err("Input Signal ownership changed; read again".into());
        }
        Ok(Some(json!({
            "input_event_id": root_turn_id, "signal_id": signal.id,
            "context_id": original.context_id, "session_id": session_id,
            "source_thread_id": original.id, "destination_thread_id": owner.id,
            "destination_root_turn_id": owner.root_turn_id,
            // A later pause/cancel can advance the owner without erasing the
            // historical input handoff. This is evidence, never control scope.
            "destination_generation": signal.thread_generation,
        })))
    }

    /// Exact, Session-scoped provenance read. The HTTP adapter must authorize
    /// the Session before calling this; unlike `thread_detail` it does not
    /// load the Scheduler aggregate or model-attempt history.
    pub async fn session_thread_by_id(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<crate::memory::ThreadRecord>, RuntimeError> {
        let thread = self.inner.store.get_thread(thread_id).await?;
        Ok(thread.filter(|thread| thread.session_id == session_id))
    }

    /// Lightweight exact proof for a Session member. No history page, Host
    /// outbox, selected UI surface, or model-supplied source ID is consulted.
    pub async fn session_thread_input_source(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadInputSourceView>, RuntimeError> {
        let Some(thread) = self.session_thread_by_id(session_id, thread_id).await? else {
            return Ok(None);
        };
        let origin = self
            .thread_origins(&thread.context_id, std::slice::from_ref(&thread))
            .await?
            .remove(&thread.id);
        let source = match origin {
            Some(ThreadOrigin::Input {
                source,
                root_thread_id,
            }) => self
                .query_events(QueryFilter {
                    context_id: Some(thread.context_id.clone()),
                    session_id: Some(session_id.to_owned()),
                    event_id: Some(source.root_turn_id),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .find(crate::event::is_input_event)
                .map(|input_event| ThreadInputSource::Input {
                    input_event,
                    root_thread_id,
                }),
            Some(ThreadOrigin::Schedule {
                schedule_id,
                source_turn_id,
                root_thread_id,
            }) => Some(ThreadInputSource::Schedule {
                schedule_id,
                source_turn_id,
                root_thread_id,
            }),
            None => None,
        };
        Ok(Some(ThreadInputSourceView { thread, source }))
    }

    /// The ingress/SDK must authorize this Session before and after this read.
    /// Selection and every descendant are fenced by its exact Session/Context.
    pub async fn session_thread_family(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        limit: usize,
    ) -> Result<Option<ThreadFamily>, RuntimeError> {
        let generated_at = chrono::Utc::now();
        let Some(family) = self
            .inner
            .store
            .read_thread_family_bounded(context_id, session_id, thread_id, limit)
            .await?
        else {
            return Ok(None);
        };
        Ok(Some(ThreadFamily {
            session_id: session_id.to_string(),
            context_id: context_id.to_string(),
            selected_thread_id: thread_id.to_string(),
            generated_at,
            threads: family
                .threads
                .into_iter()
                .map(|thread| ThreadFamilyMember {
                    id: thread.id,
                    session_id: thread.session_id,
                    context_id: thread.context_id,
                    root_turn_id: thread.root_turn_id,
                    parent_thread_id: thread.supervision.parent_thread_id,
                    revision: thread.revision,
                    generation: thread.generation,
                })
                .collect(),
            limit,
            has_more: family.has_more,
        }))
    }

    pub(in crate::runtime) async fn inspection_activation(
        &self,
        thread: &ThreadRecord,
        activation: ThreadActivationRecord,
    ) -> Result<
        (
            SchedulerActivationSnapshot,
            Vec<crate::memory::inspection_page::ThreadInspectionContinuation>,
        ),
        RuntimeError,
    > {
        use crate::memory::inspection_page::{
            ThreadInspectionContinuation as C, ThreadInspectionKind as K,
            ThreadInspectionQuery as Q,
        };
        let mut continuations = Vec::new();
        for kind in [K::Jobs, K::ActivationSignals] {
            let query = Q {
                kind,
                activation_id: Some(activation.id.clone()),
                cursor: None,
                limit: Some(32),
            };
            // No recursive child hydration. Existence is independent of the
            // row budget; a click owns the first child page below this head.
            let exists = if kind == K::Jobs {
                self.inner
                    .store
                    .activation_jobs_exist(&thread.context_id, std::slice::from_ref(&activation.id))
                    .await?
            } else {
                let probe = Q {
                    limit: Some(1),
                    ..query.clone()
                };
                !self
                    .inner
                    .store
                    .read_thread_inspection_page(thread, &probe)
                    .await?
                    .signals
                    .is_empty()
            };
            if exists {
                continuations.push(C {
                    kind,
                    activation_id: query.activation_id.clone(),
                    next_cursor: query.head_cursor(&thread.id),
                });
            }
        }
        Ok((
            SchedulerActivationSnapshot {
                activation,
                signals: Vec::new(),
                jobs: Vec::new(),
            },
            continuations,
        ))
    }

    pub(in crate::runtime) async fn inspection_page(
        &self,
        thread: &ThreadRecord,
        query: &crate::memory::inspection_page::ThreadInspectionQuery,
    ) -> Result<crate::memory::inspection_page::ThreadInspectionPage, RuntimeError> {
        use crate::memory::inspection_page::{ThreadInspectionKind as K, ThreadInspectionPage};
        if query.kind != K::ModelEvents {
            return self
                .inner
                .store
                .read_thread_inspection_page(thread, query)
                .await;
        }
        let key = query.key(&thread.id)?;
        let before = key
            .map(|(sequence, _)| sequence.parse::<u64>())
            .transpose()?;
        let mut events = Vec::new();
        for topic in [
            "runtime/model_attempt_state",
            "runtime/model_reasoning_summary",
        ] {
            events.extend(
                self.query_events(QueryFilter {
                    context_id: Some(thread.context_id.clone()),
                    session_id: Some(thread.session_id.clone()),
                    thread_id: Some(thread.id.clone()),
                    topic: Some(topic.into()),
                    before_sequence: before,
                    latest_k: Some(query.page_limit() + 1),
                    ..Default::default()
                })
                .await?,
            );
        }
        events.sort_by(|a, b| b.sequence.cmp(&a.sequence).then_with(|| b.id.cmp(&a.id)));
        events.dedup_by(|a, b| a.id == b.id);
        let has_more = events.len() > query.page_limit();
        events.truncate(query.page_limit());
        let next_cursor = if has_more {
            events
                .last()
                .map(|e| {
                    Ok::<_, RuntimeError>(
                        query.cursor_for(
                            &thread.id,
                            e.sequence
                                .ok_or("Model inspection Event has no durable sequence")?
                                .to_string(),
                            e.id.clone(),
                        ),
                    )
                })
                .transpose()?
        } else {
            None
        };
        Ok(ThreadInspectionPage {
            events,
            has_more,
            next_cursor,
            ..Default::default()
        })
    }

    pub async fn thread_inspection_page(
        &self,
        context_id: &str,
        thread_id: &str,
        query: crate::memory::inspection_page::ThreadInspectionQuery,
    ) -> Result<Option<ThreadInspectionView>, RuntimeError> {
        let Some(thread) = self
            .inner
            .store
            .read_thread_headers(context_id, &[thread_id.to_owned()])
            .await?
            .into_iter()
            .next()
        else {
            return Ok(None);
        };
        query.key(thread_id)?;
        let page = self.inspection_page(&thread, &query).await?;
        let mut activation_snapshots = Vec::new();
        let mut continuations = Vec::new();
        for activation in page.activations.iter().cloned() {
            let (snapshot, more) = self.inspection_activation(&thread, activation).await?;
            activation_snapshots.push(snapshot);
            continuations.extend(more);
        }
        let ids = page.jobs.iter().map(|j| j.id.clone()).collect::<Vec<_>>();
        let mut approvals = self
            .inner
            .store
            .list_job_approvals(context_id, &ids)
            .await?
            .into_iter()
            .map(|a| (a.job_id.clone(), a))
            .collect();
        let jobs = page
            .jobs
            .iter()
            .cloned()
            .map(|j| crate::scheduler::job_snapshot(j, &mut approvals))
            .collect();
        let Some(current) = self
            .inner
            .store
            .read_thread_headers(context_id, &[thread_id.to_owned()])
            .await?
            .into_iter()
            .next()
        else {
            return Ok(None);
        };
        if current.context_id != thread.context_id
            || current.session_id != thread.session_id
            || current.root_turn_id != thread.root_turn_id
            || current.generation != thread.generation
        {
            return Err("Thread inspection scope changed".into());
        }
        Ok(Some(ThreadInspectionView {
            thread: current,
            page,
            jobs,
            activation_snapshots,
            continuations,
        }))
    }

    /// Current question/control metadata is an exact read, never an implicit
    /// request to hydrate tool/Activation/Schedule/Event histories.
    pub async fn thread_detail_metadata(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadDetail>, RuntimeError> {
        let Some(thread) = self
            .inner
            .store
            .read_thread_headers(context_id, &[thread_id.to_owned()])
            .await?
            .into_iter()
            .next()
        else {
            return Ok(None);
        };
        let flags = self
            .inner
            .store
            .thread_activity_flags(context_id, &[thread_id.to_string()])
            .await?
            .into_iter()
            .next()
            .ok_or("Thread activity scope changed")?;
        let phase = crate::scheduler::snapshot::thread_phase_from_activity(
            &thread,
            flags.running,
            flags.runnable,
            flags.waiting,
        );
        let mut detail = ThreadDetail {
            collections_loaded: false,
            continuations: Vec::new(),
            context_id: context_id.into(),
            generated_at: chrono::Utc::now(),
            model_attempt_events: Vec::new(),
            snapshot: SchedulerThreadSnapshot {
                dependencies_loaded: false,
                wait_head: None,
                job_count: flags.job_count,
                thread,
                phase,
                dependencies: None,
                user_input_request: None,
                execution_model: None,
                execution_target: None,
                source: None,
                response_annotations: None,
                intent: None,
                outcome: None,
                pending_signals: Vec::new(),
                activations: Vec::new(),
                schedules: Vec::new(),
            },
        };
        let latest_job_targets = HashMap::from([(
            detail.snapshot.thread.id.clone(),
            flags.latest_job_target_id.clone(),
        )]);
        self.attach_execution_targets(
            std::slice::from_mut(&mut detail.snapshot),
            &latest_job_targets,
        )
        .await?;
        self.attach_user_input_requests(context_id, std::slice::from_mut(&mut detail.snapshot))
            .await?;
        Ok(Some(detail))
    }

    pub async fn thread_detail(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadDetail>, RuntimeError> {
        let Some(thread) = self.inner.store.get_thread(thread_id).await? else {
            return Ok(None);
        };
        if thread.context_id != context_id {
            return Ok(None);
        }

        use crate::memory::inspection_page::{
            ThreadInspectionContinuation as C, ThreadInspectionKind as K,
            ThreadInspectionQuery as Q,
        };
        let mut continuations = Vec::new();
        let read_page = |kind, activation_id| Q {
            kind,
            activation_id,
            cursor: None,
            limit: Some(32),
        };
        let query = read_page(K::Activations, None);
        let activation_page = self
            .inner
            .store
            .read_thread_inspection_page(&thread, &query)
            .await?;
        if let Some(next_cursor) = activation_page.next_cursor {
            continuations.push(C {
                kind: query.kind,
                activation_id: None,
                next_cursor,
            });
        }
        let mut activation_snapshots = Vec::new();
        for activation in activation_page.activations {
            let (snapshot, more) = self.inspection_activation(&thread, activation).await?;
            activation_snapshots.push(snapshot);
            continuations.extend(more);
        }
        let query = read_page(K::PendingSignals, None);
        let signal_page = self
            .inner
            .store
            .read_thread_inspection_page(&thread, &query)
            .await?;
        if let Some(next_cursor) = signal_page.next_cursor {
            continuations.push(C {
                kind: query.kind,
                activation_id: None,
                next_cursor,
            });
        }
        let pending_signals = signal_page.signals;
        let query = read_page(K::Schedules, None);
        let schedule_page = self
            .inner
            .store
            .read_thread_inspection_page(&thread, &query)
            .await?;
        if let Some(next_cursor) = schedule_page.next_cursor {
            continuations.push(C {
                kind: query.kind,
                activation_id: None,
                next_cursor,
            });
        }
        let schedules = schedule_page.schedules;
        let query = read_page(K::Dependencies, None);
        let page = self.inspection_page(&thread, &query).await?;
        if let Some(next_cursor) = page.next_cursor {
            continuations.push(C {
                kind: K::Dependencies,
                activation_id: None,
                next_cursor,
            });
        }
        let dependencies_loaded = !page.has_more;
        let dependencies = page.dependencies;
        let flags = self
            .inner
            .store
            .thread_activity_flags(context_id, &[thread_id.to_string()])
            .await?
            .into_iter()
            .next()
            .ok_or("Thread activity scope changed")?;
        let phase = crate::scheduler::snapshot::thread_phase_from_activity(
            &thread,
            flags.running,
            flags.runnable,
            flags.waiting,
        );
        let query = read_page(K::ModelEvents, None);
        let page = self.inspection_page(&thread, &query).await?;
        if let Some(next_cursor) = page.next_cursor {
            continuations.push(C {
                kind: K::ModelEvents,
                activation_id: None,
                next_cursor,
            });
        }
        let mut model_attempt_events = page.events;
        model_attempt_events.sort_by_key(|event| event.sequence);

        let primary_objective_intent = if thread.supervision.supervisor_kind
            == crate::memory::ThreadSupervisorKind::Objective
            && thread.supervision.origin_evaluation_id.is_none()
        {
            if let Some(objective_id) = thread.supervision.supervisor_id.as_deref() {
                self.inner
                    .store
                    .get_objective_preview(objective_id)
                    .await?
                    .filter(|objective| objective.context_id == context_id)
                    .map(|objective| objective.stated_objective.chars().take(1000).collect())
            } else {
                None
            }
        } else {
            None
        };

        let mut detail = ThreadDetail {
            collections_loaded: true,
            continuations,
            context_id: context_id.to_string(),
            generated_at: chrono::Utc::now(),
            snapshot: SchedulerThreadSnapshot {
                dependencies_loaded,
                wait_head: self
                    .inner
                    .store
                    .thread_wait_heads(
                        context_id,
                        &[(thread.id.clone(), thread.generation, thread.revision)],
                    )
                    .await?
                    .into_iter()
                    .next(),
                dependencies: Some(crate::scheduler::snapshot::current_thread_dependencies(
                    &thread,
                    dependencies,
                )),
                user_input_request: None,
                execution_model: None,
                execution_target: None,
                source: self
                    .scheduler_thread_sources(context_id, std::slice::from_ref(&thread))
                    .await?
                    .remove(&thread.id),
                response_annotations: None,
                intent: self
                    .inner
                    .store
                    .event_input_previews(context_id, std::slice::from_ref(&thread.root_turn_id))
                    .await?
                    .into_iter()
                    .next()
                    .map(|(_, text)| text)
                    .or_else(|| {
                        schedules
                            .first()
                            .map(|schedule| schedule.intent.chars().take(1000).collect())
                    })
                    .or(primary_objective_intent),
                outcome: self.inner.store.get_thread_outcome(&thread.id).await?,
                job_count: flags
                    .job_count
                    .max(activation_snapshots.iter().map(|a| a.jobs.len()).sum()),
                thread,
                phase,
                pending_signals,
                activations: activation_snapshots,
                schedules,
            },
            model_attempt_events,
        };
        let latest_job_targets = HashMap::from([(
            detail.snapshot.thread.id.clone(),
            flags.latest_job_target_id.clone(),
        )]);
        self.attach_execution_models(context_id, std::slice::from_mut(&mut detail.snapshot))
            .await?;
        self.attach_execution_targets(
            std::slice::from_mut(&mut detail.snapshot),
            &latest_job_targets,
        )
        .await?;
        self.attach_response_annotations(context_id, std::slice::from_mut(&mut detail.snapshot))
            .await?;
        self.attach_user_input_requests(context_id, std::slice::from_mut(&mut detail.snapshot))
            .await?;
        Ok(Some(detail))
    }

    /// Applies an operator control command to one exact Thread revision.
    ///
    /// Pause is an admission control operation: already-running external side
    /// effects are not pretended to be frozen, while pending mailbox signals
    /// remain durable. Cancel advances the Thread generation and cancels every
    /// Activation from the generation that was visible to the operator.
    pub async fn control_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: &str,
    ) -> Result<ThreadMutation, RuntimeError> {
        self.inner
            .orchestrator
            .control_thread(
                context_id,
                thread_id,
                expected_revision,
                action,
                reason,
                "Runtime-Operator",
            )
            .await
    }

    /// Replace task Evaluation overrides without replacing the logical work,
    /// cancelling its schedules or changing an already issued model request.
    pub async fn update_thread_evaluation_policy(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        selection: crate::model_selection::ModelSelection,
    ) -> Result<ThreadMutation, RuntimeError> {
        crate::memory::cognitive_branch::reject_external(&[context_id])?;
        let Some(previous) = self.inner.store.get_thread(thread_id).await? else {
            return Ok(ThreadMutation::NotFound);
        };
        if previous.context_id != context_id {
            return Ok(ThreadMutation::NotFound);
        }
        if previous.revision != expected_revision || previous.lifecycle != ThreadLifecycle::Open {
            return Ok(ThreadMutation::Conflict { current: previous });
        }
        let session = self
            .inner
            .store
            .get_session(&previous.session_id)
            .await?
            .ok_or("Thread Evaluation policy Session disappeared")?;
        if session.context_id != previous.context_id || session.agent_id != previous.agent_id {
            return Err("Thread Evaluation policy Session route differs from its owner".into());
        }
        let inherited_model =
            if previous.supervision.supervisor_kind == ThreadSupervisorKind::Objective {
                match previous.supervision.supervisor_id.as_deref() {
                    Some(id) => self
                        .inner
                        .store
                        .get_objective(id)
                        .await?
                        .and_then(|objective| {
                            (objective.context_id == previous.context_id
                                && objective.agent_id == previous.agent_id)
                                .then_some(objective.model_alias)
                                .flatten()
                        }),
                    None => None,
                }
            } else {
                None
            }
            .or(session.model_alias);
        let selection = self
            .validate_task_model_selection(selection, inherited_model.as_deref())
            .await
            .map_err(|error| -> RuntimeError {
                Box::new(crate::model_selection::InvalidModelSelection(
                    error.to_string(),
                ))
            })?;
        let mutation = self
            .inner
            .store
            .update_thread_evaluation_policy(thread_id, expected_revision, &selection)
            .await?;
        if let ThreadMutation::Updated(current) = &mutation {
            self.publish_thread_evaluation_policy_changed(&previous, current)
                .await?;
        }
        Ok(mutation)
    }

    pub async fn thread_evaluation_policy(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> Result<Option<crate::memory::ThreadEvaluationPolicyState>, RuntimeError> {
        Ok(self
            .inner
            .store
            .get_thread_evaluation_policy(thread_id)
            .await?
            .filter(|state| state.thread.context_id == context_id))
    }

    pub(in crate::runtime) async fn publish_thread_evaluation_policy_changed(
        &self,
        previous: &ThreadRecord,
        current: &ThreadRecord,
    ) -> Result<(), RuntimeError> {
        let changed = Event::new(
            format!(
                "thread_model_configuration_changed_{}_r{}",
                current.id, current.revision
            ),
            "Runtime-ThreadModelConfiguration".into(),
            "runtime_control".into(),
            "runtime/thread_evaluation_policy_changed".into(),
            json!({
                "context_id": current.context_id, "session_id": current.session_id,
                "thread_id": current.id, "thread_generation": current.generation,
                "expected_revision": previous.revision, "revision": current.revision,
                "previous_model": previous.model_alias, "selected_model": current.model_alias,
                "previous_reasoning_effort": previous.reasoning_effort,
                "reasoning_effort": current.reasoning_effort,
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        self.inner.bus.publish(changed.clone()).await?;
        if current.control_state != ThreadControlState::Active {
            return Ok(());
        }
        let dependencies = self
            .inner
            .store
            .list_scheduler_dependencies_for_owners(
                SchedulerDependencyOwnerKind::Thread,
                std::slice::from_ref(&current.id),
            )
            .await?;
        let mut resources = std::collections::BTreeMap::<String, Vec<String>>::new();
        let policy = crate::memory::ThreadEvaluationPolicyState {
            thread: current.clone(),
            control_revision: Some(current.revision),
        };
        for dependency in dependencies.into_iter().filter(|dependency| {
            dependency.status == SchedulerDependencyStatus::Pending
                && dependency.owner_generation == current.generation
                && dependency.dependency_kind == SchedulerDependencyKind::Resource
                && dependency.required
                && (dependency.dependency_id.starts_with("model-route:")
                    || dependency.dependency_id.starts_with("model-provider:"))
        }) {
            let Some(event_id) = dependency
                .metadata
                .get("wait_event_id")
                .and_then(serde_json::Value::as_str)
            else {
                continue;
            };
            let wait = self
                .inner
                .store
                .query(QueryFilter {
                    event_ids: vec![event_id.to_string()],
                    context_id: Some(current.context_id.clone()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next();
            if !wait
                .as_ref()
                .is_some_and(|wait| policy.supersedes_provider_wait(&dependency, wait))
            {
                continue;
            }
            resources
                .entry(dependency.dependency_id)
                .or_default()
                .push(dependency.id);
        }
        for (index, (resource, dependency_ids)) in resources.into_iter().enumerate() {
            self.inner
                .bus
                .publish(Event::new(
                    format!("thread_model_available_{}_{}", changed.id, index),
                    "Runtime-ThreadModelConfiguration".into(),
                    "runtime_control".into(),
                    "runtime/resource_available".into(),
                    json!({
                        "context_id": current.context_id, "session_id": current.session_id,
                        "resource": resource, "configuration_event_id": changed.id,
                        "selected_model": current.model_alias, "objective_ids": [],
                        "thread_id": current.id, "thread_ids": [current.id],
                        "thread_generation": current.generation,
                        "thread_evaluation_policy_revision": current.revision,
                        "scheduler_dependency_ids": dependency_ids,
                        "recovery_phase": "thread_evaluation_policy_changed",
                        "recovery_reason": "operator_changed_thread_model_or_reasoning",
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                ))
                .await?;
        }
        Ok(())
    }

    /// Replaces the current physical generation of one logical Thread with a
    /// corrected intent. The store commits the generation fence and new
    /// mailbox Signal atomically; process-local cancellation and wakeup are
    /// merely latency optimizations over that durable fact.
    pub async fn supersede_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        intent: &str,
        reason: &str,
    ) -> Result<ThreadMutation, RuntimeError> {
        let intent = intent.trim();
        if intent.is_empty() {
            return Err("Thread supersede requires a non-empty corrected intent".into());
        }
        let reason = reason.trim();
        let reason = if reason.is_empty() {
            "the user revised the requirements for the current concurrent work"
        } else {
            reason
        };
        let Some(current) = self.inner.store.get_thread(thread_id).await? else {
            return Ok(ThreadMutation::NotFound);
        };
        if current.context_id != context_id {
            return Ok(ThreadMutation::NotFound);
        }
        if current.revision != expected_revision {
            return Ok(ThreadMutation::Conflict { current });
        }
        let mutation = match self
            .inner
            .scheduler_kernel
            .execute(crate::controllers::DialogueController::supersede_thread(
                &current,
                context_id,
                intent,
                reason,
                "Runtime-Operator",
            ))
            .await?
        {
            KernelResult::ThreadControlled(mutation) => mutation,
            _ => return Err("Scheduler Kernel returned an invalid Thread supersede result".into()),
        };
        if let ThreadMutation::Updated(updated) = &mutation {
            self.inner
                .orchestrator
                .cancel_thread_activations(&current, reason)
                .await?;
            self.inner
                .orchestrator
                .wake_resumed_thread(&updated.root_turn_id)
                .await?;
        }
        Ok(mutation)
    }

    pub async fn query_event_history(
        &self,
        query: EventHistoryQuery,
    ) -> Result<EventHistoryPage, RuntimeError> {
        if self
            .inner
            .store
            .get_context(&query.context_id)
            .await?
            .is_none()
        {
            return Err(format!("Context '{}' does not exist", query.context_id).into());
        }
        let limit = if query.limit == 0 { 100 } else { query.limit }.clamp(1, 500);
        let (event_ids, has_search_term) = match query.search_query.as_deref() {
            None => (Vec::new(), false),
            Some(search) => {
                let normalized = crate::memory::normalize_recall_text(search.trim());
                if normalized.is_empty() {
                    (Vec::new(), false)
                } else {
                    (
                        self.inner
                            .store
                            .search_recall_documents(&query.context_id, &normalized, limit.min(100))
                            .await?
                            .into_iter()
                            .filter(|hit| hit.document_kind == RecallDocumentKind::Event)
                            .map(|hit| hit.document_id)
                            .collect::<Vec<_>>(),
                        true,
                    )
                }
            }
        };
        if has_search_term && event_ids.is_empty() {
            return Ok(EventHistoryPage {
                context_id: query.context_id,
                generated_at: chrono::Utc::now(),
                events: Vec::new(),
                scanned_count: 0,
                scan_exhaustive: true,
                next_after_sequence: None,
                next_before_sequence: None,
            });
        }
        let requires_payload_scope_scan = query.principal_id.is_some();
        let scan_limit = if requires_payload_scope_scan {
            limit.saturating_mul(20).clamp(limit, 20_000)
        } else {
            limit
        };
        let fetch_limit = scan_limit.saturating_add(1);
        let forward_scan = query.after_sequence.is_some() && query.before_sequence.is_none();
        let mut filter = QueryFilter {
            context_id: Some(query.context_id.clone()),
            session_id: query.session_id.clone(),
            after_sequence: query.after_sequence,
            before_sequence: query.before_sequence,
            start_time: query.start_time,
            end_time: query.end_time,
            actors: query.actor.clone().into_iter().collect(),
            types: query.event_type.clone().into_iter().collect(),
            topic: query.topic.clone(),
            event_ids,
            thread_id: query.thread_id.clone(),
            activation_id: query.activation_id.clone(),
            ..QueryFilter::default()
        };
        if forward_scan {
            filter.top_k = Some(fetch_limit);
        } else {
            filter.latest_k = Some(fetch_limit);
        }
        let mut scanned = self.query_events(filter).await?;
        let has_more_in_scan_direction = scanned.len() > scan_limit;
        if has_more_in_scan_direction {
            if forward_scan {
                scanned.truncate(scan_limit);
            } else {
                let overflow = scanned.len().saturating_sub(scan_limit);
                scanned.drain(..overflow);
            }
        }
        let scanned_count = scanned.len();
        let scanned_first_sequence = scanned.first().and_then(|event| event.sequence);
        let scanned_last_sequence = scanned.last().and_then(|event| event.sequence);
        let mut matching = scanned
            .into_iter()
            .filter(|event| event_matches_causal_scope(event, &query))
            .collect::<Vec<_>>();
        let (events, next_after_sequence, next_before_sequence) = if forward_scan {
            let has_more_matches = matching.len() > limit;
            matching.truncate(limit);
            let next_after = if has_more_matches {
                matching.last().and_then(|event| event.sequence)
            } else if has_more_in_scan_direction {
                scanned_last_sequence
            } else {
                None
            };
            (matching, next_after, None)
        } else {
            let matching_start = matching.len().saturating_sub(limit);
            let events = matching.split_off(matching_start);
            let next_before = if matching_start > 0 {
                events.first().and_then(|event| event.sequence)
            } else if has_more_in_scan_direction {
                scanned_first_sequence
            } else {
                None
            };
            // The newest scanned sequence remains useful as a live-refresh
            // cursor even though backward pagination uses next_before_sequence.
            (events, scanned_last_sequence, next_before)
        };
        Ok(EventHistoryPage {
            context_id: query.context_id,
            generated_at: chrono::Utc::now(),
            events,
            scanned_count,
            scan_exhaustive: !has_more_in_scan_direction,
            next_after_sequence,
            next_before_sequence,
        })
    }

    pub fn runtime_status(&self) -> RuntimeStatus {
        let generated_at = chrono::Utc::now();
        let permission_profile = self.inner.permissions.startup_profile();
        let uptime_seconds = generated_at
            .signed_duration_since(self.inner.process_started_at)
            .num_seconds()
            .max(0) as u64;
        RuntimeStatus {
            generated_at,
            started: self.inner.started.load(Ordering::Acquire),
            uptime_seconds,
            recovery: self
                .inner
                .recovery
                .read()
                .map(|recovery| recovery.clone())
                .unwrap_or_default(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            git_commit: env!("MORPHZ_GIT_COMMIT").to_string(),
            agent_id: self.inner.identity.agent_id.clone(),
            context_id: self.inner.identity.context_id.clone(),
            principal_id: self.inner.identity.principal_id.clone(),
            model: self.model(),
            models: self.configured_models(),
            model_options: Vec::new(),
            model_catalog_error: None,
            provider: self.inner.config.llm.provider.clone(),
            reasoning_effort: self
                .effective_reasoning_effort()
                .map(|effort| effort.as_str().to_string()),
            tool_count: self.tool_names().len(),
            storage: self.inner.storage_label.clone(),
            storage_backend: self.inner.config.storage.backend,
            permission_mode: permission_profile.effective_mode(),
            sandbox_mode: permission_profile.sandbox_mode,
            reviewer: permission_profile.reviewer,
            model_input: self.inner.config.model_input.clone(),
        }
    }

    pub async fn mind_version(&self, context_id: &str) -> Result<u64, RuntimeError> {
        self.inner.orchestrator.mind_version(context_id).await
    }

    pub async fn audit_mind_projection(
        &self,
        context_id: &str,
    ) -> Result<crate::orchestrator::context::MindProjectionAudit, RuntimeError> {
        self.inner
            .orchestrator
            .audit_mind_projection(context_id)
            .await
    }

    pub async fn seed_context_from_mind(
        &self,
        source_context_id: &str,
        source_version: Option<u64>,
        target_context_id: &str,
    ) -> Result<crate::orchestrator::context::MindSeedReceipt, RuntimeError> {
        crate::memory::cognitive_branch::reject_external(&[source_context_id, target_context_id])?;
        self.inner
            .orchestrator
            .seed_context_from_mind(source_context_id, source_version, target_context_id)
            .await
    }

    pub async fn context_encoding(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<ContextView, RuntimeError> {
        self.inner
            .orchestrator
            .get_context_encoding(context_id, session_id)
            .await
    }

    pub async fn inspect_context_encoding_for_posture(
        &self,
        context_id: &str,
        session_id: &str,
        requested_posture: Option<&str>,
    ) -> Result<(ContextView, String, String, String), RuntimeError> {
        self.inner
            .orchestrator
            .inspect_context_encoding_for_posture(context_id, session_id, requested_posture)
            .await
    }

    pub async fn context_projection(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<ContextView, RuntimeError> {
        self.inner
            .orchestrator
            .get_context_projection(context_id, session_id)
            .await
    }

    pub async fn search_recall(
        &self,
        request: RecallSearchRequest,
    ) -> Result<RecallSearchPage, RuntimeError> {
        self.inner.context_engine.search_recall(request).await
    }

    pub async fn recall_frame(
        &self,
        request: FrameRecallRequest,
    ) -> Result<FrameRecallPage, RuntimeError> {
        self.inner.context_engine.recall_frame(request).await
    }

    pub async fn inspect_recall_index(
        &self,
        context_id: &str,
    ) -> Result<crate::memory::RecallIndexAudit, RuntimeError> {
        ContextRecallService::inspect_recall_index(self.inner.context_engine.as_ref(), context_id)
            .await
    }

    pub async fn rebuild_recall_index(
        &self,
        context_id: &str,
    ) -> Result<crate::memory::RecallIndexAudit, RuntimeError> {
        ContextRecallService::rebuild_recall_index(self.inner.context_engine.as_ref(), context_id)
            .await
    }

    pub async fn apply_context_transaction(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
    ) -> Result<crate::orchestrator::context::ContextCommit, RuntimeError> {
        crate::memory::cognitive_branch::reject_external(&[context_id, acting_session_id])?;
        self.inner
            .context_engine
            .apply_context_transaction(context_id, acting_session_id, transaction)
            .await
    }

    pub async fn apply_context_transaction_strict(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
    ) -> Result<crate::orchestrator::context::ContextCommit, RuntimeError> {
        crate::memory::cognitive_branch::reject_external(&[context_id, acting_session_id])?;
        self.inner
            .context_engine
            .apply_context_transaction_strict(context_id, acting_session_id, transaction)
            .await
    }

    pub async fn apply_context_transaction_strict_with_id(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
        transaction_id: &str,
    ) -> Result<crate::orchestrator::context::ContextCommit, RuntimeError> {
        crate::memory::cognitive_branch::reject_external(&[context_id, acting_session_id])?;
        self.inner
            .context_engine
            .apply_context_transaction_strict_with_id(
                context_id,
                acting_session_id,
                transaction,
                transaction_id,
            )
            .await
    }
}
