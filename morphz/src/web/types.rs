use super::*;

#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    serde::Deserialize,
    serde::Serialize,
    schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AuthTicketPurpose {
    #[default]
    Ws,
    Resource,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct IssueAuthTicketRequest {
    #[serde(default)]
    pub(crate) purpose: AuthTicketPurpose,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct IssueAuthTicketResponse {
    pub(crate) ticket: String,
    pub(crate) purpose: AuthTicketPurpose,
    pub(crate) expires_in_secs: u64,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct EnsureSelfPrincipalResponse {
    pub(crate) principal_id: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct ApiErrorDetail {
    pub(crate) code: String,
    pub(crate) message: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct ApiErrorEnvelope {
    pub(crate) error: ApiErrorDetail,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SendMessageResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) write_lease: Option<crate::permission::WriteLeaseReceipt>,
    pub(crate) accepted: bool,
    pub(crate) duplicate: bool,
    pub(crate) interrupted: bool,
    pub(crate) dispatch_mode: crate::memory::MessageDispatchMode,
    pub(crate) event_id: String,
    pub(crate) client_message_id: String,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionTimelineResponse {
    pub(crate) entries: Vec<crate::memory::SessionTimelineItem>,
    pub(crate) next_before: Option<SessionTimelineCursor>,
    pub(crate) text_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) lane: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionEventsResponse {
    pub(crate) events: Vec<Event>,
    pub(crate) next_before_sequence: Option<u64>,
    pub(crate) latest_sequence: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionTurnThreadView {
    pub(crate) thread_id: String,
    pub(crate) session_id: String,
    pub(crate) root_turn_id: String,
    pub(crate) revision: u64,
    pub(crate) kind: crate::memory::ThreadKind,
    pub(crate) lifecycle: crate::memory::ThreadLifecycle,
}

#[derive(Debug, Clone, serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionListResponse {
    #[serde(flatten)]
    pub(crate) page: crate::memory::RuntimeDirectoryPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) principal_id: Option<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct AuthQuery {
    pub(crate) ticket: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) principal_id: Option<String>,
    #[serde(default)]
    pub(crate) observe_model_requests: bool,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct ContextTokenBudgetQuery {
    #[serde(flatten)]
    pub(crate) auth: AuthQuery,
    pub(crate) model: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ThreadFamilyHttpQuery {
    #[serde(flatten)]
    pub(super) auth: AuthQuery,
    pub(super) limit: Option<usize>,
}

#[derive(serde::Deserialize)]
pub(super) struct ThreadInputSourceHttpQuery {
    #[serde(flatten)]
    pub(super) auth: AuthQuery,
    pub(super) delegated_source: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ExecutionRecordsHttpQuery {
    #[serde(flatten)]
    pub(super) auth: AuthQuery,
    pub(super) thread_id: Option<String>,
    pub(super) thread_ids: Option<String>,
    pub(super) root_turn_ids: Option<String>,
    #[serde(default)]
    pub(super) include_descendants: bool,
    #[serde(default)]
    pub(super) metadata_only: bool,
    pub(super) limit: Option<usize>,
    pub(super) headers_only: Option<bool>,
    pub(super) cursor: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct AttentionAcknowledgementsQuery {
    pub(super) after_sequence: Option<u64>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ProviderAttemptsQuery {
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ObservabilityQuery {
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ModelRouteDiagnosticRequest {
    pub(super) account_id: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ProviderAccountDiagnosticRequest {
    pub(super) model: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct UpdateAutoReviewModelRequest {
    pub(super) model: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateEvaluationModelPolicyRequest {
    pub(super) primary_model: String,
    #[serde(default)]
    pub(super) allowed_evaluation_models: Vec<String>,
    pub(super) expected_policy: Option<ExpectedEvaluationModelPolicy>,
}

#[derive(serde::Deserialize)]
pub(super) struct ExpectedEvaluationModelPolicy {
    pub(super) primary_model: String,
    pub(super) allowed_evaluation_models: Vec<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct SessionListQuery {
    #[serde(default)]
    pub(crate) include_archived: bool,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    pub(crate) context_id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) ids: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct PrincipalDirectoryQuery {
    #[serde(default)]
    pub(super) query: String,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct OperatorPrincipalSessionsQuery {
    #[serde(default)]
    pub(super) include_archived: bool,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
    pub(super) context_id: Option<String>,
    pub(super) agent_id: Option<String>,
    pub(super) ids: Option<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateSessionRequest {
    pub(crate) id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) parent_session_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) mount: Option<ContextMountRequest>,
    pub(crate) initial_evaluation: Option<crate::memory::InitialSessionEvaluation>,
    pub(crate) context_sharing: Option<crate::memory::SessionContextSharing>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ContextMountRequest {
    ExistingContext {
        context_id: String,
    },
    NewBlankContext {
        context_id: Option<String>,
        context_title: Option<String>,
    },
    NewContextFromMind {
        source_context_id: String,
        source_version: Option<u64>,
        context_id: Option<String>,
        context_title: Option<String>,
    },
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateAgentRequest {
    pub(crate) id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) root_context_id: Option<String>,
    pub(crate) root_context_title: Option<String>,
    pub(crate) initial_session_id: Option<String>,
    pub(crate) initial_session_title: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateContextRequest {
    pub(crate) id: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) title: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct UpdateContextRequest {
    pub(crate) title: Option<String>,
    pub(crate) status: Option<SessionStatus>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct CognitiveVersionsQuery {
    pub(super) before_created: Option<String>,
    pub(super) before_event_id: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(serde::Deserialize)]
pub(super) struct CognitiveVersionInspectQuery {
    pub(super) client_message_id: String,
}

#[derive(serde::Deserialize)]
pub(super) struct CognitiveRewindRequest {
    pub(super) client_message_id: String,
    pub(super) event_id: String,
    pub(super) command_id: String,
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(default)]
    pub(super) summarize_external_material: bool,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateContextTokenBudgetRequest {
    pub(super) requested_hard_token_limit: Option<u64>,
    pub(super) expected_revision: u64,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateContextCapabilityBindingRequest {
    pub(super) enabled: bool,
    pub(super) expected_revision: u64,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateSessionRequest {
    pub(crate) title: Option<String>,
    pub(crate) status: Option<SessionStatus>,
    pub(crate) model_alias: Option<String>,
    pub(crate) reasoning_effort: Option<String>,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SessionPermissionModePatch {
    Inherit,
    RequestApproval,
    AutoReview,
    FullAccess,
    Custom,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateSessionPolicyRequest {
    pub(crate) permission_mode: Option<SessionPermissionModePatch>,
    pub(crate) sandbox_mode: Option<crate::permission::SandboxMode>,
    /// `"inherit"` (or empty string) restores Runtime inheritance; a concrete id
    /// becomes the destination for subsequently-created Dialogue Threads only.
    pub(crate) default_target_id: Option<String>,
    pub(crate) context_sharing: Option<crate::memory::SessionContextSharing>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct PrincipalPolicyQuery {
    pub(crate) agent_id: Option<String>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdatePrincipalPolicyRequest {
    pub(crate) agent_id: Option<String>,
    pub(crate) permission_mode: Option<SessionPermissionModePatch>,
    pub(crate) sandbox_mode: Option<crate::permission::SandboxMode>,
    pub(crate) expected_revision: Option<u64>,
    #[serde(default)]
    pub(crate) revoke_principal_leases: bool,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevokePrincipalCapabilityLeasesRequest {
    pub(crate) agent_id: Option<String>,
    pub(crate) reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PrincipalCapabilityLeasesQuery {
    pub(crate) agent_id: Option<String>,
    #[serde(default)]
    pub(crate) active_only: bool,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevokePrincipalCapabilityLeaseQuery {
    pub(crate) expected_revision: u64,
    pub(crate) reason: Option<String>,
}

#[derive(serde::Serialize, schemars::JsonSchema)]
pub(crate) struct SessionIoReceipt {
    pub io_version: &'static str,
    pub status: &'static str,
    pub accepted: bool,
    pub message_id: String,
    pub event_id: String,
    pub session_id: String,
    pub cursor: String,
    pub binding: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_lease: Option<crate::permission::WriteLeaseReceipt>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SendMessageRequest {
    /// Operator only. Up to 8 absolute local directory paths. Adds read/write access
    /// to this Thread, without changing cwd, Session defaults or approval mode.
    #[serde(default)]
    #[schemars(length(max = 8))]
    pub(crate) write_roots: Vec<String>,
    #[serde(default)]
    pub(crate) response_annotations: Option<crate::response_annotations::Protocol>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) initial_posture: Option<crate::session_io::InitialPosture>,
    #[serde(default)]
    pub(crate) input_destination: Option<crate::steering::InputDestination>,
    pub(crate) text: String,
    pub(crate) client_message_id: Option<String>,
    #[serde(default)]
    pub(crate) attachments: Vec<IncomingMessageAttachment>,
    #[serde(default)]
    pub(crate) staged_attachment_ids: Vec<String>,
    #[serde(default)]
    pub(crate) references: Vec<crate::sdk::MessageReferenceInput>,
    #[serde(default)]
    pub(crate) harness: Option<crate::harness::ExactHarnessRef>,
    #[serde(default)]
    pub(crate) dispatch_mode: Option<crate::memory::MessageDispatchMode>,
    /// Optional one-shot model route for this message's Evaluation. This does
    /// not change the Session's default model.
    #[serde(default)]
    pub(crate) model_alias: Option<String>,
    /// Optional one-shot reasoning level for this message's Evaluation.
    #[serde(default)]
    pub(crate) reasoning_effort: Option<String>,
    /// Optional one-shot physical destination for this Dialogue Thread.
    #[serde(default)]
    pub(crate) target_id: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct IncomingMessageAttachment {
    pub(crate) name: String,
    pub(crate) media_type: String,
    pub(crate) data_base64: String,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CreateMessageAttachmentStageRequest {
    pub(crate) stage_id: Option<String>,
    pub(crate) client_message_id: String,
    pub(crate) name: String,
    pub(crate) media_type: String,
    pub(crate) size_bytes: u64,
    pub(crate) expected_sha256: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct MessageAttachmentStagesQuery {
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    pub(crate) client_message_id: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct RetryDialogueTurnRequest {
    pub(crate) expected_thread_revision: u64,
    pub(crate) expected_result_event_id: String,
    pub(crate) retry_request_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DecideApprovalRequest {
    pub(super) decision: crate::runtime::SessionApprovalChoice,
    pub(super) rationale: Option<String>,
    #[serde(default)]
    pub(super) app_interaction: bool,
}

#[derive(serde::Deserialize)]
pub(super) struct PutManagedSecretRequest {
    pub(super) name: String,
    pub(super) value: String,
    pub(super) scope_kind: crate::secret_store::SecretScopeKind,
    pub(super) scope_id: Option<String>,
    pub(super) value_backend: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct ImportManagedSecretRequest {
    pub(super) name: String,
    pub(super) scope_kind: crate::secret_store::SecretScopeKind,
    pub(super) scope_id: Option<String>,
    pub(super) value_backend: String,
}

#[derive(serde::Deserialize)]
pub(super) struct ControlProviderAccountRequest {
    pub(super) action: ProviderAccountControlAction,
    pub(super) expected_revision: Option<u64>,
}

#[derive(serde::Deserialize)]
pub(super) struct PutAgentProviderPolicyRequest {
    pub(super) mode: crate::memory::AgentProviderPolicyMode,
    #[serde(default)]
    pub(super) accounts: Vec<String>,
    pub(super) expected_revision: Option<u64>,
}

#[derive(serde::Deserialize)]
pub(super) struct PutProviderCatalogSetupRequest {
    pub(super) provider_id: String,
    pub(super) provider: ProviderInstanceConfig,
    pub(super) account_id: String,
    pub(super) account: AuthAccountConfig,
    pub(super) credential_id: Option<String>,
    pub(super) credential: Option<crate::config::CredentialConfig>,
    pub(super) managed_secret: Option<PutManagedSecretRequest>,
    pub(super) route_id: String,
    pub(super) route: ModelRouteConfig,
}

#[derive(serde::Deserialize)]
pub(super) struct DiscoverProviderModelsRequest {
    pub(super) protocol: crate::config::ModelProtocol,
    pub(super) base_url: String,
    pub(super) api_key: String,
}

#[derive(serde::Serialize)]
pub(super) struct DiscoverProviderModelsResponse {
    pub(super) models: Vec<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct PutProviderAccountModelsRequest {
    pub(super) models: Vec<ProviderAccountModelSelection>,
}

#[derive(serde::Deserialize)]
pub(super) struct ProviderAccountModelSelection {
    pub(super) id: String,
    pub(super) input_modalities: Option<Vec<crate::config::InputModality>>,
    pub(super) supported_reasoning_efforts: Option<Vec<ReasoningEffort>>,
    pub(super) anthropic_thinking: Option<crate::config::AnthropicThinkingConfig>,
    pub(super) alias: Option<String>,
    pub(super) prompt_cache_strategy: Option<crate::config::PromptCacheStrategy>,
    pub(super) context_window_tokens: Option<usize>,
    pub(super) max_input_tokens: Option<usize>,
    pub(super) max_output_tokens: Option<usize>,
    pub(super) max_input_attachments: Option<usize>,
    pub(super) max_input_attachment_bytes: Option<usize>,
    pub(super) max_input_attachment_total_bytes: Option<usize>,
}

#[derive(serde::Deserialize)]
pub(super) struct StartOAuthProviderSetupRequest {
    pub(super) service: String,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct OAuthCallbackQuery {
    pub(super) state: String,
    pub(super) code: Option<String>,
    pub(super) error: Option<String>,
    pub(super) error_description: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct SubmitOAuthCallbackRequest {
    pub(super) redirect_url: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct SubmitOAuthCallbackResponse {
    pub(super) login_id: String,
    pub(super) progress: OAuthLoginProgress,
}

/// OAuth services whose complete Dashboard bootstrap path is implemented by
/// this exact Runtime build. This is deliberately separate from the auth
/// adapter catalog: an adapter may exist for SDK/CLI use while the embedded
/// Dashboard bootstrap endpoint is absent (for example when an older Runtime
/// serves a newer hot-reloaded Dashboard).
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub(super) struct OAuthProviderSetupServiceDescriptor {
    pub(super) id: &'static str,
    pub(super) auth_adapter: &'static str,
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub(super) struct OAuthProviderSetupServicesResponse {
    pub(super) services: Vec<OAuthProviderSetupServiceDescriptor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ScheduleControlAction {
    Pause,
    Resume,
    Reschedule,
    Cancel,
}

#[derive(serde::Deserialize)]
pub(super) struct MutateScheduleRequest {
    #[serde(flatten)]
    pub(super) model_selection: crate::model_selection::ModelSelection,
    pub(super) action: ScheduleControlAction,
    pub(super) expected_revision: u64,
    pub(super) not_before: Option<chrono::DateTime<chrono::Utc>>,
    pub(super) interval_seconds: Option<u64>,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateInferenceRequest {
    pub(super) model: Option<String>,
    pub(super) reasoning_effort: Option<String>,
    pub(super) prompt_token_limit: Option<u64>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateResponseAnnotationsRequest {
    pub(super) mode: crate::response_annotations::Protocol,
    pub(super) expected_mode: crate::response_annotations::Protocol,
}

#[derive(serde::Deserialize)]
pub(super) struct ResumeObjectiveRequest {
    pub(super) expected_revision: u64,
    pub(super) reason: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct EditObjectiveRequest {
    pub(super) expected_revision: u64,
    pub(super) stated_objective: String,
}

#[derive(serde::Deserialize)]
pub(super) struct CreateObjectiveRequest {
    #[serde(flatten)]
    pub(super) model_selection: crate::model_selection::ModelSelection,
    pub(super) id: Option<String>,
    pub(super) coordinator_session_id: String,
    pub(super) delivery_session_id: Option<String>,
    pub(super) parent_objective_id: Option<String>,
    pub(super) stated_objective: String,
    pub(super) token_budget: Option<u64>,
    pub(super) harness: Option<ExactHarnessRef>,
}

#[derive(serde::Deserialize)]
pub(super) struct AcknowledgeAttentionRequest {
    pub(super) key: String,
    pub(super) source_kind: String,
    pub(super) source_id: String,
    pub(super) source_revision: u64,
    pub(super) rationale: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct ControlThreadRequest {
    pub(super) action: ThreadControlAction,
    pub(super) expected_revision: u64,
    pub(super) reason: Option<String>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CancelSessionTurnRequest {
    pub(crate) expected_revision: u64,
}

#[derive(serde::Deserialize)]
pub(super) struct SupersedeThreadRequest {
    pub(super) expected_revision: u64,
    pub(super) intent: String,
    pub(super) reason: Option<String>,
}

pub(super) fn required_nullable_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    serde::Deserialize::deserialize(deserializer)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SetThreadEvaluationPolicyRequest {
    pub(super) expected_revision: u64,
    #[serde(deserialize_with = "required_nullable_string")]
    pub(super) model_alias: Option<String>,
    #[serde(deserialize_with = "required_nullable_string")]
    pub(super) reasoning_effort: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct MutateExecutionTargetRequest {
    pub(super) expected_revision: u64,
    pub(super) status: ExecutionTargetStatus,
}

#[derive(serde::Deserialize)]
pub(super) struct RevokeExecutionNodeRequest {
    pub(super) expected_revision: u64,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct InventoryHttpQuery {
    pub(super) principal_id: Option<String>,
    pub(super) thread_id: Option<String>,
    pub(super) target_id: Option<String>,
    pub(super) context_id: Option<String>,
    #[serde(default)]
    pub(super) active_only: bool,
    pub(super) limit: Option<usize>,
    pub(super) cursor: Option<String>,
    pub(super) scope_kind: Option<String>,
    pub(super) scope: Option<crate::memory::CapabilityLeaseScope>,
}

#[derive(serde::Deserialize)]
pub(super) struct RevokeCapabilityLeaseRequest {
    pub(super) expected_revision: u64,
    pub(super) reason: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct RestrictCapabilityLeaseRequest {
    pub(super) expected_revision: u64,
    pub(super) requested: serde_json::Value,
    pub(super) expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct TargetAuthorizationQuery {
    pub(super) principal_id: Option<String>,
    pub(super) target_id: Option<String>,
    #[serde(default)]
    pub(super) active_only: bool,
}

#[derive(serde::Deserialize)]
pub(super) struct RevokeTargetAuthorizationRequest {
    pub(super) expected_revision: u64,
    pub(super) reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ExecutionJobHttpQuery {
    pub(super) cursor: Option<String>,
    pub(super) principal_id: Option<String>,
    pub(super) context_id: Option<String>,
    pub(super) session_id: Option<String>,
    pub(super) thread_id: Option<String>,
    pub(super) target_id: Option<String>,
    pub(super) status: Option<crate::memory::ExecutionJobStatus>,
    #[serde(default)]
    pub(super) include_terminal: bool,
    #[serde(default)]
    pub(super) newest_first: bool,
    pub(super) limit: Option<usize>,
}

#[derive(serde::Deserialize)]
pub(super) struct CancelExecutionJobRequest {
    pub(super) expected_revision: u64,
    pub(super) reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct EdgeClaimQuery {
    pub(super) wait_seconds: Option<u64>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct EdgeOutputQuery {
    pub(super) after_sequence: Option<u64>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct EdgeArtifactDownloadQuery {
    #[serde(default)]
    pub(super) offset: u64,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct RecallSearchHttpQuery {
    pub(super) query: Option<String>,
    pub(super) start_time: Option<chrono::DateTime<chrono::Utc>>,
    pub(super) end_time: Option<chrono::DateTime<chrono::Utc>>,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct DialogueHistorySearchHttpQuery {
    pub(super) principal_id: Option<String>,
    pub(super) query: String,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct FrameRecallHttpQuery {
    pub(super) depth: Option<usize>,
    pub(super) direction: Option<FrameRecallDirection>,
    pub(super) include_bodies: Option<bool>,
    pub(super) include_events: Option<bool>,
    pub(super) frames_only: Option<bool>,
    pub(super) max_nodes: Option<usize>,
    pub(super) cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum FrameLifecycleAction {
    Restore,
    Protect,
    Unprotect,
}

impl FrameLifecycleAction {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Restore => "restore",
            Self::Protect => "protect",
            Self::Unprotect => "unprotect",
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MutateFrameLifecycleRequest {
    pub(super) session_id: String,
    pub(super) expected_version: u64,
    pub(super) action: FrameLifecycleAction,
    pub(super) reason: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ProductPageHttpQuery {
    #[serde(flatten)]
    pub(super) auth: AuthQuery,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct EventQuery {
    #[serde(default)]
    pub(crate) head_only: bool,
    pub(crate) lane: Option<String>,
    pub(crate) principal_id: Option<String>,
    pub(crate) after_sequence: Option<u64>,
    pub(crate) before_sequence: Option<u64>,
    pub(crate) root_turn_id: Option<String>,
    pub(crate) attempt_id: Option<String>,
    #[serde(default)]
    pub(crate) conversation_only: bool,
    pub(crate) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct SessionTimelineHttpQuery {
    pub(crate) principal_id: Option<String>,
    pub(crate) before_time_micros: Option<i64>,
    pub(crate) before_entry_id: Option<String>,
    #[serde(default)]
    pub(crate) text_only: bool,
    pub(crate) limit: Option<usize>,
    pub(crate) lane: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct SchedulerSnapshotHttpQuery {
    pub(super) include_job_details: Option<bool>,
    #[serde(default)]
    pub(super) include_terminal: bool,
    #[serde(default)]
    pub(super) limit: Option<usize>,
    #[serde(default)]
    pub(super) history_only: bool,
    pub(super) history_cursor: Option<String>,
    pub(super) thread_cursor: Option<String>,
    pub(super) objective_cursor: Option<String>,
    pub(super) schedule_cursor: Option<String>,
    pub(super) collection: Option<crate::memory::activity_page::ActivityCollection>,
    pub(super) thread_kind: Option<crate::memory::ThreadKind>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ContextOverviewHttpQuery {
    pub(super) session_id: Option<String>,
    pub(super) include_scheduler_summary: Option<bool>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct RuntimeOverviewHttpQuery {
    #[serde(default)]
    pub(super) include_archived: bool,
    pub(super) context_limit: Option<usize>,
    pub(super) sessions_per_context: Option<usize>,
    pub(super) context_id: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct DelegationHttpQuery {
    pub(super) cursor: Option<String>,
    pub(super) context_id: Option<String>,
    pub(super) session_id: Option<String>,
    #[serde(default)]
    pub(super) include_terminal: bool,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ModelUsageHttpQuery {
    pub(super) session_id: Option<String>,
    pub(super) before_sequence: Option<u64>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct EventHistoryHttpQuery {
    pub(super) session_id: Option<String>,
    pub(super) principal_id: Option<String>,
    pub(super) thread_id: Option<String>,
    pub(super) activation_id: Option<String>,
    pub(super) actor: Option<String>,
    pub(super) event_type: Option<String>,
    pub(super) topic: Option<String>,
    pub(super) query: Option<String>,
    pub(super) after_sequence: Option<u64>,
    pub(super) before_sequence: Option<u64>,
    pub(super) start_time: Option<chrono::DateTime<chrono::Utc>>,
    pub(super) end_time: Option<chrono::DateTime<chrono::Utc>>,
    pub(super) limit: Option<usize>,
}

#[derive(serde::Serialize)]
pub(super) struct DashboardStatusResponse {
    #[serde(flatten)]
    pub(super) runtime: crate::runtime::RuntimeStatus,
    pub(super) api_contract_version: &'static str,
    pub(super) sdk_contract_version: &'static str,
    pub(super) identity_mode: ServerIdentityMode,
    pub(super) identity_provider_id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InstallHarnessPackageRequest {
    pub(super) source: String,
    #[serde(default)]
    pub(super) artifact_hash: Option<String>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct SecretCatalogHttpQuery {
    pub(super) collection: Option<String>,
    pub(super) backend: Option<String>,
    pub(super) name: Option<String>,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct PendingApprovalQuery {
    #[serde(default)]
    pub(super) human_only: bool,
    pub(super) context_id: Option<String>,
    pub(super) session_id: Option<String>,
    pub(super) thread_id: Option<String>,
    pub(super) root_ids: Option<String>,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
}

#[derive(Default, Debug, serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct CustomQuery {
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<usize>,
    /// Optional immutable authoring revision; absence reads the current head.
    pub(crate) revision: Option<u64>,
    pub(crate) principal_scope: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct TerminalQuery {
    pub(super) principal_id: Option<String>,
    pub(super) root_ids: Option<String>,
    pub(super) scope_ref: Option<String>,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
    pub(super) scrollback: Option<usize>,
    pub(super) metadata_only: Option<bool>,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct GroupMemberHttpQuery {
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
    pub(super) expected_revision: Option<u64>,
}

#[derive(serde::Deserialize)]
pub(super) struct ThreadDetailHttpQuery {
    #[serde(default)]
    pub(super) metadata_only: bool,
}

#[derive(Default, serde::Deserialize)]
pub(super) struct ListObjectivesQuery {
    pub(super) context_id: Option<String>,
    pub(super) session_id: Option<String>,
    #[serde(default)]
    pub(super) include_terminal: bool,
    pub(super) cursor: Option<String>,
    pub(super) limit: Option<usize>,
    pub(super) metadata_only: Option<bool>,
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
pub(crate) struct WebSocketReadQuery {
    pub(crate) lane: Option<String>,
    #[serde(flatten)]
    pub(crate) auth: AuthQuery,
    #[serde(default)]
    pub(crate) changes_only: bool,
}
