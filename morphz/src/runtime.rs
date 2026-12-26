#[cfg(test)]
pub(in crate::runtime) use crate::approval::ApprovalRequest;
pub(in crate::runtime) use crate::approval::{
    approved_capability_lease_duration, bind_capability_lease_duration,
    capability_lease_policy_digest, capability_lease_scope_risk_tag,
    without_capability_lease_authority, AiAutoReviewProvider, ApprovalDecision, ApprovalProvider,
    ApprovalScope, CapabilityLeaseOffer, HumanApprovalHub, HumanApprovalProvider,
    PendingHumanApproval, CAPABILITY_LEASE_APPROVED_RISK_TAG,
    CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY,
};

mod delegated_input;
mod execution_model;
mod execution_records;
mod execution_target_info;
pub(crate) mod execution_workspace;
mod scheduler_directory_audit;
mod session_target_file;
pub(crate) use session_target_file::open_regular_file;
pub(crate) mod target_file_links;
mod user_input;
pub use execution_workspace::{ExecutionWorkspaceFile, ExecutionWorkspaceRead};
pub(crate) use session_target_file::FileDeliveryMode;
pub use session_target_file::{
    SessionTargetFileBytes, SessionTargetFileDelivery, SessionTargetFileLocation,
    SessionTargetFileRead, MAX_SESSION_TARGET_FILE_BYTES,
};
mod response_annotation_projection;
mod session_approval;
#[cfg(test)]
#[path = "runtime/thread_evaluation_policy_tests.rs"]
mod thread_evaluation_policy_tests;
pub(in crate::runtime) use crate::artifact::{
    execution_arguments_from_transfer_request, ArtifactTransferProgress, ArtifactTransferRequest,
    ARTIFACT_TRANSFER_TOOL_NAME, CURRENT_ARTIFACT_TRANSFER_PROGRESS,
};
pub(in crate::runtime) use crate::config::{AppConfig, AuthAccountConfig, StorageBackend};
pub(in crate::runtime) use crate::context_tools::{ContextTxTool, RecallTool};
pub(in crate::runtime) use crate::event::{
    Event, InMemoryEventBus, TYPE_INFER_REQUEST, TYPE_TOOL_OUTPUT, TYPE_USER_MESSAGE,
};
pub(in crate::runtime) use crate::execution::{
    ExecutionJobManager, ExecutionJobSpec, JobClaim, JobHeartbeat, JobOutcome, JobReceipt,
};
pub(in crate::runtime) use crate::harness::{
    HarnessBinding, HarnessDescriptor, HarnessRegistry as DomainHarnessRegistry,
};
pub(in crate::runtime) use crate::harness_package::{
    collect_unused_harnesses, load_evaluation_harness_binding, load_objective_harness_binding,
    load_persisted_harness_packages, objective_harness_binding_event, persist_harness_package,
    persist_objective_harness_binding, HarnessPackage,
};
pub(in crate::runtime) use crate::harness_tool::{HarnessListTool, HarnessSelectTool};
pub(in crate::runtime) use crate::identity::{
    IdentityEvidence, IdentityProvider, PrincipalAssertion, StaticIdentityProvider,
};
pub(in crate::runtime) use crate::llm::{
    Client, ModelAttemptBinding, ModelRouteDiagnostic, ModelUsage, ProviderAccountDiagnostic,
    ReasoningEffort,
};
pub(in crate::runtime) use crate::memory::postgres::PostgresStore;
pub(in crate::runtime) use crate::memory::sqlite::SqliteStore;
pub(in crate::runtime) use crate::memory::{
    AgentBootstrapRecord, AgentProviderBindingRecord, AgentProviderBindingSet,
    AgentProviderBindingStore, AgentProviderPolicyMode, AgentRecord, ApprovalMutation,
    ApprovalResolution, ApprovalStore, ArtifactTransferExecutionRecord,
    AttentionAcknowledgementRecord, CapabilityLeaseFilter, CapabilityLeaseMutation,
    CapabilityLeaseRecord, CapabilityLeaseRestriction, CapabilityLeaseScope,
    CognitiveContextRecord, ContextCapabilityBindingMutation, ContextCapabilityBindingRecord,
    ContextStateSummary, ContextTokenBudgetMutation, ContextUpdate, DelegationFilter,
    DelegationRecord, DelegationStatus, DialogueTurnRetryMutation, DialogueTurnRetryRequest,
    EdgeCommandMutation, EdgeCommandOutputChunk, EdgeCommandRecord, EdgeCommandStatus,
    EdgeOutputStream, EventStore, ExecutionApprovalStore, ExecutionJobFilter,
    ExecutionJobMonitorRecord, ExecutionJobRecord, ExecutionJobStatus, ExecutionJobStore,
    ExecutionNodeMutation, ExecutionNodeRecord, ExecutionTargetAuthorizationFilter,
    ExecutionTargetAuthorizationMutation, ExecutionTargetAuthorizationRecord,
    ExecutionTargetFilter, ExecutionTargetMutation, ExecutionTargetRecord,
    ExecutionTargetRegistration, ExecutionTargetStatus, ExecutionTargetStore, MessageClaim,
    MessageDispatchMode, NewAgent, NewArtifactTransferExecution, NewCognitiveContext,
    NewDelegation, NewExecutionNodeChallenge, NewExecutionTargetAuthorization, NewNodePairingCode,
    NewObjective, NewPrincipal, NewSession, NewThread, NewThreadActivation, ObjectiveMutation,
    ObjectiveRecord, ObjectiveStatus, ObjectiveStore, ObjectiveWaitCondition, PairExecutionNode,
    PrincipalDirectoryPage, QueryFilter, RecallDocumentKind, RecallProjectionStore, RuntimeStore,
    ScheduleMutation, ScheduleRecord, SessionContextSharing, SessionPrincipalBinding,
    SessionRecord, SessionStore, SessionTimelineCursor, SessionTimelineItem, SessionUpdate,
    ThreadActivationRecord, ThreadActivationStatus, ThreadControlAction, ThreadControlState,
    ThreadGroupFilter, ThreadKind, ThreadLifecycle, ThreadMutation, ThreadPhase, ThreadRecord,
    ThreadSignalRecord, ThreadSignalStatus, ThreadSupervision, ThreadSupervisorKind, TimerStore,
    TransientStorageRetention,
};
pub(in crate::runtime) use crate::objective::{
    ObjectiveAmendTool, ObjectiveCreateTool, ObjectiveEvaluationRegistry, ObjectiveSupervisor,
    ObjectiveUpdateTool, MODEL_CONFIGURATION_RESOURCE, TYPE_MODEL_CONFIGURATION_CHANGED,
};
pub(in crate::runtime) use crate::orchestrator::context::{
    ContextAttribution, ContextEngine, ContextPressure, ContextRecallService, ContextTokenBudget,
    ContextView, FrameRecallPage, FrameRecallRequest, ModelContextCapacity, ProjectedSession,
    RecallSearchPage, RecallSearchRequest, SessionWorkingSetView,
};
pub(in crate::runtime) use crate::orchestrator::orchestrator::{
    DurableApprovalServices, Orchestrator,
};
pub(in crate::runtime) use crate::permission::{
    ApprovalRequirement, PermissionBroker, PermissionProfile, ReviewerKind, SandboxMode,
};
pub(in crate::runtime) use crate::provider::auth::{
    OAuthAccountMetadata, OAuthLoginChallenge, OAuthLoginCompletion, OAuthLoginProgress,
    ProviderSubscriptionUsage,
};
pub(in crate::runtime) use crate::provider::control::{
    ProviderAccountControlAction, ProviderAccountControlRecord, ProviderControlSnapshot,
};
pub(in crate::runtime) use crate::provider::routing::EffectiveProviderCatalog;
pub(in crate::runtime) use crate::provider::{
    build_configured_client, normalize_reasoning_effort_for_model,
};
pub(in crate::runtime) use crate::scheduler::{
    derive_objective_readiness, KernelResult, SchedulerDependencyFilter, SchedulerDependencyKind,
    SchedulerDependencyOwnerKind, SchedulerDependencyStatus, SchedulerInvariantCode,
    SchedulerInvariantInput, SchedulerInvariantSeverity, SchedulerInvariantViolation,
    SchedulerKernel,
};
pub use crate::scheduler::{
    SchedulerActivationSnapshot, SchedulerAdmissionSnapshot, SchedulerDeliverySnapshot,
    SchedulerDetailBounds, SchedulerExternalOutboxSnapshot, SchedulerJobSnapshot,
    SchedulerObjectiveSnapshot, SchedulerQuery, SchedulerResultSnapshot, SchedulerSnapshot,
    SchedulerSource, SchedulerSummary, SchedulerThreadGroupSnapshot, SchedulerThreadSnapshot,
};
pub(in crate::runtime) use crate::secret_store::{
    ManagedSecret, SecretImportCandidate, SecretScopeKind, SecretStore, SecretUseAuditRecord,
};
pub(in crate::runtime) use crate::timer::TimerEngine;
pub(in crate::runtime) use crate::tool::{
    ApplyPatchTool, BackgroundTaskScheduler, CheckTaskAfterTool, DelegateTool, DevServerTool,
    DiagnosticsTool, EditFileTool, ExecuteCommandTool, GitDiffTool, GitLogTool, GitStatusTool,
    KillTaskTool, ListFilesTool, ListSecretsTool, ListSkillsTool, ListTasksTool, PrincipalTool,
    ReadFileTool, Registry, RequestSecretTool, ScheduleTxTool, SearchTool, SendMessageTool,
    SessionSignalTool, TaskStatusTool, ThreadScheduler, Tool, WriteFileTool,
};
pub use execution_model::ExecutionModel;
pub use execution_records::{
    ExecutionRecordThread, ExecutionRecords, ExecutionRecordsError, ExecutionRecordsQuery,
};
pub use execution_target_info::ExecutionTargetSummary;
pub use response_annotation_projection::{ThreadResponseAnnotations, ThreadStepAnnotation};
pub(in crate::runtime) use serde::{Deserialize, Serialize};
pub(in crate::runtime) use serde_json::{json, Value};
pub use session_approval::{
    SessionApprovalChoice, SessionApprovalCommand, SessionApprovalError, SessionApprovalPage,
    SessionApprovalView,
};
pub(in crate::runtime) use sha2::{Digest, Sha256};
pub(in crate::runtime) use std::collections::{BTreeMap, HashMap, HashSet};
pub(in crate::runtime) use std::fmt::Write as _;
pub(in crate::runtime) use std::path::PathBuf;
pub(in crate::runtime) use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
pub(in crate::runtime) use std::sync::{Arc, RwLock, Weak};

