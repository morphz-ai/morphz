use super::routing_and_policy::TargetExecutionContext;
use super::{TargetExecutionError, EDGE_APPROVAL_WAIT_CLAIMED_BY};
use crate::approval::{ApprovalDecision, ApprovalRequest};
use crate::approval_authority::stable_approval_identity;
use crate::event::InMemoryEventBus;
use crate::memory::{
    ApprovalFilter, ApprovalMutation, ApprovalStatus, EdgeCommandMutation, EdgeCommandRecord,
    EdgeCommandStatus, ExecutionJobMutation, ExecutionJobRecord, ExecutionJobStatus,
    NewApprovalRequest, RuntimeStore,
};
use crate::orchestrator::orchestrator::{build_capability_lease_offer, CapabilityLeaseOfferScope};
use crate::permission::{
    ApprovalPolicy, ApprovalRequirement, DurableApprovalGrant, PermissionMode, ReviewerKind,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeExecutionAuthority {
    pub permission_mode: PermissionMode,
    pub full_access: bool,
    #[serde(default)]
    pub network: bool,
    pub policy_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_grant: Option<DurableApprovalGrant>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeApprovalEscalation {
    pub requirement: ApprovalRequirement,
    pub edge_policy_digest: String,
    pub workspace_root: String,
    pub escalated_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EdgeEscalationResolution {
    Requeued,
    Cancelled(String),
}

#[derive(Clone)]
pub struct EdgeApprovalCoordinator {
    pub(super) services: crate::orchestrator::orchestrator::DurableApprovalServices,
    pub(super) store: Arc<dyn RuntimeStore>,
    pub(super) bus: Arc<InMemoryEventBus>,
    pub(super) job_lease_secs: i64,
}

impl EdgeApprovalCoordinator {
    pub fn new(
        services: crate::orchestrator::orchestrator::DurableApprovalServices,
        store: Arc<dyn RuntimeStore>,
        bus: Arc<InMemoryEventBus>,
        job_lease_secs: u64,
    ) -> Self {
        Self {
            services,
            store,
            bus,
            job_lease_secs: i64::try_from(job_lease_secs.max(1)).unwrap_or(120),
        }
    }

    pub fn current_authority(
        &self,
        session_id: &str,
        approval_grant: Option<DurableApprovalGrant>,
    ) -> EdgeExecutionAuthority {
        let (permission_mode, full_access, base_network, policy_digest) =
            crate::tool::CURRENT_SESSION_ID.sync_scope(session_id.to_string(), || {
                let profile = self.services.broker.profile();
                (
                    profile.effective_mode(),
                    profile.full_access(),
                    profile.network,
                    self.services.broker.policy_digest(),
                )
            });
        let network = base_network
            || approval_grant.as_ref().is_some_and(|grant| {
                grant.policy_digest == policy_digest && grant.requested.network
            });
        EdgeExecutionAuthority {
            permission_mode,
            full_access,
            network,
            policy_digest,
            approval_grant,
        }
    }

    /// Computes live Edge execution authority for a durable Execution Job.
    /// Reuses the ambient task-local request scope on the normal hot path, and
    /// restores durable `RequestPermissions` from Store when invoked outside an
    /// active Evaluation/Plan task (such as recovery or direct backend dispatch).
    pub async fn current_authority_for_job(
        &self,
        job: &ExecutionJobRecord,
        approval_grant: Option<DurableApprovalGrant>,
    ) -> Result<EdgeExecutionAuthority, TargetExecutionError> {
        let has_ambient_request_scope = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .try_with(|(scope, _)| scope == &job.session_id)
            .unwrap_or(false);
        if has_ambient_request_scope {
            return Ok(self.current_authority(&job.session_id, approval_grant));
        }
        let permissions = crate::permission::RequestPermissions::for_execution_stores(
            self.store.as_ref(),
            self.store.as_ref(),
            &job.activation_id,
            &job.agent_id,
            &job.context_id,
            &job.session_id,
            job.initiating_principal_id.as_deref(),
        )
        .await?
        .unwrap_or_default();
        Ok(
            crate::permission::CURRENT_REQUEST_PERMISSION_MODE.sync_scope(
                (job.session_id.clone(), permissions.mode),
                || {
                    crate::permission::write_roots::REQUEST.sync_scope(permissions.roots, || {
                        self.current_authority(&job.session_id, approval_grant)
                    })
                },
            ),
        )
    }

    fn job_lease_expiry(&self) -> chrono::DateTime<Utc> {
        Utc::now() + chrono::Duration::seconds(self.job_lease_secs)
    }

    async fn requeue_waiting_command(
        &self,
        job_id: &str,
        initial_revision: u64,
        authority: EdgeExecutionAuthority,
    ) -> Result<(), TargetExecutionError> {
        let authority_value = serde_json::to_value(authority)?;
        let mut expected_revision = initial_revision;
        for _ in 0..4 {
            match self
                .store
                .requeue_edge_command_with_authority(
                    job_id,
                    expected_revision,
                    authority_value.clone(),
                )
                .await?
            {
                EdgeCommandMutation::Updated(_) => return Ok(()),
                EdgeCommandMutation::Conflict { current }
                    if current.status == EdgeCommandStatus::Queued =>
                {
                    return Ok(());
                }
                EdgeCommandMutation::Conflict { current }
                    if current.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    expected_revision = current.revision;
                }
                EdgeCommandMutation::Conflict { current } => {
                    return Err(format!(
                        "Edge Command '{}' left approval wait unexpectedly (r{} / {:?})",
                        current.job_id, current.revision, current.status
                    )
                    .into());
                }
                EdgeCommandMutation::NotFound => {
                    return Err(
                        format!("Edge Command '{}' disappeared during requeue", job_id).into(),
                    );
                }
            }
        }
        Err(format!(
            "Edge Command '{}' remained in revision contention during requeue",
            job_id
        )
        .into())
    }

    async fn cancel_waiting_command(
        &self,
        job_id: &str,
        initial_revision: u64,
        reason: &str,
    ) -> Result<(), TargetExecutionError> {
        let mut expected_revision = initial_revision;
        for _ in 0..4 {
            match self
                .store
                .cancel_waiting_edge_command(job_id, expected_revision, reason.to_string())
                .await?
            {
                EdgeCommandMutation::Updated(_) => return Ok(()),
                EdgeCommandMutation::Conflict { current }
                    if current.status == EdgeCommandStatus::Cancelled =>
                {
                    return Ok(());
                }
                EdgeCommandMutation::Conflict { current }
                    if current.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    expected_revision = current.revision;
                }
                EdgeCommandMutation::Conflict { current } => {
                    return Err(format!(
                        "Edge Command '{}' left approval wait unexpectedly during cancel (r{} / {:?})",
                        current.job_id, current.revision, current.status
                    )
                    .into());
                }
                EdgeCommandMutation::NotFound => {
                    return Err(
                        format!("Edge Command '{}' disappeared during cancel", job_id).into(),
                    );
                }
            }
        }
        Err(format!(
            "Edge Command '{}' remained in revision contention during cancel",
            job_id
        )
        .into())
    }

    async fn restore_claim_if_waiting(
        &self,
        job_id: &str,
        worker_id: &str,
        claim_token: &str,
    ) -> Result<(), TargetExecutionError> {
        let Some(latest_job) = self.store.get_execution_job(job_id).await? else {
            return Err(format!(
                "Execution Job '{}' disappeared while restoring claim",
                job_id
            )
            .into());
        };
        if latest_job.status == ExecutionJobStatus::WaitingApproval {
            match self
                .services
                .execution_approvals
                .restore_waiting_job_claim(
                    &latest_job.id,
                    latest_job.revision,
                    worker_id,
                    claim_token,
                    self.job_lease_expiry(),
                )
                .await?
            {
                ExecutionJobMutation::Updated(_) | ExecutionJobMutation::Existing(_) => {}
                ExecutionJobMutation::Conflict { current }
                | ExecutionJobMutation::Rejected { current, .. } => {
                    if !(current.status == ExecutionJobStatus::Running
                        && current.claim_token.as_deref() == Some(claim_token))
                    {
                        return Err(format!(
                            "Could not restore claim on Execution Job '{}' (r{} / {:?})",
                            current.id, current.revision, current.status
                        )
                        .into());
                    }
                }
                ExecutionJobMutation::NotFound => {
                    return Err(
                        format!("Execution Job '{}' disappeared during restore", job_id).into(),
                    );
                }
            }
        }
        Ok(())
    }

    async fn cancel_pending_approvals_for_job(
        &self,
        job_id: &str,
        reason: &str,
    ) -> Result<(), TargetExecutionError> {
        let approvals = self
            .services
            .approvals
            .list_approvals(ApprovalFilter {
                job_id: Some(job_id.to_string()),
                pending_only: false,
                limit: Some(4),
                ..Default::default()
            })
            .await?;
        for approval in approvals {
            let mut current = approval;
            for _ in 0..8 {
                let cancellable = current.status.is_pending()
                    || (current.status == ApprovalStatus::Allowed
                        && current.grant_consumed_at.is_none());
                if !cancellable {
                    break;
                }
                let commit = self
                    .services
                    .approvals
                    .commit_approval_cancellation(&current.id, current.revision, reason)
                    .await?;
                match commit.mutation {
                    ApprovalMutation::Updated(cancelled)
                    | ApprovalMutation::Existing(cancelled) => {
                        let decision = ApprovalDecision::Deny {
                            rationale: cancelled
                                .cancel_reason
                                .clone()
                                .unwrap_or_else(|| reason.to_string()),
                            risk_tags: vec!["runtime-cancelled".to_string()],
                        };
                        let _ = self
                            .services
                            .human_approval_hub
                            .notify_decision(&cancelled.id, decision);
                        if commit.event_created {
                            if let Some(event) = commit.event {
                                let _ = self.bus.dispatch_persisted(event).await;
                            }
                        }
                        break;
                    }
                    ApprovalMutation::Conflict {
                        current: changed, ..
                    }
                    | ApprovalMutation::Rejected {
                        current: changed, ..
                    } => {
                        current = changed;
                    }
                    ApprovalMutation::NotFound | ApprovalMutation::Created(_) => break,
                }
            }
        }
        Ok(())
    }

    pub async fn resolve_escalation(
        &self,
        context: &TargetExecutionContext,
        command: &EdgeCommandRecord,
        escalation: EdgeApprovalEscalation,
    ) -> Result<EdgeEscalationResolution, TargetExecutionError> {
        let permissions = crate::permission::RequestPermissions::for_execution_stores(
            self.store.as_ref(),
            self.store.as_ref(),
            &context.job.activation_id,
            &context.job.agent_id,
            &context.job.context_id,
            &context.job.session_id,
            context.job.initiating_principal_id.as_deref(),
        )
        .await?
        .unwrap_or_default();
        crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .scope(
                (context.job.session_id.clone(), permissions.mode),
                crate::permission::write_roots::REQUEST.scope(
                    permissions.roots,
                    crate::tool::CURRENT_SESSION_ID.scope(
                        context.job.session_id.clone(),
                        self.resolve_escalation_scoped(context, command, escalation),
                    ),
                ),
            )
            .await
    }

    pub async fn resolve_transfer_escalation(
        &self,
        job: &ExecutionJobRecord,
        target_id: &str,
        command: &EdgeCommandRecord,
        escalation: EdgeApprovalEscalation,
    ) -> Result<EdgeEscalationResolution, TargetExecutionError> {
        let target = self
            .store
            .get_execution_target(target_id)
            .await?
            .ok_or_else(|| {
                format!("Execution Target '{target_id}' disappeared during transfer approval")
            })?;
        let context = TargetExecutionContext {
            target,
            job: job.clone(),
        };
        self.resolve_escalation(&context, command, escalation).await
    }

    async fn resolve_escalation_scoped(
        &self,
        context: &TargetExecutionContext,
        command: &EdgeCommandRecord,
        escalation: EdgeApprovalEscalation,
    ) -> Result<EdgeEscalationResolution, TargetExecutionError> {
        let Some(latest_job) = self.store.get_execution_job(&context.job.id).await? else {
            let reason = "Execution Job disappeared during control-plane approval".to_string();
            let _ = self
                .cancel_waiting_command(&command.job_id, command.revision, &reason)
                .await;
            return Ok(EdgeEscalationResolution::Cancelled(reason));
        };
        if latest_job.status.is_terminal() || latest_job.cancel_requested_at.is_some() {
            let reason = latest_job.cancel_reason.clone().unwrap_or_else(|| {
                "Execution Job was cancelled before approval completed".to_string()
            });
            if latest_job.status == ExecutionJobStatus::WaitingApproval {
                self.cancel_pending_approvals_for_job(&latest_job.id, &reason)
                    .await?;
                if let Ok((original_worker_id, original_claim_token)) =
                    resolve_escalation_original_claim(&latest_job, &context.job)
                {
                    self.restore_claim_if_waiting(
                        &latest_job.id,
                        &original_worker_id,
                        &original_claim_token,
                    )
                    .await?;
                }
            }
            self.cancel_waiting_command(&command.job_id, command.revision, &reason)
                .await?;
            return Ok(EdgeEscalationResolution::Cancelled(reason));
        }

        let live_profile = self
            .services
            .broker
            .profile_for_session(&context.job.session_id);
        if live_profile.full_access() {
            if latest_job.status == ExecutionJobStatus::WaitingApproval {
                self.cancel_pending_approvals_for_job(
                    &latest_job.id,
                    "superseded by live full_access permission mode",
                )
                .await?;
                let (original_worker_id, original_claim_token) =
                    resolve_escalation_original_claim(&latest_job, &context.job)?;
                self.restore_claim_if_waiting(
                    &latest_job.id,
                    &original_worker_id,
                    &original_claim_token,
                )
                .await?;
            }
            self.requeue_waiting_command(
                &command.job_id,
                command.revision,
                self.current_authority(&context.job.session_id, None),
            )
            .await?;
            return Ok(EdgeEscalationResolution::Requeued);
        }
        if live_profile.approval_policy == ApprovalPolicy::Never
            || live_profile.reviewer == ReviewerKind::Deny
        {
            let reason =
                "Control-plane permission Profile forbids capability expansion".to_string();
            if latest_job.status == ExecutionJobStatus::WaitingApproval {
                self.cancel_pending_approvals_for_job(&latest_job.id, &reason)
                    .await?;
                let (original_worker_id, original_claim_token) =
                    resolve_escalation_original_claim(&latest_job, &context.job)?;
                self.restore_claim_if_waiting(
                    &latest_job.id,
                    &original_worker_id,
                    &original_claim_token,
                )
                .await?;
            }
            self.cancel_waiting_command(&command.job_id, command.revision, &reason)
                .await?;
            return Ok(EdgeEscalationResolution::Cancelled(reason));
        }

        let thread = self
            .store
            .get_thread(&latest_job.thread_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Thread '{}' disappeared during Edge approval",
                    latest_job.thread_id
                )
            })?;
        let activation = self
            .store
            .get_thread_activation(&latest_job.activation_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Thread Activation '{}' disappeared during Edge approval",
                    latest_job.activation_id
                )
            })?;
        let objective_scope_id = crate::orchestrator::orchestrator::active_objective_scope_id(
            Some(self.store.as_ref()),
            &thread,
        )
        .await?;

        if let Some(principal_id) = latest_job.initiating_principal_id.as_deref() {
            if let Some(grant) = crate::orchestrator::orchestrator::covering_capability_lease_grant(
                &self.services,
                &escalation.requirement,
                principal_id,
                &thread,
                objective_scope_id.as_deref(),
                &context.target,
            )
            .await?
            {
                if latest_job.status == ExecutionJobStatus::WaitingApproval {
                    self.cancel_pending_approvals_for_job(
                        &latest_job.id,
                        "superseded by covering capability lease",
                    )
                    .await?;
                    let (original_worker_id, original_claim_token) =
                        resolve_escalation_original_claim(&latest_job, &context.job)?;
                    self.restore_claim_if_waiting(
                        &latest_job.id,
                        &original_worker_id,
                        &original_claim_token,
                    )
                    .await?;
                }
                self.requeue_waiting_command(
                    &command.job_id,
                    command.revision,
                    self.current_authority(&context.job.session_id, Some(grant)),
                )
                .await?;
                return Ok(EdgeEscalationResolution::Requeued);
            }
        }

        let (original_worker_id, original_claim_token) =
            resolve_escalation_original_claim(&latest_job, &context.job)?;

        let action = serde_json::to_value(&escalation.requirement.action)?;
        let requested = serde_json::to_value(&escalation.requirement.requested)?;
        let lease_offer = build_capability_lease_offer(
            &self.services,
            &escalation.requirement,
            CapabilityLeaseOfferScope {
                initiating_principal_id: latest_job.initiating_principal_id.as_deref(),
                allow_lease: true,
                agent_id: &latest_job.agent_id,
                thread: &thread,
                objective_scope_id: objective_scope_id.as_deref(),
                target_id: &latest_job.target_id,
                target_policy_digest: &context.target.policy_digest,
            },
        );
        let identity = stable_approval_identity(
            &latest_job.id,
            &action,
            &requested,
            &self.services.broker.policy_digest(),
        )?;
        // Replay guard for an already-consumed single-use grant: when `claim_execution_job_with_grant`
        // succeeded on an earlier pass before `requeue_waiting_command` failed, do NOT re-park the
        // Running job back to WaitingApproval (which would strip its grant and lock out recovery).
        if latest_job.status == ExecutionJobStatus::Running && latest_job.approval_ref.is_some() {
            if let Some(existing_approval) = self
                .services
                .approvals
                .get_approval(&identity.approval_id)
                .await?
            {
                if existing_approval.status == ApprovalStatus::Allowed
                    && existing_approval.grant_id == latest_job.approval_ref
                    && existing_approval.grant_consumed_at.is_some()
                    && existing_approval.consumed_by_claim_token.as_deref()
                        == Some(original_claim_token.as_str())
                {
                    let grant_id = existing_approval
                        .grant_id
                        .clone()
                        .ok_or("Allowed Edge Approval is missing persisted grant_id")?;
                    crate::orchestrator::orchestrator::ensure_approved_capability_lease(
                        &self.services,
                        &existing_approval,
                        lease_offer.as_ref(),
                        objective_scope_id.as_deref(),
                    )
                    .await?;
                    let grant = DurableApprovalGrant {
                        approval_id: existing_approval.id,
                        grant_id,
                        policy_digest: existing_approval.policy_digest,
                        action: escalation.requirement.action,
                        requested: escalation.requirement.requested,
                    };
                    self.requeue_waiting_command(
                        &command.job_id,
                        command.revision,
                        self.current_authority(&context.job.session_id, Some(grant)),
                    )
                    .await?;
                    return Ok(EdgeEscalationResolution::Requeued);
                }
            }
        }
        let new_approval = NewApprovalRequest {
            id: identity.approval_id,
            job_id: latest_job.id.clone(),
            request_digest: identity.request_digest,
            policy_digest: identity.policy_digest,
            action,
            requested,
            justification: escalation.requirement.justification.clone(),
            pending_status: self.services.broker.pending_approval_status(),
        };
        let raw_event = crate::orchestrator::orchestrator::build_approval_request_event(
            crate::orchestrator::orchestrator::ApprovalRequestEventMeta {
                job_id: &latest_job.id,
                activation_id: &latest_job.activation_id,
                thread_id: &latest_job.thread_id,
                context_id: &latest_job.context_id,
                session_id: &latest_job.session_id,
                tool_call_id: &latest_job.tool_call_id,
                tool_name: &latest_job.tool_name,
                target_id: &latest_job.target_id,
                request: &latest_job.request,
                attempt_id: &latest_job.activation_id,
                root_turn_id: &activation.root_turn_id,
                trigger_event_id: &activation.trigger_event_id,
                trigger_sequence: activation.trigger_sequence,
                initiating_principal_id: latest_job.initiating_principal_id.as_deref(),
            },
            &new_approval,
        );
        let request_event = crate::orchestrator::orchestrator::restore_approval_request_event(
            self.store.as_ref(),
            raw_event,
        )
        .await?;

        let (mut job, mut approval, created) =
            crate::orchestrator::orchestrator::execution_approval_records(
                self.services
                    .execution_approvals
                    .park_running_job_for_edge_approval(
                        &latest_job.id,
                        &original_claim_token,
                        new_approval,
                        &request_event,
                    )
                    .await?,
                "park Edge job for control-plane approval",
            )?;
        if created || approval.status.is_pending() {
            self.bus.dispatch_persisted(request_event).await?;
            if !created && approval.status == ApprovalStatus::PendingHuman {
                if let Some(escalation_event) = self
                    .store
                    .query(crate::memory::QueryFilter {
                        event_id: Some(format!("approval_escalated_{}_pending_human", approval.id)),
                        ..crate::memory::QueryFilter::default()
                    })
                    .await?
                    .into_iter()
                    .next()
                {
                    self.bus.dispatch_persisted(escalation_event).await?;
                }
            }
        }

        if approval.status.is_pending() {
            let review_request = ApprovalRequest {
                approval_id: approval.id.clone(),
                context_id: job.context_id.clone(),
                session_id: job.session_id.clone(),
                attempt_id: job.activation_id.clone(),
                thread_id: job.thread_id.clone(),
                root_turn_id: activation.root_turn_id.clone(),
                trigger_event_id: activation.trigger_event_id.clone(),
                trigger_sequence: activation.trigger_sequence,
                model_alias: activation.model_alias.clone(),
                action: escalation.requirement.action.clone(),
                requested: escalation.requirement.requested.clone(),
                justification: escalation.requirement.justification.clone(),
                secret_request: None,
                lease_offer: lease_offer.clone(),
            };
            let mut decision = None;
            if approval.status == ApprovalStatus::PendingAuto {
                let escalation_reason =
                    match self.services.broker.review_automatic(&review_request).await {
                        Ok(ApprovalDecision::AskHuman { rationale, .. }) => Some(format!(
                            "automatic reviewer requested human review: {rationale}"
                        )),
                        Ok(reviewed) => {
                            decision = Some(reviewed);
                            None
                        }
                        Err(error) => {
                            Some(format!("automatic reviewer could not complete: {error}"))
                        }
                    };
                if let Some(reason) = escalation_reason {
                    tracing::warn!(
                        approval_id = %approval.id,
                        job_id = %job.id,
                        reason,
                        event_code = "runtime.edge.approval.auto_review_escalated",
                        "Control-plane automatic approval review for Edge job escalated to human review"
                    );
                    let commit = self
                        .services
                        .approvals
                        .commit_approval_escalation_to_human(
                            &approval.id,
                            approval.revision,
                            &reason,
                        )
                        .await?;
                    approval = match commit.mutation {
                        ApprovalMutation::Updated(record)
                        | ApprovalMutation::Existing(record)
                        | ApprovalMutation::Conflict {
                            current: record, ..
                        }
                        | ApprovalMutation::Rejected {
                            current: record, ..
                        } => record,
                        ApprovalMutation::NotFound => {
                            return Err(format!(
                                "Approval '{}' disappeared while escalating Edge review to human",
                                approval.id
                            )
                            .into());
                        }
                        ApprovalMutation::Created(_) => {
                            return Err(
                                "Approval escalation unexpectedly created a new authority".into()
                            );
                        }
                    };
                    if commit.event_created {
                        if let Some(escalation_event) = commit.event {
                            self.bus.dispatch_persisted(escalation_event).await?;
                        }
                    }
                }
            }

            if approval.status == ApprovalStatus::PendingHuman && decision.is_none() {
                if let Some(latest_approval) =
                    self.services.approvals.get_approval(&approval.id).await?
                {
                    if !latest_approval.status.is_pending() {
                        approval = latest_approval;
                    }
                }
            }

            if approval.status == ApprovalStatus::PendingHuman && decision.is_none() {
                let mut review_fut =
                    std::pin::pin!(self.services.broker.review_human(&review_request));
                let mut check_tick = tokio::time::interval(Duration::from_millis(200));
                check_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                check_tick.tick().await;
                loop {
                    tokio::select! {
                        reviewed = &mut review_fut => {
                            decision = Some(reviewed?);
                            break;
                        }
                        _ = check_tick.tick() => {
                            if let Some(latest_approval) =
                                self.services.approvals.get_approval(&approval.id).await?
                            {
                                approval = latest_approval;
                                if !approval.status.is_pending() {
                                    break;
                                }
                            }
                            if self
                                .services
                                .broker
                                .profile_for_session(&context.job.session_id)
                                .full_access()
                            {
                                let commit = self
                                    .services
                                    .approvals
                                    .commit_approval_cancellation(
                                        &approval.id,
                                        approval.revision,
                                        "superseded by live full_access permission mode",
                                    )
                                    .await?;
                                if commit.event_created {
                                    if let Some(event) = commit.event {
                                        let _ = self.bus.dispatch_persisted(event).await;
                                    }
                                }
                                let cancelled = matches!(
                                    &commit.mutation,
                                    ApprovalMutation::Updated(record) | ApprovalMutation::Existing(record)
                                        if record.status == ApprovalStatus::Cancelled
                                );
                                if !cancelled {
                                    match commit.mutation {
                                        ApprovalMutation::Conflict { current, .. }
                                        | ApprovalMutation::Rejected { current, .. } => {
                                            approval = current;
                                            if !approval.status.is_pending() {
                                                break;
                                            }
                                        }
                                        _ => {}
                                    }
                                } else {
                                    self.restore_claim_if_waiting(
                                        &job.id,
                                        &original_worker_id,
                                        &original_claim_token,
                                    ).await?;
                                    self.requeue_waiting_command(
                                        &command.job_id,
                                        command.revision,
                                        self.current_authority(&context.job.session_id, None),
                                    ).await?;
                                    return Ok(EdgeEscalationResolution::Requeued);
                                }
                            }
                            if let Some(latest_job) = self.store.get_execution_job(&job.id).await? {
                                if latest_job.cancel_requested_at.is_some() || latest_job.status.is_terminal() {
                                    let reason = latest_job.cancel_reason.clone().unwrap_or_else(|| {
                                        "Execution Job was cancelled while waiting for human approval"
                                            .to_string()
                                    });
                                    let commit = self
                                        .services
                                        .approvals
                                        .commit_approval_cancellation(
                                            &approval.id,
                                            approval.revision,
                                            &reason,
                                        )
                                        .await?;
                                    if commit.event_created {
                                        if let Some(event) = commit.event {
                                            let _ = self.bus.dispatch_persisted(event).await;
                                        }
                                    }
                                    self.restore_claim_if_waiting(
                                        &job.id,
                                        &original_worker_id,
                                        &original_claim_token,
                                    )
                                    .await?;
                                    self.cancel_waiting_command(
                                        &command.job_id,
                                        command.revision,
                                        &reason,
                                    )
                                    .await?;
                                    return Ok(EdgeEscalationResolution::Cancelled(reason));
                                }
                                job = latest_job;
                            }
                        }
                    }
                }
            }

            if decision.is_some() {
                if let Some(latest_job) = self.store.get_execution_job(&job.id).await? {
                    if latest_job.cancel_requested_at.is_some() || latest_job.status.is_terminal() {
                        let reason = latest_job.cancel_reason.clone().unwrap_or_else(|| {
                            "Execution Job was cancelled before approval decision was committed"
                                .to_string()
                        });
                        self.cancel_pending_approvals_for_job(&latest_job.id, &reason)
                            .await?;
                        self.restore_claim_if_waiting(
                            &latest_job.id,
                            &original_worker_id,
                            &original_claim_token,
                        )
                        .await?;
                        self.cancel_waiting_command(&command.job_id, command.revision, &reason)
                            .await?;
                        return Ok(EdgeEscalationResolution::Cancelled(reason));
                    }
                    job = latest_job;
                }
                if let Some(latest_approval) =
                    self.services.approvals.get_approval(&approval.id).await?
                {
                    if !latest_approval.status.is_pending() {
                        approval = latest_approval;
                        decision = None;
                    }
                }
            }

            if let Some(decision) = decision {
                let resolution =
                    crate::orchestrator::orchestrator::approval_resolution_from_decision(
                        decision,
                        lease_offer.as_ref(),
                    )?;
                let commit = self
                    .services
                    .approvals
                    .commit_approval_decision(&approval.id, approval.revision, resolution)
                    .await?;
                let (updated, _changed) =
                    crate::orchestrator::orchestrator::approval_record_from_mutation(
                        commit.mutation,
                        "persist Edge approval decision",
                    )?;
                approval = updated;
                if commit.event_created {
                    if let Some(decision_event) = commit.event {
                        self.bus.dispatch_persisted(decision_event).await?;
                    }
                }
            }
        }

        crate::orchestrator::orchestrator::ensure_approved_capability_lease(
            &self.services,
            &approval,
            lease_offer.as_ref(),
            objective_scope_id.as_deref(),
        )
        .await?;

        match approval.status {
            ApprovalStatus::Allowed => {
                let latest_job = self
                    .store
                    .get_execution_job(&job.id)
                    .await?
                    .ok_or_else(|| {
                        format!("Execution Job '{}' disappeared before grant claim", job.id)
                    })?;
                if latest_job.cancel_requested_at.is_some() || latest_job.status.is_terminal() {
                    let reason = latest_job.cancel_reason.clone().unwrap_or_else(|| {
                        "Execution Job was cancelled before Edge execution resumed".to_string()
                    });
                    self.restore_claim_if_waiting(
                        &latest_job.id,
                        &original_worker_id,
                        &original_claim_token,
                    )
                    .await?;
                    self.cancel_waiting_command(&command.job_id, command.revision, &reason)
                        .await?;
                    return Ok(EdgeEscalationResolution::Cancelled(reason));
                }
                let grant_id = approval
                    .grant_id
                    .clone()
                    .ok_or("Allowed Edge Approval is missing persisted grant_id")?;
                let (_claimed_job, consumed_approval, _) =
                    crate::orchestrator::orchestrator::execution_approval_records(
                        self.services
                            .execution_approvals
                            .claim_execution_job_with_grant(
                                &latest_job.id,
                                latest_job.revision,
                                &approval.id,
                                approval.revision,
                                &original_worker_id,
                                &original_claim_token,
                                self.job_lease_expiry(),
                            )
                            .await?,
                        "consume Edge approval grant and restore claim",
                    )?;
                let grant = DurableApprovalGrant {
                    approval_id: consumed_approval.id,
                    grant_id,
                    policy_digest: consumed_approval.policy_digest,
                    action: escalation.requirement.action,
                    requested: escalation.requirement.requested,
                };
                self.requeue_waiting_command(
                    &command.job_id,
                    command.revision,
                    self.current_authority(&context.job.session_id, Some(grant)),
                )
                .await?;
                Ok(EdgeEscalationResolution::Requeued)
            }
            ApprovalStatus::Denied | ApprovalStatus::Cancelled => {
                let reason = approval
                    .rationale
                    .clone()
                    .or(approval.cancel_reason.clone())
                    .unwrap_or_else(|| {
                        "Approval did not authorize this Edge operation".to_string()
                    });
                self.restore_claim_if_waiting(&job.id, &original_worker_id, &original_claim_token)
                    .await?;
                self.cancel_waiting_command(&command.job_id, command.revision, &reason)
                    .await?;
                Ok(EdgeEscalationResolution::Cancelled(reason))
            }
            ApprovalStatus::PendingAuto | ApprovalStatus::PendingHuman => Err(format!(
                "Edge Approval '{}' remained in state {} after reviewer hand-off",
                approval.id,
                approval.status.as_str()
            )
            .into()),
        }
    }
}

