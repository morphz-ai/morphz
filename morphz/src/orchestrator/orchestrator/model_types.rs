use super::*;

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct ActivationRoute {
    pub(in crate::orchestrator::orchestrator) return_binding:
        crate::session_io::response::ReturnBinding,
    /// Current deterministic admission, not the model-visible directory. This
    /// is frozen immediately before each physical request.
    pub(in crate::orchestrator::orchestrator) native_calls_allowed: bool,
    pub(in crate::orchestrator::orchestrator) thread_id: String,
    pub(in crate::orchestrator::orchestrator) thread_generation: u64,
    pub(in crate::orchestrator::orchestrator) response_annotations: ResponseAnnotationProtocol,
    pub(in crate::orchestrator::orchestrator) activation_id: String,
    pub(in crate::orchestrator::orchestrator) root_turn_id: String,
    pub(in crate::orchestrator::orchestrator) trigger_event_id: String,
    pub(in crate::orchestrator::orchestrator) trigger_sequence: u64,
    pub(in crate::orchestrator::orchestrator) initiating_principal_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) context_snapshot_version: Option<u64>,
    /// Logical model alias used to compile the initial Context Projection and
    /// retained as an audit snapshot. Ordinary physical requests resolve the
    /// current Session/Runtime policy again at their request boundary.
    pub(in crate::orchestrator::orchestrator) model_alias: String,
    /// A model explicitly attached to the causal trigger (for example an
    /// infer or scheduled task override). Unlike mutable Session policy, this
    /// is part of the work contract and remains fixed for the Activation.
    pub(in crate::orchestrator::orchestrator) explicit_model_alias: Option<String>,
    pub(in crate::orchestrator::orchestrator) explicit_reasoning_effort: Option<String>,
    /// Initial reasoning-policy audit snapshot. Ordinary physical requests
    /// resolve current Session/Runtime policy at their request boundary. The
    /// sentinel `provider_default` means no override is emitted.
    pub(in crate::orchestrator::orchestrator) reasoning_effort: String,
    /// Exact scalar Context budget compiled for this Evaluation.
    pub(in crate::orchestrator::orchestrator) context_token_budget:
        Option<crate::orchestrator::context::ContextTokenBudget>,
    pub(in crate::orchestrator::orchestrator) thread_kind: &'static str,
    /// Events that continue an internal Plan infer Thread must not queue
    /// behind the parent handler that is synchronously waiting for that Plan.
    pub(in crate::orchestrator::orchestrator) internal_child_handoff: bool,
    /// A supervised child returns its result to its parent, not to the Session.
    pub(in crate::orchestrator::orchestrator) returns_to_parent: bool,
    /// Trusted infer call identity copied from its persisted request.
    pub(in crate::orchestrator::orchestrator) inference_source: Option<serde_json::Value>,
    /// Immutable completion batch that caused a Delivery Activation.  A
    /// reply must only acknowledge results present in this trigger snapshot;
    /// results arriving while the model is running belong to a later
    /// Delivery Activation.
    pub(in crate::orchestrator::orchestrator) delivery_thread_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct SessionPostureState {
    pub(super) accepted_sequence: u64,
    pub(super) delta_work_sequence: Option<u64>,
    // The same scope may be rebound to another Context. Never use a clock
    // from the other Context, or a version from an older completed root.
    pub(super) delta_boundary: Option<(String, u64)>,
    pub(in crate::orchestrator::orchestrator) posture: SessionPosture,
    pub(in crate::orchestrator::orchestrator) last_work_activity_at: Option<DateTime<Utc>>,
    pub(in crate::orchestrator::orchestrator) consecutive_pure_chat_turns: u32,
    pub(in crate::orchestrator::orchestrator) morph_count: u64,
}

impl Default for SessionPostureState {
    fn default() -> Self {
        Self {
            accepted_sequence: 0,
            delta_work_sequence: None,
            delta_boundary: None,
            posture: SessionPosture::Chat,
            last_work_activity_at: None,
            consecutive_pure_chat_turns: 0,
            morph_count: 0,
        }
    }
}

impl SessionPostureState {
    pub(super) fn observe(&mut self, sequence: u64) -> bool {
        if sequence < self.accepted_sequence {
            return false;
        }
        self.accepted_sequence = sequence;
        true
    }
    pub(super) fn work_expired(&self, now: DateTime<Utc>, ttl: u64) -> bool {
        ttl > 0
            && self.last_work_activity_at.is_some_and(|last| {
                u64::try_from((now - last).num_seconds()).is_ok_and(|elapsed| elapsed >= ttl)
            })
    }

    pub(super) fn note_work(&mut self, delta: Option<(&str, u64)>) {
        self.posture = SessionPosture::Work;
        self.delta_work_sequence = delta.map(|_| self.accepted_sequence);
        self.last_work_activity_at = Some(Utc::now());
        self.consecutive_pure_chat_turns = 0;
        self.delta_boundary = delta.map(|(id, version)| (id.to_owned(), version));
    }

    pub(super) fn can_settle(
        &self,
        config: &crate::config::SessionPostureConfig,
        context_id: &str,
    ) -> bool {
        let threshold = config.pure_chat_turns_to_settle;
        self.posture == SessionPosture::Work
            && threshold > 0
            && self.consecutive_pure_chat_turns >= threshold
            && self
                .delta_boundary
                .as_ref()
                .is_some_and(|(id, _)| id == context_id)
    }

    /// Only a committed destructive change can open a new Chat segment.
    /// An append, checkpoint, pressure warning or elapsed time is insufficient.
    /// This is a routing hint only. The Seed still undergoes its own validation.
    pub(super) fn maintenance_boundary(
        &self,
        config: &crate::config::SessionPostureConfig,
        context_id: &str,
        mind: &crate::context_state::MindState,
    ) -> bool {
        let Some((_, previous)) = &self.delta_boundary else {
            return false;
        };
        if !self.can_settle(config, context_id) || mind.version <= *previous {
            return false;
        }
        let clocks = &mind.mutation_clocks;
        clocks.global_barrier_version > *previous
            || mind.retired.iter().any(|id| {
                clocks
                    .lifecycle_versions
                    .get(id)
                    .is_some_and(|v| v > previous)
            })
    }

    pub(super) fn settle(&mut self) -> u32 {
        self.posture = SessionPosture::Chat;
        self.delta_work_sequence = None;
        self.delta_boundary = None;
        std::mem::take(&mut self.consecutive_pure_chat_turns)
    }

