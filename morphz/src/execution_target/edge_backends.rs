use super::artifact_staging::{
    hash_file, publish_spooled_local_artifact, spool_local_artifact, StagedArtifactKind,
};
use super::edge_approval::{
    EdgeApprovalCoordinator, EdgeApprovalEscalation, EdgeEscalationResolution,
};
use super::routing_and_policy::{
    attach_artifact_transfer_routes, attach_edge_artifact_data_channel,
    edge_artifact_transfer_route_from_job, edge_command_route_from_job,
    ArtifactTransferExecutionBackend, ArtifactTransferRouteSnapshot, EdgeArtifactDataChannel,
    EdgeArtifactDataDirection, EdgeArtifactPayloadKind, ExecutionRouteSnapshot,
    ExecutionTargetBackend, TargetExecutionContext,
};
use super::{
    TargetExecutionError, EDGE_APPROVAL_WAIT_CLAIMED_BY, EDGE_EXECUTION_AUTHORITY_KEY,
    EDGE_PENDING_APPROVAL_ESCALATION_KEY,
};
use crate::approval::{ApprovalAction, CapabilityDelta};
use crate::memory::{
    EdgeCommandRecord, EdgeCommandStatus, EdgeExecutionStore, ExecutionJobMutation,
    ExecutionJobRecord, ExecutionJobStatus, ExecutionJobStore, ExecutionJobTerminal,
    ExecutionRetrySafety, ExecutionTargetKind, NewEdgeCommand, NewExecutionJob,
};
use crate::tool::{Tool, ToolExecutionResult};
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Durable outbound transport used by user-owned Edge Nodes. The cloud-side
/// evaluator never opens an inbound connection to a user's computer: it
/// materializes one idempotent command and waits for an authenticated Node to
/// claim and fence the result.
pub struct EdgeNodeBackend {
    pub(super) store: Arc<dyn EdgeExecutionStore>,
    pub(super) kind: ExecutionTargetKind,
    pub(super) poll_interval: std::time::Duration,
    pub(super) approval_coordinator: Option<Arc<EdgeApprovalCoordinator>>,
}

impl EdgeNodeBackend {
    pub fn new(store: Arc<dyn EdgeExecutionStore>) -> Self {
        Self {
            store,
            kind: ExecutionTargetKind::EdgeNode,
            poll_interval: std::time::Duration::from_millis(250),
            approval_coordinator: None,
        }
    }

    pub fn managed_ssh(store: Arc<dyn EdgeExecutionStore>) -> Self {
        Self {
            store,
            kind: ExecutionTargetKind::ManagedSsh,
            poll_interval: std::time::Duration::from_millis(250),
            approval_coordinator: None,
        }
    }

    pub fn with_poll_interval(mut self, interval: std::time::Duration) -> Self {
        self.poll_interval = interval.max(std::time::Duration::from_millis(25));
        self
    }

    pub fn with_approval_coordinator(mut self, coordinator: Arc<EdgeApprovalCoordinator>) -> Self {
        self.approval_coordinator = Some(coordinator);
        self
    }
}

fn attach_edge_execution_authority(
    coordinator: Option<&Arc<EdgeApprovalCoordinator>>,
    session_id: &str,
    route: &mut serde_json::Value,
) -> Result<(), TargetExecutionError> {
    let Some(coordinator) = coordinator else {
        return Ok(());
    };
    let grant = crate::permission::CURRENT_DURABLE_APPROVAL
        .try_with(Clone::clone)
        .ok()
        .flatten();
    let authority = coordinator.current_authority(session_id, grant);
    if let Some(map) = route.as_object_mut() {
        map.insert(
            EDGE_EXECUTION_AUTHORITY_KEY.to_string(),
            serde_json::to_value(authority)?,
        );
    }
    Ok(())
}

async fn resolve_transfer_approval_wait(
    store: &Arc<dyn EdgeExecutionStore>,
    coordinator: Option<&Arc<EdgeApprovalCoordinator>>,
    approval_escalations: &mut u32,
    job: &ExecutionJobRecord,
    target_id: &str,
    command: &EdgeCommandRecord,
    context_label: &str,
) -> Result<(), TargetExecutionError> {
    *approval_escalations = approval_escalations.saturating_add(1);
    if *approval_escalations > 3 {
        let reason = "Edge Node repeatedly escalated approval for artifact transfer without honoring granted authority; upgrade morphz-edge on the target node or write inside the node workspace".to_string();
        let _ = store
            .cancel_waiting_edge_command(&command.job_id, command.revision, reason.clone())
            .await;
        return Err(reason.into());
    }
    let Some(coordinator) = coordinator else {
        return Err(format!(
            "Edge Node escalated an approval request, but {context_label} has no EdgeApprovalCoordinator configured"
        )
        .into());
    };
    let raw_escalation = command
        .route
        .get(EDGE_PENDING_APPROVAL_ESCALATION_KEY)
        .cloned()
        .ok_or("Escalated Edge Command is missing approval escalation payload")?;
    let escalation: EdgeApprovalEscalation = serde_json::from_value(raw_escalation)?;
    match coordinator
        .resolve_transfer_escalation(job, target_id, command, escalation)
        .await?
    {
        EdgeEscalationResolution::Requeued => Ok(()),
        EdgeEscalationResolution::Cancelled(reason) => Err(reason.into()),
    }
}

