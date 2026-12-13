use super::*;

impl ModelTransactionScope<'_> {
    /// Tool selection admits at most one context_tx per assistant call.
    /// Match that immutable call's identity, including physical retries. Do
    /// not key by transaction contents: substitutions must conflict, not
    /// silently acquire another command ID. Embedded calls have no such key.
    fn command_id(self) -> Result<Option<String>, DynError> {
        let (Some(_), Some(activation)) = (
            self.view_manifest,
            self.attribution.activation_id.as_deref(),
        ) else {
            return Ok(None);
        };
        let attempt = self
            .attribution
            .model_attempt_id
            .as_deref()
            .unwrap_or(activation);
        if activation.trim().is_empty() || attempt.trim().is_empty() {
            return Err(
                "context_tx requires a nonempty Activation and Model Attempt identity".into(),
            );
        }
        Ok(Some(format!(
            "ctx_tx_model_{:x}",
            Sha256::digest(attempt.as_bytes())
        )))
    }

    /// Keep a compact proof of the exact Runtime-owned authority without
    /// copying the full request manifest into the transaction log.
    fn command_scope_hash(self) -> Result<String, DynError> {
        let source = self.attribution;
        let scope = (
            "context_tx.scope.v1",
            &source.activation_id,
            &source.model_attempt_id,
            &source.thread_id,
            &source.root_turn_id,
            &source.trigger_event_id,
            source.trigger_sequence,
            self.view_manifest,
        );
        Ok(format!(
            "sha256:{:x}",
            Sha256::digest(serde_json::to_vec(&scope)?)
        ))
    }
}

impl ContextEngine {
    pub fn new(store: Arc<dyn EventStore>, config: OrchestratorConfig) -> Self {
        let context_state_cache_capacity = config.context_state_cache_capacity;
        let fallback_capacity = ModelContextCapacity {
            provider: None,
            model: String::new(),
            prompt_token_limit: config.context_hard_token_limit,
            context_window_tokens: None,
            max_output_tokens: None,
            source: "runtime-default".to_string(),
        };
        Self {
            store,
            typed_chat: false,
            capture_local_time: crate::local_time::LocalTimeSnapshot::capture,
            session_store: None,
            context_store: None,
            session_projection_store: None,
            recall_projection_store: None,
            cognitive_clock_store: None,
            objective_store: None,
            work_assignment_store: None,
            capability_binding_store: None,
            runtime_snapshot_store: None,
            execution_job_store: None,
            execution_target_store: None,
            execution_target_authorization_store: None,
            worker_coordination_mode: WorkerCoordinationMode::ExclusiveProcess,
            principal_first_seen_cues: false,
            config,
            model_context_capacity: Arc::new(RwLock::new(fallback_capacity)),
            model_context_capacities: Arc::new(RwLock::new(HashMap::new())),
            evaluation_model_policy: Arc::new(RwLock::new(EvaluationModelPolicy::default())),
            task_model_capabilities: RwLock::new(HashMap::new()),
            context_locks: DashMap::new(),
            context_state_cache: Arc::new(RwLock::new(ContextStateCache::new(
                context_state_cache_capacity,
            ))),
            capacity_metrics: ContextCapacityMetrics::default(),
            observability: Arc::new(crate::observability::Observability::default()),
        }
    }

    pub fn with_observability(
        mut self,
        observability: Arc<crate::observability::Observability>,
    ) -> Self {
        self.observability = observability;
        self
    }

    pub(crate) fn model_context_transactions_enabled(&self) -> bool {
        self.config.context_transactions_enabled
    }

    pub fn with_typed_chat(mut self, enabled: bool) -> Self {
        self.typed_chat = enabled;
        self
    }

    pub(crate) fn observability(&self) -> Arc<crate::observability::Observability> {
        Arc::clone(&self.observability)
    }

    pub fn with_session_store(mut self, session_store: Arc<dyn SessionStore>) -> Self {
        self.session_store = Some(session_store);
        self
    }

    pub fn with_capability_binding_store(
        mut self,
        store: Arc<dyn ContextCapabilityBindingStore>,
    ) -> Self {
        self.capability_binding_store = Some(store);
        self
    }

    pub fn with_work_assignment_store(mut self, store: Arc<dyn WorkAssignmentStore>) -> Self {
        self.work_assignment_store = Some(store);
        self
    }

    pub fn with_runtime_snapshot_store(
        mut self,
        store: Arc<dyn ContextRuntimeSnapshotStore>,
    ) -> Self {
        self.runtime_snapshot_store = Some(store);
        self
    }

    /// Enables presentation of the durable Principal-arrival fact to the
    /// model. Ingress records encounter state regardless of this policy, so a
    /// later policy change cannot misclassify a returning Principal as new.
    pub fn with_principal_first_seen_cues(mut self, enabled: bool) -> Self {
        self.principal_first_seen_cues = enabled;
        self
    }

    pub fn with_model_context_capacity(
        mut self,
        model_context_capacity: Arc<RwLock<ModelContextCapacity>>,
    ) -> Self {
        self.model_context_capacity = model_context_capacity;
        self
    }

    pub fn with_model_context_capacities(
        mut self,
        capacities: Arc<RwLock<HashMap<String, ModelContextCapacity>>>,
    ) -> Self {
        self.model_context_capacities = capacities;
        self
    }

    pub fn with_evaluation_model_policy(
        self,
        primary: impl Into<String>,
        agent_allowed: impl IntoIterator<Item = String>,
    ) -> Self {
        self.set_evaluation_model_policy(primary, agent_allowed);
        self
    }

    pub fn set_evaluation_model_policy(
        &self,
        primary: impl Into<String>,
        agent_allowed: impl IntoIterator<Item = String>,
    ) {
        let primary = primary.into().trim().to_string();
        let mut allowed = Vec::new();
        if !primary.is_empty() {
            allowed.push(primary.clone());
        }
        for configured in agent_allowed {
            let configured = configured.trim().to_string();
            if !configured.is_empty() && !allowed.contains(&configured) {
                allowed.push(configured);
            }
        }
        *self
            .evaluation_model_policy
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = EvaluationModelPolicy {
            primary,
            agent_allowed: allowed,
        };
    }

    /// Return the complete, current set of model routes the Agent may select
    /// for a child Evaluation. The primary route is included implicitly by
    /// [`set_evaluation_model_policy`]. Runtime tools read this projection at
    /// definition and execution time so an operator policy edit takes effect
    /// without rebuilding the tool registry.
    pub fn agent_allowed_evaluation_models(&self) -> Vec<String> {
        self.evaluation_model_policy
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .agent_allowed
            .clone()
    }

    pub fn with_task_model_capabilities(self, config: &crate::config::AppConfig) -> Self {
        self.set_task_model_capabilities(config);
        self
    }

    pub fn set_task_model_capabilities(&self, config: &crate::config::AppConfig) {
        let mut capabilities = HashMap::new();
        for (name, route) in &config.model_routes {
            let known = route
                .candidates
                .iter()
                .map(|candidate| {
                    let provider = config.provider_instances.get(&candidate.provider)?;
                    crate::provider::model_reasoning_efforts(
                        &provider.adapter,
                        provider.protocol,
                        &candidate.model,
                        provider.models.get(&candidate.model),
                    )
                })
                .collect::<Vec<_>>();
            if let Some(levels) = crate::provider::common_reasoning_efforts(&known) {
                capabilities.insert(name.clone(), levels.clone());
                for alias in &route.aliases {
                    capabilities.insert(alias.clone(), levels.clone());
                }
            }
        }
        for model in config
            .llm
            .models
            .iter()
            .chain(std::iter::once(&config.llm.model))
        {
            if capabilities.contains_key(model) {
                continue;
            }
            if let Some(provider) = config
                .providers
                .get(config.llm.provider.as_deref().unwrap_or_default())
            {
                if let Some(levels) = crate::provider::model_reasoning_efforts(
                    "openai-compatible",
                    provider.protocol,
                    model,
                    provider.models.get(model),
                ) {
                    capabilities.insert(
                        model.clone(),
                        levels
                            .into_iter()
                            .map(|level| level.as_str().to_string())
                            .collect(),
                    );
                }
            }
        }
        *self
            .task_model_capabilities
            .write()
            .unwrap_or_else(|p| p.into_inner()) = capabilities;
    }