fn resolve_escalation_original_claim(
    latest_job: &crate::memory::ExecutionJobRecord,
    context_job: &crate::memory::ExecutionJobRecord,
) -> Result<(String, String), TargetExecutionError> {
    let original_worker_id = latest_job
        .claimed_by
        .clone()
        .or_else(|| context_job.claimed_by.clone())
        .unwrap_or_else(|| "runtime".to_string());
    let original_claim_token = match latest_job.status {
        ExecutionJobStatus::Running => latest_job
            .claim_token
            .clone()
            .ok_or("Running Edge Execution Job is missing its claim token for approval park")?,
        ExecutionJobStatus::WaitingApproval => latest_job
            .claim_token
            .clone()
            .or_else(|| context_job.claim_token.clone())
            .ok_or(
                "WaitingApproval Edge Execution Job is missing an original claim token for replay",
            )?,
        status => {
            return Err(format!(
                "Edge Execution Job '{}' in state {} cannot request or replay approval",
                latest_job.id,
                status.as_str()
            )
            .into());
        }
    };
    Ok((original_worker_id, original_claim_token))
}

#[cfg(test)]
mod tests {
    use super::resolve_escalation_original_claim;
    use crate::memory::{ExecutionJobRecord, ExecutionJobStatus, ExecutionRetrySafety};
    use chrono::Utc;