#[async_trait::async_trait]
impl ExecutionTargetBackend for EdgeNodeBackend {
    fn kind(&self) -> ExecutionTargetKind {
        self.kind
    }

    async fn execute(
        &self,
        context: &TargetExecutionContext,
        tool: Arc<dyn Tool>,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
        let provider_node_id = context.target.provider_node_id.as_deref().ok_or_else(|| {
            format!(
                "Edge Target '{}' has no authoritative provider_node_id",
                context.target.id
            )
        })?;
        let mut route = edge_command_route_from_job(&context.job)?;
        if let Some(coordinator) = &self.approval_coordinator {
            let grant = crate::permission::CURRENT_DURABLE_APPROVAL
                .try_with(Clone::clone)
                .ok()
                .flatten();
            let authority = coordinator.current_authority(&context.job.session_id, grant);
            if let Some(map) = route.as_object_mut() {
                map.insert(
                    EDGE_EXECUTION_AUTHORITY_KEY.to_string(),
                    serde_json::to_value(authority)?,
                );
            }
        }
        self.store
            .create_edge_command(NewEdgeCommand {
                job_id: context.job.id.clone(),
                target_id: context.target.id.clone(),
                provider_node_id: provider_node_id.to_string(),
                tool_name: tool.name().to_string(),
                arguments: arguments.to_string(),
                route,
            })
            .await?;
        loop {
            let command = self
                .store
                .get_edge_command(&context.job.id)
                .await?
                .ok_or("Edge Command disappeared while waiting")?;
            match command.status {
                EdgeCommandStatus::Succeeded => {
                    return Ok(ToolExecutionResult::decode_transport(
                        command.output.unwrap_or_else(|| {
                            serde_json::json!({
                                "status": "success",
                                "output": null,
                                "message": "Edge tool completed without output"
                            })
                            .to_string()
                        }),
                    ));
                }
                EdgeCommandStatus::Failed => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge tool failed".to_string())
                        .into());
                }
                EdgeCommandStatus::Cancelled => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge tool was cancelled".to_string())
                        .into());
                }
                EdgeCommandStatus::Lost => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge tool outcome is unknown".to_string())
                        .into());
                }
                EdgeCommandStatus::Claimed
                    if command.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    let Some(coordinator) = &self.approval_coordinator else {
                        return Err(
                            "Edge Node escalated an approval request, but EdgeNodeBackend has no EdgeApprovalCoordinator configured"
                                .into(),
                        );
                    };
                    let raw_escalation = command
                        .route
                        .get(EDGE_PENDING_APPROVAL_ESCALATION_KEY)
                        .cloned()
                        .ok_or("Escalated Edge Command is missing approval escalation payload")?;
                    let escalation: EdgeApprovalEscalation =
                        serde_json::from_value(raw_escalation)?;
                    match coordinator
                        .resolve_escalation(context, &command, escalation)
                        .await?
                    {
                        EdgeEscalationResolution::Requeued => continue,
                        EdgeEscalationResolution::Cancelled(reason) => return Err(reason.into()),
                    }
                }
                EdgeCommandStatus::Queued
                | EdgeCommandStatus::Claimed
                | EdgeCommandStatus::CancelRequested => {
                    self.store
                        .wait_for_edge_command_change(self.poll_interval)
                        .await;
                }
            }
        }
    }
}

#[async_trait::async_trait]
impl ArtifactTransferExecutionBackend for EdgeNodeBackend {
    fn name(&self) -> &'static str {
        "edge_local_copy"
    }

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool {
        self.kind == ExecutionTargetKind::EdgeNode
            && source.backend_kind == ExecutionTargetKind::EdgeNode
            && destination.backend_kind == ExecutionTargetKind::EdgeNode
            && source.target_id == destination.target_id
            && source.provider_node_id.is_some()
            && source.provider_node_id == destination.provider_node_id
    }

    async fn execute_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        if !self.supports(&routes.source, &routes.destination) {
            return Err(
                "Edge-local Artifact transport accepts only transfers within the same Edge Target"
                    .into(),
            );
        }
        let provider_node_id = routes
            .source
            .provider_node_id
            .as_deref()
            .ok_or("Edge Artifact Route is missing provider_node_id")?;
        let mut route = edge_artifact_transfer_route_from_job(job, routes)?;
        attach_edge_execution_authority(
            self.approval_coordinator.as_ref(),
            &job.session_id,
            &mut route,
        )?;
        self.store
            .create_edge_command(NewEdgeCommand {
                job_id: job.id.clone(),
                target_id: routes.source.target_id.clone(),
                provider_node_id: provider_node_id.to_string(),
                tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                arguments: crate::artifact::execution_arguments_from_transfer_request(request)?,
                route,
            })
            .await?;

        let mut approval_escalations: u32 = 0;
        loop {
            let command = self
                .store
                .get_edge_command(&job.id)
                .await?
                .ok_or("Edge Artifact Command disappeared while waiting")?;
            match command.status {
                EdgeCommandStatus::Succeeded => {
                    let output = command
                        .output
                        .as_deref()
                        .ok_or("Edge Artifact Command succeeded without a Receipt")?;
                    let mut receipt: crate::artifact::ArtifactTransferReceipt =
                        serde_json::from_str(output)?;
                    // The Edge worker localizes both endpoints to its own
                    // `target-default` before physical execution. Restore the
                    // cloud-authoritative locations in the public receipt.
                    receipt.source.location = request.source.clone();
                    receipt.destination.location = request.destination.clone();
                    receipt.transport = "edge_local_copy".to_string();
                    receipt.validate_against(request)?;
                    return Ok(receipt);
                }
                EdgeCommandStatus::Failed => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge Artifact transfer failed".to_string())
                        .into())
                }
                EdgeCommandStatus::Cancelled => {
                    return Err(crate::artifact::ArtifactTransferCancelled.into())
                }
                EdgeCommandStatus::Lost => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge Artifact transfer outcome is unknown".to_string())
                        .into())
                }
                EdgeCommandStatus::Claimed
                    if command.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    resolve_transfer_approval_wait(
                        &self.store,
                        self.approval_coordinator.as_ref(),
                        &mut approval_escalations,
                        job,
                        &routes.source.target_id,
                        &command,
                        "EdgeNodeBackend",
                    )
                    .await?;
                }
                EdgeCommandStatus::Queued
                | EdgeCommandStatus::Claimed
                | EdgeCommandStatus::CancelRequested => {
                    self.store
                        .wait_for_edge_command_change(self.poll_interval)
                        .await;
                }
            }
        }
    }
}

