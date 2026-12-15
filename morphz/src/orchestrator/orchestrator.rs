#[path = "supervision_audit.rs"]
mod supervision_audit;
pub(in crate::orchestrator::orchestrator) use crate::activation_admission::{
    ActivationAdmissionController, ActivationAdmissionError, ActivationAdmissionLimits,
    ActivationAdmissionPermit, RestoreQueuedOutcome, SuspendedActivationAdmission,
};
pub(in crate::orchestrator::orchestrator) use crate::admission::{AdmissionClass, AdmissionKey};
pub(in crate::orchestrator::orchestrator) use crate::approval::{
    bind_capability_lease_duration, capability_lease_expires_at, capability_lease_policy_digest,
    capability_lease_scope, capability_lease_was_approved, reusable_capabilities,
    reusable_capabilities_cover, stable_capability_lease_id, without_capability_lease_authority,
    ApprovalDecision, ApprovalRequest, CapabilityLeaseOffer, HumanApprovalHub,
    CAPABILITY_LEASE_APPROVED_RISK_TAG, CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY,
};
pub(in crate::orchestrator::orchestrator) use crate::approval_authority::stable_approval_identity;
pub(in crate::orchestrator::orchestrator) use crate::config::OrchestratorConfig;
pub(in crate::orchestrator::orchestrator) use crate::event::{
    DurableEventDeliveryQueue, Event, InMemoryEventBus, TYPE_AGENT_CALL, TYPE_INFER_REQUEST,
    TYPE_RUNTIME_WAKE, TYPE_SESSION_SIGNAL, TYPE_TOOL_OUTPUT, TYPE_USER_MESSAGE,
};
pub(in crate::orchestrator::orchestrator) use crate::execution::{
    ExecutionJobManager, ExecutionJobSpec, JobClaim, JobHeartbeat, JobOutcome, JobReceipt,
};
pub(in crate::orchestrator::orchestrator) use crate::harness::{
    DomainHarness, HarnessBinding, HarnessRegistry as DomainHarnessRegistry,
};
pub(in crate::orchestrator::orchestrator) use crate::harness_package::{
    load_evaluation_harness_binding, load_objective_harness_binding,
    persist_evaluation_harness_binding, recover_bound_harness,
};
pub(in crate::orchestrator::orchestrator) use crate::llm::{
    anthropic_signed_thinking, attachment_message, model_attachments, model_visible_message_text,
    provider_continuation_message, segmented_model_text, segmented_text_message, Client, Message,
    ModelAttemptBinding, ModelAttemptBindingError, ModelFailure, ModelFailureKind,
    ModelRequestContext, ModelTextPart, ModelUsage, PromptTokenAccuracy, PromptTokenCount,
    ProviderContinuation, SegmentedModelText, ToolDefinition,
};
pub(in crate::orchestrator::orchestrator) use crate::memory::{
    stable_thread_activation_id, stable_thread_id, ActionGroupFilter, ActionGroupMemberRecord,
    ActionGroupMemberStatus, ActionGroupRecord, ActionGroupStore, ActivationOutcomeCommit,
    ApprovalFilter, ApprovalMutation, ApprovalRecord, ApprovalResolution, ApprovalStatus,
    ApprovalStore, CapabilityLeaseFilter, CapabilityLeaseMutation, CapabilityLeaseScope,
    CapabilityLeaseStore, DelegationFilter, DelegationStatus, DeliveryFlushCommit, EventAppend,
    EventStore, ExecutionApprovalMutation, ExecutionApprovalStore, ExecutionJobFilter,
    ExecutionJobRecord, ExecutionJobStatus, ExecutionJobStore, NewActionGroup,
    NewActionGroupMember, NewApprovalRequest, NewCapabilityLease, NewCognitiveContext,
    NewDelegation, NewExecutionJob, NewRuntimeTimer, NewSession, NewThread, NewThreadActivation,
    NewThreadSignal, ObjectiveStatus, ObjectiveWaitCondition, PlanExecutionFilter,
    PlanExecutionMutation, PlanExecutionRecord, PlanExecutionStatus, PlanExecutionWaitKind,
    QueryFilter, RuntimeTimerKind, RuntimeTimerRecord, ScheduleStatus, SessionAttentionState,
    SessionAttentionUpdate, SessionMountKind, SessionRecord, SessionStatus, SessionStore,
    SessionUpdate, ThreadActivationMutation, ThreadActivationRecord, ThreadActivationStatus,
    ThreadControlAction, ThreadGroupFilter, ThreadKind, ThreadLifecycle, ThreadMutation,
    ThreadRecord, ThreadSupervision, ThreadSupervisorKind,
};
pub(in crate::orchestrator::orchestrator) use crate::objective::{
    ObjectiveEvaluationRegistry, ObjectiveSupervisor,
};
pub(in crate::orchestrator::orchestrator) use crate::orchestrator::context::{
    attribute_prompt_components, render_context_delta_observation, ContextEngine,
    ContextObservation, ContextPressure, ContextView, ContextViewManifest, SelectedInputContext,
};
pub(in crate::orchestrator::orchestrator) use crate::orchestrator::context_contract::{
    render_system_contract, render_system_contract_sexpr,
};
pub(in crate::orchestrator::orchestrator) use crate::permission::{
    DurableApprovalGrant, PermissionBroker,
};
pub(in crate::orchestrator::orchestrator) use crate::plan_execution::{
    pending_infer_request_event, PlanArtifactBinding, PlanCallPlanner, PlanDriveReceipt,
    PlanExecutionCoordinator, PlanExecutionResult, PlanExecutionRoute, PlanResumeReceipt,
};
pub(in crate::orchestrator::orchestrator) use crate::response_annotations::{
    self, AnnotationKind, ExecutionFact, ExecutionScope, NormalizationContext,
    PersistedAnnotations, Producer, Protocol as ResponseAnnotationProtocol, TrustedObservation,
};
pub(in crate::orchestrator::orchestrator) use crate::scheduler::{
    SchedulerDependencyFilter, SchedulerDependencyKind, SchedulerDependencyOwnerKind,
    SchedulerDependencyStatus, SchedulerInvariantViolation,
};
pub(in crate::orchestrator::orchestrator) use crate::sexpr::SExpr;
pub(in crate::orchestrator::orchestrator) use crate::timer::{TimerDisposition, TimerEngine};
pub(in crate::orchestrator::orchestrator) use crate::tool::{
    active_background_task_count, active_background_task_count_for_root, BackgroundTaskScheduler,
    Registry, ThreadScheduler, Tool,
};
pub(in crate::orchestrator::orchestrator) use base64::Engine;
pub(in crate::orchestrator::orchestrator) use chrono::{DateTime, Utc};
pub(in crate::orchestrator::orchestrator) use dashmap::DashMap;
pub(in crate::orchestrator::orchestrator) use serde::{Deserialize, Serialize};
pub(in crate::orchestrator::orchestrator) use serde_json::json;
pub(in crate::orchestrator::orchestrator) use sha2::{Digest, Sha256};
pub(in crate::orchestrator::orchestrator) use std::collections::{BTreeSet, HashMap, HashSet};
pub(in crate::orchestrator::orchestrator) use std::path::PathBuf;
pub(in crate::orchestrator::orchestrator) use std::sync::atomic::{
    AtomicU64, AtomicUsize, Ordering,
};
pub(in crate::orchestrator::orchestrator) use std::sync::{Arc, OnceLock};
pub(in crate::orchestrator::orchestrator) use std::time::{Duration, Instant};
pub(in crate::orchestrator::orchestrator) use supervision_audit::SupervisionAuditReport;
pub(in crate::orchestrator::orchestrator) use tokio::sync::{mpsc, oneshot, watch, Mutex, Notify};

