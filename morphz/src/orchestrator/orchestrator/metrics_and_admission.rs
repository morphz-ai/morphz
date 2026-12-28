use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct DelegationReturnRoute {
    pub(in crate::orchestrator::orchestrator) thread_id: String,
    pub(in crate::orchestrator::orchestrator) activation_id: String,
    pub(in crate::orchestrator::orchestrator) root_turn_id: String,
}

impl DelegationReturnRoute {
    pub(in crate::orchestrator::orchestrator) fn apply(
        &self,
        payload: &mut serde_json::Map<String, serde_json::Value>,
    ) {
        payload.insert("thread_id".to_string(), json!(&self.thread_id));
        payload.insert("activation_id".to_string(), json!(&self.activation_id));
        payload.insert(
            "parent_activation_id".to_string(),
            json!(&self.activation_id),
        );
        payload.insert("root_turn_id".to_string(), json!(&self.root_turn_id));
    }
}

pub(in crate::orchestrator::orchestrator) fn attached_delegation_return_route(
    request: &Event,
) -> Result<Option<DelegationReturnRoute>, DynError> {
    if request.payload.get("mode").and_then(|value| value.as_str()) != Some("attached") {
        return Ok(None);
    }
    let required = |key: &str| {
        request
            .payload
            .get(key)
            .and_then(|value| value.as_str())
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| -> DynError {
                format!(
                    "Attached Delegation request '{}' is missing its durable {key} return route",
                    request.id
                )
                .into()
            })
    };
    Ok(Some(DelegationReturnRoute {
        thread_id: required("thread_id")?,
        activation_id: required("activation_id")?,
        root_turn_id: required("root_turn_id")?,
    }))
}

pub(in crate::orchestrator::orchestrator) async fn dispatch_persisted_tool_handoff(
    bus: &InMemoryEventBus,
    event: Event,
    internal_child_handoff: bool,
) -> Result<(), DynError> {
    if internal_child_handoff {
        bus.dispatch_persisted_child_handoff(event).await
    } else {
        bus.dispatch_persisted(event).await
    }
}

pub(in crate::orchestrator::orchestrator) const DELIVERY_KIND_TURN_REPLY: &str = "turn_reply";
pub(in crate::orchestrator::orchestrator) const DELIVERY_KIND_THREAD_DELIVERY: &str =
    "thread_delivery";

pub(in crate::orchestrator::orchestrator) struct ActivationAdmissionSlotState {
    pub(in crate::orchestrator::orchestrator) permit: Option<ActivationAdmissionPermit>,
    pub(in crate::orchestrator::orchestrator) suspended: Option<SuspendedActivationAdmission>,
    pub(in crate::orchestrator::orchestrator) waiting_plans: usize,
}

pub(in crate::orchestrator::orchestrator) struct ActivationAdmissionSlot {
    pub(in crate::orchestrator::orchestrator) state: Mutex<ActivationAdmissionSlotState>,
}