/// Executes a transfer wholly inside one user-owned Provider Node, while one
/// or both logical endpoints are Managed SSH Targets proxied by that Node.
/// The cloud never opens SSH and never receives credentials or payload bytes;
/// it only persists the frozen dual Route and waits for the Node-side Runtime
/// to apply its own PermissionBroker at the physical boundary.
pub struct EdgeProxyArtifactTransferBackend {
    pub(super) store: Arc<dyn EdgeExecutionStore>,
    pub(super) poll_interval: std::time::Duration,
    pub(super) approval_coordinator: Option<Arc<EdgeApprovalCoordinator>>,
}

impl EdgeProxyArtifactTransferBackend {
    pub fn new(store: Arc<dyn EdgeExecutionStore>) -> Self {
        Self {
            store,
            poll_interval: std::time::Duration::from_millis(250),
            approval_coordinator: None,
        }
    }

    pub fn with_approval_coordinator(mut self, coordinator: Arc<EdgeApprovalCoordinator>) -> Self {
        self.approval_coordinator = Some(coordinator);
        self
    }
}

#[async_trait::async_trait]
impl ArtifactTransferExecutionBackend for EdgeProxyArtifactTransferBackend {
    fn name(&self) -> &'static str {
        "edge_proxy_managed_ssh"
    }

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool {
        let supported = |route: &ExecutionRouteSnapshot| {
            matches!(
                route.backend_kind,
                ExecutionTargetKind::EdgeNode | ExecutionTargetKind::ManagedSsh
            ) && route.provider_node_id.is_some()
        };
        supported(source)
            && supported(destination)
            && source.provider_node_id == destination.provider_node_id
            && (source.backend_kind == ExecutionTargetKind::ManagedSsh
                || destination.backend_kind == ExecutionTargetKind::ManagedSsh)
    }

    async fn execute_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        if !self.supports(&routes.source, &routes.destination) {
            return Err("Edge-proxy Artifact transport accepts only Edge/Managed SSH Routes within the same Provider Node".into());
        }
        let provider_node_id = routes
            .source
            .provider_node_id
            .clone()
            .ok_or("Edge-proxy Artifact Route is missing provider_node_id")?;
        let mut route = edge_artifact_transfer_route_from_job(job, routes)?;
        attach_edge_execution_authority(
            self.approval_coordinator.as_ref(),
            &job.session_id,
            &mut route,
        )?;
        self.store
            .create_edge_command(NewEdgeCommand {
                job_id: job.id.clone(),
                target_id: routes.destination.target_id.clone(),
                provider_node_id,
                tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                arguments: crate::artifact::execution_arguments_from_transfer_request(request)?,
                route,
            })
            .await?;

        let mut approval_escalations: u32 = 0;
        loop {
            let command = self
                .store
                .get_edge_command(&job.id)
                .await?
                .ok_or("Edge-proxy Artifact Command disappeared while waiting")?;
            match command.status {
                EdgeCommandStatus::Succeeded => {
                    let mut receipt: crate::artifact::ArtifactTransferReceipt =
                        serde_json::from_str(
                            command
                                .output
                                .as_deref()
                                .ok_or("Edge-proxy Artifact Command succeeded without a Receipt")?,
                        )?;
                    receipt.source.location = request.source.clone();
                    receipt.destination.location = request.destination.clone();
                    receipt.transport = "edge_proxy_managed_ssh".to_string();
                    receipt.validate_against(request)?;
                    return Ok(receipt);
                }
                EdgeCommandStatus::Failed => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge proxy Artifact transfer failed".to_string())
                        .into())
                }
                EdgeCommandStatus::Cancelled => {
                    return Err(crate::artifact::ArtifactTransferCancelled.into())
                }
                EdgeCommandStatus::Lost => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| {
                            "Edge proxy Artifact transfer outcome is unknown".to_string()
                        })
                        .into())
                }
                EdgeCommandStatus::Claimed
                    if command.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    resolve_transfer_approval_wait(
                        &self.store,
                        self.approval_coordinator.as_ref(),
                        &mut approval_escalations,
                        job,
                        &routes.destination.target_id,
                        &command,
                        "EdgeProxyArtifactTransferBackend",
                    )
                    .await?;
                }
                EdgeCommandStatus::Queued
                | EdgeCommandStatus::Claimed
                | EdgeCommandStatus::CancelRequested => {
                    self.store
                        .wait_for_edge_command_change(self.poll_interval)
                        .await;
                }
            }
        }
    }
}

