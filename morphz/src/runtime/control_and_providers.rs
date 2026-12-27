use super::*;

impl Drop for RuntimeInner {
    fn drop(&mut self) {
        self.bus.release_runtime_handlers();
    }
}

impl MorphzRuntime {
    /// Cumulative published, unavailable and collected candidates for this
    /// process. Not proof that any particular point can still be read.
    pub fn cognitive_version_counts(&self) -> Option<(u64, u64, u64)> {
        self.inner.versions.as_deref().map(Versions::counts)
    }

    /// Notify the version owner after an out-of-band permission change.
    /// Access checks always consult live authority, even before this wake.
    pub fn invalidate_cognitive_versions(&self) {
        if let Some(versions) = &self.inner.versions {
            versions.invalidate();
        }
    }
    pub fn active_terminal_count(&self) -> usize {
        self.inner.terminals.active_count()
    }
    pub(crate) fn terminals(&self) -> &Arc<crate::terminal::TerminalManager> {
        &self.inner.terminals
    }
    pub fn session_io_registry(&self) -> &crate::session_io::Registry {
        &self.inner.session_io
    }
    pub fn session_io_snapshots(&self, session: &str) -> Vec<serde_json::Value> {
        self.inner.bus.session_io_snapshots(session)
    }
    pub(crate) fn session_io_lane_activity(
        &self,
        session: &str,
        lane: &str,
        principal: Option<&str>,
    ) -> Vec<crate::session_io::lane_activity::ResponseActivity> {
        self.inner
            .bus
            .session_io_lane_activity(session, lane, principal)
    }
    pub(crate) fn subscribe_session_io_lane_activity(
        &self,
    ) -> Option<tokio::sync::watch::Receiver<u64>> {
        self.inner.bus.subscribe_session_io_lane_activity()
    }
    pub fn session_io_snapshot_roots(&self, session: &str) -> Vec<String> {
        self.inner.bus.session_io_snapshot_roots(session)
    }
    pub fn session_io_snapshots_for_roots(
        &self,
        session: &str,
        roots: &std::collections::HashSet<String>,
    ) -> Vec<serde_json::Value> {
        self.inner
            .bus
            .session_io_snapshots_for_roots(session, roots)
    }

    pub fn builder(config: AppConfig, client: Arc<dyn Client>) -> MorphzRuntimeBuilder {
        MorphzRuntimeBuilder::new(config, client)
    }

    /// Process-local operational telemetry. Durable Events remain the source
    /// of product truth; this bounded projection exists for latency diagnosis
    /// and Prometheus export.
    pub fn observability(&self) -> Arc<crate::observability::Observability> {
        Arc::clone(&self.inner.observability)
    }

    /// Fixed-cost readiness probe for load balancers and orchestrators.
    /// Verifies that the authoritative Store is reachable (and, under
    /// `remote-store`, that this compute instance still holds its lease)
    /// without reading any collection tables.
    pub async fn readiness_check(&self) -> Result<(), String> {
        self.inner
            .store
            .readiness_probe()
            .await
            .map_err(|error| error.to_string())
    }

    /// Process-local Context capacity counters used by diagnostics and load
    /// tests. These counters deliberately distinguish completed user turns
    /// from cognitive Context transactions; there is no fixed one-to-one
    /// relationship between the two.
    pub fn context_capacity_metrics(
        &self,
    ) -> crate::orchestrator::context::ContextCapacityMetricsSnapshot {
        self.inner.orchestrator.context_capacity_metrics()
    }

    pub fn prometheus_metrics(&self) -> String {
        let mut output = self.inner.observability.prometheus_text();
        let event_writer = self.inner.orchestrator.durable_event_writer_metrics();
        let provider = self.inner.orchestrator.model_provider_metrics();
        let context = self.inner.orchestrator.context_capacity_metrics();

        let _ = writeln!(
            output,
            "# HELP morphz_event_writer_queue_depth Durable Event writer requests waiting in process.\n# TYPE morphz_event_writer_queue_depth gauge\nmorphz_event_writer_queue_depth {}",
            event_writer.queue_depth
        );
        let _ = writeln!(
            output,
            "# HELP morphz_event_writer_committed_events_total Durable Events committed by the process.\n# TYPE morphz_event_writer_committed_events_total counter\nmorphz_event_writer_committed_events_total {}",
            event_writer.committed_events
        );
        let _ = writeln!(
            output,
            "# HELP morphz_event_writer_failed_batches_total Durable Event writer batches that failed.\n# TYPE morphz_event_writer_failed_batches_total counter\nmorphz_event_writer_failed_batches_total {}",
            event_writer.failed_batches
        );
        let _ = writeln!(
            output,
            "# HELP morphz_event_writer_contention_retries_total Durable Event writer retries caused by storage contention.\n# TYPE morphz_event_writer_contention_retries_total counter\nmorphz_event_writer_contention_retries_total {}",
            event_writer.contention_retries
        );
        let _ = writeln!(
            output,
            "# HELP morphz_model_provider_queue_depth Model requests waiting for local Provider admission.\n# TYPE morphz_model_provider_queue_depth gauge\nmorphz_model_provider_queue_depth {}",
            provider.queued
        );
        let _ = writeln!(
            output,
            "# HELP morphz_model_provider_in_flight Model requests holding a local Provider slot.\n# TYPE morphz_model_provider_in_flight gauge\nmorphz_model_provider_in_flight {}",
            provider.in_flight
        );
        let _ = writeln!(
            output,
            "# HELP morphz_model_provider_max_in_flight Configured local Provider concurrency limit.\n# TYPE morphz_model_provider_max_in_flight gauge\nmorphz_model_provider_max_in_flight {}",
            provider.max_in_flight
        );
        let _ = writeln!(
            output,
            "# HELP morphz_context_encodings_total Context encodings built by the process.\n# TYPE morphz_context_encodings_total counter\nmorphz_context_encodings_total {}",
            context.context_encodings_total
        );
        let _ = writeln!(
            output,
            "# HELP morphz_context_events_scanned_total Events scanned while building Context encodings.\n# TYPE morphz_context_events_scanned_total counter\nmorphz_context_events_scanned_total {}",
            context.events_scanned_total
        );
        let _ = writeln!(
            output,
            "# HELP morphz_context_projection_load_duration_seconds_total Total wall-clock time spent loading Mind projections.\n# TYPE morphz_context_projection_load_duration_seconds_total counter\nmorphz_context_projection_load_duration_seconds_total {}",
            context.mind_projection_load_latency_micros_total as f64 / 1_000_000.0
        );
        if let Some(pool) = self.inner.store.storage_pool_metrics() {
            let backend = pool.backend.replace('"', "\\\"");
            let in_use = usize::try_from(pool.size)
                .unwrap_or(usize::MAX)
                .saturating_sub(pool.idle);
            let _ = writeln!(
                output,
                "# HELP morphz_storage_pool_connections Current storage connection-pool state.\n# TYPE morphz_storage_pool_connections gauge\nmorphz_storage_pool_connections{{backend=\"{backend}\",state=\"size\"}} {}\nmorphz_storage_pool_connections{{backend=\"{backend}\",state=\"idle\"}} {}\nmorphz_storage_pool_connections{{backend=\"{backend}\",state=\"in_use\"}} {in_use}\nmorphz_storage_pool_connections{{backend=\"{backend}\",state=\"max\"}} {}",
                pool.size,
                pool.idle,
                pool.max_connections
            );
        }
        output
    }

    pub fn provider_catalog_config(&self) -> Result<AppConfig, RuntimeError> {
        self.inner
            .provider_catalog_config
            .read()
            .map(|config| config.clone())
            .map_err(|_| std::io::Error::other("Provider catalog lock poisoned").into())
    }

    pub async fn replace_provider_catalog(
        &self,
        mut config: AppConfig,
    ) -> Result<(), RuntimeError> {
        config.refresh_personal_model_policy();
        // Replace the actual request router before publishing the control-plane
        // snapshot. A failed catalog never becomes visible as active state.
        let reviewer_client = self
            .inner
            .reviewer_client
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(reviewer) = reviewer_client.as_ref() {
            reviewer.replace_provider_catalog(&config)?;
        }
        self.inner.client.replace_provider_catalog(&config)?;
        self.inner.context_engine.set_evaluation_model_policy(
            config.llm.model.clone(),
            config.llm.allowed_evaluation_models.clone(),
        );
        self.inner
            .context_engine
            .set_task_model_capabilities(&config);
        config.permissions.auto_review_model = self.inner.permissions.auto_review_model();
        let selected_model = self.model();
        let fallback_capacity = resolve_model_context_capacity(&config, &selected_model);
        let mut capacities = resolve_model_context_capacities(&config);
        for (model, limit) in self
            .inner
            .model_prompt_token_limit_overrides
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
        {
            if let Some(model_capacity) = capacities.get_mut(model) {
                model_capacity.prompt_token_limit = *limit;
                model_capacity.source = "managed-provider-model-override".to_string();
            }
        }
        let capacity = capacities
            .get(&selected_model)
            .cloned()
            .unwrap_or(fallback_capacity);
        {
            let mut current = self
                .inner
                .provider_catalog_config
                .write()
                .map_err(|_| std::io::Error::other("Provider catalog lock poisoned"))?;
            *current = config;
        }
        *self
            .inner
            .model_context_capacity
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = capacity.clone();
        *self
            .inner
            .model_context_capacities
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = capacities;
        self.publish_model_configuration_changed("provider_catalog_replaced")
            .await?;
        Ok(())
    }

    /// Commit one durable configuration epoch and wake work whose next model
    /// attempt is made runnable by that explicit configuration change.
    ///
    /// Objectives waiting on the abstract model-configuration resource and
    /// Threads waiting on a concrete model route are deliberately separate:
    /// the latter must be released when an operator switches routes, otherwise
    /// they remain pinned forever to the route that originally failed. The
    /// indexed dependency lookups avoid Context/Objectives/Threads sweeps,
    /// while the global epoch Event closes restart and in-flight request races
    /// even if a process stops before all context-local wake Events are
    /// dispatched.
    pub(in crate::runtime) async fn publish_model_configuration_changed(
        &self,
        reason: &str,
    ) -> Result<(), RuntimeError> {
        let changed = Event::new(
            format!(
                "model_configuration_changed_{}_{}",
                self.inner.runtime_instance_id,
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
            ),
            "Runtime-ModelConfiguration".to_string(),
            "runtime_control".to_string(),
            TYPE_MODEL_CONFIGURATION_CHANGED.to_string(),
            [
                ("resource".to_string(), json!(MODEL_CONFIGURATION_RESOURCE)),
                ("reason".to_string(), json!(reason)),
                ("model".to_string(), json!(self.model())),
            ]
            .into_iter()
            .collect(),
        );
        self.inner.bus.publish(changed.clone()).await?;

        let dependencies = self
            .inner
            .store
            .list_scheduler_dependencies(SchedulerDependencyFilter {
                owner_kind: Some(SchedulerDependencyOwnerKind::Objective),
                dependency_kind: Some(SchedulerDependencyKind::Resource),
                dependency_id: Some(MODEL_CONFIGURATION_RESOURCE.to_string()),
                status: Some(SchedulerDependencyStatus::Pending),
                required_only: true,
                ..SchedulerDependencyFilter::default()
            })
            .await?;
        let mut contexts = BTreeMap::<String, Vec<String>>::new();
        for dependency in dependencies {
            let Some(objective) = self.inner.store.get_objective(&dependency.owner_id).await?
            else {
                continue;
            };
            if objective.status != ObjectiveStatus::Active
                || dependency.owner_generation != objective.generation
                || !matches!(
                    objective.wait_condition,
                    Some(ObjectiveWaitCondition::ResourceAvailable { ref resource })
                        if resource == MODEL_CONFIGURATION_RESOURCE
                )
            {
                continue;
            }
            contexts
                .entry(objective.context_id)
                .or_default()
                .push(objective.id);
        }

        for (index, (context_id, objective_ids)) in contexts.into_iter().enumerate() {
            self.inner
                .bus
                .publish(Event::new(
                    format!("model_configuration_available_{}_{}", changed.id, index),
                    "Runtime-ModelConfiguration".to_string(),
                    "runtime_control".to_string(),
                    "runtime/resource_available".to_string(),
                    [
                        ("context_id".to_string(), json!(context_id)),
                        ("resource".to_string(), json!(MODEL_CONFIGURATION_RESOURCE)),
                        ("reason".to_string(), json!(reason)),
                        ("configuration_event_id".to_string(), json!(&changed.id)),
                        ("objective_ids".to_string(), json!(objective_ids)),
                    ]
                    .into_iter()
                    .collect(),
                ))
                .await?;
        }

        let mut provider_waits = BTreeMap::<(String, String), (Vec<String>, Vec<String>)>::new();
        for owner_kind in [
            SchedulerDependencyOwnerKind::Thread,
            SchedulerDependencyOwnerKind::Objective,
        ] {
            let dependencies = self
                .inner
                .store
                .list_scheduler_dependencies(SchedulerDependencyFilter {
                    owner_kind: Some(owner_kind),
                    dependency_kind: Some(SchedulerDependencyKind::Resource),
                    status: Some(SchedulerDependencyStatus::Pending),
                    required_only: true,
                    ..SchedulerDependencyFilter::default()
                })
                .await?;
            for dependency in dependencies {
                if !dependency.dependency_id.starts_with("model-route:")
                    && !dependency.dependency_id.starts_with("model-provider:")
                {
                    continue;
                }
                match dependency.owner_kind {
                    SchedulerDependencyOwnerKind::Thread => {
                        let Some(thread) =
                            self.inner.store.get_thread(&dependency.owner_id).await?
                        else {
                            continue;
                        };
                        if thread.lifecycle != ThreadLifecycle::Open
                            || thread.generation != dependency.owner_generation
                        {
                            continue;
                        }
                        provider_waits
                            .entry((thread.context_id, dependency.dependency_id))
                            .or_default()
                            .1
                            .push(thread.id);
                    }
                    SchedulerDependencyOwnerKind::Objective => {
                        let Some(objective) =
                            self.inner.store.get_objective(&dependency.owner_id).await?
                        else {
                            continue;
                        };
                        if objective.status != ObjectiveStatus::Active
                            || objective.generation != dependency.owner_generation
                            || !matches!(
                                objective.wait_condition,
                                Some(ObjectiveWaitCondition::ResourceAvailable {
                                    ref resource
                                }) if resource == &dependency.dependency_id
                            )
                        {
                            continue;
                        }
                        provider_waits
                            .entry((objective.context_id, dependency.dependency_id))
                            .or_default()
                            .0
                            .push(objective.id);
                    }
                    SchedulerDependencyOwnerKind::Plan
                    | SchedulerDependencyOwnerKind::Schedule
                    | SchedulerDependencyOwnerKind::Delivery => continue,
                }
            }
        }

        for (index, ((context_id, resource), (objective_ids, thread_ids))) in
            provider_waits.into_iter().enumerate()
        {
            self.inner
                .bus
                .publish(Event::new(
                    format!(
                        "model_configuration_provider_available_{}_{}",
                        changed.id, index
                    ),
                    "Runtime-ModelConfiguration".to_string(),
                    "runtime_control".to_string(),
                    "runtime/resource_available".to_string(),
                    [
                        ("context_id".to_string(), json!(context_id)),
                        ("resource".to_string(), json!(resource)),
                        ("reason".to_string(), json!(reason)),
                        ("configuration_event_id".to_string(), json!(&changed.id)),
                        ("selected_model".to_string(), json!(self.model())),
                        ("objective_ids".to_string(), json!(objective_ids)),
                        ("thread_ids".to_string(), json!(thread_ids)),
                        (
                            "recovery_phase".to_string(),
                            json!("explicit_model_configuration_changed"),
                        ),
                        (
                            "recovery_reason".to_string(),
                            json!("operator_selected_or_reconfigured_model"),
                        ),
                    ]
                    .into_iter()
                    .collect(),
                ))
                .await?;
        }
        Ok(())
    }

