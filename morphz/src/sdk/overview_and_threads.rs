use super::errors::{trajectory_commit_sdk_error, SdkError, SdkErrorCode, SdkResult};
use super::types::{MessageAttachmentInput, SessionScheduleRequest};
use super::MorphzSdk;
use crate::event::Event;
use crate::identity::PrincipalAssertion;
use crate::memory::{QueryFilter, ThreadControlAction, ThreadMutation, ThreadRecord};
use crate::runtime::{
    AcknowledgeAttentionCommand, AttentionAcknowledgement, AttentionAcknowledgementsPage,
    ContextOverview, ContextOverviewQuery, EventHistoryPage, EventHistoryQuery, ModelUsagePage,
    ModelUsageQuery, MorphzRuntime, RuntimeOverview, RuntimeOverviewQuery, RuntimeStatus,
    SchedulerQuery, SchedulerSnapshot, ThreadDetail, ThreadFamily,
};
use crate::trajectory::{
    derive_training_episode, verify_bundle, verify_training_episode, AgentTrajectoryExporter,
};
use crate::trajectory::{
    AgentTrajectoryBundle, CommitRewardRecord, CommitVerifierResult, TrainingEpisode,
    TrainingEpisodeVerificationReport, TrajectoryExportRequest, TrajectoryVerificationReport,
};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

impl MorphzSdk {
    pub async fn send_io_message(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        request: crate::session_io::Request,
    ) -> crate::session_io::IoResult<Event> {
        self.runtime
            .session(session_id)
            .send_io_as_principal(request, &principal.principal_id)
            .await
    }

    pub async fn read_io_resource(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        resource_id: &str,
    ) -> crate::session_io::IoResult<(serde_json::Value, MessageAttachmentInput)> {
        crate::session_io::resources::read(
            &self.runtime,
            &principal.principal_id,
            session_id,
            resource_id,
        )
        .await
    }

    pub async fn read_io_message_page(
        &self,
        principal: &PrincipalAssertion,
        session_id: &str,
        event_id: &str,
        query: &crate::session_io::projection::PageQuery,
    ) -> crate::session_io::IoResult<crate::session_io::Data> {
        use crate::session_io::{event_message, projection, IoError};
        self.authorize_session(&principal.principal_id, session_id)
            .await
            .map_err(|_| IoError::new("forbidden", "Session is not accessible"))?;
        let event = self
            .runtime
            .query_events(QueryFilter {
                event_id: Some(event_id.into()),
                session_id: Some(session_id.into()),
                ..Default::default()
            })
            .await
            .map_err(|_| IoError::new("unavailable", "Message lookup failed"))?
            .into_iter()
            .next()
            .ok_or_else(|| {
                IoError::new("resource_unavailable", "Message is not in this Session")
            })?;
        let message = event_message(&event)
            .or_else(|| crate::session_io::standard_chat_event(&event))
            .ok_or_else(|| IoError::new("resource_unavailable", "Event is not a typed message"))?;
        let page = projection::page(
            &message,
            event_id,
            &query.json_pointer,
            query.offset,
            query.limit,
            16 * 1024,
        )?;
        self.authorize_session(&principal.principal_id, session_id)
            .await
            .map_err(|_| IoError::new("forbidden", "Session is no longer accessible"))?;
        Ok(page)
    }