/// Runtime↔Edge byte channel. Runtime-owned staging is not a user-visible
/// Target and never weakens endpoint policy: the Runtime endpoint is checked
/// here, while the Edge endpoint is checked again by the Node's own
/// PermissionBroker before local publication/read.
pub struct RuntimeEdgeArtifactTransferBackend {
    pub(super) store: Arc<dyn EdgeExecutionStore>,
    pub(super) jobs: Arc<dyn ExecutionJobStore>,
    pub(super) stages: crate::artifact::ArtifactTransferStageStore,
    pub(super) permissions: Arc<crate::permission::PermissionBroker>,
    pub(super) poll_interval: std::time::Duration,
    pub(super) approval_coordinator: Option<Arc<EdgeApprovalCoordinator>>,
    pub(super) attachment_store: Option<(Arc<dyn crate::memory::EventStore>, PathBuf)>,
}

impl RuntimeEdgeArtifactTransferBackend {
    pub fn new(
        store: Arc<dyn EdgeExecutionStore>,
        jobs: Arc<dyn ExecutionJobStore>,
        stages: crate::artifact::ArtifactTransferStageStore,
        permissions: Arc<crate::permission::PermissionBroker>,
    ) -> Self {
        Self {
            store,
            jobs,
            stages,
            permissions,
            poll_interval: std::time::Duration::from_millis(250),
            approval_coordinator: None,
            attachment_store: None,
        }
    }

    pub fn with_approval_coordinator(mut self, coordinator: Arc<EdgeApprovalCoordinator>) -> Self {
        self.approval_coordinator = Some(coordinator);
        self
    }

    pub fn with_message_attachment_store(
        mut self,
        events: Arc<dyn crate::memory::EventStore>,
        artifact_root: PathBuf,
    ) -> Self {
        self.attachment_store = Some((events, artifact_root));
        self
    }

    async fn wait_for_edge_receipt(
        &self,
        job: &ExecutionJobRecord,
        command_target_id: &str,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        let job_id = &job.id;
        let mut approval_escalations: u32 = 0;
        loop {
            if self
                .jobs
                .get_execution_job(job_id)
                .await?
                .is_some_and(|current| current.cancel_requested_at.is_some())
            {
                let _ = self.store.request_edge_command_cancel(job_id).await?;
            }
            let command = self
                .store
                .get_edge_command(job_id)
                .await?
                .ok_or("Edge Artifact Command disappeared while waiting")?;
            match command.status {
                EdgeCommandStatus::Succeeded => {
                    return Ok(serde_json::from_str(command.output.as_deref().ok_or(
                        "Edge Artifact Command succeeded without an ArtifactTransferReceipt",
                    )?)?)
                }
                EdgeCommandStatus::Failed => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge Artifact transfer failed".to_string())
                        .into())
                }
                EdgeCommandStatus::Cancelled => {
                    return Err(crate::artifact::ArtifactTransferCancelled.into())
                }
                EdgeCommandStatus::Lost => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge Artifact transfer outcome is unknown".to_string())
                        .into())
                }
                EdgeCommandStatus::Claimed
                    if command.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    resolve_transfer_approval_wait(
                        &self.store,
                        self.approval_coordinator.as_ref(),
                        &mut approval_escalations,
                        job,
                        command_target_id,
                        &command,
                        "RuntimeEdgeArtifactTransferBackend",
                    )
                    .await?;
                }
                EdgeCommandStatus::Queued
                | EdgeCommandStatus::Claimed
                | EdgeCommandStatus::CancelRequested => {
                    self.store
                        .wait_for_edge_command_change(self.poll_interval)
                        .await;
                }
            }
        }
    }

    async fn authorize_runtime_endpoint(
        &self,
        request: &crate::artifact::ArtifactTransferRequest,
        access: crate::permission::FilesystemAccess,
    ) -> Result<PathBuf, TargetExecutionError> {
        let location = if access == crate::permission::FilesystemAccess::Read {
            &request.source
        } else {
            &request.destination
        };
        let mut requested = CapabilityDelta::default();
        let path = match self
            .permissions
            .profile()
            .inspect_path(&location.path, access)?
        {
            crate::permission::PathDecision::Allowed(path) => path,
            crate::permission::PathDecision::Denied(reason) => return Err(reason.into()),
            crate::permission::PathDecision::NeedsApproval {
                candidate,
                resolved_anchor,
            } => {
                match access {
                    crate::permission::FilesystemAccess::Read => {
                        requested.read_roots.push(resolved_anchor)
                    }
                    crate::permission::FilesystemAccess::Write => {
                        requested.write_roots.push(resolved_anchor)
                    }
                }
                candidate
            }
        };
        self.permissions
            .authorize_delta(
                ApprovalAction::ToolOperation {
                    tool: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                    operation: "transfer".to_string(),
                    target: Some(path.clone()),
                },
                requested,
                format!(
                    "Artifact Transfer accesses Runtime path '{}'",
                    location.path
                ),
                crate::tool::current_approval_context(),
            )
            .await?;
        Ok(path)
    }
}