mod builder;
mod control_and_providers;
mod edge_and_artifacts;
mod handles;
mod inspection_and_overview;
mod scheduler_view;
mod sessions_and_objectives;
mod streams_and_ingress;
mod task_cost_watch;
mod threads_and_history;
mod types;

pub use self::builder::MorphzRuntimeBuilder;
pub use self::handles::{AgentHandle, ContextHandle, SessionHandle};
pub use self::streams_and_ingress::{
    DialogueTurnRetryReceipt, MessageIngressError, MessageIngressErrorKind, MessageReceipt,
    RuntimeEventStream, SessionMessageOptions,
};
pub use self::task_cost_watch::TaskCostWatch;
pub(crate) use self::types::EdgeSecretMaterializationError;
pub use self::types::{
    AcknowledgeAttentionCommand, AttentionAcknowledgement, AttentionAcknowledgementsPage,
    ContextCapabilityBindingUpdate, ContextOverview, ContextOverviewQuery,
    ContextTokenBudgetUpdate, EventHistoryPage, EventHistoryQuery, InferenceModelOption,
    ModelUsageCost, ModelUsageCostTotal, ModelUsagePage, ModelUsageQuery, ModelUsageRecord,
    ModelUsageTotals, RuntimeError, RuntimeIdentity, RuntimeOverview, RuntimeOverviewActivation,
    RuntimeOverviewContext, RuntimeOverviewDelegation, RuntimeOverviewExecutionJob,
    RuntimeOverviewObjective, RuntimeOverviewQuery, RuntimeOverviewSession, RuntimeOverviewSummary,
    RuntimeOverviewThread, RuntimeRecoveryStatus, RuntimeSessionState, RuntimeStatus,
    RuntimeToolPolicy, ThreadDetail, ThreadFamily, ThreadFamilyMember, ThreadInputSource,
    ThreadInputSourceView, ThreadInspectionView,
};
use crate::orchestrator::context::cognitive_version::Versions;
pub use crate::orchestrator::context::cognitive_version::{
    CognitiveFork, CognitivePatch, CognitiveRewindReceipt, CognitiveSelection,
    CognitiveSnapshotRef, CognitiveVersion, CognitiveVersionPage, CognitiveVersionSummary,
    EvaluationBoundary, ForkAuditCollection, RewindOptions, SnapshotCollection, SnapshotPage,
};