    pub fn new(runtime: MorphzRuntime) -> Self {
        Self {
            runtime,
            pending_oauth_setups: Arc::new(RwLock::new(HashMap::new())),
            pending_discovery: Default::default(),
            provider_settings_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn default_principal(&self) -> PrincipalAssertion {
        PrincipalAssertion {
            principal_id: self.runtime.identity().principal_id.clone(),
            provider_id: "runtime-default".to_string(),
            assurance: "runtime-default".to_string(),
            display_name: None,
        }
    }

    /// Register an identity assertion already authenticated by a trusted
    /// ingress. This creates no Session and never reads identity from content.
    pub async fn ensure_authenticated_principal(
        &self,
        assertion: PrincipalAssertion,
    ) -> SdkResult<crate::memory::PrincipalRecord> {
        self.runtime
            .ensure_principal(assertion)
            .await
            .map_err(|e| SdkError::new(SdkErrorCode::Conflict, e.to_string()))
    }

    /// Export a bounded, portable projection of authoritative Runtime facts.
    ///
    /// Like `context_overview`, this is a trusted-host administrative surface.
    /// Network adapters must authorize Context access before invoking it.
    pub async fn export_agent_trajectory(
        &self,
        request: TrajectoryExportRequest,
    ) -> SdkResult<AgentTrajectoryBundle> {
        AgentTrajectoryExporter::export(&self.runtime, request)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
    }

    /// Validate an untrusted portable Bundle without executing embedded data
    /// or mutating Runtime state.
    pub fn verify_agent_trajectory(
        &self,
        bundle: &AgentTrajectoryBundle,
    ) -> TrajectoryVerificationReport {
        verify_bundle(bundle)
    }

    pub async fn commit_trajectory_verifier_result(
        &self,
        input: CommitVerifierResult,
    ) -> SdkResult<Event> {
        self.runtime
            .commit_trajectory_verifier_result(input)
            .await
            .map_err(trajectory_commit_sdk_error)
    }

    pub async fn commit_trajectory_reward_record(
        &self,
        input: CommitRewardRecord,
    ) -> SdkResult<Event> {
        self.runtime
            .commit_trajectory_reward_record(input)
            .await
            .map_err(trajectory_commit_sdk_error)
    }

    pub fn derive_training_episode(
        &self,
        bundle: &AgentTrajectoryBundle,
    ) -> SdkResult<TrainingEpisode> {
        derive_training_episode(bundle)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))
    }

    /// Validate a derived Training Episode without executing its contents.
    pub fn verify_training_episode(
        &self,
        episode: &TrainingEpisode,
    ) -> TrainingEpisodeVerificationReport {
        verify_training_episode(episode)
    }