#[async_trait::async_trait]
impl ArtifactTransferExecutionBackend for RuntimeEdgeArtifactTransferBackend {
    fn name(&self) -> &'static str {
        "runtime_edge_channel"
    }

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool {
        matches!(
            (source.backend_kind, destination.backend_kind),
            (
                ExecutionTargetKind::InProcessLocal,
                ExecutionTargetKind::EdgeNode
            ) | (
                ExecutionTargetKind::EdgeNode,
                ExecutionTargetKind::InProcessLocal
            )
        ) && (source.backend_kind != ExecutionTargetKind::EdgeNode
            || source.provider_node_id.is_some())
            && (destination.backend_kind != ExecutionTargetKind::EdgeNode
                || destination.provider_node_id.is_some())
    }

    async fn execute_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        request.validate()?;
        let (direction, channel, command_target, provider_node_id) = if routes.source.backend_kind
            == ExecutionTargetKind::InProcessLocal
        {
            let attachment_loaded = if crate::model_input::parse_attachment_uri(
                &request.source.path,
            )
            .is_some()
            {
                let (events, artifact_root) = self.attachment_store.as_ref().ok_or(
                    "Runtime Artifact transfer cannot resolve attachment URI without attachment_store",
                )?;
                let (_meta, loaded) = crate::model_input::load_context_attachment_by_uri(
                    events.as_ref(),
                    artifact_root,
                    &job.context_id,
                    &request.source.path,
                )
                .await?;
                Some(loaded)
            } else if crate::model_input::parse_runtime_attachment_workspace_path(
                &request.source.path,
                &job.session_id,
            )
            .is_some()
            {
                if let Some((events, artifact_root)) = self.attachment_store.as_ref() {
                    crate::model_input::try_load_context_attachment_by_workspace_path(
                        events.as_ref(),
                        artifact_root,
                        &job.context_id,
                        &job.session_id,
                        &request.source.path,
                    )
                    .await?
                    .map(|(_meta, loaded)| loaded)
                } else {
                    None
                }
            } else {
                None
            };
            let (payload_kind, payload_digest, payload_size_bytes) =
                if let Some(loaded) = attachment_loaded {
                    let stage = self
                        .stages
                        .prepare_stage_path(
                            &job.id,
                            crate::artifact::ArtifactTransferStageKind::RuntimeSource,
                        )
                        .await?;
                    if let Some(parent) = stage.parent() {
                        tokio::fs::create_dir_all(parent).await?;
                    }
                    tokio::fs::write(&stage, &loaded.data).await?;
                    let digest = format!("sha256:{:x}", Sha256::digest(&loaded.data));
                    if request
                        .expected_source_digest
                        .as_deref()
                        .is_some_and(|expected| expected != digest)
                    {
                        return Err(format!(
                            "Artifact source digest conflict: expected '{}', actual '{}'",
                            request.expected_source_digest.as_deref().unwrap_or_default(),
                            digest
                        )
                        .into());
                    }
                    (
                        EdgeArtifactPayloadKind::File,
                        digest,
                        loaded.data.len() as u64,
                    )
                } else {
                    let source = self
                        .authorize_runtime_endpoint(
                            request,
                            crate::permission::FilesystemAccess::Read,
                        )
                        .await?;
                    let stage = self
                        .stages
                        .prepare_stage_path(
                            &job.id,
                            crate::artifact::ArtifactTransferStageKind::RuntimeSource,
                        )
                        .await?;
                    let staged =
                        spool_local_artifact(&source, &stage, &self.permissions.profile()).await?;
                    if request
                        .expected_source_digest
                        .as_deref()
                        .is_some_and(|expected| expected != staged.logical_digest())
                    {
                        return Err(format!(
                            "Artifact source digest conflict: expected '{}', actual '{}'",
                            request
                                .expected_source_digest
                                .as_deref()
                                .unwrap_or_default(),
                            staged.logical_digest()
                        )
                        .into());
                    }
                    (
                        staged.kind.into(),
                        staged.payload_digest,
                        staged.payload_size_bytes,
                    )
                };
            let edge = &routes.destination;
            (
                EdgeArtifactDataDirection::RuntimeToEdge,
                EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::RuntimeToEdge,
                    payload_kind,
                    expected_digest: Some(payload_digest),
                    size_bytes: Some(payload_size_bytes),
                    max_size_bytes: None,
                },
                edge.target_id.clone(),
                edge.provider_node_id
                    .clone()
                    .ok_or("Edge destination Route is missing provider_node_id")?,
            )
        } else {
            let edge = &routes.source;
            (
                EdgeArtifactDataDirection::EdgeToRuntime,
                EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::EdgeToRuntime,
                    payload_kind: EdgeArtifactPayloadKind::Detect,
                    // The target-local Artifact digest is not necessarily
                    // the digest of its wire representation (directories
                    // use a canonical archive), so it is validated from
                    // the Tool Receipt after materialization.
                    expected_digest: None,
                    size_bytes: None,
                    max_size_bytes: None,
                },
                edge.target_id.clone(),
                edge.provider_node_id
                    .clone()
                    .ok_or("Edge source Route is missing provider_node_id")?,
            )
        };
        let mut route = edge_artifact_transfer_route_from_job(job, routes)?;
        attach_edge_artifact_data_channel(&mut route, &channel)?;
        attach_edge_execution_authority(
            self.approval_coordinator.as_ref(),
            &job.session_id,
            &mut route,
        )?;
        self.store
            .create_edge_command(NewEdgeCommand {
                job_id: job.id.clone(),
                target_id: command_target.clone(),
                provider_node_id,
                tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                arguments: crate::artifact::execution_arguments_from_transfer_request(request)?,
                route,
            })
            .await?;
        let mut receipt = self.wait_for_edge_receipt(job, &command_target).await?;

        if direction == EdgeArtifactDataDirection::EdgeToRuntime {
            let logical_digest = receipt
                .source
                .content_digest
                .clone()
                .ok_or("Edge Artifact Receipt is missing the source digest")?;
            let logical_size = receipt
                .source
                .size_bytes
                .ok_or("Edge Artifact Receipt is missing the size")?;
            let stage = self.stages.stage_path(
                &job.id,
                crate::artifact::ArtifactTransferStageKind::EdgeUpload,
            );
            let kind = if receipt.source.media_type.as_deref()
                == Some("application/vnd.morphz.directory")
            {
                StagedArtifactKind::DirectoryArchive
            } else {
                StagedArtifactKind::File
            };
            let destination = self
                .authorize_runtime_endpoint(request, crate::permission::FilesystemAccess::Write)
                .await?;
            let mut publish_request = request.clone();
            // The exact upload bytes are separately verified by the Edge data
            // channel. A directory's logical digest describes the tree, not
            // its canonical archive, so publication must not compare those
            // two different representations.
            publish_request.expected_source_digest = None;
            publish_spooled_local_artifact(
                &publish_request,
                &stage,
                &destination,
                kind,
                &self.permissions.profile(),
            )
            .await?;
            receipt.source.location = request.source.clone();
            receipt.destination.location = request.destination.clone();
            receipt.source.content_digest = Some(logical_digest.clone());
            receipt.destination.content_digest = Some(logical_digest);
            receipt.source.size_bytes = Some(logical_size);
            receipt.destination.size_bytes = Some(logical_size);
        } else {
            receipt.source.location = request.source.clone();
            receipt.destination.location = request.destination.clone();
        }
        receipt.transport = "runtime_edge_channel".to_string();
        receipt.validate_against(request)?;
        let _ = self.stages.remove_job(&job.id).await;
        Ok(receipt)
    }
}