    /// Wake only durable model waiters owned by one Session after its
    /// evaluation policy changes. The failed resource remains the dependency
    /// key for deterministic satisfaction, while the next Activation resolves
    /// the Session's current model and reasoning settings afresh.
    pub(in crate::runtime) async fn publish_session_evaluation_policy_changed(
        &self,
        previous: &SessionRecord,
        current: &SessionRecord,
    ) -> Result<(), RuntimeError> {
        let changed = Event::new(
            format!(
                "session_model_configuration_changed_{}_{}_{}",
                current.id,
                current.updated_at.timestamp_micros(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
            ),
            "Runtime-SessionModelConfiguration".to_string(),
            "runtime_control".to_string(),
            TYPE_MODEL_CONFIGURATION_CHANGED.to_string(),
            [
                (
                    "resource".to_string(),
                    json!(format!("session-model-configuration:{}", current.id)),
                ),
                ("context_id".to_string(), json!(&current.context_id)),
                ("session_id".to_string(), json!(&current.id)),
                (
                    "reason".to_string(),
                    json!("session_evaluation_policy_changed"),
                ),
                ("previous_model".to_string(), json!(&previous.model_alias)),
                ("selected_model".to_string(), json!(&current.model_alias)),
                (
                    "previous_reasoning_effort".to_string(),
                    json!(&previous.reasoning_effort),
                ),
                (
                    "reasoning_effort".to_string(),
                    json!(&current.reasoning_effort),
                ),
            ]
            .into_iter()
            .collect(),
        );
        self.inner.bus.publish(changed.clone()).await?;

        let threads = self
            .inner
            .store
            .list_session_threads(&current.context_id, &current.id, false)
            .await?;
        let thread_by_id = threads
            .into_iter()
            .map(|thread| (thread.id.clone(), thread))
            .collect::<BTreeMap<_, _>>();
        // Objective convergence reads its own atomic failure cause and primary
        // request snapshot. A Session event only invalidates that Context; it
        // must not satisfy arbitrary Goal waits sharing a Session/resource.
        let mut provider_waits = BTreeMap::<String, (Vec<String>, Vec<String>)>::new();
        let dependencies = self
            .inner
            .store
            .list_scheduler_dependencies_for_owners(
                SchedulerDependencyOwnerKind::Thread,
                &thread_by_id.keys().cloned().collect::<Vec<_>>(),
            )
            .await?;
        for dependency in dependencies {
            if dependency.status != SchedulerDependencyStatus::Pending
                || dependency.dependency_kind != SchedulerDependencyKind::Resource
                || !dependency.required
                || (!dependency.dependency_id.starts_with("model-route:")
                    && !dependency.dependency_id.starts_with("model-provider:"))
            {
                continue;
            }
            let Some(wait_event_id) = dependency
                .metadata
                .get("wait_event_id")
                .and_then(Value::as_str)
            else {
                continue;
            };
            let Some(policy) = self
                .inner
                .store
                .get_thread_evaluation_policy(&dependency.owner_id)
                .await?
            else {
                continue;
            };
            let wait = self
                .inner
                .store
                .query(QueryFilter {
                    event_id: Some(wait_event_id.to_string()),
                    context_id: Some(current.context_id.clone()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next();
            if wait.as_ref().is_some_and(|wait| {
                policy.session_replaces_provider_wait(current, &dependency, wait)
            }) {
                let (thread_ids, dependency_ids) =
                    provider_waits.entry(dependency.dependency_id).or_default();
                thread_ids.push(policy.thread.id);
                dependency_ids.push(dependency.id);
            }
        }

        for (index, (resource, (thread_ids, dependency_ids))) in
            provider_waits.into_iter().enumerate()
        {
            self.inner
                .bus
                .publish(Event::new(
                    format!("session_model_available_{}_{}", changed.id, index),
                    "Runtime-SessionModelConfiguration".to_string(),
                    "runtime_control".to_string(),
                    "runtime/resource_available".to_string(),
                    [
                        ("context_id".to_string(), json!(&current.context_id)),
                        ("session_id".to_string(), json!(&current.id)),
                        ("resource".to_string(), json!(resource)),
                        ("configuration_event_id".to_string(), json!(&changed.id)),
                        ("selected_model".to_string(), json!(&current.model_alias)),
                        ("objective_ids".to_string(), json!([])),
                        ("thread_ids".to_string(), json!(thread_ids)),
                        (
                            "scheduler_dependency_ids".to_string(),
                            json!(dependency_ids),
                        ),
                        (
                            "recovery_phase".to_string(),
                            json!("session_evaluation_policy_changed"),
                        ),
                        (
                            "recovery_reason".to_string(),
                            json!("operator_changed_session_model_or_reasoning"),
                        ),
                    ]
                    .into_iter()
                    .collect(),
                ))
                .await?;
        }
        Ok(())
    }

    pub(in crate::runtime) async fn publish_session_permission_policy_changed(
        &self,
        previous: &SessionRecord,
        current: &SessionRecord,
    ) -> Result<(), RuntimeError> {
        let effective = self.inner.permissions.profile_for_session(&current.id);
        let changed = Event::new(
            format!(
                "session_permission_policy_changed_{}_{}_{}",
                current.id,
                current.updated_at.timestamp_micros(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
            ),
            "Runtime-SessionPermissionPolicy".to_string(),
            "runtime_control".to_string(),
            "runtime/session_permission_policy_changed".to_string(),
            [
                ("context_id".to_string(), json!(&current.context_id)),
                ("session_id".to_string(), json!(&current.id)),
                (
                    "previous_permission_mode".to_string(),
                    json!(previous.permission_mode),
                ),
                (
                    "permission_mode".to_string(),
                    json!(current.permission_mode),
                ),
                (
                    "previous_sandbox_mode".to_string(),
                    json!(previous.sandbox_mode),
                ),
                ("sandbox_mode".to_string(), json!(current.sandbox_mode)),
                (
                    "effective_permission_mode".to_string(),
                    json!(effective.mode),
                ),
                (
                    "effective_sandbox_mode".to_string(),
                    json!(effective.sandbox_mode),
                ),
                (
                    "effective_approval_policy".to_string(),
                    json!(effective.approval_policy),
                ),
                ("effective_reviewer".to_string(), json!(effective.reviewer)),
                (
                    "effective_immediately".to_string(),
                    json!("subsequently_started_tool_operations"),
                ),
            ]
            .into_iter()
            .collect(),
        );
        self.inner.bus.publish(changed).await?;
        Ok(())
    }

    pub fn auto_review_model(&self) -> Option<String> {
        self.inner.permissions.auto_review_model()
    }

    /// Change the built-in permission reviewer route without affecting the
    /// conversation model. `None` restores the live main-model client.
    pub fn set_auto_review_model(&self, model: Option<&str>) -> Result<(), RuntimeError> {
        let reviewer = self
            .inner
            .auto_review_provider
            .as_ref()
            .ok_or("the current Runtime is not using the built-in automatic reviewer; its review model cannot be changed")?;
        let model = model.map(str::trim).filter(|value| !value.is_empty());
        let separate_client = if let Some(model) = model {
            let config = self.provider_catalog_config()?;
            let (client, selected) = build_configured_client(&config, None, Some(model))?;
            client
                .attach_provider_account_state_store(Arc::clone(&self.inner.store)
                    as Arc<dyn crate::memory::ProviderAccountStateStore>);
            client.attach_agent_provider_binding_store(
                Arc::clone(&self.inner.store) as Arc<dyn AgentProviderBindingStore>
            );
            client.attach_provider_auth_manager(Arc::clone(&self.inner.provider_auth_manager));
            tracing::info!(
                route = model,
                provider = %selected.id,
                physical_model = %selected.model,
                event_code = "runtime.auto_review.route_hot_switched",
                "Auto-review hot-switched to an independent Model Route"
            );
            Some(client)
        } else {
            None
        };
        let active_client = separate_client
            .as_ref()
            .cloned()
            .unwrap_or_else(|| Arc::clone(&self.inner.client));
        reviewer.replace_client(active_client, separate_client.is_none())?;
        *self
            .inner
            .reviewer_client
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = separate_client;
        let model = model.map(str::to_string);
        self.inner.permissions.set_auto_review_model(model.clone());
        self.inner
            .provider_catalog_config
            .write()
            .map_err(|_| std::io::Error::other("Provider catalog lock poisoned"))?
            .permissions
            .auto_review_model = model;
        Ok(())
    }

    pub async fn start(&self) -> Result<(), RuntimeError> {
        Box::pin(self.start_inner()).await
    }

    async fn start_inner(&self) -> Result<(), RuntimeError> {
        let _guard = self.inner.start_lock.lock().await;
        if self.inner.started.load(Ordering::Acquire) {
            return Ok(());
        }
        self.ensure_principal(PrincipalAssertion {
            principal_id: self.inner.identity.principal_id.clone(),
            provider_id: RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID.to_string(),
            assurance: "runtime-default".to_string(),
            display_name: None,
        })
        .await?;
        if self
            .inner
            .store
            .get_agent(&self.inner.identity.agent_id)
            .await?
            .is_none()
        {
            self.inner
                .store
                .ensure_agent(NewAgent {
                    id: self.inner.identity.agent_id.clone(),
                    title: "Default Agent".to_string(),
                    root_context_id: self.inner.identity.context_id.clone(),
                })
                .await?;
        }
        // Missing policies follow this single operator's live catalog, even
        // when it is initially empty. Persisted restrictions remain untouched.
        let mut directory = crate::memory::RuntimeDirectoryQuery {
            kind: crate::memory::RuntimeDirectoryKind::Agents,
            include_archived: true,
            identity_order: true,
            limit: 200,
            ..Default::default()
        };
        loop {
            let page = self
                .inner
                .store
                .read_runtime_directory_page(directory.clone())
                .await?;
            for agent in page.agents {
                self.inner
                    .store
                    .initialize_agent_provider_policy(
                        &agent.id,
                        AgentProviderPolicyMode::Inherit,
                        &[],
                    )
                    .await?;
            }
            if !page.has_more {
                break;
            }
            directory.cursor = page.next_cursor;
        }
        self.inner
            .store
            .ensure_context(NewCognitiveContext {
                id: self.inner.identity.context_id.clone(),
                agent_id: self.inner.identity.agent_id.clone(),
                title: "Default Cognitive Context".to_string(),
            })
            .await?;
        // Archived Sessions cannot receive new work. Register only active
        // routes; archived records remain queryable through the directory and
        // are registered again if the user explicitly reactivates them.
        let mut directory = crate::memory::RuntimeDirectoryQuery {
            kind: crate::memory::RuntimeDirectoryKind::Sessions,
            identity_order: true,
            limit: 200,
            ..Default::default()
        };
        loop {
            let page = self
                .inner
                .store
                .read_runtime_directory_page(directory.clone())
                .await?;
            for session in page.sessions {
                self.inner
                    .permissions
                    .set_session_agent(&session.id, &session.agent_id);
                let bindings = self
                    .inner
                    .store
                    .list_session_principals(&session.id)
                    .await
                    .unwrap_or_default();
                let sole_principal = if bindings.len() == 1 {
                    Some(bindings[0].principal_id.as_str())
                } else {
                    None
                };
                self.inner
                    .permissions
                    .set_session_sole_principal(&session.id, sole_principal);
                self.inner
                    .permissions
                    .set_session_permission_mode(&session.id, session.permission_mode);
                self.inner
                    .permissions
                    .set_session_sandbox_mode(&session.id, session.sandbox_mode);
                self.inner
                    .orchestrator
                    .register_session_context(&session.id, &session.context_id);
            }
            if !page.has_more {
                break;
            }
            directory.cursor = page.next_cursor;
        }
        let principal_policies = self
            .inner
            .store
            .list_principal_policies(None, None, 10_000)
            .await?;
        for policy in principal_policies {
            self.inner.permissions.set_principal_policy(
                &policy.agent_id,
                &policy.principal_id,
                policy.permission_mode,
                policy.sandbox_mode,
            );
        }
        log_message_attachment_recovery(
            reconcile_pending_message_attachments(&self.inner).await?,
            "startup",
        );
        let expired_attachment_stages = self.inner.message_attachment_stages.reap_expired().await?;
        if expired_attachment_stages > 0 {
            tracing::info!(
                removed = expired_attachment_stages,
                event_code = "runtime.message_attachment_stages.reaped",
                "Expired message attachment stages were removed"
            );
        }
        let recovered_cancelled_waiting_approvals = self
            .inner
            .orchestrator
            .reconcile_cancelled_waiting_approval_jobs()
            .await?;
        if recovered_cancelled_waiting_approvals > 0 {
            tracing::info!(
                recovered = recovered_cancelled_waiting_approvals,
                event_code = "runtime.execution_jobs.cancelled_waiting_approvals_reconciled",
                "Cancelled unstarted waiting-approval Execution Jobs were closed"
            );
        }
        let execution_recovery = self
            .inner
            .execution_jobs
            .reconcile_startup(
                self.inner.store.worker_coordination_mode(),
                self.inner.store.as_ref(),
                Some(self.inner.store.as_ref()),
            )
            .await?;
        let recovered_background_outboxes = self
            .inner
            .background_scheduler
            .recover_terminal_background_outboxes()
            .await?;
        if let Ok(mut recovery) = self.inner.recovery.write() {
            *recovery = RuntimeRecoveryStatus {
                preserved_execution_jobs: execution_recovery.preserved_job_ids.len(),
                recovered_execution_jobs: execution_recovery.recovered_receipts.len(),
                requeued_execution_jobs: execution_recovery.requeue_receipts.len(),
                lost_execution_jobs: execution_recovery.lost_receipts.len(),
                recovered_background_outboxes,
                completed_at: Some(chrono::Utc::now()),
            };
        }
        tracing::info!(
            preserved = execution_recovery.preserved_job_ids.len(),
            recovered = execution_recovery.recovered_receipts.len(),
            requeued = execution_recovery.requeue_receipts.len(),
            lost = execution_recovery.lost_receipts.len(),
            recovered_background_outboxes,
            event_code = "runtime.execution_jobs.startup_recovery_completed",
            "Execution Job startup recovery completed"
        );
        self.reconcile_artifact_transfer_scheduler_projections()
            .await?;
        let artifact_transfer_records = self
            .inner
            .store
            .list_execution_jobs(ExecutionJobFilter {
                tool_name: Some(ARTIFACT_TRANSFER_TOOL_NAME.to_string()),
                include_terminal: false,
                newest_first: false,
                ..Default::default()
            })
            .await?;
        // A non-terminal relay parent may already have a succeeded source
        // leg.  The source leg's uploaded stage is still required by the
        // destination leg, even though that child Job is terminal.  Retain
        // deterministic relay-leg stages with their parent so restart GC
        // cannot delete bytes that are between physical hops.
        let mut active_stage_job_ids = artifact_transfer_records
            .iter()
            .map(|job| job.id.clone())
            .collect::<Vec<_>>();
        for job in &artifact_transfer_records {
            if !job.tool_call_id.ends_with(":source") && !job.tool_call_id.ends_with(":destination")
            {
                active_stage_job_ids.extend(
                    ["source", "destination"].map(|leg| {
                        crate::artifact::artifact_transfer_relay_leg_job_id(&job.id, leg)
                    }),
                );
            }
        }
        match self
            .inner
            .artifact_transfer_stages
            .cleanup_except(active_stage_job_ids.iter().map(String::as_str))
            .await
        {
            Ok(removed) if removed > 0 => {
                tracing::info!(
                    event_code = "runtime.artifact_transfer.stage_cleanup_completed",
                    removed,
                    "Artifact Transfer terminal-stage cleanup completed"
                )
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(event_code = "runtime.artifact_transfer.stage_cleanup_failed", %error, "Artifact Transfer startup stage cleanup failed")
            }
        }
        let artifact_transfer_jobs = artifact_transfer_records
            .into_iter()
            .filter(|job| job.status == ExecutionJobStatus::Queued)
            .map(|job| job.id)
            .collect::<Vec<_>>();
        Arc::clone(&self.inner.orchestrator).start().await?;
        Arc::clone(&self.inner.objective_supervisor).start().await?;
        // Loading the operator's persisted catalog/settings establishes a new
        // configuration epoch. This is an explicit recovery fact rather than
        // an unconditional Objective wait reset: only the exact indexed
        // model-configuration dependencies are released.
        self.publish_model_configuration_changed("runtime_started_with_loaded_configuration")
            .await?;
        self.inner.thread_scheduler.recover().await?;
        self.inner.timer_engine.start();
        for job_id in artifact_transfer_jobs {
            self.spawn_artifact_transfer_job(job_id);
        }
        let harness_runtime = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            // Bounded housekeeping only; no model request, replay or data deletion.
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(10));
            loop {
                ticker.tick().await;
                let Some(runtime) = harness_runtime.upgrade() else {
                    break;
                };
                match collect_unused_harnesses(runtime.store.as_ref(), &runtime.harness_registry).await {
                    Ok(removed) if !removed.is_empty() => tracing::info!(
                        count = removed.len(), event_code = "runtime.harness.obsolete_packages_unloaded",
                        "Unused old Harness executables unloaded; source and execution history preserved"
                    ),
                    Ok(_) => {},
                    Err(error) => tracing::warn!(%error,
                        event_code = "runtime.harness.collection_failed",
                        "Harness collection deferred; installed executables preserved"),
                }
            }
        });
        let recall_runtime = Arc::downgrade(&self.inner);
        let recall_worker_id = format!("recall-projector:{}", self.inner.runtime_instance_id);
        tokio::spawn(async move {
            const BATCH_SIZE: usize = 4;
            loop {
                let projected = if let Some(runtime) = recall_runtime.upgrade() {
                    runtime
                        .store
                        .project_recall_outbox_batch(&recall_worker_id, BATCH_SIZE)
                        .await
                } else {
                    break;
                };
                match projected {
                    Ok(batch) if batch.claimed == BATCH_SIZE => {
                        // A full batch proves that a backlog exists. A mere
                        // `yield_now` can schedule this worker again
                        // immediately, allowing a rebuildable Recall
                        // Projection to repeatedly reclaim SQLite's
                        // single-writer slot ahead of Event, Timer, and Execution
                        // commits. Keep throughput high while giving the
                        // authoritative control plane a deterministic window.
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Ok(batch) if batch.claimed > 0 => {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Ok(_) => {
                        // Recall is a rebuildable projection, not scheduler
                        // authority. Avoid four empty database probes per
                        // second on an idle Runtime; new work is still picked
                        // up within a small bounded projection lag.
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    }
                    Err(error) => {
                        tracing::warn!(event_code = "runtime.recall_projection.background_batch_failed", %error, "Recall Projection background batch failed");
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    }
                }
            }
        });
        let edge_runtime = Arc::downgrade(&self.inner);
        let edge_worker_coordination = self.inner.store.worker_coordination_mode();
        let reconcile_interval = std::time::Duration::from_secs(
            self.inner
                .config
                .edge_execution
                .reconcile_interval
                .as_secs()
                .max(1),
        );
        let node_stale_after = self
            .inner
            .config
            .edge_execution
            .node_stale_after
            .as_secs()
            .max(1);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(reconcile_interval);
            let mut background_outbox_recovery_needed = false;
            // Do not classify a freshly started Node before it has one full
            // heartbeat window to reconnect.
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(runtime) = edge_runtime.upgrade() else {
                    break;
                };
                let edge_store = &runtime.store;
                let edge_execution_jobs = &runtime.execution_jobs;
                let edge_background_scheduler = &runtime.background_scheduler;
                let now = chrono::Utc::now();
                match edge_execution_jobs
                    .reconcile_abandoned_runtime_jobs(
                        edge_worker_coordination,
                        edge_store.as_ref(),
                        Some(edge_store.as_ref()),
                        now,
                    )
                    .await
                {
                    Ok(report)
                        if !report.recovered_receipts.is_empty()
                            || !report.requeue_receipts.is_empty()
                            || !report.lost_receipts.is_empty() =>
                    {
                        // Local detached monitors can disappear independently
                        // of their still-live processes. Their fenced uncertain
                        // results need the same durable delivery recovery as
                        // expired Edge background results below.
                        background_outbox_recovery_needed |= report
                            .recovered_receipts
                            .iter()
                            .chain(report.lost_receipts.iter())
                            .any(|receipt| {
                                receipt
                                    .applied_job()
                                    .is_some_and(|job| job.tool_name == "exec/background")
                            });
                        tracing::info!(
                            recovered = report.recovered_receipts.len(),
                            requeued = report.requeue_receipts.len(),
                            lost = report.lost_receipts.len(),
                            event_code = "runtime.execution_jobs.abandoned_owner_reconciled",
                            "Reconciled abandoned Runtime-owned Jobs with their persisted retry policy"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!(
                        event_code = "runtime.execution_jobs.abandoned_owner_recovery_failed",
                        %error, "Abandoned Runtime Job recovery will retry on the next cycle"
                    ),
                }
                let stale_before = now
                    - chrono::Duration::seconds(
                        i64::try_from(node_stale_after).unwrap_or(i64::MAX),
                    );
                match edge_store.reconcile_edge_execution(now, stale_before).await {
                    Ok(report) if report != crate::memory::EdgeReconciliationReport::default() => {
                        tracing::info!(
                            nodes_offline = report.nodes_marked_offline,
                            targets_offline = report.targets_marked_offline,
                            commands_requeued = report.commands_requeued,
                            commands_lost = report.commands_marked_lost,
                            event_code = "runtime.edge_execution.reconciliation_completed",
                            "Edge execution reconciliation completed"
                        );
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(event_code = "runtime.edge_execution.reconciliation_failed", %error, "Edge execution reconciliation failed")
                    }
                }
                match edge_execution_jobs
                    .reconcile_expired_edge_background_jobs(
                        edge_worker_coordination,
                        edge_store.as_ref(),
                        Some(edge_store.as_ref()),
                        now,
                    )
                    .await
                {
                    Ok(report) => {
                        let recovered = report.recovered_receipts.len();
                        let requeued = report.requeue_receipts.len();
                        let lost = report.lost_receipts.len();
                        background_outbox_recovery_needed |= recovered + lost > 0;
                        if recovered + requeued + lost > 0 {
                            tracing::info!(
                                recovered,
                                requeued,
                                lost,
                                event_code = "runtime.edge_background.reconciliation_completed",
                                "Expired Edge background Execution Jobs were reconciled"
                            );
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            event_code = "runtime.edge_background.reconciliation_failed",
                            %error,
                            "Expired Edge background Execution Job reconciliation failed"
                        );
                    }
                }
                if background_outbox_recovery_needed {
                    match edge_background_scheduler
                        .recover_terminal_background_outboxes()
                        .await
                    {
                        Ok(_) => background_outbox_recovery_needed = false,
                        Err(error) => {
                            tracing::warn!(
                                event_code = "runtime.edge_background.outbox_recovery_failed",
                                %error,
                                "Reconciled Edge background results could not be delivered; retrying on the next cycle"
                            );
                        }
                    }
                }
            }
        });
        let attachment_runtime = Arc::downgrade(&self.inner);
        let attachment_recovery_interval = std::time::Duration::from_secs(
            self.inner.config.model_input.pending_import_grace.as_secs(),
        );
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(attachment_recovery_interval).await;
                let Some(runtime) = attachment_runtime.upgrade() else {
                    break;
                };
                match reconcile_pending_message_attachments(&runtime).await {
                    Ok(recovery) => log_message_attachment_recovery(recovery, "periodic"),
                    Err(error) => tracing::warn!(
                        error = %error,
                        event_code = "runtime.message_attachments.periodic_recovery_failed",
                        "Message-input attachment recovery failed and will be retried"
                    ),
                }
                match runtime.message_attachment_stages.reap_expired().await {
                    Ok(removed) if removed > 0 => tracing::info!(
                        removed,
                        event_code = "runtime.message_attachment_stages.reaped",
                        "Expired message attachment stages were removed"
                    ),
                    Ok(_) => {}
                    Err(error) => tracing::warn!(
                        error = %error,
                        event_code = "runtime.message_attachment_stages.reap_failed",
                        "Expired message attachment stages could not be removed"
                    ),
                }
                drop(runtime);
            }
        });
        #[cfg(feature = "experimental-cognitive-coordination")]
        if let Some(service) = self.inner.cognitive_coordination_network.clone() {
            let interrupted = service.recover_interrupted_assignments().await?;
            if interrupted > 0 {
                tracing::warn!(
                    count = interrupted,
                    event_code = "runtime.cognitive_coordination.assignments_interrupted",
                    "Recovered expired Cognitive Coordination Assignments as interrupted"
                );
            }
            service.start_heartbeat();
        }
        self.inner.started.store(true, Ordering::Release);
        Ok(())
    }