pub(in crate::orchestrator::orchestrator) type DynError = Box<dyn std::error::Error + Send + Sync>;

#[path = "approval_wait.rs"]
mod approval_wait;
pub(in crate::orchestrator::orchestrator) use approval_wait::{
    DeferredPlanApproval, ReadyToSuspendApprovalBatch,
};

#[path = "plan_children.rs"]
mod plan_children;
pub(in crate::orchestrator::orchestrator) use plan_children::PlanChildRunners;

#[cfg(test)]
#[path = "delegation_tests.rs"]
mod delegation_tests;

use crate::context_economics::DeltaReason;
use activation::DeltaLookup;

mod activation;
mod approvals;
mod attempt;
mod cognitive_delegation;
mod control_and_context;
mod helpers_and_vm;
mod lifecycle;
mod metrics_and_admission;
mod model_request;
mod model_types;
mod outcomes_and_delivery;
mod plan_and_tools;
mod projection;
mod prompts;
mod recovery_and_delegation;
mod terminal_and_cache;

pub use self::approvals::DurableApprovalServices;
pub(crate) use self::approvals::{
    active_objective_scope_id, applied_execution_job, approval_record_from_mutation,
    approval_resolution_from_decision, build_approval_request_event, build_capability_lease_offer,
    covering_capability_lease_grant, ensure_approved_capability_lease, execution_approval_records,
    restore_approval_request_event, ApprovalRequestEventMeta, CapabilityLeaseOfferScope,
};
pub(in crate::orchestrator::orchestrator) use self::approvals::{
    approval_denied_tool_output, approval_request_event, finish_claimed_physical_job,
    finish_claimed_physical_job_with_outcome, physical_execution_preflight_rejected_tool_output,
    ClaimedExecutionJob, ClaimedPhysicalExecution, PreparedPhysicalExecution, SpawnedToolTask,
    SpawnedToolTaskResult, ToolExecutionOutcome, ToolTaskMetadata,
};
pub(in crate::orchestrator::orchestrator) use self::metrics_and_admission::{
    action_group_reconcile_id, attached_delegation_return_route, dispatch_persisted_tool_handoff,
    is_transient_storage_contention, provider_delivery_retry_delay, scheduler_audit_event,
    ActivationAdmissionSlot, DelegationReturnRoute, DurableEventWriter, DurableEventWriterMetrics,
    DurablePromptUsageAnchor, ModelProviderMetrics, ModelProviderPermit, PlanAdmissionSuspension,
    PromptPressureMeasurement, RuntimeFailureIncident, RuntimeFailureObservation,
    ACTION_GROUP_RECONCILE_DIRTY_BATCH, ACTION_GROUP_RECONCILE_INTERVAL,
    ACTION_GROUP_RECONCILE_PAGE, DELIVERY_KIND_THREAD_DELIVERY, DELIVERY_KIND_TURN_REPLY,
    PENDING_SIGNAL_RECONCILE_BATCH, PENDING_SIGNAL_RECONCILE_INTERVAL, PLAN_RECONCILE_BATCH,
    PLAN_RECONCILE_FALLBACK_INTERVAL, PROVIDER_DELIVERY_BATCH, PROVIDER_DELIVERY_IDLE_INTERVAL,
    RUNTIME_FAILURE_INCIDENT_WINDOW, SUPERVISION_RECONCILE_INTERVAL,
};
pub use self::metrics_and_admission::{
    DurableEventWriterMetricsSnapshot, ModelProviderMetricsSnapshot,
};
pub(in crate::orchestrator::orchestrator) use self::prompts::{
    annotation_raw_tool_calls, annotation_uses_value_effects, append_response_annotation_bundle,
    build_chat_tools, compose_context_sexpr, compose_segmented_context_message,
    configured_system_prompt, context_has_active_work_state, continuation_messages_for_projection,
    derived_thread_kind, event_calls_only_chat_cognitive, failed_harness_entry_result,
    filter_chat_allowed_tools, format_posture_system_prompt, harness_relay_tool_scope,
    is_chat_cognitive_tool, is_dialogue_objective_tool, is_objective_bound_tool,
    model_harness_tool_scope, objective_event_rejection, objective_generation_for_new_thread,
    objective_supervision_matches_state, observation_prefix_fingerprint, plan_infer_tool_scope,
    render_harness_context, replace_context_return_binding,
    required_cognitive_coordination_response, response_tool_calls, restrict_tools_to_scope,
    retain_context_bound_capability_tools, retain_context_maintenance_tools,
    retain_final_reply_control_tools, safety_refusal_recovery_state,
    should_dispatch_runtime_harness_entry, stable_harness_entry_call_id,
    stamp_response_annotation_route, validate_harness_entry_program, ContextTxReceipt,
    EvaluationContextOverlay, RenderedHarnessContext, SafetyRefusalRecoveryState, SessionPosture,
    SystemPromptMode, ToolExecutionOptions, CONTEXT_TX_COOLDOWN_PROMPT,
    CRITICAL_MAINTENANCE_PREVIEW_CHARS, CRITICAL_MAINTENANCE_PROMPT,
    CRITICAL_MAINTENANCE_TRANSACTION_SAFETY_LIMIT, DEFAULT_NO_REPLY_WAIT_SECS,
    EMPTY_RESPONSE_DETAIL, MAINTENANCE_BUDGET_EXHAUSTED_PROMPT, MAX_RESPONSE_PROTOCOL_RETRIES,
    MAX_SAFETY_REFUSAL_RECOVERY_RETRIES, MORPH_TOOL_NAME, NO_REPLY_TOOL_NAME,
    OBJECTIVE_CLOSURE_REVIEW_PROTOCOL_ERROR, OBJECTIVE_FINALIZATION_PROMPT,
    REASONING_ONLY_RESPONSE_REASON, RESPONSE_PROTOCOL_CONTENT_PREVIEW_CHARS,
    RESPONSE_PROTOCOL_TOOL_CALL_LIMIT, SAFETY_REFUSAL_RECOVERY_OBSERVATIONS,
    SAFETY_REFUSAL_RECOVERY_PROMPT, SAFETY_REFUSAL_RECOVERY_TOPIC, SCHEDULE_RECEIPT_PROMPT,
    SOFT_CHECKPOINT_PROMPT, TOOL_ARGUMENT_PREVIEW_CHARS,
};
#[cfg(test)]
pub(in crate::orchestrator::orchestrator) use self::prompts::{
    baseline_system_prompt, cognitive_sexpr_vm_system_prompt, compose_context_encoding,
    harness_entry_callable_tools, render_stable_system_prompt,
    semantic_sexpr_vm_chat_system_prompt, semantic_sexpr_vm_system_prompt,
    AGENT_OWNED_CONTEXT_PROMPT_BASE,
};
pub use self::prompts::{
    production_system_prompt, production_system_prompt_inspection,
    ProductionSystemPromptInspection, BASELINE_SYSTEM_PROMPT_MODE,
    COGNITIVE_SEXPR_VM_SYSTEM_PROMPT_MODE, SEMANTIC_SEXPR_VM_SYSTEM_PROMPT_MODE,
    SYSTEM_PROMPT_MODE_ENV,
};
pub(in crate::orchestrator::orchestrator) use self::{
    helpers_and_vm::*, model_types::*, terminal_and_cache::*,
};