/// Edge A→Edge B relay. Each physical leg is a durable child Execution Job
/// under the caller-visible parent transfer, so command identity, cancellation
/// and restart reconciliation remain explicit instead of overloading one Edge
/// command row with two owners.
pub struct EdgeRelayArtifactTransferBackend {
    pub(super) edges: Arc<dyn EdgeExecutionStore>,
    pub(super) jobs: Arc<dyn ExecutionJobStore>,
    pub(super) stages: crate::artifact::ArtifactTransferStageStore,
    pub(super) poll_interval: std::time::Duration,
    pub(super) claimant_id: String,
    pub(super) approval_coordinator: Option<Arc<EdgeApprovalCoordinator>>,
}

impl EdgeRelayArtifactTransferBackend {
    pub fn new(
        edges: Arc<dyn EdgeExecutionStore>,
        jobs: Arc<dyn ExecutionJobStore>,
        stages: crate::artifact::ArtifactTransferStageStore,
    ) -> Self {
        Self {
            edges,
            jobs,
            stages,
            poll_interval: std::time::Duration::from_millis(250),
            claimant_id: new_artifact_relay_claimant_id(),
            approval_coordinator: None,
        }
    }

    pub fn with_approval_coordinator(mut self, coordinator: Arc<EdgeApprovalCoordinator>) -> Self {
        self.approval_coordinator = Some(coordinator);
        self
    }

    async fn create_and_claim_leg(
        &self,
        parent: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
        leg: &str,
        target_id: &str,
    ) -> Result<(ExecutionJobRecord, String), TargetExecutionError> {
        let id = crate::artifact::artifact_transfer_relay_leg_job_id(&parent.id, leg);
        let mut request_value = serde_json::to_value(request)?;
        attach_artifact_transfer_routes(&mut request_value, routes)?;
        let job = self
            .jobs
            .create_execution_job(NewExecutionJob {
                id,
                activation_id: parent.activation_id.clone(),
                thread_id: parent.thread_id.clone(),
                agent_id: parent.agent_id.clone(),
                context_id: parent.context_id.clone(),
                session_id: parent.session_id.clone(),
                initiating_principal_id: parent.initiating_principal_id.clone(),
                target_id: target_id.to_string(),
                tool_call_id: format!("{}:{leg}", parent.tool_call_id),
                tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                request: request_value,
                retry_safety: ExecutionRetrySafety::Idempotent,
                // Keeps the generic Runtime worker from claiming this private
                // relay leg between materialization and the relay claim.
                requires_approval: true,
            })
            .await?;
        if job.status.is_terminal() {
            return if job.status == ExecutionJobStatus::Succeeded {
                Ok((job, String::new()))
            } else {
                Err(format!(
                    "Artifact relay leg '{}' terminated with {}: {}",
                    job.id,
                    job.status.as_str(),
                    job.error.as_deref().unwrap_or("no error details")
                )
                .into())
            };
        }
        let mut job = job;
        if job.status == ExecutionJobStatus::Running
            && job
                .lease_expires_at
                .is_some_and(|expires_at| expires_at <= Utc::now())
            && job.retry_safety == ExecutionRetrySafety::Idempotent
        {
            job = match self
                .jobs
                .requeue_execution_job(&job.id, job.revision)
                .await?
            {
                ExecutionJobMutation::Updated(job) | ExecutionJobMutation::Existing(job) => job,
                ExecutionJobMutation::Conflict { current } => current,
                ExecutionJobMutation::Rejected { reason, .. } => return Err(reason.into()),
                ExecutionJobMutation::NotFound => {
                    return Err("Artifact relay leg disappeared before recovery".into())
                }
            };
        }
        let claim_token = format!(
            "relay-claim-{}-{:x}",
            self.claimant_id,
            Sha256::digest(format!("{}\0r{}", job.id, job.revision).as_bytes())
        );
        let claimed = self
            .jobs
            .claim_execution_job(
                &job.id,
                job.revision,
                &self.claimant_id,
                &claim_token,
                Utc::now() + chrono::Duration::minutes(10),
                Some("runtime-internal-artifact-relay"),
            )
            .await?;
        match claimed {
            ExecutionJobMutation::Updated(job) | ExecutionJobMutation::Existing(job) => {
                Ok((job, claim_token))
            }
            ExecutionJobMutation::Conflict { current } => Err(format!(
                "Artifact relay leg '{}' claim conflict: current {} r{}",
                current.id,
                current.status.as_str(),
                current.revision
            )
            .into()),
            ExecutionJobMutation::Rejected { reason, .. } => Err(reason.into()),
            ExecutionJobMutation::NotFound => {
                Err("Artifact relay leg disappeared before claim".into())
            }
        }
    }

