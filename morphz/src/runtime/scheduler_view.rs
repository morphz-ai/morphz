use super::*;

impl MorphzRuntime {
    pub(in crate::runtime) async fn scheduler_objective_creation_sources(
        &self,
        context_id: &str,
        objectives: &[ObjectiveRecord],
    ) -> Result<HashMap<String, SchedulerSource>, RuntimeError> {
        let ids = objectives
            .iter()
            .map(|objective| objective.source_event_id.clone())
            .collect::<Vec<_>>();
        let mut events = HashMap::new();
        for batch in ids.chunks(500) {
            for event in self
                .query_events(QueryFilter {
                    context_id: Some(context_id.to_owned()),
                    event_ids: batch.to_vec(),
                    top_k: Some(batch.len()),
                    ..Default::default()
                })
                .await?
            {
                events.insert(event.id.clone(), event);
            }
        }
        let mut routes = HashMap::new();
        let mut source_activations = HashMap::new();
        for objective in objectives {
            let Some(event) = events.get(&objective.source_event_id) else {
                continue;
            };
            let field = |name: &str| event.payload.get(name).and_then(serde_json::Value::as_str);
            if field("context_id") != Some(context_id)
                || field("session_id") != Some(objective.coordinator_session_id.as_str())
            {
                continue;
            }
            if crate::event::is_input_event(event) {
                if objective
                    .initiating_principal_id
                    .as_deref()
                    .is_none_or(|principal| field("principal_id") == Some(principal))
                {
                    routes.insert(
                        objective.id.clone(),
                        SchedulerSource {
                            event_id: event.id.clone(),
                            context_id: context_id.to_owned(),
                            session_id: objective.coordinator_session_id.clone(),
                            root_turn_id: event.id.clone(),
                            activation_id: None,
                        },
                    );
                }
                continue;
            }
            if event.event_type != crate::objective::TYPE_OBJECTIVE_CONTROL
                || event.actor != "Agent-Morphz"
            {
                continue;
            }
            // These are the two current creation operations, each with its
            // own Runtime-injected evaluation identity. source_refs are Agent
            // evidence and must never determine display ownership.
            let activation_id = match event.topic.as_str() {
                "objective/autonomous_requested"
                    if field("requested_objective_id") == Some(objective.id.as_str()) =>
                {
                    field("attempt_id")
                }
                "objective/scheduled_created"
                    if field("objective_id") == Some(objective.id.as_str()) =>
                {
                    field("source_evaluation_id")
                }
                _ => None,
            };
            if let Some(id) = activation_id {
                source_activations.insert(objective.id.clone(), id.to_owned());
            }
        }
        let activation_ids = source_activations
            .values()
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let mut activations = HashMap::new();
        for batch in activation_ids.chunks(500) {
            for activation in self
                .inner
                .store
                .list_thread_activations_by_ids(context_id, batch)
                .await?
            {
                activations.insert(activation.id.clone(), activation);
            }
        }
        for objective in objectives {
            let Some(activation) = source_activations
                .get(&objective.id)
                .and_then(|id| activations.get(id))
            else {
                continue;
            };
            if activation.context_id != objective.context_id
                || activation.session_id != objective.coordinator_session_id
                || activation.initiating_principal_id != objective.initiating_principal_id
            {
                continue;
            }
            routes.insert(
                objective.id.clone(),
                SchedulerSource {
                    event_id: objective.source_event_id.clone(),
                    context_id: context_id.to_owned(),
                    session_id: activation.session_id.clone(),
                    root_turn_id: activation.root_turn_id.clone(),
                    activation_id: Some(activation.id.clone()),
                },
            );
        }
        Ok(routes)
    }

    pub(in crate::runtime) async fn scheduler_objective_sources(
        &self,
        context_id: &str,
        objectives: &[ObjectiveRecord],
    ) -> Result<HashMap<String, SchedulerSource>, RuntimeError> {
        let mut sources = self
            .scheduler_objective_creation_sources(context_id, objectives)
            .await?;
        for objective in objectives {
            let Some(source) = sources.get_mut(&objective.id) else {
                continue;
            };
            let Some(thread) = self
                .inner
                .store
                .get_thread_by_root(&source.root_turn_id)
                .await?
            else {
                continue;
            };
            if thread.context_id != context_id
                || thread.session_id != objective.coordinator_session_id
                || thread.initiating_principal_id != objective.initiating_principal_id
            {
                sources.remove(&objective.id);
                continue;
            }
            if let Some(proof) = self
                .scheduler_thread_sources(context_id, &[thread])
                .await?
                .into_values()
                .next()
            {
                source.root_turn_id = proof.root_turn_id;
            } else {
                sources.remove(&objective.id);
            }
        }
        Ok(sources)
    }

    /// Resolve immutable parent/supervision routes at their owner. A scheduled
    /// root need not be an Event, and bounded history need not include its
    /// parent. Consumers must not reconstruct either relation from ID prefixes
    /// or from a model's claims about parallel work.
    pub(in crate::runtime) async fn scheduler_thread_sources(
        &self,
        context_id: &str,
        threads: &[ThreadRecord],
    ) -> Result<HashMap<String, SchedulerSource>, RuntimeError> {
        Ok(self
            .thread_origins(context_id, threads)
            .await?
            .into_iter()
            .filter_map(|(id, origin)| match origin {
                ThreadOrigin::Input { source, .. } => Some((id, source)),
                ThreadOrigin::Schedule { .. } => None,
            })
            .collect())
    }