pub(in crate::runtime) use self::handles::{absolute_runtime_path, env_flag_enabled};
#[cfg(test)]
pub(in crate::runtime) use self::inspection_and_overview::runtime_overview_session;
pub(in crate::runtime) use self::inspection_and_overview::{
    event_matches_causal_scope, new_runtime_instance_id,
};
pub(in crate::runtime) use self::streams_and_ingress::{
    attachment_stage_ingress_error, reply_matches_turn, validate_client_message_id,
};
#[cfg(test)]
pub(in crate::runtime) use self::types::prepare_message_attachments;
pub(in crate::runtime) use self::types::{
    artifact_transfer_execution_identity, common_supported_reasoning_efforts,
    discard_message_attachments, input_matches_thread_scope, model_usage_record_from_event,
    resolve_model_context_capacities, resolve_model_context_capacity, ThreadOrigin,
    ARTIFACT_TRANSFER_CANCELLED_TOPIC, ARTIFACT_TRANSFER_COMPLETED_TOPIC,
    ARTIFACT_TRANSFER_EXECUTOR_KIND, ARTIFACT_TRANSFER_FAILED_TOPIC,
    ARTIFACT_TRANSFER_PROGRESS_TOPIC, ARTIFACT_TRANSFER_REQUEST_TOPIC,
    ARTIFACT_TRANSFER_WORKER_LEASE_SECS, RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID, RUNTIME_ID_COUNTER,
    SCHEDULER_TERMINAL_ACTIVATIONS_PER_THREAD,
};