    pub(super) fn finish_dialogue(
        &mut self,
        config: &crate::config::SessionPostureConfig,
        delta: Option<(&str, u64)>,
    ) -> Option<u32> {
        // A terminal text reply after a work tool belongs to the same
        // root. Do not count it as chat or rewind the last work boundary.
        if delta.is_some() && self.delta_work_sequence == Some(self.accepted_sequence) {
            return None;
        }
        self.consecutive_pure_chat_turns = self.consecutive_pure_chat_turns.saturating_add(1);
        self.delta_boundary = delta.map(|(id, version)| (id.to_owned(), version));
        let threshold = config.pure_chat_turns_to_settle;
        if delta.is_some() || threshold == 0 || self.consecutive_pure_chat_turns < threshold {
            return None;
        }
        Some(self.settle())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct EffectiveModelRequestPolicy {
    pub(in crate::orchestrator::orchestrator) model_alias: String,
    pub(in crate::orchestrator::orchestrator) reasoning_effort: String,
    pub(in crate::orchestrator::orchestrator) thread_control_revision: Option<u64>,
    pub(in crate::orchestrator::orchestrator) session_snapshot:
        crate::model_selection::SessionEvaluationSnapshot,
}

/// The policy and Provider binding belong to the same failed physical request.
/// Keep that evidence together instead of passing unrelated recovery scalars.
pub(in crate::orchestrator::orchestrator) struct FailedModelRequest<'a> {
    pub(in crate::orchestrator::orchestrator) configuration_snapshot:
        Option<(DateTime<Utc>, &'a ModelAttemptBinding)>,
    pub(in crate::orchestrator::orchestrator) provider_resource_snapshot: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) policy: &'a EffectiveModelRequestPolicy,
}

impl<'a> FailedModelRequest<'a> {
    pub(in crate::orchestrator::orchestrator) fn from_completion(
        error: &'a ModelCompletionError,
        policy: &'a EffectiveModelRequestPolicy,
    ) -> Self {
        Self {
            configuration_snapshot: error.model_configuration_snapshot(),
            provider_resource_snapshot: error.provider_resource_snapshot.as_deref(),
            policy,
        }
    }
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct ModelReasoningSummaryAccumulator {
    pub(super) history_page: Option<UserTextPage>,
    pub(super) cache_wire: crate::provider::cache_evidence::Attempt,
    pub(super) economics: Option<Arc<crate::context_economics::Monitor>>,
    pub(super) ticket: Option<crate::context_economics::Ticket>,
    pub(in crate::orchestrator::orchestrator) text: String,
    pub(in crate::orchestrator::orchestrator) public_text: String,
    pub(in crate::orchestrator::orchestrator) public_text_started_at: Option<DateTime<Utc>>,
    pub(in crate::orchestrator::orchestrator) public_text_persist_started: bool,
    pub(in crate::orchestrator::orchestrator) provider_continuation: Option<ProviderContinuation>,
    pub(in crate::orchestrator::orchestrator) complete: bool,
    pub(in crate::orchestrator::orchestrator) persist_started: bool,
    pub(in crate::orchestrator::orchestrator) usage: ModelUsage,
    pub(in crate::orchestrator::orchestrator) usage_persist_started: bool,
    pub(in crate::orchestrator::orchestrator) failure: Option<String>,
}

#[derive(Debug)]
pub(in crate::orchestrator::orchestrator) struct ModelCompletion {
    pub(super) reported_tokens: (Option<u64>, Option<u64>),
    pub(in crate::orchestrator::orchestrator) response: crate::llm::Response,
    pub(in crate::orchestrator::orchestrator) provider_continuation: Option<ProviderContinuation>,
    pub(in crate::orchestrator::orchestrator) native_response:
        Option<crate::session_io::native::Evidence>,
    pub(in crate::orchestrator::orchestrator) legacy_v2_return:
        Option<crate::session_io::response::ReturnBinding>,
}

pub(in crate::orchestrator::orchestrator) struct InternalInferReturn<'a> {
    pub(in crate::orchestrator::orchestrator) binding:
        &'a crate::session_io::response::ReturnBinding,
    pub(in crate::orchestrator::orchestrator) parent_attempt_id: &'a str,
}

pub(in crate::orchestrator::orchestrator) struct ModelCompletionInput<'a> {
    /// Physical positions of optional images, oldest read first.
    pub(super) retained_images: &'a [usize],
    pub(super) peer_activations: &'a [crate::orchestrator::context::ConcurrentActivationView],
    pub(super) history_page: Option<UserTextPage>,
    pub(super) cost_view: Option<crate::context_economics::View>,
    pub(in crate::orchestrator::orchestrator) messages: Vec<Message>,
    pub(in crate::orchestrator::orchestrator) tools: Vec<crate::llm::ToolDefinition>,
    pub(in crate::orchestrator::orchestrator) prompt_measurement: Option<PromptTokenCount>,
    pub(in crate::orchestrator::orchestrator) internal_return: Option<InternalInferReturn<'a>>,
}

#[derive(Debug)]
pub(in crate::orchestrator::orchestrator) struct ModelCompletionError {
    pub(in crate::orchestrator::orchestrator) source: DynError,
    pub(in crate::orchestrator::orchestrator) rejected_response: Option<crate::llm::Response>,
    pub(in crate::orchestrator::orchestrator) reasoning_summary: String,
    pub(in crate::orchestrator::orchestrator) partial_text: String,
    pub(in crate::orchestrator::orchestrator) provider_continuation: Option<ProviderContinuation>,
    /// Physical request boundary used to distinguish an invalid request under
    /// an old catalog/settings snapshot from a failure under the current one.
    pub(in crate::orchestrator::orchestrator) model_request_started_at: Option<DateTime<Utc>>,
    pub(in crate::orchestrator::orchestrator) model_binding: Option<ModelAttemptBinding>,
    /// Admission can fail before an immutable account binding exists. Retain
    /// that request's exact resource instead of consulting mutable defaults.
    pub(in crate::orchestrator::orchestrator) provider_resource_snapshot: Option<String>,
    pub(in crate::orchestrator::orchestrator) origin: ModelCompletionErrorOrigin,
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct DurableReasoningContinuationState {
    /// Number of already committed physical continuation boundaries for the
    /// Activation. It keeps retry Attempt IDs monotonic after process restart.
    pub(in crate::orchestrator::orchestrator) physical_continuations: usize,
    pub(in crate::orchestrator::orchestrator) continuation_count: usize,
    pub(in crate::orchestrator::orchestrator) stalled_count: usize,
    pub(in crate::orchestrator::orchestrator) summaries: Vec<String>,
    pub(in crate::orchestrator::orchestrator) provider_continuations: Vec<ProviderContinuation>,
    pub(in crate::orchestrator::orchestrator) public_text: String,
    pub(in crate::orchestrator::orchestrator) last_progress_key: Option<String>,
    /// Whether every boundary in the current reasoning generation has a
    /// replayable native reasoning item. A partial native chain must
    /// never be mixed with portable summaries: doing so both loses ordering
    /// and presents the same reasoning twice.
    pub(in crate::orchestrator::orchestrator) provider_continuation_chain_complete: bool,
    /// Physical model that produced the latest persisted continuation. This
    /// fences opaque Provider state across both live model switches and
    /// process restart; portable summaries remain model-independent.
    pub(in crate::orchestrator::orchestrator) last_model_alias: Option<String>,
}

pub(in crate::orchestrator::orchestrator) struct ReasoningContinuationCheckpoint<'a> {
    pub(in crate::orchestrator::orchestrator) continuation_count: usize,
    pub(in crate::orchestrator::orchestrator) reasoning_chars: usize,
    pub(in crate::orchestrator::orchestrator) provider_error: &'a str,
    pub(in crate::orchestrator::orchestrator) provider_continuation:
        Option<&'a ProviderContinuation>,
    pub(in crate::orchestrator::orchestrator) model_alias: &'a str,
    pub(in crate::orchestrator::orchestrator) partial_text: &'a str,
    pub(in crate::orchestrator::orchestrator) boundary_kind: ModelFailureKind,
}

pub(in crate::orchestrator::orchestrator) fn continuation_progress_key(
    summary: &str,
    native: Option<&ProviderContinuation>,
    text: &str,
) -> String {
    format!(
        "{:x}",
        Sha256::digest(json!([summary, native, text]).to_string())
    )
}