impl ActivationAdmissionSlot {
    pub(in crate::orchestrator::orchestrator) fn new(permit: ActivationAdmissionPermit) -> Self {
        Self {
            state: Mutex::new(ActivationAdmissionSlotState {
                permit: Some(permit),
                suspended: None,
                waiting_plans: 0,
            }),
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn suspend_for_plan(
        &self,
    ) -> Result<(), DynError> {
        let mut state = self.state.lock().await;
        if state.waiting_plans == 0 {
            let permit = state.permit.take().ok_or(
                "Plan is missing its Activation admission permit while waiting for a child task",
            )?;
            state.suspended = Some(permit.suspend());
        }
        state.waiting_plans = state.waiting_plans.saturating_add(1);
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn release_plan_wait(
        &self,
    ) -> Result<(), DynError> {
        let mut state = self.state.lock().await;
        if state.waiting_plans == 0 {
            return Ok(());
        }
        state.waiting_plans -= 1;
        if state.waiting_plans == 0 {
            let suspended = state.suspended.take().ok_or(
                "Plan is missing suspended admission while resuming the parent Activation",
            )?;
            state.permit = Some(suspended.resume().await?);
        }
        Ok(())
    }
}

pub(in crate::orchestrator::orchestrator) struct PlanAdmissionSuspension {
    pub(in crate::orchestrator::orchestrator) slot: Arc<ActivationAdmissionSlot>,
    pub(in crate::orchestrator::orchestrator) released: bool,
}

impl PlanAdmissionSuspension {
    pub(in crate::orchestrator::orchestrator) async fn release(mut self) -> Result<(), DynError> {
        self.released = true;
        let slot = Arc::clone(&self.slot);
        tokio::spawn(async move { slot.release_plan_wait().await })
            .await
            .map_err(|error| {
                format!("Plan admission resume task terminated unexpectedly: {error}")
            })??;
        Ok(())
    }
}

impl Drop for PlanAdmissionSuspension {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        let slot = Arc::clone(&self.slot);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                if let Err(error) = slot.release_plan_wait().await {
                    tracing::error!(
                        %error,
                        event_code = "orchestrator.plan.admission_resume_failed",
                        "Cancelled Plan waiter could not restore parent Activation admission"
                    );
                }
            });
        }
    }
}