pub(in crate::runtime) struct RuntimeInner {
    versions:Option<Arc<Versions>>,
    pub(in crate::runtime) computer: Arc<crate::computer_use::Computer>,
    pub(in crate::runtime) terminals: Arc<crate::terminal::TerminalManager>,
    pub(in crate::runtime) session_io: crate::session_io::Registry,
    pub(in crate::runtime) config: AppConfig,
    /// Admission default only. Every accepted Thread keeps its frozen choice.
    pub(in crate::runtime) default_response_annotations: std::sync::Mutex<crate::response_annotations::Protocol>,
    /// Authoritative in-process Provider/Account/Route catalog. Unlike the
    /// immutable startup config, operator mutations replace this snapshot and
    /// the routed client atomically without restarting the Runtime.
    pub(in crate::runtime) provider_catalog_config: RwLock<AppConfig>,
    pub(in crate::runtime) identity: RuntimeIdentity,
    pub(in crate::runtime) identity_provider: Arc<dyn IdentityProvider>,
    pub(in crate::runtime) permissions: Arc<PermissionBroker>,
    pub(in crate::runtime) sqlite_database_path: Option<String>,
    pub(in crate::runtime) storage_label: String,
    pub(in crate::runtime) observability: Arc<crate::observability::Observability>,
    pub(in crate::runtime) client: Arc<dyn Client>,
    /// Independent automatic-review route, retained so Provider catalog hot
    /// replacement updates both the main and reviewer routers.
    pub(in crate::runtime) reviewer_client: RwLock<Option<Arc<dyn Client>>>,
    /// Built-in reviewer handle used to atomically switch the review route
    /// from the operator control plane without rebuilding the Runtime.
    pub(in crate::runtime) auto_review_provider: Option<Arc<AiAutoReviewProvider>>,
    pub(in crate::runtime) bus: Arc<InMemoryEventBus>,
    pub(in crate::runtime) store: Arc<dyn RuntimeStore>,
    pub(in crate::runtime) registry: Arc<Registry>,
    pub(in crate::runtime) harness_registry: Arc<DomainHarnessRegistry>,
    pub(in crate::runtime) model_context_capacity: Arc<RwLock<ModelContextCapacity>>,
    pub(in crate::runtime) model_context_capacities: Arc<RwLock<HashMap<String, ModelContextCapacity>>>,
    /// Operator changes are applied immediately and also persisted by the
    /// embedding surface. Keeping the in-process overlay means switching away
    /// from a model and back does not temporarily restore stale startup data.
    pub(in crate::runtime) model_prompt_token_limit_overrides: RwLock<HashMap<String, usize>>,
    pub(in crate::runtime) context_engine: Arc<ContextEngine>,
    pub(in crate::runtime) orchestrator: Arc<Orchestrator>,
    pub(in crate::runtime) objective_supervisor: Arc<ObjectiveSupervisor>,
    pub(in crate::runtime) thread_scheduler: Arc<ThreadScheduler>,
    pub(in crate::runtime) scheduler_kernel: Arc<SchedulerKernel>,
    pub(in crate::runtime) execution_jobs: Arc<ExecutionJobManager<dyn ExecutionJobStore>>,
    pub(in crate::runtime) execution_targets: Arc<crate::execution_target::ExecutionTargetDispatcher>,
    pub(in crate::runtime) artifact_transfer_stages: crate::artifact::ArtifactTransferStageStore,
    pub(in crate::runtime) message_attachment_stages: crate::model_input::MessageAttachmentStageStore,
    pub(in crate::runtime) background_scheduler: Arc<BackgroundTaskScheduler>,
    pub(in crate::runtime) secret_store: Arc<SecretStore>,
    pub(in crate::runtime) provider_auth_manager: Arc<crate::provider::auth::ProviderAuthManager>,
    pub(in crate::runtime) timer_engine: Arc<TimerEngine>,
    pub(in crate::runtime) human_approval_hub: HumanApprovalHub,
    #[cfg(feature = "experimental-cognitive-coordination")]
    pub(in crate::runtime) cognitive_coordination_network: Option<
        Arc<
            crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService,
        >,
    >,
    pub(in crate::runtime) runtime_instance_id: String,
    pub(in crate::runtime) process_started_at: chrono::DateTime<chrono::Utc>,
    pub(in crate::runtime) recovery: std::sync::RwLock<RuntimeRecoveryStatus>,
    pub(in crate::runtime) started: AtomicBool,
    pub(in crate::runtime) start_lock: tokio::sync::Mutex<()>,
}

