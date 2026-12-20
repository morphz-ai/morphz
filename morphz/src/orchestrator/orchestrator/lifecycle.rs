use super::*;

fn provider_probe_deadline(delay_secs: u64) -> tokio::time::Instant {
    let now = tokio::time::Instant::now();
    now.checked_add(Duration::from_secs(delay_secs.max(1)))
        // A malformed, unrepresentable delay must not panic or permit an
        // immediate probe. Use a representable far-future deadline.
        .unwrap_or_else(|| now + Duration::from_secs(u64::from(u32::MAX)))
}

impl Orchestrator {
    pub fn activation_admission_snapshot(
        &self,
    ) -> crate::activation_admission::ActivationAdmissionSnapshot {
        self.activation_admission.snapshot()
    }

    pub fn durable_event_writer_metrics(&self) -> DurableEventWriterMetricsSnapshot {
        self.event_writer_metrics.snapshot()
    }

    pub fn model_provider_metrics(&self) -> ModelProviderMetricsSnapshot {
        self.model_provider_metrics
            .snapshot(self.orchestrator_config.model_provider_max_in_flight.max(1))
    }

    pub fn context_capacity_metrics(
        &self,
    ) -> crate::orchestrator::context::ContextCapacityMetricsSnapshot {
        self.context_engine.capacity_metrics()
    }