    /// Validate known Provider constraints without treating an inherited,
    /// operator-owned Session model as an Agent-authored selection.
    pub fn validate_task_reasoning(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(), String> {
        let Some(effort) = effort.filter(|effort| *effort != "provider_default") else {
            return Ok(());
        };
        let policy = self
            .evaluation_model_policy
            .read()
            .unwrap_or_else(|p| p.into_inner());
        let model = model.unwrap_or(&policy.primary);
        let capabilities = self
            .task_model_capabilities
            .read()
            .unwrap_or_else(|p| p.into_inner());
        if (effort == "xhigh" && !capabilities.contains_key(model))
            || capabilities
                .get(model)
                .is_some_and(|levels| !levels.iter().any(|level| level == effort))
        {
            return Err(format!(
                "reasoning effort '{effort}' is not supported by model '{model}'"
            ));
        }
        Ok(())
    }

    pub async fn context_token_budget(
        &self,
        context_id: &str,
    ) -> Result<ContextTokenBudget, DynError> {
        self.context_token_budget_for_model(context_id, None).await
    }

    pub async fn context_token_budget_for_model(
        &self,
        context_id: &str,
        model_alias: Option<&str>,
    ) -> Result<ContextTokenBudget, DynError> {
        let context = match &self.session_store {
            Some(store) => store.get_context(context_id).await?,
            None => None,
        };
        if self.session_store.is_some() && context.is_none() {
            return Err(format!("Context '{context_id}' does not exist").into());
        }
        Ok(self.resolve_context_token_budget(
            context_id,
            model_alias,
            context
                .as_ref()
                .and_then(|record| record.requested_hard_token_limit),
            context
                .as_ref()
                .map_or(0, |record| record.token_budget_revision),
        ))
    }

    pub(in crate::orchestrator::context) fn resolve_context_token_budget(
        &self,
        context_id: &str,
        model_alias: Option<&str>,
        requested_hard_token_limit: Option<u64>,
        token_budget_revision: u64,
    ) -> ContextTokenBudget {
        let capacity = model_alias
            .and_then(|model| {
                self.model_context_capacities
                    .read()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(model)
                    .cloned()
            })
            .unwrap_or_else(|| {
                self.model_context_capacity
                    .read()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone()
            });
        let requested = requested_hard_token_limit
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value > 0);
        let effective_hard_token_limit = requested
            .unwrap_or(capacity.prompt_token_limit)
            .min(capacity.prompt_token_limit)
            .max(1);
        let soft_token_limit = effective_hard_token_limit
            .saturating_sub(effective_hard_token_limit / 4)
            .max(1)
            .min(effective_hard_token_limit);
        let maintenance_reserve_tokens = effective_hard_token_limit
            .checked_div(8)
            .unwrap_or_default()
            .max(1)
            .min(effective_hard_token_limit.saturating_sub(1));
        let critical_token_limit =
            effective_hard_token_limit.saturating_sub(maintenance_reserve_tokens);
        ContextTokenBudget {
            context_id: context_id.to_string(),
            requested_hard_token_limit,
            effective_hard_token_limit,
            soft_token_limit,
            maintenance_reserve_tokens,
            critical_token_limit,
            token_budget_revision,
            provider: capacity.provider,
            model: capacity.model,
            physical_prompt_token_limit: capacity.prompt_token_limit,
            physical_context_window_tokens: capacity.context_window_tokens,
            max_output_tokens: capacity.max_output_tokens,
            capacity_source: capacity.source,
        }
    }

    pub(in crate::orchestrator::context) async fn effective_budget_config(
        &self,
        context_id: &str,
        model_alias: Option<&str>,
    ) -> Result<(OrchestratorConfig, ContextTokenBudget), DynError> {
        let budget = self
            .context_token_budget_for_model(context_id, model_alias)
            .await?;
        let mut config = self.config.clone();
        config.context_hard_token_limit = budget.effective_hard_token_limit;
        config.context_soft_token_limit = budget.soft_token_limit;
        config.context_maintenance_reserve_tokens = budget.maintenance_reserve_tokens;
        Ok((config, budget))
    }

    pub fn with_context_store(mut self, context_store: Arc<dyn ContextStore>) -> Self {
        self.context_store = Some(context_store);
        self
    }

    pub fn with_session_projection_store(
        mut self,
        session_projection_store: Arc<dyn SessionProjectionStore>,
    ) -> Self {
        self.session_projection_store = Some(session_projection_store);
        self
    }

    pub fn with_recall_projection_store(
        mut self,
        recall_projection_store: Arc<dyn RecallProjectionStore>,
    ) -> Self {
        self.recall_projection_store = Some(recall_projection_store);
        self
    }

    pub fn with_cognitive_clock_store(
        mut self,
        cognitive_clock_store: Arc<dyn CognitiveClockStore>,
    ) -> Self {
        self.cognitive_clock_store = Some(cognitive_clock_store);
        self
    }

    pub fn with_objective_store(mut self, objective_store: Arc<dyn ObjectiveStore>) -> Self {
        self.objective_store = Some(objective_store);
        self
    }

    pub fn with_execution_job_store(mut self, store: Arc<dyn ExecutionJobStore>) -> Self {
        self.execution_job_store = Some(store);
        self
    }