pub(in crate::runtime) async fn reconcile_pending_message_attachments(
    inner: &RuntimeInner,
) -> Result<crate::model_input::MessageAttachmentRecovery, RuntimeError> {
    let attachment_store = Arc::clone(&inner.store);
    crate::model_input::recover_pending_message_attachments_for_workspace(
        &inner.config.background_task.artifact_dir,
        Some(inner.permissions.profile().workspace_root.as_path()),
        std::time::Duration::from_secs(inner.config.model_input.pending_import_grace.as_secs()),
        move |event_id| {
            let store = Arc::clone(&attachment_store);
            async move {
                Ok(!store
                    .query(QueryFilter {
                        event_id: Some(event_id),
                        top_k: Some(1),
                        ..Default::default()
                    })
                    .await?
                    .is_empty())
            }
        },
    )
    .await
}

pub(in crate::runtime) fn log_message_attachment_recovery(
    recovery: crate::model_input::MessageAttachmentRecovery,
    recovery_kind: &'static str,
) {
    if recovery != Default::default() {
        tracing::info!(
            committed_manifests = recovery.committed_manifests,
            orphaned_imports = recovery.orphaned_imports,
            deferred_live_imports = recovery.deferred_live_imports,
            invalid_manifests = recovery.invalid_manifests,
            recovery_kind,
            event_code = "runtime.message_attachments.recovery_completed",
            "Message-input attachment recovery completed"
        );
    }
}

#[derive(Clone)]
pub struct MorphzRuntime {
    pub(in crate::runtime) inner: Arc<RuntimeInner>,
}

#[cfg(feature = "remote-store")]
impl MorphzRuntime {
    pub(crate) fn store(&self) -> &Arc<dyn RuntimeStore> {
        &self.inner.store
    }
}

#[cfg(test)]
#[path = "runtime/scheduler_lifecycle_tests.rs"]
mod scheduler_lifecycle_tests;

#[cfg(test)]
#[path = "runtime/plan_child_lifecycle_tests.rs"]
mod plan_child_lifecycle_tests;

#[cfg(test)]
#[path = "runtime/harness_maintenance_tests.rs"]
mod harness_maintenance_tests;

#[cfg(test)]
mod tests;
