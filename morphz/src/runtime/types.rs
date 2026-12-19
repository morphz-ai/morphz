use super::*;

pub type RuntimeError = Box<dyn std::error::Error + Send + Sync>;

pub(crate) enum EdgeSecretMaterializationError {
    NotFound(String),
    Forbidden(String),
    Internal(RuntimeError),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ContextTokenBudgetUpdate {
    Updated(ContextTokenBudget),
    Conflict(ContextTokenBudget),
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ContextCapabilityBindingUpdate {
    Updated(ContextCapabilityBindingRecord),
    Conflict(ContextCapabilityBindingRecord),
    NotFound,
}

pub(in crate::runtime) fn resolve_model_context_capacity(
    config: &AppConfig,
    model: &str,
) -> ModelContextCapacity {
    let legacy_provider_id = config.llm.provider.clone();
    let legacy_profile = legacy_provider_id
        .as_deref()
        .and_then(|provider_id| config.providers.get(provider_id))
        .and_then(|provider| provider.models.get(model));
    let routed = EffectiveProviderCatalog::from_config(config)
        .ok()
        .and_then(|catalog| {
            let (_, route) = catalog.resolve_route(model).ok()?;
            let candidates = route
                .candidates
                .iter()
                .filter_map(|candidate| {
                    catalog
                        .provider_instances
                        .get(&candidate.provider)
                        .map(|provider| {
                            (
                                candidate.provider.clone(),
                                provider.models.get(&candidate.model).cloned(),
                            )
                        })
                })
                .collect::<Vec<_>>();
            (!candidates.is_empty()).then_some(candidates)
        });
    let fallback = config.orchestrator.context_hard_token_limit.max(1);
    let (provider_id, prompt_token_limit, context_window_tokens, max_output_tokens, source) =
        if let Some(candidates) = routed {
            let provider_id = candidates
                .iter()
                .map(|(provider_id, _)| provider_id)
                .all(|provider_id| provider_id == &candidates[0].0)
                .then(|| candidates[0].0.clone());
            let prompt_token_limit = candidates
                .iter()
                .map(|(_, profile)| {
                    profile
                        .as_ref()
                        .and_then(|profile| {
                            profile.prompt_token_limit_for_request(config.llm.max_output_tokens)
                        })
                        .unwrap_or(fallback)
                })
                .min()
                .unwrap_or(fallback)
                .max(1);
            let all_context_windows = candidates
                .iter()
                .map(|(_, profile)| {
                    profile
                        .as_ref()
                        .and_then(|profile| profile.context_window_tokens)
                })
                .collect::<Option<Vec<_>>>();
            let all_output_limits = candidates
                .iter()
                .map(|(_, profile)| {
                    profile
                        .as_ref()
                        .and_then(|profile| {
                            profile.output_token_budget(config.llm.max_output_tokens)
                        })
                        .or(config.llm.max_output_tokens.map(|value| value as usize))
                })
                .collect::<Option<Vec<_>>>();
            let configured = candidates.iter().any(|(_, profile)| {
                profile
                    .as_ref()
                    .and_then(|profile| {
                        profile.prompt_token_limit_for_request(config.llm.max_output_tokens)
                    })
                    .is_some()
            });
            (
                provider_id,
                prompt_token_limit,
                all_context_windows.and_then(|values| values.into_iter().min()),
                all_output_limits.and_then(|values| values.into_iter().min()),
                if configured {
                    "provider-route-model-config"
                } else {
                    "runtime-default"
                },
            )
        } else {
            let configured_prompt_token_limit = legacy_profile.and_then(|profile| {
                profile.prompt_token_limit_for_request(config.llm.max_output_tokens)
            });
            (
                legacy_provider_id,
                configured_prompt_token_limit.unwrap_or(fallback).max(1),
                legacy_profile.and_then(|profile| profile.context_window_tokens),
                legacy_profile
                    .and_then(|profile| profile.output_token_budget(config.llm.max_output_tokens))
                    .or(config.llm.max_output_tokens.map(|value| value as usize)),
                if configured_prompt_token_limit.is_some() {
                    "provider-model-config"
                } else {
                    "runtime-default"
                },
            )
        };
    ModelContextCapacity {
        provider: provider_id,
        model: model.to_string(),
        prompt_token_limit,
        context_window_tokens,
        max_output_tokens,
        source: source.to_string(),
    }
}

pub(in crate::runtime) fn resolve_model_context_capacities(
    config: &AppConfig,
) -> HashMap<String, ModelContextCapacity> {
    let mut models = config.llm.models.clone();
    models.push(config.llm.model.clone());
    models.extend(config.model_routes.keys().cloned());
    models.sort();
    models.dedup();
    models
        .into_iter()
        .filter(|model| !model.trim().is_empty())
        .map(|model| {
            let capacity = resolve_model_context_capacity(config, &model);
            (model, capacity)
        })
        .collect()
}

pub(in crate::runtime) static RUNTIME_ID_COUNTER: AtomicU64 = AtomicU64::new(0);
pub(in crate::runtime) const RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID: &str = "runtime-default";
pub(in crate::runtime) const ARTIFACT_TRANSFER_EXECUTOR_KIND: &str = "artifact_transfer";
pub(in crate::runtime) const ARTIFACT_TRANSFER_REQUEST_TOPIC: &str =
    "runtime/artifact_transfer_requested";
pub(in crate::runtime) const ARTIFACT_TRANSFER_PROGRESS_TOPIC: &str =
    "runtime/artifact_transfer_progress";
pub(in crate::runtime) const ARTIFACT_TRANSFER_COMPLETED_TOPIC: &str =
    "runtime/artifact_transfer_completed";
pub(in crate::runtime) const ARTIFACT_TRANSFER_FAILED_TOPIC: &str =
    "runtime/artifact_transfer_failed";
pub(in crate::runtime) const ARTIFACT_TRANSFER_CANCELLED_TOPIC: &str =
    "runtime/artifact_transfer_cancelled";
pub(in crate::runtime) const ARTIFACT_TRANSFER_WORKER_LEASE_SECS: i64 = 300;
/// Scheduler board history is a bounded projection. Exact, unbounded history
/// remains available through `thread_detail` when an operator opens a Thread.
pub(in crate::runtime) const SCHEDULER_TERMINAL_ACTIVATIONS_PER_THREAD: usize = 32;

#[cfg(test)]
pub(in crate::runtime) async fn prepare_message_attachments(
    configured_root: &str,
    workspace_root: Option<&std::path::Path>,
    model_input: &crate::config::ModelInputConfig,
    session_id: &str,
    event_id: &str,
    attachments: Vec<crate::sdk::MessageAttachmentInput>,
) -> Result<crate::model_input::PreparedMessageAttachments, RuntimeError> {
    crate::model_input::prepare_message_input_attachments_for_workspace(
        configured_root,
        workspace_root,
        session_id,
        event_id,
        attachments,
        model_input.import_limits(),
    )
    .await
}

pub(in crate::runtime) async fn discard_message_attachments(
    prepared: crate::model_input::PreparedMessageAttachments,
    event_id: &str,
) {
    if let Err(error) = prepared.discard().await {
        // The pending manifest intentionally remains authoritative when a
        // best-effort discard fails; startup recovery will retry it.
        tracing::warn!(
            event_id,
            error = %error,
            event_code = "runtime.message_attachment_discard_failed",
            "Failed to discard message attachments; startup recovery will retry"
        );
    }
}

pub(in crate::runtime) struct ArtifactTransferExecutionIdentity {
    pub(in crate::runtime) event_id: String,
    pub(in crate::runtime) thread_id: String,
    pub(in crate::runtime) activation_id: String,
    pub(in crate::runtime) tool_call_id: String,
    pub(in crate::runtime) job_id: String,
}

pub(in crate::runtime) fn artifact_transfer_execution_identity(
    principal_id: &str,
    session_id: &str,
    transfer_id: &str,
) -> ArtifactTransferExecutionIdentity {
    let mut digest = Sha256::new();
    digest.update(b"morphz.artifact-transfer.execution.v1\0");
    for value in [principal_id, session_id, transfer_id] {
        digest.update((value.len() as u64).to_be_bytes());
        digest.update(value.as_bytes());
    }
    let key = format!("{:x}", digest.finalize());
    let activation_id = format!("activation_artifact_{key}");
    let tool_call_id = format!("call_artifact_{key}");
    let job_id = crate::execution::deterministic_job_id(&activation_id, &tool_call_id)
        .expect("artifact identity components are non-empty");
    ArtifactTransferExecutionIdentity {
        event_id: format!("artifact_transfer_requested_{key}"),
        thread_id: format!("thread_artifact_{key}"),
        activation_id,
        tool_call_id,
        job_id,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeIdentity {
    pub agent_id: String,
    pub context_id: String,
    #[serde(default = "default_runtime_principal_id")]
    pub principal_id: String,
}

pub(in crate::runtime) fn default_runtime_principal_id() -> String {
    "principal-default".to_string()
}

/// Durable operator disposition for one exact revision of a derived attention
/// fact. The underlying scheduler authority remains unchanged: acknowledging a
/// failure only removes that exact fingerprint from the operator inbox. A new
/// source revision produces a new fingerprint and therefore reopens attention.
pub type AttentionAcknowledgement = AttentionAcknowledgementRecord;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AttentionAcknowledgementsPage {
    pub acknowledgements: Vec<AttentionAcknowledgement>,
    pub latest_sequence: u64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcknowledgeAttentionCommand {
    pub key: String,
    pub source_kind: String,
    pub source_id: String,
    pub source_revision: u64,
    pub rationale: Option<String>,
}

pub(in crate::runtime) fn model_usage_record_from_event(event: Event) -> Option<ModelUsageRecord> {
    let payload = &event.payload;
    let model_binding: Option<ModelAttemptBinding> = payload
        .get("model_binding")
        .and_then(|value| serde_json::from_value(value.clone()).ok());
    let mut usage: ModelUsage = serde_json::from_value(payload.get("usage")?.clone()).ok()?;
    if model_binding
        .as_ref()
        .is_some_and(|b| b.protocol == "gemini-content")
    {
        crate::provider::gemini_usage::GeminiUsage::project_record(&mut usage);
    }
    Some(ModelUsageRecord {
        root_turn_id: payload
            .get("root_turn_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        charge_recorded: payload.contains_key("charge"),
        charge: payload
            .get("charge")
            .and_then(|v| serde_json::from_value(v.clone()).ok()),
        context_shadow: payload
            .get("context_shadow")
            .and_then(|v| serde_json::from_value(v.clone()).ok()),
        event_id: event.id,
        sequence: event.sequence,
        timestamp: event.timestamp,
        context_id: payload.get("context_id")?.as_str()?.to_string(),
        session_id: payload.get("session_id")?.as_str()?.to_string(),
        attempt_id: payload.get("attempt_id")?.as_str()?.to_string(),
        model: payload
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string),
        model_binding,
        usage,
        predicted_input_tokens: payload
            .get("predicted_input_tokens")
            .and_then(Value::as_u64),
        local_base_estimate_tokens: payload
            .get("local_base_estimate_tokens")
            .and_then(Value::as_u64),
        counter_source: payload
            .get("counter_source")
            .and_then(Value::as_str)
            .map(str::to_string),
        counter_accuracy: payload
            .get("counter_accuracy")
            .and_then(Value::as_str)
            .map(str::to_string),
        thread_id: payload
            .get("thread_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        activation_id: payload
            .get("activation_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        objective_id: payload
            .get("objective_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        cost: None,
    })
}

fn currency_cost(charge: &crate::context_economics::Charge) -> Option<ModelUsageCost> {
    let crate::context_economics::Unit::Currency(currency) = &charge.unit else {
        return None;
    };
    Some(ModelUsageCost {
        amount: charge.amount,
        currency: currency.clone(),
        pricing_version: charge.version.clone(),
    })
}
pub(in crate::runtime) fn calculate_model_usage_cost(
    pricing: &crate::config::UsagePricingConfig,
    model: Option<&str>,
    usage: &ModelUsage,
) -> Option<ModelUsageCost> {
    currency_cost(&pricing.charge("", model?, usage)?)
}

/// Bounded, authoritative summary used by every Context-level product surface.
/// The overview deliberately contains projections and aggregate counts rather
/// than the unbounded Event History or the full Context Encoding S-expression.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextOverview {
    pub context: CognitiveContextRecord,
    pub agent: Option<AgentRecord>,
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub active_session_id: Option<String>,
    pub sessions: Vec<ProjectedSession>,
    pub working_set: Option<SessionWorkingSetView>,
    pub mind_revision: u64,
    pub active_frames: usize,
    pub retiring_frames: usize,
    pub retired_items: usize,
    pub pressure: Option<ContextPressure>,
    /// Latest full-Prompt component attribution. Values are estimates; exact
    /// Provider accounting is exposed separately through ModelUsage records.
    pub attribution: Option<ContextAttribution>,
    pub objective_status_counts: BTreeMap<String, u64>,
    pub scheduler: SchedulerSummary,
}

/// Bounded operator query for the Runtime-wide command board.
///
/// This is intentionally independent from `ContextOverviewQuery`: the global
/// overview may span a very large tenant directory, so both axes are bounded
/// before any projection rows are materialized.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewQuery {
    pub include_archived: bool,
    pub context_limit: Option<usize>,
    pub sessions_per_context: Option<usize>,
    /// Optional operator drill-down. When present, the Runtime projects only
    /// this Context so the Dashboard can expand its Session cards without
    /// increasing the global command-board fan-out.
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeSessionState {
    NeedsAttention,
    WaitingUser,
    Running,
    Queued,
    Paused,
    Waiting,
    Idle,
}

impl RuntimeSessionState {
    pub(in crate::runtime) fn priority(self) -> u8 {
        match self {
            Self::NeedsAttention => 6,
            Self::WaitingUser => 5,
            Self::Running => 4,
            Self::Queued => 3,
            Self::Paused => 2,
            Self::Waiting => 1,
            Self::Idle => 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewThread {
    pub intent: Option<String>,
    pub id: String,
    pub revision: u64,
    pub generation: u64,
    pub kind: ThreadKind,
    pub lifecycle: ThreadLifecycle,
    pub phase: ThreadPhase,
    pub state: RuntimeSessionState,
    pub control_state: ThreadControlState,
    pub supervision: ThreadSupervision,
    pub objective_id: Option<String>,
    pub target_id: Option<String>,
    pub activations: Vec<RuntimeOverviewActivation>,
    pub execution_jobs: Vec<RuntimeOverviewExecutionJob>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewActivation {
    pub id: String,
    pub status: ThreadActivationStatus,
    pub trigger_kind: String,
    pub parent_activation_id: Option<String>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewExecutionJob {
    pub id: String,
    pub activation_id: String,
    pub thread_id: String,
    pub status: ExecutionJobStatus,
    pub tool_name: String,
    pub target_id: String,
    pub progress_ref: Option<String>,
    pub error: Option<String>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_due_at: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewObjective {
    pub id: String,
    pub coordinator_session_id: String,
    pub delivery_session_id: String,
    pub stated_objective: String,
    pub status: ObjectiveStatus,
    pub state: RuntimeSessionState,
    pub status_reason: Option<String>,
    pub wait_condition: Option<ObjectiveWaitCondition>,
    pub revision: u64,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewSession {
    pub session: SessionRecord,
    pub principal_ids: Vec<String>,
    #[serde(default)]
    pub principal_count: usize,
    pub state: RuntimeSessionState,
    pub attention_required: bool,
    pub pending_dialogue_turns: usize,
    pub open_thread_count: usize,
    pub running_activation_count: usize,
    pub active_execution_job_count: usize,
    pub objectives: Vec<RuntimeOverviewObjective>,
    pub threads: Vec<RuntimeOverviewThread>,
    /// Every active physical Job in the Session, including asynchronous Jobs
    /// whose causal Thread has already reached a terminal state.
    pub execution_jobs: Vec<RuntimeOverviewExecutionJob>,
    pub current_thread: Option<RuntimeOverviewThread>,
    pub current_objective: Option<RuntimeOverviewObjective>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewDelegation {
    pub id: String,
    pub parent_context_id: String,
    pub parent_session_id: String,
    pub child_session_id: String,
    pub task: String,
    pub status: DelegationStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewContext {
    pub context: CognitiveContextRecord,
    pub mind_revision: Option<u64>,
    pub delegation: Option<RuntimeOverviewDelegation>,
    pub active_session_count: u64,
    pub total_session_count: u64,
    pub hidden_session_count: u64,
    pub objective_count: usize,
    pub open_thread_count: usize,
    pub running_activation_count: usize,
    pub active_execution_job_count: usize,
    pub attention_count: usize,
    pub last_activity_at: chrono::DateTime<chrono::Utc>,
    pub sessions: Vec<RuntimeOverviewSession>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverviewSummary {
    pub contexts: usize,
    pub active_sessions: u64,
    pub total_sessions: u64,
    pub objectives: usize,
    pub open_threads: usize,
    pub running_activations: usize,
    pub active_execution_jobs: usize,
    pub waiting: usize,
    pub queued: usize,
    pub paused: usize,
    pub attention_required: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeOverview {
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub summary: RuntimeOverviewSummary,
    pub contexts: Vec<RuntimeOverviewContext>,
    pub has_more_contexts: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContextOverviewQuery {
    pub active_session_id: Option<String>,
    /// A caller which requests the complete Scheduler aggregate in parallel
    /// can omit this duplicate projection. `None` preserves the authoritative
    /// summary for SDK compatibility.
    pub include_scheduler_summary: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageRecord {
    #[serde(default)]
    pub root_turn_id: Option<String>,
    #[serde(default)]
    pub charge_recorded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charge: Option<crate::context_economics::Charge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_shadow: Option<crate::context_economics::Decision>,
    pub event_id: String,
    pub sequence: Option<u64>,
    pub timestamp: chrono::DateTime<chrono::Utc>,
    pub context_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub model: Option<String>,
    /// Immutable physical routing identity captured before the Provider
    /// request started. Legacy usage events may not contain this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_binding: Option<ModelAttemptBinding>,
    pub usage: ModelUsage,
    pub predicted_input_tokens: Option<u64>,
    pub local_base_estimate_tokens: Option<u64>,
    pub counter_source: Option<String>,
    pub counter_accuracy: Option<String>,
    pub thread_id: Option<String>,
    pub activation_id: Option<String>,
    pub objective_id: Option<String>,
    pub cost: Option<ModelUsageCost>,
}

impl ModelUsageRecord {
    pub(super) fn price(&mut self, pricing: &crate::config::UsagePricingConfig) {
        self.cost = if self.charge_recorded {
            self.charge
                .as_ref()
                .filter(|charge| charge.verify(&self.usage))
                .and_then(currency_cost)
        } else {
            let model = self
                .model_binding
                .as_ref()
                .map(|b| b.physical_model.as_str())
                .or(self.model.as_deref());
            calculate_model_usage_cost(pricing, model, &self.usage)
        };
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelUsageCost {
    pub amount: f64,
    pub currency: String,
    pub pricing_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelUsageCostTotal {
    pub amount: f64,
    pub currency: String,
    pub pricing_version: String,
    pub priced_attempts: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelUsageTotals {
    pub attempts: u64,
    pub input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelUsageQuery {
    pub session_id: Option<String>,
    pub before_sequence: Option<u64>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsagePage {
    pub records: Vec<ModelUsageRecord>,
    pub totals: ModelUsageTotals,
    pub cost_totals: Vec<ModelUsageCostTotal>,
    pub next_before_sequence: Option<u64>,
}

/// One bounded causal Thread inspector. Scheduler lists and inspectors use
/// this same type so an Execution Job can never become a global, ownerless row.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadDetail {
    pub collections_loaded: bool,
    #[serde(default)]
    pub continuations: Vec<crate::memory::inspection_page::ThreadInspectionContinuation>,
    pub context_id: String,
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub snapshot: SchedulerThreadSnapshot,
    /// Durable Model Attempt transitions and provider-authored reasoning
    /// summaries causally routed to this Thread. Ephemeral deltas remain on
    /// the live stream and are intentionally absent from this aggregate.
    pub model_attempt_events: Vec<Event>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadInspectionView {
    pub thread: ThreadRecord,
    pub page: crate::memory::inspection_page::ThreadInspectionPage,
    pub jobs: Vec<SchedulerJobSnapshot>,
    pub activation_snapshots: Vec<SchedulerActivationSnapshot>,
    pub continuations: Vec<crate::memory::inspection_page::ThreadInspectionContinuation>,
}

/// Runtime-owned immutable provenance, not a permission grant. A Host must
/// still recheck the initiating Human's current membership and object access.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ThreadInputSource {
    Input {
        input_event: Event,
        root_thread_id: Option<String>,
    },
    DelegatedInput {
        input_event: Event,
        origin_session_id: String,
        origin_context_id: String,
    },
    Schedule {
        schedule_id: String,
        source_turn_id: String,
        root_thread_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadInputSourceView {
    pub thread: crate::memory::ThreadRecord,
    pub source: Option<ThreadInputSource>,
}

pub(in crate::runtime) enum ThreadOrigin {
    Input {
        source: SchedulerSource,
        root_thread_id: Option<String>,
    },
    Schedule {
        schedule_id: String,
        source_turn_id: String,
        root_thread_id: String,
    },
}

pub(in crate::runtime) fn input_matches_thread_scope(event: &Event, thread: &ThreadRecord) -> bool {
    let field = |name: &str| event.payload.get(name).and_then(serde_json::Value::as_str);
    crate::event::is_input_event(event)
        && field("context_id") == Some(thread.context_id.as_str())
        && field("session_id") == Some(thread.session_id.as_str())
        && thread
            .initiating_principal_id
            .as_deref()
            .is_none_or(|principal| field("principal_id") == Some(principal))
}

/// Minimal immutable lineage facts, not Thread bodies or physical Job data.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadFamilyMember {
    pub id: String,
    pub session_id: String,
    pub context_id: String,
    pub root_turn_id: String,
    pub parent_thread_id: Option<String>,
    pub revision: u64,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadFamily {
    pub session_id: String,
    pub context_id: String,
    pub selected_thread_id: String,
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub threads: Vec<ThreadFamilyMember>,
    pub limit: usize,
    pub has_more: bool,
}

/// Transport-neutral Event History query. Payload identity/causal filters are kept in
/// this public contract even while a backend may satisfy them through a
/// bounded post-filter; the response makes that scan boundary explicit.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EventHistoryQuery {
    pub context_id: String,
    pub session_id: Option<String>,
    pub principal_id: Option<String>,
    pub thread_id: Option<String>,
    pub activation_id: Option<String>,
    pub actor: Option<String>,
    pub event_type: Option<String>,
    pub topic: Option<String>,
    pub search_query: Option<String>,
    pub after_sequence: Option<u64>,
    pub before_sequence: Option<u64>,
    pub start_time: Option<chrono::DateTime<chrono::Utc>>,
    pub end_time: Option<chrono::DateTime<chrono::Utc>>,
    pub limit: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventHistoryPage {
    pub context_id: String,
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub events: Vec<Event>,
    pub scanned_count: usize,
    pub scan_exhaustive: bool,
    pub next_after_sequence: Option<u64>,
    pub next_before_sequence: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeStatus {
    pub generated_at: chrono::DateTime<chrono::Utc>,
    pub started: bool,
    pub uptime_seconds: u64,
    pub recovery: RuntimeRecoveryStatus,
    pub version: String,
    pub git_commit: String,
    pub agent_id: String,
    pub context_id: String,
    pub principal_id: String,
    pub model: String,
    pub models: Vec<String>,
    /// Dashboard-facing choices. `id` is the stable route value submitted
    /// back to Runtime; `label` and `physical_models` contain only actual
    /// enabled physical models, never an operator alias presented as a model.
    #[serde(default)]
    pub model_options: Vec<InferenceModelOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_catalog_error: Option<String>,
    pub provider: Option<String>,
    pub reasoning_effort: Option<String>,
    pub tool_count: usize,
    pub storage: String,
    pub storage_backend: crate::config::StorageBackend,
    pub permission_mode: crate::permission::PermissionMode,
    pub sandbox_mode: SandboxMode,
    pub reviewer: ReviewerKind,
    /// Authoritative host import/request policy used by every ingress and tool
    /// backend. Dashboard consumes this instead of carrying its own constants.
    pub model_input: crate::config::ModelInputConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InferenceModelOption {
    pub id: String,
    pub label: String,
    pub physical_models: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    /// Exact native levels accepted by every currently eligible physical
    /// candidate. `None` means the adapter has not declared an exact
    /// vocabulary; an empty list means the model exposes no effort dial.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_reasoning_efforts: Option<Vec<String>>,
    /// `configured` means the physical model was explicitly enabled in the
    /// managed Provider catalog. `manual` is a direct operator-supplied LLM
    /// model that does not resolve through a managed Model Route.
    pub source: String,
}

pub(in crate::runtime) fn common_supported_reasoning_efforts(
    capabilities: &[Option<Vec<ReasoningEffort>>],
) -> Option<Vec<String>> {
    crate::provider::common_reasoning_efforts(capabilities)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeRecoveryStatus {
    pub preserved_execution_jobs: usize,
    pub recovered_execution_jobs: usize,
    pub requeued_execution_jobs: usize,
    pub lost_execution_jobs: usize,
    pub recovered_background_outboxes: usize,
    pub completed_at: Option<chrono::DateTime<chrono::Utc>>,
}

impl Default for RuntimeIdentity {
    fn default() -> Self {
        Self {
            agent_id: "default-agent".to_string(),
            context_id: "context-default".to_string(),
            principal_id: default_runtime_principal_id(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RuntimeToolPolicy {
    pub context_only: bool,
    pub coding_eval: bool,
}

impl RuntimeToolPolicy {
    pub fn from_environment() -> Self {
        Self {
            context_only: env_flag_enabled("MORPHZ_CONTEXT_EVAL_MODE"),
            coding_eval: env_flag_enabled("MORPHZ_CODING_EVAL_MODE"),
        }
    }
}