    async fn finish_leg(
        &self,
        job: &ExecutionJobRecord,
        claim_token: &str,
        status: ExecutionJobStatus,
        error: Option<String>,
    ) -> Result<(), TargetExecutionError> {
        let current = self
            .jobs
            .get_execution_job(&job.id)
            .await?
            .ok_or("Artifact relay leg disappeared before finish")?;
        if current.status == status && current.status.is_terminal() {
            return Ok(());
        }
        let terminal = ExecutionJobTerminal {
            status,
            result_event_id: None,
            result_refs: Vec::new(),
            error,
            exit_code: None,
        };
        match self
            .jobs
            .finish_execution_job(
                &current.id,
                current.revision,
                (!claim_token.is_empty()).then_some(claim_token),
                terminal,
            )
            .await?
        {
            ExecutionJobMutation::Updated(_) | ExecutionJobMutation::Existing(_) => Ok(()),
            ExecutionJobMutation::Conflict { current } => Err(format!(
                "Artifact relay leg '{}' finish conflict: current {} r{}",
                current.id,
                current.status.as_str(),
                current.revision
            )
            .into()),
            ExecutionJobMutation::Rejected { reason, .. } => Err(reason.into()),
            ExecutionJobMutation::NotFound => {
                Err("Artifact relay leg disappeared before finish".into())
            }
        }
    }

    async fn run_edge_leg(
        &self,
        parent_job_id: &str,
        leg_job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
        route: &ExecutionRouteSnapshot,
        channel: EdgeArtifactDataChannel,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        let mut command_route = edge_artifact_transfer_route_from_job(leg_job, routes)?;
        attach_edge_artifact_data_channel(&mut command_route, &channel)?;
        attach_edge_execution_authority(
            self.approval_coordinator.as_ref(),
            &leg_job.session_id,
            &mut command_route,
        )?;
        self.edges
            .create_edge_command(NewEdgeCommand {
                job_id: leg_job.id.clone(),
                target_id: route.target_id.clone(),
                provider_node_id: route
                    .provider_node_id
                    .clone()
                    .ok_or("Artifact-relay Edge Route is missing provider_node_id")?,
                tool_name: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                arguments: crate::artifact::execution_arguments_from_transfer_request(request)?,
                route: command_route,
            })
            .await?;
        let mut approval_escalations: u32 = 0;
        loop {
            if self
                .jobs
                .get_execution_job(parent_job_id)
                .await?
                .is_some_and(|job| job.cancel_requested_at.is_some())
            {
                let _ = self.edges.request_edge_command_cancel(&leg_job.id).await?;
            }
            let command = self
                .edges
                .get_edge_command(&leg_job.id)
                .await?
                .ok_or("Artifact-relay Edge Command disappeared")?;
            match command.status {
                EdgeCommandStatus::Succeeded => {
                    return Ok(serde_json::from_str(
                        command
                            .output
                            .as_deref()
                            .ok_or("Artifact relay leg is missing a Receipt")?,
                    )?)
                }
                EdgeCommandStatus::Failed => {
                    return Err(command
                        .error
                        .unwrap_or_else(|| "Edge relay failed".to_string())
                        .into())
                }
                EdgeCommandStatus::Cancelled => {
                    return Err(crate::artifact::ArtifactTransferCancelled.into())
                }
                EdgeCommandStatus::Lost => return Err("Edge relay leg outcome lost".into()),
                EdgeCommandStatus::Claimed
                    if command.claimed_by.as_deref() == Some(EDGE_APPROVAL_WAIT_CLAIMED_BY) =>
                {
                    resolve_transfer_approval_wait(
                        &self.edges,
                        self.approval_coordinator.as_ref(),
                        &mut approval_escalations,
                        leg_job,
                        &route.target_id,
                        &command,
                        "EdgeRelayArtifactTransferBackend",
                    )
                    .await?;
                }
                _ => {
                    self.edges
                        .wait_for_edge_command_change(self.poll_interval)
                        .await
                }
            }
        }
    }
}