    pub(in crate::orchestrator::context) async fn session_has_owed_background_work(
        &self,
        session_id: &str,
        context_id: &str,
    ) -> Result<bool, DynError> {
        let Some(store) = self.execution_job_store.as_ref() else {
            return Ok(active_background_task_count(session_id, context_id) > 0);
        };
        Ok(store
            .list_execution_jobs(ExecutionJobFilter {
                context_id: Some(context_id.to_string()),
                session_id: Some(session_id.to_string()),
                tool_name: Some("exec/background".to_string()),
                include_terminal: false,
                ..ExecutionJobFilter::default()
            })
            .await?
            .into_iter()
            .any(|job| {
                !job.request
                    .get("keep_running")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false)
            }))
    }

    pub fn with_execution_target_store(
        mut self,
        execution_target_store: Arc<dyn ExecutionTargetStore>,
    ) -> Self {
        self.execution_target_store = Some(execution_target_store);
        self
    }

    pub fn with_execution_target_authorization_store(
        mut self,
        store: Arc<dyn ExecutionTargetAuthorizationStore>,
    ) -> Self {
        self.execution_target_authorization_store = Some(store);
        self
    }

    pub fn with_worker_coordination_mode(mut self, mode: WorkerCoordinationMode) -> Self {
        if self.worker_coordination_mode != mode {
            self.context_state_cache
                .write()
                .expect("Context state cache lock poisoned")
                .clear();
        }
        self.worker_coordination_mode = mode;
        self
    }

    pub fn worker_coordination_mode(&self) -> WorkerCoordinationMode {
        self.worker_coordination_mode
    }

    #[cfg(test)]
    pub(in crate::orchestrator::context) fn cached_context_state(
        &self,
        context_id: &str,
    ) -> Option<MindState> {
        self.cached_context_state_arc(context_id)
            .map(|state| (*state).clone())
    }

    pub(in crate::orchestrator::context) fn cached_context_state_arc(
        &self,
        context_id: &str,
    ) -> Option<Arc<MindState>> {
        if self.worker_coordination_mode != WorkerCoordinationMode::ExclusiveProcess {
            return None;
        }
        self.resident_context_state_arc(context_id)
    }

    /// Returns a resident state without asserting that it is current. Callers
    /// in shared-worker modes must present its revision to an authoritative
    /// Store snapshot and use it only when the returned head matches.
    #[cfg(test)]
    pub(in crate::orchestrator::context) fn resident_context_state(
        &self,
        context_id: &str,
    ) -> Option<MindState> {
        self.resident_context_state_arc(context_id)
            .map(|state| (*state).clone())
    }

    pub(in crate::orchestrator::context) fn resident_context_state_arc(
        &self,
        context_id: &str,
    ) -> Option<Arc<MindState>> {
        self.resident_context_state_entry(context_id)
            .map(|entry| entry.state)
    }

    pub(in crate::orchestrator::context) fn resident_context_state_entry(
        &self,
        context_id: &str,
    ) -> Option<CachedContextState> {
        self.context_state_cache
            .write()
            .expect("Context state cache lock poisoned")
            .get_entry(context_id)
    }

    #[cfg(test)]
    pub(in crate::orchestrator::context) fn cache_context_state(
        &self,
        context_id: &str,
        state: MindState,
    ) {
        self.cache_context_state_arc(context_id, Arc::new(state), None);
    }

    pub(in crate::orchestrator::context) fn cache_context_state_arc(
        &self,
        context_id: &str,
        state: Arc<MindState>,
        state_hash: Option<String>,
    ) {
        self.context_state_cache
            .write()
            .expect("Context state cache lock poisoned")
            .insert_arc(context_id.to_string(), state, state_hash);
    }

    pub(in crate::orchestrator::context) fn invalidate_cached_context_state(
        &self,
        context_id: &str,
    ) {
        self.context_state_cache
            .write()
            .expect("Context state cache lock poisoned")
            .remove(context_id);
    }

    pub(in crate::orchestrator::context) fn resolve_directory_context_state(
        &self,
        context_id: &str,
        snapshot: &crate::memory::ContextRuntimeDirectorySnapshot,
        resident: Option<&CachedContextState>,
    ) -> Result<Option<Arc<MindState>>, DynError> {
        if let Some(record) = snapshot.context_state.clone() {
            let (state, state_hash) =
                Self::validate_context_state_record_with_hash(context_id, record)?;
            let shared = Arc::new(state);
            self.cache_context_state_arc(context_id, Arc::clone(&shared), Some(state_hash));
            return Ok(Some(shared));
        }
        let Some(head) = &snapshot.context_state_head else {
            return Ok(None);
        };
        let resident = resident.ok_or_else(|| {
            format!(
                "Context directory omitted Mind payload for Context '{context_id}' without a resident revision"
            )
        })?;
        let hash_mismatch = resident
            .state_hash
            .as_deref()
            .is_some_and(|hash| hash != head.state_hash);
        if head.context_id != context_id || head.revision != resident.state.version || hash_mismatch
        {
            return Err(format!(
                "Context directory Mind fence mismatch for Context '{context_id}': resident revision {}, snapshot head {}@{}",
                resident.state.version, head.context_id, head.revision
            )
            .into());
        }
        Ok(Some(Arc::clone(&resident.state)))
    }

    pub fn capacity_metrics(&self) -> ContextCapacityMetricsSnapshot {
        self.capacity_metrics.snapshot()
    }

    pub fn session_store(&self) -> Option<Arc<dyn SessionStore>> {
        self.session_store.clone()
    }

    pub fn event_store(&self) -> Arc<dyn EventStore> {
        Arc::clone(&self.store)
    }

    pub(in crate::orchestrator::context) async fn context_id_for_session(
        &self,
        session_id: &str,
    ) -> Result<String, DynError> {
        let store = self
            .session_store
            .as_ref()
            .ok_or("ContextEngine has no SessionStore and cannot resolve Context from Session")?;
        store
            .get_session(session_id)
            .await?
            .map(|session| session.context_id)
            .ok_or_else(|| format!("Session '{session_id}' does not exist").into())
    }

    /// Maximum event-text slice that a recall result can deliver without its
    /// JSON envelope being preview-truncated again by this Context engine.
    pub(crate) fn recall_chunk_chars(&self) -> usize {
        self.config
            .observation_preview_chars
            .saturating_sub(512)
            .clamp(4_000, 20_000)
    }

    pub(in crate::orchestrator::context) fn validate_context_state_record(
        context_id: &str,
        record: ContextStateRecord,
    ) -> Result<MindState, DynError> {
        Self::validate_context_state_record_with_hash(context_id, record).map(|(state, _)| state)
    }

    pub(in crate::orchestrator::context) fn validate_context_state_record_with_hash(
        context_id: &str,
        record: ContextStateRecord,
    ) -> Result<(MindState, String), DynError> {
        if record.context_id != context_id {
            return Err(format!(
                "Context state identity is inconsistent: requested='{context_id}', stored='{}'",
                record.context_id
            )
            .into());
        }
        if record.state.version != record.revision {
            return Err(format!(
                "Context state revision for Context '{context_id}' is inconsistent: state={}, head={}",
                record.state.version, record.revision
            )
            .into());
        }
        let actual_hash = mind_state_hash(&record.state)?;
        if actual_hash != record.state_hash
            && !mind_state_hash_matches_legacy(&record.state, &record.state_hash)?
        {
            return Err(format!(
                "Context state hash for Context '{context_id}' is inconsistent: stored={}, actual={actual_hash}",
                record.state_hash
            )
            .into());
        }
        Ok((record.state, record.state_hash))
    }

    pub(in crate::orchestrator::context) async fn recover_mind_from_latest_snapshot(
        &self,
        context_id: &str,
    ) -> Result<Option<SnapshotMindRecovery>, DynError> {
        let Some(store) = &self.context_store else {
            return Ok(None);
        };
        let Some(snapshot) = store.get_latest_context_snapshot(context_id).await? else {
            return Ok(None);
        };
        let (mut state, snapshot_head_sequence) =
            self.decode_mind_anchor(context_id, &snapshot).await?;
        let transactions = self
            .store
            .query(QueryFilter {
                context_id: Some(context_id.to_string()),
                after_sequence: Some(snapshot_head_sequence),
                topic: Some("chat/context_tx_committed".to_string()),
                ..Default::default()
            })
            .await?;
        let mut head_event_id = snapshot.head_event_id.clone();
        for event in &transactions {
            state = self.replay_mind_step(context_id, &state, event).await?;
            head_event_id = event.id.clone();
        }
        Ok(Some(SnapshotMindRecovery {
            state,
            snapshot_revision: snapshot.revision,
            transactions_replayed: transactions.len(),
            head_event_id,
        }))
    }

    pub(super) async fn decode_mind_anchor(
        &self,
        context_id: &str,
        snapshot: &MindSnapshotRecord,
    ) -> Result<(MindState, u64), DynError> {
        if snapshot.context_id != context_id {
            return Err(format!(
                "context_id '{}' of Mind Snapshot '{}' does not match requested Context '{}'",
                snapshot.context_id, snapshot.id, context_id
            )
            .into());
        }
        let state: MindState = serde_json::from_value(snapshot.state.clone()).map_err(|error| {
            format!(
                "failed to parse state for Mind Snapshot '{}': {error}",
                snapshot.id
            )
        })?;
        if state.version != snapshot.revision {
            return Err(format!(
                "Mind Snapshot '{}' revision is inconsistent: state={}, snapshot={}",
                snapshot.id, state.version, snapshot.revision
            )
            .into());
        }
        let actual_snapshot_hash = mind_state_hash(&state)?;
        if actual_snapshot_hash != snapshot.state_hash
            && !mind_state_hash_matches_legacy(&state, &snapshot.state_hash)?
        {
            return Err(format!(
                "Mind Snapshot '{}' hash is inconsistent: stored={}, actual={actual_snapshot_hash}",
                snapshot.id, snapshot.state_hash
            )
            .into());
        }

        let snapshot_head = self
            .store
            .query(QueryFilter {
                event_id: Some(snapshot.head_event_id.clone()),
                context_id: Some(context_id.to_string()),
                top_k: Some(1),
                ..Default::default()
            })
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                format!(
                    "head Event '{}' referenced by Mind Snapshot '{}' does not exist",
                    snapshot.head_event_id, snapshot.id
                )
            })?;
        let snapshot_head_sequence = snapshot_head.sequence.ok_or_else(|| {
            format!(
                "head Event '{}' referenced by Mind Snapshot '{}' has no persisted Event sequence",
                snapshot.head_event_id, snapshot.id
            )
        })?;
        validate_snapshot_head_event(snapshot, &snapshot_head)?;
        Ok((state, snapshot_head_sequence))
    }

    pub(super) async fn replay_mind_step(
        &self,
        context_id: &str,
        state: &MindState,
        event: &Event,
    ) -> Result<MindState, DynError> {
        if event.event_type != TYPE_CONTEXT_TRANSACTION || event.actor != "Agent-Context" {
            return Err(format!(
                "incremental Snapshot recovery encountered invalid Mind transaction Event '{}'",
                event.id
            )
            .into());
        }
        let transaction = event
            .payload
            .get("transaction")
            .and_then(|value| value.as_str())
            .ok_or_else(|| {
                format!(
                    "Context transaction '{}' is missing transaction data",
                    event.id
                )
            })?;
        let parsed = parse_transaction(transaction).map_err(|error| {
            format!(
                "failed to replay Context transaction '{}' incrementally: {error}",
                event.id
            )
        })?;
        let observations = self
            .transaction_observations(context_id, &parsed, None)
            .await?;
        let transaction_sequence = event.sequence.ok_or_else(|| {
            format!(
                "Context transaction '{}' has no persisted Event sequence",
                event.id
            )
        })?;
        if let Some(future) = observations.iter().find(|observation| {
            observation
                .sequence
                .is_none_or(|sequence| sequence >= transaction_sequence)
        }) {
            return Err(format!(
                "Context transaction '{}' references observation '{}' that is not earlier than itself; Snapshot incremental recovery rejected to preserve causal order",
                event.id, future.id
            )
            .into());
        }
        let origins = observation_origins(&observations);
        Ok(replay_context_transaction_event(state, event, &origins)?)
    }

    /// Reads the online Projection. Existing Event Histories are replayed exactly once
    /// for lazy migration, then every hot-path read uses the materialized Mind.
    pub(in crate::orchestrator::context) async fn load_current_mind(
        &self,
        context_id: &str,
        known_events: Option<&[Event]>,
    ) -> Result<MindState, DynError> {
        self.load_current_mind_arc(context_id, known_events)
            .await
            .map(|state| (*state).clone())
    }

    pub(in crate::orchestrator::context) async fn load_current_mind_arc(
        &self,
        context_id: &str,
        known_events: Option<&[Event]>,
    ) -> Result<Arc<MindState>, DynError> {
        self.authorize_branch(context_id).await?;
        let started = std::time::Instant::now();
        let result = self
            .load_current_mind_arc_inner(context_id, known_events)
            .await;
        self.capacity_metrics
            .record_projection_load(started.elapsed().as_micros() as u64);
        result
    }

    pub(in crate::orchestrator::context) async fn load_current_mind_arc_inner(
        &self,
        context_id: &str,
        known_events: Option<&[Event]>,
    ) -> Result<Arc<MindState>, DynError> {
        let Some(store) = &self.context_store else {
            let events = match known_events {
                Some(events) => events.to_vec(),
                None => self.context_events(context_id).await?,
            };
            return Ok(Arc::new(load_mind_from_events(&events)?));
        };
        if let Some(state) = self.cached_context_state_arc(context_id) {
            return Ok(state);
        }
        if self.worker_coordination_mode != WorkerCoordinationMode::ExclusiveProcess {
            if let Some(resident) = self.resident_context_state_entry(context_id) {
                if let Some(resident_hash) = resident.state_hash.as_deref() {
                    if let Some(head) = store.get_context_state_head(context_id).await? {
                        if head.context_id == context_id
                            && head.revision == resident.state.version
                            && head.state_hash == resident_hash
                        {
                            return Ok(resident.state);
                        }
                    }
                }
            }
        }
        if let Some(record) = store.get_context_state(context_id).await? {
            let (state, state_hash) =
                Self::validate_context_state_record_with_hash(context_id, record)?;
            let shared = Arc::new(state);
            self.cache_context_state_arc(context_id, Arc::clone(&shared), Some(state_hash));
            return Ok(shared);
        }

        if let Some(recovery) = self.recover_mind_from_latest_snapshot(context_id).await? {
            let commitment = crate::context_store::context_state_commitment(&recovery.state)?;
            let installed = store
                .initialize_context_state(
                    context_id,
                    &recovery.state,
                    &commitment,
                    Some(&recovery.head_event_id),
                    &all_frame_recall_documents(context_id, &recovery.state),
                )
                .await?;
            let (state, state_hash) =
                Self::validate_context_state_record_with_hash(context_id, installed)?;
            let shared = Arc::new(state);
            self.cache_context_state_arc(context_id, Arc::clone(&shared), Some(state_hash));
            return Ok(shared);
        }

        let owned_events;
        let events = match known_events {
            Some(events) => events,
            None => {
                owned_events = self.context_events(context_id).await?;
                &owned_events
            }
        };
        let replayed = load_mind_from_events(events)?;
        let commitment = crate::context_store::context_state_commitment(&replayed)?;
        let head_event_id = events
            .iter()
            .rev()
            .find(|event| {
                (event.event_type == TYPE_CONTEXT_TRANSACTION
                    && event.topic == "chat/context_tx_committed"
                    && event.actor == "Agent-Context")
                    || (event.event_type == TYPE_CONTEXT_SEED
                        && event.topic == "runtime/context_seeded"
                        && event.actor == "System-ContextSeed")
            })
            .map(|event| event.id.clone());
        let installed = store
            .initialize_context_state(
                context_id,
                &replayed,
                &commitment,
                head_event_id.as_deref(),
                &all_frame_recall_documents(context_id, &replayed),
            )
            .await?;
        let (state, state_hash) =
            Self::validate_context_state_record_with_hash(context_id, installed)?;
        let shared = Arc::new(state);
        self.cache_context_state_arc(context_id, Arc::clone(&shared), Some(state_hash));
        Ok(shared)
    }

    pub async fn apply_context_transaction(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
    ) -> Result<ContextCommit, DynError> {
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id: None,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: false,
                causally_protected_ids: &BTreeSet::new(),
                transaction_id: None,
                attribution: None,
            },
        )
        .await
    }

    /// Applies an ordinary Agent-owned transaction without permitting MVCC
    /// auto-rebase. Applications use this when an externally certified commit
    /// is bound to one exact parent Context version.
    pub async fn apply_context_transaction_strict(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
    ) -> Result<ContextCommit, DynError> {
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id: None,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: true,
                causally_protected_ids: &BTreeSet::new(),
                transaction_id: None,
                attribution: None,
            },
        )
        .await
    }

    /// Strict, idempotent variant for trusted applications which already own
    /// a stable commit identity. Reusing the identity with different content
    /// is rejected rather than interpreted as a retry.
    pub async fn apply_context_transaction_strict_with_id(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
        transaction_id: &str,
    ) -> Result<ContextCommit, DynError> {
        if transaction_id.trim().is_empty() {
            return Err("Context transaction identity must not be empty".into());
        }
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id: None,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: true,
                causally_protected_ids: &BTreeSet::new(),
                transaction_id: Some(transaction_id),
                attribution: None,
            },
        )
        .await
    }

    pub async fn apply_context_transaction_protecting(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
        causally_protected_ids: &BTreeSet<String>,
    ) -> Result<ContextCommit, DynError> {
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id: None,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: false,
                causally_protected_ids,
                transaction_id: None,
                attribution: None,
            },
        )
        .await
    }

    pub async fn apply_context_transaction_protecting_as_principal(
        &self,
        context_id: &str,
        acting_session_id: &str,
        acting_principal_id: Option<&str>,
        transaction: &str,
        causally_protected_ids: &BTreeSet<String>,
    ) -> Result<ContextCommit, DynError> {
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: false,
                causally_protected_ids,
                transaction_id: None,
                attribution: None,
            },
        )
        .await
    }

    /// Applies a model-authored Context transaction while binding the commit
    /// directly to the physical Model Attempt and Activation that selected
    /// the tool call. The Runtime constructs this attribution; it is never
    /// accepted from model-authored `context_tx` arguments.
    pub async fn apply_context_transaction_protecting_as_principal_with_attribution(
        &self,
        context_id: &str,
        acting_session_id: &str,
        acting_principal_id: Option<&str>,
        transaction: &str,
        causally_protected_ids: &BTreeSet<String>,
        attribution: &ContextTransactionAttribution,
    ) -> Result<ContextCommit, DynError> {
        self.apply_model_context_transaction(
            context_id,
            acting_session_id,
            acting_principal_id,
            transaction,
            causally_protected_ids,
            ModelTransactionScope {
                attribution,
                view_manifest: None,
            },
        )
        .await
    }

    pub(crate) async fn apply_model_context_transaction(
        &self,
        context_id: &str,
        acting_session_id: &str,
        acting_principal_id: Option<&str>,
        transaction: &str,
        causally_protected_ids: &BTreeSet<String>,
        scope: ModelTransactionScope<'_>,
    ) -> Result<ContextCommit, DynError> {
        let command_id = scope.command_id()?;
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: false,
                causally_protected_ids,
                transaction_id: command_id.as_deref(),
                attribution: Some(scope),
            },
        )
        .await
    }

    /// Applies an authorized transaction under a caller-supplied immutable
    /// identity. Durable Yao Host effects use this to close the crash window
    /// between the Context commit and the parent Plan checkpoint.
    pub async fn apply_context_transaction_protecting_as_principal_with_id(
        &self,
        context_id: &str,
        acting_session_id: &str,
        acting_principal_id: Option<&str>,
        transaction: &str,
        causally_protected_ids: &BTreeSet<String>,
        transaction_id: &str,
    ) -> Result<ContextCommit, DynError> {
        if transaction_id.trim().is_empty() {
            return Err("Context transaction identity must not be empty".into());
        }
        self.apply_context_transaction_authorized(
            context_id,
            acting_session_id,
            transaction,
            ContextTransactionAuthority {
                acting_principal_id,
                allow_runtime_lifecycle_ops: false,
                require_exact_base_version: false,
                causally_protected_ids,
                transaction_id: Some(transaction_id),
                attribution: None,
            },
        )
        .await
    }

    /// Yao may have a Context commit but no outer Host receipt after a crash.
    /// Verify the original request against that immutable commit without
    /// trying to submit it again or consulting the current Mind revision.
    pub(crate) async fn recover_context_commit(
        &self,
        existing: &Event,
        context_id: &str,
        acting_session_id: &str,
        acting_principal_id: Option<&str>,
        transaction: &str,
    ) -> Result<ContextCommit, DynError> {
        let mut parsed = parse_transaction(transaction)?;
        if transaction_reference_candidates(&parsed)?
            .iter()
            .any(|reference| reference.starts_with(EVENT_REFERENCE_PREFIX))
        {
            let observations = self
                .transaction_observations(context_id, &parsed, None)
                .await?;
            resolve_transaction_references(
                &mut parsed,
                &ContextReferences::from_events(&observations),
            )?;
        }
        existing_context_commit(
            existing,
            context_id,
            acting_session_id,
            acting_principal_id,
            false,
            None,
            &parsed,
        )
    }

    pub(in crate::orchestrator::context) async fn apply_context_transaction_authorized(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
        authority: ContextTransactionAuthority<'_>,
    ) -> Result<ContextCommit, DynError> {
        const MAX_PROJECTION_CAS_RETRIES: usize = 64;

        self.capacity_metrics
            .context_transactions_total
            .fetch_add(1, Ordering::Relaxed);
        for attempt in 0..=MAX_PROJECTION_CAS_RETRIES {
            match self
                .apply_context_transaction_authorized_once(
                    context_id,
                    acting_session_id,
                    transaction,
                    authority,
                )
                .await
            {
                Err(error)
                    if error
                        .to_string()
                        .starts_with("Context transaction CAS conflict")
                        && attempt < MAX_PROJECTION_CAS_RETRIES =>
                {
                    let backoff_millis = 1_u64 << attempt.min(3);
                    tokio::time::sleep(std::time::Duration::from_millis(backoff_millis)).await;
                }
                outcome => return outcome,
            }
        }
        unreachable!("Context transaction CAS retry loop must return")
    }

    pub(in crate::orchestrator::context) async fn apply_context_transaction_authorized_once(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &str,
        authority: ContextTransactionAuthority<'_>,
    ) -> Result<ContextCommit, DynError> {
        let transaction_started = std::time::Instant::now();
        let mut parsed = parse_transaction(transaction)?;
        let view_manifest = authority.attribution.and_then(|scope| scope.view_manifest);
        if let Some(manifest) = view_manifest {
            manifest.validate_for_context(context_id)?;
            if parsed.base_version > manifest.mind_version {
                return Err(Box::new(RuntimeContextVersionConflict {
                    requested: parsed.base_version,
                    current: manifest.mind_version,
                }));
            }
        }
        if !authority.allow_runtime_lifecycle_ops
            && parsed.operations.iter().any(|operation| {
                as_list(operation, "context operation")
                    .ok()
                    .and_then(|items| items.first())
                    .and_then(|item| as_atom(item, "operation").ok())
                    == Some("finalize-retirement")
            })
        {
            return Err("finalize-retirement is a Runtime-private lifecycle operation".into());
        }
        let _guard = self.lock_context(context_id).await;

        let existing = if let Some(transaction_id) = authority.transaction_id {
            self.store
                .query(QueryFilter {
                    event_id: Some(transaction_id.to_string()),
                    context_id: authority.attribution.map(|_| context_id.to_string()),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next()
        } else {
            None
        };

        let referenced_observations = self
            .transaction_observations(context_id, &parsed, view_manifest)
            .await?;
        let references = ContextReferences::from_events(&referenced_observations);
        resolve_transaction_references(&mut parsed, &references)?;
        if let Some(unresolved) = transaction_reference_candidates(&parsed)?
            .into_iter()
            .find(|reference| reference.starts_with(EVENT_REFERENCE_PREFIX))
        {
            return Err(
                format!(
                    "Context transaction still contains unresolved short reference '{unresolved}'; commit rejected"
                )
                .into(),
            );
        }
        reject_causally_protected_retirements(&parsed, authority.causally_protected_ids)?;
        let model_scope_hash = authority
            .attribution
            .filter(|_| authority.transaction_id.is_some())
            .map(ModelTransactionScope::command_scope_hash)
            .transpose()?;
        if let Some(existing) = existing {
            return existing_context_commit(
                &existing,
                context_id,
                acting_session_id,
                authority.acting_principal_id,
                authority.require_exact_base_version,
                model_scope_hash.as_deref(),
                &parsed,
            );
        }
        let current = self.load_current_mind(context_id, None).await?;
        let requested_base_version = parsed.base_version;
        if authority.require_exact_base_version && current.version != requested_base_version {
            return Err(Box::new(RuntimeContextVersionConflict {
                requested: requested_base_version,
                current: current.version,
            }));
        }
        let auto_rebased = if current.version != requested_base_version {
            self.capacity_metrics
                .context_tx_conflicts_total
                .fetch_add(1, Ordering::Relaxed);
            rebase_stale_context_transaction(&current, &mut parsed)?;
            self.capacity_metrics
                .context_tx_auto_rebases_total
                .fetch_add(1, Ordering::Relaxed);
            true
        } else {
            false
        };
        let canonical_transaction = render_parsed_transaction(&parsed);
        let observation_ids = observation_ids(&referenced_observations);
        let cognitive_tick = match &self.cognitive_clock_store {
            Some(store) => store.get_context_cognitive_clock(context_id).await?.tick,
            None => 0,
        };
        let retirement_policy = FrameRetirementPolicy::cognitive(
            cognitive_tick,
            self.config.frame_retirement.cooling_ticks,
        );
        let observation_origins = observation_origins(&referenced_observations);
        let formation = FrameFormationContext {
            enabled: true,
            formed_principal_id: authority.acting_principal_id,
            formed_session_id: Some(acting_session_id),
            observation_origins: Some(&observation_origins),
        };
        let applied = apply_parsed_transaction_with_policy_and_provenance_planned(
            &current,
            &parsed,
            &observation_ids,
            retirement_policy,
            &formation,
            true,
        )?;
        let next = applied.next;
        // A rollback can restore a retired set without an explicit retire
        // operation. Fence the effective transition as well as the syntax.
        if let Some(id) = authority
            .causally_protected_ids
            .iter()
            .find(|id| next.retired.contains(*id) && !current.retired.contains(*id))
        {
            return Err(format!(
                "'{id}' is causally protected by the Runtime until the current delivery completes"
            )
            .into());
        }
        let mut changes = applied.changes;
        attach_context_change_token_effects(
            &mut changes,
            &current,
            &next,
            &referenced_observations,
            &self.config,
        );
        let token_effect = context_transaction_token_effect(
            &current,
            &next,
            &referenced_observations,
            &self.config,
        );
        let session_projection = SessionProjectionMutation {
            retired_event_ids: next.retired.difference(&current.retired).cloned().collect(),
            restored_event_ids: current.retired.difference(&next.retired).cloned().collect(),
        };

        let tx_id = authority.transaction_id.map_or_else(
            || {
                format!(
                    "ctx_tx_{}_{}",
                    context_id,
                    Utc::now().timestamp_nanos_opt().unwrap_or(0)
                )
            },
            str::to_string,
        );
        let attention_updates = self
            .prepare_session_attention_updates(context_id, acting_session_id, &parsed, &tx_id)
            .await?;
        let before_hash = mind_state_hash(&current)?;
        let next_commitment = crate::context_store::context_state_commitment(&next)?;
        let after_hash = next_commitment.state_hash().to_string();
        let mutation_plan = ContextMutationPlan {
            context_id: context_id.to_string(),
            expected_revision: current.version,
            next_revision: next.version,
            expected_state_hash: before_hash.clone(),
            next_state_hash: after_hash.clone(),
            mutations: applied.mutations,
        };
        mutation_plan.validate_shape()?;
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(acting_session_id)),
            (
                "principal_id".to_string(),
                json!(authority.acting_principal_id),
            ),
            ("frame_provenance_version".to_string(), json!(1)),
            ("mutation_clocks_version".to_string(), json!(1)),
            ("transaction_id".to_string(), json!(tx_id)),
            ("transaction".to_string(), json!(&canonical_transaction)),
            (
                "requested_base_version".to_string(),
                json!(requested_base_version),
            ),
            ("auto_rebased".to_string(), json!(auto_rebased)),
            ("before_version".to_string(), json!(current.version)),
            ("after_version".to_string(), json!(next.version)),
            ("reason".to_string(), json!(&parsed.reason)),
            ("changes".to_string(), json!(changes)),
            ("token_effect".to_string(), json!(&token_effect)),
            ("before_hash".to_string(), json!(&before_hash)),
            ("after_hash".to_string(), json!(&after_hash)),
            (
                "frame_retirement_policy".to_string(),
                json!("cognitive-cooling-v1"),
            ),
            ("cognitive_tick".to_string(), json!(cognitive_tick)),
            (
                "frame_retirement_cooling_ticks".to_string(),
                json!(self.config.frame_retirement.cooling_ticks),
            ),
            ("text".to_string(), json!(&canonical_transaction)),
        ]
        .into_iter()
        .collect::<serde_json::Map<_, _>>();
        if let Some(scope) = authority.attribution {
            let attribution = scope.attribution;
            payload.insert("attribution_schema_version".to_string(), json!(1));
            if let Some(hash) = model_scope_hash {
                payload.insert("model_command_scope_hash".to_string(), json!(hash));
            }
            if let Some(model_attempt_id) = attribution.model_attempt_id.as_deref() {
                payload.insert("model_attempt_id".to_string(), json!(model_attempt_id));
            }
            if let Some(binding) = attribution.model_binding.as_ref() {
                payload.insert("model_binding".to_string(), json!(binding));
                payload.insert("model".to_string(), json!(&binding.physical_model));
                payload.insert(
                    "requested_model".to_string(),
                    json!(&binding.requested_alias),
                );
                payload.insert("model_route_id".to_string(), json!(&binding.route_id));
            }
            for (key, value) in [
                ("thread_id", attribution.thread_id.as_deref()),
                ("activation_id", attribution.activation_id.as_deref()),
                ("root_turn_id", attribution.root_turn_id.as_deref()),
                ("trigger_event_id", attribution.trigger_event_id.as_deref()),
            ] {
                if let Some(value) = value {
                    payload.insert(key.to_string(), json!(value));
                }
            }
            if let Some(sequence) = attribution.trigger_sequence {
                payload.insert("trigger_sequence".to_string(), json!(sequence));
            }
            if let Some(version) = attribution.context_snapshot_version {
                payload.insert("context_snapshot_version".to_string(), json!(version));
            }
        }
        // Legacy stores have no durable Projection and therefore retain the
        // historical full-state receipt. Projection-backed production writes
        // use hashes plus periodic/explicit snapshots instead.
        if self.context_store.is_none() {
            payload.insert("state_after".to_string(), json!(&next));
        }

        let event = Event::new(
            tx_id.clone(),
            "Agent-Context".to_string(),
            TYPE_CONTEXT_TRANSACTION.to_string(),
            "chat/context_tx_committed".to_string(),
            payload,
        );
        if let Some(projection_store) = &self.context_store {
            let recall_documents = changed_frame_recall_documents(context_id, &current, &next);
            match projection_store
                .commit_context_mutation_transaction(
                    &event,
                    &attention_updates,
                    &session_projection,
                    &mutation_plan,
                    &next,
                    &next_commitment,
                    &recall_documents,
                )
                .await?
            {
                ContextStateCommit::Committed { .. } => {
                    // The durable transaction is authoritative. Publish the
                    // exact committed state to the process-local working set
                    // before this writer returns to any subsequent caller.
                    self.cache_context_state_arc(
                        context_id,
                        Arc::new(next.clone()),
                        Some(next_commitment.state_hash().to_string()),
                    );
                }
                ContextStateCommit::Conflict { current_revision } => {
                    // A CAS conflict proves that another writer advanced the
                    // durable head. This can occur in tests or after a Store
                    // coordination-mode transition; never retry from the
                    // process-local copy that just lost the fence.
                    self.invalidate_cached_context_state(context_id);
                    return Err(format!(
                        "Context transaction CAS conflict: requested base-version {}, current Projection revision {:?}; retry from the latest Context Encoding",
                        current.version, current_revision
                    )
                    .into());
                }
            }
        } else if let Some(session_store) = &self.session_store {
            session_store
                .commit_context_transaction(&event, &attention_updates)
                .await?;
        } else if attention_updates.is_empty() {
            self.store.append(event).await?;
        } else {
            return Err(
                "ContextEngine has no SessionStore and cannot commit Session attention changes"
                    .into(),
            );
        }

        let commit_micros = transaction_started.elapsed().as_micros() as u64;
        self.capacity_metrics
            .context_commits_total
            .fetch_add(1, Ordering::Relaxed);
        self.capacity_metrics
            .context_commit_latency_micros_total
            .fetch_add(commit_micros, Ordering::Relaxed);
        record_atomic_max(
            &self.capacity_metrics.context_commit_latency_micros_max,
            commit_micros,
        );
        if auto_rebased {
            tracing::info!(
                context_id,
                session_id = acting_session_id,
                requested_base_version,
                effective_base_version = current.version,
                after_version = next.version,
                event_code = "context.transaction.rebased",
                "Context transaction automatically rebased across unchanged semantic boundaries"
            );
        }
        for change in &changes {
            match change.operation.as_str() {
                "retire-frame-requested" => tracing::info!(
                    context_id,
                    frame_id = %change.target,
                    detail = ?change.detail,
                    event_code = "context.frame_retirement.window_entered",
                    "Frame retirement entered its cognitive organizing window"
                ),
                "retire-frame-finalized" => tracing::info!(
                    context_id,
                    frame_id = %change.target,
                    detail = ?change.detail,
                    event_code = "context.frame_retirement.effective",
                    "Frame retirement became effective"
                ),
                "finalize-retirement-stale" => tracing::warn!(
                    context_id,
                    frame_id = %change.target,
                    detail = ?change.detail,
                    event_code = "context.frame_retirement.stale_fenced",
                    "Stale Frame retirement was fenced as a no-op"
                ),
                "revise" | "restore" | "protect"
                    if change
                        .detail
                        .as_deref()
                        .is_some_and(|detail| detail.contains("retirement-cancelled")) =>
                {
                    tracing::info!(
                        context_id,
                        frame_id = %change.target,
                        operation = %change.operation,
                        event_code = "context.frame_retirement.cancelled",
                        "Frame retirement intent was cancelled"
                    )
                }
                _ => {}
            }
        }
        tracing::debug!(
            context_id,
            transaction_id = %tx_id,
            before_version = current.version,
            after_version = next.version,
            estimated_before = token_effect.estimated_before,
            estimated_after = token_effect.estimated_after,
            estimated_immediate_relief = token_effect.estimated_immediate_relief,
            estimated_eventual_relief = token_effect.estimated_eventual_relief,
            commit_micros,
            event_code = "context.transaction.committed",
            "Context transaction committed with estimated Token effect"
        );

        Ok(ContextCommit {
            transaction_id: tx_id,
            before_version: current.version,
            after_version: next.version,
            reason: parsed.reason,
            token_effect,
            changes,
        })
    }

    pub(in crate::orchestrator::context) async fn prepare_session_attention_updates(
        &self,
        context_id: &str,
        acting_session_id: &str,
        transaction: &ParsedTransaction,
        transaction_id: &str,
    ) -> Result<Vec<SessionAttentionUpdate>, DynError> {
        let attention_operations = transaction
            .operations
            .iter()
            .filter_map(|operation| as_list(operation, "context operation").ok())
            .filter(|operation| {
                operation
                    .first()
                    .and_then(|item| as_atom(item, "operation").ok())
                    .is_some_and(|name| matches!(name, "retire-session" | "restore-session"))
            })
            .collect::<Vec<_>>();
        if attention_operations.is_empty() {
            return Ok(Vec::new());
        }
        let store = self
            .session_store
            .as_ref()
            .ok_or("ContextEngine has no SessionStore and cannot modify Session attention")?;
        let sessions = store.list_context_sessions(context_id, true).await?;
        let mut state = sessions
            .into_iter()
            .map(|session| (session.id.clone(), session))
            .collect::<HashMap<_, _>>();
        let active_activations = store
            .list_context_thread_activations(context_id, false)
            .await?;
        let active_objectives = match &self.objective_store {
            Some(store) => store.list_context_objectives(context_id, false).await?,
            None => Vec::new(),
        };
        let changed_at = Utc::now();
        let mut updates = Vec::new();
        for operation in attention_operations {
            let name = atom_at(operation, 0, "operation name")?;
            for item in operation.iter().skip(1) {
                let session_id = validated_id(as_atom(item, "session id")?)?;
                let session = state.get_mut(session_id).ok_or_else(|| {
                    format!(
                        "Session '{}' does not belong to the current Context '{}'",
                        session_id, context_id
                    )
                })?;
                let target = if name == "retire-session" {
                    if session_id == acting_session_id {
                        return Err(format!(
                            "the current Session '{}' has not completed this Reply; v1 rejects retirement. Handle it from a subsequent Session",
                            session_id
                        )
                        .into());
                    }
                    if active_activations
                        .iter()
                        .any(|item| item.session_id == session_id && !item.status.is_terminal())
                    {
                        return Err(format!(
                            "Session '{}' has a queued/running/waiting Evaluation and cannot be retired",
                            session_id
                        )
                        .into());
                    }
                    if self
                        .session_has_owed_background_work(session_id, context_id)
                        .await?
                    {
                        return Err(format!(
                            "Session '{}' has a running Background Task and cannot be retired",
                            session_id
                        )
                        .into());
                    }
                    if active_objectives.iter().any(|objective| {
                        objective.coordinator_session_id == session_id
                            && !objective.status.is_terminal()
                    }) {
                        return Err(format!(
                            "Session '{}' has an active Objective and cannot be retired",
                            session_id
                        )
                        .into());
                    }
                    if session.attention_state == SessionAttentionState::Retired {
                        return Err(format!("Session '{}' is already retired", session_id).into());
                    }
                    SessionAttentionState::Retired
                } else {
                    if session.attention_state == SessionAttentionState::Active {
                        return Err(format!("Session '{}' is already active", session_id).into());
                    }
                    SessionAttentionState::Active
                };
                let expected_revision = session.attention_revision;
                session.attention_revision = session.attention_revision.saturating_add(1);
                session.attention_state = target;
                session.attention_reason = transaction.reason.clone();
                updates.push(SessionAttentionUpdate {
                    session_id: session_id.to_string(),
                    context_id: context_id.to_string(),
                    expected_revision,
                    state: target,
                    reason: transaction.reason.clone(),
                    changed_at,
                    event_id: transaction_id.to_string(),
                });
            }
        }
        Ok(updates)
    }

    pub(in crate::orchestrator::context) async fn transaction_observations(
        &self,
        context_id: &str,
        transaction: &ParsedTransaction,
        view_manifest: Option<&ContextViewManifest>,
    ) -> Result<Vec<Event>, DynError> {
        // New names must still be checked against the current namespace.
        // Hiding a later Event here would allow a Frame with the same ID.
        let mut new_ids = BTreeSet::new();
        if view_manifest.is_some() {
            for operation in &transaction.operations {
                let items = as_list(operation, "context operation")?;
                if matches!(
                    atom_at(items, 0, "operation")?,
                    "create" | "derive" | "checkpoint"
                ) {
                    new_ids.insert(atom_at(items, 1, "Context ID")?);
                }
            }
        }
        let mut events = Vec::new();
        for reference in transaction_reference_candidates(transaction)? {
            if events.iter().any(|event: &Event| event.id == reference) {
                continue;
            }
            let event = match view_manifest {
                Some(manifest) if !new_ids.contains(reference.as_str()) => {
                    self.find_event_in_view(context_id, &reference, manifest)
                        .await?
                }
                _ => self.find_event(context_id, &reference).await?,
            };
            if let Some(event) = event {
                if is_observation(&event) {
                    events.push(event);
                }
            } else if reference.starts_with(EVENT_REFERENCE_PREFIX) {
                return Err(format!(
                    "Context short reference '{}' does not exist; use a ref displayed by the current Context Encoding",
                    reference
                )
                .into());
            }
        }
        events.sort_by_key(|event| event.sequence);
        Ok(events)
    }

    pub(crate) async fn seed_delegation(
        &self,
        delegation_id: &str,
        source: &str,
        target: &str,
        projection: Option<&SessionProjectionSeedPlan>,
    ) -> Result<(), DynError> {
        // Keep event-only stores on the original self-contained Seed encoding.
        let Some(store) = self.context_store.as_ref() else {
            if let Some(p) = projection {
                self.seed_context_from_mind_with_session_projection(
                    source,
                    Some(p.source_mind_version),
                    target,
                    p,
                )
                .await?;
            } else {
                self.seed_context_from_mind(source, None, target).await?;
            }
            return Ok(());
        };
        let _guard = self.lock_context(target).await;
        let parent = self.load_current_mind_arc(source, None).await?;
        if source == target
            || projection.is_some_and(|p| {
                p.source_mind_version != parent.version
                    || p.source_context_id != source
                    || p.target_context_id != target
            })
        {
            return Err("Delegation projection changed".into());
        }
        let seed = crate::memory::cognitive_branch::DelegationSeed {
            delegation_id: delegation_id.to_owned(),
            source: source.to_owned(),
            target: target.to_owned(),
            source_version: parent.version,
            source_hash: mind_state_hash(&parent)?,
            base: project_mind_seed(&parent),
            extra_protected: projection
                .map(|p| p.protected_event_id_map.values().cloned().collect())
                .unwrap_or_default(),
        };
        let head = store.seed_delegated_context(&seed).await?;
        let mut state = seed.base;
        state.protected.extend(seed.extra_protected);
        self.cache_context_state_arc(target, Arc::new(state), Some(head.state_hash));
        Ok(())
    }

    pub async fn seed_context_from_mind(
        &self,
        source_context_id: &str,
        expected_source_version: Option<u64>,
        target_context_id: &str,
    ) -> Result<MindSeedReceipt, DynError> {
        self.seed_context_from_mind_inner(
            source_context_id,
            expected_source_version,
            target_context_id,
            None,
        )
        .await
    }

    pub async fn seed_context_from_mind_with_session_projection(
        &self,
        source_context_id: &str,
        expected_source_version: Option<u64>,
        target_context_id: &str,
        projection: &SessionProjectionSeedPlan,
    ) -> Result<MindSeedReceipt, DynError> {
        if projection.source_context_id != source_context_id
            || projection.target_context_id != target_context_id
        {
            return Err(format!(
                "Session Projection Seed route mismatch: plan {} -> {}, request {} -> {}",
                projection.source_context_id,
                projection.target_context_id,
                source_context_id,
                target_context_id
            )
            .into());
        }
        if expected_source_version.is_some_and(|version| version != projection.source_mind_version)
        {
            return Err(format!(
                "Session Projection Seed version mismatch: plan source r{}, request r{:?}",
                projection.source_mind_version, expected_source_version
            )
            .into());
        }
        self.seed_context_from_mind_inner(
            source_context_id,
            Some(projection.source_mind_version),
            target_context_id,
            Some(projection),
        )
        .await
    }

    pub(in crate::orchestrator::context) async fn seed_context_from_mind_inner(
        &self,
        source_context_id: &str,
        expected_source_version: Option<u64>,
        target_context_id: &str,
        projection: Option<&SessionProjectionSeedPlan>,
    ) -> Result<MindSeedReceipt, DynError> {
        if source_context_id == target_context_id {
            return Err("Mind Seed source and target Context must differ".into());
        }
        let _target_guard = self.lock_context(target_context_id).await;
        let target_events = self.context_events(target_context_id).await?;
        if !target_events.is_empty() {
            return Err(format!(
                "target Context '{}' already has persisted Events and cannot be seeded again",
                target_context_id
            )
            .into());
        }

        let source_events = self.context_events(source_context_id).await?;
        let source_state = self
            .load_current_mind(source_context_id, Some(&source_events))
            .await?;
        if let Some(expected) = expected_source_version {
            if source_state.version != expected {
                return Err(format!(
                    "Mind Seed version conflict: requested source version {}, current source version {}",
                    expected, source_state.version
                )
                .into());
            }
        }
        let mut projected = project_mind_seed(&source_state);
        if let Some(projection) = projection {
            projected
                .protected
                .extend(projection.protected_event_id_map.values().cloned());
        }
        let snapshot_hash = mind_state_hash(&source_state)?;
        let projected_hash = mind_state_hash(&projected)?;
        let projected_commitment = crate::context_store::context_state_commitment(&projected)?;
        let seed_id = format!(
            "context_seed_{}_{}",
            target_context_id,
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        let event = Event::new(
            seed_id.clone(),
            "System-ContextSeed".to_string(),
            TYPE_CONTEXT_SEED.to_string(),
            "runtime/context_seeded".to_string(),
            vec![
                ("context_id".to_string(), json!(target_context_id)),
                ("source_context_id".to_string(), json!(source_context_id)),
                ("source_version".to_string(), json!(source_state.version)),
                ("projection".to_string(), json!("mind_snapshot")),
                ("source_state".to_string(), json!(&source_state)),
                ("state_after".to_string(), json!(&projected)),
                ("snapshot_hash".to_string(), json!(&snapshot_hash)),
                ("projected_hash".to_string(), json!(&projected_hash)),
                (
                    "text".to_string(),
                    json!(format!(
                        "Context '{}' seeded from Mind snapshot '{}@{}'",
                        target_context_id, source_context_id, source_state.version
                    )),
                ),
            ]
            .into_iter()
            .collect(),
        );
        if let Some(projection_store) = &self.context_store {
            let empty = MindState::default();
            let empty_commitment = crate::context_store::context_state_commitment(&empty)?;
            projection_store
                .initialize_context_state(target_context_id, &empty, &empty_commitment, None, &[])
                .await?;
            match projection_store
                .commit_context_seed_transaction(
                    &event,
                    target_context_id,
                    source_context_id,
                    source_state.version,
                    &snapshot_hash,
                    "mind_snapshot",
                    &projected,
                    &projected_commitment,
                    &all_frame_recall_documents(target_context_id, &projected),
                )
                .await?
            {
                ContextStateCommit::Committed { .. } => {
                    self.cache_context_state_arc(
                        target_context_id,
                        Arc::new(projected.clone()),
                        Some(projected_commitment.state_hash().to_string()),
                    );
                }
                ContextStateCommit::Conflict { current_revision } => {
                    self.invalidate_cached_context_state(target_context_id);
                    return Err(format!(
                        "Mind Seed CAS conflict for target Context '{}', current revision {:?}",
                        target_context_id, current_revision
                    )
                    .into());
                }
            }
        } else {
            self.store.append(event).await?;
        }
        if self.context_store.is_none() {
            if let Some(session_store) = &self.session_store {
                session_store
                    .set_context_seed(
                        target_context_id,
                        source_context_id,
                        source_state.version,
                        &snapshot_hash,
                        "mind_snapshot",
                    )
                    .await?;
            }
        }
        Ok(MindSeedReceipt {
            source_context_id: source_context_id.to_string(),
            source_version: source_state.version,
            target_context_id: target_context_id.to_string(),
            snapshot_hash,
            projected_hash,
            inherited_frames: projected.frames.len(),
        })
    }

    /// Freeze the parent's current active Session Projection before creating
    /// any child Context rows. This is intentionally a two-phase API: a
    /// rejected oversized projection leaves no half-created delegation.
    pub async fn prepare_session_projection_seed(
        &self,
        source_context_id: &str,
        source_session_id: &str,
        target_context_id: &str,
        target_session_id: &str,
        additional_prompt: &str,
    ) -> Result<SessionProjectionSeedPlan, DynError> {
        let (budget_config, _) = self
            .effective_budget_config(source_context_id, None)
            .await?;
        let projection_store = self.session_projection_store.as_ref().ok_or(
            "current_session delegation requires SessionProjectionStore; full Event replay fallback is forbidden",
        )?;
        let source_state = self.load_current_mind(source_context_id, None).await?;
        let mut source_events = projection_store
            .query_session_projections(source_context_id, &[source_session_id.to_string()], false)
            .await?
            .into_iter()
            .filter(|event| event_session(event) == Some(source_session_id))
            .filter(is_observation)
            // The Projection Store is authoritative, but this second fence
            // prevents a stale/corrupt row from resurrecting a retired Event.
            .filter(|event| !source_state.retired.contains(&event.id))
            .collect::<Vec<_>>();
        source_events.sort_by_key(|event| event.sequence);

        let projected_mind = project_mind_seed(&source_state);
        let source_observation_tokens = source_events
            .iter()
            .map(|event| estimate_observation_event_tokens(event, &self.config))
            .sum::<usize>();
        let source_estimated_tokens = estimate_active_mind_tokens(&source_state)
            .saturating_add(source_observation_tokens)
            .saturating_add(1_000);
        let inherited_estimated_tokens = estimate_active_mind_tokens(&projected_mind)
            .saturating_add(source_observation_tokens)
            .saturating_add(1_000);
        if inherited_estimated_tokens > source_estimated_tokens {
            return Err(format!(
                "DELEGATION_PROJECTION_AMPLIFIED: parent Session current Projection estimates {} tokens, while inherited child Context content estimates {} tokens",
                source_estimated_tokens, inherited_estimated_tokens
            )
            .into());
        }

        let mut protected_event_id_map = HashMap::new();
        let mut target_events = Vec::with_capacity(source_events.len());
        for (index, event) in source_events.iter().enumerate() {
            let source_sequence = event.sequence.unwrap_or(index as u64);
            let target_event_id = format!(
                "context_projection_{}_{}_{}",
                target_context_id, source_sequence, index
            );
            if source_state.protected.contains(&event.id) {
                protected_event_id_map.insert(event.id.clone(), target_event_id.clone());
            }
            let mut payload = event.payload.clone();
            payload.insert("context_id".to_string(), json!(target_context_id));
            payload.insert("session_id".to_string(), json!(target_session_id));
            payload.insert("source_context_id".to_string(), json!(source_context_id));
            payload.insert("source_session_id".to_string(), json!(source_session_id));
            payload.insert("source_event_id".to_string(), json!(&event.id));
            payload.insert("source_topic".to_string(), json!(&event.topic));
            payload.insert("projection".to_string(), json!("selected_session"));
            target_events.push(Event::new(
                target_event_id,
                "System-ContextProjection".to_string(),
                event.event_type.clone(),
                "context/projected_observation".to_string(),
                payload,
            ));
        }

        let target_estimated_tokens = estimate_active_mind_tokens(&projected_mind)
            .saturating_add(
                target_events
                    .iter()
                    .map(|event| estimate_observation_event_tokens(event, &self.config))
                    .sum::<usize>(),
            )
            .saturating_add(estimate_text_tokens(additional_prompt))
            .saturating_add(1_000);
        let work_limit = budget_config
            .context_hard_token_limit
            .saturating_sub(budget_config.context_maintenance_reserve_tokens)
            .max(1);
        if target_estimated_tokens > work_limit {
            return Err(format!(
                "DELEGATION_CONTEXT_LIMIT_EXCEEDED: child Context estimates {} tokens before creation, work limit {} (hard={}, maintenance-reserve={}); parent Session active observations={}. Maintain the parent Context first or use mind_only",
                target_estimated_tokens,
                work_limit,
                budget_config.context_hard_token_limit,
                budget_config.context_maintenance_reserve_tokens,
                source_events.len()
            )
            .into());
        }

        Ok(SessionProjectionSeedPlan {
            source_context_id: source_context_id.to_string(),
            source_session_id: source_session_id.to_string(),
            source_mind_version: source_state.version,
            target_context_id: target_context_id.to_string(),
            target_session_id: target_session_id.to_string(),
            active_observations: source_events.len(),
            source_estimated_tokens,
            inherited_estimated_tokens,
            target_estimated_tokens,
            target_events,
            protected_event_id_map,
        })
    }

    pub async fn import_prepared_session_projection(
        &self,
        projection: SessionProjectionSeedPlan,
    ) -> Result<usize, DynError> {
        let imported = projection.target_events.len();
        self.store
            .append_batch(
                projection
                    .target_events
                    .into_iter()
                    .map(|event| EventAppend { event })
                    .collect(),
            )
            .await?;
        Ok(imported)
    }

    pub async fn import_session_projection(
        &self,
        source_context_id: &str,
        source_session_id: &str,
        target_context_id: &str,
        target_session_id: &str,
    ) -> Result<usize, DynError> {
        let projection = self
            .prepare_session_projection_seed(
                source_context_id,
                source_session_id,
                target_context_id,
                target_session_id,
                "",
            )
            .await?;
        self.import_prepared_session_projection(projection).await
    }
}