pub(in crate::orchestrator::orchestrator) struct DurableEventWriteRequest {
    pub(in crate::orchestrator::orchestrator) entry: EventAppend,
    pub(in crate::orchestrator::orchestrator) committed: oneshot::Sender<Result<(), String>>,
}

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct DurableEventWriterMetrics {
    pub(in crate::orchestrator::orchestrator) queue_depth: AtomicUsize,
    pub(in crate::orchestrator::orchestrator) committed_events: AtomicU64,
    pub(in crate::orchestrator::orchestrator) committed_batches: AtomicU64,
    pub(in crate::orchestrator::orchestrator) failed_batches: AtomicU64,
    pub(in crate::orchestrator::orchestrator) contention_retries: AtomicU64,
    pub(in crate::orchestrator::orchestrator) largest_batch: AtomicUsize,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct PromptPressureMeasurement {
    pub(in crate::orchestrator::orchestrator) count: PromptTokenCount,
    pub(in crate::orchestrator::orchestrator) context_version: u64,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct DurablePromptUsageAnchor {
    pub(super) history_page: Option<UserTextPage>,
    pub(in crate::orchestrator::orchestrator) calibration_shape: Option<u64>,
    pub(in crate::orchestrator::orchestrator) actual_input_tokens: usize,
    /// Last measured increase within one calibration shape. In-memory only.
    pub(super) growth: usize,
    /// Last actual input minus the prediction made for that same request,
    /// after calibration. Used only as an uncertainty allowance for warnings.
    pub(super) prediction_shortfall: usize,
    pub(in crate::orchestrator::orchestrator) local_base_estimate_tokens: usize,
    pub(in crate::orchestrator::orchestrator) counter_source: String,
    pub(in crate::orchestrator::orchestrator) attempt_id: String,
}

/// One preceding measurement can be a different thread's text-only view.
/// Keep a two-request window, not an unbounded map keyed by media shapes.
/// A run of new shapes expires old samples even if a shape never recurs.
#[derive(Debug, Default)]
pub(super) struct RecentPromptUsage {
    last: Option<DurablePromptUsageAnchor>,
    previous: Option<DurablePromptUsageAnchor>,
}

impl RecentPromptUsage {
    pub(super) fn matching(&self, shape: Option<u64>) -> Option<&DurablePromptUsageAnchor> {
        self.last
            .as_ref()
            .filter(|a| a.calibration_shape == shape)
            .or_else(|| {
                // Unknown shapes are never portable across another request.
                self.previous
                    .as_ref()
                    .filter(|a| shape.is_some() && a.calibration_shape == shape)
            })
    }

    pub(super) fn record(&mut self, mut next: DurablePromptUsageAnchor) {
        if let Some(prior) = self.matching(next.calibration_shape) {
            next.growth = next
                .actual_input_tokens
                .saturating_sub(prior.actual_input_tokens);
        }
        self.previous = self.last.replace(next);
    }
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct RuntimeFailureIncident {
    pub(in crate::orchestrator::orchestrator) id: String,
    pub(in crate::orchestrator::orchestrator) last_seen: Instant,
    pub(in crate::orchestrator::orchestrator) occurrences: u64,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct RuntimeFailureObservation {
    pub(in crate::orchestrator::orchestrator) id: String,
    pub(in crate::orchestrator::orchestrator) occurrence: u64,
    pub(in crate::orchestrator::orchestrator) should_notify_user: bool,
}

pub(in crate::orchestrator::orchestrator) const RUNTIME_FAILURE_INCIDENT_WINDOW: Duration =
    Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct DurableEventWriterMetricsSnapshot {
    pub queue_depth: usize,
    pub committed_events: u64,
    pub committed_batches: u64,
    pub failed_batches: u64,
    pub contention_retries: u64,
    pub largest_batch: usize,
}

#[derive(Default)]
pub(in crate::orchestrator::orchestrator) struct ModelProviderMetrics {
    pub(in crate::orchestrator::orchestrator) queued: AtomicUsize,
    pub(in crate::orchestrator::orchestrator) in_flight: AtomicUsize,
    pub(in crate::orchestrator::orchestrator) acquired_total: AtomicU64,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct ModelProviderMetricsSnapshot {
    pub max_in_flight: usize,
    pub queued: usize,
    pub in_flight: usize,
    pub acquired_total: u64,
}

impl ModelProviderMetrics {
    pub(in crate::orchestrator::orchestrator) fn snapshot(
        &self,
        max_in_flight: usize,
    ) -> ModelProviderMetricsSnapshot {
        ModelProviderMetricsSnapshot {
            max_in_flight,
            queued: self.queued.load(Ordering::Relaxed),
            in_flight: self.in_flight.load(Ordering::Relaxed),
            acquired_total: self.acquired_total.load(Ordering::Relaxed),
        }
    }
}

pub(in crate::orchestrator::orchestrator) struct ModelProviderPermit {
    pub(in crate::orchestrator::orchestrator) _permit: tokio::sync::OwnedSemaphorePermit,
    pub(in crate::orchestrator::orchestrator) metrics: Arc<ModelProviderMetrics>,
}

impl Drop for ModelProviderPermit {
    fn drop(&mut self) {
        self.metrics.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}

impl DurableEventWriterMetrics {
    pub(in crate::orchestrator::orchestrator) fn snapshot(
        &self,
    ) -> DurableEventWriterMetricsSnapshot {
        DurableEventWriterMetricsSnapshot {
            queue_depth: self.queue_depth.load(Ordering::Relaxed),
            committed_events: self.committed_events.load(Ordering::Relaxed),
            committed_batches: self.committed_batches.load(Ordering::Relaxed),
            failed_batches: self.failed_batches.load(Ordering::Relaxed),
            contention_retries: self.contention_retries.load(Ordering::Relaxed),
            largest_batch: self.largest_batch.load(Ordering::Relaxed),
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn is_transient_storage_contention(
    error: &(dyn std::error::Error + 'static),
) -> bool {
    let mut current = Some(error);
    while let Some(error) = current {
        let message = error.to_string().to_ascii_lowercase();
        if message.contains("database is locked")
            || message.contains("database table is locked")
            || message.contains("sqlite_busy")
            || message.contains("sqlite_locked")
            || message.contains("(code: 5)")
            || message.contains("(code: 6)")
            || message.contains("sqlstate 40001")
            || message.contains("sqlstate 40p01")
            || message.contains("could not serialize access")
            || message.contains("serialization failure")
            || message.contains("deadlock detected")
        {
            return true;
        }
        current = error.source();
    }
    false
}

#[derive(Clone)]
pub(in crate::orchestrator::orchestrator) struct DurableEventWriter {
    pub(in crate::orchestrator::orchestrator) sender: mpsc::Sender<DurableEventWriteRequest>,
    pub(in crate::orchestrator::orchestrator) metrics: Arc<DurableEventWriterMetrics>,
}

impl DurableEventWriter {
    pub(in crate::orchestrator::orchestrator) fn spawn(
        store: Arc<dyn EventStore>,
        config: &crate::config::EventWriterConfig,
        metrics: Arc<DurableEventWriterMetrics>,
    ) -> Self {
        let queue_capacity = config.queue_capacity.max(1);
        let max_batch_size = config.max_batch_size.max(1);
        let flush_interval = std::time::Duration::from_millis(config.flush_interval_ms);
        let (sender, mut receiver) = mpsc::channel::<DurableEventWriteRequest>(queue_capacity);
        let writer_metrics = Arc::clone(&metrics);
        tokio::spawn(async move {
            while let Some(first) = receiver.recv().await {
                let mut requests = vec![first];
                let deadline = tokio::time::Instant::now() + flush_interval;
                while requests.len() < max_batch_size {
                    match tokio::time::timeout_at(deadline, receiver.recv()).await {
                        Ok(Some(request)) => requests.push(request),
                        Ok(None) | Err(_) => break,
                    }
                }
                let mut entries = Vec::with_capacity(requests.len());
                let mut completions = Vec::with_capacity(requests.len());
                for request in requests {
                    entries.push(request.entry);
                    completions.push(request.committed);
                }
                let batch_size = entries.len();
                // Durable Event IDs are immutable and append_batch is
                // idempotent, therefore retrying a whole batch after a
                // transient single-writer/serialization conflict is safe.
                // Never turn ordinary storage contention into an LLM failure:
                // doing so used to block the Objective even when the Provider
                // had already returned a valid response.
                let mut retry = 0u64;
                let mut retry_delay = std::time::Duration::from_millis(10);
                let result = loop {
                    match store.append_batch(entries.clone()).await {
                        Ok(()) => break Ok(()),
                        Err(error) if is_transient_storage_contention(error.as_ref()) => {
                            retry = retry.saturating_add(1);
                            writer_metrics
                                .contention_retries
                                .fetch_add(1, Ordering::Relaxed);
                            if retry == 1 || retry.is_power_of_two() {
                                tracing::warn!(
                                    batch_size,
                                    retry,
                                    delay_ms = retry_delay.as_millis(),
                                    error = %error,
                                    event_code = "orchestrator.durable_event_writer.store_slot_waiting",
                                    "Durable Event Writer is waiting for a persistent-store write slot; retaining the batch and retrying with backoff"
                                );
                            }
                            tokio::time::sleep(retry_delay).await;
                            retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(1));
                        }
                        Err(error) => break Err(error.to_string()),
                    }
                };
                writer_metrics
                    .queue_depth
                    .fetch_sub(batch_size, Ordering::Relaxed);
                match &result {
                    Ok(()) => {
                        writer_metrics
                            .committed_events
                            .fetch_add(batch_size as u64, Ordering::Relaxed);
                        writer_metrics
                            .committed_batches
                            .fetch_add(1, Ordering::Relaxed);
                        writer_metrics
                            .largest_batch
                            .fetch_max(batch_size, Ordering::Relaxed);
                        tracing::debug!(
                            batch_size,
                            contention_retries = retry,
                            event_code = "orchestrator.durable_event_group_commit.completed",
                            "Durable Event group commit completed"
                        );
                    }
                    Err(error) => {
                        writer_metrics
                            .failed_batches
                            .fetch_add(1, Ordering::Relaxed);
                        tracing::error!(
                            event_code = "orchestrator.durable_event_group_commit.failed",
                            batch_size,
                            error,
                            "Durable Event group commit failed"
                        );
                    }
                }
                for committed in completions {
                    let _ = committed.send(result.clone());
                }
            }
        });
        Self { sender, metrics }
    }

    pub(in crate::orchestrator::orchestrator) async fn append(
        &self,
        entry: EventAppend,
    ) -> Result<(), DynError> {
        let (committed, receiver) = oneshot::channel();
        let permit = self
            .sender
            .reserve()
            .await
            .map_err(|_| std::io::Error::other("Durable Event Writer has stopped"))?;
        self.metrics.queue_depth.fetch_add(1, Ordering::Relaxed);
        permit.send(DurableEventWriteRequest { entry, committed });
        match receiver.await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(std::io::Error::other(error).into()),
            Err(_) => {
                Err(std::io::Error::other("Durable Event Writer returned no commit result").into())
            }
        }
    }
}
pub(in crate::orchestrator::orchestrator) const PLAN_RECONCILE_FALLBACK_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(30);
pub(in crate::orchestrator::orchestrator) const PLAN_RECONCILE_BATCH: usize = 128;
pub(in crate::orchestrator::orchestrator) const PENDING_SIGNAL_RECONCILE_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(30);
pub(in crate::orchestrator::orchestrator) const PENDING_SIGNAL_RECONCILE_BATCH: usize = 128;
pub(in crate::orchestrator::orchestrator) const ACTION_GROUP_RECONCILE_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(30);
pub(in crate::orchestrator::orchestrator) const ACTION_GROUP_RECONCILE_DIRTY_BATCH: usize = 128;
pub(in crate::orchestrator::orchestrator) const ACTION_GROUP_RECONCILE_PAGE: usize = 128;
pub(in crate::orchestrator::orchestrator) const PROVIDER_DELIVERY_RETRY_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(1);
pub(in crate::orchestrator::orchestrator) const PROVIDER_DELIVERY_IDLE_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(30);
pub(in crate::orchestrator::orchestrator) const PROVIDER_DELIVERY_BATCH: usize = 128;
pub(in crate::orchestrator::orchestrator) const SUPERVISION_RECONCILE_INTERVAL:
    std::time::Duration = std::time::Duration::from_secs(2);

pub(in crate::orchestrator::orchestrator) fn scheduler_audit_event(event: &Event) -> bool {
    if !event.payload.contains_key("context_id") {
        return false;
    }
    // These events only expose transient model/UI telemetry. They cannot
    // mutate Thread, Activation, Objective, Group or dependency authority and
    // would otherwise turn token streaming back into a two-second DB poll.
    !matches!(
        event.topic.as_str(),
        "chat/progress"
            | "chat/context_inspect"
            | "runtime/model_stream"
            | "runtime/model_request_snapshot"
            | "runtime/model_attempt_snapshot"
            | "runtime/model_attempt_state"
            | "runtime/model_usage"
    )
}

pub(in crate::orchestrator::orchestrator) fn action_group_reconcile_id(
    event: &Event,
) -> Option<&str> {
    if !event.payload.contains_key("tool_call_id") || !event.id.starts_with("output_") {
        return None;
    }
    event
        .payload
        .get("action_group_id")
        .and_then(serde_json::Value::as_str)
        .filter(|group_id| !group_id.is_empty())
}

pub(in crate::orchestrator::orchestrator) fn provider_delivery_retry_delay(
    retry_round: u32,
) -> std::time::Duration {
    // `retry_round` counts failed delivery rounds. The first failure waits the
    // base interval, then subsequent failures back off exponentially.
    let multiplier = 1_u32 << retry_round.saturating_sub(1).min(5);
    PROVIDER_DELIVERY_RETRY_INTERVAL
        .saturating_mul(multiplier)
        .min(PROVIDER_DELIVERY_IDLE_INTERVAL)
}