pub struct Orchestrator {
    /// Set once `start` hands over an `Arc<Self>`.
    ///
    /// An `infer` inside a submitted program has to reach the model the way an
    /// ordinary turn does — through `request_model_completion`, with its
    /// provider admission, queueing and deadlines — but it is evaluated inside
    /// a spawned tool task that owns nothing. Threading an `Arc<Self>` down to
    /// it would have meant changing the receiver of the whole attempt path for
    /// a purely mechanical reason; a weak self-reference keeps that surface
    /// untouched and cannot keep the Runtime alive on its own.
    pub(in crate::orchestrator::orchestrator) self_ref:
        std::sync::OnceLock<std::sync::Weak<Orchestrator>>,
    /// Unique owner identity for this Runtime instance. Multiple embedded
    /// Runtimes may share one process and one Store, so a process-wide token
    /// is not a sufficient fencing boundary.
    pub(in crate::orchestrator::orchestrator) runtime_claimant_id: String,
    pub(in crate::orchestrator::orchestrator) bus: Arc<InMemoryEventBus>,
    pub(in crate::orchestrator::orchestrator) store: Arc<dyn EventStore>,
    /// Complete Store authority used by durable Yao PlanExecution. Kept
    /// separate from the read/write EventStore surface so tests may assemble a
    /// deliberately smaller Orchestrator without silently weakening eval.
    pub(in crate::orchestrator::orchestrator) plan_store:
        Option<Arc<dyn crate::memory::RuntimeStore>>,
    /// Sole production mutation facade for scheduler authority. Narrow tests
    /// may omit it while they migrate fixtures; Runtime assembly always
    /// injects the Kernel.
    pub(in crate::orchestrator::orchestrator) scheduler_kernel:
        Option<Arc<crate::scheduler::SchedulerKernel>>,
    pub(in crate::orchestrator::orchestrator) client: Arc<dyn Client>,
    pub(in crate::orchestrator::orchestrator) registry: Arc<Registry>,
    pub(in crate::orchestrator::orchestrator) tool_definitions: Vec<crate::llm::ToolDefinition>,
    pub(in crate::orchestrator::orchestrator) context_engine: Arc<ContextEngine>,
    pub(in crate::orchestrator::orchestrator) observability:
        Arc<crate::observability::Observability>,
    pub(in crate::orchestrator::orchestrator) orchestrator_config: OrchestratorConfig,
    pub(in crate::orchestrator::orchestrator) model_input_config: crate::config::ModelInputConfig,
    pub(crate) economics: std::sync::OnceLock<Arc<crate::context_economics::Monitor>>,
    pub(in crate::orchestrator::orchestrator) event_writer_metrics: Arc<DurableEventWriterMetrics>,
    /// Last full model-request measurement per Context/Session. Rebuilding a
    /// Context Encoding produces a component-only fallback; inspection APIs
    /// must not overwrite the newer full-Prompt measurement with that fallback.
    pub(in crate::orchestrator::orchestrator) prompt_pressure_measurements:
        DashMap<(String, String), PromptPressureMeasurement>,
    /// Last Provider-observed input usage paired with the exact local estimate
    /// of that same attempt. Event restoration makes calibration survive a
    /// process restart; the key prevents one Context, Session or model from
    /// calibrating another.
    pub(in crate::orchestrator::orchestrator) prompt_usage_anchors:
        DashMap<(String, String, String, String), DurablePromptUsageAnchor>,
    pub(in crate::orchestrator::orchestrator) model_provider_metrics: Arc<ModelProviderMetrics>,
    /// Shared outage gate for one physical Provider endpoint/model. Adapter
    /// retries are request-local; this circuit prevents many independent
    /// Activations from amplifying the same outage after those retries fail.
    pub(in crate::orchestrator::orchestrator) provider_circuits:
        DashMap<String, Arc<std::sync::Mutex<ProviderCircuitState>>>,
    /// Resource-availability Events are durable facts, while their dependency
    /// satisfaction handlers may transiently fail after Event commit. Keep a
    /// fair live retry queue; restart recovery re-derives the same work from
    /// pending resource dependencies and a fresh Provider probe.
    pub(in crate::orchestrator::orchestrator) provider_delivery_retries:
        Arc<DurableEventDeliveryQueue>,
    pub(in crate::orchestrator::orchestrator) provider_delivery_wakeup: Arc<Notify>,
    /// Provider-observed Context overflow may be discovered by many
    /// Activations at once. Exactly one owner is allowed to run the semantic
    /// maintenance request; waiters restart from the newer projection after
    /// the owner commits context_tx.
    pub(in crate::orchestrator::orchestrator) context_maintenance_gates:
        DashMap<String, Arc<ContextMaintenanceGate>>,
    /// Concurrent Activations commonly observe the same physical outage. Each
    /// one still needs a terminal control event for Objective reconciliation,
    /// but only the first occurrence in a short incident window should become
    /// a user-visible reply.
    pub(in crate::orchestrator::orchestrator) runtime_failure_incidents:
        DashMap<String, RuntimeFailureIncident>,
    #[doc(hidden)]
    pub model_provider_semaphore: Arc<tokio::sync::Semaphore>,
    pub(in crate::orchestrator::orchestrator) activation_admission: ActivationAdmissionController,
    /// Share the live permit holder with concurrently spawned tool tasks.
    /// A durable Plan may suspend the parent permit while its child Evaluation
    /// runs, then put the reacquired permit back before returning to the
    /// parent attempt.
    pub(in crate::orchestrator::orchestrator) activation_admission_slots:
        DashMap<String, Arc<ActivationAdmissionSlot>>,
    /// One ordered Dialogue Lane per Session. Tool/objective continuations do
    /// not take this lock: after a dialogue turn launches an Execution Thread, later
    /// user messages can still be answered while that work continues.
    pub(in crate::orchestrator::orchestrator) dialogue_thread_gates:
        DashMap<String, Arc<DialogueThreadGate>>,
    /// One evaluator at a time may drain a Thread mailbox. Tool calls may
    /// execute concurrently inside an attempt, but their result/timer/exit
    /// events converge here instead of forking independent model chains.
    pub(in crate::orchestrator::orchestrator) thread_gates: DashMap<String, Arc<Mutex<()>>>,
    pub(in crate::orchestrator::orchestrator) cancellation_epochs:
        DashMap<String, watch::Sender<u64>>,
    pub(in crate::orchestrator::orchestrator) activation_cancellations:
        ActivationCancellationRegistry,
    pub(in crate::orchestrator::orchestrator) active_session_turns:
        DashMap<String, Arc<AtomicUsize>>,
    pub(in crate::orchestrator::orchestrator) activation_routes: DashMap<String, ActivationRoute>,
    /// The newest physical Model Attempt owned by each live Activation.
    /// Activation cancellation drops the evaluation future, so the ordinary
    /// completion path cannot publish that Attempt's terminal transition.
    /// Keeping this process-local pointer lets the cancellation owner close
    /// the exact transient stream before observers wait for a snapshot.
    pub(in crate::orchestrator::orchestrator) active_model_attempts: DashMap<String, String>,
    pub(in crate::orchestrator::orchestrator) cancelled_at: DashMap<String, chrono::DateTime<Utc>>,
    /// Runtime routing identity: a Session is an IO connection inside one
    /// Cognitive Context. This cache is populated from every incoming routed
    /// event and is deliberately separate from the shared Mind state.
    pub(in crate::orchestrator::orchestrator) session_contexts: DashMap<String, String>,
    pub(in crate::orchestrator::orchestrator) session_postures:
        DashMap<String, SessionPostureState>,
    /// Contexts whose scheduler authority changed since the last online
    /// invariant audit. The Event Bus coalesces an arbitrary burst into one
    /// indexed live-state read; an idle Runtime performs no audit query.
    pub(in crate::orchestrator::orchestrator) supervision_audit_dirty_contexts:
        Arc<DashMap<String, ()>>,
    /// Committed scheduler Events wake Plan reconciliation immediately. The
    /// slow fallback exists only for shared-store mutations from another
    /// process and the commit-before-notify crash window.
    pub(in crate::orchestrator::orchestrator) plan_reconcile_wakeup: Arc<Notify>,
    pub(in crate::orchestrator::orchestrator) plan_child_runners: PlanChildRunners,
    pub(in crate::orchestrator::orchestrator) plan_job_reconcile_cursor:
        Mutex<Option<(chrono::DateTime<Utc>, String)>>,
    pub(in crate::orchestrator::orchestrator) plan_evaluation_reconcile_cursor:
        Mutex<Option<(chrono::DateTime<Utc>, String)>>,
    pub(in crate::orchestrator::orchestrator) plan_action_group_reconcile_cursor:
        Mutex<Option<(chrono::DateTime<Utc>, String)>>,
    pub(in crate::orchestrator::orchestrator) plan_program_reconcile_cursor:
        Mutex<Option<(chrono::DateTime<Utc>, String)>>,
    pub(in crate::orchestrator::orchestrator) action_group_reconcile_dirty:
        Arc<DashMap<String, ()>>,
    pub(in crate::orchestrator::orchestrator) action_group_reconcile_wakeup: Arc<Notify>,
    /// Rotating keyset cursor for the slow lost-notification fallback. A
    /// permanently incomplete old Group must not make every 30-second pass
    /// reread the same prefix or starve newer Groups.
    pub(in crate::orchestrator::orchestrator) action_group_reconcile_cursor:
        Mutex<Option<(chrono::DateTime<Utc>, String)>>,
    pub(in crate::orchestrator::orchestrator) delegation_start_lock: Mutex<()>,
    pub(in crate::orchestrator::orchestrator) objective_evaluations:
        Arc<ObjectiveEvaluationRegistry>,
    pub(in crate::orchestrator::orchestrator) objective_supervisor:
        Option<Arc<ObjectiveSupervisor>>,
    /// Scheduler Kernel physical clock. Every Orchestrator has one: terminal
    /// Thread delivery and activation leases are not optional features.
    pub(in crate::orchestrator::orchestrator) timer_engine: Arc<TimerEngine>,
    pub(in crate::orchestrator::orchestrator) thread_scheduler: Option<Arc<ThreadScheduler>>,
    pub(in crate::orchestrator::orchestrator) execution_jobs:
        Option<Arc<ExecutionJobManager<dyn ExecutionJobStore>>>,
    pub(in crate::orchestrator::orchestrator) execution_targets:
        Option<Arc<crate::execution_target::ExecutionTargetDispatcher>>,
    pub(in crate::orchestrator::orchestrator) action_groups: Option<Arc<dyn ActionGroupStore>>,
    pub(in crate::orchestrator::orchestrator) background_scheduler:
        Option<Arc<BackgroundTaskScheduler>>,
    pub(in crate::orchestrator::orchestrator) durable_approvals: Option<DurableApprovalServices>,
    pub(in crate::orchestrator::orchestrator) harness_registry: Arc<DomainHarnessRegistry>,
    pub(in crate::orchestrator::orchestrator) message_attachment_root: PathBuf,
}

#[cfg(test)]
mod tests;