    /// The same bounded owner-side resolver serves UI attribution and Host
    /// provenance. No client reconstructs Goals, infer or scheduled ancestry.
    pub(in crate::runtime) async fn thread_origins(
        &self,
        context_id: &str,
        threads: &[ThreadRecord],
    ) -> Result<HashMap<String, ThreadOrigin>, RuntimeError> {
        let mut known = threads
            .iter()
            .map(|thread| (thread.id.clone(), thread.clone()))
            .collect::<HashMap<_, _>>();
        let mut roots = HashMap::new();
        let ids = threads
            .iter()
            .map(|thread| thread.root_turn_id.clone())
            .collect::<Vec<_>>();
        for batch in ids.chunks(500) {
            for event in self
                .query_events(QueryFilter {
                    context_id: Some(context_id.to_owned()),
                    event_ids: batch.to_vec(),
                    top_k: Some(batch.len()),
                    ..Default::default()
                })
                .await?
            {
                roots.insert(event.id.clone(), Some(event));
            }
        }
        let mut goals = HashMap::<String, Option<(ObjectiveRecord, SchedulerSource)>>::new();
        let mut schedule_triggers = HashMap::<String, Option<ThreadRecord>>::new();
        let mut result = HashMap::new();
        for original in threads {
            let mut current = original.clone();
            let mut visited = HashSet::new();
            for _ in 0..64 {
                if current.context_id != context_id
                    || current.session_id != original.session_id
                    || current.agent_id != original.agent_id
                    || current.initiating_principal_id != original.initiating_principal_id
                    || !visited.insert(current.id.clone())
                {
                    break;
                }
                if !roots.contains_key(&current.root_turn_id) {
                    let event = self
                        .query_events(QueryFilter {
                            context_id: Some(context_id.to_owned()),
                            event_id: Some(current.root_turn_id.clone()),
                            top_k: Some(1),
                            ..Default::default()
                        })
                        .await?
                        .into_iter()
                        .next();
                    roots.insert(current.root_turn_id.clone(), event);
                }
                if let Some(event) = roots.get(&current.root_turn_id).and_then(Option::as_ref) {
                    if current.executor_kind != "plan_infer"
                        && input_matches_thread_scope(event, original)
                    {
                        result.insert(
                            original.id.clone(),
                            ThreadOrigin::Input {
                                source: SchedulerSource {
                                    event_id: event.id.clone(),
                                    context_id: context_id.to_owned(),
                                    session_id: original.session_id.clone(),
                                    root_turn_id: event.id.clone(),
                                    activation_id: None,
                                },
                                root_thread_id: Some(current.id.clone()),
                            },
                        );
                        break;
                    }
                }
                let mut parent_id = current.supervision.parent_thread_id.clone();
                if current.executor_kind == "plan_infer" {
                    let Some(infer) = roots.get(&current.root_turn_id).and_then(Option::as_ref)
                    else {
                        break;
                    };
                    let field =
                        |name: &str| infer.payload.get(name).and_then(serde_json::Value::as_str);
                    if infer.actor != "Runtime-Yao"
                        || infer.event_type != "infer_request"
                        || infer.topic != "chat/infer_request"
                        || current.executor_id.is_none()
                        || field("plan_execution_id") != current.executor_id.as_deref()
                        || field("root_turn_id") != Some(current.root_turn_id.as_str())
                        || field("context_id") != Some(context_id)
                        || field("session_id") != Some(current.session_id.as_str())
                        || field("principal_id") != current.initiating_principal_id.as_deref()
                        || field("agent_id") != Some(current.agent_id.as_str())
                    {
                        break;
                    }
                    let Some(infer_parent) = field("parent_thread_id") else {
                        break;
                    };
                    if parent_id
                        .as_deref()
                        .is_some_and(|parent| parent != infer_parent)
                    {
                        break;
                    }
                    parent_id = Some(infer_parent.to_owned());
                }
                if let Some(parent_id) = parent_id.as_ref() {
                    if !known.contains_key(parent_id) {
                        if let Some(parent) = self.inner.store.get_thread(parent_id).await? {
                            known.insert(parent.id.clone(), parent);
                        }
                    }
                    let Some(parent) = known.get(parent_id) else {
                        break;
                    };
                    current = parent.clone();
                    continue;
                }
                // A periodic occurrence is an independent execution, not a
                // child owned by its template. Follow its committed admission
                // for provenance without changing the execution/control tree.
                // Indexed admission/Signal reads also work before the first
                // Activation; never scan history or parse synthetic prefixes.
                if !schedule_triggers.contains_key(&current.id) {
                    let owner = self.scheduled_thread_origin(&current).await?;
                    schedule_triggers.insert(current.id.clone(), owner);
                }
                if let Some(owner) = schedule_triggers.get(&current.id).and_then(Option::as_ref) {
                    current = owner.clone();
                    continue;
                }
                if current.supervision.supervisor_kind
                    != crate::memory::ThreadSupervisorKind::Objective
                    || current.supervision.origin_evaluation_id.is_some()
                {
                    let schedules = self
                        .inner
                        .store
                        .list_thread_schedules(context_id, &[current.id.clone()])
                        .await?;
                    let direct = schedules
                        .iter()
                        .filter(|schedule| {
                            schedule.thread_id == current.id
                                && schedule.source_turn_id == current.root_turn_id
                        })
                        .collect::<Vec<_>>();
                    if direct.len() == 1 && schedules.len() == 1 {
                        result.insert(
                            original.id.clone(),
                            ThreadOrigin::Schedule {
                                schedule_id: direct[0].id.clone(),
                                source_turn_id: direct[0].source_turn_id.clone(),
                                root_thread_id: current.id.clone(),
                            },
                        );
                        break;
                    }
                    if !direct.is_empty() {
                        // Mixed direct/adopted sources cannot identify one
                        // committed admission. Never select the convenient one.
                        break;
                    }
                    let sources = schedules
                        .into_iter()
                        .filter(|schedule| {
                            schedule.thread_id == current.id
                                && schedule.source_turn_id != current.root_turn_id
                        })
                        .map(|schedule| schedule.source_turn_id)
                        .collect::<HashSet<_>>();
                    if sources.len() != 1 {
                        break;
                    }
                    let root = sources.into_iter().next().unwrap();
                    if let Some(parent) = self.inner.store.get_thread_by_root(&root).await? {
                        current = parent;
                        continue;
                    }
                    // A committed adopted Schedule can cite an exact admitted
                    // input without owning a separate ordinary source Thread.
                    // Preserve the Event proof, never fabricate a Thread ID.
                    let event = self
                        .query_events(QueryFilter {
                            context_id: Some(context_id.to_owned()),
                            event_id: Some(root),
                            top_k: Some(1),
                            ..Default::default()
                        })
                        .await?
                        .into_iter()
                        .find(|event| input_matches_thread_scope(event, original));
                    if let Some(event) = event {
                        result.insert(
                            original.id.clone(),
                            ThreadOrigin::Input {
                                source: SchedulerSource {
                                    event_id: event.id.clone(),
                                    context_id: context_id.to_owned(),
                                    session_id: original.session_id.clone(),
                                    root_turn_id: event.id,
                                    activation_id: None,
                                },
                                root_thread_id: None,
                            },
                        );
                    }
                    break;
                }
                let Some(goal_id) = current.supervision.supervisor_id.as_ref() else {
                    break;
                };
                // Use the Kernel's exact primary identity, not a parsed prefix.
                if current.root_turn_id
                    != crate::memory::objective_primary_execution_root_id(
                        goal_id,
                        current.supervision.generation,
                    )
                    || current.id != crate::memory::stable_thread_id(&current.root_turn_id)
                {
                    break;
                }
                if !goals.contains_key(goal_id) {
                    let goal = self.inner.store.get_objective_preview(goal_id).await?;
                    let source = if let Some(goal) = goal {
                        self.scheduler_objective_creation_sources(
                            context_id,
                            std::slice::from_ref(&goal),
                        )
                        .await?
                        .remove(goal_id)
                        .map(|source| (goal, source))
                    } else {
                        None
                    };
                    goals.insert(goal_id.clone(), source);
                }
                let Some((goal, source)) = goals.get(goal_id).and_then(Option::as_ref) else {
                    break;
                };
                if goal.context_id != context_id
                    || goal.agent_id != original.agent_id
                    || goal.coordinator_session_id != original.session_id
                    || goal.initiating_principal_id != original.initiating_principal_id
                    || current.supervision.generation > goal.generation
                    || source.context_id != context_id
                    || source.session_id != original.session_id
                {
                    break;
                }
                // Autonomous creation records the creating Evaluation's root.
                // Resolve its exact Thread, then apply the same scope and input
                // guards on the next iteration (including supervised ancestry).
                if let Some(parent) = self
                    .inner
                    .store
                    .get_thread_by_root(&source.root_turn_id)
                    .await?
                {
                    current = parent;
                    continue;
                }
                // A directly admitted Goal can have an authenticated input
                // Event without a separate ordinary Thread. Keep that exact
                // proof, but explicitly report no source Thread; never invent
                // one from a stable-ID formula or a prefix. Task-run receipts
                // requiring a concrete source Thread still fail closed at Host.
                let event = self
                    .query_events(QueryFilter {
                        context_id: Some(context_id.to_owned()),
                        event_id: Some(source.root_turn_id.clone()),
                        top_k: Some(1),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .next();
                if let Some(event) =
                    event.filter(|event| input_matches_thread_scope(event, original))
                {
                    result.insert(
                        original.id.clone(),
                        ThreadOrigin::Input {
                            source: SchedulerSource {
                                event_id: event.id.clone(),
                                context_id: context_id.to_owned(),
                                session_id: original.session_id.clone(),
                                root_turn_id: event.id,
                                activation_id: None,
                            },
                            root_thread_id: None,
                        },
                    );
                }
                break;
            }
        }
        Ok(result)
    }

    /// Resolve an actual periodic admission using the atomic Schedule/Event/
    /// Thread commit, not the selected history page. Direct one-shot/adopted
    /// schedules continue through the same stored Schedule source below.
    pub(in crate::runtime) async fn scheduled_thread_origin(
        &self,
        thread: &ThreadRecord,
    ) -> Result<Option<ThreadRecord>, RuntimeError> {
        let mut events = self
            .query_events(QueryFilter {
                context_id: Some(thread.context_id.clone()),
                session_id: Some(thread.session_id.clone()),
                root_turn_id: Some(thread.root_turn_id.clone()),
                topic: Some("chat/schedule_due".into()),
                actors: vec!["Runtime-Scheduler".into()],
                types: vec![crate::event::TYPE_TOOL_OUTPUT.into()],
                top_k: Some(2),
                ..Default::default()
            })
            .await?;
        if events.len() != 1 {
            return Ok(None);
        }
        let event = events.remove(0);
        let field = |name: &str| event.payload.get(name).and_then(serde_json::Value::as_str);
        if event.actor != "Runtime-Scheduler"
            || event.event_type != crate::event::TYPE_TOOL_OUTPUT
            || event.topic != "chat/schedule_due"
            || field("context_id") != Some(thread.context_id.as_str())
            || field("session_id") != Some(thread.session_id.as_str())
            || field("agent_id") != Some(thread.agent_id.as_str())
            || field("principal_id") != thread.initiating_principal_id.as_deref()
            || field("root_turn_id") != Some(thread.root_turn_id.as_str())
        {
            return Ok(None);
        }
        let (Some(schedule_id), Some(owner_id), Some(source_turn_id), Some(revision)) = (
            field("schedule_id"),
            field("scheduled_thread_id"),
            field("source_turn_id"),
            event
                .payload
                .get("occurrence_revision")
                .and_then(serde_json::Value::as_u64),
        ) else {
            return Ok(None);
        };
        if event.id != format!("schedule_due_{schedule_id}_r{revision}")
            || !event
                .payload
                .get("interval_seconds")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|n| n > 0)
        {
            return Ok(None);
        }
        let expected_root = crate::tool::scheduled_occurrence_root(schedule_id, revision);
        if thread.root_turn_id != expected_root
            || thread.id != crate::memory::stable_thread_id(&expected_root)
        {
            return Ok(None);
        }
        let Some(schedule) = self.inner.store.get_schedule(schedule_id).await? else {
            return Ok(None);
        };
        if schedule.thread_id != owner_id
            || schedule.source_turn_id != source_turn_id
            || schedule.revision <= revision
        {
            return Ok(None);
        }
        let Some(signal) = self
            .inner
            .store
            .thread_signal_for_event(&thread.context_id, &event.id)
            .await?
        else {
            return Ok(None);
        };
        if signal.thread_id != thread.id
            || signal.principal_id != thread.initiating_principal_id
            || event.sequence != Some(signal.sequence)
            || signal.thread_generation > thread.generation
        {
            return Ok(None);
        }
        Ok(self
            .inner
            .store
            .get_thread(owner_id)
            .await?
            .filter(|owner| {
                owner.id != thread.id
                    && owner.context_id == thread.context_id
                    && owner.session_id == thread.session_id
                    && owner.agent_id == thread.agent_id
                    && owner.initiating_principal_id == thread.initiating_principal_id
            }))
    }

    pub async fn scheduler_group_member_page(
        &self,
        context_id: &str,
        group_id: &str,
        cursor: Option<String>,
        limit: usize,
        expected_revision: Option<u64>,
    ) -> Result<crate::memory::group_page::GroupMemberPage, RuntimeError> {
        let group = self
            .inner
            .store
            .get_thread_group(group_id)
            .await?
            .filter(|group| group.context_id == context_id)
            .ok_or("ThreadGroup does not exist")?;
        if expected_revision.is_some_and(|revision| revision != group.revision) {
            return Err("ThreadGroup revision conflict".into());
        }
        let page = self
            .inner
            .store
            .read_group_member_page(group_id, cursor, limit)
            .await?;
        let ids = page
            .items
            .iter()
            .map(|row| row.thread_id.clone())
            .collect::<Vec<_>>();
        let outcomes = self.inner.store.list_thread_outcomes(&ids).await?;
        if !self
            .inner
            .store
            .get_thread_group(group_id)
            .await?
            .is_some_and(|current| {
                current.revision == group.revision && current.context_id == context_id
            })
        {
            return Err("ThreadGroup revision conflict".into());
        }
        Ok(crate::memory::group_page::GroupMemberPage {
            group,
            members: page.items,
            outcomes,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
        })
    }

    pub async fn scheduler_snapshot(
        &self,
        context_id: &str,
        query: SchedulerQuery,
    ) -> Result<SchedulerSnapshot, RuntimeError> {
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
        // A continuation owns only its selected collection. Context-wide
        // diagnostics/counters belong to the initial or invalidated directory head.
        let directory_head_loaded = query.collection.is_none();
        let include_terminal = query.include_terminal;
        let limit = query.limit.clamp(1, 200);
        let detail_fetch_limit = limit.saturating_add(1);
        let count_at = chrono::Utc::now();
        let (
            exact_open_threads,
            exact_activation_counts,
            exact_job_counts,
            exact_pending_approvals,
            exact_active_schedules,
            exact_objective_counts,
            exact_active_thread_groups,
        ) = if directory_head_loaded {
            tokio::try_join!(
                self.inner.store.count_context_open_threads(context_id),
                self.inner
                    .store
                    .count_context_activation_authority(context_id),
                self.inner
                    .store
                    .count_context_active_execution_jobs(context_id),
                self.inner.store.count_context_pending_approvals(context_id),
                self.inner.store.count_context_active_schedules(context_id),
                self.inner
                    .store
                    .count_context_objective_readiness(context_id, count_at),
                self.inner
                    .store
                    .count_context_active_thread_groups(context_id),
            )?
        } else {
            Default::default()
        };
        let mut sessions = if directory_head_loaded {
            self.inner
                .store
                .list_context_sessions_bounded(&[context_id.to_string()], true, detail_fetch_limit)
                .await?
        } else {
            Vec::new()
        };
        let has_more_sessions = sessions.len() > limit;
        sessions.truncate(limit);
        use crate::memory::activity_page::{ActivityCollection as K, ActivityPageQuery as Q};
        let page_query = |collection, cursor, include_terminal| Q {
            context_id: context_id.to_string(),
            collection,
            cursor,
            include_terminal,
            limit,
            metadata_only: !query.include_job_details,
        };
        let objective_page = if query.collection.is_none_or(|kind| kind == K::Objectives) {
            self.inner
                .store
                .read_activity_page(&page_query(
                    K::Objectives,
                    query.objective_cursor.clone(),
                    include_terminal,
                ))
                .await?
        } else {
            Default::default()
        };
        let mut authority_objectives = objective_page.objectives;
        let has_more_objectives = objective_page.has_more;
        let next_objective_cursor = objective_page.next_cursor;
        authority_objectives.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        let schedule_page = if query.collection.is_none_or(|kind| kind == K::Schedules)
            && (!query.history_only || query.collection == Some(K::Schedules))
        {
            self.inner
                .store
                .read_activity_page(&page_query(
                    K::Schedules,
                    query.schedule_cursor.clone(),
                    include_terminal,
                ))
                .await?
        } else {
            Default::default()
        };
        let schedules = schedule_page.schedules;
        let has_more_schedules = schedule_page.has_more;
        let next_schedule_cursor = schedule_page.next_cursor;
        let thread_page =
            if query.history_only || query.collection.is_some_and(|kind| kind != K::Threads) {
                crate::memory::activity_page::ActivityPage::default()
            } else {
                self.inner
                    .store
                    .read_activity_page(&page_query(
                        K::Threads,
                        query.thread_cursor.clone(),
                        include_terminal,
                    ))
                    .await?
            };
        let mut context_threads = thread_page.threads;
        let mut has_more_threads = thread_page.has_more;
        let next_thread_cursor = thread_page.next_cursor;
        let mut has_more_history = false;
        let mut next_history_cursor = None;
        if query.history_only && query.collection.is_none_or(|kind| kind == K::Threads) {
            let history = self
                .inner
                .store
                .read_terminal_thread_page(
                    context_id,
                    query.history_cursor,
                    limit,
                    !query.include_job_details,
                )
                .await?;
            has_more_history = history.has_more;
            next_history_cursor = history.next_cursor;
            has_more_threads |= has_more_history;
            let active_ids = context_threads
                .iter()
                .map(|thread| thread.id.clone())
                .collect::<HashSet<_>>();
            context_threads.extend(
                history
                    .items
                    .into_iter()
                    .filter(|thread| !active_ids.contains(&thread.id)),
            );
        }
        context_threads.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        if context_threads.len() > limit {
            has_more_threads = true;
            context_threads.truncate(limit);
        }
        let authority_threads = context_threads.clone();
        let all_context_thread_ids = context_threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<HashSet<_>>();
        let mut all_threads = context_threads;
        all_threads.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });

        let thread_ids = all_threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<HashSet<_>>();
        let thread_by_root = all_threads
            .iter()
            .map(|thread| (thread.root_turn_id.clone(), thread.id.clone()))
            .collect::<HashMap<_, _>>();

        // Page the root aggregate first. Child history then follows those
        // selected Thread roots instead of using an independent Activation
        // page which would require hundreds of point lookups to repair parent
        // edges. Live orphan candidates are merged separately so operator
        // attention remains complete.
        let root_turn_ids = all_threads
            .iter()
            .map(|thread| thread.root_turn_id.clone())
            .collect::<Vec<_>>();
        let mut all_context_activations = self
            .inner
            .store
            .list_scheduler_thread_activations_by_roots(
                context_id,
                &root_turn_ids,
                if include_terminal {
                    SCHEDULER_TERMINAL_ACTIVATIONS_PER_THREAD
                } else {
                    0
                },
            )
            .await?;
        let aggregate_activation_ids = all_context_activations
            .iter()
            .map(|activation| activation.id.clone())
            .collect::<HashSet<_>>();
        let active_activation_count = exact_activation_counts
            .queued_activations
            .saturating_add(exact_activation_counts.running_activations);
        let active_activation_candidates = if directory_head_loaded {
            self.inner
                .store
                .list_active_thread_activations_for_contexts(
                    &[context_id.to_string()],
                    detail_fetch_limit,
                )
                .await?
        } else {
            Vec::new()
        };
        let has_more_activations =
            active_activation_candidates.len() > limit || active_activation_count > limit;
        let candidate_parent_roots = active_activation_candidates
            .iter()
            .filter(|activation| !aggregate_activation_ids.contains(&activation.id))
            .map(|activation| activation.root_turn_id.clone())
            .collect::<Vec<_>>();
        let existing_candidate_roots = self
            .inner
            .store
            .list_threads_by_roots(context_id, &candidate_parent_roots)
            .await?
            .into_iter()
            .filter(|thread| !thread.lifecycle.is_terminal())
            .map(|thread| thread.root_turn_id)
            .collect::<HashSet<_>>();
        // Only broken live routes are merged outside the bounded Thread root
        // page. Healthy Activations belonging to a displaced Thread remain
        // represented by exact summary counts and are loaded through focused
        // Thread detail, avoiding false orphan diagnostics.
        all_context_activations.extend(active_activation_candidates.into_iter().filter(
            |activation| {
                !aggregate_activation_ids.contains(&activation.id)
                    && !existing_candidate_roots.contains(&activation.root_turn_id)
            },
        ));
        if !include_terminal {
            all_context_activations.retain(|activation| !activation.status.is_terminal());
        }
        let mut sorted_activations = all_context_activations.clone();
        sorted_activations.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        let mut activations = sorted_activations;
        activations.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });

        let selected_thread_ids = thread_ids.iter().cloned().collect::<Vec<_>>();
        let mut all_signals = if directory_head_loaded {
            self.inner
                .store
                .list_context_thread_signals_bounded(
                    context_id,
                    Some(ThreadSignalStatus::Pending),
                    detail_fetch_limit,
                )
                .await?
        } else {
            Vec::new()
        };
        let has_more_signals =
            all_signals.len() > limit || exact_activation_counts.pending_signals > limit;
        all_signals.truncate(limit);
        all_signals.sort_by(|left, right| {
            left.sequence
                .cmp(&right.sequence)
                .then_with(|| left.id.cmp(&right.id))
        });

        let activation_ids = activations
            .iter()
            .map(|activation| activation.id.clone())
            .collect::<HashSet<_>>();
        let activation_id_list = activation_ids.iter().cloned().collect::<Vec<_>>();
        let mut jobs = if query.include_job_details {
            self.inner
                .store
                .list_execution_jobs_for_activations(context_id, &activation_id_list)
                .await?
        } else {
            Vec::new()
        };
        if !include_terminal {
            jobs.retain(|job| !job.status.is_terminal());
        }
        let mut omitted_job_details = false;
        if !query.include_job_details {
            for ids in activation_id_list.chunks(100) {
                if self
                    .inner
                    .store
                    .activation_jobs_exist(context_id, ids)
                    .await?
                {
                    omitted_job_details = true;
                    break;
                }
            }
        }
        let aggregate_job_ids = jobs
            .iter()
            .map(|job| job.id.clone())
            .collect::<HashSet<_>>();
        let live_job_candidates = if !directory_head_loaded {
            Vec::new()
        } else if query.include_job_details {
            self.inner
                .store
                .list_execution_jobs(ExecutionJobFilter {
                    context_id: Some(context_id.to_string()),
                    include_terminal: false,
                    newest_first: true,
                    limit: Some(detail_fetch_limit),
                    ..ExecutionJobFilter::default()
                })
                .await?
        } else {
            let metadata = self
                .inner
                .store
                .list_active_execution_jobs_for_contexts(
                    &[context_id.to_string()],
                    detail_fetch_limit,
                )
                .await?;
            omitted_job_details |= !metadata.is_empty();
            let ids = metadata
                .iter()
                .map(|job| job.id.clone())
                .collect::<Vec<_>>();
            let healthy = self
                .inner
                .store
                .live_execution_job_routes(context_id, &ids)
                .await?
                .into_iter()
                .collect::<HashSet<_>>();
            let mut broken = Vec::new();
            for job in metadata
                .into_iter()
                .filter(|job| !healthy.contains(&job.id))
            {
                // Only an actual broken route owns this diagnostic record.
                // Healthy collapsed rows never hydrate their request bodies.
                if let Some(record) = self.inner.store.get_execution_job(&job.id).await? {
                    if record.context_id != context_id {
                        return Err("Job diagnostic scope changed".into());
                    }
                    broken.push(record);
                }
            }
            broken
        };
        let has_more_jobs = omitted_job_details
            || live_job_candidates.len() > limit
            || exact_job_counts.active_jobs > limit
            || jobs
                .iter()
                .fold(HashMap::<String, usize>::new(), |mut counts, j| {
                    *counts.entry(j.activation_id.clone()).or_default() += 1;
                    counts
                })
                .values()
                .any(|count| *count >= 32);
        let displaced_job_activation_ids = live_job_candidates
            .iter()
            .filter(|job| {
                !aggregate_job_ids.contains(&job.id) && !activation_ids.contains(&job.activation_id)
            })
            .map(|job| job.activation_id.clone())
            .collect::<Vec<_>>();
        let valid_displaced_job_activations = self
            .inner
            .store
            .list_thread_activations_by_ids(context_id, &displaced_job_activation_ids)
            .await?
            .into_iter()
            .filter(|activation| !activation.status.is_terminal())
            .map(|activation| activation.id)
            .collect::<HashSet<_>>();
        let valid_displaced_job_ids = live_job_candidates
            .iter()
            .filter(|job| {
                !activation_ids.contains(&job.activation_id)
                    && valid_displaced_job_activations.contains(&job.activation_id)
            })
            .map(|job| job.id.clone())
            .collect::<HashSet<_>>();
        jobs.extend(live_job_candidates.into_iter().filter(|job| {
            !aggregate_job_ids.contains(&job.id)
                && (activation_ids.contains(&job.activation_id)
                    || !valid_displaced_job_activations.contains(&job.activation_id))
        }));
        jobs.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        let job_ids = jobs.iter().map(|job| job.id.clone()).collect::<Vec<_>>();
        let live_job_ids = jobs
            .iter()
            .filter(|job| !job.status.is_terminal())
            .map(|job| job.id.clone())
            .collect::<HashSet<_>>();
        let selected_job_ids = job_ids.iter().cloned().collect::<HashSet<_>>();
        let mut approval_by_job = self
            .inner
            .store
            .list_job_approvals(context_id, &job_ids)
            .await?
            .into_iter()
            .map(|approval| (approval.job_id.clone(), approval))
            .collect::<HashMap<_, _>>();
        let mut orphan_approvals = Vec::new();
        let pending_approval_candidates = if directory_head_loaded {
            self.inner
                .store
                .list_context_pending_approvals_bounded(context_id, detail_fetch_limit)
                .await?
        } else {
            Vec::new()
        };
        let has_more_approvals =
            pending_approval_candidates.len() > limit || exact_pending_approvals > limit;
        let unchecked_job_ids = pending_approval_candidates
            .iter()
            .take(limit)
            .filter(|a| {
                !live_job_ids.contains(&a.job_id) && !valid_displaced_job_ids.contains(&a.job_id)
            })
            .map(|a| a.job_id.clone())
            .collect::<Vec<_>>();
        let valid_approval_routes = self
            .inner
            .store
            .live_execution_job_routes(context_id, &unchecked_job_ids)
            .await?
            .into_iter()
            .collect::<HashSet<_>>();
        let mut live_pending_approvals = Vec::new();
        for approval in pending_approval_candidates.into_iter().take(limit) {
            let is_orphan = !live_job_ids.contains(&approval.job_id)
                && !valid_displaced_job_ids.contains(&approval.job_id)
                && !valid_approval_routes.contains(&approval.job_id);
            if is_orphan {
                orphan_approvals.push(approval.clone());
            } else {
                live_pending_approvals.push(approval.clone());
            }
            if selected_job_ids.contains(&approval.job_id) {
                // A live pending request is the authoritative Approval view
                // even if the selected aggregate also contains older decided
                // history for the same Job.
                approval_by_job.insert(approval.job_id.clone(), approval);
            }
        }
        let mut scope_by_job = jobs
            .iter()
            .map(|job| {
                (
                    job.id.clone(),
                    crate::memory::PendingApprovalJobScope {
                        job_id: job.id.clone(),
                        activation_id: job.activation_id.clone(),
                        thread_id: job.thread_id.clone(),
                        session_id: job.session_id.clone(),
                        target_id: job.target_id.clone(),
                        tool_name: job.tool_name.clone(),
                        initiating_principal_id: job.initiating_principal_id.clone(),
                        allows_reusable_approval: job
                            .request
                            .get("approval_scope")
                            .and_then(Value::as_str)
                            != Some("once"),
                        has_objective_scope: job
                            .request
                            .get(crate::approval::CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY)
                            .and_then(Value::as_str)
                            .is_some(),
                    },
                )
            })
            .collect::<HashMap<_, _>>();
        let missing_scope_job_ids = live_pending_approvals
            .iter()
            .filter(|approval| !scope_by_job.contains_key(&approval.job_id))
            .map(|approval| approval.job_id.clone())
            .collect::<Vec<_>>();
        if !missing_scope_job_ids.is_empty() {
            for scope in self
                .inner
                .store
                .list_pending_approval_job_scopes(context_id, &missing_scope_job_ids)
                .await?
            {
                scope_by_job.insert(scope.job_id.clone(), scope);
            }
        }
        let pending_approvals = live_pending_approvals
            .into_iter()
            .filter_map(|approval| {
                let scope = scope_by_job.get(&approval.job_id)?;
                Some(crate::scheduler::SchedulerPendingApprovalSnapshot {
                    approval,
                    session_id: scope.session_id.clone(),
                    thread_id: scope.thread_id.clone(),
                    activation_id: scope.activation_id.clone(),
                    target_id: Some(scope.target_id.clone()),
                    tool_name: Some(scope.tool_name.clone()),
                    initiating_principal_id: scope.initiating_principal_id.clone(),
                    allows_reusable_approval: scope.allows_reusable_approval,
                    has_objective_scope: scope.has_objective_scope,
                })
            })
            .collect::<Vec<_>>();

        let mut jobs_by_activation = HashMap::<String, Vec<SchedulerJobSnapshot>>::new();
        let mut orphan_jobs = Vec::new();
        for job in jobs {
            let snapshot = crate::scheduler::job_snapshot(job, &mut approval_by_job);
            if activation_ids.contains(&snapshot.job.activation_id) {
                jobs_by_activation
                    .entry(snapshot.job.activation_id.clone())
                    .or_default()
                    .push(snapshot);
            } else {
                // Only live Jobs can arrive outside the selected aggregate;
                // every live Activation was merged above, so this is a true
                // missing durable parent rather than independent pagination.
                orphan_jobs.push(snapshot);
            }
        }

        let mut activations_by_thread = HashMap::<String, Vec<SchedulerActivationSnapshot>>::new();
        let mut orphan_activations = Vec::new();
        let mut signals_by_activation = HashMap::<String, Vec<ThreadSignalRecord>>::new();
        for (activation_id, signal) in self
            .inner
            .store
            .list_activation_signals_for_activations(&activation_id_list)
            .await?
        {
            signals_by_activation
                .entry(activation_id)
                .or_default()
                .push(signal);
        }
        for activation in activations {
            let signals = signals_by_activation
                .remove(&activation.id)
                .unwrap_or_default();
            let snapshot = SchedulerActivationSnapshot {
                jobs: jobs_by_activation
                    .remove(&activation.id)
                    .unwrap_or_default(),
                activation,
                signals,
            };
            if let Some(thread_id) = thread_by_root.get(&snapshot.activation.root_turn_id) {
                activations_by_thread
                    .entry(thread_id.clone())
                    .or_default()
                    .push(snapshot);
            } else {
                // Every live Thread and every selected historical root is in
                // `thread_by_root`; absence now means a true broken edge.
                orphan_activations.push(snapshot);
            }
        }
        orphan_jobs.extend(jobs_by_activation.into_values().flatten());

        let mut pending_signals_by_thread = HashMap::<String, Vec<ThreadSignalRecord>>::new();
        let mut orphan_signals = Vec::new();
        let nonselected_signal_thread_ids = all_signals
            .iter()
            .filter(|signal| !thread_ids.contains(&signal.thread_id))
            .map(|signal| signal.thread_id.clone())
            .collect::<Vec<_>>();
        let live_nonselected_signal_threads = self
            .inner
            .store
            .list_threads_by_ids(context_id, &nonselected_signal_thread_ids)
            .await?
            .into_iter()
            .filter(|thread| !thread.lifecycle.is_terminal())
            .map(|thread| thread.id)
            .collect::<HashSet<_>>();
        for signal in all_signals {
            if thread_ids.contains(&signal.thread_id) {
                pending_signals_by_thread
                    .entry(signal.thread_id.clone())
                    .or_default()
                    .push(signal);
            } else if !live_nonselected_signal_threads.contains(&signal.thread_id) {
                orphan_signals.push(signal);
            }
        }

        let mut schedules_by_thread = HashMap::<String, Vec<ScheduleRecord>>::new();
        for schedule in self
            .inner
            .store
            .list_thread_schedules(context_id, &selected_thread_ids)
            .await?
        {
            if all_context_thread_ids.contains(&schedule.thread_id) {
                schedules_by_thread
                    .entry(schedule.thread_id.clone())
                    .or_default()
                    .push(schedule);
            }
        }

        let mut authority_groups = if directory_head_loaded {
            self.inner
                .store
                .list_thread_groups(ThreadGroupFilter {
                    context_id: Some(context_id.to_string()),
                    include_terminal: false,
                    newest_first: false,
                    limit: Some(detail_fetch_limit),
                    ..ThreadGroupFilter::default()
                })
                .await?
        } else {
            Vec::new()
        };
        let mut has_more_thread_groups =
            authority_groups.len() > limit || exact_active_thread_groups > limit;
        authority_groups.truncate(limit);
        if include_terminal && directory_head_loaded {
            let active_ids = authority_groups
                .iter()
                .map(|group| group.id.clone())
                .collect::<HashSet<_>>();
            authority_groups.extend(
                self.inner
                    .store
                    .list_thread_groups(ThreadGroupFilter {
                        context_id: Some(context_id.to_string()),
                        include_terminal: true,
                        newest_first: true,
                        limit: Some(detail_fetch_limit),
                        ..ThreadGroupFilter::default()
                    })
                    .await?
                    .into_iter()
                    .filter(|group| !active_ids.contains(&group.id)),
            );
            authority_groups.sort_by(|left, right| {
                left.created_at
                    .cmp(&right.created_at)
                    .then_with(|| left.id.cmp(&right.id))
            });
            if authority_groups.len() > limit {
                has_more_thread_groups = true;
                authority_groups.truncate(limit);
            }
        }
        let authority_group_members = Vec::new();
        let authority_group_ids = authority_groups
            .iter()
            .map(|group| group.id.clone())
            .collect::<Vec<_>>();
        // Integrity uses exact indexed counters. Collapsed parent rows do not
        // load member/outcome bodies; expansion owns its independent page.
        let group_counts = self
            .inner
            .store
            .count_group_members(&authority_group_ids)
            .await?;
        let thread_groups = authority_groups
            .iter()
            .filter(|group| !group.status.is_terminal() || include_terminal)
            .map(|group| SchedulerThreadGroupSnapshot {
                group: group.clone(),
                members_loaded: false,
                members: Vec::new(),
                outcomes: Vec::new(),
            })
            .collect::<Vec<_>>();

        let authority_thread_ids = authority_threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<Vec<_>>();
        let thread_dependencies = if query.include_job_details {
            self.inner
                .store
                .list_thread_projection_dependencies(
                    &authority_threads
                        .iter()
                        .map(|thread| (thread.id.clone(), thread.generation))
                        .collect::<Vec<_>>(),
                )
                .await?
        } else {
            Vec::new()
        };
        let mut dependencies_by_thread = HashMap::<String, Vec<_>>::new();
        for dependency in &thread_dependencies {
            dependencies_by_thread
                .entry(dependency.owner_id.clone())
                .or_default()
                .push(dependency.clone());
        }

        let mut outcomes_by_thread = if query.include_job_details {
            self.inner
                .store
                .list_thread_outcomes(&selected_thread_ids)
                .await?
        } else {
            Vec::new()
        }
        .into_iter()
        .map(|v| (v.thread_id.clone(), v))
        .collect::<HashMap<_, _>>();
        let owners = authority_threads
            .iter()
            .filter(|t| !t.lifecycle.is_terminal())
            .map(|t| (t.id.clone(), t.generation, t.revision))
            .collect::<Vec<_>>();
        let mut wait_heads = HashMap::new();
        for owners in owners.chunks(100) {
            for head in self
                .inner
                .store
                .thread_wait_heads(context_id, owners)
                .await?
            {
                wait_heads.insert(head.thread_id.clone(), head);
            }
        }
        let root_ids = all_threads
            .iter()
            .map(|thread| thread.root_turn_id.clone())
            .collect::<Vec<_>>();
        let root_intents = self
            .inner
            .store
            .event_input_previews(context_id, &root_ids)
            .await?
            .into_iter()
            .collect::<HashMap<_, _>>();
        let mut phase_flags = HashMap::new();
        for ids in selected_thread_ids.chunks(100) {
            for flag in self
                .inner
                .store
                .thread_activity_flags(context_id, ids)
                .await?
            {
                phase_flags.insert(flag.thread_id.clone(), flag);
            }
        }
        let thread_sources = self
            .scheduler_thread_sources(context_id, &all_threads)
            .await?;
        let mut threads = Vec::with_capacity(all_threads.len());
        for thread in all_threads {
            let outcome = outcomes_by_thread.remove(&thread.id);
            let pending_signals = pending_signals_by_thread
                .remove(&thread.id)
                .unwrap_or_default();
            let thread_activations = activations_by_thread.remove(&thread.id).unwrap_or_default();
            let schedules = schedules_by_thread.remove(&thread.id).unwrap_or_default();
            let dependencies = dependencies_by_thread
                .remove(&thread.id)
                .unwrap_or_default();
            let flag = phase_flags
                .get(&thread.id)
                .ok_or("Thread activity scope changed")?;
            let phase = crate::scheduler::snapshot::thread_phase_from_activity(
                &thread,
                flag.running,
                flag.runnable,
                flag.waiting,
            );
            threads.push(SchedulerThreadSnapshot {
                dependencies_loaded: query.include_job_details,
                wait_head: wait_heads.remove(&thread.id),
                dependencies: query.include_job_details.then(|| {
                    crate::scheduler::snapshot::current_thread_dependencies(&thread, dependencies)
                }),
                user_input_request: None,
                execution_model: None,
                execution_target: None,
                source: thread_sources.get(&thread.id).cloned(),
                response_annotations: None,
                intent: root_intents
                    .get(&thread.root_turn_id)
                    .cloned()
                    .or_else(|| {
                        schedules
                            .first()
                            .map(|schedule| schedule.intent.chars().take(1000).collect())
                    })
                    .or_else(|| {
                        authority_objectives
                            .iter()
                            .find(|objective| {
                                thread.supervision.origin_evaluation_id.is_none()
                                    && Some(&objective.id)
                                        == thread.supervision.supervisor_id.as_ref()
                            })
                            .map(|objective| {
                                objective.stated_objective.chars().take(1000).collect()
                            })
                    }),
                job_count: flag
                    .job_count
                    .max(thread_activations.iter().map(|a| a.jobs.len()).sum()),
                thread,
                phase,
                outcome,
                pending_signals,
                activations: thread_activations,
                schedules,
            });
        }
        self.attach_execution_models(context_id, &mut threads)
            .await?;
        let latest_job_targets = phase_flags
            .iter()
            .map(|(thread_id, flag)| (thread_id.clone(), flag.latest_job_target_id.clone()))
            .collect::<HashMap<_, _>>();
        self.attach_execution_targets(&mut threads, &latest_job_targets)
            .await?;
        self.attach_response_annotations(context_id, &mut threads)
            .await?;
        self.attach_user_input_requests(context_id, &mut threads)
            .await?;
        orphan_activations.extend(activations_by_thread.into_values().flatten());
        orphan_signals.extend(pending_signals_by_thread.into_values().flatten());
        orphan_approvals.extend(
            approval_by_job
                .values()
                .filter(|approval| approval.status.is_pending())
                .cloned(),
        );

        let process_admission = self.inner.orchestrator.activation_admission_snapshot();
        let process_activation_ids = process_admission
            .queued_activation_ids
            .iter()
            .chain(process_admission.in_flight_activation_ids.iter())
            .cloned()
            .collect::<Vec<_>>();
        let process_context_activations = if directory_head_loaded {
            self.inner
                .store
                .list_thread_activations_by_ids(context_id, &process_activation_ids)
                .await?
        } else {
            Vec::new()
        };
        let process_context_activation_ids = process_context_activations
            .iter()
            .map(|activation| activation.id.as_str())
            .collect::<HashSet<_>>();
        let context_loaded_queued = process_admission
            .queued_activation_ids
            .iter()
            .filter(|id| process_context_activation_ids.contains(id.as_str()))
            .count();
        let context_in_flight = process_admission
            .in_flight_activation_ids
            .iter()
            .filter(|id| process_context_activation_ids.contains(id.as_str()))
            .count();
        let context_deferred = exact_activation_counts
            .queued_activations
            .saturating_sub(context_loaded_queued);
        let mut dependencies = thread_dependencies;
        if query.include_job_details {
            dependencies.extend(
                self.inner
                    .store
                    .list_objective_projection_dependencies(
                        &authority_objectives
                            .iter()
                            .map(|goal| (goal.id.clone(), goal.generation))
                            .collect::<Vec<_>>(),
                    )
                    .await?,
            );
        }
        dependencies.sort_by(|left, right| left.id.cmp(&right.id));
        dependencies.dedup_by(|left, right| left.id == right.id);

        let objective_sources = self
            .scheduler_objective_sources(context_id, &authority_objectives)
            .await?;
        let now = chrono::Utc::now();
        let owners = authority_objectives
            .iter()
            .map(|o| {
                (
                    "objective".to_owned(),
                    o.id.clone(),
                    o.generation,
                    o.revision,
                )
            })
            .collect::<Vec<_>>();
        let mut objective_heads = if query.include_job_details {
            HashMap::new()
        } else {
            self.inner
                .store
                .scheduler_dependency_heads(context_id, &owners)
                .await?
                .into_iter()
                .map(|head| (head.owner_id.clone(), head))
                .collect::<HashMap<_, _>>()
        };
        if !query.include_job_details && objective_heads.len() != owners.len() {
            return Err("Objective directory scope changed".into());
        }
        let evaluation_ids = authority_objectives
            .iter()
            .filter_map(|o| o.active_evaluation_id.clone())
            .filter(|id| {
                !all_context_activations
                    .iter()
                    .any(|a| a.id == *id || a.root_turn_id == *id)
            })
            .collect::<Vec<_>>();
        let mut objective_activations = all_context_activations.clone();
        if !evaluation_ids.is_empty() {
            objective_activations.extend(
                self.inner
                    .store
                    .list_thread_activations_by_ids(context_id, &evaluation_ids)
                    .await?,
            );
            objective_activations.extend(
                self.inner
                    .store
                    .list_scheduler_thread_activations_by_roots(context_id, &evaluation_ids, 0)
                    .await?,
            );
        }
        let objective_snapshots = authority_objectives
            .iter()
            .filter(|objective| include_terminal || !objective.status.is_terminal())
            .take(limit)
            .map(|objective| {
                let objective_dependencies = dependencies
                    .iter()
                    .filter(|dependency| {
                        dependency.owner_kind == SchedulerDependencyOwnerKind::Objective
                            && dependency.owner_id == objective.id
                            && dependency.owner_generation == objective.generation
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                let active_evaluation = objective.active_evaluation_id.as_ref().and_then(|id| {
                    objective_activations
                        .iter()
                        .find(|activation| activation.id == *id || activation.root_turn_id == *id)
                        .cloned()
                });
                let head = objective_heads.remove(&objective.id);
                let mut readiness =
                    derive_objective_readiness(objective, &objective_dependencies, now);
                if head.as_ref().is_some_and(|head| head.pending)
                    && readiness == crate::scheduler::ObjectiveReadiness::Runnable
                {
                    readiness = crate::scheduler::ObjectiveReadiness::Waiting {
                        dependency_ids: Vec::new(),
                    };
                }
                SchedulerObjectiveSnapshot {
                    dependencies_loaded: query.include_job_details,
                    wait_head: head,
                    body_loaded: query.include_job_details,
                    objective: objective.clone(),
                    source: objective_sources.get(&objective.id).cloned(),
                    readiness,
                    dependencies: objective_dependencies,
                    active_evaluation,
                }
            })
            .collect::<Vec<_>>();

        let mut invariant_violations = if !query.include_job_details {
            self.scheduler_directory_invariants(
                context_id,
                &authority_objectives,
                &authority_threads,
                &all_context_activations,
                &authority_groups,
                &group_counts,
            )
            .await?
        } else {
            let authority_outcomes = self
                .inner
                .store
                .list_thread_outcomes(&authority_thread_ids)
                .await?;
            let mut invariant_objectives = authority_objectives.clone();
            let mut objective_ids = invariant_objectives
                .iter()
                .map(|goal| goal.id.clone())
                .collect::<HashSet<_>>();
            for thread in &authority_threads {
                if thread.supervision.supervisor_kind
                    == crate::memory::ThreadSupervisorKind::Objective
                {
                    if let Some(id) = &thread.supervision.supervisor_id {
                        if objective_ids.insert(id.clone()) {
                            if let Some(goal) = self
                                .inner
                                .store
                                .get_objective(id)
                                .await?
                                .filter(|goal| goal.context_id == context_id)
                            {
                                invariant_objectives.push(goal);
                            }
                        }
                    }
                }
            }
            let mut invariant_violations =
                crate::scheduler::domain::audit_scheduler_invariants_with_group_counts(
                    SchedulerInvariantInput {
                        objectives: &invariant_objectives,
                        threads: &authority_threads,
                        activations: &all_context_activations,
                        outcomes: &authority_outcomes,
                        groups: &authority_groups,
                        group_members: &authority_group_members,
                        dependencies: &dependencies,
                    },
                    &group_counts,
                );
            let requested_barrier_event_ids = authority_groups
                .iter()
                .filter_map(|group| group.barrier_event_id.as_ref())
                .cloned()
                .collect::<Vec<_>>();
            let barrier_event_ids = if requested_barrier_event_ids.is_empty() {
                HashSet::new()
            } else {
                self.inner
                    .store
                    .query(QueryFilter {
                        event_ids: requested_barrier_event_ids,
                        ..QueryFilter::default()
                    })
                    .await?
                    .into_iter()
                    .map(|event| event.id)
                    .collect::<HashSet<_>>()
            };
            invariant_violations.extend(crate::recovery::SchedulerReconciler::audit_supervision(
                &invariant_objectives,
                &authority_threads,
                &all_context_activations,
                &authority_groups,
                &barrier_event_ids,
            ));
            invariant_violations
        };
        invariant_violations.extend(orphan_activations.iter().map(|snapshot| {
            SchedulerInvariantViolation {
                severity: SchedulerInvariantSeverity::Error,
                code: SchedulerInvariantCode::OrphanActivation,
                entity_kind: "thread_activation".to_string(),
                entity_id: snapshot.activation.id.clone(),
                detail: format!(
                    "Activation '{}' has no selected Thread for root '{}'",
                    snapshot.activation.id, snapshot.activation.root_turn_id
                ),
            }
        }));
        invariant_violations.extend(orphan_signals.iter().map(|signal| {
            SchedulerInvariantViolation {
                severity: SchedulerInvariantSeverity::Error,
                code: SchedulerInvariantCode::OrphanSignal,
                entity_kind: "thread_signal".to_string(),
                entity_id: signal.id.clone(),
                detail: format!(
                    "Pending Signal '{}' has no live Thread route '{}'",
                    signal.id, signal.thread_id
                ),
            }
        }));
        invariant_violations.extend(orphan_jobs.iter().map(|snapshot| {
            SchedulerInvariantViolation {
                severity: SchedulerInvariantSeverity::Error,
                code: SchedulerInvariantCode::OrphanExecutionJob,
                entity_kind: "execution_job".to_string(),
                entity_id: snapshot.job.id.clone(),
                detail: format!(
                    "Execution Job '{}' has no live Activation route '{}'",
                    snapshot.job.id, snapshot.job.activation_id
                ),
            }
        }));
        invariant_violations.extend(orphan_approvals.iter().map(|approval| {
            SchedulerInvariantViolation {
                severity: SchedulerInvariantSeverity::Error,
                code: SchedulerInvariantCode::OrphanApproval,
                entity_kind: "approval".to_string(),
                entity_id: approval.id.clone(),
                detail: format!(
                    "Pending Approval '{}' has no live Execution Job route '{}'",
                    approval.id, approval.job_id
                ),
            }
        }));
        invariant_violations.sort();
        invariant_violations.dedup();
        let deliveries = authority_threads
            .iter()
            .filter(|thread| thread.delivery_status != crate::memory::DeliveryStatus::None)
            .map(|thread| SchedulerDeliverySnapshot {
                thread_id: thread.id.clone(),
                session_id: thread.session_id.clone(),
                generation: thread.generation,
                status: thread.delivery_status,
                event_id: thread.delivery_event_id.clone(),
                updated_at: thread.updated_at,
            })
            .collect::<Vec<_>>();
        let summary = SchedulerSummary {
            open_threads: exact_open_threads,
            pending_signals: exact_activation_counts.pending_signals,
            queued_activations: exact_activation_counts.queued_activations,
            running_activations: exact_activation_counts.running_activations,
            active_jobs: exact_job_counts.active_jobs,
            waiting_approval_jobs: exact_job_counts.waiting_approval_jobs,
            pending_approvals: exact_pending_approvals,
            active_schedules: exact_active_schedules,
            deferred_activations: context_deferred,
            runnable_objectives: exact_objective_counts.runnable_objectives,
            waiting_objectives: exact_objective_counts.waiting_objectives,
            invariant_violations: invariant_violations.len(),
        };
        Ok(SchedulerSnapshot {
            context_id: context_id.to_string(),
            generated_at: chrono::Utc::now(),
            summary,
            detail_bounds: SchedulerDetailBounds {
                directory_head_loaded,
                collection: query.collection,
                invariant_details_complete: query.include_job_details,
                bodies_loaded: query.include_job_details,
                limit,
                has_more_sessions,
                has_more_objectives,
                has_more_threads,
                has_more_history,
                next_history_cursor,
                next_thread_cursor,
                next_objective_cursor,
                next_schedule_cursor,
                has_more_activations,
                has_more_signals: has_more_signals
                    || threads
                        .iter()
                        .any(|t| t.activations.iter().any(|a| a.signals.len() >= 64)),
                has_more_jobs,
                has_more_approvals,
                has_more_schedules: has_more_schedules
                    || threads.iter().any(|t| t.schedules.len() >= 32),
                has_more_thread_groups,
            },
            admission: SchedulerAdmissionSnapshot {
                process: process_admission,
                context_durable_queued: exact_activation_counts.queued_activations,
                context_durable_running: exact_activation_counts.running_activations,
                context_loaded_queued,
                context_in_flight,
                context_deferred,
            },
            event_writer: self.inner.orchestrator.durable_event_writer_metrics(),
            model_provider: self.inner.orchestrator.model_provider_metrics(),
            context_capacity: self.inner.orchestrator.context_capacity_metrics(),
            contexts: vec![context],
            sessions,
            objectives: objective_snapshots,
            schedules,
            threads,
            thread_groups,
            deliveries,
            // Internal scheduler Signals are not outboxes. The remaining
            // external transports expose their own authoritative stores; the
            // unified adapter is intentionally empty until those records are
            // lowered to the common cross-boundary envelope.
            external_outboxes: Vec::new(),
            invariant_violations,
            orphan_activations,
            orphan_signals,
            orphan_jobs,
            orphan_approvals,
            pending_approvals,
        })
    }
}