    pub fn config(&self) -> &AppConfig {
        &self.inner.config
    }

    /// Supplemental process-local check. The hosted Store separately inspects
    /// durable owners under its transaction mutex before releasing compute.
    #[cfg(feature = "remote-store")]
    pub fn hosted_process_is_quiescent(&self) -> bool {
        let admission = self.inner.orchestrator.activation_admission_snapshot();
        let models = self.inner.orchestrator.model_provider_metrics();
        self.inner.started.load(Ordering::Acquire)
            && admission.queued_activation_ids.is_empty()
            && admission.in_flight_activation_ids.is_empty()
            && admission.suspended_activation_ids.is_empty()
            && admission.waiter_count == 0
            && self.inner.orchestrator.active_plan_child_count() == 0
            && models.in_flight == 0
            && models.queued == 0
            && self
                .inner
                .orchestrator
                .durable_event_writer_metrics()
                .queue_depth
                == 0
            && !self.inner.bus.has_hosted_in_flight_dispatch()
            && !self
                .inner
                .provider_auth_manager
                .has_active_logins()
                .unwrap_or(true)
    }

    #[cfg(feature = "experimental-cognitive-coordination")]
    pub fn cognitive_coordination_network(
        &self,
    ) -> Option<
        Arc<
            crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService,
        >,
    >{
        self.inner.cognitive_coordination_network.clone()
    }