pub(super) fn new_artifact_relay_claimant_id() -> String {
    static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(0);
    let instance = NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed);
    let mut random = [0_u8; 16];
    let nonce = if getrandom::fill(&mut random).is_ok() {
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos().to_string())
            .unwrap_or_default()
    };
    format!("artifact-relay:{}:{nonce}:{instance}", std::process::id())
}

#[async_trait::async_trait]
impl ArtifactTransferExecutionBackend for EdgeRelayArtifactTransferBackend {
    fn name(&self) -> &'static str {
        "edge_relay_channel"
    }

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool {
        source.backend_kind == ExecutionTargetKind::EdgeNode
            && destination.backend_kind == ExecutionTargetKind::EdgeNode
            && source.provider_node_id.is_some()
            && destination.provider_node_id.is_some()
            && (source.provider_node_id != destination.provider_node_id
                || source.target_id != destination.target_id)
    }

    async fn execute_transfer(
        &self,
        parent: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        crate::artifact::report_artifact_bytes("edge_source", 0, None);
        let (source_leg, source_claim) = self
            .create_and_claim_leg(parent, routes, request, "source", &routes.source.target_id)
            .await?;
        let source_result = self
            .run_edge_leg(
                &parent.id,
                &source_leg,
                routes,
                request,
                &routes.source,
                EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::EdgeToRuntime,
                    payload_kind: EdgeArtifactPayloadKind::Detect,
                    expected_digest: None,
                    size_bytes: None,
                    max_size_bytes: None,
                },
            )
            .await;
        let source_receipt = match source_result {
            Ok(receipt) => {
                self.finish_leg(
                    &source_leg,
                    &source_claim,
                    ExecutionJobStatus::Succeeded,
                    None,
                )
                .await?;
                receipt
            }
            Err(error) => {
                let status = if crate::artifact::is_artifact_transfer_cancelled(error.as_ref()) {
                    ExecutionJobStatus::Cancelled
                } else {
                    ExecutionJobStatus::Failed
                };
                let message = error.to_string();
                let _ = self
                    .finish_leg(&source_leg, &source_claim, status, Some(message.clone()))
                    .await;
                return Err(error);
            }
        };
        source_receipt
            .source
            .content_digest
            .as_deref()
            .ok_or("Artifact-relay source Receipt is missing digest")?;
        let logical_size = source_receipt
            .source
            .size_bytes
            .ok_or("Artifact-relay source Receipt is missing size")?;
        let payload_kind = if source_receipt.source.media_type.as_deref()
            == Some("application/vnd.morphz.directory")
        {
            EdgeArtifactPayloadKind::DirectoryArchive
        } else {
            EdgeArtifactPayloadKind::File
        };
        crate::artifact::report_artifact_bytes("edge_relay", 0, Some(logical_size));

        let (destination_leg, destination_claim) = self
            .create_and_claim_leg(
                parent,
                routes,
                request,
                "destination",
                &routes.destination.target_id,
            )
            .await?;
        let source_stage = self.stages.stage_path(
            &source_leg.id,
            crate::artifact::ArtifactTransferStageKind::EdgeUpload,
        );
        let (payload_size, payload_digest) = hash_file(&source_stage).await?;
        let destination_stage = self
            .stages
            .prepare_stage_path(
                &destination_leg.id,
                crate::artifact::ArtifactTransferStageKind::RuntimeSource,
            )
            .await?;
        let mut source_file = tokio::fs::File::open(&source_stage).await?;
        let mut destination_file = tokio::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&destination_stage)
            .await?;
        let mut relayed = 0_u64;
        let mut buffer = vec![0_u8; 128 * 1024];
        loop {
            let count = source_file.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            destination_file.write_all(&buffer[..count]).await?;
            relayed = relayed.saturating_add(count as u64);
            crate::artifact::report_artifact_bytes("edge_relay", relayed, Some(payload_size));
        }
        destination_file.flush().await?;
        destination_file.sync_data().await?;
        crate::artifact::report_artifact_bytes("edge_destination", 0, Some(payload_size));
        let destination_result = self
            .run_edge_leg(
                &parent.id,
                &destination_leg,
                routes,
                request,
                &routes.destination,
                EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::RuntimeToEdge,
                    payload_kind,
                    expected_digest: Some(payload_digest),
                    size_bytes: Some(payload_size),
                    max_size_bytes: None,
                },
            )
            .await;
        let mut receipt = match destination_result {
            Ok(receipt) => {
                self.finish_leg(
                    &destination_leg,
                    &destination_claim,
                    ExecutionJobStatus::Succeeded,
                    None,
                )
                .await?;
                receipt
            }
            Err(error) => {
                let status = if crate::artifact::is_artifact_transfer_cancelled(error.as_ref()) {
                    ExecutionJobStatus::Cancelled
                } else {
                    ExecutionJobStatus::Failed
                };
                let message = error.to_string();
                let _ = self
                    .finish_leg(
                        &destination_leg,
                        &destination_claim,
                        status,
                        Some(message.clone()),
                    )
                    .await;
                return Err(error);
            }
        };
        receipt.source.location = request.source.clone();
        receipt.destination.location = request.destination.clone();
        receipt.transport = "edge_relay_channel".to_string();
        receipt.validate_against(request)?;
        let _ = self.stages.remove_job(&source_leg.id).await;
        let _ = self.stages.remove_job(&destination_leg.id).await;
        Ok(receipt)
    }
}