    pub(in crate::orchestrator::orchestrator) async fn admit_provider_circuit(
        &self,
        resource: &str,
        context_id: &str,
        explicit_dialogue_attempt: bool,
    ) -> Result<(), ModelFailure> {
        let Some(circuit) = self
            .provider_circuits
            .get(resource)
            .map(|entry| Arc::clone(entry.value()))
        else {
            return Ok(());
        };
        let mut state = circuit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = tokio::time::Instant::now();
        match decide_provider_circuit_admission(
            &mut state,
            context_id,
            explicit_dialogue_attempt,
            now,
        ) {
            // A business request reported a Provider-scoped error, but the
            // independent small probes have not confirmed an outage. Keep
            // unrelated Sessions available during that confirmation window.
            ProviderCircuitAdmission::Allowed => Ok(()),
            ProviderCircuitAdmission::ExplicitDialogueProbe => {
                // The shared circuit suppresses automatic Objective/Thread
                // replay storms, not an explicit new DialogueTurn. A user
                // retry is valuable fresh evidence and must be allowed to
                // reach the Provider; on success record_provider_success()
                // closes the circuit and wakes every durable waiter. This
                // also provides a recovery path when a Provider cannot answer
                // the deliberately tiny synthetic health probe but can answer
                // its normal routed request shape.
                tracing::info!(
                    provider_resource = %resource,
                    context_id,
                    event_code = "orchestrator.provider.explicit_dialogue_probe_admitted",
                    "An explicit DialogueTurn is probing an open Provider circuit"
                );
                Ok(())
            }
            ProviderCircuitAdmission::Rejected { retry_after_secs } => Err(ModelFailure::new(
                ModelFailureKind::ServerUnavailable,
                format!("Provider circuit open; retry in {retry_after_secs}s"),
            )
            .with_retry_after(Some(retry_after_secs))),
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn record_provider_failure(
        &self,
        context_id: &str,
        resource: &str,
        binding: Option<ModelAttemptBinding>,
        failure: &ModelFailure,
    ) {
        if !failure.kind.uses_provider_recovery() {
            return;
        }
        let resource = resource.to_string();
        if binding.is_none() || failure.kind.is_request_scoped_latency() {
            // A large request with a slow first byte, or one stalled stream,
            // is request-local evidence. Wake only its owning Context after a
            // short delay; never poison the endpoint+model shared circuit.
            // Without a complete authorized binding there is no account to
            // probe: the Client default may belong to another model/Principal.
            // Retry the original work through its normal authorization path.
            let delay =
                std::time::Duration::from_secs(failure.retry_after_secs.unwrap_or(5).clamp(1, 300));
            let bus = Arc::clone(&self.bus);
            let context_id = context_id.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                publish_provider_probe_available(
                    &bus,
                    &resource,
                    0,
                    None,
                    "request_retry_elapsed",
                    vec![context_id],
                )
                .await;
            });
            return;
        }

        // Only an immutable, Agent-authorized binding may be probed. An
        // unbound request has already taken the request-local retry path.
        let Some(binding) = binding else {
            return;
        };

        let circuit = self
            .provider_circuits
            .entry(resource.clone())
            .or_insert_with(|| {
                Arc::new(std::sync::Mutex::new(ProviderCircuitState {
                    phase: ProviderCircuitPhase::Confirming,
                    consecutive_failures: 0,
                    generation: 1,
                    retry_at: tokio::time::Instant::now(),
                    health_probe_account: None,
                    waiting_contexts: HashSet::new(),
                }))
            })
            .clone();
        let generation = {
            let mut state = circuit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.waiting_contexts.insert(context_id.to_string());
            if let Some(account) = state.health_probe_account.as_ref() {
                if account == &binding.auth_account_id {
                    if let Some(seconds) = failure.retry_after_secs {
                        state.retry_at = state.retry_at.max(provider_probe_deadline(seconds));
                    }
                }
                return;
            }
            state.health_probe_account = Some(binding.auth_account_id.clone());
            state.retry_at = provider_probe_deadline(failure.retry_after_secs.unwrap_or(5));
            state.generation
        };
        tracing::warn!(
            provider_resource = %resource,
            failure_kind = failure.kind.as_str(),
            generation,
            event_code = "orchestrator.provider.failure_awaiting_probe",
            "Provider failure is awaiting an independent health probe; the shared circuit remains closed"
        );
        let bus = Arc::clone(&self.bus);
        let client = Arc::clone(&self.client);
        let store = self.plan_store.clone();
        tokio::spawn(async move {
            const FAILURE_THRESHOLD: u32 = 3;
            let mut independent_failures = 0u32;
            loop {
                let deadline = {
                    let state = circuit
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if state.generation != generation || state.health_probe_account.is_none() {
                        return;
                    }
                    state.retry_at
                };
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !remaining.is_zero() {
                    // Keep cancellation checks bounded even for long hints.
                    // A timer wake only rechecks ownership and the latest
                    // deadline in memory; it is never authority to send.
                    tokio::time::sleep(remaining.min(Duration::from_secs(300))).await;
                    continue;
                }
                let probe_result = client.probe_health_bound(&binding).await;
                let retry_after = match probe_result {
                    Ok(()) => {
                        let mut contexts = {
                            let mut state = circuit
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            if state.generation != generation {
                                return;
                            }
                            if state.retry_at > tokio::time::Instant::now() {
                                // A newer throttle arrived during this probe.
                                continue;
                            }
                            state.phase = ProviderCircuitPhase::Confirming;
                            state.consecutive_failures = 0;
                            state.health_probe_account = None;
                            state.waiting_contexts.drain().collect::<BTreeSet<_>>()
                        };
                        if let Some(store) = store.as_ref() {
                            match persistent_provider_wait_contexts(store.as_ref(), &resource).await
                            {
                                Ok(persistent) => contexts.extend(persistent),
                                Err(error) => tracing::error!(
                                    event_code = "orchestrator.provider.persistent_wait_read_failed",
                                    provider_resource = %resource,
                                    %error,
                                    "Provider probe succeeded, but durable waiters could not be enumerated"
                                ),
                            }
                        }
                        tracing::info!(event_code = "orchestrator.provider.probe_succeeded", provider_resource = %resource, generation, "Independent health probe succeeded; the shared Provider circuit remains or returns closed");
                        publish_provider_probe_available(
                            &bus,
                            &resource,
                            generation,
                            None,
                            "health_probe_succeeded",
                            contexts.into_iter().collect(),
                        )
                        .await;
                        return;
                    }
                    Err(error) => {
                        independent_failures = independent_failures.saturating_add(1);
                        tracing::warn!(event_code = "orchestrator.provider.probe_failed", provider_resource = %resource, generation, independent_failures, error = %error, "Independent Provider health probe failed");
                        error
                            .downcast_ref::<ModelFailure>()
                            .and_then(|failure| failure.retry_after_secs)
                            .unwrap_or_default()
                    }
                };

                let delay = {
                    let mut state = circuit
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if state.generation != generation {
                        return;
                    }
                    if independent_failures < FAILURE_THRESHOLD {
                        let backoff = 1_u64 << independent_failures.min(5);
                        state.retry_at = state
                            .retry_at
                            .max(provider_probe_deadline(backoff.max(retry_after)));
                        continue;
                    }
                    state.phase = ProviderCircuitPhase::Open;
                    state.consecutive_failures = state
                        .consecutive_failures
                        .saturating_add(independent_failures);
                    let exponent = state.consecutive_failures.saturating_sub(1).min(6);
                    let backoff = 5_u64.saturating_mul(1_u64 << exponent).min(300);
                    state.retry_at = state
                        .retry_at
                        .max(provider_probe_deadline(backoff.max(retry_after)));
                    state
                        .retry_at
                        .saturating_duration_since(tokio::time::Instant::now())
                };
                tracing::warn!(event_code = "orchestrator.provider.shared_circuit_opened", provider_resource = %resource, generation, delay_secs = delay.as_secs(), probe_failures = independent_failures, "Multiple independent health probes failed; the shared Provider circuit opened");
                independent_failures = 0;
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) async fn record_provider_success(
        &self,
        resource: &str,
    ) {
        let mut contexts = BTreeSet::new();
        let mut generation = 0;
        if let Some((_, circuit)) = self.provider_circuits.remove(resource) {
            let mut state = circuit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.health_probe_account = None;
            state.generation = state.generation.saturating_add(1);
            generation = state.generation;
            contexts.extend(state.waiting_contexts.iter().cloned());
        }
        // A successful application request is authoritative health evidence
        // even after restart, process hand-off, or a route switch erased the
        // corresponding process-local circuit. Durable dependencies are the
        // source of truth for who must be resumed.
        if let Some(store) = self.plan_store.as_ref() {
            match persistent_provider_wait_contexts(store.as_ref(), resource).await {
                Ok(persistent) => contexts.extend(persistent),
                Err(error) => tracing::error!(
                    event_code = "orchestrator.provider.persistent_wait_read_failed",
                    provider_resource = %resource,
                    %error,
                    "A model request succeeded, but durable Provider waiters could not be enumerated"
                ),
            }
        }
        if contexts.is_empty() {
            return;
        }
        tracing::info!(
            event_code = "orchestrator.provider.application_request_recovered",
            provider_resource = %resource,
            waiting_contexts = contexts.len(),
            "A successful model request proved the bound Provider resource healthy"
        );
        publish_provider_probe_available(
            &self.bus,
            resource,
            generation,
            None,
            "application_request_succeeded",
            contexts.into_iter().collect(),
        )
        .await;
    }

    pub(in crate::orchestrator::orchestrator) async fn handle_thread_resource_available(
        &self,
        event: Event,
    ) -> Result<(), DynError> {
        let Some(resource) = event
            .payload
            .get("resource")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            return Ok(());
        };
        let Some(context_id) = event
            .payload
            .get("context_id")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            return Ok(());
        };
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(());
        };
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let dependencies = store
            .list_scheduler_dependencies(SchedulerDependencyFilter {
                owner_kind: Some(SchedulerDependencyOwnerKind::Thread),
                dependency_kind: Some(SchedulerDependencyKind::Resource),
                dependency_id: Some(resource.to_string()),
                status: Some(SchedulerDependencyStatus::Pending),
                required_only: true,
                ..Default::default()
            })
            .await?;
        let targeted_thread_ids = event.payload.get("thread_ids").and_then(|value| {
            value.as_array().map(|ids| {
                ids.iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<HashSet<_>>()
            })
        });
        let mut deferred_errors = Vec::new();
        for dependency in dependencies {
            if targeted_thread_ids
                .as_ref()
                .is_some_and(|ids| !ids.contains(&dependency.owner_id))
            {
                continue;
            }
            let Some(thread) = session_store.get_thread(&dependency.owner_id).await? else {
                tracing::warn!(
                    dependency_id = %dependency.id,
                    thread_id = %dependency.owner_id,
                    event_code = "orchestrator.provider_recovery.thread_missing",
                    "Thread referenced by a Provider recovery dependency is missing; retaining the dependency for invariant audit"
                );
                continue;
            };
            if thread.context_id != context_id
                || thread.generation != dependency.owner_generation
                || thread.lifecycle != ThreadLifecycle::Open
            {
                continue;
            }
            let policy_phase = event
                .payload
                .get("recovery_phase")
                .and_then(serde_json::Value::as_str);
            if matches!(
                policy_phase,
                Some("thread_evaluation_policy_changed" | "session_evaluation_policy_changed")
            ) {
                let revision = event
                    .payload
                    .get("thread_evaluation_policy_revision")
                    .and_then(serde_json::Value::as_u64);
                if (policy_phase == Some("thread_evaluation_policy_changed")
                    && (event
                        .payload
                        .get("thread_id")
                        .and_then(serde_json::Value::as_str)
                        != Some(thread.id.as_str())
                        || event
                            .payload
                            .get("thread_generation")
                            .and_then(serde_json::Value::as_u64)
                            != Some(thread.generation)))
                    || event
                        .payload
                        .get("session_id")
                        .and_then(serde_json::Value::as_str)
                        != Some(thread.session_id.as_str())
                    || !event
                        .payload
                        .get("scheduler_dependency_ids")
                        .and_then(serde_json::Value::as_array)
                        .is_some_and(|ids| {
                            ids.iter()
                                .any(|id| id.as_str() == Some(dependency.id.as_str()))
                        })
                {
                    continue;
                }
                let Some(wait_event_id) = dependency
                    .metadata
                    .get("wait_event_id")
                    .and_then(serde_json::Value::as_str)
                else {
                    continue;
                };
                let wait = self
                    .store
                    .query(QueryFilter {
                        event_ids: vec![wait_event_id.to_string()],
                        context_id: Some(thread.context_id.clone()),
                        ..Default::default()
                    })
                    .await?
                    .into_iter()
                    .next();
                let current = session_store
                    .get_thread_evaluation_policy(&thread.id)
                    .await?;
                let session = session_store.get_session(&thread.session_id).await?;
                if !current
                    .as_ref()
                    .zip(wait.as_ref())
                    .is_some_and(|(current, wait)| {
                        (policy_phase == Some("thread_evaluation_policy_changed")
                            && revision.is_some()
                            && current.control_revision == revision
                            && current.supersedes_provider_wait(&dependency, wait))
                            || session.as_ref().is_some_and(|session| {
                                current.session_replaces_provider_wait(session, &dependency, wait)
                            })
                    })
                {
                    continue;
                }
            }
            let wake_event_id = crate::scheduler::stable_command_id(
                "provider-recovered-event",
                &format!("{}\0{}", dependency.id, event.id),
            );
            let wake_event = Event::new(
                wake_event_id,
                "Runtime-ProviderRecovery".to_string(),
                TYPE_TOOL_OUTPUT.to_string(),
                "runtime/provider_recovered".to_string(),
                serde_json::json!({
                    "context_id": thread.context_id,
                    "session_id": thread.session_id,
                    "thread_id": thread.id,
                    "root_turn_id": thread.root_turn_id,
                    "thread_generation": thread.generation,
                    "principal_id": thread.initiating_principal_id,
                    "resource": resource,
                    "dependency_id": dependency.id,
                    "recovery_event_id": event.id,
                    "recovery_phase": event.payload.get("recovery_phase").cloned().unwrap_or(serde_json::Value::Null),
                    "recovery_reason": event.payload.get("recovery_reason").cloned().unwrap_or(serde_json::Value::Null),
                    "runtime_force_evaluation": true,
                    "wake_policy": "direct_signal",
                })
                .as_object()
                .cloned()
                .ok_or("Provider recovery wake payload is not an object")?,
            );
            let commit_result: Result<crate::scheduler::ThreadResourceWakeCommit, DynError> =
                if let Some(kernel) = self.scheduler_kernel.as_ref() {
                    match kernel
                    .execute(
                        crate::controllers::DeliveryController::satisfy_thread_resource_dependency(
                            &dependency.id,
                            dependency.owner_generation,
                            dependency.dependency_generation,
                            &event.id,
                            wake_event,
                            context_id,
                            "Runtime-ProviderRecovery",
                        ),
                    )
                    .await
                    {
                        Ok(crate::scheduler::KernelResult::ThreadResourceDependencySatisfied(
                            commit,
                        )) => Ok(commit),
                        Ok(_) => Err(
                            "SatisfyThreadResourceDependency command returned wrong result".into(),
                        ),
                        Err(error) => Err(Box::new(error) as DynError),
                    }
                } else {
                    store
                        .satisfy_thread_resource_dependency(
                            &dependency.id,
                            dependency.owner_generation,
                            dependency.dependency_generation,
                            &event.id,
                            &wake_event,
                        )
                        .await
                };
            let commit = match commit_result {
                Ok(commit) => commit,
                Err(error) => {
                    // An interrupt can atomically retire a suspended Provider
                    // wait after this handler listed it but before the wake
                    // command commits. That is successful obsolescence, not a
                    // transient delivery failure: retrying this Event forever
                    // would keep attempting to resurrect a user turn that a
                    // newer interrupt has already replaced.
                    let cancelled = matches!(
                        store.get_scheduler_dependency(&dependency.id).await,
                        Ok(Some(current))
                            if current.status == SchedulerDependencyStatus::Cancelled
                    );
                    if cancelled {
                        tracing::info!(
                            dependency_id = %dependency.id,
                            thread_id = %dependency.owner_id,
                            recovery_event_id = %event.id,
                            event_code = "orchestrator.provider_recovery.obsolete_wait_cancelled",
                            "Provider recovery lost to a newer Dialogue interrupt; the obsolete wake remains cancelled"
                        );
                        continue;
                    }
                    deferred_errors.push(format!("{}: {error}", dependency.id));
                    tracing::warn!(
                        dependency_id = %dependency.id,
                        thread_id = %dependency.owner_id,
                        recovery_event_id = %event.id,
                        %error,
                        event_code = "orchestrator.provider_recovery.thread_state_race",
                        "Provider recovery raced with Thread state; skipping this dependency and continuing with other waiters"
                    );
                    continue;
                }
            };
            tracing::info!(
                dependency_id = %commit.dependency.id,
                thread_id = %commit.dependency.owner_id,
                recovery_event_id = %event.id,
                replay = commit.existing,
                event_code = "orchestrator.provider_recovery.dependency_satisfied",
                "Provider recovery atomically satisfied the Thread dependency and wrote a wake Signal"
            );
            // The Event and its direct Signal are already durable. This only
            // wakes the live executor; replay is safe because Signal claim is
            // fenced by Thread generation and Activation ownership.
            self.bus.dispatch_persisted(commit.wake_event).await?;
        }
        if !deferred_errors.is_empty() {
            return Err(format!(
                "{} Provider recovery dependencies remain pending after transient commit failures: {}",
                deferred_errors.len(),
                deferred_errors.join("; ")
            )
            .into());
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_provider_waits(
        &self,
    ) -> Result<(), DynError> {
        // The policy CAS is durable even if the process exits before publishing
        // its wake Event. Reconcile exact stale waits before redispatching any
        // Activation; no periodic model call or business-input replay is needed.
        self.recover_obsolete_thread_policy_waits().await?;
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(());
        };
        let resources = store
            .list_scheduler_dependencies(SchedulerDependencyFilter {
                dependency_kind: Some(SchedulerDependencyKind::Resource),
                status: Some(SchedulerDependencyStatus::Pending),
                required_only: true,
                ..Default::default()
            })
            .await?
            .into_iter()
            .map(|dependency| dependency.dependency_id)
            .filter(|resource| {
                resource.starts_with("model-route:") || resource.starts_with("model-provider:")
            })
            .collect::<BTreeSet<_>>();
        for resource in resources {
            // This helper rechecks live owner generation and Objective wait
            // identity; a dependency row alone is not authority to wake work.
            let contexts = persistent_provider_wait_contexts(store.as_ref(), &resource).await?;
            if contexts.is_empty() {
                continue;
            }
            tracing::info!(
                provider_resource = %resource,
                waiting_contexts = contexts.len(),
                event_code = "orchestrator.provider_probe.recovered_after_restart",
                "Recovered exact Provider waiting resources after Runtime restart"
            );
            let failure = ModelFailure::new(
                ModelFailureKind::ServerUnavailable,
                "Runtime restart recovered persistent Provider waits",
            )
            .with_retry_after(Some(1));
            for context_id in contexts {
                self.record_provider_failure(&context_id, &resource, None, &failure)
                    .await;
            }
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_obsolete_thread_policy_waits(
        &self,
    ) -> Result<(), DynError> {
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(());
        };
        let Some(session_store) = self.context_engine.session_store() else {
            return Ok(());
        };
        let dependencies = store
            .list_scheduler_dependencies(SchedulerDependencyFilter {
                owner_kind: Some(SchedulerDependencyOwnerKind::Thread),
                dependency_kind: Some(SchedulerDependencyKind::Resource),
                status: Some(SchedulerDependencyStatus::Pending),
                required_only: true,
                ..Default::default()
            })
            .await?;
        for dependency in dependencies {
            let Some(current) = session_store
                .get_thread_evaluation_policy(&dependency.owner_id)
                .await?
            else {
                continue;
            };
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
            let session = session_store
                .get_session(&current.thread.session_id)
                .await?;
            if let Some(wait) = wait.filter(|wait| {
                current.supersedes_provider_wait(&dependency, wait)
                    || session.as_ref().is_some_and(|session| {
                        current.session_replaces_provider_wait(session, &dependency, wait)
                    })
            }) {
                self.release_obsolete_thread_policy_wait_for_thread(
                    &current.thread.id,
                    current.thread.generation,
                    &dependency.dependency_id,
                    &wait.id,
                )
                .await?;
            }
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn acquire_model_provider_slot(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<ModelProviderPermit, ModelFailure> {
        struct QueuedCounterGuard<'a>(&'a AtomicUsize);
        impl Drop for QueuedCounterGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        self.model_provider_metrics
            .queued
            .fetch_add(1, Ordering::Relaxed);
        let queued_guard = QueuedCounterGuard(&self.model_provider_metrics.queued);
        let acquired = tokio::time::timeout_at(
            deadline,
            Arc::clone(&self.model_provider_semaphore).acquire_owned(),
        )
        .await;
        drop(queued_guard);
        let permit = match acquired {
            Ok(Ok(permit)) => permit,
            Ok(Err(error)) => {
                return Err(ModelFailure::new(
                    ModelFailureKind::ProviderQueueTimeout,
                    format!("local Provider admission semaphore closed: {error}"),
                ));
            }
            Err(_) => {
                return Err(ModelFailure::new(
                    ModelFailureKind::ProviderQueueTimeout,
                    "local Provider admission queue deadline exceeded",
                ));
            }
        };
        self.model_provider_metrics
            .in_flight
            .fetch_add(1, Ordering::Relaxed);
        self.model_provider_metrics
            .acquired_total
            .fetch_add(1, Ordering::Relaxed);
        Ok(ModelProviderPermit {
            _permit: permit,
            metrics: Arc::clone(&self.model_provider_metrics),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn assemble_with_scheduler_kernel(
        bus: Arc<InMemoryEventBus>,
        store: Arc<dyn EventStore>,
        plan_store: Option<Arc<dyn crate::memory::RuntimeStore>>,
        scheduler_kernel: Option<Arc<crate::scheduler::SchedulerKernel>>,
        client: Arc<dyn Client>,
        registry: Arc<Registry>,
        orchestrator_config: OrchestratorConfig,
        model_input_config: crate::config::ModelInputConfig,
        context_engine: Arc<ContextEngine>,
        objective_evaluations: Arc<ObjectiveEvaluationRegistry>,
        objective_supervisor: Option<Arc<ObjectiveSupervisor>>,
        timer_engine: Arc<TimerEngine>,
        thread_scheduler: Option<Arc<ThreadScheduler>>,
        execution_jobs: Option<Arc<ExecutionJobManager<dyn ExecutionJobStore>>>,
        execution_targets: Option<Arc<crate::execution_target::ExecutionTargetDispatcher>>,
        action_groups: Option<Arc<dyn ActionGroupStore>>,
        background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
        durable_approvals: Option<DurableApprovalServices>,
        harness_registry: Option<Arc<DomainHarnessRegistry>>,
        message_attachment_root: PathBuf,
    ) -> Result<Arc<Self>, DynError> {
        let model_provider_semaphore = Arc::new(tokio::sync::Semaphore::new(
            orchestrator_config.model_provider_max_in_flight.max(1),
        ));
        let activation_admission = ActivationAdmissionController::new(ActivationAdmissionLimits {
            total_slots: orchestrator_config.activation_admission.max_in_flight,
            dialogue_delivery_slots: orchestrator_config
                .activation_admission
                .dialogue_delivery_reserved_slots,
            max_queued: orchestrator_config.activation_admission.max_queued,
            dialogue_delivery_queue_slots: orchestrator_config
                .activation_admission
                .dialogue_delivery_reserved_queue_slots,
            aging_promotion_interval_ms: orchestrator_config
                .activation_admission
                .aging_promotion_interval
                .as_secs()
                .saturating_mul(1_000),
        });
        // Registry storage is intentionally optimized for lookup rather than
        // iteration order. Canonicalize the Provider-visible Function Calling
        // contract so a Runtime restart cannot reshuffle otherwise identical
        // schemas and invalidate a resumable prefix-cache generation.
        let mut tool_definitions = registry.definitions();
        tool_definitions.sort_by(|left, right| left.name.cmp(&right.name));
        let observability = context_engine.observability();
        let orchestrator = Arc::new(Self {
            self_ref: std::sync::OnceLock::new(),
            runtime_claimant_id: new_runtime_claimant_id(),
            bus,
            store,
            plan_store,
            scheduler_kernel,
            client,
            registry,
            tool_definitions,
            context_engine,
            observability,
            orchestrator_config,
            model_input_config,
            economics: std::sync::OnceLock::new(),
            event_writer_metrics: Arc::new(DurableEventWriterMetrics::default()),
            prompt_pressure_measurements: DashMap::new(),
            prompt_usage_anchors: DashMap::new(),
            model_provider_metrics: Arc::new(ModelProviderMetrics::default()),
            provider_circuits: DashMap::new(),
            provider_delivery_retries: Arc::new(DurableEventDeliveryQueue::default()),
            provider_delivery_wakeup: Arc::new(Notify::new()),
            context_maintenance_gates: DashMap::new(),
            runtime_failure_incidents: DashMap::new(),
            model_provider_semaphore,
            activation_admission,
            activation_admission_slots: DashMap::new(),
            dialogue_thread_gates: DashMap::new(),
            thread_gates: DashMap::new(),
            cancellation_epochs: DashMap::new(),
            activation_cancellations: ActivationCancellationRegistry::default(),
            active_session_turns: DashMap::new(),
            activation_routes: DashMap::new(),
            active_model_attempts: DashMap::new(),
            cancelled_at: DashMap::new(),
            session_contexts: DashMap::new(),
            session_postures: DashMap::new(),
            supervision_audit_dirty_contexts: Arc::new(DashMap::new()),
            plan_reconcile_wakeup: Arc::new(Notify::new()),
            plan_child_runners: PlanChildRunners::default(),
            plan_job_reconcile_cursor: Mutex::new(None),
            plan_evaluation_reconcile_cursor: Mutex::new(None),
            plan_action_group_reconcile_cursor: Mutex::new(None),
            plan_program_reconcile_cursor: Mutex::new(None),
            action_group_reconcile_dirty: Arc::new(DashMap::new()),
            action_group_reconcile_wakeup: Arc::new(Notify::new()),
            action_group_reconcile_cursor: Mutex::new(None),
            delegation_start_lock: Mutex::new(()),
            objective_evaluations,
            objective_supervisor,
            timer_engine,
            thread_scheduler,
            execution_jobs,
            execution_targets,
            action_groups,
            background_scheduler,
            durable_approvals,
            harness_registry: harness_registry.unwrap_or_default(),
            message_attachment_root,
        });
        // Established here rather than in `start`, so an Orchestrator built for
        // a test can evaluate `infer` without first being started.
        let _ = orchestrator.self_ref.set(Arc::downgrade(&orchestrator));
        if orchestrator.context_engine.versions.is_some() {
            let _ = orchestrator
                .context_engine
                .fork_dispatch
                .set(Arc::downgrade(&orchestrator));
        }
        orchestrator.register_timer_handlers()?;
        Ok(orchestrator)
    }

    /// Safe integration-test factory. It deliberately exposes only the
    /// Scheduler Kernel minimum, requires a durable TimerEngine, and registers
    /// the Orchestrator handlers and starts its dispatcher before returning.
    ///
    /// Product assembly goes through `MorphzRuntimeBuilder`; this function is
    /// public solely because Cargo integration tests are separate crates.
    #[doc(hidden)]
    #[allow(clippy::too_many_arguments)]
    pub fn new_test_with_context_engine(
        bus: Arc<InMemoryEventBus>,
        store: Arc<dyn EventStore>,
        plan_store: Option<Arc<dyn crate::memory::RuntimeStore>>,
        action_groups: Arc<dyn ActionGroupStore>,
        client: Arc<dyn Client>,
        registry: Arc<Registry>,
        orchestrator_config: OrchestratorConfig,
        context_engine: Arc<ContextEngine>,
        timer_engine: Arc<TimerEngine>,
        execution_jobs: Option<Arc<ExecutionJobManager<dyn ExecutionJobStore>>>,
    ) -> Result<Arc<Self>, DynError> {
        // Runtime-backed fixtures use the same native mutation authority as
        // production. Bounded recovery must not skip its invariant audit just
        // because this integration-test assembly omitted the Kernel.
        let scheduler_kernel = plan_store
            .as_ref()
            .map(|store| Arc::new(crate::scheduler::SchedulerKernel::new(Arc::clone(store))));
        let orchestrator = Self::assemble_with_scheduler_kernel(
            bus,
            store,
            plan_store,
            scheduler_kernel,
            client,
            registry,
            orchestrator_config,
            crate::config::ModelInputConfig::default(),
            context_engine,
            Arc::new(ObjectiveEvaluationRegistry::default()),
            None,
            timer_engine,
            None,
            execution_jobs,
            None,
            Some(action_groups),
            None,
            None,
            None,
            std::env::temp_dir().join("morphz-test-message-attachments"),
        )?;
        orchestrator.timer_engine.start();
        Ok(orchestrator)
    }

    pub(in crate::orchestrator::orchestrator) fn register_timer_handlers(
        self: &Arc<Self>,
    ) -> Result<(), DynError> {
        let timers = &self.timer_engine;
        let orchestrator = Arc::downgrade(self);
        timers.register_handler(RuntimeTimerKind::ActivationLease, move |timer| {
            let orchestrator = orchestrator.clone();
            async move {
                let Some(orchestrator) = orchestrator.upgrade() else {
                    return Ok(TimerDisposition::Complete);
                };
                orchestrator.dispatch_activation_lease(timer).await
            }
        })?;
        let orchestrator = Arc::downgrade(self);
        timers.register_handler(RuntimeTimerKind::DeliveryFlush, move |timer| {
            let orchestrator = orchestrator.clone();
            async move {
                let Some(orchestrator) = orchestrator.upgrade() else {
                    return Ok(TimerDisposition::Complete);
                };
                orchestrator.dispatch_delivery_flush(timer).await
            }
        })?;
        let orchestrator = Arc::downgrade(self);
        timers.register_handler(RuntimeTimerKind::ThreadWait, move |timer| {
            let orchestrator = orchestrator.clone();
            async move {
                let Some(orchestrator) = orchestrator.upgrade() else {
                    return Ok(TimerDisposition::Complete);
                };
                orchestrator.dispatch_thread_wait(timer).await
            }
        })
    }

    #[cfg(test)]
    pub(in crate::orchestrator::orchestrator) async fn arm_thread_wait(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        activation_id: &str,
        wait_secs: u64,
        explicitly_requested: bool,
    ) -> Result<RuntimeTimerRecord, DynError> {
        self.timer_engine
            .schedule(self.prepare_thread_wait(
                context_id,
                session_id,
                thread_id,
                activation_id,
                wait_secs,
                explicitly_requested,
            )?)
            .await
    }

    pub(super) fn prepare_thread_wait(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
        activation_id: &str,
        wait_secs: u64,
        explicitly_requested: bool,
    ) -> Result<NewRuntimeTimer, DynError> {
        let now = Utc::now();
        let wait_duration_secs = i64::try_from(wait_secs)
            .map_err(|_| "no_reply.wait_secs exceeds the Runtime clock range")?;
        let duration = chrono::Duration::try_seconds(wait_duration_secs)
            .ok_or("no_reply.wait_secs exceeds the Runtime clock range")?;
        let due_at = now
            .checked_add_signed(duration)
            .ok_or("no_reply.wait_secs exceeds the Runtime clock range")?;
        let generation = next_thread_wait_generation();
        let mut payload = json!({
            "context_id": context_id,
            "session_id": session_id,
            "thread_id": thread_id,
            "activation_id": activation_id,
            "wait_secs": wait_secs,
            "wait_source": if explicitly_requested { "model" } else { "runtime_default" },
            "armed_at": now,
        });
        if let Some(route) = self
            .activation_route(activation_id)
            .filter(|route| !route.response_annotations.is_off())
        {
            payload["response_annotations"] = json!(route.response_annotations);
            payload["thread_generation"] = json!(route.thread_generation);
        }
        Ok(NewRuntimeTimer {
            id: thread_wait_timer_id(thread_id),
            generation,
            kind: RuntimeTimerKind::ThreadWait,
            owner_id: thread_id.to_string(),
            due_at,
            payload,
        })
    }

    pub(in crate::orchestrator::orchestrator) async fn cancel_thread_wait(
        &self,
        thread_id: &str,
    ) -> Result<(), DynError> {
        self.timer_engine
            .cancel(&thread_wait_timer_id(thread_id))
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn dispatch_thread_wait(
        self: Arc<Self>,
        timer: RuntimeTimerRecord,
    ) -> Result<TimerDisposition, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread Wait requires a persistent SessionStore")?;
        let Some(thread) = session_store.get_thread(&timer.owner_id).await? else {
            return Ok(TimerDisposition::Complete);
        };
        if thread.lifecycle.is_terminal()
            || thread.control_state != crate::memory::ThreadControlState::Active
            || (matches!(
                timer
                    .payload
                    .get("response_annotations")
                    .and_then(serde_json::Value::as_str),
                Some("on")
            ) && timer
                .payload
                .get("thread_generation")
                .and_then(serde_json::Value::as_u64)
                != Some(thread.generation))
        {
            return Ok(TimerDisposition::Complete);
        }
        let wait_secs = timer
            .payload
            .get("wait_secs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(DEFAULT_NO_REPLY_WAIT_SECS);
        let activation_id = timer
            .payload
            .get("activation_id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let mut event = Event::new(
            format!("thread_wait_due_{}_g{}", timer.owner_id, timer.generation),
            "System-ThreadWait".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!(thread.context_id)),
                ("session_id".to_string(), json!(thread.session_id)),
                ("thread_id".to_string(), json!(thread.id)),
                ("root_turn_id".to_string(), json!(thread.root_turn_id)),
                ("activation_id".to_string(), json!(activation_id)),
                ("tool_name".to_string(), json!(NO_REPLY_TOOL_NAME)),
                ("event".to_string(), json!("thread_wait_elapsed")),
                ("wake_kind".to_string(), json!("thread_wait_timeout")),
                ("wait_secs".to_string(), json!(wait_secs)),
                (
                    "wait_source".to_string(),
                    timer
                        .payload
                        .get("wait_source")
                        .cloned()
                        .unwrap_or_else(|| json!("runtime_default")),
                ),
                (
                    "text".to_string(),
                    json!(format!(
                        "The finite wait of {wait_secs} seconds ended before another awaited event arrived. Reassess the current task and its durable Runtime state now. Continue acting, reply, or choose another finite no_reply(mode=wait, wait_secs=...) interval; an unbounded wait is not supported."
                    )),
                ),
            ]),
        );
        crate::memory::stamp_thread_event_visibility(&mut event.payload, &thread);
        if !thread.response_annotations.is_off() {
            event.payload.insert(
                "response_annotations".into(),
                json!(thread.response_annotations),
            );
            event
                .payload
                .insert("thread_generation".into(), json!(thread.generation));
        }
        self.store
            .append_to_thread(event.clone(), &thread.id)
            .await?;
        self.bus.dispatch_persisted(event).await?;
        Ok(TimerDisposition::Complete)
    }

    pub(in crate::orchestrator::orchestrator) async fn arm_activation_lease(
        &self,
        activation: &ThreadActivationRecord,
    ) -> Result<(), DynError> {
        if activation.status != ThreadActivationStatus::Running {
            return Ok(());
        }
        let lease_expires_at = activation.lease_expires_at.unwrap_or_else(Utc::now);
        self.timer_engine
            .schedule(NewRuntimeTimer {
                id: activation_lease_timer_id(&activation.id),
                generation: activation.revision,
                kind: RuntimeTimerKind::ActivationLease,
                owner_id: activation.id.clone(),
                // Runtime Timers are shared-store work. Scheduling the owner
                // heartbeat here lets another Runtime consume the only wakeup
                // and mistake a healthy long-running Activation for a zombie.
                // The process-local heartbeat loop renews the durable lease;
                // this Timer is solely the cross-Runtime expiry detector.
                due_at: lease_expires_at,
                payload: json!({
                    "activation_id": activation.id,
                    "revision": activation.revision,
                    "claimed_by": activation.claimed_by,
                    "trigger_event_id": activation.trigger_event_id,
                }),
            })
            .await?;
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) fn start_activation_lease_heartbeats(
        self: &Arc<Self>,
    ) {
        let orchestrator = Arc::downgrade(self);
        let heartbeat_secs = self
            .orchestrator_config
            .activation_lease_secs
            .saturating_div(3)
            .max(1);
        tokio::spawn(async move {
            let heartbeat = std::time::Duration::from_secs(heartbeat_secs);
            loop {
                tokio::time::sleep(heartbeat).await;
                let Some(orchestrator) = orchestrator.upgrade() else {
                    break;
                };
                if let Err(error) = orchestrator.renew_local_activation_leases().await {
                    tracing::error!(
                        event_code = "orchestrator.activation.lease_heartbeat_failed",
                        %error,
                        "Could not renew one or more locally-owned Activation leases; durable expiry recovery remains armed"
                    );
                }
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) async fn renew_local_activation_leases(
        &self,
    ) -> Result<(), DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Activation lease heartbeat requires a persistent SessionStore")?;
        let snapshot = self.activation_admission.snapshot();
        let activation_ids = snapshot
            .in_flight_activation_ids
            .into_iter()
            .chain(snapshot.suspended_activation_ids);
        for activation_id in activation_ids {
            if !self.activation_admission.is_in_flight(&activation_id) {
                continue;
            }
            let Some(current) = session_store.get_thread_activation(&activation_id).await? else {
                continue;
            };
            if current.status != ThreadActivationStatus::Running
                || current.claimed_by.as_deref() != Some(self.runtime_claimant_id.as_str())
            {
                continue;
            }
            let renewed_expires_at = Utc::now() + self.activation_lease_duration();
            match self
                .transition_thread_activation(
                    &current,
                    ThreadActivationStatus::Running,
                    current.claimed_by.clone(),
                    Some(renewed_expires_at),
                    current.context_snapshot_version,
                    &current.trigger_event_id,
                    "ActivationLeaseHeartbeat",
                )
                .await?
            {
                ThreadActivationMutation::Updated(renewed) => {
                    self.arm_activation_lease(&renewed).await?;
                    tracing::debug!(
                        activation_id = %renewed.id,
                        revision = renewed.revision,
                        lease_expires_at = %crate::local_time::format_utc_for_local(renewed_expires_at),
                        event_code = "orchestrator.activation.lease_renewed",
                        "Local Activation heartbeat renewed its durable lease"
                    );
                }
                ThreadActivationMutation::Conflict { current }
                    if current.status == ThreadActivationStatus::Running
                        && current.claimed_by.as_deref()
                            == Some(self.runtime_claimant_id.as_str()) =>
                {
                    self.arm_activation_lease(&current).await?;
                }
                ThreadActivationMutation::Conflict { .. } | ThreadActivationMutation::NotFound => {}
            }
        }
        Ok(())
    }

    /// Observe the durable Activation fence while this Runtime owns the
    /// process-local evaluation future. A peer Runtime cannot wake our local
    /// cancellation registry, so the persisted row is the cross-process
    /// cancellation channel.
    pub(in crate::orchestrator::orchestrator) async fn wait_for_durable_activation_revocation(
        &self,
        activation_id: &str,
    ) -> String {
        let Some(session_store) = self.context_engine.session_store() else {
            return std::future::pending::<String>().await;
        };
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            match durable_activation_revocation_reason(
                session_store.as_ref(),
                activation_id,
                &self.runtime_claimant_id,
            )
            .await
            {
                Ok(Some(reason)) => return reason,
                Ok(None) => {}
                Err(error) => {
                    // A transient read failure must not manufacture a
                    // cancellation. Lease expiry remains the crash fallback,
                    // and the next poll rechecks the authoritative row.
                    tracing::warn!(
                        activation_id,
                        error = %error,
                        event_code = "orchestrator.activation.durable_fence_read_failed",
                        "Could not read the durable Activation cancellation fence; retrying"
                    );
                }
            }
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn cancel_activation_lease(
        &self,
        activation_id: &str,
    ) -> Result<(), DynError> {
        self.timer_engine
            .cancel(&activation_lease_timer_id(activation_id))
            .await?;
        Ok(())
    }

    /// Route every physical Activation lifecycle mutation through the
    /// Scheduler Kernel. The Store fallback is intentionally limited to
    /// narrow unit fixtures which assemble an Orchestrator without a Kernel;
    /// production Runtime construction always injects one.
    // The transition command keeps every fenced lifecycle coordinate explicit at the Kernel edge.
    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn transition_thread_activation(
        &self,
        activation: &ThreadActivationRecord,
        status: ThreadActivationStatus,
        claimed_by: Option<String>,
        lease_expires_at: Option<chrono::DateTime<Utc>>,
        context_snapshot_version: Option<u64>,
        causation_id: &str,
        actor: &str,
    ) -> Result<ThreadActivationMutation, DynError> {
        if let Some(kernel) = self.scheduler_kernel.as_ref() {
            return match kernel
                .execute(
                    crate::controllers::DialogueController::transition_activation(
                        activation,
                        status,
                        claimed_by,
                        lease_expires_at,
                        context_snapshot_version,
                        causation_id,
                        actor,
                    ),
                )
                .await?
            {
                crate::scheduler::KernelResult::ActivationTransitioned(mutation) => Ok(mutation),
                _ => {
                    Err("Scheduler Kernel returned an invalid Activation-transition result".into())
                }
            };
        }
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Thread Activation requires a persistent SessionStore")?;
        session_store
            .update_thread_activation(
                &activation.id,
                activation.revision,
                status,
                claimed_by.as_deref(),
                lease_expires_at,
                context_snapshot_version,
            )
            .await
    }

    pub(in crate::orchestrator::orchestrator) async fn dispatch_activation_lease(
        self: Arc<Self>,
        timer: RuntimeTimerRecord,
    ) -> Result<TimerDisposition, DynError> {
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Activation lease requires a persistent SessionStore")?;
        let Some(current) = session_store.get_thread_activation(&timer.owner_id).await? else {
            return Ok(TimerDisposition::Complete);
        };
        if current.status != ThreadActivationStatus::Running {
            return Ok(TimerDisposition::Complete);
        }
        if current.revision != timer.generation {
            self.arm_activation_lease(&current).await?;
            return Ok(TimerDisposition::Complete);
        }
        if current.claimed_by.as_deref() == Some(self.runtime_claimant_id.as_str())
            && self.activation_admission.is_in_flight(&current.id)
        {
            // A live owner renews before expiry. The lease is a failure
            // detector, not a model/tool wall-clock timeout; keeping those
            // concepts separate lets another Runtime recover a crashed
            // request promptly without stealing healthy long-running work.
            let renewed_expires_at = Utc::now() + self.activation_lease_duration();
            match self
                .transition_thread_activation(
                    &current,
                    ThreadActivationStatus::Running,
                    current.claimed_by.clone(),
                    Some(renewed_expires_at),
                    current.context_snapshot_version,
                    &timer.id,
                    "ActivationLeaseTimer",
                )
                .await?
            {
                ThreadActivationMutation::Updated(renewed) => {
                    self.arm_activation_lease(&renewed).await?;
                    let renewed_expires_at_local =
                        crate::local_time::format_utc_for_local(renewed_expires_at);
                    tracing::debug!(
                        activation_id = %renewed.id,
                        revision = renewed.revision,
                        lease_expires_at = %renewed_expires_at_local,
                        event_code = "orchestrator.activation.lease_renewed",
                        "Local Activation is still running; heartbeat renewed its lease and recovery clock"
                    );
                    return Ok(TimerDisposition::Complete);
                }
                ThreadActivationMutation::Conflict { current }
                    if current.status == ThreadActivationStatus::Running =>
                {
                    self.arm_activation_lease(&current).await?;
                    return Ok(TimerDisposition::Complete);
                }
                ThreadActivationMutation::Conflict { .. } | ThreadActivationMutation::NotFound => {
                    return Ok(TimerDisposition::Complete);
                }
            }
        }
        if let Some(expires_at) = current.lease_expires_at {
            if expires_at > Utc::now() {
                return Ok(TimerDisposition::Reschedule {
                    due_at: expires_at,
                    reason: Some("Thread Activation lease has not expired".to_string()),
                });
            }
        }
        let Some(thread) = session_store
            .get_thread_by_root(&current.root_turn_id)
            .await?
        else {
            return Err(format!(
                "Activation '{}' belongs to root Thread '{}', which does not exist",
                current.id, current.root_turn_id
            )
            .into());
        };
        if thread.lifecycle.is_terminal() || thread.generation != current.generation {
            // A restarted/cancelled logical Thread fences every physical
            // Evaluation from an older generation.  Never resurrect it merely
            // because its process-local lease expired.
            match self
                .transition_thread_activation(
                    &current,
                    ThreadActivationStatus::Cancelled,
                    None,
                    None,
                    current.context_snapshot_version,
                    &timer.id,
                    "ActivationLeaseTimer",
                )
                .await?
            {
                ThreadActivationMutation::Updated(cancelled) => {
                    self.activation_admission.forget(&cancelled.id);
                    tracing::info!(
                        activation_id = %cancelled.id,
                        activation_generation = cancelled.generation,
                        thread_id = %thread.id,
                        thread_generation = thread.generation,
                        thread_lifecycle = thread.lifecycle.as_str(),
                        event_code = "orchestrator.activation.stale_generation_cancelled",
                        "Cancelled an Activation fenced out by its logical Thread generation"
                    );
                }
                ThreadActivationMutation::Conflict { .. } | ThreadActivationMutation::NotFound => {}
            }
            return Ok(TimerDisposition::Complete);
        }
        let Some(trigger) = self
            .store
            .query(QueryFilter {
                event_id: Some(current.trigger_event_id.clone()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == current.trigger_event_id)
        else {
            return Err(format!(
                "Activation '{}' references Trigger Event '{}', which does not exist",
                current.id, current.trigger_event_id
            )
            .into());
        };
        let mut trigger = trigger;
        trigger
            .payload
            .insert("runtime_force_evaluation".to_string(), json!(true));
        trigger.payload.insert(
            "runtime_recovery_activation_id".to_string(),
            json!(&current.id),
        );
        // Validate the route while a failed timer can still retry this
        // Running revision. Once queued, the same timer is a no-op.
        let child = plan_children::recovery_uses_child_handoff(&current, &thread)?;
        // The timer is the live-process crash detector.  Replaying the Event
        // alone is insufficient: claim_thread_signal_batch intentionally
        // reuses the existing running row, so no evaluator can acquire it.
        // First CAS it back to queued, then restore the same durable row into
        // admission and redispatch the immutable Trigger Event.
        match self
            .transition_thread_activation(
                &current,
                ThreadActivationStatus::Queued,
                None,
                None,
                None,
                &timer.id,
                "ActivationLeaseRecovery",
            )
            .await?
        {
            ThreadActivationMutation::Updated(queued) => {
                self.activation_admission.forget(&queued.id);
                match self
                    .activation_admission
                    .restore_queued(activation_admission_key(&queued, &trigger))?
                {
                    RestoreQueuedOutcome::Restored => {
                        tracing::warn!(
                            activation_id = %queued.id,
                            thread_id = %thread.id,
                            generation = queued.generation,
                            event_code = "orchestrator.activation.expired_lease_reclaimed",
                            "Reclaimed a zombie Activation with an expired lease at runtime"
                        );
                        dispatch_persisted_tool_handoff(self.bus.as_ref(), trigger, child).await?;
                    }
                    RestoreQueuedOutcome::AlreadyTracked
                    | RestoreQueuedOutcome::DeferredWindowFull => {
                        // The durable queued row remains recoverable.  The
                        // admission refill loop dispatches it once capacity is
                        // available; do not fabricate a failure.
                    }
                }
            }
            ThreadActivationMutation::Conflict { current }
                if current.status == ThreadActivationStatus::Running =>
            {
                self.arm_activation_lease(&current).await?;
            }
            ThreadActivationMutation::Conflict { .. } | ThreadActivationMutation::NotFound => {}
        }
        Ok(TimerDisposition::Complete)
    }

    pub(in crate::orchestrator::orchestrator) fn activation_lease_duration(
        &self,
    ) -> chrono::Duration {
        let lease_seconds = self.orchestrator_config.activation_lease_secs.max(1);
        chrono::Duration::seconds(i64::try_from(lease_seconds).unwrap_or(i64::MAX))
    }

    pub fn objective_evaluations(&self) -> Arc<ObjectiveEvaluationRegistry> {
        Arc::clone(&self.objective_evaluations)
    }

    pub async fn start(self: Arc<Self>) -> Result<(), DynError> {
        let store = Arc::clone(&self.store);
        let event_writer = DurableEventWriter::spawn(
            store,
            &self.orchestrator_config.event_writer,
            Arc::clone(&self.event_writer_metrics),
        );
        self.bus.subscribe_durable_writer(
            "*".to_string(),
            Arc::new(move |event| {
                let event_writer = event_writer.clone();
                Box::pin(async move { event_writer.append(EventAppend { event }).await })
            }),
        );

        // Scheduler mutations are already represented by durable causal
        // Events. Use them as an invalidation signal instead of polling every
        // Context's lifetime every two seconds. This listener is deliberately
        // process-local and writes no business state.
        let dirty_contexts = Arc::clone(&self.supervision_audit_dirty_contexts);
        let plan_reconcile_wakeup = Arc::clone(&self.plan_reconcile_wakeup);
        let admission_wakeup = self.activation_admission.clone();
        let action_group_reconcile_dirty = Arc::clone(&self.action_group_reconcile_dirty);
        let action_group_reconcile_wakeup = Arc::clone(&self.action_group_reconcile_wakeup);
        self.bus.subscribe(
            "*".to_string(),
            Arc::new(move |event| {
                let dirty_contexts = Arc::clone(&dirty_contexts);
                let plan_reconcile_wakeup = Arc::clone(&plan_reconcile_wakeup);
                let admission_wakeup = admission_wakeup.clone();
                let action_group_reconcile_dirty = Arc::clone(&action_group_reconcile_dirty);
                let action_group_reconcile_wakeup = Arc::clone(&action_group_reconcile_wakeup);
                Box::pin(async move {
                    if scheduler_audit_event(&event) {
                        plan_reconcile_wakeup.notify_one();
                        admission_wakeup.notify_durable_queue_change();
                        if let Some(context_id) = event
                            .payload
                            .get("context_id")
                            .and_then(serde_json::Value::as_str)
                        {
                            dirty_contexts.insert(context_id.to_string(), ());
                        }
                    }
                    if let Some(group_id) = action_group_reconcile_id(&event) {
                        action_group_reconcile_dirty.insert(group_id.to_string(), ());
                        action_group_reconcile_wakeup.notify_one();
                    }
                    Ok(())
                })
            }),
        );

        let orchestrator = Arc::clone(&self);
        self.bus.subscribe_runtime_handler(
            "chat/delegate".to_string(),
            Arc::new(move |event| {
                let orchestrator = Arc::clone(&orchestrator);
                Box::pin(async move { orchestrator.handle_delegate_event(event).await })
            }),
        );

        // An Execution Thread's result is authoritative before any Session
        // Delivery aggregation. Delegations must settle from this original
        // result, not from the later (possibly mixed) delivery reply.
        for topic in ["chat/*", "runtime/thread_result"] {
            let orchestrator = Arc::clone(&self);
            self.bus.subscribe_runtime_handler(
                topic.to_string(),
                Arc::new(move |event| {
                    let orchestrator = Arc::clone(&orchestrator);
                    Box::pin(async move { orchestrator.handle_chat_event(event).await })
                }),
            );
        }
        // Background work whose owning Thread is already terminal escalates
        // to the Session as a fresh Runtime Wake DialogueTurn. Its topic is
        // intentionally outside `chat/*`, but it uses the same durable Signal
        // and Activation router. Without this explicit subscription the
        // atomically committed Signal remains pending forever, including
        // across startup and runtime reconciliation redispatches.
        let orchestrator = Arc::clone(&self);
        self.bus.subscribe_runtime_handler(
            "runtime/background_wake".to_string(),
            Arc::new(move |event| {
                let orchestrator = Arc::clone(&orchestrator);
                Box::pin(async move { orchestrator.handle_chat_event(event).await })
            }),
        );
        let orchestrator = Arc::clone(&self);
        self.bus.subscribe_runtime_handler(
            "runtime/action_group_settled".to_string(),
            Arc::new(move |event| {
                let orchestrator = Arc::clone(&orchestrator);
                Box::pin(async move { orchestrator.handle_chat_event(event).await })
            }),
        );
        if self.plan_store.is_some() {
            let orchestrator = Arc::clone(&self);
            self.bus.subscribe_runtime_handler(
                "runtime/resource_available".to_string(),
                Arc::new(move |event| {
                    let orchestrator = Arc::clone(&orchestrator);
                    Box::pin(async move {
                        if orchestrator.provider_delivery_retries.enqueue(event) {
                            orchestrator.provider_delivery_wakeup.notify_one();
                        }
                        Ok(())
                    })
                }),
            );
            let orchestrator = Arc::clone(&self);
            self.bus.subscribe_runtime_handler(
                "runtime/provider_recovered".to_string(),
                Arc::new(move |event| {
                    let orchestrator = Arc::clone(&orchestrator);
                    Box::pin(async move { orchestrator.handle_chat_event(event).await })
                }),
            );
        }

        // Reconcile authoritative scheduler state before redispatching any
        // model Activation. Event dispatch starts concurrent handler futures;
        // running it first lets those futures contend with startup repairs for
        // the same SQLite writer and can make an otherwise healthy restart
        // fail with SQLITE_BUSY.
        self.reconcile_revoked_objective_approval_waits().await?;
        self.rebuild_activation_admission_queue().await?;
        self.audit_active_supervision_invariants().await?;
        self.recover_provider_waits().await?;
        self.reconcile_durable_plans().await?;
        self.recover_delegations().await?;
        self.reconcile_orphaned_threads().await?;
        self.reconcile_orphaned_execution_jobs().await?;
        self.recover_pending_delivery_flushes().await?;
        self.recover_action_groups().await?;
        self.recover_pending_thread_signals().await?;
        // Activation redispatch is deliberately last: after this point model
        // and tool continuations may write concurrently with the caller.
        self.recover_thread_activations().await?;
        self.refill_activation_admission_queue().await?;
        self.start_activation_lease_heartbeats();
        self.start_activation_admission_refill();
        self.start_plan_reconciler();
        self.start_pending_signal_reconciler();
        self.start_action_group_reconciler();
        self.start_provider_delivery_reconciler();
        self.start_supervision_invariant_auditor();
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) fn start_activation_admission_refill(
        self: &Arc<Self>,
    ) {
        let orchestrator = Arc::downgrade(self);
        let admission = self.activation_admission.clone();
        tokio::spawn(async move {
            loop {
                if orchestrator.upgrade().is_none() {
                    break;
                }
                // Never retain the Orchestrator Arc while sleeping on a
                // process-local notification. Otherwise this maintenance task
                // keeps the whole Runtime alive after every external owner has
                // gone away.
                let changed = tokio::select! {
                    _ = admission.wait_for_change() => true,
                    // This is only a lifecycle check; durable admission is
                    // still notification-driven and never polls SQLite.
                    _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => false,
                };
                if !changed {
                    continue;
                }
                // Collapse a burst of permit/queue changes into one durable
                // scan without turning admission into a polling loop.
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                let Some(current) = orchestrator.upgrade() else {
                    break;
                };
                if let Err(error) = current.refill_activation_admission_queue().await {
                    tracing::error!(event_code = "orchestrator.activation_admission.rescan_failed", %error, "Persistent Activation admission queue rescan failed; retaining queued state until the next wakeup");
                }
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) fn start_plan_reconciler(self: &Arc<Self>) {
        if self.plan_store.is_none() {
            return;
        }
        let orchestrator = Arc::downgrade(self);
        let wakeup = Arc::clone(&self.plan_reconcile_wakeup);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wakeup.notified() => {}
                    _ = tokio::time::sleep(PLAN_RECONCILE_FALLBACK_INTERVAL) => {}
                }
                let Some(orchestrator) = orchestrator.upgrade() else {
                    break;
                };
                if let Err(error) = orchestrator.reconcile_durable_plans().await {
                    tracing::error!(
                        %error,
                        event_code = "orchestrator.plan_execution.recovery_cycle_failed",
                        "PlanExecution recovery cycle failed; retaining persistent state for the next retry"
                    );
                }
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) fn start_pending_signal_reconciler(self: &Arc<Self>) {
        let orchestrator = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(current) = orchestrator.upgrade() else {
                    break;
                };
                let Some(session_store) = current.context_engine.session_store() else {
                    drop(current);
                    tokio::time::sleep(PENDING_SIGNAL_RECONCILE_INTERVAL).await;
                    continue;
                };
                // Do not retain the Orchestrator while waiting. The Store
                // notification is only a latency hint; the bounded indexed
                // query below remains the durable recovery authority.
                drop(current);
                session_store
                    .wait_for_thread_signal_change(PENDING_SIGNAL_RECONCILE_INTERVAL)
                    .await;
                let Some(orchestrator) = orchestrator.upgrade() else {
                    break;
                };
                match orchestrator.reconcile_runnable_pending_thread_signals().await {
                    Ok(0) => {}
                    Ok(redispatched) => tracing::warn!(
                        redispatched,
                        event_code = "orchestrator.thread_signal.runtime_redispatched",
                        "Redispatched runnable durable Thread Signals after their prior in-process delivery failed; Activation materialization proceeds asynchronously"
                    ),
                    Err(error) => tracing::error!(
                        %error,
                        event_code = "orchestrator.thread_signal.runtime_recovery_failed",
                        "Runnable Thread Signal recovery failed; retaining durable mailbox work for the next bounded retry"
                    ),
                }
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) fn start_action_group_reconciler(self: &Arc<Self>) {
        if self.action_groups.is_none() {
            return;
        }
        let orchestrator = Arc::downgrade(self);
        let wakeup = Arc::clone(&self.action_group_reconcile_wakeup);
        tokio::spawn(async move {
            let mut continue_full_scan = false;
            loop {
                let full_reconcile = if continue_full_scan {
                    // One recovery operation remains bounded, but a large
                    // durable backlog must not take 30 seconds per page.
                    // Yield between pages so normal Runtime work stays fair.
                    tokio::task::yield_now().await;
                    true
                } else {
                    tokio::select! {
                        _ = wakeup.notified() => false,
                        _ = tokio::time::sleep(ACTION_GROUP_RECONCILE_INTERVAL) => true,
                    }
                };
                let Some(orchestrator) = orchestrator.upgrade() else {
                    break;
                };
                let result = if full_reconcile {
                    orchestrator.recover_action_groups().await
                } else {
                    orchestrator.recover_dirty_action_groups().await
                };
                let reconcile_succeeded = result.is_ok();
                match result {
                    Ok(0) => {}
                    Ok(committed) => tracing::warn!(
                        committed_members = committed,
                        event_code = "orchestrator.action_group.runtime_recovered",
                        "Recovered Action Group members from immutable result Events without requiring a Runtime restart"
                    ),
                    Err(error) => tracing::error!(
                        %error,
                        event_code = "orchestrator.action_group.runtime_recovery_failed",
                        "Action Group convergence failed; durable result Events will be retried"
                    ),
                }
                continue_full_scan = reconcile_succeeded
                    && full_reconcile
                    && orchestrator
                        .action_group_reconcile_cursor
                        .lock()
                        .await
                        .is_some();
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) fn start_provider_delivery_reconciler(
        self: &Arc<Self>,
    ) {
        if self.plan_store.is_none() {
            return;
        }
        let orchestrator = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut retry_round = 0_u32;
            loop {
                let Some(current) = orchestrator.upgrade() else {
                    break;
                };
                let delay = if current.provider_delivery_retries.is_empty() {
                    PROVIDER_DELIVERY_IDLE_INTERVAL
                } else {
                    provider_delivery_retry_delay(retry_round)
                };
                let wakeup = Arc::clone(&current.provider_delivery_wakeup);
                drop(current);
                tokio::select! {
                    _ = wakeup.notified() => {}
                    _ = tokio::time::sleep(delay) => {}
                }
                let Some(current) = orchestrator.upgrade() else {
                    break;
                };
                let mut failed = false;
                for event in current
                    .provider_delivery_retries
                    .take_batch(PROVIDER_DELIVERY_BATCH)
                {
                    match current
                        .handle_thread_resource_available(event.clone())
                        .await
                    {
                        Ok(()) => current.provider_delivery_retries.acknowledge(&event.id),
                        Err(error) => {
                            failed = true;
                            tracing::warn!(
                                event_id = %event.id,
                                %error,
                                event_code = "orchestrator.provider_recovery.delivery_retry_deferred",
                                "Provider recovery Event delivery failed; retaining it for fair retry"
                            );
                            current.provider_delivery_retries.retry(event);
                        }
                    }
                }
                if current.provider_delivery_retries.is_empty() {
                    retry_round = 0;
                } else if failed {
                    retry_round = retry_round.saturating_add(1);
                } else {
                    // More than one bounded batch was ready. Continue at the
                    // base cadence rather than treating backlog as failure.
                    retry_round = 0;
                }
            }
        });
    }

    pub(in crate::orchestrator::orchestrator) fn start_supervision_invariant_auditor(
        self: &Arc<Self>,
    ) {
        let orchestrator = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut previous_violations = HashMap::<String, SupervisionAuditReport>::new();
            let mut previous_errors = HashMap::<String, String>::new();
            loop {
                tokio::time::sleep(SUPERVISION_RECONCILE_INTERVAL).await;
                let Some(orchestrator) = orchestrator.upgrade() else {
                    break;
                };
                let context_ids = orchestrator
                    .supervision_audit_dirty_contexts
                    .iter()
                    .map(|entry| entry.key().clone())
                    .collect::<Vec<_>>();
                for context_id in context_ids {
                    // Remove before the read. A mutation arriving during the
                    // audit inserts a fresh marker and therefore cannot be
                    // lost behind this cycle.
                    if orchestrator
                        .supervision_audit_dirty_contexts
                        .remove(&context_id)
                        .is_none()
                    {
                        continue;
                    }
                    match orchestrator
                        .audit_supervision_context(&context_id, false)
                        .await
                    {
                        Ok(violations) => {
                            if previous_errors.remove(&context_id).is_some() {
                                tracing::info!(
                                    context_id = %context_id,
                                    event_code = "orchestrator.thread_supervision.audit_recovered",
                                    "Thread Supervision invariant audit recovered"
                                );
                            }
                            let previous = previous_violations
                                .get(&context_id)
                                .cloned()
                                .unwrap_or_default();
                            if violations != previous {
                                if violations.is_empty() {
                                    if !previous.is_empty() {
                                        tracing::info!(
                                            context_id = %context_id,
                                            previous_invariant_violations = previous.len(),
                                            event_code =
                                                "orchestrator.thread_supervision.invariants_restored",
                                            "Thread Supervision invariants restored"
                                        );
                                    }
                                } else {
                                    tracing::warn!(
                                        context_id = %context_id,
                                        invariant_violations = violations.len(),
                                        previous_invariant_violations = previous.len(),
                                        event_code = "orchestrator.thread_supervision.invariant_violation_detected",
                                        "Thread Supervision detected invariant violations"
                                    );
                                }
                                if violations.is_empty() {
                                    previous_violations.remove(&context_id);
                                } else {
                                    previous_violations.insert(context_id.clone(), violations);
                                }
                            }
                        }
                        Err(error) => {
                            let error = error.to_string();
                            if previous_errors.get(&context_id) != Some(&error) {
                                tracing::error!(
                                    context_id = %context_id,
                                    %error,
                                    event_code = "orchestrator.thread_supervision.audit_failed",
                                    "Thread Supervision invariant audit failed; business facts remain unchanged until the next audit"
                                );
                                previous_errors.insert(context_id.clone(), error);
                            }
                            // A transient Store failure must not clear the causal
                            // invalidation; retry this Context next cycle.
                            orchestrator
                                .supervision_audit_dirty_contexts
                                .insert(context_id, ());
                        }
                    }
                }
            }
        });
    }

    /// Startup checks every live authority row, not every historical row.
    /// Terminal history is immutable after its Kernel transaction. A deep
    /// historical verification can advance a resumable offline checkpoint,
    /// but it must never block Runtime startup or make restart O(lifetime).
    pub(in crate::orchestrator::orchestrator) async fn audit_active_supervision_invariants(
        &self,
    ) -> Result<SupervisionAuditReport, DynError> {
        let Some(store) = self.plan_store.as_ref() else {
            return Ok(Default::default());
        };
        let mut pages = crate::memory::recovery::ContextRecoveryPages::default();
        let mut result = SupervisionAuditReport::default();
        while let Some(contexts) = pages.next(store.as_ref()).await? {
            for context in contexts {
                let report = self
                    .audit_supervision_context_paged(&context.id, false)
                    .await?;
                result.total += report.total;
                let remaining = 200usize.saturating_sub(result.violations.len());
                result
                    .violations
                    .extend(report.violations.into_iter().take(remaining));
                tokio::task::yield_now().await;
            }
        }
        Ok(result)
    }
    pub(in crate::orchestrator::orchestrator) async fn audit_supervision_context(
        &self,
        context_id: &str,
        include_terminal: bool,
    ) -> Result<SupervisionAuditReport, DynError> {
        self.audit_supervision_context_paged(context_id, include_terminal)
            .await
    }
}

#[cfg(test)]
mod probe_retry_after_tests {
    use super::*;
    use crate::config::{AppConfig, ModelProtocol, ProviderConfig};
    use crate::memory::sqlite::SqliteStore;
    use crate::provider::routing::RoutedClient;
    use crate::test_sqlite::TempSqliteDb;
    use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
    use serde_json::Value;

    async fn elapse(seconds: u64) {
        // Keep socket and database I/O on the real clock; leap only the
        // sleep between probes, after the spawned monitor has been polled.
        tokio::task::yield_now().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(seconds)).await;
        tokio::time::resume();
    }

    enum Case {
        Application,
        Coalesced,
        Probe,
        Sibling,
    }

    async fn exercise_probe_deadline(case: Case) {
        let first_delay = match case {
            Case::Application | Case::Coalesced => "3600",
            Case::Probe | Case::Sibling => "90",
        };
        let (requests, mut observed) = mpsc::unbounded_channel();
        let sequence = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/chat/completions",
            post(move |Json(body): Json<Value>| {
                let requests = requests.clone();
                let sequence = sequence.clone();
                async move {
                    let index = sequence.fetch_add(1, Ordering::SeqCst);
                    requests.send(body).unwrap();
                    if index < 4 {
                        let delay = if index == 0 { first_delay } else { "3600" };
                        (
                            StatusCode::TOO_MANY_REQUESTS,
                            [("Retry-After", delay)],
                            Json(json!({"error":{"message":"rate limited"}})),
                        )
                            .into_response()
                    } else {
                        Json(json!({"choices":[{"message":{"content":"ok"}}]})).into_response()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = AppConfig::default();
        config.llm.provider = Some("fixture".into());
        config.llm.model = "bound-model".into();
        config.llm.max_retries = 1;
        config.providers.insert(
            "fixture".into(),
            ProviderConfig {
                protocol: ModelProtocol::OpenaiChat,
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                ..Default::default()
            },
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let tmp = TempSqliteDb::new().unwrap();
        let store = Arc::new(
            SqliteStore::new(tmp.path().to_str().unwrap())
                .await
                .unwrap(),
        );
        let client = Arc::new(RoutedClient::new(&config, "bound-model".into()).unwrap());
        client.attach_provider_account_state_store(store.clone());
        let policy = OrchestratorConfig::default();
        let runtime = Orchestrator::new_test_with_context_engine(
            Arc::new(InMemoryEventBus::new()),
            store.clone(),
            None,
            store.clone(),
            client.clone(),
            Arc::new(Registry::new()),
            policy.clone(),
            Arc::new(ContextEngine::new(store.clone(), policy)),
            Arc::new(TimerEngine::new(store)),
            None,
        )
        .unwrap();
        let request = ModelRequestContext {
            context_id: "probe-context".into(),
            session_id: "probe-session".into(),
            attempt_id: "probe-attempt".into(),
            objective_id: None,
            required_capabilities: vec![],
        };
        let binding = client.bind_model_attempt(&request).await.unwrap();
        assert_eq!(binding.auth_account_id, "fixture-anonymous");
        let resource = client.provider_resource_key_for_binding(&binding);
        let (tx, _rx) = mpsc::unbounded_channel();
        let err = client
            .create_completion_bound_stream(&binding, vec![], vec![], None, tx)
            .await
            .unwrap_err();
        let failure = err.downcast_ref::<ModelFailure>().unwrap();
        assert_eq!(failure.kind, ModelFailureKind::RateLimited);
        assert_eq!(failure.retry_after_secs, Some(first_delay.parse().unwrap()));
        assert_eq!(observed.try_recv().unwrap()["stream"], true);
        if matches!(case, Case::Coalesced) {
            runtime
                .record_provider_failure(
                    "other",
                    &resource,
                    Some(binding.clone()),
                    &ModelFailure::new(ModelFailureKind::ServerUnavailable, "earlier failure"),
                )
                .await;
        }
        runtime
            .record_provider_failure("probe-context", &resource, Some(binding.clone()), failure)
            .await;
        if matches!(case, Case::Sibling) {
            let mut sibling = binding.clone();
            sibling.auth_account_id = "different-account".into();
            runtime
                .record_provider_failure(
                    "other",
                    &resource,
                    Some(sibling),
                    &ModelFailure::new(ModelFailureKind::RateLimited, "sibling throttle")
                        .with_retry_after(Some(3600)),
                )
                .await;
        }
        let circuit = runtime
            .provider_circuits
            .get(&resource)
            .unwrap()
            .value()
            .clone();
        for (index, delay) in [first_delay, "3600", "3600", "3600"]
            .into_iter()
            .enumerate()
        {
            if delay == "3600" {
                for seconds in [301, 3296] {
                    elapse(seconds).await;
                    let early =
                        tokio::time::timeout(Duration::from_millis(100), observed.recv()).await;
                    assert!(
                        early.is_err(),
                        "HTTP probe arrived before Retry-After: {early:?}"
                    );
                }
            }
            elapse(if delay == "3600" { 4 } else { 91 }).await;
            let probe = tokio::time::timeout(Duration::from_secs(2), observed.recv())
                .await
                .expect("probe missing after cooldown")
                .unwrap();
            assert_eq!(probe["model"], "bound-model");
            assert_ne!(probe["stream"], true);
            assert_eq!(probe["max_completion_tokens"], 64);
            // Wait for the HTTP response to be consumed before leaping again.
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    {
                        let state = circuit.lock().unwrap();
                        if state.health_probe_account.is_none()
                            || state.retry_at > tokio::time::Instant::now()
                        {
                            assert_eq!(state.phase == ProviderCircuitPhase::Open, index == 2);
                            assert_eq!(state.health_probe_account.is_some(), index < 3);
                            break;
                        }
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
        server.abort();
    }

    #[tokio::test]
    async fn bound_probe_respects_application_retry_after() {
        exercise_probe_deadline(Case::Application).await;
    }

    #[tokio::test]
    async fn bound_probe_respects_coalesced_retry_after() {
        exercise_probe_deadline(Case::Coalesced).await;
    }

    #[tokio::test]
    async fn bound_probe_respects_its_own_retry_after() {
        exercise_probe_deadline(Case::Probe).await;
    }

    #[tokio::test]
    async fn bound_probe_does_not_inherit_another_accounts_retry_after() {
        exercise_probe_deadline(Case::Sibling).await;
    }

    #[tokio::test]
    async fn bound_probe_delay_does_not_overflow_or_spin() {
        let floor = tokio::time::Instant::now() + Duration::from_secs(1);
        assert!(provider_probe_deadline(0) >= floor);
        assert!(provider_probe_deadline(u64::MAX) > floor);
    }
}