    pub fn artifact_transfer_stages(&self) -> &crate::artifact::ArtifactTransferStageStore {
        &self.inner.artifact_transfer_stages
    }

    pub fn message_attachment_stages(&self) -> &crate::model_input::MessageAttachmentStageStore {
        &self.inner.message_attachment_stages
    }

    pub fn identity(&self) -> &RuntimeIdentity {
        &self.inner.identity
    }

    pub fn secret_backend_id(&self) -> &str {
        self.inner.secret_store.backend_id()
    }

    pub fn recent_secret_usage(
        &self,
        limit: usize,
    ) -> Result<Vec<SecretUseAuditRecord>, RuntimeError> {
        self.inner
            .secret_store
            .recent_usage(limit)
            .map_err(Into::into)
    }

    pub fn managed_secret_metadata(
        &self,
        name: &str,
    ) -> Result<Option<ManagedSecret>, RuntimeError> {
        self.inner.secret_store.metadata(name).map_err(Into::into)
    }
    pub fn list_managed_secrets(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::memory::product_page::CursorPage<ManagedSecret>, RuntimeError> {
        self.inner
            .secret_store
            .metadata_page(cursor, limit)
            .map_err(Into::into)
    }
    pub fn secret_import_page(
        &self,
        backend: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::memory::product_page::CursorPage<SecretImportCandidate>, RuntimeError> {
        self.inner
            .secret_store
            .import_page(backend, cursor, limit)
            .map_err(Into::into)
    }
    pub fn secret_backend_descriptors(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<crate::memory::product_page::CursorPage<serde_json::Value>, RuntimeError> {
        self.inner
            .secret_store
            .backend_descriptors(cursor, limit)
            .map_err(Into::into)
    }

    pub fn put_managed_secret(
        &self,
        name: &str,
        value: &str,
        scope_kind: SecretScopeKind,
        scope_id: Option<String>,
    ) -> Result<ManagedSecret, RuntimeError> {
        self.inner
            .secret_store
            .put(name, value, scope_kind, scope_id)
            .map_err(Into::into)
    }

    pub fn put_managed_secret_with_backend(
        &self,
        name: &str,
        value: &str,
        scope_kind: SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> Result<ManagedSecret, RuntimeError> {
        self.inner
            .secret_store
            .put_with_backend(name, value, scope_kind, scope_id, value_backend)
            .map_err(Into::into)
    }

    pub fn import_managed_secret(
        &self,
        name: &str,
        scope_kind: SecretScopeKind,
        scope_id: Option<String>,
        value_backend: &str,
    ) -> Result<ManagedSecret, RuntimeError> {
        self.inner
            .secret_store
            .import(name, scope_kind, scope_id, value_backend)
            .map_err(Into::into)
    }

    pub fn delete_managed_secret(&self, name: &str) -> Result<bool, RuntimeError> {
        self.inner.secret_store.delete(name).map_err(Into::into)
    }

    pub async fn start_provider_oauth_login(
        &self,
        account_id: &str,
    ) -> Result<OAuthLoginChallenge, RuntimeError> {
        self.inner
            .provider_auth_manager
            .start_login(account_id)
            .await
            .map_err(Into::into)
    }

    pub async fn start_provider_oauth_login_using(
        &self,
        account_id: &str,
        adapter_id: &str,
    ) -> Result<OAuthLoginChallenge, RuntimeError> {
        self.inner
            .provider_auth_manager
            .start_login_using(account_id, adapter_id)
            .await
            .map_err(Into::into)
    }

    /// Register a newly persisted auth account in the live OAuth authority.
    /// This deliberately does not hot-swap Provider routing: the account can
    /// authenticate now, while the saved route becomes active after restart.
    pub fn register_provider_auth_account(
        &self,
        account_id: &str,
        account: AuthAccountConfig,
    ) -> Result<(), RuntimeError> {
        self.inner
            .provider_auth_manager
            .register_account(account_id, account)
            .map_err(Into::into)
    }

    pub fn register_transient_provider_auth_account(
        &self,
        account_id: &str,
        account: AuthAccountConfig,
    ) -> Result<(), RuntimeError> {
        self.inner
            .provider_auth_manager
            .register_transient_account(account_id, account)
            .map_err(Into::into)
    }

    pub fn discard_transient_provider_auth_account(
        &self,
        account_id: &str,
    ) -> Result<bool, RuntimeError> {
        self.inner
            .provider_auth_manager
            .discard_transient_account(account_id)
            .map_err(Into::into)
    }

    pub fn cancel_provider_oauth_login(&self, login_id: &str) -> Result<bool, RuntimeError> {
        self.inner
            .provider_auth_manager
            .cancel_login(login_id)
            .map_err(Into::into)
    }

    pub fn finish_provider_oauth_login(&self, login_id: &str) -> Result<bool, RuntimeError> {
        self.inner
            .provider_auth_manager
            .finish_login(login_id)
            .map_err(Into::into)
    }

    pub fn provider_oauth_login_exists(&self, login_id: &str) -> Result<bool, RuntimeError> {
        self.inner
            .provider_auth_manager
            .has_login(login_id)
            .map_err(Into::into)
    }

    pub async fn remove_provider_auth_account(
        &self,
        account_id: &str,
    ) -> Result<bool, RuntimeError> {
        let removed = self
            .inner
            .provider_auth_manager
            .remove_account(account_id)?;
        let records_removed = self
            .inner
            .store
            .delete_provider_account_records(account_id)
            .await?;
        Ok(removed || records_removed)
    }

    pub async fn mark_provider_auth_account_ready(
        &self,
        account_id: &str,
    ) -> Result<(), RuntimeError> {
        self.inner
            .store
            .put_provider_account_state(
                account_id,
                None,
                crate::memory::ProviderAccountStatus::Ready,
                None,
                None,
                false,
            )
            .await?;
        Ok(())
    }

    pub async fn continue_provider_oauth_login(
        &self,
        login_id: &str,
        completion: OAuthLoginCompletion,
    ) -> Result<OAuthLoginProgress, RuntimeError> {
        self.inner
            .provider_auth_manager
            .continue_login(login_id, completion)
            .await
            .map_err(Into::into)
    }

    pub fn provider_oauth_account_metadata(
        &self,
        account_id: &str,
    ) -> Result<OAuthAccountMetadata, RuntimeError> {
        self.inner
            .provider_auth_manager
            .account_metadata(account_id)
            .map_err(Into::into)
    }

    /// Return a live, secret-free snapshot of subscription limits and token
    /// activity for one authenticated Provider account.
    pub async fn provider_subscription_usage(
        &self,
        account_id: &str,
    ) -> Result<ProviderSubscriptionUsage, RuntimeError> {
        let mut usage = self
            .inner
            .provider_auth_manager
            .subscription_usage(account_id)
            .await?;
        usage.selected_model_alias = Some(self.model());
        Ok(usage)
    }

    pub async fn logout_provider_oauth_account(
        &self,
        account_id: &str,
    ) -> Result<bool, RuntimeError> {
        self.inner
            .provider_auth_manager
            .logout(account_id)
            .await
            .map_err(Into::into)
    }

    /// OAuth capability discovery must remain available before a model
    /// Provider has been configured. First-run Dashboard setup depends only
    /// on the registered auth adapters, not on a valid routing catalog.
    pub fn provider_oauth_adapter_descriptors(
        &self,
    ) -> Vec<crate::provider::auth::AuthAdapterDescriptor> {
        self.inner.provider_auth_manager.adapter_descriptors()
    }

    pub async fn validate_primary_provider(
        &self,
        app_config: &AppConfig,
    ) -> Result<(crate::provider::SelectedProvider, String), crate::provider::ProviderError> {
        let catalog = match EffectiveProviderCatalog::from_config(app_config) {
            Ok(catalog) => catalog,
            Err(_)
                if app_config.providers.is_empty()
                    && app_config.provider_instances.is_empty()
                    && app_config.auth_accounts.is_empty()
                    && app_config.model_routes.is_empty() =>
            {
                EffectiveProviderCatalog::empty()
            }
            Err(error) => return Err(error.into()),
        };
        let mut effective_enabled = BTreeMap::new();
        let mut selectable_enabled = BTreeMap::new();
        let mut account_statuses = BTreeMap::new();
        let mut oauth_metadata_present = std::collections::BTreeSet::new();
        for (account_id, account_config) in &catalog.auth_accounts {
            let state = self
                .inner
                .store
                .get_provider_account_state(account_id)
                .await
                .map_err(|error| -> crate::provider::ProviderError { error.to_string().into() })?;
            let status = state.as_ref().map(|state| state.status);
            if let Some(status) = status {
                account_statuses.insert(account_id.clone(), status);
            }
            let enabled_in_policy = status
                .map(|status| status != crate::memory::ProviderAccountStatus::Disabled)
                .unwrap_or(account_config.enabled);
            effective_enabled.insert(account_id.clone(), enabled_in_policy);

            let is_oauth = account_config.auth_adapter.ends_with("-oauth");
            let has_oauth_meta = is_oauth
                && self
                    .inner
                    .provider_auth_manager
                    .account_metadata(account_id)
                    .is_ok();
            if has_oauth_meta {
                oauth_metadata_present.insert(account_id.clone());
            }
            let fenced = status.is_some_and(|status| {
                matches!(
                    status,
                    crate::memory::ProviderAccountStatus::Disabled
                        | crate::memory::ProviderAccountStatus::Revoked
                        | crate::memory::ProviderAccountStatus::Refreshing
                ) || (is_oauth && status == crate::memory::ProviderAccountStatus::Invalid)
            });
            let selectable = enabled_in_policy && !fenced && (!is_oauth || has_oauth_meta);
            selectable_enabled.insert(account_id.clone(), selectable);
        }

        match crate::provider::routing::RoutedClient::validate_configured_primary_with_runtime(
            app_config,
            Some(self.inner.provider_auth_manager.as_ref()),
            Some(&selectable_enabled),
        ) {
            Ok(result) => Ok(result),
            Err(primary_error) => {
                if let Ok((_, diag_account_id)) =
                    crate::provider::routing::RoutedClient::validate_configured_primary_with_runtime(
                        app_config,
                        Some(self.inner.provider_auth_manager.as_ref()),
                        Some(&effective_enabled),
                    )
                {
                    let status = account_statuses.get(&diag_account_id).copied();
                    let is_oauth = catalog
                        .auth_accounts
                        .get(&diag_account_id)
                        .is_some_and(|account| account.auth_adapter.ends_with("-oauth"));
                    if is_oauth {
                        if status == Some(crate::memory::ProviderAccountStatus::Invalid) {
                            return Err(format!(
                                "OAuth account '{diag_account_id}' authentication is invalid; run `morphz provider account login {diag_account_id}`"
                            )
                            .into());
                        }
                        if status == Some(crate::memory::ProviderAccountStatus::Revoked)
                            || !oauth_metadata_present.contains(&diag_account_id)
                        {
                            return Err(format!(
                                "OAuth account '{diag_account_id}' is not signed in; run `morphz provider account login {diag_account_id}`"
                            )
                            .into());
                        }
                    } else if status == Some(crate::memory::ProviderAccountStatus::Revoked) {
                        return Err(format!("Auth Account '{diag_account_id}' is revoked").into());
                    }
                    if status == Some(crate::memory::ProviderAccountStatus::Refreshing) {
                        return Err(format!(
                            "Auth Account '{diag_account_id}' is currently refreshing"
                        )
                        .into());
                    }
                }
                Err(primary_error)
            }
        }
    }

    /// Authoritative, secret-free Provider control-plane projection shared by
    /// SDK, CLI, HTTP and Dashboard.
    pub async fn provider_control_snapshot(&self) -> Result<ProviderControlSnapshot, RuntimeError> {
        let config = self.provider_catalog_config()?;
        let catalog = match EffectiveProviderCatalog::from_config(&config) {
            Ok(catalog) => catalog,
            Err(_)
                if config.providers.is_empty()
                    && config.provider_instances.is_empty()
                    && config.auth_accounts.is_empty()
                    && config.model_routes.is_empty() =>
            {
                EffectiveProviderCatalog::empty()
            }
            Err(error) => return Err(error.into()),
        };
        let mut auth_accounts = BTreeMap::new();
        for (account_id, config) in &catalog.auth_accounts {
            let mut state = self
                .inner
                .store
                .get_provider_account_state(account_id)
                .await?;
            // Releases before the logout-state fix stored the normal
            // `operator_logout` action in the error field.  Keep those durable
            // revocation fences, but do not expose the action as a current
            // Provider error in the control-plane projection.
            if let Some(state) = state.as_mut() {
                if state.status == crate::memory::ProviderAccountStatus::Revoked
                    && state.last_error_kind.as_deref() == Some("operator_logout")
                {
                    state.last_error_kind = None;
                }
            }
            let effective_enabled = state
                .as_ref()
                .map(|state| state.status != crate::memory::ProviderAccountStatus::Disabled)
                .unwrap_or(config.enabled);
            let oauth = config.auth_adapter.ends_with("-oauth");
            let credential_may_authenticate = state.as_ref().is_none_or(|state| {
                // Routing eligibility is independent of stored login state.
                // Disabling an account does not log it out or erase its identity.
                state.status != crate::memory::ProviderAccountStatus::Revoked
            });
            let oauth_metadata = if oauth && credential_may_authenticate {
                self.inner
                    .provider_auth_manager
                    .account_metadata(account_id)
                    .ok()
            } else {
                None
            };
            auth_accounts.insert(
                account_id.clone(),
                ProviderAccountControlRecord {
                    config: config.clone(),
                    state,
                    effective_enabled,
                    oauth,
                    authenticated: oauth_metadata.is_some(),
                    oauth_metadata,
                },
            );
        }
        Ok(ProviderControlSnapshot {
            generated_at: chrono::Utc::now(),
            oauth_refresh: Some(self.inner.provider_auth_manager.refresh_diagnostics()),
            context_encodings: vec![
                crate::config::PromptCacheStrategy::Delta,
                crate::config::PromptCacheStrategy::Full,
            ],
            selected_model_alias: self.model(),
            allowed_evaluation_models: config.extra_evaluation_models(&self.model()),
            permission_mode: self.inner.permissions.profile().mode,
            reviewer: self.inner.permissions.profile().reviewer,
            auto_review_model: self.auto_review_model(),
            auth_adapters: self.inner.provider_auth_manager.adapter_descriptors(),
            provider_instances: catalog.provider_instances,
            auth_accounts,
            model_routes: catalog.model_routes,
            discovered_models: self.inner.store.list_provider_model_catalog().await?,
        })
    }

    /// Return recent physical Model Attempts across all Contexts for the
    /// operator control plane. Principal-scoped APIs deliberately do not
    /// expose this global projection.
    pub async fn recent_provider_attempts(
        &self,
        limit: usize,
    ) -> Result<Vec<ModelUsageRecord>, RuntimeError> {
        let events = self
            .inner
            .store
            .query(QueryFilter {
                topic: Some("runtime/model_usage".to_string()),
                latest_k: Some(limit.clamp(1, 500)),
                ..Default::default()
            })
            .await?;
        let mut records = events
            .into_iter()
            .filter_map(model_usage_record_from_event)
            .collect::<Vec<_>>();
        records.reverse();
        for record in &mut records {
            record.price(&self.inner.config.usage_pricing);
        }
        Ok(records)
    }

    /// Run a small, explicit control-plane request against one logical route.
    /// The optional account pins the physical Auth Account without changing
    /// the process-wide selected model or normal routing affinity.
    pub async fn diagnose_model_route(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> Result<ModelRouteDiagnostic, RuntimeError> {
        self.inner
            .client
            .diagnose_model_route(alias, account_id)
            .await
    }

    pub(crate) async fn save_setup_observation(
        &self,
        provider_id: &str,
        account_id: &str,
        provider: &crate::config::ProviderInstanceConfig,
        models: &[String],
        profiles: &std::collections::BTreeMap<String, crate::config::ProviderModelConfig>,
    ) -> Result<(), RuntimeError> {
        self.inner
            .store
            .replace_observed_model_catalog(
                provider_id,
                account_id,
                &provider.adapter,
                crate::provider::routing::ROUTE_ADAPTER_VERSION,
                provider.protocol.as_str(),
                "remote_provider",
                models,
                chrono::Utc::now(),
                &provider.base_url,
                profiles,
            )
            .await?;
        Ok(())
    }

    /// Refresh and durably project a Provider's remote physical model
    /// catalog. A failed catalog request never erases the last good snapshot.
    pub async fn refresh_model_catalog(
        &self,
        alias: &str,
        account_id: Option<&str>,
    ) -> Result<ModelRouteDiagnostic, RuntimeError> {
        let diagnostic = self.diagnose_model_route(alias, account_id).await?;
        if diagnostic.catalog_error.is_none() {
            let binding = &diagnostic.binding;
            self.inner
                .store
                .replace_observed_model_catalog(
                    &binding.provider_instance_id,
                    &binding.auth_account_id,
                    &binding.provider_adapter,
                    &binding.provider_adapter_version,
                    &binding.protocol,
                    "remote_provider",
                    &diagnostic.discovered_models,
                    diagnostic.checked_at,
                    &binding.endpoint,
                    &diagnostic.discovered_model_profiles,
                )
                .await?;
        }
        Ok(diagnostic)
    }

    /// Test one Provider account without requiring the account to have an
    /// enabled Model Route already.
    pub async fn diagnose_provider_account(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> Result<ProviderAccountDiagnostic, RuntimeError> {
        self.inner
            .client
            .diagnose_provider_account(account_id, model)
            .await
    }

    /// Refresh and durably project the remote model catalog for one account.
    /// This is the discovery step used before the operator enables models.
    pub async fn refresh_provider_account_catalog(
        &self,
        account_id: &str,
        model: Option<&str>,
    ) -> Result<ProviderAccountDiagnostic, RuntimeError> {
        let diagnostic = self.diagnose_provider_account(account_id, model).await?;
        if diagnostic.catalog_error.is_none() {
            self.inner
                .store
                .replace_observed_model_catalog(
                    &diagnostic.provider_instance_id,
                    &diagnostic.auth_account_id,
                    &diagnostic.provider_adapter,
                    &diagnostic.provider_adapter_version,
                    &diagnostic.protocol,
                    "remote_provider",
                    &diagnostic.discovered_models,
                    diagnostic.checked_at,
                    &diagnostic.endpoint,
                    &diagnostic.discovered_model_profiles,
                )
                .await?;
        }
        Ok(diagnostic)
    }

    /// Dynamically enables or disables an account using durable Runtime
    /// state. Static config remains its startup default; the durable override
    /// is shared across workers and survives restart.
    pub async fn control_provider_account(
        &self,
        account_id: &str,
        expected_revision: Option<u64>,
        action: ProviderAccountControlAction,
    ) -> Result<crate::memory::ProviderAccountStateRecord, RuntimeError> {
        // Dashboard/SDK catalog mutations are hot-applied. Validate against
        // that live catalog instead of the immutable startup snapshot, or an
        // account created after boot can never be enabled or disabled.
        let config = self.provider_catalog_config()?;
        let catalog = EffectiveProviderCatalog::from_config(&config)?;
        if !catalog.auth_accounts.contains_key(account_id) {
            return Err(format!("Auth Account '{account_id}' does not exist").into());
        }
        let status = match action {
            ProviderAccountControlAction::Enable => crate::memory::ProviderAccountStatus::Ready,
            ProviderAccountControlAction::Disable => crate::memory::ProviderAccountStatus::Disabled,
        };
        self.inner
            .store
            .put_provider_account_state(account_id, expected_revision, status, None, None, false)
            .await
    }

    pub async fn authenticate_identity(
        &self,
        evidence: IdentityEvidence,
    ) -> Result<PrincipalAssertion, RuntimeError> {
        self.inner.identity_provider.authenticate(evidence).await
    }

    pub async fn ensure_principal(
        &self,
        assertion: PrincipalAssertion,
    ) -> Result<crate::memory::PrincipalRecord, RuntimeError> {
        self.inner
            .store
            .ensure_principal(NewPrincipal {
                id: assertion.principal_id,
                provider_id: assertion.provider_id,
                assurance: assertion.assurance,
                display_name: assertion.display_name,
            })
            .await
    }

    pub async fn bind_session_principal(
        &self,
        session_id: &str,
        assertion: PrincipalAssertion,
    ) -> Result<crate::memory::SessionPrincipalBinding, RuntimeError> {
        let principal = self.ensure_principal(assertion).await?;
        let binding = self
            .inner
            .store
            .bind_session_principal(session_id, &principal.id)
            .await?;
        if let Some(session) = self.inner.store.get_session(session_id).await? {
            self.inner
                .permissions
                .set_session_agent(&session.id, &session.agent_id);
        }
        let bindings = self
            .inner
            .store
            .list_session_principals(session_id)
            .await
            .unwrap_or_default();
        let sole = if bindings.len() == 1 {
            Some(bindings[0].principal_id.as_str())
        } else {
            None
        };
        self.inner
            .permissions
            .set_session_sole_principal(session_id, sole);
        Ok(binding)
    }

    pub fn default_agent_id(&self) -> &str {
        &self.inner.identity.agent_id
    }

    pub fn profile_for_principal(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> Arc<crate::permission::PermissionProfile> {
        self.inner
            .permissions
            .profile_for_principal(agent_id, principal_id)
    }

    pub async fn get_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> Result<Option<crate::memory::PrincipalPolicyRecord>, RuntimeError> {
        self.inner
            .store
            .get_principal_policy(agent_id, principal_id)
            .await
    }

    pub async fn set_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
        mut update: crate::memory::PrincipalPolicyUpdate,
        revoke_principal_leases: bool,
    ) -> Result<crate::memory::PrincipalPolicyMutation, RuntimeError> {
        if matches!(
            update.permission_mode,
            Some(Some(crate::permission::PermissionMode::Custom))
        ) {
            return Err(
                "Principal permission policies do not accept custom mode without a complete custom policy"
                    .into(),
            );
        }
        match (
            update.permission_mode.is_some(),
            update.sandbox_mode.is_some(),
        ) {
            (true, false) => update.sandbox_mode = Some(None),
            (false, true) => update.permission_mode = Some(None),
            _ => {}
        }
        let mutation = self
            .inner
            .store
            .upsert_principal_policy(agent_id, principal_id, update)
            .await?;
        if let crate::memory::PrincipalPolicyMutation::Updated(ref record) = mutation {
            self.inner.permissions.set_principal_policy(
                &record.agent_id,
                &record.principal_id,
                record.permission_mode,
                record.sandbox_mode,
            );
            if revoke_principal_leases {
                let _ = self
                    .revoke_principal_capability_leases(
                        &record.agent_id,
                        &record.principal_id,
                        "principal_policy_updated",
                        500,
                    )
                    .await;
            }
            let effective = self
                .inner
                .permissions
                .profile_for_principal(&record.agent_id, &record.principal_id);
            let event = Event::new(
                format!(
                    "principal_policy_{}_{}_{}_{}",
                    record.agent_id,
                    record.principal_id,
                    record.revision,
                    chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
                ),
                "Runtime-PrincipalPermissionPolicy".to_string(),
                "principal_policy".to_string(),
                "runtime/principal_policy_changed".to_string(),
                serde_json::Map::from_iter([
                    ("agent_id".to_string(), serde_json::json!(record.agent_id)),
                    (
                        "principal_id".to_string(),
                        serde_json::json!(record.principal_id),
                    ),
                    (
                        "permission_mode".to_string(),
                        serde_json::json!(record.permission_mode.map(|m| m.as_str())),
                    ),
                    (
                        "sandbox_mode".to_string(),
                        serde_json::json!(record.sandbox_mode.map(|m| m.as_str())),
                    ),
                    (
                        "effective_permission_mode".to_string(),
                        serde_json::json!(effective.effective_mode().as_str()),
                    ),
                    (
                        "effective_sandbox_mode".to_string(),
                        serde_json::json!(effective.sandbox_mode.as_str()),
                    ),
                    (
                        "effective_reviewer".to_string(),
                        serde_json::json!(effective.reviewer),
                    ),
                    ("revision".to_string(), serde_json::json!(record.revision)),
                ]),
            );
            let _ = self.inner.bus.publish(event).await;
        }
        Ok(mutation)
    }

    pub async fn revoke_principal_capability_leases(
        &self,
        agent_id: &str,
        principal_id: &str,
        reason: &str,
        limit: usize,
    ) -> Result<(usize, bool), RuntimeError> {
        let bounded = limit.clamp(1, 500);
        let leases = self
            .inner
            .store
            .list_capability_leases(crate::memory::CapabilityLeaseFilter {
                principal_id: Some(principal_id.to_string()),
                agent_id: Some(agent_id.to_string()),
                scope: Some(crate::memory::CapabilityLeaseScope::Principal),
                scope_id: Some(agent_id.to_string()),
                active_at: Some(chrono::Utc::now()),
                limit: Some(bounded + 1),
                ..crate::memory::CapabilityLeaseFilter::default()
            })
            .await?;
        let has_more = leases.len() > bounded;
        let mut revoked = 0usize;
        for lease in leases.into_iter().take(bounded) {
            match self
                .inner
                .store
                .revoke_capability_lease(&lease.id, lease.revision, reason)
                .await?
            {
                crate::memory::CapabilityLeaseMutation::Updated(_) => revoked += 1,
                crate::memory::CapabilityLeaseMutation::Existing(_)
                | crate::memory::CapabilityLeaseMutation::Conflict { .. }
                | crate::memory::CapabilityLeaseMutation::NotFound
                | crate::memory::CapabilityLeaseMutation::Created(_) => {}
            }
        }
        Ok((revoked, has_more))
    }

    pub async fn list_session_principals(
        &self,
        session_id: &str,
    ) -> Result<Vec<crate::memory::SessionPrincipalBinding>, RuntimeError> {
        self.inner.store.list_session_principals(session_id).await
    }

    pub async fn bind_unbound_sessions_to_principal(
        &self,
        assertion: PrincipalAssertion,
        include_archived: bool,
    ) -> Result<usize, RuntimeError> {
        let principal = self.ensure_principal(assertion).await?;
        self.inner
            .store
            .bind_unbound_sessions_to_principal(&principal.id, include_archived)
            .await
    }

    pub async fn read_operator_inventory_page(
        &self,
        request: crate::memory::RuntimeInventoryQuery,
    ) -> Result<crate::memory::RuntimeInventoryPage, RuntimeError> {
        self.inner.store.read_operator_inventory_page(request).await
    }

    pub async fn event_session_points(
        &self,
        context_id: &str,
        event_ids: &[String],
    ) -> Result<Vec<String>, RuntimeError> {
        self.inner
            .store
            .event_session_points(context_id, event_ids)
            .await
    }

    pub async fn read_runtime_directory_page(
        &self,
        query: crate::memory::RuntimeDirectoryQuery,
    ) -> Result<crate::memory::RuntimeDirectoryPage, RuntimeError> {
        self.inner.store.read_runtime_directory_page(query).await
    }

    pub async fn search_principals(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<PrincipalDirectoryPage, RuntimeError> {
        self.inner
            .store
            .search_principals(query, cursor, limit)
            .await
    }

    pub async fn verify_session_principal(
        &self,
        session_id: &str,
        principal_id: &str,
    ) -> Result<bool, RuntimeError> {
        self.inner
            .store
            .verify_session_principal(session_id, principal_id)
            .await
    }

    pub(in crate::runtime) async fn bind_default_principal(
        &self,
        session_id: &str,
    ) -> Result<crate::memory::SessionPrincipalBinding, RuntimeError> {
        self.bind_session_principal(
            session_id,
            PrincipalAssertion {
                principal_id: self.inner.identity.principal_id.clone(),
                provider_id: RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID.to_string(),
                assurance: "runtime-default".to_string(),
                display_name: None,
            },
        )
        .await
    }

    pub async fn inspect_schedule(&self, id: &str) -> Result<Option<ScheduleRecord>, RuntimeError> {
        self.inner.thread_scheduler.inspect(id).await
    }

    /// Persist a host-requested schedule through the same Kernel transaction as
    /// schedule_tx. Authorization belongs to the SDK; no client timer owns it.
    pub async fn create_session_schedule(
        &self,
        session: &SessionRecord,
        principal_id: &str,
        mut request: crate::sdk::SessionScheduleRequest,
    ) -> Result<ScheduleRecord, RuntimeError> {
        let selection = self
            .validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: request.model_alias,
                    reasoning_effort: request.reasoning_effort,
                },
                session.model_alias.as_deref(),
            )
            .await?;
        request.model_alias = selection.model;
        request.reasoning_effort = selection.reasoning_effort;
        let root = format!("client-schedule-{}", request.id);
        let thread_id = crate::memory::stable_thread_id(&root);
        let request_fingerprint = crate::scheduler::stable_command_id(
            "client-schedule",
            &serde_json::to_string(&request)?,
        );
        if let Some(existing) = self.inspect_schedule(&request.id).await? {
            let owner = self
                .inner
                .store
                .get_thread(&existing.thread_id)
                .await?
                .ok_or("Schedule owner missing")?;
            if owner.session_id != session.id
                || owner.initiating_principal_id.as_deref() != Some(principal_id)
                || existing.thread_id != thread_id
                || existing.intent != request.intent
                || owner.supervision.supervisor_id.as_deref() != Some(request_fingerprint.as_str())
            {
                return Err("Schedule identity already belongs to another request".into());
            }
            // The immutable request fingerprint proves retry identity. The
            // current model/depth may have legitimately changed via reschedule.
            return Ok(existing);
        }
        let response_annotations = request
            .response_annotations
            .unwrap_or_else(|| self.default_response_annotations());
        let thread = NewThread {
            response_annotations,
            model_alias: request.model_alias.clone(),
            reasoning_effort: request.reasoning_effort.clone(),
            id: thread_id.clone(),
            agent_id: session.agent_id.clone(),
            context_id: session.context_id.clone(),
            session_id: session.id.clone(),
            initiating_principal_id: Some(principal_id.to_string()),
            root_turn_id: root.clone(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: session.default_target_id.clone(),
            supervision: crate::memory::ThreadSupervision::runtime(request_fingerprint),
        };
        let schedule = crate::memory::NewSchedule {
            reasoning_effort: request.reasoning_effort,
            id: request.id.clone(),
            thread_id,
            source_turn_id: root.clone(),
            intent: request.intent,
            model_alias: request.model_alias,
            not_before: Some(request.not_before),
            interval_seconds: request.interval_seconds,
            dependency_thread_ids: request.dependency_thread_ids,
        };
        let result = self
            .inner
            .scheduler_kernel
            .execute(crate::controllers::PlanController::spawn_supervised_group(
                crate::scheduler::SpawnSupervisedGroupCommand {
                    objectives: vec![],
                    objective_waits: vec![],
                    threads: vec![thread],
                    schedules: vec![schedule],
                    groups: vec![],
                },
                &request.id,
                &root,
                principal_id,
            ))
            .await?;
        let KernelResult::SupervisedGroupSpawned { schedules } = result else {
            return Err("Unexpected schedule result".into());
        };
        let schedule = schedules
            .into_iter()
            .next()
            .ok_or("Missing schedule receipt")?;
        self.inner.thread_scheduler.arm(schedule.clone()).await?;
        Ok(schedule)
    }

    pub async fn pause_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, RuntimeError> {
        self.inner
            .thread_scheduler
            .pause(id, expected_revision)
            .await
    }

    pub async fn resume_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, RuntimeError> {
        self.inner
            .thread_scheduler
            .resume(id, expected_revision)
            .await
    }

    pub async fn reschedule(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<chrono::DateTime<chrono::Utc>>,
        interval_seconds: Option<u64>,
    ) -> Result<ScheduleMutation, RuntimeError> {
        self.inner
            .thread_scheduler
            .reschedule(id, expected_revision, not_before, interval_seconds)
            .await
    }

    pub async fn cancel_schedule(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<ScheduleMutation, RuntimeError> {
        self.inner
            .thread_scheduler
            .cancel(id, expected_revision)
            .await
    }

    pub async fn reschedule_with_model_selection(
        &self,
        id: &str,
        expected_revision: u64,
        not_before: Option<chrono::DateTime<chrono::Utc>>,
        interval_seconds: Option<u64>,
        selection: crate::model_selection::ModelSelection,
    ) -> Result<ScheduleMutation, RuntimeError> {
        let schedule = self.inspect_schedule(id).await?;
        let thread = match schedule.as_ref() {
            Some(schedule) => self.inner.store.get_thread(&schedule.thread_id).await?,
            None => None,
        };
        let session = match thread.as_ref() {
            Some(thread) => self.get_session(&thread.session_id).await?,
            None => None,
        };
        let inherited_model = schedule
            .as_ref()
            .and_then(|schedule| schedule.model_alias.as_deref())
            .or_else(|| {
                thread
                    .as_ref()
                    .and_then(|thread| thread.model_alias.as_deref())
            })
            .or_else(|| {
                session
                    .as_ref()
                    .and_then(|session| session.model_alias.as_deref())
            });
        let selection = self
            .validate_task_model_selection(selection, inherited_model)
            .await?;
        if selection.model.is_some() && selection.reasoning_effort.is_none() {
            // A model-only edit keeps the existing depth; validate that pair
            // without turning an inherited depth into a new explicit override.
            let inherited_effort = schedule
                .as_ref()
                .and_then(|schedule| schedule.reasoning_effort.clone())
                .or_else(|| {
                    thread
                        .as_ref()
                        .and_then(|thread| thread.reasoning_effort.clone())
                })
                .or_else(|| {
                    session
                        .as_ref()
                        .and_then(|session| session.reasoning_effort.clone())
                });
            self.validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: selection.model.clone(),
                    reasoning_effort: inherited_effort,
                },
                inherited_model,
            )
            .await?;
        }
        self.inner
            .thread_scheduler
            .reschedule_with_model_selection(
                id,
                expected_revision,
                not_before,
                interval_seconds,
                selection,
            )
            .await
    }

    /// Human/SDK entry points use the enabled catalog, not the narrower Agent allowlist.
    pub async fn validate_task_model_selection(
        &self,
        mut selection: crate::model_selection::ModelSelection,
        inherited_model: Option<&str>,
    ) -> Result<crate::model_selection::ModelSelection, RuntimeError> {
        selection.normalize()?;
        if selection.model.is_none() && selection.reasoning_effort.is_none() {
            return Ok(selection);
        }
        let options = self.inference_model_options().await?;
        if let Some(model) = &selection.model {
            if !options.iter().any(|option| &option.id == model) {
                return Err(format!("model '{model}' is not present in the enabled model catalog; no fallback performed").into());
            }
        }
        let fallback = self.model();
        let effective_model = selection
            .model
            .as_deref()
            .or(inherited_model)
            .unwrap_or(&fallback);
        if let Some(effort) = selection
            .reasoning_effort
            .as_deref()
            .filter(|effort| *effort != "provider_default")
        {
            if let Some(supported) = options
                .iter()
                .find(|option| option.id == effective_model)
                .and_then(|option| option.supported_reasoning_efforts.as_ref())
            {
                if !supported.iter().any(|candidate| candidate == effort) {
                    return Err(format!(
                        "reasoning effort '{effort}' is not supported by model '{effective_model}'"
                    )
                    .into());
                }
            } else if effort == "xhigh" {
                return Err(format!("reasoning effort 'xhigh' is not declared supported by model '{effective_model}'").into());
            }
        }
        Ok(selection)
    }

    pub fn sqlite_database_path(&self) -> Option<&str> {
        self.inner.sqlite_database_path.as_deref()
    }

    pub fn storage_label(&self) -> &str {
        &self.inner.storage_label
    }

    /// Active model reasoning profile used by subsequent evaluations. The
    /// Runtime itself is storage-agnostic; embedding surfaces may persist a
    /// change before applying it here.
    pub fn reasoning_effort(&self) -> Option<ReasoningEffort> {
        self.inner.client.reasoning_effort()
    }

    pub fn default_response_annotations(&self) -> crate::response_annotations::Protocol {
        *self
            .inner
            .default_response_annotations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Persist before publishing the new default; no active Thread, Job, tool
    /// definition or Objective is changed or woken by this operator preference.
    pub fn set_default_response_annotations(
        &self,
        mode: crate::response_annotations::Protocol,
        expected: crate::response_annotations::Protocol,
        path: &std::path::Path,
    ) -> Result<bool, RuntimeError> {
        let mut current = self
            .inner
            .default_response_annotations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if *current == mode {
            return Ok(true);
        }
        if *current != expected {
            return Ok(false);
        }
        crate::config::save_managed_response_annotations_at(path, mode)?;
        *current = mode;
        Ok(true)
    }

    /// Effective level sent to the selected route after applying the native
    /// vocabulary of every physical candidate. Known reasoning models resolve
    /// to an explicit supported level instead of exposing an ambiguous default.
    pub fn effective_reasoning_effort(&self) -> Option<ReasoningEffort> {
        let model = self.model();
        self.effective_reasoning_effort_for_model(&model)
    }

    pub(in crate::runtime) fn effective_reasoning_effort_for_model(
        &self,
        model: &str,
    ) -> Option<ReasoningEffort> {
        let configured = self.reasoning_effort();
        let config = self.provider_catalog_config().ok()?;
        let catalog = EffectiveProviderCatalog::from_config(&config).ok();
        let route = catalog
            .as_ref()
            .and_then(|catalog| catalog.resolve_route(model).ok())
            .map(|(_, route)| route);
        let common_supported = if let (Some(catalog), Some(route)) = (catalog.as_ref(), route) {
            let capabilities = route
                .candidates
                .iter()
                .filter_map(|candidate| {
                    let provider = catalog.provider_instances.get(&candidate.provider)?;
                    Some(crate::provider::model_reasoning_efforts(
                        provider.adapter.as_str(),
                        provider.protocol,
                        candidate.model.as_str(),
                        provider.models.get(&candidate.model),
                    ))
                })
                .collect::<Vec<_>>();
            crate::provider::common_reasoning_efforts_typed(&capabilities)
        } else {
            config
                .llm
                .provider
                .as_deref()
                .and_then(|id| config.providers.get(id))
                .and_then(|provider| {
                    crate::provider::model_reasoning_efforts(
                        "openai-compatible",
                        provider.protocol,
                        model,
                        provider.models.get(model),
                    )
                })
        };
        let Some(configured) = configured else {
            return common_supported
                .as_deref()
                .and_then(crate::provider::default_reasoning_effort_for_levels);
        };
        let resolved = if let (Some(catalog), Some(route)) = (catalog.as_ref(), route) {
            let mut effective = route.candidates.iter().filter_map(|candidate| {
                let provider = catalog.provider_instances.get(&candidate.provider)?;
                Some(normalize_reasoning_effort_for_model(
                    provider.adapter.as_str(),
                    candidate.model.as_str(),
                    Some(configured),
                ))
            });
            let first = effective.next().unwrap_or(Some(configured));
            if effective.all(|candidate| candidate == first) {
                first
            } else {
                None
            }
        } else {
            Some(configured)
        }?;
        if let Some(levels) = common_supported.as_deref() {
            if !levels.contains(&resolved) {
                return crate::provider::resolve_reasoning_effort(levels, Some(resolved));
            }
        }
        Some(resolved)
    }

    pub fn model(&self) -> String {
        self.inner
            .client
            .model()
            .unwrap_or_else(|| self.inner.config.llm.model.clone())
    }

    pub fn configured_models(&self) -> Vec<String> {
        let mut models = self
            .inner
            .config
            .llm
            .models
            .iter()
            .map(|model| model.trim())
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned)
            .collect::<Vec<_>>();
        let configured = self.inner.config.llm.model.trim();
        if !configured.is_empty() && !models.iter().any(|model| model == configured) {
            models.insert(0, configured.to_string());
        }
        if let Ok(config) = self.provider_catalog_config() {
            models.extend(config.model_routes.keys().cloned());
        }
        models.sort();
        models.dedup();
        models
    }

    /// Build the conversation model selector from explicit operator
    /// enablement. Remote discovery is used to validate new selections, but
    /// it is observational cache data and must not make an already enabled
    /// model disappear after a database move, restart, or failed refresh.
    /// Model Route IDs remain control values, but are never exposed as if they
    /// were physical model names.
    pub async fn inference_model_options(&self) -> Result<Vec<InferenceModelOption>, RuntimeError> {
        let config = self.provider_catalog_config()?;
        let snapshot = self.provider_control_snapshot().await?;
        let routed_names = config
            .model_routes
            .iter()
            .flat_map(|(route_id, route)| {
                std::iter::once(route_id.as_str()).chain(route.aliases.iter().map(String::as_str))
            })
            .collect::<HashSet<_>>();
        let mut options = Vec::new();

        for (route_id, route) in &snapshot.model_routes {
            let available_candidates = route
                .candidates
                .iter()
                .filter_map(|candidate| {
                    let provider = snapshot.provider_instances.get(&candidate.provider)?;
                    let account_available = |account_id: &str| {
                        snapshot
                            .auth_accounts
                            .get(account_id)
                            .is_some_and(|account| {
                                account.effective_enabled
                                    && (!account.oauth || account.authenticated)
                            })
                    };
                    let available = match candidate.account.as_deref() {
                        Some(account_id) => account_available(account_id),
                        None => provider
                            .accounts
                            .iter()
                            .any(|account_id| account_available(account_id)),
                    };
                    available.then_some((candidate, provider))
                })
                .collect::<Vec<_>>();
            let mut physical_models = available_candidates
                .iter()
                .map(|(candidate, _)| candidate.model.clone())
                .collect::<Vec<_>>();
            physical_models.sort();
            physical_models.dedup();
            if physical_models.is_empty() {
                continue;
            }
            let reasoning_capabilities = available_candidates
                .iter()
                .map(|(candidate, provider)| {
                    crate::provider::model_reasoning_efforts(
                        provider.adapter.as_str(),
                        provider.protocol,
                        candidate.model.as_str(),
                        provider.models.get(&candidate.model),
                    )
                })
                .collect::<Vec<_>>();
            let label = route
                .display_alias
                .as_deref()
                .into_iter()
                .chain(route.aliases.iter().map(String::as_str))
                .map(str::trim)
                .find(|alias| !alias.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| physical_models.join(" / "));
            options.push(InferenceModelOption {
                id: route_id.clone(),
                label,
                physical_models,
                aliases: route.aliases.clone(),
                supported_reasoning_efforts: common_supported_reasoning_efforts(
                    &reasoning_capabilities,
                ),
                source: "configured".to_string(),
            });
        }

        // Preserve direct, explicitly entered models that do not resolve to a
        // managed route. They are already physical names supplied by the
        // operator, not guessed aliases manufactured by OAuth setup.
        for model in config
            .llm
            .models
            .iter()
            .chain(std::iter::once(&config.llm.model))
            .map(|model| model.trim())
            .filter(|model| !model.is_empty() && !routed_names.contains(*model))
        {
            if options.iter().any(|option| option.id == model) {
                continue;
            }
            options.push(InferenceModelOption {
                id: model.to_string(),
                label: model.to_string(),
                physical_models: vec![model.to_string()],
                aliases: Vec::new(),
                supported_reasoning_efforts: config
                    .providers
                    .get(config.llm.provider.as_deref().unwrap_or_default())
                    .and_then(|provider| {
                        crate::provider::model_reasoning_efforts(
                            "openai-compatible",
                            provider.protocol,
                            model,
                            provider.models.get(model),
                        )
                        .map(|levels| {
                            levels
                                .into_iter()
                                .map(|level| level.as_str().to_string())
                                .collect()
                        })
                    }),
                source: "manual".to_string(),
            });
        }
        options.sort_by(|left, right| {
            left.label
                .cmp(&right.label)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(options)
    }

    pub async fn set_model(&self, model: &str) -> Result<(), RuntimeError> {
        let model = model.trim();
        if !self
            .configured_models()
            .iter()
            .any(|allowed| allowed == model)
        {
            return Err(format!("model '{model}' is not enabled; runtime switch rejected").into());
        }
        let catalog = {
            let mut catalog = self
                .inner
                .provider_catalog_config
                .write()
                .map_err(|_| std::io::Error::other("Provider catalog lock poisoned"))?;
            self.inner.client.set_model(model)?;
            catalog.llm.model = model.to_string();
            self.inner
                .context_engine
                .set_evaluation_model_policy(model, catalog.llm.allowed_evaluation_models.clone());
            catalog.clone()
        };
        let mut capacity = resolve_model_context_capacity(&catalog, model);
        if let Some(limit) = self
            .inner
            .model_prompt_token_limit_overrides
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(model)
            .copied()
        {
            capacity.prompt_token_limit = limit;
            capacity.source = "managed-provider-model-override".to_string();
        }
        *self
            .inner
            .model_context_capacity
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = capacity.clone();
        self.inner
            .model_context_capacities
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(model.to_string(), capacity);
        self.publish_model_configuration_changed("selected_model_changed")
            .await?;
        Ok(())
    }

    pub fn model_context_capacity(&self) -> ModelContextCapacity {
        self.inner
            .model_context_capacity
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub async fn set_model_prompt_token_limit(
        &self,
        model: &str,
        prompt_token_limit: usize,
    ) -> Result<(), RuntimeError> {
        let model = model.trim();
        if prompt_token_limit == 0 {
            return Err("model physical input capacity must be greater than 0".into());
        }
        if !self
            .configured_models()
            .iter()
            .any(|allowed| allowed == model)
        {
            return Err(format!("model '{model}' is not enabled; capacity update rejected").into());
        }
        self.inner
            .model_prompt_token_limit_overrides
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(model.to_string(), prompt_token_limit);
        let catalog = self.provider_catalog_config()?;
        let mut model_capacity = resolve_model_context_capacity(&catalog, model);
        model_capacity.prompt_token_limit = prompt_token_limit;
        model_capacity.source = "managed-provider-model-override".to_string();
        self.inner
            .model_context_capacities
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(model.to_string(), model_capacity);
        if self.model() == model {
            let mut capacity = resolve_model_context_capacity(&catalog, model);
            capacity.prompt_token_limit = prompt_token_limit;
            capacity.source = "managed-provider-model-override".to_string();
            *self
                .inner
                .model_context_capacity
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = capacity;
        }
        self.publish_model_configuration_changed("model_prompt_token_limit_changed")
            .await?;
        Ok(())
    }

    pub async fn context_token_budget(
        &self,
        context_id: &str,
    ) -> Result<ContextTokenBudget, RuntimeError> {
        self.inner
            .context_engine
            .context_token_budget(context_id)
            .await
    }

    pub async fn context_token_budget_for_model(
        &self,
        context_id: &str,
        model: Option<&str>,
    ) -> Result<ContextTokenBudget, RuntimeError> {
        self.inner
            .context_engine
            .context_token_budget_for_model(context_id, model)
            .await
    }

    pub async fn context_token_budget_for_session(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<ContextTokenBudget, RuntimeError> {
        self.context_token_budget_for_session_model(context_id, session_id, None)
            .await
    }

    pub async fn context_token_budget_for_session_model(
        &self,
        context_id: &str,
        session_id: &str,
        model_override: Option<&str>,
    ) -> Result<ContextTokenBudget, RuntimeError> {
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
        let model = model_override
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(ToOwned::to_owned)
            .or(session.model_alias)
            .unwrap_or_else(|| self.model());
        self.inner
            .context_engine
            .context_token_budget_for_model(context_id, Some(&model))
            .await
    }

    pub async fn update_context_token_budget(
        &self,
        context_id: &str,
        requested_hard_token_limit: Option<u64>,
        expected_revision: u64,
    ) -> Result<ContextTokenBudgetUpdate, RuntimeError> {
        let mutation = self
            .inner
            .store
            .update_context_token_budget(context_id, requested_hard_token_limit, expected_revision)
            .await?;
        match mutation {
            ContextTokenBudgetMutation::Updated(_) => Ok(ContextTokenBudgetUpdate::Updated(
                self.context_token_budget(context_id).await?,
            )),
            ContextTokenBudgetMutation::Conflict(_) => Ok(ContextTokenBudgetUpdate::Conflict(
                self.context_token_budget(context_id).await?,
            )),
            ContextTokenBudgetMutation::NotFound => Ok(ContextTokenBudgetUpdate::NotFound),
        }
    }

    pub async fn context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> Result<Option<ContextCapabilityBindingRecord>, RuntimeError> {
        self.inner
            .store
            .get_context_capability_binding(context_id, capability_id)
            .await
    }

    pub fn experimental_feature_statuses(
        &self,
    ) -> Result<Vec<crate::experimental::ExperimentalFeatureStatus>, RuntimeError> {
        crate::experimental::statuses(&self.inner.config.experimental.enabled)
            .map_err(|error| error.into())
    }

    pub async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> Result<ContextCapabilityBindingUpdate, RuntimeError> {
        let feature = crate::experimental::feature(capability_id)?;
        if enabled {
            crate::experimental::require_enabled(
                &self.inner.config.experimental.enabled,
                feature.name,
            )?;
        }
        let mutation = self
            .inner
            .store
            .update_context_capability_binding(context_id, feature.name, enabled, expected_revision)
            .await?;
        Ok(match mutation {
            ContextCapabilityBindingMutation::Updated(binding) => {
                ContextCapabilityBindingUpdate::Updated(binding)
            }
            ContextCapabilityBindingMutation::Conflict(binding) => {
                ContextCapabilityBindingUpdate::Conflict(binding)
            }
            ContextCapabilityBindingMutation::NotFound => ContextCapabilityBindingUpdate::NotFound,
        })
    }

    pub async fn set_reasoning_effort(
        &self,
        effort: Option<ReasoningEffort>,
    ) -> Result<(), RuntimeError> {
        self.inner
            .client
            .set_reasoning_effort(effort)
            .map_err(|error| -> RuntimeError { error.into() })?;
        self.publish_model_configuration_changed("reasoning_effort_changed")
            .await
    }

    pub fn tool_names(&self) -> Vec<String> {
        self.inner
            .registry
            .definitions()
            .iter()
            .map(|definition| definition.name.clone())
            .collect()
    }

    pub fn physical_tool_names(&self) -> Vec<String> {
        self.inner.registry.physical_tool_names()
    }

    pub fn execution_policy_digest(&self) -> String {
        self.inner.permissions.policy_digest()
    }

    pub(crate) fn execution_workspace_root(&self) -> PathBuf {
        self.inner
            .permissions
            .startup_profile()
            .workspace_root
            .clone()
    }

    pub(crate) fn edge_tool_approval_requirement(
        &self,
        command: &crate::memory::EdgeCommandRecord,
    ) -> Result<Option<ApprovalRequirement>, RuntimeError> {
        self.edge_tool_approval_requirement_with_override(command, None)
    }

    pub(crate) fn edge_tool_approval_requirement_with_override(
        &self,
        command: &crate::memory::EdgeCommandRecord,
        permission_override: Option<crate::permission::EdgePermissionOverride>,
    ) -> Result<Option<ApprovalRequirement>, RuntimeError> {
        let tool = self.inner.registry.get(&command.tool_name).ok_or_else(|| {
            format!(
                "Edge Node has not registered physical tool '{}'",
                command.tool_name
            )
        })?;
        if tool.execution_class() != crate::tool::ToolExecutionClass::PhysicalJob {
            return Err(format!(
                "Edge Node rejected approval for Runtime logical tool '{}'",
                command.tool_name
            )
            .into());
        }
        if tool
            .execution_routing_for_arguments(&command.arguments)?
            .uses_runtime_host()
        {
            return Err(format!(
                "Edge Node cannot approve Runtime-host tool '{}'",
                command.tool_name
            )
            .into());
        }
        let remote_secrets_delegated = serde_json::from_value::<
            crate::execution_target::ExecutionRouteSnapshot,
        >(command.route.clone())
        .is_ok_and(|route| route.backend_kind == crate::memory::ExecutionTargetKind::EdgeNode);
        crate::tool::CURRENT_EDGE_REMOTE_SECRETS_DELEGATED.sync_scope(
            remote_secrets_delegated,
            || {
                crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE.sync_scope(
                    permission_override,
                    || {
                        let check = || tool.approval_requirement(&command.arguments);
                        if command.tool_name == crate::computer_use::TOOL {
                            crate::computer_use::describe_edge_approval(command, check)
                        } else {
                            check()
                        }
                    },
                )
            },
        )
    }

    /// Invoke the Node-local reviewer. The request is constructed from the
    /// cloud Job's immutable authority scope plus the local Tool preflight;
    /// cloud approval decisions are deliberately not accepted here.
    #[cfg(test)]
    pub(crate) async fn review_edge_tool_permission(
        &self,
        request: &crate::approval::ApprovalRequest,
    ) -> Result<ApprovalDecision, RuntimeError> {
        self.inner.permissions.review(request).await
    }

    /// Executes one cloud-issued Edge command inside this Runtime's local
    /// permission broker and native sandbox. The Edge transport owns the
    /// durable remote Job; this method deliberately does not create a second
    /// local Execution Job or let the caller bypass Tool classification.
    pub async fn execute_edge_tool(
        &self,
        command: &crate::memory::EdgeCommandRecord,
    ) -> Result<String, RuntimeError> {
        self.execute_edge_tool_with_local_authority(command, false)
            .await
    }

    /// Executes a command whose Provider-local Target configuration is itself
    /// the user's durable authorization for the exact generated boundary
    /// expansion (for example a managed SSH endpoint using ssh-agent). This
    /// never weakens protected paths and never trusts a cloud-provided grant:
    /// the boolean is supplied only by the local Edge control plane after it
    /// reads an explicitly approved local endpoint descriptor.
    pub(crate) async fn execute_edge_tool_with_local_authority(
        &self,
        command: &crate::memory::EdgeCommandRecord,
        provider_local_preauthorized: bool,
    ) -> Result<String, RuntimeError> {
        self.execute_edge_tool_streaming(command, provider_local_preauthorized, None)
            .await
    }

    pub(crate) async fn execute_edge_tool_streaming(
        &self,
        command: &crate::memory::EdgeCommandRecord,
        provider_local_preauthorized: bool,
        output_sink: Option<tokio::sync::mpsc::Sender<crate::tool::ToolOutputChunk>>,
    ) -> Result<String, RuntimeError> {
        self.execute_edge_tool_streaming_with_authority(
            command,
            provider_local_preauthorized,
            None,
            None,
            output_sink,
        )
        .await
    }

    pub(crate) async fn execute_edge_tool_streaming_with_authority(
        &self,
        command: &crate::memory::EdgeCommandRecord,
        provider_local_preauthorized: bool,
        permission_override: Option<crate::permission::EdgePermissionOverride>,
        delegated_grant: Option<crate::permission::DurableApprovalGrant>,
        output_sink: Option<tokio::sync::mpsc::Sender<crate::tool::ToolOutputChunk>>,
    ) -> Result<String, RuntimeError> {
        self.execute_edge_tool_streaming_with_authority_and_secrets(
            command,
            provider_local_preauthorized,
            permission_override,
            delegated_grant,
            None,
            output_sink,
        )
        .await
    }

    pub(crate) async fn execute_edge_tool_streaming_with_authority_and_secrets(
        &self,
        command: &crate::memory::EdgeCommandRecord,
        provider_local_preauthorized: bool,
        permission_override: Option<crate::permission::EdgePermissionOverride>,
        delegated_grant: Option<crate::permission::DurableApprovalGrant>,
        materialized_secrets: Option<HashMap<String, zeroize::Zeroizing<String>>>,
        output_sink: Option<tokio::sync::mpsc::Sender<crate::tool::ToolOutputChunk>>,
    ) -> Result<String, RuntimeError> {
        let tool = self.inner.registry.get(&command.tool_name).ok_or_else(|| {
            format!(
                "Edge Node has not registered physical tool '{}'",
                command.tool_name
            )
        })?;
        if tool.execution_class() != crate::tool::ToolExecutionClass::PhysicalJob {
            return Err(format!(
                "Edge Node rejected Runtime logical tool '{}'; the remote protocol accepts physical tools only",
                command.tool_name
            )
            .into());
        }
        let routing = tool.execution_routing_for_arguments(&command.arguments)?;
        if routing.uses_runtime_host() {
            return Err(format!(
                "Edge Node rejected Runtime host tool '{}'; host tools run only on the Runtime host",
                command.tool_name
            )
            .into());
        }
        let node_scope = command.provider_node_id.clone();
        let target_scope = command.target_id.clone();
        let execution_target_scope = Some(command.target_id.clone());
        let job_scope = command.job_id.clone();
        let principal_scope = Some(self.inner.identity.principal_id.clone());
        let artifact_transfer = routing == crate::tool::ToolExecutionRouting::ArtifactTransfer;
        let runtime = self.clone();
        let remote_secrets_delegated = materialized_secrets.is_some();
        let durable_grant = if provider_local_preauthorized {
            crate::tool::CURRENT_EDGE_REMOTE_SECRETS_DELEGATED
                .sync_scope(remote_secrets_delegated, || {
                    crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE
                        .sync_scope(permission_override.clone(), || {
                            tool.approval_requirement(&command.arguments)
                        })
                })?
                .map(|requirement| crate::permission::DurableApprovalGrant {
                    approval_id: format!("edge-local-authority:{}", command.target_id),
                    grant_id: format!(
                        "edge-local-authority:{}:{}",
                        command.target_id, command.job_id
                    ),
                    policy_digest: crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE
                        .sync_scope(permission_override.clone(), || {
                            self.inner.permissions.policy_digest()
                        }),
                    action: requirement.action,
                    requested: requirement.requested,
                })
        } else {
            delegated_grant
        };
        // The calling Runtime, not the tool arguments, sets the available
        // result space. Older routes keep the bounded standalone default.
        let read_budget = command
            .route
            .get(crate::execution_target::EDGE_READ_BUDGET_KEY)
            .filter(|_| command.tool_name == "read")
            .and_then(serde_json::Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let execution = crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE
            .scope(permission_override, async move {
                crate::tool::CURRENT_TOOL_OUTPUT_SINK
                    .scope(output_sink, async move {
                        crate::tool::CURRENT_PRINCIPAL_ID
                            .scope(principal_scope, async move {
                                crate::permission::CURRENT_DURABLE_APPROVAL
                                    .scope(durable_grant, async move {
                                        crate::tool::CURRENT_ATTEMPT_ID
                                            .scope(job_scope.clone(), async move {
                                                crate::tool::CURRENT_CONTEXT_ID
                                                    .scope(
                                                        format!("edge-context:{node_scope}"),
                                                        async move {
                                                            crate::tool::CURRENT_SESSION_ID
                                                                .scope(
                                                                    format!(
                                                                        "edge-session:{target_scope}"
                                                                    ),
                                                                    async move {
                                                                        crate::tool::CURRENT_EXECUTION_TARGET_ID
                                                                            .scope(
                                                                                execution_target_scope,
                                                                                async move {
                                                                                    if artifact_transfer {
                                                                                        runtime
                                                                                            .execute_edge_artifact_transfer(
                                                                                                command,
                                                                                            )
                                                                                            .await
                                                                                    } else if matches!(command.tool_name.as_str(), crate::computer_use::TOOL | crate::host_tools::BROWSER_USE) {
                                                                                        crate::computer_use::execute_edge(tool.as_ref(),command).await
                                                                                    } else if let Some(secrets) = materialized_secrets {
                                                                                        crate::tool::CURRENT_EDGE_MATERIALIZED_SECRETS
                                                                                            .scope(secrets, tool.execute(&command.arguments))
                                                                                            .await
                                                                                    } else {
                                                                                        tool.execute(
                                                                                            &command.arguments,
                                                                                        )
                                                                                        .await
                                                                                    }
                                                                                },
                                                                            )
                                                                            .await
                                                                    },
                                                                )
                                                                .await
                                                        },
                                                    )
                                                    .await
                                            })
                                            .await
                                    })
                                    .await
                            })
                            .await
                    })
                    .await
            });
        crate::tool::CURRENT_RESULT_CHARS
            .scope(read_budget, execution)
            .await
    }

    pub(in crate::runtime) async fn execute_edge_artifact_transfer(
        &self,
        command: &crate::memory::EdgeCommandRecord,
    ) -> Result<String, RuntimeError> {
        if command.route.get("source").is_none() && command.route.get("destination").is_none() {
            // A local Edge transfer has already been localized by the worker.
            // It uses the ordinary local Tool, not the cross-target dispatcher.
            let route: crate::execution_target::ExecutionRouteSnapshot =
                serde_json::from_value(command.route.clone())?;
            let request = crate::artifact::transfer_request_from_tool_arguments(
                &command.arguments,
                format!("transfer:{}", command.job_id),
            )?;
            if route.target_id != crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
                || request.source.target_id != route.target_id
                || request.destination.target_id != route.target_id
            {
                return Err(
                    "Edge local Artifact request does not match its localized Route".into(),
                );
            }
            return self
                .inner
                .registry
                .get(ARTIFACT_TRANSFER_TOOL_NAME)
                .ok_or("Edge Runtime has not registered transfer")?
                .execute(&command.arguments)
                .await;
        }
        let routes: crate::execution_target::ArtifactTransferRouteSnapshot =
            serde_json::from_value(command.route.clone())?;
        let request = crate::artifact::transfer_request_from_tool_arguments(
            &command.arguments,
            format!("transfer:{}", command.job_id),
        )?;
        let scope = crate::execution_target::edge_execution_scope_from_route(&command.route)?;
        let now = chrono::Utc::now();
        let job = crate::memory::ExecutionJobRecord {
            id: command.job_id.clone(),
            revision: command.revision,
            activation_id: command.job_id.clone(),
            thread_id: scope.thread_id,
            agent_id: scope.agent_id,
            context_id: scope.context_id,
            session_id: scope.session_id,
            initiating_principal_id: Some(scope.principal_id),
            target_id: routes.destination.target_id.clone(),
            tool_call_id: command.job_id.clone(),
            tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            request: serde_json::json!({}),
            status: crate::memory::ExecutionJobStatus::Running,
            retry_safety: crate::memory::ExecutionRetrySafety::Idempotent,
            claimed_by: command.claimed_by.clone(),
            claim_token: command.claim_token.clone(),
            lease_expires_at: command.lease_expires_at,
            heartbeat_at: command.heartbeat_at,
            approval_ref: None,
            side_effect_started_at: command.side_effect_started_at,
            cancel_requested_at: None,
            cancel_reason: None,
            progress_ref: command.progress.clone(),
            checkpoint_generation: None,
            checkpoint_due_at: None,
            result_event_id: None,
            result_refs: Vec::new(),
            error: None,
            exit_code: None,
            created_at: command.created_at,
            started_at: Some(now),
            updated_at: now,
            finished_at: None,
        };
        let receipt = self
            .inner
            .execution_targets
            .execute_edge_artifact_transfer(&job, &routes, &request)
            .await?;
        Ok(serde_json::to_string(&receipt)?)
    }
}