    /// Administrative Context projection shared by CLI, Dashboard and other
    /// trusted Runtime hosts. Principal-scoped products must authorize their
    /// Session before selecting it as the active Session.
    pub async fn context_overview(
        &self,
        context_id: &str,
        query: ContextOverviewQuery,
    ) -> SdkResult<ContextOverview> {
        self.runtime
            .context_overview(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    /// Runtime-wide bounded operator projection shared by the embedded
    /// Dashboard and any trusted host application.
    pub async fn runtime_overview(
        &self,
        query: RuntimeOverviewQuery,
    ) -> SdkResult<RuntimeOverview> {
        self.runtime
            .runtime_overview(query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn scheduler_snapshot(
        &self,
        context_id: &str,
        query: SchedulerQuery,
    ) -> SdkResult<SchedulerSnapshot> {
        self.runtime
            .scheduler_snapshot(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn model_usage(
        &self,
        context_id: &str,
        query: ModelUsageQuery,
    ) -> SdkResult<ModelUsagePage> {
        self.runtime
            .model_usage(context_id, query)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn attention_acknowledgements(
        &self,
        context_id: &str,
    ) -> SdkResult<Vec<AttentionAcknowledgement>> {
        self.runtime
            .attention_acknowledgements(context_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn attention_acknowledgements_page(
        &self,
        context_id: &str,
        after_sequence: Option<u64>,
        limit: usize,
    ) -> SdkResult<AttentionAcknowledgementsPage> {
        self.runtime
            .attention_acknowledgements_page(context_id, after_sequence, limit)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn acknowledge_attention(
        &self,
        context_id: &str,
        command: AcknowledgeAttentionCommand,
    ) -> SdkResult<AttentionAcknowledgement> {
        self.runtime
            .acknowledge_attention(context_id, command)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_session_schedule(
        &self,
        principal_id: &str,
        session_id: &str,
        mut request: SessionScheduleRequest,
    ) -> SdkResult<crate::memory::ScheduleRecord> {
        let session = self.get_session(principal_id, session_id).await?;
        let selection = self
            .runtime
            .validate_task_model_selection(
                crate::model_selection::ModelSelection {
                    model: request.model_alias,
                    reasoning_effort: request.reasoning_effort,
                },
                session.model_alias.as_deref(),
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        request.model_alias = selection.model;
        request.reasoning_effort = selection.reasoning_effort;
        if request.id.is_empty()
            || request.id.len() > 100
            || !request
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || request.intent.trim().is_empty()
            || request.intent.len() > 30_000
            || request
                .interval_seconds
                .is_some_and(|n| !(60..=31_536_000).contains(&n))
            || request.dependency_thread_ids.len() > 100
        {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Invalid schedule request",
            ));
        }
        for dependency in &request.dependency_thread_ids {
            let thread = self
                .runtime
                .thread_detail(&session.context_id, dependency)
                .await
                .map_err(SdkError::internal)?
                .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Dependency not found"))?;
            self.get_session(principal_id, &thread.snapshot.thread.session_id)
                .await?;
        }
        self.runtime
            .create_session_schedule(&session, principal_id, request)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn session_schedule(
        &self,
        principal_id: &str,
        session_id: &str,
        schedule_id: &str,
    ) -> SdkResult<crate::memory::ScheduleRecord> {
        let session = self.get_session(principal_id, session_id).await?;
        let schedule = self
            .runtime
            .inspect_schedule(schedule_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Schedule not found"))?;
        let thread = self
            .runtime
            .thread_detail(&session.context_id, &schedule.thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Schedule not found"))?;
        if thread.snapshot.thread.session_id != session_id {
            return Err(SdkError::new(
                SdkErrorCode::Forbidden,
                "Schedule belongs to another Session",
            ));
        }
        Ok(schedule)
    }

    pub async fn session_thread(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
    ) -> SdkResult<ThreadRecord> {
        self.get_session(principal_id, session_id).await?;
        self.runtime
            .session_thread_by_root(session_id, root_turn_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "This Session turn has no Thread"))
    }

    pub async fn cancel_session_thread(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
        expected_revision: u64,
    ) -> SdkResult<ThreadMutation> {
        let thread = self
            .session_thread(principal_id, session_id, root_turn_id)
            .await?;
        self.runtime
            .control_thread(
                &thread.context_id,
                &thread.id,
                expected_revision,
                ThreadControlAction::Cancel,
                "The user stopped this input",
            )
            .await
            .map_err(SdkError::internal)
    }

    pub async fn session_input_handoff(
        &self,
        principal_id: &str,
        session_id: &str,
        root_turn_id: &str,
    ) -> SdkResult<Option<serde_json::Value>> {
        self.get_session(principal_id, session_id).await?;
        let handoff = self
            .runtime
            .session_input_handoff(session_id, root_turn_id)
            .await
            .map_err(SdkError::internal)?;
        self.get_session(principal_id, session_id).await?;
        Ok(handoff)
    }

    pub async fn thread_detail(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> SdkResult<ThreadDetail> {
        self.runtime
            .thread_detail(context_id, thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Thread '{thread_id}' does not exist in Context '{context_id}'"),
                )
            })
    }

    /// Bounded inspector projection; authorization is checked on both sides.
    pub async fn session_execution_records(
        &self,
        principal_id: &str,
        session_id: &str,
        query: crate::runtime::ExecutionRecordsQuery,
    ) -> SdkResult<crate::runtime::ExecutionRecords> {
        query
            .validate()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        self.session_execution_records_read(principal_id, session_id, |context_id| async move {
            self.runtime
                .session_execution_records(&context_id, session_id, principal_id, query)
                .await
        })
        .await
    }

    // Internal only: actual read and final participation fence remain one SDK
    // contract. This is also exercised with real revocation between the two.
    pub(super) async fn session_execution_records_read<F, Fut>(
        &self,
        principal_id: &str,
        session_id: &str,
        read: F,
    ) -> SdkResult<crate::runtime::ExecutionRecords>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<
            Output = Result<crate::runtime::ExecutionRecords, crate::runtime::RuntimeError>,
        >,
    {
        let session = self.get_session(principal_id, session_id).await?;
        let records = read(session.context_id.clone()).await.map_err(|error| {
            use crate::runtime::ExecutionRecordsError;
            let code = match error.downcast_ref::<ExecutionRecordsError>() {
                Some(ExecutionRecordsError::InvalidQuery) => SdkErrorCode::InvalidArgument,
                Some(ExecutionRecordsError::NotFound) => SdkErrorCode::NotFound,
                Some(ExecutionRecordsError::Forbidden) => SdkErrorCode::Forbidden,
                Some(ExecutionRecordsError::Conflict) => SdkErrorCode::Conflict,
                None => SdkErrorCode::Internal,
            };
            SdkError::new(code, error.to_string())
        })?;
        let current = self.get_session(principal_id, session_id).await?;
        if current.context_id != session.context_id {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "Session scope changed during execution read",
            ));
        }
        Ok(records)
    }

    /// Read selected Thread and its true same-Session descendants, independent
    /// of the Context scheduler's bounded recent history.
    pub async fn session_thread_family(
        &self,
        principal_id: &str,
        session_id: &str,
        thread_id: &str,
        limit: usize,
    ) -> SdkResult<ThreadFamily> {
        self.session_thread_family_read(principal_id, session_id, limit, |context_id| async move {
            self.runtime
                .session_thread_family(&context_id, session_id, thread_id, limit)
                .await
        })
        .await
    }

    // Keep authorization on both sides of the actual read, including a read
    // which yields while participation is revoked. The reader is private;
    // callers cannot inject a different data source through the SDK contract.
    pub(super) async fn session_thread_family_read<F, Fut>(
        &self,
        principal_id: &str,
        session_id: &str,
        limit: usize,
        read: F,
    ) -> SdkResult<ThreadFamily>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<
            Output = Result<Option<ThreadFamily>, crate::runtime::RuntimeError>,
        >,
    {
        if !(1..=64).contains(&limit) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Thread family limit must be between 1 and 64",
            ));
        }
        let session = self.get_session(principal_id, session_id).await?;
        let family = read(session.context_id.clone())
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Session Thread not found"))?;
        let current = self.get_session(principal_id, session_id).await?;
        if current.context_id != session.context_id {
            return Err(SdkError::new(
                SdkErrorCode::Conflict,
                "Session scope changed during Thread family read",
            ));
        }
        Ok(family)
    }

    /// Session participation is proven before an exact display metadata read.
    pub async fn session_thread_annotations(
        &self,
        principal_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> SdkResult<Option<crate::runtime::ThreadResponseAnnotations>> {
        let session = self.get_session(principal_id, session_id).await?;
        let projection = self
            .runtime
            .session_thread_annotations(&session.context_id, session_id, thread_id)
            .await
            .map_err(SdkError::internal)?
            .ok_or_else(|| SdkError::new(SdkErrorCode::NotFound, "Session Thread not found"))?;
        self.get_session(principal_id, session_id).await?;
        Ok(projection)
    }

    pub async fn control_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        action: ThreadControlAction,
        reason: &str,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .control_thread(context_id, thread_id, expected_revision, action, reason)
            .await
            .map_err(SdkError::internal)
    }

    /// Trusted administrative policy only; adapters must authenticate their
    /// operator. This neither authors input nor restarts a Thread.
    pub async fn thread_evaluation_policy_as_operator(
        &self,
        context_id: &str,
        thread_id: &str,
    ) -> SdkResult<Option<crate::memory::ThreadEvaluationPolicyState>> {
        self.runtime
            .thread_evaluation_policy(context_id, thread_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn set_thread_evaluation_policy_as_operator(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        selection: crate::model_selection::ModelSelection,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .update_thread_evaluation_policy(context_id, thread_id, expected_revision, selection)
            .await
            .map_err(|error| {
                if error
                    .downcast_ref::<crate::model_selection::InvalidModelSelection>()
                    .is_some()
                {
                    SdkError::new(SdkErrorCode::InvalidArgument, error.to_string())
                } else {
                    SdkError::internal(error)
                }
            })
    }

    pub async fn supersede_thread(
        &self,
        context_id: &str,
        thread_id: &str,
        expected_revision: u64,
        intent: &str,
        reason: &str,
    ) -> SdkResult<ThreadMutation> {
        self.runtime
            .supersede_thread(context_id, thread_id, expected_revision, intent, reason)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn query_event_history(
        &self,
        query: EventHistoryQuery,
    ) -> SdkResult<EventHistoryPage> {
        self.runtime
            .query_event_history(query)
            .await
            .map_err(SdkError::internal)
    }

    pub fn runtime_status(&self) -> RuntimeStatus {
        self.runtime.runtime_status()
    }
}