    fn sample_job(
        status: ExecutionJobStatus,
        claimed_by: Option<&str>,
        claim_token: Option<&str>,
    ) -> ExecutionJobRecord {
        let now = Utc::now();
        ExecutionJobRecord {
            id: "job-1".to_string(),
            revision: 1,
            activation_id: "act-1".to_string(),
            thread_id: "thread-1".to_string(),
            agent_id: "agent-1".to_string(),
            context_id: "ctx-1".to_string(),
            session_id: "sess-1".to_string(),
            initiating_principal_id: None,
            target_id: "edge-1".to_string(),
            tool_call_id: "call-1".to_string(),
            tool_name: "exec".to_string(),
            request: serde_json::json!({"command": "echo ok"}),
            status,
            retry_safety: ExecutionRetrySafety::Idempotent,
            claimed_by: claimed_by.map(ToOwned::to_owned),
            claim_token: claim_token.map(ToOwned::to_owned),
            lease_expires_at: None,
            heartbeat_at: None,
            approval_ref: None,
            side_effect_started_at: None,
            cancel_requested_at: None,
            cancel_reason: None,
            progress_ref: None,
            checkpoint_generation: None,
            checkpoint_due_at: None,
            result_event_id: None,
            result_refs: Vec::new(),
            error: None,
            exit_code: None,
            created_at: now,
            started_at: None,
            updated_at: now,
            finished_at: None,
        }
    }

