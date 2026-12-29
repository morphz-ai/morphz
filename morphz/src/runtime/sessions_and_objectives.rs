use super::*;

impl MorphzRuntime {
    pub async fn create_session(&self, session: NewSession) -> Result<SessionRecord, RuntimeError> {
        let principal = self
            .ensure_principal(PrincipalAssertion {
                principal_id: self.inner.identity.principal_id.clone(),
                provider_id: RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID.to_string(),
                assurance: "runtime-default".to_string(),
                display_name: None,
            })
            .await?;
        let session = self
            .inner
            .store
            .create_session_for_principal(session, &principal.id)
            .await?;
        self.inner
            .orchestrator
            .register_session_context(&session.id, &session.context_id);
        self.inner
            .permissions
            .set_session_agent(&session.id, &session.agent_id);
        let bindings = self
            .inner
            .store
            .list_session_principals(&session.id)
            .await
            .unwrap_or_default();
        self.inner.permissions.set_session_sole_principal(
            &session.id,
            (bindings.len() == 1).then(|| bindings[0].principal_id.as_str()),
        );
        Ok(session)
    }

    pub async fn create_session_for_principal(
        &self,
        session: NewSession,
        assertion: PrincipalAssertion,
    ) -> Result<SessionRecord, RuntimeError> {
        self.create_session_for_principal_with_evaluation(
            session,
            assertion,
            crate::memory::InitialSessionEvaluation::default(),
        )
        .await
    }