pub(in crate::orchestrator::orchestrator) fn replayable_reasoning(
    continuation: &ProviderContinuation,
) -> bool {
    match continuation {
        ProviderContinuation::OpenaiResponses { .. } | ProviderContinuation::OpenaiChat { .. } => {
            true
        }
        ProviderContinuation::AnthropicMessages { blocks } => {
            anthropic_reasoning_history_text(blocks).is_some()
        }
        ProviderContinuation::GeminiContent { .. } => false,
    }
}

pub(in crate::orchestrator::orchestrator) fn anthropic_reasoning_history_text(
    blocks: &[serde_json::Value],
) -> Option<String> {
    if !blocks.iter().any(anthropic_signed_thinking) {
        return None;
    }
    let mut text = String::new();
    for block in blocks {
        if block.get("type").and_then(serde_json::Value::as_str) == Some("text") {
            text.push_str(block.get("text")?.as_str()?);
        } else if !anthropic_signed_thinking(block) {
            // A reasoning-only replay never carries an unexecuted tool, or
            // an incomplete/unknown block, into an assistant history turn.
            return None;
        }
    }
    Some(text)
}

pub(in crate::orchestrator::orchestrator) fn durable_reasoning_continuation_state_from_events(
    activation_id: &str,
    events: &[Event],
) -> Result<DurableReasoningContinuationState, DynError> {
    let summaries_by_attempt = events
        .iter()
        .filter(|event| event.topic == "runtime/model_reasoning_summary")
        .filter_map(|event| {
            Some((
                event.payload.get("attempt_id")?.as_str()?.to_string(),
                event.payload.get("text")?.as_str()?.trim().to_string(),
            ))
        })
        .collect::<HashMap<_, _>>();
    let mut restored = DurableReasoningContinuationState {
        // An empty generation is complete until a boundary proves otherwise.
        provider_continuation_chain_complete: true,
        ..DurableReasoningContinuationState::default()
    };
    let mut seen_attempts = HashSet::new();
    for event in events
        .iter()
        .filter(|event| event.topic == "runtime/reasoning_continuation")
    {
        let Some(attempt_id) = event
            .payload
            .get("attempt_id")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        if !seen_attempts.insert(attempt_id.to_string()) {
            continue;
        }
        restored.physical_continuations = restored.physical_continuations.saturating_add(1);
        let continuation_count = event
            .payload
            .get("continuation_count")
            .and_then(serde_json::Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or_else(|| restored.continuation_count.saturating_add(1));
        // Context-limit maintenance deliberately starts a new reasoning
        // chain inside the same logical Activation. Its first checkpoint
        // resets the persisted suffix while physical request numbering
        // remains monotonic.
        if continuation_count == 1 && restored.continuation_count > 0 {
            restored.continuation_count = 0;
            restored.stalled_count = 0;
            restored.summaries.clear();
            restored.provider_continuations.clear();
            restored.public_text.clear();
            restored.last_progress_key = None;
            restored.provider_continuation_chain_complete = true;
            restored.last_model_alias = None;
        } else if continuation_count <= restored.continuation_count {
            continue;
        }
        let summary = summaries_by_attempt
            .get(attempt_id)
            .filter(|summary| !summary.is_empty())
            .cloned();
        let provider_continuation = event
            .payload
            .get("provider_continuation")
            .map(|value| {
                serde_json::from_value::<ProviderContinuation>(value.clone()).map_err(|error| {
                    format!(
                        "Activation '{activation_id}' reasoning continuation '{}' contains invalid Provider state: {error}",
                        event.id
                    )
                })
            })
            .transpose()?;
        let partial_text = event
            .payload
            .get("partial_text")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let output_limited = event.payload.get("provider_boundary_kind")
            == Some(&json!(ModelFailureKind::OutputLimit));
        if summary.is_none()
            && provider_continuation.is_none()
            && partial_text.is_empty()
            && !output_limited
        {
            return Err(format!(
                "Activation '{activation_id}' reasoning continuation '{}' lacks a recoverable summary or Provider state",
                event.id
            )
            .into());
        }
        let progress_key = continuation_progress_key(
            summary.as_deref().unwrap_or_default(),
            provider_continuation.as_ref(),
            partial_text,
        );
        if restored.last_progress_key.as_ref() == Some(&progress_key) {
            restored.stalled_count = restored.stalled_count.saturating_add(1);
        } else {
            restored.stalled_count = 0;
        }
        restored.last_progress_key = Some(progress_key);
        restored.public_text.push_str(partial_text);
        if let Some(summary) = summary {
            restored.summaries.push(summary);
        }
        let model_alias = event
            .payload
            .get("model_alias")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        if restored.last_model_alias.is_some()
            && model_alias.is_some()
            && restored.last_model_alias != model_alias
        {
            restored.provider_continuations.clear();
            restored.provider_continuation_chain_complete = false;
        }
        // Keep only a complete native chain. A missing native reasoning item
        // cannot be repaired by a later one; use portable progress instead.
        if restored.provider_continuation_chain_complete {
            match provider_continuation {
                Some(continuation) if replayable_reasoning(&continuation) => {
                    restored.provider_continuations.push(continuation);
                }
                _ => {
                    restored.provider_continuations.clear();
                    restored.provider_continuation_chain_complete = false;
                }
            }
        }
        restored.last_model_alias = model_alias;
        restored.continuation_count = continuation_count;
    }
    Ok(restored)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum ModelCompletionErrorOrigin {
    Provider,
    RuntimePersistence,
    RuntimeInternal,
    RuntimeInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum ProviderCircuitPhase {
    Confirming,
    Open,
}

#[derive(Debug)]
pub(in crate::orchestrator::orchestrator) struct ProviderCircuitState {
    pub(in crate::orchestrator::orchestrator) phase: ProviderCircuitPhase,
    pub(in crate::orchestrator::orchestrator) consecutive_failures: u32,
    pub(in crate::orchestrator::orchestrator) generation: u64,
    pub(in crate::orchestrator::orchestrator) retry_at: tokio::time::Instant,
    /// The sole health monitor owns one binding. A route may also carry
    /// other accounts, whose throttles must not defer this account's probe.
    pub(in crate::orchestrator::orchestrator) health_probe_account: Option<String>,
    pub(in crate::orchestrator::orchestrator) waiting_contexts: HashSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum ProviderCircuitAdmission {
    Allowed,
    ExplicitDialogueProbe,
    Rejected { retry_after_secs: u64 },
}

pub(in crate::orchestrator::orchestrator) fn decide_provider_circuit_admission(
    state: &mut ProviderCircuitState,
    context_id: &str,
    explicit_dialogue_attempt: bool,
    now: tokio::time::Instant,
) -> ProviderCircuitAdmission {
    state.waiting_contexts.insert(context_id.to_string());
    match state.phase {
        ProviderCircuitPhase::Confirming => ProviderCircuitAdmission::Allowed,
        ProviderCircuitPhase::Open if explicit_dialogue_attempt => {
            ProviderCircuitAdmission::ExplicitDialogueProbe
        }
        ProviderCircuitPhase::Open => ProviderCircuitAdmission::Rejected {
            retry_after_secs: state
                .retry_at
                .saturating_duration_since(now)
                .as_secs()
                .max(1),
        },
    }
}

pub(in crate::orchestrator::orchestrator) async fn persistent_provider_wait_contexts(
    store: &dyn crate::memory::RuntimeStore,
    resource: &str,
) -> Result<BTreeSet<String>, DynError> {
    let mut contexts = BTreeSet::new();
    let dependencies = store
        .list_scheduler_dependencies(SchedulerDependencyFilter {
            dependency_kind: Some(SchedulerDependencyKind::Resource),
            dependency_id: Some(resource.to_string()),
            status: Some(SchedulerDependencyStatus::Pending),
            required_only: true,
            ..Default::default()
        })
        .await?;
    for dependency in dependencies {
        match dependency.owner_kind {
            SchedulerDependencyOwnerKind::Thread => {
                let Some(thread) = store.get_thread(&dependency.owner_id).await? else {
                    continue;
                };
                if thread.lifecycle == ThreadLifecycle::Open
                    && thread.generation == dependency.owner_generation
                {
                    contexts.insert(thread.context_id);
                }
            }
            // An Objective intentionally owns no live Thread while suspended.
            // Its Resource dependency must therefore be recovered directly
            // rather than relying on a Thread scan to discover it by accident.
            SchedulerDependencyOwnerKind::Objective => {
                let Some(objective) = store.get_objective(&dependency.owner_id).await? else {
                    continue;
                };
                if objective.status == ObjectiveStatus::Active
                    && objective.generation == dependency.owner_generation
                    && matches!(
                        objective.wait_condition,
                        Some(ObjectiveWaitCondition::ResourceAvailable { resource: ref wait_resource })
                            if wait_resource == resource
                    )
                {
                    contexts.insert(objective.context_id);
                }
            }
            _ => {}
        }
    }
    Ok(contexts)
}

pub(in crate::orchestrator::orchestrator) async fn publish_provider_probe_available(
    bus: &InMemoryEventBus,
    resource: &str,
    generation: u64,
    replaced_probe_id: Option<u64>,
    reason: &str,
    contexts: Vec<String>,
) {
    let recovery_phase = match reason {
        "health_probe_succeeded" | "application_request_succeeded" => "closed",
        "request_retry_elapsed" => "request_retry",
        _ => "half_open",
    };
    for context_id in contexts {
        let event_id = match new_publication_event_id("provider_recovery_probe") {
            Ok(id) => id,
            Err(error) => {
                tracing::error!(event_code = "orchestrator.provider.half_open_event_identity_failed", %error, provider_resource = %resource, "Failed to create the Provider recovery Event identity");
                return;
            }
        };
        let event = Event::new(
            event_id,
            "Runtime-ProviderRecovery".to_string(),
            "runtime_control".to_string(),
            "runtime/resource_available".to_string(),
            [
                ("context_id".to_string(), json!(context_id)),
                ("resource".to_string(), json!(resource)),
                ("recovery_phase".to_string(), json!(recovery_phase)),
                ("recovery_reason".to_string(), json!(reason)),
                ("generation".to_string(), json!(generation)),
                ("replaced_probe_id".to_string(), json!(replaced_probe_id)),
            ]
            .into_iter()
            .collect(),
        );
        if let Err(error) = bus.publish(event).await {
            tracing::error!(event_code = "orchestrator.provider.half_open_event_publish_failed", %error, provider_resource = %resource, "Failed to publish the Provider half-open recovery Event");
        }
    }
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct ContextMaintenanceGate {
    pub(in crate::orchestrator::orchestrator) owner: Arc<Mutex<()>>,
    pub(in crate::orchestrator::orchestrator) completed_epoch: AtomicU64,
}

#[derive(Debug)]
pub(in crate::orchestrator::orchestrator) struct RefreshContextAfterConcurrentMaintenance;

impl std::fmt::Display for RefreshContextAfterConcurrentMaintenance {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("refresh Context after concurrent maintenance")
    }
}

impl std::error::Error for RefreshContextAfterConcurrentMaintenance {}

impl ModelCompletionError {
    pub(in crate::orchestrator::orchestrator) fn provider(source: DynError) -> Self {
        Self {
            source,
            rejected_response: None,
            reasoning_summary: String::new(),
            partial_text: String::new(),
            provider_continuation: None,
            model_request_started_at: None,
            model_binding: None,
            provider_resource_snapshot: None,
            origin: ModelCompletionErrorOrigin::Provider,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn persistence(source: DynError) -> Self {
        Self {
            source,
            rejected_response: None,
            reasoning_summary: String::new(),
            partial_text: String::new(),
            provider_continuation: None,
            model_request_started_at: None,
            model_binding: None,
            provider_resource_snapshot: None,
            origin: ModelCompletionErrorOrigin::RuntimePersistence,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn internal(source: DynError) -> Self {
        Self {
            source,
            rejected_response: None,
            reasoning_summary: String::new(),
            partial_text: String::new(),
            provider_continuation: None,
            model_request_started_at: None,
            model_binding: None,
            provider_resource_snapshot: None,
            origin: ModelCompletionErrorOrigin::RuntimeInternal,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn input(source: DynError) -> Self {
        Self {
            source,
            rejected_response: None,
            reasoning_summary: String::new(),
            partial_text: String::new(),
            provider_continuation: None,
            model_request_started_at: None,
            model_binding: None,
            provider_resource_snapshot: None,
            origin: ModelCompletionErrorOrigin::RuntimeInput,
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn with_summary_from(
        source: DynError,
        accumulator: &Arc<Mutex<ModelReasoningSummaryAccumulator>>,
        origin: ModelCompletionErrorOrigin,
    ) -> Self {
        let accumulator = accumulator.lock().await;
        Self {
            source,
            rejected_response: None,
            reasoning_summary: accumulator.text.clone(),
            partial_text: accumulator.public_text.clone(),
            provider_continuation: accumulator.provider_continuation.clone(),
            model_request_started_at: None,
            model_binding: None,
            provider_resource_snapshot: None,
            origin,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn with_rejected_response(
        mut self,
        response: Option<crate::llm::Response>,
    ) -> Self {
        self.rejected_response = response;
        self
    }

    pub(in crate::orchestrator::orchestrator) fn with_model_configuration_snapshot(
        mut self,
        started_at: DateTime<Utc>,
        binding: ModelAttemptBinding,
    ) -> Self {
        self.model_request_started_at = Some(started_at);
        self.model_binding = Some(binding);
        self
    }

    pub(in crate::orchestrator::orchestrator) fn model_configuration_snapshot(
        &self,
    ) -> Option<(DateTime<Utc>, &ModelAttemptBinding)> {
        Some((self.model_request_started_at?, self.model_binding.as_ref()?))
    }

    pub(in crate::orchestrator::orchestrator) fn with_provider_resource_snapshot(
        mut self,
        resource: String,
    ) -> Self {
        // A later, bound-resource admission may already be more precise than
        // the first logical-route admission. Never overwrite that evidence.
        self.provider_resource_snapshot.get_or_insert(resource);
        self
    }

    pub(in crate::orchestrator::orchestrator) fn is_runtime_failure(&self) -> bool {
        self.origin != ModelCompletionErrorOrigin::Provider
    }

    pub(in crate::orchestrator::orchestrator) fn into_source(self) -> DynError {
        self.source
    }

    pub(in crate::orchestrator::orchestrator) fn failure(&self) -> ModelFailure {
        let mut current: Option<&(dyn std::error::Error + 'static)> = Some(self.source.as_ref());
        while let Some(error) = current {
            if let Some(failure) = error.downcast_ref::<ModelFailure>() {
                return failure.clone();
            }
            if let Some(io_error) = error.downcast_ref::<std::io::Error>() {
                let kind = match io_error.kind() {
                    std::io::ErrorKind::TimedOut => ModelFailureKind::StreamIdleTimeout,
                    std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::ConnectionRefused
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::NotConnected
                    | std::io::ErrorKind::HostUnreachable
                    | std::io::ErrorKind::NetworkUnreachable => ModelFailureKind::TransientNetwork,
                    _ => ModelFailureKind::Unknown,
                };
                return ModelFailure::new(kind, self.to_string());
            }
            current = error.source();
        }
        ModelFailure::classify_message(self.to_string())
    }
}

impl std::fmt::Display for ModelCompletionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.source.fmt(formatter)
    }
}

impl std::error::Error for ModelCompletionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.source.as_ref())
    }
}

pub(in crate::orchestrator::orchestrator) fn model_binding_completion_error(
    error: ModelAttemptBindingError,
) -> ModelCompletionError {
    match error {
        ModelAttemptBindingError::AccountUnavailable(message) => ModelCompletionError::provider(
            Box::new(ModelFailure::new(ModelFailureKind::Authentication, message)) as DynError,
        ),
        ModelAttemptBindingError::Configuration(message) => {
            ModelCompletionError::provider(Box::new(ModelFailure::new(
                ModelFailureKind::ProviderConfiguration,
                message,
            )) as DynError)
        }
        ModelAttemptBindingError::Runtime(message) => {
            ModelCompletionError::internal(message.into())
        }
    }
}

pub(in crate::orchestrator::orchestrator) struct AdmittedThreadActivation {
    pub(in crate::orchestrator::orchestrator) record: ThreadActivationRecord,
    /// Store-backed proof that this is a brand-new, one-Signal DialogueTurn.
    /// It permits recovery-only reads to be skipped without weakening the
    /// general scheduler path used by retries and continuations.
    pub(in crate::orchestrator::orchestrator) fresh_activation: bool,
    /// Dropping this permit is the physical transition back out of the
    /// single-node running set.  It must span terminal persistence.
    pub(in crate::orchestrator::orchestrator) _permit: ActivationAdmissionPermit,
}

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct DialogueThreadGate {
    // The critical section only reads or replaces one String and is never held
    // across an await. A synchronous mutex lets a dropped Activation release
    // ownership immediately instead of depending on another Tokio task.
    pub(in crate::orchestrator::orchestrator) owner_root_turn_id: std::sync::Mutex<Option<String>>,
    pub(in crate::orchestrator::orchestrator) changed: Notify,
}

impl DialogueThreadGate {
    pub(in crate::orchestrator::orchestrator) async fn acquire(&self, root_turn_id: &str) {
        loop {
            let changed = self.changed.notified();
            {
                let mut owner = self
                    .owner_root_turn_id
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match owner.as_deref() {
                    None => {
                        *owner = Some(root_turn_id.to_string());
                        return;
                    }
                    Some(current) if current == root_turn_id => return,
                    Some(_) => {}
                }
            }
            changed.await;
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn owns(&self, root_turn_id: &str) -> bool {
        self.owner_root_turn_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_deref()
            == Some(root_turn_id)
    }

    pub(in crate::orchestrator::orchestrator) fn release_now(&self, root_turn_id: &str) -> bool {
        let released = {
            let mut owner = self
                .owner_root_turn_id
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if owner.as_deref() == Some(root_turn_id) {
                *owner = None;
                true
            } else {
                false
            }
        };
        if released {
            // Only one distinct root turn may enter next. `notify_one` also
            // retains a permit when release races with a waiter between its
            // ownership check and `.await`; `notify_waiters` would lose that
            // wake-up when no `Notified` future has been polled yet.
            self.changed.notify_one();
        }
        released
    }

    pub(in crate::orchestrator::orchestrator) fn release(&self, root_turn_id: &str) -> bool {
        self.release_now(root_turn_id)
    }
}

/// Owns the process-local dialogue serialization gate for one root turn.
///
/// Dialogue evaluation has several fallible and cancellable boundaries before
/// it reaches a terminal reply.  Keeping release calls only on successful
/// branches leaves the Session permanently blocked when any of those
/// boundaries returns early.  This lease releases on every dropped future,
/// including model errors and `tokio::select!` cancellation.  The one explicit
/// exception is a successful context-maintenance handoff: that continuation
/// keeps ownership for the same root turn and calls `retain_for_continuation`.
pub(in crate::orchestrator::orchestrator) struct DialogueThreadLease {
    pub(in crate::orchestrator::orchestrator) gate: Arc<DialogueThreadGate>,
    pub(in crate::orchestrator::orchestrator) root_turn_id: String,
    pub(in crate::orchestrator::orchestrator) release_on_drop: bool,
}

impl DialogueThreadLease {
    pub(in crate::orchestrator::orchestrator) fn new(
        gate: Arc<DialogueThreadGate>,
        root_turn_id: impl Into<String>,
    ) -> Self {
        Self {
            gate,
            root_turn_id: root_turn_id.into(),
            release_on_drop: true,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn release(&mut self) {
        if !self.release_on_drop {
            return;
        }
        self.gate.release(&self.root_turn_id);
        self.release_on_drop = false;
    }

    pub(in crate::orchestrator::orchestrator) fn retain_for_continuation(&mut self) {
        self.release_on_drop = false;
    }
}

impl Drop for DialogueThreadLease {
    fn drop(&mut self) {
        if !self.release_on_drop {
            return;
        }
        self.release_on_drop = false;
        self.gate.release_now(&self.root_turn_id);
    }
}

/// Process-local wakeup for operator cancellation of one exact Activation.
/// The persistent Thread generation/lifecycle is the authority; this registry
/// only makes a currently running model/tool future observe that authority
/// immediately instead of waiting for its next durable boundary.
pub(in crate::orchestrator::orchestrator) struct ActivationCancellationRegistry {
    pub(in crate::orchestrator::orchestrator) reasons: DashMap<String, String>,
    pub(in crate::orchestrator::orchestrator) epoch: watch::Sender<u64>,
}

impl Default for ActivationCancellationRegistry {
    fn default() -> Self {
        let (epoch, _) = watch::channel(0);
        Self {
            reasons: DashMap::new(),
            epoch,
        }
    }
}

impl ActivationCancellationRegistry {
    pub(in crate::orchestrator::orchestrator) fn request(&self, activation_id: &str, reason: &str) {
        self.reasons
            .insert(activation_id.to_string(), reason.to_string());
        let next = self.epoch.borrow().wrapping_add(1);
        self.epoch.send_replace(next);
    }

    pub(in crate::orchestrator::orchestrator) fn clear(&self, activation_id: &str) {
        self.reasons.remove(activation_id);
    }

    pub(in crate::orchestrator::orchestrator) async fn wait(&self, activation_id: &str) -> String {
        let mut epoch = self.epoch.subscribe();
        loop {
            if let Some(reason) = self.reasons.get(activation_id) {
                return reason.clone();
            }
            let _ = epoch.changed().await;
        }
    }
}

#[derive(Debug)]
pub(super) struct LostActivationClaim;

impl std::fmt::Display for LostActivationClaim {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Model response lost its Activation claim")
    }
}

impl std::error::Error for LostActivationClaim {}

pub(super) async fn append_claimed_event(
    store: &dyn crate::memory::SessionStore,
    event: &Event,
    claimant: &str,
    wait: Option<&NewRuntimeTimer>,
) -> Result<Option<u64>, DynError> {
    let mut delay = std::time::Duration::from_millis(10);
    loop {
        match store
            .append_activation_boundary(event, claimant, wait)
            .await
        {
            Err(error) if is_transient_storage_contention(error.as_ref()) => {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(std::time::Duration::from_secs(1));
            }
            result => return result,
        }
    }
}

/// Append one immutable transition of a physical Model Attempt. These Events
/// form a tiny durable online projection: reconnecting observers fold the
/// newest transition per `attempt_id` instead of depending on having seen the
/// ephemeral stream's `started` chunk.
#[allow(clippy::too_many_arguments)]
pub(in crate::orchestrator::orchestrator) async fn persist_model_attempt_state(
    bus: &Arc<InMemoryEventBus>,
    owner: (Option<Arc<dyn crate::memory::SessionStore>>, &str),
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    route: &[(String, serde_json::Value)],
    state: &str,
    terminal: bool,
    continuation_pending: bool,
    detail: Option<&str>,
    attributes: &[(String, serde_json::Value)],
) -> Result<(), DynError> {
    let mut payload = vec![
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("state".to_string(), json!(state)),
        ("terminal".to_string(), json!(terminal)),
        (
            "continuation_pending".to_string(),
            json!(continuation_pending),
        ),
    ];
    if let Some(detail) = detail.filter(|value| !value.trim().is_empty()) {
        payload.push(("detail".to_string(), json!(detail)));
    }
    payload.extend_from_slice(attributes);
    payload.extend_from_slice(route);
    let mut event = Event::new(
        new_publication_event_id("model_attempt_state")?,
        "Runtime-Orchestrator".to_string(),
        "runtime_control".to_string(),
        "runtime/model_attempt_state".to_string(),
        payload.into_iter().collect(),
    );
    // The active-attempt projection is keyed by logical Activation. A late
    // worker must not mask the replacement's streaming state. Cancellation
    // is the exception: its already committed terminal fence authorizes it.
    if state != "cancelled" && event.payload.contains_key("activation_id") {
        let store = owner.0.ok_or("Missing model Activation Store")?;
        let Some(sequence) = append_claimed_event(store.as_ref(), &event, owner.1, None).await?
        else {
            return Err(Box::new(LostActivationClaim));
        };
        event.sequence = Some(sequence);
        bus.dispatch_persisted(event).await?;
    } else {
        bus.publish(event).await?;
    }
    tracing::info!(
        session_id,
        attempt_id,
        state,
        terminal,
        detail = detail.unwrap_or_default(),
        event_code = "orchestrator.model_attempt.state_transition",
        "Model Attempt state transition"
    );
    Ok(())
}

pub(in crate::orchestrator::orchestrator) fn local_counter_source(source: &str) -> String {
    source.split('+').next().unwrap_or(source).to_string()
}

pub(in crate::orchestrator::orchestrator) fn apply_prompt_estimate_delta(
    actual_anchor_tokens: usize,
    current_local_estimate: usize,
    anchor_local_estimate: usize,
) -> usize {
    if current_local_estimate >= anchor_local_estimate {
        actual_anchor_tokens.saturating_add(current_local_estimate - anchor_local_estimate)
    } else {
        actual_anchor_tokens.saturating_sub(anchor_local_estimate - current_local_estimate)
    }
}

/// Commit the provider-authored reasoning summary as one independent Event
/// artifact. Deltas remain ephemeral; this helper is also used after timeout
/// so a partial summary can survive without waiting for a stuck provider.
pub(in crate::orchestrator::orchestrator) async fn persist_model_reasoning_summary(
    bus: &Arc<InMemoryEventBus>,
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    route: &[(String, serde_json::Value)],
    accumulator: &Arc<Mutex<ModelReasoningSummaryAccumulator>>,
    force_incomplete: bool,
) -> Result<(), DynError> {
    let (text, complete, failure) = {
        let mut accumulator = accumulator.lock().await;
        if force_incomplete {
            accumulator.complete = false;
        }
        if accumulator.persist_started || accumulator.text.is_empty() {
            return Ok(());
        }
        accumulator.persist_started = true;
        (
            accumulator.text.clone(),
            accumulator.complete,
            accumulator.failure.clone(),
        )
    };

    let mut payload = vec![
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("text".to_string(), json!(text)),
        ("complete".to_string(), json!(complete)),
    ];
    if let Some(failure) = failure {
        payload.push(("failure".to_string(), json!(failure)));
    }
    payload.extend_from_slice(route);
    let event = Event::new(
        format!("model_reasoning_summary_{attempt_id}"),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        "runtime/model_reasoning_summary".to_string(),
        payload.into_iter().collect(),
    );
    if let Err(error) = bus.publish(event).await {
        accumulator.lock().await.persist_started = false;
        return Err(error);
    }
    Ok(())
}

/// Durable presentation evidence of one physical stream, not an admitted
/// assistant reply, a Context observation or a successful execution outcome.
/// The receiver drains independently when cancellation drops the Provider
/// future, so stopping an attempt must not erase words already shown to users.
pub(in crate::orchestrator::orchestrator) async fn persist_model_public_output(
    bus: &Arc<InMemoryEventBus>,
    owner: (Option<Arc<dyn crate::memory::SessionStore>>, &str),
    (context_id, session_id): (&str, &str),
    attempt_id: &str,
    route: &[(String, serde_json::Value)],
    accumulator: &Arc<Mutex<ModelReasoningSummaryAccumulator>>,
    force_incomplete: bool,
) -> Result<(), DynError> {
    let evaluation_output = route
        .iter()
        .any(|(key, value)| key == "model_output_visibility" && value.as_str() == Some("internal"));
    const MAX_BYTES: usize = 256 * 1024;
    let (text, first_visible_at, complete, truncated) = {
        let mut accumulator = accumulator.lock().await;
        if accumulator.public_text_persist_started || accumulator.public_text.is_empty() {
            return Ok(());
        }
        let Some(first_visible_at) = accumulator.public_text_started_at else {
            return Ok(());
        };
        accumulator.public_text_persist_started = true;
        let mut end = accumulator.public_text.len().min(MAX_BYTES);
        while !accumulator.public_text.is_char_boundary(end) {
            end -= 1;
        }
        (
            accumulator.public_text[..end].to_string(),
            first_visible_at,
            accumulator.complete && accumulator.failure.is_none() && !force_incomplete,
            end < accumulator.public_text.len(),
        )
    };
    let mut payload = vec![
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("text".to_string(), json!(text)),
        ("first_visible_at".to_string(), json!(first_visible_at)),
        ("complete".to_string(), json!(complete)),
        ("truncated".to_string(), json!(truncated)),
    ];
    payload.extend_from_slice(route);
    let output_kind = if evaluation_output {
        "model_evaluation_output"
    } else {
        "model_public_output"
    };
    let publication = route
        .iter()
        .find_map(|(key, value)| (key == "publication_key").then(|| value.as_str()).flatten())
        // Reclaimed workers share the timeline key, never immutable draft IDs.
        .filter(|key| {
            !attempt_id
                .strip_prefix(*key)
                .is_some_and(|suffix| suffix.starts_with("_response_retry_claim_"))
        })
        .unwrap_or(attempt_id);
    let mut event = Event::new(
        format!("{output_kind}_{publication}"),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        format!("runtime/{output_kind}"),
        payload.into_iter().collect(),
    );
    let persisted = async {
        if event.payload.contains_key("activation_id") {
            if let Some(store) = owner.0 {
                if let Some(sequence) =
                    append_claimed_event(store.as_ref(), &event, owner.1, None).await?
                {
                    event.sequence = Some(sequence);
                    return bus.dispatch_persisted(event).await;
                }
                // Keep the physical attempt for diagnostics, but a lost lease
                // cannot overwrite the replacement's live timeline entry.
                event
                    .payload
                    .insert("model_output_visibility".into(), json!("internal"));
            }
        }
        bus.publish(event).await
    }
    .await;
    if let Err(error) = persisted {
        accumulator.lock().await.public_text_persist_started = false;
        return Err(error);
    }
    Ok(())
}

/// Persist Provider usage independently from reasoning, public text, tool
/// calls and reply semantics. Every attempt that received usage therefore
/// leaves one stable, auditable Event fact even when its reasoning summary
/// is empty or the response later fails.
pub(in crate::orchestrator::orchestrator) async fn persist_model_usage(
    bus: &Arc<InMemoryEventBus>,
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    route: &[(String, serde_json::Value)],
    accumulator: &Arc<Mutex<ModelReasoningSummaryAccumulator>>,
    measurement: Option<&PromptTokenCount>,
) -> Result<(), DynError> {
    let (usage, economics, ticket, cache_wire, history_page) = {
        let mut accumulator = accumulator.lock().await;
        if accumulator.usage_persist_started || !accumulator.usage.has_usage() {
            return Ok(());
        }
        accumulator.usage_persist_started = true;
        (
            accumulator.usage.clone(),
            accumulator.economics.clone(),
            accumulator.ticket.clone(),
            accumulator.cache_wire.receipt(),
            accumulator.history_page,
        )
    };

    let mut payload = vec![
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("usage".to_string(), serde_json::to_value(&usage)?),
        ("usage_schema_version".to_string(), json!(2)),
    ];
    if let Some(page) = history_page {
        payload.push(("history_page".into(), serde_json::to_value(page)?));
    }
    if let Some(receipt) = cache_wire {
        payload.push(("cache_wire".into(), receipt));
    }
    let model_binding = route
        .iter()
        .find(|(key, _)| key == "model_binding")
        .and_then(|(_, value)| serde_json::from_value::<ModelAttemptBinding>(value.clone()).ok());
    let charge = model_binding.as_ref().and_then(|b| {
        economics
            .as_ref()?
            .pricing
            .charge(&b.provider_instance_id, &b.physical_model, &usage)
    });
    if economics.is_some() {
        // Null is an explicit, unpriced observation; don't reprice on restart.
        payload.push((
            "charge".into(),
            serde_json::to_value(&charge).unwrap_or_default(),
        ));
    }
    if let Some(decision) = ticket.as_ref().and_then(|t| t.decision.as_ref()) {
        if let Ok(value) = serde_json::to_value(decision) {
            payload.push(("context_shadow".into(), value));
        }
    }
    if let Some(binding) = model_binding.as_ref() {
        payload.extend([
            ("model".to_string(), json!(&binding.physical_model)),
            (
                "requested_model".to_string(),
                json!(&binding.requested_alias),
            ),
            ("model_route_id".to_string(), json!(&binding.route_id)),
        ]);
    }
    if let Some(measurement) = measurement {
        payload.extend([
            (
                "prompt_measurement_model".to_string(),
                json!(&measurement.model),
            ),
            (
                "predicted_input_tokens".to_string(),
                json!(measurement.tokens),
            ),
            (
                "local_base_estimate_tokens".to_string(),
                json!(measurement.base_estimate_tokens),
            ),
            ("counter_source".to_string(), json!(&measurement.source)),
            (
                "counter_accuracy".to_string(),
                json!(measurement.accuracy.as_str()),
            ),
            (
                "calibration_key".to_string(),
                json!(measurement.calibration_key),
            ),
            (
                "calibration_shape".to_string(),
                json!(measurement.calibration_shape),
            ),
        ]);
    }
    payload.extend_from_slice(route);
    let event = Event::new(
        format!("model_usage_{attempt_id}"),
        "Model-Provider".to_string(),
        "runtime_control".to_string(),
        "runtime/model_usage".to_string(),
        payload.into_iter().collect(),
    );
    if let Err(error) = bus.publish(event).await {
        accumulator.lock().await.usage_persist_started = false;
        return Err(error);
    }
    if let Some(ticket) = ticket {
        ticket.settle(&usage, charge.as_ref());
    }
    let model_binding = route
        .iter()
        .find(|(key, _)| key == "model_binding")
        .map(|(_, value)| value);
    let binding_field = |field: &str| {
        model_binding
            .and_then(|binding| binding.get(field))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
    };
    let measured_model = measurement
        .map(|measurement| measurement.model.as_str())
        .unwrap_or_default();
    tracing::info!(
        context_id,
        session_id,
        attempt_id,
        requested_alias = binding_field("requested_alias"),
        route_id = binding_field("route_id"),
        provider_instance_id = binding_field("provider_instance_id"),
        auth_account_id = binding_field("auth_account_id"),
        physical_model = binding_field("physical_model"),
        protocol = binding_field("protocol"),
        measured_model,
        input_tokens = ?usage.input_tokens,
        uncached_input_tokens = ?usage.uncached_input_tokens,
        cached_input_tokens = ?usage.cached_input_tokens,
        cache_write_input_tokens = ?usage.cache_write_input_tokens,
        output_tokens = ?usage.output_tokens,
        reasoning_tokens = ?usage.reasoning_tokens,
        total_tokens = ?usage.total_tokens,
        predicted_input_tokens = ?measurement.map(|measurement| measurement.tokens),
        event_code = "orchestrator.model_usage.persisted",
        "Provider model usage persisted"
    );
    Ok(())
}

pub(in crate::orchestrator::orchestrator) fn reasoning_continuation_prompt(
    summaries: &[String],
    has_provider_continuation: bool,
) -> String {
    if summaries.is_empty() && !has_provider_continuation {
        return "The previous physical model request ended before a complete response was available. No tool calls from that incomplete request were executed. Continue the same task using the current Context. If a tool call is needed, generate its complete name and arguments again; never assume partial tool parameters were executed. Otherwise produce the final answer using the active response format. Do not repeat completed work from earlier requests.".to_string();
    }
    let reasoning = summaries
        .iter()
        .enumerate()
        .map(|(index, summary)| {
            format!(
                "<reasoning_segment index=\"{}\">\n{}\n</reasoning_segment>",
                index + 1,
                summary
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let prior_progress = if has_provider_continuation {
        "<provider_continuation>The Runtime attached the Provider-native reasoning continuation state in the request protocol; this state is neither a user message nor visible assistant content.</provider_continuation>".to_string()
    } else {
        format!("<previous_reasoning>\n{reasoning}\n</previous_reasoning>")
    };
    format!(
        "The previous physical model request produced reasoning progress but no committable content or tool calls. The Runtime restored the available reasoning state in order; it is neither a user message nor assistant content already sent to the user. Continue from that progress without repeating the analysis from the beginning. After reasoning is complete, produce one valid work/return boundary: return non-empty final content using the active response format and its enabled annotation contract, execute the required work tool calls, or call no_reply as the only work/control call when no message is genuinely needed. Enabled annotation fields are not another work boundary.\n\n{prior_progress}"
    )
}

pub(in crate::orchestrator::orchestrator) fn append_reasoning_continuation_input(
    messages: &mut Vec<Message>,
    provider_continuations: &[ProviderContinuation],
    provider_continuation_chain_complete: bool,
    reasoning_history: &[String],
    public_text: &str,
) -> Result<(), DynError> {
    if provider_continuation_chain_complete && !provider_continuations.is_empty() {
        let anthropic_text = provider_continuations
            .iter()
            .map(|continuation| match continuation {
                ProviderContinuation::AnthropicMessages { blocks } => {
                    anthropic_reasoning_history_text(blocks)
                }
                _ => None,
            })
            .collect::<Option<Vec<_>>>();
        if let Some(parts) = anthropic_text.filter(|parts| parts.concat() == public_text) {
            let mut has_public_prefix = false;
            for (continuation, text) in provider_continuations.iter().zip(parts) {
                messages.push(provider_continuation_message(continuation.clone())?);
                has_public_prefix |= !text.is_empty();
                messages.push(reasoning_history_message("assistant", text));
                // Keep the user instruction from each preceding recovery
                // request in place. Rebuilding as consecutive assistant
                // messages edits the prefix to which later blocks are bound.
                let mut prompt = reasoning_continuation_prompt(&[], true);
                if has_public_prefix {
                    prompt.push_str("\n\n");
                    prompt.push_str("Continue after the partial assistant text in the preceding turns without repeating it. Runtime joins the saved text with the remaining body. A frozen structured business output must still be returned in full.");
                }
                messages.push(reasoning_history_message("user", prompt));
            }
            return Ok(());
        }
    }
    // In manually managed Responses history, every prior response output item
    // must be replayed. The complete available portable-summary history is
    // the fallback for a chain with a missing item or a model switch, but must
    // not be sent beside a complete native chain because that double-encodes
    // the same reasoning.
    // Chat-compatible reasoning belongs on an assistant message even when no
    // tool completed. Do not replay truncated tool calls or invent tool results.
    // This preserves native reasoning without putting it in visible content.
    let chat = provider_continuations
        .iter()
        .all(|continuation| matches!(continuation, ProviderContinuation::OpenaiChat { .. }));
    let responses = provider_continuations
        .iter()
        .all(|continuation| matches!(continuation, ProviderContinuation::OpenaiResponses { .. }));
    let use_provider_continuations = provider_continuation_chain_complete
        && !provider_continuations.is_empty()
        && (chat || responses);
    let chat = use_provider_continuations && chat;
    if use_provider_continuations {
        for (index, continuation) in provider_continuations.iter().enumerate() {
            messages.push(provider_continuation_message(continuation.clone())?);
            if chat {
                messages.push(Message {
                    role: "assistant".into(),
                    content: if index + 1 == provider_continuations.len() {
                        public_text.into()
                    } else {
                        String::new()
                    },
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                });
            }
        }
    }
    if !chat && !public_text.is_empty() {
        messages.push(Message {
            role: "assistant".into(),
            content: public_text.into(),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
    }
    let mut prompt = reasoning_continuation_prompt(reasoning_history, use_provider_continuations);
    if !public_text.is_empty() {
        prompt.push_str("\n\n");
        prompt.push_str(interrupted_text_continuation_prompt());
    }
    messages.push(Message {
        role: "user".to_string(),
        content: prompt,
        name: None,
        tool_call_id: None,
        tool_calls: None,
    });
    Ok(())
}

pub(in crate::orchestrator::orchestrator) fn reasoning_history_message(
    role: &str,
    content: String,
) -> Message {
    Message {
        role: role.into(),
        content,
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }
}

pub(in crate::orchestrator::orchestrator) fn response_protocol_snapshot(
    response: &crate::llm::Response,
) -> serde_json::Value {
    let content_chars = response.content.chars().count();
    let content_truncated = content_chars > RESPONSE_PROTOCOL_CONTENT_PREVIEW_CHARS;
    let mut content = response
        .content
        .chars()
        .take(RESPONSE_PROTOCOL_CONTENT_PREVIEW_CHARS)
        .collect::<String>();
    if content_truncated {
        content.push_str(&format!(
            "\n… <content preview truncated; {content_chars} characters total>"
        ));
    }
    let tool_calls = response
        .tool_calls
        .iter()
        .take(RESPONSE_PROTOCOL_TOOL_CALL_LIMIT)
        .map(tool_call_activity_preview)
        .collect::<Vec<_>>();
    json!({
        "content": content,
        "content_chars": content_chars,
        "content_truncated": content_truncated,
        "tool_call_count": response.tool_calls.len(),
        "tool_calls_truncated": response.tool_calls.len() > RESPONSE_PROTOCOL_TOOL_CALL_LIMIT,
        "tool_calls": tool_calls,
    })
}

pub(in crate::orchestrator::orchestrator) fn response_protocol_correction_prompt(
    reason: &str,
    response: Option<&crate::llm::Response>,
    has_provider_continuation: bool,
) -> String {
    let rejected_output = response
        .map(response_protocol_snapshot)
        .and_then(|snapshot| serde_json::to_string(&snapshot).ok())
        .unwrap_or_else(|| r#"{"content":"","tool_calls":[]}"#.to_string());
    let continuation = if has_provider_continuation {
        "The Runtime also restored the Provider-native reasoning continuation immediately before this instruction. Continue from it; do not restart the analysis."
    } else {
        "No independently replayable Provider-native reasoning continuation is available for this retry."
    };
    format!(
        "The previous model output was rejected by the Runtime response protocol. None of its work calls was executed and none of its ordinary content was committed as a final reply; any streamed text remained provisional.\n\n<rejection_reason>\n{reason}\n</rejection_reason>\n\n<rejected_model_output>\n{rejected_output}\n</rejected_model_output>\n\n{continuation}\nCorrect only the response boundary while preserving the intended action and frozen Session IO output definition. Choose exactly one valid work/return form:\n1. To reply: return the complete original body without work proposals.\n2. To act: propose the required work tool(s) in the frozen carrier, without no_reply.\n3. To send nothing: propose no_reply exactly once with mode=\"silent\"; optional ordinary text is progress.\n4. To yield for a Runtime-verifiable nonterminal event: propose no_reply exactly once with mode=\"wait\" and optional finite wait_secs (default 60), with optional ordinary progress text.\nDo not combine no_reply with another work/control tool; an unbounded wait is not supported. Native_v3 annotations belong to the SAME actual native work call; the original text/typed body is the native message, never an answer wrapper or companion call. Historical explicit outputs keep their frozen fields. Missing display metadata does not require a retry."
    )
}

pub(in crate::orchestrator::orchestrator) fn append_response_protocol_correction_input(
    messages: &mut Vec<Message>,
    provider_continuation: Option<&ProviderContinuation>,
    response: Option<&crate::llm::Response>,
    reason: &str,
) -> Result<(), DynError> {
    // Responses reasoning items are self-contained and can be replayed before
    // a correction instruction. Chat reasoning_content is only legal on the
    // assistant tool-call message it belongs to; the rejected tool call has
    // deliberately not been committed, so replaying that envelope would make
    // the request claim an action happened when it did not.
    let has_provider_continuation =
        if let Some(continuation @ ProviderContinuation::OpenaiResponses { .. }) =
            provider_continuation
        {
            messages.push(provider_continuation_message(continuation.clone())?);
            true
        } else {
            false
        };
    messages.push(Message {
        role: "user".to_string(),
        content: response_protocol_correction_prompt(reason, response, has_provider_continuation),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    });
    Ok(())
}

pub(in crate::orchestrator::orchestrator) fn interrupted_text_continuation_prompt() -> &'static str
{
    "The previous assistant content was only partially transmitted when the Provider stream was interrupted. The Runtime preserved that fragment and supplied it as the immediately preceding assistant message. Continue the same response from the interruption point without restarting or repeating content already provided. Return only the remaining body when ordinary output is admitted; Runtime assembles it with the saved prefix. If the admitted output is ordinary text, return that body suffix normally. A frozen structured business output must instead return its complete declared value. Native work annotations stay on the actual work call, not in the body suffix or a companion call. Historical explicit outputs retain their frozen fields. Missing annotations never cause another model request."
}