    #[test]
    fn round7_waiting_approval_edge_replay_falls_back_to_context_job_claim() {
        let context_job = sample_job(
            ExecutionJobStatus::Running,
            Some("edge-worker-1"),
            Some("claim-token-1"),
        );
        let waiting_latest = sample_job(ExecutionJobStatus::WaitingApproval, None, None);

        let (worker_id, claim_token) =
            resolve_escalation_original_claim(&waiting_latest, &context_job)
                .expect("WaitingApproval replay should reuse context.job claim token");
        assert_eq!(worker_id, "edge-worker-1");
        assert_eq!(claim_token, "claim-token-1");

        let queued_latest = sample_job(ExecutionJobStatus::Queued, None, None);
        assert!(resolve_escalation_original_claim(&queued_latest, &context_job).is_err());
    }

    #[tokio::test]
    async fn resolve_escalation_restores_request_permission_mode_for_full_access_and_preserves_request_approval(
    ) {
        use super::{EdgeApprovalCoordinator, EdgeApprovalEscalation, EdgeEscalationResolution};
        use crate::approval::{
            ApprovalAction, ApprovalScope, CapabilityDelta, DenyAllApprovalProvider,
            HumanApprovalHub,
        };
        use crate::event::{Event, InMemoryEventBus, TYPE_USER_MESSAGE};
        use crate::execution_target::EDGE_EXECUTION_AUTHORITY_KEY;
        use crate::memory::{
            sqlite::SqliteStore, ActivationStore, ApprovalFilter, ApprovalStatus, ApprovalStore,
            EdgeExecutionStore, EventStore, ExecutionJobMutation, ExecutionJobStore,
            ExecutionRetrySafety, ExecutionTargetKind, ExecutionTargetRegistration,
            ExecutionTargetStatus, ExecutionTargetStore, NewAgent, NewCognitiveContext,
            NewEdgeCommand, NewExecutionJob, NewNodePairingCode, NewPrincipal, NewSession,
            NewThread, NewThreadActivation, PairExecutionNode, RuntimeStore, SessionDirectoryStore,
            SessionMountKind, ThreadStore, ThreadSupervision,
        };
        use crate::orchestrator::orchestrator::DurableApprovalServices;
        use crate::permission::{
            ApprovalRequirement, PermissionBroker, PermissionConfig, PermissionMode,
            PermissionProfile,
        };
        use std::sync::Arc;

        let db = tempfile::NamedTempFile::new().unwrap();
        let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
        let broker = Arc::new(PermissionBroker::new(
            Arc::new(PermissionProfile::from_config(&PermissionConfig::default()).unwrap()),
            Arc::new(DenyAllApprovalProvider::new("test deny")),
        ));
        let services = DurableApprovalServices::new(
            broker,
            Arc::clone(&store) as Arc<dyn crate::memory::ApprovalStore>,
            Arc::clone(&store) as Arc<dyn crate::memory::ExecutionApprovalStore>,
            Arc::clone(&store) as Arc<dyn crate::memory::CapabilityLeaseStore>,
            HumanApprovalHub::default(),
            true,
            true,
            300,
        );
        let coordinator = EdgeApprovalCoordinator::new(
            services,
            Arc::clone(&store) as Arc<dyn RuntimeStore>,
            Arc::new(InMemoryEventBus::default()),
            120,
        );

        store
            .ensure_agent(NewAgent {
                id: "agent-edge".into(),
                title: "Edge Test".into(),
                root_context_id: "ctx-edge".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "ctx-edge".into(),
                agent_id: "agent-edge".into(),
                title: "Edge Ctx".into(),
            })
            .await
            .unwrap();
        store
            .ensure_principal(NewPrincipal {
                id: "alice".into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
        store
            .create_session_for_principal(
                NewSession {
                    id: "sess-edge".into(),
                    agent_id: "agent-edge".into(),
                    context_id: "ctx-edge".into(),
                    parent_session_id: None,
                    title: "Edge Sess".into(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
                "alice",
            )
            .await
            .unwrap();
        store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: "edge-mac-pair".into(),
                owner_principal_id: "alice".into(),
                expires_at: Utc::now() + chrono::Duration::minutes(5),
            })
            .await
            .unwrap();
        store
            .pair_execution_node(PairExecutionNode {
                code_hash: "edge-mac-pair".into(),
                node_id: "node-mac".into(),
                name: "Mac Mini".into(),
                device_key_fingerprint: "fp-mac".into(),
                device_public_key: "00112233".into(),
                protocol_version: 1,
                platform: Some("macos-aarch64".into()),
                capabilities: vec!["read".into()],
                metadata: serde_json::json!({}),
            })
            .await
            .unwrap();
        let target_record = store
            .register_execution_target(ExecutionTargetRegistration {
                id: "edge-mac".into(),
                owner_principal_id: Some("alice".into()),
                provider_node_id: Some("node-mac".into()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Mac Mini".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("macos-aarch64".into()),
                workspace_root: Some("/workspace".into()),
                capabilities: vec!["read".into()],
                metadata: serde_json::json!({"node_owned_tool_approval": true}),
                policy_digest: "edge-policy-1".into(),
                last_seen_at: Some(Utc::now()),
            })
            .await
            .unwrap();

        for (suffix, mode, expect_full_access) in [
            ("full", PermissionMode::FullAccess, true),
            ("ask", PermissionMode::RequestApproval, false),
        ] {
            let root_id = format!("root-{suffix}");
            let mut payload = serde_json::Map::new();
            payload.insert("context_id".into(), serde_json::json!("ctx-edge"));
            payload.insert("session_id".into(), serde_json::json!("sess-edge"));
            payload.insert("principal_id".into(), serde_json::json!("alice"));
            payload.insert("request_permission_mode".into(), serde_json::json!(mode));
            store
                .append(Event::new(
                    root_id.clone(),
                    "User-alice".into(),
                    TYPE_USER_MESSAGE.into(),
                    "chat/user_message".into(),
                    payload,
                ))
                .await
                .unwrap();
            store
                .ensure_thread(NewThread {
                    response_annotations: crate::response_annotations::Protocol::Off,
                    model_alias: None,
                    reasoning_effort: None,
                    id: format!("thread-{suffix}"),
                    agent_id: "agent-edge".into(),
                    context_id: "ctx-edge".into(),
                    session_id: "sess-edge".into(),
                    initiating_principal_id: Some("alice".into()),
                    root_turn_id: root_id.clone(),
                    kind: crate::memory::ThreadKind::Execution,
                    executor_kind: "self".into(),
                    executor_id: None,
                    target_id: Some("edge-mac".into()),
                    supervision: ThreadSupervision::legacy(),
                })
                .await
                .unwrap();
            store
                .ensure_thread_activation(NewThreadActivation {
                    id: format!("act-{suffix}"),
                    agent_id: "agent-edge".into(),
                    context_id: "ctx-edge".into(),
                    session_id: "sess-edge".into(),
                    initiating_principal_id: Some("alice".into()),
                    trigger_event_id: root_id.clone(),
                    trigger_sequence: 1,
                    trigger_kind: "chat/user_message".into(),
                    parent_activation_id: None,
                    root_turn_id: root_id,
                })
                .await
                .unwrap();
            let job_id = format!("job-{suffix}");
            let job = store
                .create_execution_job(NewExecutionJob {
                    id: job_id.clone(),
                    activation_id: format!("act-{suffix}"),
                    thread_id: format!("thread-{suffix}"),
                    agent_id: "agent-edge".into(),
                    context_id: "ctx-edge".into(),
                    session_id: "sess-edge".into(),
                    initiating_principal_id: Some("alice".into()),
                    target_id: "edge-mac".into(),
                    tool_call_id: format!("call-{suffix}"),
                    tool_name: "read".into(),
                    request: serde_json::json!({"path": "/Users/alice/Desktop/a.png"}),
                    retry_safety: ExecutionRetrySafety::Idempotent,
                    requires_approval: false,
                })
                .await
                .unwrap();
            let job = match store
                .claim_execution_job(
                    &job.id,
                    job.revision,
                    "edge-worker",
                    &format!("claim-{suffix}"),
                    Utc::now() + chrono::Duration::seconds(60),
                    None,
                )
                .await
                .unwrap()
            {
                ExecutionJobMutation::Updated(job) => job,
                other => panic!("unexpected claim receipt: {other:?}"),
            };
            let _command = store
                .create_edge_command(NewEdgeCommand {
                    job_id: job.id.clone(),
                    target_id: "edge-mac".into(),
                    provider_node_id: "node-mac".into(),
                    tool_name: "read".into(),
                    arguments: r#"{"path":"/Users/alice/Desktop/a.png"}"#.into(),
                    route: serde_json::json!({
                        "target_id": "edge-mac",
                        "backend_kind": "edge_node",
                        "provider_node_id": "node-mac",
                        "policy_digest": "edge-policy-1",
                        "scope": {
                            "principal_id": "alice",
                            "agent_id": "agent-edge",
                            "context_id": "ctx-edge",
                            "session_id": "sess-edge",
                            "thread_id": format!("thread-{suffix}"),
                        }
                    }),
                })
                .await
                .unwrap();
            let escalation = EdgeApprovalEscalation {
                requirement: ApprovalRequirement {
                    action: ApprovalAction::ToolOperation {
                        tool: "read".into(),
                        operation: "read".into(),
                        target: None,
                    },
                    requested: CapabilityDelta {
                        read_roots: vec!["/Users/alice/Desktop/a.png".into()],
                        ..CapabilityDelta::default()
                    },
                    justification: "Read image outside workspace".into(),
                    requested_scope: ApprovalScope::Thread,
                },
                edge_policy_digest: "edge-policy-1".into(),
                workspace_root: "/workspace".into(),
                escalated_at: Utc::now(),
            };
            let escalation_json = serde_json::to_value(&escalation).unwrap();
            let claimed_cmd = store
                .claim_edge_command(
                    "node-mac",
                    "edge-worker",
                    &format!("cmd-claim-{suffix}"),
                    Utc::now() + chrono::Duration::seconds(60),
                    10,
                )
                .await
                .unwrap()
                .expect("claimed command");
            let parked_cmd = match store
                .escalate_edge_command_approval(
                    &claimed_cmd.job_id,
                    claimed_cmd.revision,
                    &format!("cmd-claim-{suffix}"),
                    escalation_json,
                )
                .await
                .unwrap()
            {
                crate::memory::EdgeCommandMutation::Updated(cmd) => cmd,
                other => panic!("unexpected escalate mutation: {other:?}"),
            };
            let ctx = super::TargetExecutionContext {
                target: target_record.clone(),
                job,
            };
            let resolution = coordinator
                .resolve_escalation(&ctx, &parked_cmd, escalation)
                .await
                .unwrap();
            let approvals = store
                .list_approvals(ApprovalFilter {
                    job_id: Some(job_id.clone()),
                    ..Default::default()
                })
                .await
                .unwrap();
            if expect_full_access {
                assert_eq!(resolution, EdgeEscalationResolution::Requeued);
                let updated = store.get_edge_command(&job_id).await.unwrap().unwrap();
                let authority: super::EdgeExecutionAuthority =
                    serde_json::from_value(updated.route[EDGE_EXECUTION_AUTHORITY_KEY].clone())
                        .unwrap();
                assert!(authority.full_access);
                assert_eq!(authority.permission_mode, mode);
                assert!(approvals.is_empty());
            } else {
                // RequestApproval must enter approval gate (rejected here by DenyAllApprovalProvider), never FullAccess.
                assert!(matches!(resolution, EdgeEscalationResolution::Cancelled(_)));
                assert_eq!(approvals.len(), 1);
                assert_eq!(approvals[0].status, ApprovalStatus::Denied);
            }
        }
    }

    #[tokio::test]
    async fn joint_full_access_window_continuous_remote_reads_lease_reuse_and_negatives() {
        use super::{EdgeApprovalCoordinator, EdgeApprovalEscalation, EdgeEscalationResolution};
        use crate::approval::{
            ApprovalAction, ApprovalDecision, ApprovalProvider, ApprovalRequest, ApprovalScope,
            CapabilityDelta, HumanApprovalHub,
        };
        use crate::computer_use::ComputerTool;
        use crate::event::{Event, InMemoryEventBus, TYPE_USER_MESSAGE};
        use crate::memory::{
            sqlite::SqliteStore, ActivationStore, ApprovalFilter, ApprovalStore,
            CapabilityLeaseFilter, CapabilityLeaseStore, EdgeCommandStatus, EdgeExecutionStore,
            EventStore, ExecutionJobMutation, ExecutionJobStore, ExecutionTargetKind,
            ExecutionTargetRegistration, ExecutionTargetStatus, ExecutionTargetStore, NewAgent,
            NewCognitiveContext, NewEdgeCommand, NewExecutionJob, NewNodePairingCode, NewPrincipal,
            NewSession, NewThread, NewThreadActivation, PairExecutionNode, RuntimeStore,
            SessionDirectoryStore, SessionMountKind, ThreadKind, ThreadLifetime, ThreadStore,
            ThreadSupervision, ThreadSupervisorKind,
        };
        use crate::orchestrator::orchestrator::DurableApprovalServices;
        use crate::permission::{
            ApprovalRequirement, PermissionBroker, PermissionConfig, PermissionMode,
            PermissionProfile, RequestPermissions,
        };
        use crate::tool::Tool;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        struct CountingAllowLeaseProvider(AtomicUsize);
        #[async_trait::async_trait]
        impl ApprovalProvider for CountingAllowLeaseProvider {
            async fn review(
                &self,
                _request: &ApprovalRequest,
            ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(ApprovalDecision::AllowLease {
                    rationale: "human approved thread lease in joint verification".into(),
                    risk_tags: vec![
                        "human-approved".into(),
                        crate::approval::CAPABILITY_LEASE_APPROVED_RISK_TAG.into(),
                        crate::approval::capability_lease_scope_risk_tag(
                            crate::memory::CapabilityLeaseScope::Thread,
                        )
                        .into(),
                    ],
                })
            }
        }

        let db = tempfile::NamedTempFile::new().unwrap();
        let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
        // Runtime startup is AutoReview; Session overrides to RequestApproval.
        // This reproduces the exact startup != session mode drift fixed by 592325a4.
        let startup = PermissionProfile::from_config(&PermissionConfig {
            mode: PermissionMode::AutoReview,
            ..PermissionConfig::default()
        })
        .unwrap();
        let approval_counter = Arc::new(CountingAllowLeaseProvider(AtomicUsize::new(0)));
        let broker = Arc::new(PermissionBroker::new(
            Arc::new(startup),
            approval_counter.clone(),
        ));
        broker.set_session_permission_mode("sess-joint", Some(PermissionMode::RequestApproval));

        let services = DurableApprovalServices::new(
            broker.clone(),
            Arc::clone(&store) as Arc<dyn ApprovalStore>,
            Arc::clone(&store) as Arc<dyn crate::memory::ExecutionApprovalStore>,
            Arc::clone(&store) as Arc<dyn CapabilityLeaseStore>,
            HumanApprovalHub::default(),
            true,
            true,
            300,
        );
        let coordinator = EdgeApprovalCoordinator::new(
            services,
            Arc::clone(&store) as Arc<dyn RuntimeStore>,
            Arc::new(InMemoryEventBus::default()),
            120,
        );

        store
            .ensure_agent(NewAgent {
                id: "agent-joint".into(),
                title: "Joint Auth Agent".into(),
                root_context_id: "ctx-joint".into(),
            })
            .await
            .unwrap();
        store
            .ensure_context(NewCognitiveContext {
                id: "ctx-joint".into(),
                agent_id: "agent-joint".into(),
                title: "Joint Auth Context".into(),
            })
            .await
            .unwrap();
        store
            .ensure_principal(NewPrincipal {
                id: "alice".into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
        store
            .ensure_principal(NewPrincipal {
                id: "bob".into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
        store
            .create_session_for_principal(
                NewSession {
                    id: "sess-joint".into(),
                    agent_id: "agent-joint".into(),
                    context_id: "ctx-joint".into(),
                    parent_session_id: None,
                    title: "Joint Auth Session".into(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
                "alice",
            )
            .await
            .unwrap();
        store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: "edge-mac-joint-pair".into(),
                owner_principal_id: "alice".into(),
                expires_at: Utc::now() + chrono::Duration::minutes(5),
            })
            .await
            .unwrap();
        store
            .pair_execution_node(PairExecutionNode {
                code_hash: "edge-mac-joint-pair".into(),
                node_id: "node-mac-joint".into(),
                name: "Alice Mac Edge".into(),
                device_key_fingerprint: "fp-mac-joint".into(),
                device_public_key: "0011223344".into(),
                protocol_version: 1,
                platform: Some("macos-aarch64".into()),
                capabilities: vec!["read".into(), "list_files".into(), "computer_use".into()],
                metadata: serde_json::json!({}),
            })
            .await
            .unwrap();

        let target = store
            .register_execution_target(ExecutionTargetRegistration {
                id: "edge-mac-joint".into(),
                owner_principal_id: Some("alice".into()),
                provider_node_id: Some("node-mac-joint".into()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Alice Mac Edge".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("macos-aarch64".into()),
                workspace_root: Some("/workspace".into()),
                capabilities: vec!["read".into(), "list_files".into(), "computer_use".into()],
                metadata: serde_json::json!({"node_owned_tool_approval": true}),
                policy_digest: "edge-policy-joint-1".into(),
                last_seen_at: Some(Utc::now()),
            })
            .await
            .unwrap();

        // 1) Root WeChat input carrying FullAccess + spawned child thread inheriting via schedule_tx
        let fa_root_id = "ev-wx-full-access".to_string();
        let mut fa_payload = serde_json::Map::new();
        fa_payload.insert("context_id".into(), serde_json::json!("ctx-joint"));
        fa_payload.insert("session_id".into(), serde_json::json!("sess-joint"));
        fa_payload.insert("principal_id".into(), serde_json::json!("alice"));
        fa_payload.insert(
            "request_permission_mode".into(),
            serde_json::json!("full_access"),
        );
        fa_payload.insert(
            "text".into(),
            serde_json::json!("查看窗口并连续读取三张远端图片"),
        );
        store
            .append(Event::new(
                fa_root_id.clone(),
                "User-alice".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                fa_payload,
            ))
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "thread-fa-root".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                root_turn_id: fa_root_id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: Some("edge-mac-joint".into()),
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-fa-root".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                trigger_event_id: fa_root_id.clone(),
                trigger_sequence: 1,
                trigger_kind: "chat/user_message".into(),
                parent_activation_id: None,
                root_turn_id: fa_root_id.clone(),
            })
            .await
            .unwrap();

        // Child thread spawned by schedule_tx from act-fa-root (synthetic root_turn_id)
        let child_root = "sched-child-root-1".to_string();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "thread-fa-child".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                root_turn_id: child_root.clone(),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: Some("edge-mac-joint".into()),
                supervision: ThreadSupervision {
                    lifetime: ThreadLifetime::Attached,
                    supervisor_kind: ThreadSupervisorKind::Thread,
                    supervisor_id: Some("thread-fa-root".into()),
                    generation: 1,
                    parent_thread_id: Some("thread-fa-root".into()),
                    origin_evaluation_id: Some("act-fa-root".into()),
                    ..ThreadSupervision::legacy()
                },
            })
            .await
            .unwrap();
        let child_act = store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-fa-child".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                trigger_event_id: child_root.clone(),
                trigger_sequence: 2,
                trigger_kind: "schedule/trigger".into(),
                parent_activation_id: Some("act-fa-root".into()),
                root_turn_id: child_root,
            })
            .await
            .unwrap();

        // Verify Window View (computer_use.windows):
        // - Under FullAccess (direct root AND inherited child thread): 0 approvals!
        // - Under ordinary RequestApproval: 1 approval required (list_windows)!
        let computer_tool = ComputerTool {
            manager: Arc::new(crate::computer_use::Computer::default()),
            permissions: broker.clone(),
        };
        let child_perms =
            RequestPermissions::resolve_with_stores(store.as_ref(), store.as_ref(), &child_act)
                .await
                .unwrap();
        assert_eq!(child_perms.mode, Some(PermissionMode::FullAccess));

        let win_req_in_child_fa = crate::permission::CURRENT_REQUEST_PERMISSION_MODE.sync_scope(
            ("sess-joint".into(), child_perms.mode),
            || {
                crate::tool::CURRENT_SESSION_ID.sync_scope("sess-joint".into(), || {
                    computer_tool
                        .approval_requirement(r#"{"action":"windows"}"#)
                        .unwrap()
                })
            },
        );
        assert!(
            win_req_in_child_fa.is_none(),
            "FullAccess inherited across schedule_tx child thread must authorize computer_use.windows with 0 approvals"
        );

        let win_req_in_ordinary =
            crate::tool::CURRENT_SESSION_ID.sync_scope("sess-joint".into(), || {
                computer_tool
                    .approval_requirement(r#"{"action":"windows"}"#)
                    .unwrap()
            });
        assert!(
            win_req_in_ordinary.is_some(),
            "Ordinary RequestApproval session must require human approval for computer_use.windows"
        );

        // Verify Fix 1 (Yao Plan CURRENT_SESSION_ID): when request_permission_mode is None
        // and the Session itself is in FullAccess, tools inside CURRENT_SESSION_ID.scope see
        // FullAccess (0 approvals); without CURRENT_SESSION_ID they fell back to startup mode.
        broker.set_session_permission_mode("sess-plan-only", Some(PermissionMode::FullAccess));
        let plan_with_session_scope = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .sync_scope(("sess-plan-only".into(), None), || {
                crate::tool::CURRENT_SESSION_ID.sync_scope("sess-plan-only".into(), || {
                    computer_tool
                        .approval_requirement(r#"{"action":"windows"}"#)
                        .unwrap()
                })
            });
        assert!(
            plan_with_session_scope.is_none(),
            "Session-level FullAccess with request_permission_mode=None MUST take effect inside CURRENT_SESSION_ID.scope"
        );
        let plan_without_session_scope = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .sync_scope(("sess-plan-only".into(), None), || {
                computer_tool
                    .approval_requirement(r#"{"action":"windows"}"#)
                    .unwrap()
            });
        assert!(
            plan_without_session_scope.is_some(),
            "Without CURRENT_SESSION_ID.scope, startup AutoReview/non-FullAccess fallback required approval (proving Fix 1)"
        );

        // 2) Continuous remote reads of 3 images outside Edge workspace under FullAccess,
        // including initial dispatch via current_authority_for_job WITHOUT ambient task-local!
        let mut last_valid_job = None;
        for idx in 1..=3 {
            let path = format!("/Users/alice/Desktop/remote_img_{idx}.png");
            let act_id = if idx == 3 {
                "act-fa-child"
            } else {
                "act-fa-root"
            };
            let thread_id = if idx == 3 {
                "thread-fa-child"
            } else {
                "thread-fa-root"
            };
            let job_id = format!("job-fa-img-{idx}");
            let job = store
                .create_execution_job(NewExecutionJob {
                    id: job_id.clone(),
                    activation_id: act_id.into(),
                    thread_id: thread_id.into(),
                    agent_id: "agent-joint".into(),
                    context_id: "ctx-joint".into(),
                    session_id: "sess-joint".into(),
                    initiating_principal_id: Some("alice".into()),
                    target_id: target.id.clone(),
                    tool_call_id: format!("call-fa-img-{idx}"),
                    tool_name: "read".into(),
                    request: serde_json::json!({"path": path}),
                    retry_safety: ExecutionRetrySafety::Idempotent,
                    requires_approval: false,
                })
                .await
                .unwrap();

            // Initial dispatch authority (no ambient task-local set!) MUST carry full_access=true
            let initial_auth = coordinator
                .current_authority_for_job(&job, None)
                .await
                .unwrap();
            assert!(
                initial_auth.full_access,
                "initial Edge authority for image {idx} (act={act_id}) must carry full_access=true"
            );
            assert_eq!(initial_auth.permission_mode, PermissionMode::FullAccess);
            last_valid_job = Some(job);
        }
        assert_eq!(approval_counter.0.load(Ordering::SeqCst), 0);

        // Negative: Cross-principal & cross-project/context forgery MUST fail closed
        // at BOTH the SQLite causal boundary AND EdgeApprovalCoordinator defense-in-depth!
        let forged_principal_job = NewExecutionJob {
            id: "job-forged-principal".into(),
            activation_id: "act-fa-root".into(),
            thread_id: "thread-fa-root".into(),
            agent_id: "agent-joint".into(),
            context_id: "ctx-joint".into(),
            session_id: "sess-joint".into(),
            initiating_principal_id: Some("bob".into()),
            target_id: target.id.clone(),
            tool_call_id: "call-forged-p".into(),
            tool_name: "read".into(),
            request: serde_json::json!({"path": "/Users/alice/Desktop/remote_img_1.png"}),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        };
        assert!(
            store
                .create_execution_job(forged_principal_job)
                .await
                .is_err(),
            "SQLite causal boundary MUST reject creating cross-principal job on alice's activation"
        );
        let valid_job = last_valid_job.expect("valid job");
        let mut forged_p_rec = valid_job.clone();
        forged_p_rec.initiating_principal_id = Some("bob".into());
        assert!(
            coordinator
                .current_authority_for_job(&forged_p_rec, None)
                .await
                .is_err(),
            "cross-principal job referencing alice's FullAccess activation MUST fail closed"
        );
        let mut forged_ctx_rec = valid_job.clone();
        forged_ctx_rec.context_id = "ctx-other-project".into();
        assert!(
            coordinator
                .current_authority_for_job(&forged_ctx_rec, None)
                .await
                .is_err(),
            "cross-project/context job referencing another project's activation MUST fail closed"
        );

        // 3) Ordinary RequestApproval + Same-Scope Lease Reuse on Edge Node + Granularity Guard + Revocation
        let ra_root_id = "ev-wx-ordinary".to_string();
        let mut ra_payload = serde_json::Map::new();
        ra_payload.insert("context_id".into(), serde_json::json!("ctx-joint"));
        ra_payload.insert("session_id".into(), serde_json::json!("sess-joint"));
        ra_payload.insert("principal_id".into(), serde_json::json!("alice"));
        ra_payload.insert(
            "request_permission_mode".into(),
            serde_json::json!("request_approval"),
        );
        ra_payload.insert("text".into(), serde_json::json!("普通模式下读远端图片"));
        store
            .append(Event::new(
                ra_root_id.clone(),
                "User-alice".into(),
                TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                ra_payload,
            ))
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "thread-ra".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                root_turn_id: ra_root_id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: Some("edge-mac-joint".into()),
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-ra".into(),
                agent_id: "agent-joint".into(),
                context_id: "ctx-joint".into(),
                session_id: "sess-joint".into(),
                initiating_principal_id: Some("alice".into()),
                trigger_event_id: ra_root_id.clone(),
                trigger_sequence: 3,
                trigger_kind: "chat/user_message".into(),
                parent_activation_id: None,
                root_turn_id: ra_root_id,
            })
            .await
            .unwrap();

        let run_edge_escalation = |job_suffix: &'static str, img_path: &'static str| {
            let store = store.clone();
            let coordinator = &coordinator;
            let target = target.clone();
            async move {
                let job_id = format!("job-ra-{job_suffix}");
                let job = store
                    .create_execution_job(NewExecutionJob {
                        id: job_id.clone(),
                        activation_id: "act-ra".into(),
                        thread_id: "thread-ra".into(),
                        agent_id: "agent-joint".into(),
                        context_id: "ctx-joint".into(),
                        session_id: "sess-joint".into(),
                        initiating_principal_id: Some("alice".into()),
                        target_id: target.id.clone(),
                        tool_call_id: format!("call-ra-{job_suffix}"),
                        tool_name: "read".into(),
                        request: serde_json::json!({"path": img_path}),
                        retry_safety: ExecutionRetrySafety::Idempotent,
                        requires_approval: false,
                    })
                    .await
                    .unwrap();
                let job = match store
                    .claim_execution_job(
                        &job.id,
                        job.revision,
                        "edge-worker",
                        &format!("claim-ra-{job_suffix}"),
                        Utc::now() + chrono::Duration::seconds(60),
                        None,
                    )
                    .await
                    .unwrap()
                {
                    ExecutionJobMutation::Updated(j) => j,
                    other => panic!("unexpected claim: {other:?}"),
                };
                store
                    .create_edge_command(NewEdgeCommand {
                        job_id: job.id.clone(),
                        target_id: target.id.clone(),
                        provider_node_id: "node-mac-joint".into(),
                        tool_name: "read".into(),
                        arguments: serde_json::json!({"path": img_path}).to_string(),
                        route: serde_json::json!({
                            "target_id": target.id,
                            "backend_kind": "edge_node",
                            "provider_node_id": "node-mac-joint",
                            "policy_digest": "edge-policy-joint-1",
                            "scope": {
                                "principal_id": "alice",
                                "agent_id": "agent-joint",
                                "context_id": "ctx-joint",
                                "session_id": "sess-joint",
                                "thread_id": "thread-ra",
                            }
                        }),
                    })
                    .await
                    .unwrap();
                let escalation = EdgeApprovalEscalation {
                    requirement: ApprovalRequirement {
                        action: ApprovalAction::ToolOperation {
                            tool: "read".into(),
                            operation: "read_file".into(),
                            target: Some(img_path.into()),
                        },
                        requested: CapabilityDelta {
                            read_roots: vec![img_path.into()],
                            ..CapabilityDelta::default()
                        },
                        justification: "Read outside-workspace image".into(),
                        requested_scope: ApprovalScope::Thread,
                    },
                    edge_policy_digest: "edge-policy-joint-1".into(),
                    workspace_root: "/workspace".into(),
                    escalated_at: Utc::now(),
                };
                let claimed_cmd = store
                    .claim_edge_command(
                        "node-mac-joint",
                        "edge-worker",
                        &format!("cmd-claim-ra-{job_suffix}"),
                        Utc::now() + chrono::Duration::seconds(60),
                        10,
                    )
                    .await
                    .unwrap()
                    .unwrap();
                let parked_cmd = match store
                    .escalate_edge_command_approval(
                        &claimed_cmd.job_id,
                        claimed_cmd.revision,
                        &format!("cmd-claim-ra-{job_suffix}"),
                        serde_json::to_value(&escalation).unwrap(),
                    )
                    .await
                    .unwrap()
                {
                    crate::memory::EdgeCommandMutation::Updated(cmd) => cmd,
                    other => panic!("unexpected escalate: {other:?}"),
                };
                let ctx = super::TargetExecutionContext { target, job };
                let res = coordinator
                    .resolve_escalation(&ctx, &parked_cmd, escalation)
                    .await
                    .unwrap();
                let approvals = store
                    .list_approvals(ApprovalFilter {
                        job_id: Some(job_id.clone()),
                        ..Default::default()
                    })
                    .await
                    .unwrap();
                // Mark requeued command finished so next claim picks up next command cleanly
                let requeued = store
                    .claim_edge_command(
                        "node-mac-joint",
                        "edge-worker",
                        &format!("cmd-done-ra-{job_suffix}"),
                        Utc::now() + chrono::Duration::seconds(60),
                        10,
                    )
                    .await
                    .unwrap()
                    .expect("requeued command");
                assert_eq!(requeued.job_id, job_id);
                let _ = store
                    .finish_edge_command(
                        &requeued.job_id,
                        requeued.revision,
                        &format!("cmd-done-ra-{job_suffix}"),
                        EdgeCommandStatus::Succeeded,
                        Some("ok".into()),
                        None,
                    )
                    .await
                    .unwrap();
                (res, approvals.len())
            }
        };

        // Call 1 (img_1.png): 1 human interruption, grants Thread Capability Lease
        let (res1, apr1) = run_edge_escalation("1", "/Users/alice/Desktop/remote_img_1.png").await;
        assert_eq!(res1, EdgeEscalationResolution::Requeued);
        assert_eq!(apr1, 1);
        assert_eq!(approval_counter.0.load(Ordering::SeqCst), 1);

        // Call 2 (SAME img_1.png in same thread): 0 additional human interruptions (reuses lease!)
        let (res2, apr2) = run_edge_escalation("2", "/Users/alice/Desktop/remote_img_1.png").await;
        assert_eq!(res2, EdgeEscalationResolution::Requeued);
        assert_eq!(apr2, 0);
        assert_eq!(approval_counter.0.load(Ordering::SeqCst), 1);

        // Call 3 (DIFFERENT img_2.png in ordinary RequestApproval): ordinary single-file granularity preserved -> triggers approval!
        let (res3, apr3) = run_edge_escalation("3", "/Users/alice/Desktop/remote_img_2.png").await;
        assert_eq!(res3, EdgeEscalationResolution::Requeued);
        assert_eq!(apr3, 1);
        assert_eq!(approval_counter.0.load(Ordering::SeqCst), 2);

        // Call 4 (Revoke img_1.png lease -> MUST re-prompt human immediately!)
        let leases = store
            .list_capability_leases(CapabilityLeaseFilter {
                session_id: Some("sess-joint".into()),
                ..CapabilityLeaseFilter::default()
            })
            .await
            .unwrap();
        for lease in leases {
            store
                .revoke_capability_lease(&lease.id, lease.revision, "user revoked lease")
                .await
                .unwrap();
        }
        let (res4, apr4) = run_edge_escalation("4", "/Users/alice/Desktop/remote_img_1.png").await;
        assert_eq!(res4, EdgeEscalationResolution::Requeued);
        assert_eq!(apr4, 1);
        assert_eq!(approval_counter.0.load(Ordering::SeqCst), 3);
    }
}