    pub async fn validate_initial_session_evaluation(
        &self,
        evaluation: crate::memory::InitialSessionEvaluation,
    ) -> Result<crate::memory::InitialSessionEvaluation, RuntimeError> {
        let selection = self
            .validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: evaluation.model_alias,
                    reasoning_effort: evaluation
                        .reasoning_effort
                        .map(|effort| effort.as_str().to_string()),
                },
                None,
            )
            .await?;
        Ok(crate::memory::InitialSessionEvaluation {
            model_alias: selection.model,
            reasoning_effort: evaluation.reasoning_effort,
        })
    }

    /// No Session is visible without its selected defaults and Principal.
    /// Duplicate creation never updates an existing Session's live policy.
    pub async fn create_session_for_principal_with_evaluation(
        &self,
        session: NewSession,
        assertion: PrincipalAssertion,
        evaluation: crate::memory::InitialSessionEvaluation,
    ) -> Result<SessionRecord, RuntimeError> {
        self.create_session_for_principal_with_options(
            session,
            assertion,
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: SessionContextSharing::Shared,
            },
        )
        .await
    }

    /// No Session is visible without its selected defaults, sharing policy
    /// and Principal. Duplicate creation never updates an existing Session's
    /// live policy.
    pub async fn create_session_for_principal_with_options(
        &self,
        session: NewSession,
        assertion: PrincipalAssertion,
        options: crate::memory::InitialSessionOptions,
    ) -> Result<SessionRecord, RuntimeError> {
        let principal = self.ensure_principal(assertion).await?;
        let evaluation = self
            .validate_initial_session_evaluation(options.evaluation)
            .await?;
        let session = self
            .inner
            .store
            .create_session_for_principal_with_options(
                session,
                &principal.id,
                crate::memory::InitialSessionOptions {
                    evaluation,
                    context_sharing: options.context_sharing,
                },
            )
            .await?;
        self.inner
            .orchestrator
            .register_session_context(&session.id, &session.context_id);
        self.inner
            .permissions
            .set_session_agent(&session.id, &session.agent_id);
        let bindings = self
            .inner
            .store
            .list_session_principals(&session.id)
            .await
            .unwrap_or_default();
        self.inner.permissions.set_session_sole_principal(
            &session.id,
            (bindings.len() == 1).then(|| bindings[0].principal_id.as_str()),
        );
        Ok(session)
    }

    pub async fn get_session(&self, id: &str) -> Result<Option<SessionRecord>, RuntimeError> {
        self.inner.store.get_session(id).await
    }

    pub async fn list_sessions(&self, archived: bool) -> Result<Vec<SessionRecord>, RuntimeError> {
        self.inner.store.list_sessions(archived).await
    }

    pub async fn list_context_sessions(
        &self,
        context_id: &str,
        archived: bool,
    ) -> Result<Vec<SessionRecord>, RuntimeError> {
        self.inner
            .store
            .list_context_sessions(context_id, archived)
            .await
    }

    pub async fn update_session(
        &self,
        id: &str,
        mut update: SessionUpdate,
    ) -> Result<Option<SessionRecord>, RuntimeError> {
        if matches!(
            update.permission_mode,
            Some(Some(crate::permission::PermissionMode::Custom))
        ) {
            return Err(
                "Session permission presets do not accept custom mode without a complete custom policy"
                    .into(),
            );
        }
        // New preset controls and legacy Sandbox-only clients are mutually
        // exclusive. Whichever policy surface is explicitly changed becomes
        // authoritative, preventing a stale hidden override from winning.
        match (
            update.permission_mode.is_some(),
            update.sandbox_mode.is_some(),
        ) {
            (true, false) => update.sandbox_mode = Some(None),
            (false, true) => update.permission_mode = Some(None),
            _ => {}
        }
        let previous = self.inner.store.get_session(id).await?;
        let updated = self.inner.store.update_session(id, update).await?;
        if let (Some(previous), Some(current)) = (previous.as_ref(), updated.as_ref()) {
            if previous.status != current.status
                || previous.permission_mode != current.permission_mode
                || previous.sandbox_mode != current.sandbox_mode
            {
                self.invalidate_cognitive_versions();
            }
            self.inner
                .permissions
                .set_session_agent(&current.id, &current.agent_id);
            self.inner
                .permissions
                .set_session_permission_mode(&current.id, current.permission_mode);
            self.inner
                .permissions
                .set_session_sandbox_mode(&current.id, current.sandbox_mode);
            if previous.model_alias != current.model_alias
                || previous.reasoning_effort != current.reasoning_effort
            {
                self.publish_session_evaluation_policy_changed(previous, current)
                    .await?;
            }
            if previous.permission_mode != current.permission_mode
                || previous.sandbox_mode != current.sandbox_mode
            {
                self.publish_session_permission_policy_changed(previous, current)
                    .await?;
            }
        }
        Ok(updated)
    }

    pub async fn set_session_context_sharing(
        &self,
        id: &str,
        sharing: SessionContextSharing,
    ) -> Result<Option<SessionRecord>, RuntimeError> {
        let updated = self
            .inner
            .store
            .set_session_context_sharing(id, sharing)
            .await?;
        if updated.is_some() {
            self.invalidate_cognitive_versions();
        }
        Ok(updated)
    }

    pub async fn touch_session(
        &self,
        id: &str,
        timestamp: chrono::DateTime<chrono::Utc>,
    ) -> Result<(), RuntimeError> {
        self.inner.store.touch_session(id, timestamp).await
    }

    pub async fn create_delegation(
        &self,
        delegation: NewDelegation,
    ) -> Result<DelegationRecord, RuntimeError> {
        self.inner.store.create_delegation(delegation).await
    }

    pub async fn get_delegation(&self, id: &str) -> Result<Option<DelegationRecord>, RuntimeError> {
        self.inner.store.get_delegation(id).await
    }

    pub async fn list_delegations(&self) -> Result<Vec<DelegationRecord>, RuntimeError> {
        self.query_delegations(DelegationFilter {
            include_terminal: true,
            newest_first: true,
            limit: Some(500),
            ..Default::default()
        })
        .await
    }

    pub async fn query_delegations(
        &self,
        filter: DelegationFilter,
    ) -> Result<Vec<DelegationRecord>, RuntimeError> {
        self.inner.store.list_delegations(filter).await
    }

    pub async fn delegation_page(
        &self,
        query: &crate::memory::delegation_page::DelegationPageQuery,
    ) -> Result<crate::memory::delegation_page::DelegationPage, RuntimeError> {
        self.inner.store.read_delegation_page(query).await
    }

    pub async fn sealed_fork_summary(
        &self,
        delegation: &DelegationRecord,
    ) -> Result<
        Option<crate::orchestrator::context::cognitive_version::SealedForkSummary>,
        RuntimeError,
    > {
        if delegation.context_scope != "cognitive_sealed" {
            return Ok(None);
        }
        let Some(versions) = self.inner.versions.as_deref() else {
            return Ok(None);
        };
        match versions.sealed_fork_summary(delegation).await {
            Ok(summary) => Ok(summary),
            Err(error) => {
                tracing::warn!(
                    event_code = "runtime.sealed_fork.summary_unavailable",
                    delegation_id = %delegation.id,
                    error = %error,
                    "Sealed fork summary unavailable"
                );
                Ok(None)
            }
        }
    }

    pub async fn inspect_sealed_fork(
        &self,
        delegation: &DelegationRecord,
        include_result: bool,
    ) -> Result<crate::orchestrator::context::cognitive_version::SealedForkDetail, RuntimeError>
    {
        let Some(versions) = self.inner.versions.as_deref() else {
            return Ok(
                crate::orchestrator::context::cognitive_version::SealedForkDetail::unavailable(
                    delegation,
                ),
            );
        };
        versions
            .sealed_fork_detail(delegation, include_result)
            .await
    }

    pub async fn update_delegation_status(
        &self,
        id: &str,
        status: DelegationStatus,
        result_event_id: Option<&str>,
    ) -> Result<Option<DelegationRecord>, RuntimeError> {
        self.inner
            .store
            .update_delegation_status(id, status, result_event_id)
            .await
    }

    pub async fn create_objective(
        &self,
        objective: NewObjective,
    ) -> Result<ObjectiveRecord, RuntimeError> {
        Box::pin(self.create_objective_with_initial_events(objective, Vec::new())).await
    }

    /// Atomically creates a schedulable Objective and its immutable
    /// initialization facts before the first Evaluation can be claimed.
    pub async fn create_objective_with_initial_events(
        &self,
        mut objective: NewObjective,
        events: Vec<Event>,
    ) -> Result<ObjectiveRecord, RuntimeError> {
        let session = self.get_session(&objective.coordinator_session_id).await?;
        let selection = self
            .validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: objective.model_alias,
                    reasoning_effort: objective.reasoning_effort,
                },
                session
                    .as_ref()
                    .and_then(|session| session.model_alias.as_deref()),
            )
            .await?;
        objective.model_alias = selection.model;
        objective.reasoning_effort = selection.reasoning_effort;
        // Creation can synchronously dispatch the first Evaluation. Keep that
        // supervisor future off the caller's stack across API/SDK wrappers.
        Box::pin(
            self.inner
                .objective_supervisor
                .create_with_initial_events(objective, events),
        )
        .await
    }

    /// Atomically creates a schedulable Objective and binds one exact Harness
    /// package before its first Evaluation can be claimed.
    pub async fn create_objective_with_harness(
        &self,
        objective: NewObjective,
        harness_id: &str,
        harness_version: &str,
    ) -> Result<(ObjectiveRecord, HarnessBinding), RuntimeError> {
        self.create_objective_with_harness_and_initial_events(
            objective,
            harness_id,
            harness_version,
            Vec::new(),
        )
        .await
    }

    /// Atomically creates an Objective, caller-supplied initialization facts,
    /// and the exact Harness binding used by every Evaluation.
    pub async fn create_objective_with_harness_and_initial_events(
        &self,
        objective: NewObjective,
        harness_id: &str,
        harness_version: &str,
        mut events: Vec<Event>,
    ) -> Result<(ObjectiveRecord, HarnessBinding), RuntimeError> {
        let harness = self
            .inner
            .harness_registry
            .get_for_new_work(harness_id, harness_version)
            .ok_or_else(|| format!("Harness '{harness_id}@{harness_version}' is not registered"))?;
        let (binding, event) = objective_harness_binding_event(
            &objective.context_id,
            &objective.id,
            harness.as_ref(),
        )?;
        events.push(event);
        let created = self
            .create_objective_with_initial_events(objective, events)
            .await?;
        Ok((created, binding))
    }

    pub fn harnesses(&self) -> Vec<HarnessDescriptor> {
        self.inner.harness_registry.discovery_descriptors()
    }

    pub fn retained_harnesses(&self) -> Vec<HarnessDescriptor> {
        self.inner.harness_registry.retained_descriptors()
    }

    pub async fn collect_unused_harnesses(&self) -> Result<Vec<HarnessDescriptor>, RuntimeError> {
        collect_unused_harnesses(self.inner.store.as_ref(), &self.inner.harness_registry).await
    }

    pub async fn register_harness_package(
        &self,
        package: HarnessPackage,
    ) -> Result<Arc<HarnessPackage>, RuntimeError> {
        persist_harness_package(self.inner.store.as_ref(), &package).await?;
        let installed = self.inner.harness_registry.register_package(package)?;
        if let Err(error) = self.collect_unused_harnesses().await {
            tracing::warn!(%error,
                event_code = "runtime.harness.collection_failed",
                "Harness collection deferred after installation; installed executables preserved");
        }
        Ok(installed)
    }

    /// Binds one exact installed package to an Objective. The v1 binding is
    /// immutable and inherited by every Evaluation of that Objective.
    pub async fn bind_objective_harness(
        &self,
        objective_id: &str,
        harness_id: &str,
        harness_version: &str,
    ) -> Result<HarnessBinding, RuntimeError> {
        let objective = self
            .get_objective(objective_id)
            .await?
            .ok_or_else(|| format!("Objective '{objective_id}' does not exist"))?;
        if let Some(existing) = load_objective_harness_binding(
            self.inner.store.as_ref(),
            &objective.context_id,
            objective_id,
        )
        .await?
        {
            if existing.harness_id == harness_id && existing.harness_version == harness_version {
                return Ok(existing);
            }
            return Err(format!(
                "Objective '{objective_id}' is already bound and cannot be rebound"
            )
            .into());
        }
        let harness = self
            .inner
            .harness_registry
            .get_for_new_work(harness_id, harness_version)
            .ok_or_else(|| format!("Harness '{harness_id}@{harness_version}' is not registered"))?;
        persist_objective_harness_binding(
            self.inner.store.as_ref(),
            &objective.context_id,
            objective_id,
            harness.as_ref(),
        )
        .await
    }

    pub async fn objective_harness_binding(
        &self,
        objective_id: &str,
    ) -> Result<Option<HarnessBinding>, RuntimeError> {
        let Some(objective) = self.get_objective(objective_id).await? else {
            return Ok(None);
        };
        load_objective_harness_binding(
            self.inner.store.as_ref(),
            &objective.context_id,
            objective_id,
        )
        .await
    }

    /// Returns the exact Primary Harness selected for one concrete
    /// Evaluation. Objective defaults are deliberately not synthesized here:
    /// callers can distinguish an inherited default from the authoritative
    /// Evaluation-scoped binding that was actually evaluated.
    pub async fn evaluation_harness_binding(
        &self,
        evaluation_id: &str,
    ) -> Result<Option<HarnessBinding>, RuntimeError> {
        load_evaluation_harness_binding(self.inner.store.as_ref(), evaluation_id).await
    }

    pub async fn get_objective_preview(
        &self,
        id: &str,
    ) -> Result<Option<ObjectiveRecord>, RuntimeError> {
        self.inner.store.get_objective_preview(id).await
    }

    pub async fn get_objective(&self, id: &str) -> Result<Option<ObjectiveRecord>, RuntimeError> {
        self.inner.objective_supervisor.get(id).await
    }

    /// One operator-owned directory page; no sibling or child expansion.
    pub async fn activity_collection_page(
        &self,
        query: &crate::memory::activity_page::ActivityPageQuery,
    ) -> Result<crate::memory::activity_page::ActivityPage, RuntimeError> {
        self.inner.store.read_activity_page(query).await
    }
    pub async fn list_context_objectives(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<Vec<ObjectiveRecord>, RuntimeError> {
        self.inner
            .objective_supervisor
            .list(context_id, include_terminal)
            .await
    }

    pub async fn edit_objective(
        &self,
        id: &str,
        expected_revision: u64,
        stated_objective: &str,
    ) -> Result<ObjectiveMutation, RuntimeError> {
        self.inner
            .objective_supervisor
            .edit(id, expected_revision, stated_objective)
            .await
    }

    pub async fn update_objective_state(
        &self,
        id: &str,
        expected_revision: u64,
        status: ObjectiveStatus,
        wait_condition: Option<ObjectiveWaitCondition>,
        reason: Option<&str>,
    ) -> Result<ObjectiveMutation, RuntimeError> {
        self.inner
            .objective_supervisor
            .update_state(id, expected_revision, status, wait_condition, reason)
            .await
    }

    pub async fn pause_objective(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ObjectiveMutation, RuntimeError> {
        let current = self
            .get_objective(id)
            .await?
            .ok_or_else(|| format!("Objective '{id}' does not exist"))?;
        let active_evaluation_id = current.active_evaluation_id.clone();
        let mutation = self
            .update_objective_state(
                id,
                expected_revision,
                ObjectiveStatus::Paused,
                None,
                Some(reason),
            )
            .await?;
        if matches!(&mutation, ObjectiveMutation::Updated(_)) {
            let mut cancellation_error = None;
            if let Some(evaluation_id) = active_evaluation_id {
                cancellation_error = self
                    .inner
                    .orchestrator
                    .cancel_objective_evaluation(
                        &current.id,
                        &evaluation_id,
                        Some(current.generation),
                    )
                    .await
                    .err();
            }
            self.inner
                .objective_supervisor
                .reconcile_context(&current.context_id)
                .await?;
            if let Some(error) = cancellation_error {
                return Err(error);
            }
        }
        Ok(mutation)
    }

    pub async fn resume_objective(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ObjectiveMutation, RuntimeError> {
        let _current = self
            .get_objective(id)
            .await?
            .ok_or_else(|| format!("Objective '{id}' does not exist"))?;
        self.update_objective_state(
            id,
            expected_revision,
            ObjectiveStatus::Active,
            None,
            Some(reason),
        )
        .await
    }

    pub async fn cancel_objective(
        &self,
        id: &str,
        expected_revision: u64,
        reason: &str,
    ) -> Result<ObjectiveMutation, RuntimeError> {
        let current = self
            .get_objective(id)
            .await?
            .ok_or_else(|| format!("Objective '{id}' does not exist"))?;
        let active_evaluation_id = current.active_evaluation_id.clone();
        let mutation = self
            .update_objective_state(
                id,
                expected_revision,
                ObjectiveStatus::Cancelled,
                None,
                Some(reason),
            )
            .await?;
        if matches!(&mutation, ObjectiveMutation::Updated(_)) {
            let mut cancellation_error = None;
            if let Some(evaluation_id) = active_evaluation_id {
                cancellation_error = self
                    .inner
                    .orchestrator
                    .cancel_objective_evaluation(
                        &current.id,
                        &evaluation_id,
                        Some(current.generation),
                    )
                    .await
                    .err();
            }
            self.inner
                .objective_supervisor
                .reconcile_context(&current.context_id)
                .await?;
            if let Some(error) = cancellation_error {
                return Err(error);
            }
        }
        Ok(mutation)
    }

    /// Cancel a Delegation and every active descendant it spawned. The requested root's parent
    /// is woken with a terminal delegate Observation so an attached evaluation cannot remain
    /// suspended forever.
    pub async fn cancel_delegation_tree(
        &self,
        id: &str,
    ) -> Result<Vec<DelegationRecord>, RuntimeError> {
        let root = self
            .inner
            .store
            .get_delegation(id)
            .await?
            .ok_or_else(|| format!("Delegation '{}' does not exist", id))?;
        let mut pending_sessions = vec![root.child_session_id.clone()];
        let mut selected = vec![root.clone()];
        let mut visited = std::collections::HashSet::new();
        while let Some(parent_session_id) = pending_sessions.pop() {
            let mut cursor: Option<(chrono::DateTime<chrono::Utc>, String)> = None;
            loop {
                let delegations = self
                    .inner
                    .store
                    .list_delegations(DelegationFilter {
                        parent_session_id: Some(parent_session_id.clone()),
                        include_terminal: true,
                        newest_first: true,
                        after_updated_at: cursor.as_ref().map(|(updated_at, _)| *updated_at),
                        after_id: cursor.as_ref().map(|(_, id)| id.clone()),
                        limit: Some(500),
                        ..Default::default()
                    })
                    .await?;
                if delegations.is_empty() {
                    break;
                }
                cursor = delegations
                    .last()
                    .map(|delegation| (delegation.updated_at, delegation.id.clone()));
                let page_is_full = delegations.len() == 500;
                for delegation in delegations {
                    if !visited.insert(delegation.id.clone()) {
                        continue;
                    }
                    pending_sessions.push(delegation.child_session_id.clone());
                    selected.push(delegation);
                }
                if !page_is_full {
                    break;
                }
            }
        }

        // Stop leaves before ancestors so a descendant cannot enqueue more work while its parent
        // is being cancelled.
        let mut cancelled = Vec::new();
        let mut cancel_root = false;
        for delegation in selected.into_iter().rev() {
            if matches!(
                delegation.status,
                DelegationStatus::Completed
                    | DelegationStatus::Failed
                    | DelegationStatus::Cancelled
            ) {
                continue;
            }
            self.cancel_session_durable(
                &delegation.child_session_id,
                "Delegation tree was cancelled by its supervisor",
            )
            .await?;
            if delegation.id == root.id {
                cancel_root = true;
                continue;
            }
            if let Some(updated) = self
                .inner
                .store
                .update_delegation_status(&delegation.id, DelegationStatus::Cancelled, None)
                .await?
            {
                if updated.context_scope == "cognitive_sealed" {
                    if let Some(v) = self.inner.versions.as_ref() {
                        let _ = v.cancels.send(updated.id.clone());
                    }
                }
                cancelled.push(updated);
            }
        }

        if cancel_root {
            let cancelled_event = Event::new(
                format!(
                    "delegation_cancelled_{}_{}",
                    root.id,
                    chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
                ),
                "System-Delegation".to_string(),
                crate::event::TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                vec![
                    ("context_id".to_string(), json!(root.parent_context_id)),
                    ("session_id".to_string(), json!(root.parent_session_id)),
                    ("delegation_id".to_string(), json!(root.id)),
                    ("tool_name".to_string(), json!("delegate")),
                    ("tool_status".to_string(), json!("cancelled")),
                    (
                        "text".to_string(),
                        json!(json!({
                            "delegation_id": id,
                            "status": "cancelled",
                            "cancelled_descendants": cancelled.len(),
                            "guidance": "Delegation was cancelled; continue from the current evidence or explain the cancellation to the user."
                        })
                        .to_string()),
                    ),
                ]
                .into_iter()
                .collect(),
            );
            if self
                .inner
                .orchestrator
                .commit_delegation_return(&root, cancelled_event)
                .await?
            {
                if root.context_scope == "cognitive_sealed" {
                    if let Some(v) = self.inner.versions.as_ref() {
                        let _ = v.cancels.send(root.id.clone());
                    }
                }
                cancelled.push(
                    self.inner
                        .store
                        .get_delegation(&root.id)
                        .await?
                        .ok_or_else(|| format!("Delegation '{}' does not exist", root.id))?,
                );
            }
        }
        Ok(cancelled)
    }

    pub async fn event_tail_checkpoint(
        &self,
    ) -> Result<crate::memory::event_tail::EventTailCursor, RuntimeError> {
        self.inner.store.event_tail_checkpoint().await
    }
    pub async fn read_event_tail_page(
        &self,
        cursor: &crate::memory::event_tail::EventTailCursor,
        limit: usize,
    ) -> Result<crate::memory::event_tail::EventTailPage, RuntimeError> {
        self.inner.store.read_event_tail_page(cursor, limit).await
    }
    pub fn subscribe_event_changes(
        &self,
    ) -> Result<tokio::sync::watch::Receiver<u64>, RuntimeError> {
        self.inner.store.subscribe_event_changes()
    }

    pub async fn query_events(&self, filter: QueryFilter) -> Result<Vec<Event>, RuntimeError> {
        self.inner.store.query(filter).await
    }

    pub async fn lane_message_chunk(
        &self,
        session: &str,
        principal: Option<&str>,
        lane: &str,
        entry: &str,
        event: &str,
        offset: i64,
    ) -> Result<Option<crate::lane::MessageChunk>, RuntimeError> {
        self.inner
            .store
            .lane_message_chunk(session, principal, lane, entry, event, offset)
            .await
    }
    pub async fn session_event_sequence(
        &self,
        session_id: &str,
    ) -> Result<Option<u64>, RuntimeError> {
        self.inner.store.session_event_sequence(session_id).await
    }
    pub async fn lane_root_route(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::lane::LaneRootRoute>, RuntimeError> {
        self.inner
            .store
            .lane_root_route(session_id, root_turn_id)
            .await
    }

    pub async fn query_scoped_session_timeline(
        &self,
        session_id: &str,
        principal_scope: Option<&str>,
        scope: &crate::lane::TimelineScope,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
        text_only: bool,
    ) -> Result<Vec<SessionTimelineItem>, RuntimeError> {
        let mut entries = self
            .inner
            .store
            .query_scoped_session_timeline(
                session_id,
                principal_scope,
                scope,
                before,
                limit,
                text_only,
            )
            .await?;
        self.resolve_timeline_inputs(session_id, &mut entries)
            .await?;
        Ok(entries)
    }

    pub async fn session_lane(
        &self,
        session_id: &str,
        principal_scope: Option<&str>,
        lane_id: &str,
    ) -> Result<Option<crate::lane::LaneDescriptor>, RuntimeError> {
        self.inner
            .store
            .session_lane(session_id, principal_scope, lane_id)
            .await
    }

    pub async fn session_lanes(
        &self,
        session_id: &str,
        principal_scope: Option<&str>,
        source_key: Option<&str>,
        before: Option<&crate::lane::LaneCursor>,
        limit: usize,
    ) -> Result<Vec<crate::lane::LaneDescriptor>, RuntimeError> {
        self.inner
            .store
            .session_lanes(session_id, principal_scope, source_key, before, limit)
            .await
    }

    /// Read one bounded page of the Runtime-owned Session message timeline.
    /// The caller must authorize the Session; a domain embedding multiple
    /// projects in one Session must separately authorize every input root.
    pub async fn query_session_timeline(
        &self,
        session_id: &str,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<SessionTimelineItem>, RuntimeError> {
        let mut entries = self
            .inner
            .store
            .query_session_timeline(session_id, before, limit)
            .await?;
        self.resolve_timeline_inputs(session_id, &mut entries)
            .await?;
        Ok(entries)
    }

    /// Message pages seek past metadata-only recovery notices in the store.
    /// Preserve the same exact input provenance and authorization boundary.
    pub async fn query_session_text_timeline(
        &self,
        session_id: &str,
        before: Option<&SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<SessionTimelineItem>, RuntimeError> {
        let mut entries = self
            .inner
            .store
            .query_session_text_timeline(session_id, before, limit)
            .await?;
        self.resolve_timeline_inputs(session_id, &mut entries)
            .await?;
        Ok(entries)
    }

    /// Exact publication identity uses the existing timeline primary key, not
    /// an unbounded Event / history scan. Reading never starts or replays work.
    pub async fn session_timeline_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<SessionTimelineItem>, RuntimeError> {
        let Some(mut entry) = self
            .inner
            .store
            .session_timeline_entry(session_id, entry_id)
            .await?
        else {
            return Ok(None);
        };
        self.resolve_timeline_inputs(session_id, std::slice::from_mut(&mut entry))
            .await?;
        Ok(Some(entry))
    }

    pub(in crate::runtime) async fn resolve_timeline_inputs(
        &self,
        session_id: &str,
        entries: &mut [SessionTimelineItem],
    ) -> Result<(), RuntimeError> {
        let mut resolved = HashMap::new();
        for entry in entries {
            let event = &entry.event;
            if let Some(input) = entry.root_event.as_ref().filter(|input| {
                crate::event::is_input_event(input)
                    && input.id == entry.root_turn_id
                    && input
                        .payload
                        .get("session_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(session_id)
                    && ["context_id", "principal_id"].into_iter().all(|key| {
                        event
                            .payload
                            .get(key)
                            .and_then(serde_json::Value::as_str)
                            .is_none_or(|value| {
                                input.payload.get(key).and_then(serde_json::Value::as_str)
                                    == Some(value)
                            })
                    })
            }) {
                entry.input_event = Some(input.clone());
                continue;
            }
            let key = (
                entry.root_turn_id.clone(),
                event
                    .payload
                    .get("context_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
                event
                    .payload
                    .get("principal_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
                event
                    .payload
                    .get("thread_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
            );
            if !resolved.contains_key(&key) {
                resolved.insert(
                    key.clone(),
                    self.session_event_input(session_id, event).await?,
                );
            }
            entry.input_event = resolved.get(&key).cloned().flatten();
        }
        Ok(())
    }

    /// Resolve public output to its actual authenticated input. Synthetic
    /// execution roots remain unchanged; Thread / Goal ownership is proved by
    /// the same bounded Runtime provenance used by scheduler reads.
    pub async fn session_event_input(
        &self,
        session_id: &str,
        event: &Event,
    ) -> Result<Option<Event>, RuntimeError> {
        let field = |name: &str| event.payload.get(name).and_then(serde_json::Value::as_str);
        if field("session_id") != Some(session_id) {
            return Ok(None);
        }
        if crate::event::is_input_event(event) {
            return Ok(Some(event.clone()));
        }
        let Some(root) = ["root_turn_id", "trigger_event_id", "source_turn_id"]
            .into_iter()
            .find_map(|key| crate::memory::causal_payload_string(event, key))
        else {
            return Ok(None);
        };
        if event.topic == "chat/reply" && field("delivery_kind") == Some("thread_delivery") {
            return self.delivery_input(session_id, event).await;
        }
        self.execution_root_input(
            session_id,
            field("context_id"),
            root,
            field("thread_id"),
            field("principal_id"),
        )
        .await
    }

    /// A Delivery has a synthetic publication root. Never attribute the whole
    /// reply to the newest input, or even to the first covered Thread: every
    /// committed result must prove the same authenticated initiating input.
    async fn delivery_input(
        &self,
        session_id: &str,
        event: &Event,
    ) -> Result<Option<Event>, RuntimeError> {
        let field = |key: &str| event.payload.get(key).and_then(serde_json::Value::as_str);
        let (Some(context), Some(covers)) = (
            field("context_id"),
            event
                .payload
                .get("covers")
                .and_then(serde_json::Value::as_array),
        ) else {
            return Ok(None);
        };
        let limit = self
            .inner
            .config
            .orchestrator
            .scheduler
            .delivery_snapshot_max_items
            .clamp(1, 200);
        if field("session_id") != Some(session_id)
            || !matches!(event.actor.as_str(), "Runtime-Delivery" | "Agent-Morphz")
            || field("thread_kind") != Some("delivery")
            || field("disposition") != Some("deliver")
            || covers.is_empty()
            || covers.len() > limit
        {
            return Ok(None);
        }
        let mut ids = Vec::with_capacity(covers.len());
        for id in covers {
            let Some(id) = id.as_str().filter(|id| !id.is_empty() && id.len() <= 512) else {
                return Ok(None);
            };
            ids.push(id.to_owned());
        }
        // The atomic delivery commit sets both links on the Thread. Headers
        // contain these IDs without fetching potentially large result bodies.
        let threads = self.inner.store.read_thread_headers(context, &ids).await?;
        if threads.len() != ids.len() {
            return Ok(None);
        }
        let results = match event.payload.get("result_event_ids") {
            Some(serde_json::Value::Array(r)) if r.len() == ids.len() => Some(r),
            // Model-composed replies carry covers only. A direct reply always
            // includes its immutable result IDs and is its own root.
            None if event.actor == "Agent-Morphz" => None,
            _ => return Ok(None),
        };
        if event.actor == "Runtime-Delivery" && field("root_turn_id") != Some(event.id.as_str()) {
            return Ok(None);
        }
        let mut by_id = threads
            .iter()
            .map(|t| (t.id.as_str(), t))
            .collect::<HashMap<_, _>>();
        for (index, id) in ids.iter().enumerate() {
            let Some(thread) = by_id.remove(id.as_str()) else {
                return Ok(None);
            };
            if thread.session_id != session_id
                || thread.context_id != context
                || thread.delivery_status != crate::memory::DeliveryStatus::Delivered
                || thread.delivery_event_id.as_deref() != Some(&event.id)
                || thread.result_event_id.is_none()
                || results.is_some_and(|r| r[index].as_str() != thread.result_event_id.as_deref())
                || field("principal_id")
                    .is_some_and(|p| Some(p) != thread.initiating_principal_id.as_deref())
            {
                return Ok(None);
            }
        }
        let sources = self.scheduler_thread_sources(context, &threads).await?;
        let Some(first) = sources.get(&ids[0]) else {
            return Ok(None);
        };
        if ids
            .iter()
            .any(|id| sources.get(id).map(|s| &s.root_turn_id) != Some(&first.root_turn_id))
        {
            return Ok(None);
        }
        Ok(self
            .query_events(QueryFilter {
                context_id: Some(context.to_owned()),
                session_id: Some(session_id.to_owned()),
                event_id: Some(first.root_turn_id.clone()),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|input| threads.iter().all(|t| input_matches_thread_scope(input, t))))
    }

    /// A live stream can precede its durable public-output Event. Resolve its
    /// real execution root directly; never require a fictitious Human Event
    /// with the same ID, or infer an owner from the current Session alone.
    pub async fn session_root_input(
        &self,
        session_id: &str,
        root: &str,
    ) -> Result<Option<Event>, RuntimeError> {
        let Some(session) = self.inner.store.get_session(session_id).await? else {
            return Ok(None);
        };
        self.execution_root_input(session_id, Some(&session.context_id), root, None, None)
            .await
    }

    pub(in crate::runtime) async fn execution_root_input(
        &self,
        session_id: &str,
        context_id: Option<&str>,
        root: &str,
        thread_id: Option<&str>,
        principal_id: Option<&str>,
    ) -> Result<Option<Event>, RuntimeError> {
        let direct = self
            .query_events(QueryFilter {
                context_id: context_id.map(str::to_owned),
                session_id: Some(session_id.to_owned()),
                event_id: Some(root.to_owned()),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .next();
        if let Some(delivery) = direct.as_ref().filter(|event| {
            thread_id.is_none()
                && principal_id.is_none()
                && event.topic == "chat/reply"
                && event.actor == "Runtime-Delivery"
                && event
                    .payload
                    .get("delivery_kind")
                    .and_then(serde_json::Value::as_str)
                    == Some("thread_delivery")
        }) {
            return self.delivery_input(session_id, delivery).await;
        }
        if let Some(input) = direct.filter(crate::event::is_input_event) {
            if principal_id.is_none_or(|principal| {
                input
                    .payload
                    .get("principal_id")
                    .and_then(serde_json::Value::as_str)
                    == Some(principal)
            }) {
                return Ok(Some(input));
            }
            return Ok(None);
        }
        let Some(context_id) = context_id else {
            return Ok(None);
        };
        let Some(thread) = self.inner.store.get_thread_by_root(root).await? else {
            return Ok(None);
        };
        if thread.context_id != context_id
            || thread.session_id != session_id
            || thread_id.is_some_and(|id| id != thread.id)
            || principal_id.is_some_and(|id| thread.initiating_principal_id.as_deref() != Some(id))
        {
            return Ok(None);
        }
        let Some(source) = self
            .scheduler_thread_sources(context_id, &[thread])
            .await?
            .into_values()
            .next()
        else {
            return Ok(None);
        };
        Ok(self
            .query_events(QueryFilter {
                context_id: Some(context_id.to_owned()),
                session_id: Some(session_id.to_owned()),
                event_id: Some(source.root_turn_id),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(crate::event::is_input_event))
    }

    /// Resolve an accepted input by the same Session/client ID used at
    /// ingress. The delivery store's indexed claim is authoritative; callers
    /// must authorize the Session before exposing the returned Event.
    pub async fn session_message_event(
        &self,
        session_id: &str,
        client_message_id: &str,
    ) -> Result<Option<Event>, RuntimeError> {
        let Some(event_id) = self
            .inner
            .store
            .message_event_id(session_id, client_message_id)
            .await?
        else {
            return Ok(None);
        };
        Ok(self
            .query_events(QueryFilter {
                session_id: Some(session_id.to_string()),
                event_id: Some(event_id.clone()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == event_id))
    }

    pub(in crate::runtime) async fn validate_trajectory_fact_scope(
        &self,
        fact_kind: &str,
        context_id: &str,
        session_id: Option<&str>,
        objective_id: Option<&str>,
    ) -> Result<(), RuntimeError> {
        use crate::trajectory::TrajectoryCommitError;
        if context_id.trim().is_empty() {
            return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                "{fact_kind} context_id must not be empty"
            ))));
        }
        if self.inner.store.get_context(context_id).await?.is_none() {
            return Err(Box::new(TrajectoryCommitError::NotFound(format!(
                "{fact_kind} Context '{context_id}' does not exist"
            ))));
        }
        if let Some(session_id) = session_id {
            if session_id.trim().is_empty() {
                return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                    "{fact_kind} session_id must not be empty"
                ))));
            }
            let Some(session) = self.inner.store.get_session(session_id).await? else {
                return Err(Box::new(TrajectoryCommitError::NotFound(format!(
                    "{fact_kind} Session '{session_id}' does not exist"
                ))));
            };
            if session.context_id != context_id {
                return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                    "{fact_kind} Session '{session_id}' does not belong to Context '{context_id}'"
                ))));
            }
        }
        if let Some(objective_id) = objective_id {
            if objective_id.trim().is_empty() {
                return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                    "{fact_kind} objective_id must not be empty"
                ))));
            }
            let Some(objective) = self.inner.store.get_objective(objective_id).await? else {
                return Err(Box::new(TrajectoryCommitError::NotFound(format!(
                    "{fact_kind} Objective '{objective_id}' does not exist"
                ))));
            };
            if objective.context_id != context_id {
                return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                    "{fact_kind} Objective '{objective_id}' does not belong to Context '{context_id}'"
                ))));
            }
        }
        Ok(())
    }

    /// Commit an immutable, versioned verifier fact after proving the target
    /// Context (and optional Session/Objective) and every declared Evidence
    /// reference exist in that same Context.
    pub async fn commit_trajectory_verifier_result(
        &self,
        input: crate::trajectory::CommitVerifierResult,
    ) -> Result<Event, RuntimeError> {
        use crate::trajectory::TrajectoryCommitError;
        self.validate_trajectory_fact_scope(
            "Verifier Result",
            &input.context_id,
            input.session_id.as_deref(),
            input.objective_id.as_deref(),
        )
        .await?;
        for evidence_id in &input.evidence_refs {
            let exists = self
                .inner
                .store
                .query(QueryFilter {
                    event_id: Some(evidence_id.clone()),
                    context_id: Some(input.context_id.clone()),
                    top_k: Some(1),
                    ..QueryFilter::default()
                })
                .await?
                .into_iter()
                .any(|event| event.id == *evidence_id);
            if !exists {
                return Err(Box::new(TrajectoryCommitError::NotFound(format!(
                    "Verifier Result Evidence '{}' does not exist in Context '{}'",
                    evidence_id, input.context_id
                ))));
            }
        }
        let event = crate::trajectory::verifier_result_event(&input).map_err(|error| {
            Box::new(TrajectoryCommitError::InvalidArgument(error)) as RuntimeError
        })?;
        self.commit_trajectory_fact(event).await
    }

    /// Commit a Reward Record as a separate interpretation of existing
    /// Outcome/Verifier facts. It never mutates the source facts.
    pub async fn commit_trajectory_reward_record(
        &self,
        input: crate::trajectory::CommitRewardRecord,
    ) -> Result<Event, RuntimeError> {
        use crate::trajectory::TrajectoryCommitError;
        self.validate_trajectory_fact_scope(
            "Reward Record",
            &input.context_id,
            input.session_id.as_deref(),
            input.objective_id.as_deref(),
        )
        .await?;
        for source_id in &input.sources {
            let source = self
                .inner
                .store
                .query(QueryFilter {
                    event_id: Some(source_id.clone()),
                    context_id: Some(input.context_id.clone()),
                    top_k: Some(1),
                    ..QueryFilter::default()
                })
                .await?
                .into_iter()
                .find(|event| event.id == *source_id)
                .ok_or_else(|| {
                    Box::new(TrajectoryCommitError::NotFound(format!(
                        "Reward source '{}' does not exist in Context '{}'",
                        source_id, input.context_id
                    ))) as RuntimeError
                })?;
            if !matches!(
                source.topic.as_str(),
                "runtime/trajectory/verifier_result"
                    | "runtime/yao/outcome"
                    | "runtime/trajectory/reward"
            ) {
                return Err(Box::new(TrajectoryCommitError::InvalidArgument(format!(
                    "Reward source '{}' is not an Outcome, Verifier Result, or Reward Record",
                    source_id
                ))));
            }
        }
        let event = crate::trajectory::reward_record_event(&input).map_err(|error| {
            Box::new(TrajectoryCommitError::InvalidArgument(error)) as RuntimeError
        })?;
        self.commit_trajectory_fact(event).await
    }

    pub(in crate::runtime) async fn commit_trajectory_fact(
        &self,
        event: Event,
    ) -> Result<Event, RuntimeError> {
        if let Some(existing) = self
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event.id.clone()),
                context_id: event
                    .payload
                    .get("context_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                top_k: Some(1),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .next()
        {
            if existing.actor != event.actor
                || existing.event_type != event.event_type
                || existing.topic != event.topic
                || existing.payload != event.payload
            {
                return Err(format!(
                    "Trajectory fact identity '{}' is occupied by different content",
                    event.id
                )
                .into());
            }
            return Ok(existing);
        }
        self.inner.store.append(event.clone()).await?;
        self.inner.bus.dispatch_persisted(event.clone()).await?;
        Ok(self
            .inner
            .store
            .query(QueryFilter {
                event_id: Some(event.id.clone()),
                top_k: Some(1),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .next()
            .unwrap_or(event))
    }

    pub async fn publish(&self, event: Event) -> Result<(), RuntimeError> {
        self.inner.bus.publish(event).await
    }

    /// Subscribe to process-local EventBus delivery.
    ///
    /// This is a live notification surface, not a durable request/reply
    /// protocol. In particular, exact-topic subscriptions are asynchronous
    /// business handlers and may still be queued when the publishing call
    /// returns. The exact `runtime/model_stream` observation is the exception:
    /// its nonblocking bounded queue observes publication order inline, rather
    /// than reordering chunks through independently spawned business handlers.
    /// Callers waiting for the terminal reply of one DialogueTurn
    /// must use [`Self::wait_for_turn_reply`], which closes the durable
    /// commit/subscription race and fences the result by root turn.
    pub fn subscribe(&self, topic: impl Into<String>, capacity: usize) -> RuntimeEventStream {
        let (sender, receiver) = tokio::sync::mpsc::channel(capacity.max(1));
        let topic = topic.into();
        let handler: crate::event::EventHandler = Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move {
                if event.topic == "runtime/model_stream" {
                    // Provider deltas are transient UI drafts. A slow or
                    // abandoned observer must never apply backpressure to
                    // the model request (wildcard EventBus subscribers are
                    // otherwise synchronous). Dropping a draft chunk is
                    // safe because the terminal chat/reply or chat/progress
                    // fact below still takes the reliable await path and
                    // replaces the draft with durable complete text.
                    let _ = sender.try_send(event);
                } else {
                    let _ = sender.send(event).await;
                }
                Ok(())
            })
        });
        let subscription_id = if topic == "runtime/model_stream" {
            self.inner.bus.subscribe_ordered_observer(topic, handler)
        } else {
            self.inner.bus.subscribe(topic, handler)
        };
        RuntimeEventStream {
            receiver,
            bus: Arc::downgrade(&self.inner.bus),
            subscription_id,
        }
    }

    /// Explicit hosted observation: bounded drafts, coalesced durable hints,
    /// and overflow reset without adding EventBus backpressure.
    #[cfg(feature = "remote-store")]
    pub fn subscribe_host_observer(
        &self,
    ) -> crate::memory::remote::host_observers::HostObserverFeed {
        crate::memory::remote::host_observers::HostObserverFeed::new(&self.inner.bus)
    }

    /// Wait for the durable Assistant reply belonging to exactly one
    /// DialogueTurn.
    ///
    /// The observer is installed before the indexed durable lookup. A reply
    /// committed before registration is therefore found in the Event Store;
    /// a reply committed after the lookup crosses the synchronous wildcard
    /// observation boundary. The live EventBus remains only a low-latency
    /// wakeup: the immutable Event Store is the completion authority.
    pub async fn wait_for_turn_reply(
        &self,
        session_id: &str,
        root_turn_id: &str,
        timeout: std::time::Duration,
    ) -> Result<Event, RuntimeError> {
        let session_id = session_id.trim();
        let root_turn_id = root_turn_id.trim();
        if session_id.is_empty() || root_turn_id.is_empty() {
            return Err("session_id and root_turn_id must not be empty".into());
        }

        // `*` observers are dispatched synchronously after the persistence
        // boundary and do not compete for an asynchronous business-handler
        // permit. Runtime model-stream drafts use try_send and may be dropped;
        // durable facts retain backpressure until this active waiter drains
        // them. Register before querying so commit-before-wait has no gap.
        let mut events = self.subscribe("*", 64);
        if let Some(reply) = self
            .query_events(QueryFilter {
                session_id: Some(session_id.to_string()),
                root_turn_id: Some(root_turn_id.to_string()),
                topic: Some("chat/reply".to_string()),
                latest_k: Some(1),
                ..QueryFilter::default()
            })
            .await?
            .into_iter()
            .find(|event| reply_matches_turn(event, session_id, root_turn_id))
        {
            return Ok(reply);
        }

        tokio::time::timeout(timeout, async {
            loop {
                let event = events
                    .recv()
                    .await
                    .ok_or("Runtime Event stream closed before the DialogueTurn reply")?;
                if reply_matches_turn(&event, session_id, root_turn_id) {
                    return Ok::<Event, RuntimeError>(event);
                }
            }
        })
        .await
        .map_err(|_| -> RuntimeError {
            format!(
                "DialogueTurn '{}' in Session '{}' did not produce a reply within {:?}",
                root_turn_id, session_id, timeout
            )
            .into()
        })?
    }

    /// Enable one process-local diagnostic projection for the lifetime of an
    /// external observer. This does not persist configuration or Event data.
    pub fn request_ephemeral_observation(
        &self,
        observer_id: impl Into<String>,
        topic: impl Into<String>,
        scope_id: impl Into<String>,
    ) {
        self.inner
            .bus
            .request_ephemeral_observation(observer_id, topic, scope_id);
    }

    pub fn clear_ephemeral_observations(&self, observer_id: &str) {
        self.inner.bus.clear_ephemeral_observations(observer_id);
    }

    /// Compatibility head only. Product callers use the page contract below.
    pub async fn pending_approvals(&self) -> Vec<PendingHumanApproval> {
        match self.pending_approvals_page(None, 200).await {
            Ok(page) => page.approvals,
            Err(error) => {
                tracing::error!(%error,event_code="runtime.approvals.list_persistent_failed","Pending Approval head unavailable");
                Vec::new()
            }
        }
    }
    pub async fn pending_approvals_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::approval::PendingHumanApprovalPage, RuntimeError> {
        self.admin_pending_approvals_page(cursor, limit, false)
            .await
    }
    pub(crate) async fn admin_pending_approvals_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
        human_only: bool,
    ) -> Result<crate::approval::PendingHumanApprovalPage, RuntimeError> {
        let page = self
            .inner
            .store
            .read_filtered_pending_approval_page(cursor, limit, human_only)
            .await?;
        let mut approvals = Vec::with_capacity(page.records.len());
        for record in page.records {
            approvals.push(self.pending_approval_view(record).await?);
        }
        Ok(crate::approval::PendingHumanApprovalPage {
            approvals,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
        })
    }
    pub async fn execution_pending_approvals_page(
        &self,
        scope: &crate::memory::approval_page::ExecutionApprovalScope,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::approval::PendingHumanApprovalPage, RuntimeError> {
        let page = self
            .inner
            .store
            .read_execution_pending_approval_page(scope, cursor, limit)
            .await?;
        let mut approvals = Vec::new();
        for record in page.records {
            approvals.push(self.pending_approval_view(record).await?);
        }
        Ok(crate::approval::PendingHumanApprovalPage {
            approvals,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
        })
    }
    pub async fn get_pending_approval(
        &self,
        id: &str,
    ) -> Result<Option<PendingHumanApproval>, RuntimeError> {
        let Some(record) = self
            .inner
            .store
            .get_approval(id)
            .await?
            .filter(|record| record.status.is_pending())
        else {
            return Ok(None);
        };
        self.pending_approval_view(record).await.map(Some)
    }

    pub async fn get_pending_human_approval(
        &self,
        id: &str,
    ) -> Result<Option<PendingHumanApproval>, RuntimeError> {
        let Some(record) = self
            .inner
            .store
            .get_approval(id)
            .await?
            .filter(|record| record.status == crate::memory::ApprovalStatus::PendingHuman)
        else {
            return Ok(None);
        };
        self.pending_approval_view(record).await.map(Some)
    }
    pub(in crate::runtime) async fn pending_approval_view(
        &self,
        record: crate::memory::ApprovalRecord,
    ) -> Result<PendingHumanApproval, RuntimeError> {
        let job = self
            .inner
            .store
            .get_execution_job(&record.job_id)
            .await?
            .ok_or_else(|| format!("Approval '{}' is missing its Execution Job", record.id))?;
        let activation = self
            .inner
            .store
            .get_thread_activation(&job.activation_id)
            .await?
            .ok_or_else(|| format!("Approval '{}' is missing its causal Activation", record.id))?;
        let action =
            serde_json::from_value::<crate::approval::ApprovalAction>(record.action.clone())?;
        let requested =
            serde_json::from_value::<crate::approval::CapabilityDelta>(record.requested.clone())?;
        let secret_request = crate::approval::secret_request_from_job(&action, &job.request);
        let lease_offer = self
            .approval_lease_offer(&record, &job, &action, &requested)
            .await;
        Ok(PendingHumanApproval {
            status: record.status,
            request: crate::approval::ApprovalRequest {
                approval_id: record.id,
                context_id: job.context_id,
                session_id: job.session_id,
                attempt_id: job.activation_id,
                thread_id: job.thread_id,
                root_turn_id: activation.root_turn_id,
                trigger_event_id: activation.trigger_event_id,
                trigger_sequence: activation.trigger_sequence,
                model_alias: activation.model_alias,
                action,
                requested,
                justification: record.justification,
                secret_request,
                lease_offer,
            },
            requested_at: record.created_at,
        })
    }

    pub async fn decide_approval(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
    ) -> Result<(), String> {
        let current = self
            .inner
            .store
            .get_approval(approval_id)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("Approval request '{approval_id}' does not exist"))?;
        if current.status == crate::memory::ApprovalStatus::PendingAuto {
            return Err("Automatic review has not requested a human decision".into());
        }
        let resolution = match &decision {
            ApprovalDecision::AllowOnce {
                rationale,
                risk_tags,
            } => ApprovalResolution::Allow {
                rationale: rationale.clone(),
                risk_tags: without_capability_lease_authority(risk_tags.clone()),
            },
            ApprovalDecision::AllowLease {
                rationale,
                risk_tags,
            } => {
                if !self.inner.config.edge_execution.capability_leases_enabled {
                    return Err("Runtime has disabled Capability Leases".to_string());
                }
                let job = self
                    .inner
                    .store
                    .get_execution_job(&current.job_id)
                    .await
                    .map_err(|error| error.to_string())?
                    .ok_or_else(|| {
                        format!("Approval '{}' is missing an Execution Job", current.id)
                    })?;
                if job.initiating_principal_id.is_none() {
                    return Err(
                        "a Capability Lease cannot be approved without an authoritative Principal"
                            .to_string(),
                    );
                }
                let mut risk_tags = risk_tags.clone();
                if current.status.is_pending() {
                    let action: crate::approval::ApprovalAction =
                        serde_json::from_value(current.action.clone())
                            .map_err(|e| e.to_string())?;
                    if action.scope_for_request(&job.request) == ApprovalScope::Once {
                        return Err("This action only supports a one-time decision".into());
                    }
                    if action.navigation_app().is_some() {
                        let scope = crate::approval::capability_lease_scope(
                            &risk_tags,
                            CapabilityLeaseScope::Thread,
                        );
                        if !matches!(
                            scope,
                            CapabilityLeaseScope::Thread | CapabilityLeaseScope::Principal
                        ) {
                            return Err(
                                "Window access requires an offered task or principal grant".into(),
                            );
                        }
                    }
                }
                let duration = if current.status.is_pending() {
                    let duration = self
                        .inner
                        .config
                        .edge_execution
                        .capability_lease_ttl
                        .as_secs();
                    if duration == 0 {
                        return Err("Runtime has disabled Capability Lease duration".into());
                    }
                    Some(duration)
                } else {
                    approved_capability_lease_duration(&current.risk_tags)?
                };
                if !risk_tags
                    .iter()
                    .any(|tag| tag == CAPABILITY_LEASE_APPROVED_RISK_TAG)
                {
                    risk_tags.push(CAPABILITY_LEASE_APPROVED_RISK_TAG.to_string());
                }
                if let Some(duration) = duration {
                    risk_tags = bind_capability_lease_duration(risk_tags, duration);
                }
                ApprovalResolution::Allow {
                    rationale: rationale.clone(),
                    risk_tags,
                }
            }
            ApprovalDecision::Deny {
                rationale,
                risk_tags,
            } => ApprovalResolution::Deny {
                rationale: rationale.clone(),
                risk_tags: risk_tags.clone(),
            },
            ApprovalDecision::AskHuman { .. } => {
                return Err(
                    "a human approval decision must be allow_once, allow_lease, or deny"
                        .to_string(),
                );
            }
        };
        let commit = self
            .inner
            .store
            .commit_approval_decision(&current.id, current.revision, resolution)
            .await
            .map_err(|error| error.to_string())?;
        let _approval = match commit.mutation {
            ApprovalMutation::Updated(record) | ApprovalMutation::Existing(record) => record,
            ApprovalMutation::Conflict { current, reason }
            | ApprovalMutation::Rejected { current, reason } => {
                return Err(format!(
                    "Approval '{}' was rejected while committing the decision (r{} / {}): {reason}",
                    current.id,
                    current.revision,
                    current.status.as_str()
                ));
            }
            ApprovalMutation::NotFound => {
                return Err(format!(
                    "Approval request '{approval_id}' no longer exists at submission time"
                ));
            }
            ApprovalMutation::Created(_) => {
                return Err("approval decision returned an impossible Created state".to_string());
            }
        };
        self.publish_approval_decision(approval_id, decision, commit.event_created, commit.event)
            .await
    }

    pub(in crate::runtime) async fn publish_approval_decision(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        event_created: bool,
        event: Option<Event>,
    ) -> Result<(), String> {
        if event_created {
            let event = event.ok_or_else(|| {
                "Approval audit Event was created atomically, but the Store did not return its persisted projection"
                    .to_string()
            })?;
            self.inner
                .bus
                .dispatch_persisted(event)
                .await
                .map_err(|error| error.to_string())?;
        }
        if let Err(error) = self
            .inner
            .human_approval_hub
            .notify_decision(approval_id, decision)
        {
            tracing::warn!(event_code = "runtime.approval.waiter_closed", approval_id, %error, "Approval was persisted after its in-process waiter had closed");
        }
        self.inner
            .orchestrator
            .wake_approval_waits()
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// Approve the displayed capability boundary for one explicit causal
    /// scope. This never changes the Permission Profile: future operations are
    /// covered only when Principal, causal scope, Target, policy digest,
    /// physical capability family and requested delta all match.
    pub async fn allow_approval_capability_scope(
        &self,
        approval_id: &str,
        scope: CapabilityLeaseScope,
        rationale: String,
    ) -> Result<(), String> {
        self.allow_scoped_approval(approval_id, scope, rationale, false)
            .await
    }

    pub(crate) async fn allow_scoped_approval(
        &self,
        approval_id: &str,
        scope: CapabilityLeaseScope,
        rationale: String,
        app_interaction: bool,
    ) -> Result<(), String> {
        let approval = self
            .inner
            .store
            .get_approval(approval_id)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("Approval request '{approval_id}' does not exist"))?;
        let scope_tag = capability_lease_scope_risk_tag(scope);
        let exact_scope_replay = approval.status == crate::memory::ApprovalStatus::Allowed
            && approval
                .risk_tags
                .iter()
                .any(|tag| tag == crate::approval::APP_INTERACTION_TAG)
                == app_interaction
            && approval.risk_tags.iter().any(|tag| tag == scope_tag);
        if !approval.status.is_pending() && !exact_scope_replay {
            return Err(format!(
                "Approval '{}' is already {} and cannot authorize a {} capability rule",
                approval.id,
                approval.status.as_str(),
                scope.as_str(),
            ));
        }
        if !exact_scope_replay {
            let pending = self
                .get_pending_approval(&approval.id)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("Approval '{}' is not pending", approval.id))?;
            if app_interaction
                && (!matches!(
                    scope,
                    CapabilityLeaseScope::Thread | CapabilityLeaseScope::Principal
                ) || !pending
                    .request
                    .lease_offer
                    .as_ref()
                    .is_some_and(|offer| offer.offers_app_interaction()))
            {
                return Err("This request does not offer app interaction for this scope".into());
            }
            if pending.request.lease_offer.is_none() {
                return Err(format!(
                    "Approval '{}' has no reusable capability boundary",
                    approval.id
                ));
            }
            if scope == CapabilityLeaseScope::Objective {
                let job = self
                    .inner
                    .store
                    .get_execution_job(&approval.job_id)
                    .await
                    .map_err(|error| error.to_string())?
                    .ok_or_else(|| {
                        format!("Approval '{}' is missing an Execution Job", approval.id)
                    })?;
                if job
                    .request
                    .get(CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY)
                    .and_then(serde_json::Value::as_str)
                    .is_none()
                {
                    return Err(format!(
                        "Approval '{}' is not causally supervised by an Objective",
                        approval.id
                    ));
                }
            }
        }
        let mut risk_tags = vec!["human-approved".to_string(), scope_tag.to_string()];
        if app_interaction {
            risk_tags.push(crate::approval::APP_INTERACTION_TAG.into());
        }
        self.decide_approval(
            approval_id,
            ApprovalDecision::AllowLease {
                rationale,
                risk_tags,
            },
        )
        .await
    }

    pub async fn allow_approval_session_capability(
        &self,
        approval_id: &str,
        rationale: String,
    ) -> Result<(), String> {
        self.allow_approval_capability_scope(approval_id, CapabilityLeaseScope::Session, rationale)
            .await
    }

    pub async fn allow_approval_principal_capability(
        &self,
        approval_id: &str,
        rationale: String,
    ) -> Result<(), String> {
        self.allow_approval_capability_scope(
            approval_id,
            CapabilityLeaseScope::Principal,
            rationale,
        )
        .await
    }

    pub fn cancel_session(&self, session_id: &str) -> bool {
        let requested_at = chrono::Utc::now();
        let active = self.inner.orchestrator.cancel_session(session_id);
        // A checkpointed waiter has no live evaluation future to observe the
        // process-local signal. Keep this convenience API nonblocking, but
        // route cancellation through the same durable Thread control as UI/API.
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let runtime = self.clone();
            let session_id = session_id.to_owned();
            handle.spawn(async move {
                if let Err(error) = runtime.cancel_session_threads_before(&session_id, "Session cancelled by the user", requested_at).await {
                    tracing::error!(%session_id, %error, event_code = "runtime.session.cancel_failed",
                        "Could not persist requested Session cancellation");
                }
            });
            return true;
        }
        active
    }

    /// Persistently cancel every open Thread in one Session. The legacy
    /// process-local cancellation signal is still sent for low latency, while
    /// Thread/Activation state is the cross-Runtime authority observed by the
    /// actual owner process.
    pub async fn cancel_session_durable(
        &self,
        session_id: &str,
        reason: &str,
    ) -> Result<usize, RuntimeError> {
        let requested_at = chrono::Utc::now();
        self.inner.orchestrator.cancel_session(session_id);
        self.cancel_session_threads_before(session_id, reason, requested_at)
            .await
    }

    pub(in crate::runtime) async fn cancel_session_threads_before(
        &self,
        session_id: &str,
        reason: &str,
        requested_at: chrono::DateTime<chrono::Utc>,
    ) -> Result<usize, RuntimeError> {
        let Some(session) = self.inner.store.get_session(session_id).await? else {
            return Ok(0);
        };
        let through = requested_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut cursor: Option<String> = None;
        let mut cancelled = 0usize;
        loop {
            let page = self
                .inner
                .store
                .cancellation_thread_page(
                    &session.context_id,
                    session_id,
                    &through,
                    cursor.as_deref(),
                    64,
                )
                .await?;
            for locator in page.items {
                let mut revision = locator.revision;
                for attempt in 0..8 {
                    match self
                        .control_thread(
                            &session.context_id,
                            &locator.id,
                            revision,
                            ThreadControlAction::Cancel,
                            reason,
                        )
                        .await?
                    {
                        ThreadMutation::Updated(_) => {
                            cancelled = cancelled.saturating_add(1);
                            break;
                        }
                        ThreadMutation::Conflict { current }
                            if !current.lifecycle.is_terminal() =>
                        {
                            if attempt == 7 {
                                return Err("Session cancellation encountered repeated revision conflicts; remaining cancellation is not confirmed".into());
                            }
                            revision = current.revision;
                        }
                        ThreadMutation::Conflict { .. } | ThreadMutation::NotFound => break,
                    }
                }
            }
            if !page.has_more {
                break;
            }
            let next = page
                .next_cursor
                .ok_or("cancellation page omitted its continuation")?;
            if cursor.as_ref() == Some(&next) {
                return Err("cancellation cursor did not advance".into());
            }
            cursor = Some(next);
            tokio::task::yield_now().await;
        }
        Ok(cancelled)
    }

    pub async fn inspect_session_context(
        &self,
        session_id: &str,
    ) -> Result<crate::sexpr::SExpr, RuntimeError> {
        let view = self.inspect_session_context_view(session_id).await?;
        Ok(crate::sexpr::parse(&view.sexpr)?)
    }

    pub async fn inspect_session_context_view(
        &self,
        session_id: &str,
    ) -> Result<ContextView, RuntimeError> {
        let session = self
            .inner
            .store
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{}' does not exist", session_id))?;
        self.inner
            .orchestrator
            .get_context_encoding(&session.context_id, session_id)
            .await
    }

    /// Structured projection for operator surfaces. Unlike
    /// [`Self::inspect_session_context_view`], this does not duplicate the
    /// projection as a rendered model-facing S-expression.
    pub async fn inspect_session_context_projection(
        &self,
        session_id: &str,
    ) -> Result<ContextView, RuntimeError> {
        let session = self
            .inner
            .store
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{}' does not exist", session_id))?;
        self.context_projection(&session.context_id, session_id)
            .await
    }

    pub async fn session_attention_state(
        &self,
        session_id: &str,
    ) -> Result<SessionRecord, RuntimeError> {
        self.inner
            .store
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{}' does not exist", session_id).into())
    }

    pub async fn active_activation_page(
        &self,
        context: &str,
        session: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::memory::product_page::CursorPage<ThreadActivationRecord>, RuntimeError> {
        self.inner
            .store
            .active_activation_page(context, session, cursor, limit)
            .await
    }
    pub async fn active_attempt_page(
        &self,
        context: &str,
        session: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<
        crate::memory::product_page::CursorPage<crate::memory::product_page::ActiveAttemptRecord>,
        RuntimeError,
    > {
        self.inner
            .store
            .active_attempt_page(context, session, cursor, limit)
            .await
    }

    pub async fn active_thread_activations(
        &self,
        context_id: &str,
    ) -> Result<Vec<ThreadActivationRecord>, RuntimeError> {
        self.inner
            .store
            .list_context_thread_activations(context_id, false)
            .await
    }
}
