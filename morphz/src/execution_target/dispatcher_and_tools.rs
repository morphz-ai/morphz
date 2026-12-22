use super::managed_ssh_auth::{
    managed_ssh_target_runtime_host_id, managed_ssh_target_uses_host_openssh,
    managed_ssh_uses_host_openssh, resolve_runtime_ssh_host, runtime_managed_ssh_host_id,
    validate_endpoint_ref, validate_managed_ssh_secret_alias, validate_ssh_host, validate_ssh_user,
    ManagedSshAuthMode, ManagedSshAuthentication, ManagedSshEndpoint,
    RUNTIME_MANAGED_SSH_PROTOCOL_VERSION,
};
use super::managed_ssh_backend::run_managed_ssh_output;
use super::routing_and_policy::{
    artifact_transfer_routes_from_job, managed_ssh_target_auth_mode, route_snapshot_from_job,
    ArtifactTransferExecutionBackend, ArtifactTransferRouteSnapshot, ExecutionRouteSnapshot,
    ExecutionTargetBackend, TargetExecutionContext,
};
use super::{ExecutionTargetRequired, TargetExecutionError, DEFAULT_EXECUTION_TARGET_ID};
use crate::config::ManagedSshTargetConfig;
use crate::llm::ToolDefinition;
use crate::memory::{
    ExecutionJobRecord, ExecutionTargetAuthorizationStore, ExecutionTargetFilter,
    ExecutionTargetKind, ExecutionTargetRecord, ExecutionTargetRegistration, ExecutionTargetStatus,
    ExecutionTargetStore,
};
use crate::tool::{
    Tool, ToolExecutionClass, ToolExecutionResult, ToolExecutionRouting, CURRENT_PRINCIPAL_ID,
};
use chrono::Utc;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

/// Backend-neutral authority used at the physical side-effect boundary.
/// Selection is deterministic by the Target's persisted kind; it never falls
/// back to another Target when the requested destination is unavailable.
pub struct ExecutionTargetDispatcher {
    pub(super) targets: Arc<dyn ExecutionTargetStore>,
    pub(super) authorizations: Arc<dyn ExecutionTargetAuthorizationStore>,
    pub(super) backends: RwLock<HashMap<ExecutionTargetKind, Arc<dyn ExecutionTargetBackend>>>,
    pub(super) artifact_transfer_backends:
        RwLock<HashMap<String, Arc<dyn ArtifactTransferExecutionBackend>>>,
    pub(super) message_attachment_store:
        Option<(Arc<dyn crate::memory::EventStore>, PathBuf, usize)>,
    attachment_sessions: Option<Arc<dyn crate::memory::SessionStore>>,
    write_authority: Option<(
        Arc<dyn crate::memory::CapabilityLeaseStore>,
        Arc<crate::permission::PermissionBroker>,
    )>,
    read_decoders: crate::tool::resource_read::Decoders,
}

impl ExecutionTargetDispatcher {
    pub fn new(
        targets: Arc<dyn ExecutionTargetStore>,
        authorizations: Arc<dyn ExecutionTargetAuthorizationStore>,
    ) -> Self {
        Self {
            targets,
            authorizations,
            backends: RwLock::new(HashMap::new()),
            artifact_transfer_backends: RwLock::new(HashMap::new()),
            message_attachment_store: None,
            attachment_sessions: None,
            write_authority: None,
            read_decoders: Default::default(),
        }
    }

    pub fn target_store(&self) -> &Arc<dyn ExecutionTargetStore> {
        &self.targets
    }

    pub(crate) fn with_write_root_authority(
        mut self,
        store: Arc<dyn crate::memory::CapabilityLeaseStore>,
        broker: Arc<crate::permission::PermissionBroker>,
    ) -> Self {
        self.write_authority = Some((store, broker));
        self
    }

    pub(crate) async fn live_write_roots(
        &self,
        target: &ExecutionTargetRecord,
        tool: &str,
        thread: &str,
        agent: &str,
        session: &str,
        principal: Option<&str>,
    ) -> Result<Vec<PathBuf>, TargetExecutionError> {
        if !matches!(
            tool,
            "read"
                | "write"
                | "list_files"
                | "search"
                | "edit"
                | "exec"
                | "apply_patch"
                | "git_status"
                | "git_diff"
                | "git_log"
                | "diagnostics"
                | "dev_server"
        ) || crate::permission::write_roots::current().is_none()
        {
            return Ok(Vec::new());
        }
        let (store, broker) = self
            .write_authority
            .as_ref()
            .ok_or("Missing write_roots authority")?;
        crate::permission::write_roots::live(
            store.as_ref(),
            target,
            thread,
            agent,
            session,
            principal,
            &broker.startup_profile(),
        )
        .await
    }

    pub fn with_message_attachment_store(
        mut self,
        events: Arc<dyn crate::memory::EventStore>,
        artifact_root: PathBuf,
        max_attachment_bytes: usize,
    ) -> Self {
        self.message_attachment_store = Some((events, artifact_root, max_attachment_bytes.max(1)));
        self
    }

    pub(crate) fn with_attachment_session_authority(
        mut self,
        sessions: Arc<dyn crate::memory::SessionStore>,
    ) -> Self {
        self.attachment_sessions = Some(sessions);
        self
    }

    pub(crate) fn with_read_decoders(
        mut self,
        decoders: crate::tool::resource_read::Decoders,
    ) -> Self {
        self.read_decoders = decoders;
        self
    }

    async fn authorize_attachment_job(
        &self,
        job: &ExecutionJobRecord,
    ) -> Result<(), TargetExecutionError> {
        let principal = job
            .initiating_principal_id
            .as_deref()
            .ok_or("READ_FORBIDDEN: no initiating identity for this Runtime attachment")?;
        let sessions = self
            .attachment_sessions
            .as_ref()
            .ok_or("READ_FORBIDDEN: no Session authority configured for native attachment reads")?;
        if !sessions
            .verify_session_principal(&job.session_id, principal)
            .await?
        {
            return Err(
                "READ_FORBIDDEN: Runtime attachment is not readable by this Session principal"
                    .into(),
            );
        }
        Ok(())
    }

    fn parse_runtime_attachment_read(
        arguments: &str,
        session_id: &str,
    ) -> Option<(crate::tool::ReadFileArgs, bool)> {
        let invocation = super::routing_and_policy::split_target_argument(arguments).ok()?;
        let args = crate::tool::parse_file_read_args(&invocation.tool_arguments)?;
        if crate::model_input::parse_attachment_uri(&args.path).is_some() {
            return Some((args, true));
        }
        if crate::model_input::parse_runtime_attachment_workspace_path(&args.path, session_id)
            .is_some()
        {
            return Some((args, false));
        }
        None
    }

    async fn try_execute_runtime_attachment_read(
        &self,
        job: &ExecutionJobRecord,
        tool: &Arc<dyn Tool>,
        arguments: &str,
        target: &ExecutionTargetRecord,
    ) -> Result<Option<Box<ToolExecutionResult>>, TargetExecutionError> {
        if tool.name() != "read" {
            return Ok(None);
        }
        let Some((args, is_uri)) = Self::parse_runtime_attachment_read(arguments, &job.session_id)
        else {
            return Ok(None);
        };
        if !is_uri && args.request.reference().source.starts_with("workspace:") {
            return Ok(None);
        }
        if !is_uri
            && target.kind == ExecutionTargetKind::InProcessLocal
            && target.status == ExecutionTargetStatus::Online
            && target.capabilities.iter().any(|name| name == "read")
        {
            return Ok(None);
        }
        let Some((events, artifact_root, configured_max)) = &self.message_attachment_store else {
            return Ok(None);
        };
        let max_bytes = tool
            .max_model_input_attachment_bytes()
            .unwrap_or(*configured_max);
        if is_uri {
            self.authorize_attachment_job(job).await?;
            let metadata = crate::model_input::context_attachment_metadata(
                events.as_ref(),
                &job.context_id,
                Some(&job.session_id),
                job.initiating_principal_id.as_deref(),
                &args.path,
            )
            .await?;
            if args.request.view == crate::tool::resource_read::ReadView::Metadata
                && metadata
                    .get("size_bytes")
                    .and_then(serde_json::Value::as_u64)
                    .is_some_and(|size| size > crate::tool::resource_read::INPUT_BUDGET as u64)
            {
                self.authorize_attachment_job(job).await?;
                return Ok(Some(crate::tool::resource_read::attachment_metadata(
                    &args.request,
                    &metadata,
                )?));
            }
            let loaded = crate::model_input::read_stored_attachment_with_budget(
                artifact_root,
                &metadata,
                crate::tool::resource_read::INPUT_BUDGET,
            )
            .await?;
            let output = crate::tool::format_read_bytes_result(
                &args,
                &loaded.name,
                loaded.data,
                max_bytes,
                Some(&args.path),
                self.read_decoders.clone(),
            )
            .await?;
            self.authorize_attachment_job(job).await?;
            return Ok(Some(output));
        }
        if let Some((_meta, loaded)) =
            crate::model_input::try_load_context_attachment_by_workspace_path(
                events.as_ref(),
                artifact_root,
                &job.context_id,
                &job.session_id,
                &args.path,
            )
            .await?
        {
            return Ok(Some(
                crate::tool::format_read_bytes_result(
                    &args,
                    &loaded.name,
                    loaded.data,
                    max_bytes,
                    None,
                    self.read_decoders.clone(),
                )
                .await?,
            ));
        }
        Ok(Some(ToolExecutionResult::text(format!(
            "System error: read failed because file path '{}' does not exist; verify the path.",
            args.path
        ))))
    }

    pub fn register_backend(&self, backend: Arc<dyn ExecutionTargetBackend>) {
        self.backends
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(backend.kind(), backend);
    }

    pub fn register_artifact_transfer_backend(
        &self,
        backend: Arc<dyn ArtifactTransferExecutionBackend>,
    ) {
        self.artifact_transfer_backends
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(backend.name().to_string(), backend);
    }

    pub async fn execute(
        &self,
        job: &ExecutionJobRecord,
        tool: Arc<dyn Tool>,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
        let route = route_snapshot_from_job(job)?;
        let routing = tool.execution_routing_for_arguments(arguments)?;
        if routing == ToolExecutionRouting::ArtifactTransfer {
            let routes = artifact_transfer_routes_from_job(job)?;
            let transfer = crate::artifact::transfer_request_from_tool_arguments(
                arguments,
                format!("transfer:{}", job.id),
            )?;
            if transfer.source.target_id != routes.source.target_id
                || transfer.destination.target_id != routes.destination.target_id
            {
                return Err("Artifact Transfer arguments do not match the pair of Routes frozen in the Execution Job".into());
            }
            let source = self
                .authorized_target_for_route(
                    &routes.source,
                    job.initiating_principal_id.as_deref(),
                    &job.agent_id,
                    &job.context_id,
                    &job.thread_id,
                )
                .await?;
            let destination = self
                .authorized_target_for_route(
                    &routes.destination,
                    job.initiating_principal_id.as_deref(),
                    &job.agent_id,
                    &job.context_id,
                    &job.thread_id,
                )
                .await?;
            if !crate::browser_edge::accepts_session(&source, &job.session_id)
                || !crate::browser_edge::accepts_session(&destination, &job.session_id)
            {
                return Err("Browser Edge is bound to another Session".into());
            }
            if let Some(backend) = self.artifact_transfer_backend_for(&routes) {
                let receipt = backend.execute_transfer(job, &routes, &transfer).await?;
                receipt.validate_against(&transfer)?;
                return Ok(ToolExecutionResult::text(serde_json::to_string(&receipt)?));
            }
            if routes.source.target_id != routes.destination.target_id {
                return Err(format!(
                    "no Runtime Artifact Transport can handle the frozen Route from '{}' to '{}' ({} -> {})",
                    source.id,
                    destination.id,
                    routes.source.backend_kind.as_str(),
                    routes.destination.backend_kind.as_str()
                )
                .into());
            }
        }
        let mut target = self
            .targets
            .get_execution_target(&job.target_id)
            .await?
            .map(crate::browser_use::live_target)
            .ok_or_else(|| format!("Execution Target '{}' does not exist", job.target_id))?;
        if !crate::browser_edge::accepts_session(&target, &job.session_id) {
            return Err("Browser Edge is bound to another Session".into());
        }
        if target.status == ExecutionTargetStatus::Disabled {
            return Err(format!("Execution Target '{}' is disabled", target.id).into());
        }
        if matches!(
            routing,
            ToolExecutionRouting::PublicWebRead
                | ToolExecutionRouting::ResourceHost
                | ToolExecutionRouting::SearchHost
        ) && (target.id != DEFAULT_EXECUTION_TARGET_ID
            || target.kind != ExecutionTargetKind::InProcessLocal
            || route.backend_kind != ExecutionTargetKind::InProcessLocal)
        {
            return Err(
                "Runtime-owned reads and searches can only execute on the Runtime host".into(),
            );
        }
        if routing == ToolExecutionRouting::SourceTarget
            && crate::tool::resource_read::workspace_target(arguments)?.as_deref()
                != Some(target.id.as_str())
        {
            return Err(
                "READ_FORBIDDEN: the execution Job did not freeze the resource's node".into(),
            );
        }
        let capability = match routing {
            ToolExecutionRouting::PublicWebRead => crate::tool::web_read::CAPABILITY,
            ToolExecutionRouting::ResourceHost => crate::tool::resource_read::HOST_CAPABILITY,
            ToolExecutionRouting::SearchHost => crate::tool::resource_search::HOST_CAPABILITY,
            _ => tool.name(),
        };
        if target.id == DEFAULT_EXECUTION_TARGET_ID
            && (!target.status.accepts_jobs()
                || (!target.capabilities.iter().any(|name| name == capability)
                    && !(tool.name() == "read"
                        && self.message_attachment_store.is_some()
                        && Self::parse_runtime_attachment_read(arguments, &job.session_id)
                            .is_some_and(|(_, is_uri)| is_uri))))
        {
            return Err(Box::new(ExecutionTargetRequired::no_default()));
        }
        if routing == ToolExecutionRouting::TargetInspection && !target.status.accepts_jobs() {
            return Err(format!(
                "Execution Target '{}' is currently {} and cannot execute '{}'",
                target.id,
                target.status.as_str(),
                tool.name()
            )
            .into());
        }
        if is_shared_runtime_host_capability(
            &target,
            routing,
            tool.name(),
            arguments,
            self.message_attachment_store.is_some(),
        ) {
            // Public web reads, host search, and session-scoped attachment:// reads
            // do not grant host filesystem or shell access.
        } else {
            self.ensure_target_authorized(
                &target,
                job.initiating_principal_id.as_deref(),
                &job.agent_id,
                &job.context_id,
                &job.thread_id,
            )
            .await?;
        }
        if let Some(result) = self
            .try_execute_runtime_attachment_read(job, &tool, arguments, &target)
            .await?
        {
            return Ok(result);
        }
        let roots = self
            .live_write_roots(
                &target,
                tool.name(),
                &job.thread_id,
                &job.agent_id,
                &job.session_id,
                job.initiating_principal_id.as_deref(),
            )
            .await?;
        if !roots.is_empty()
            && (target.policy_digest != route.policy_digest
                || route.backend_kind != ExecutionTargetKind::InProcessLocal)
        {
            return Err("Execution node policy changed after workspace admission".into());
        }
        target.provider_node_id = route.provider_node_id;
        target.kind = route.backend_kind;
        target.policy_digest = route.policy_digest;
        let backend = self.backend_for(&target)?;
        crate::permission::write_roots::ACTIVE
            .scope(
                roots,
                backend.execute(
                    &TargetExecutionContext {
                        target,
                        job: job.clone(),
                    },
                    tool,
                    arguments,
                ),
            )
            .await
    }

    /// Node-local Artifact execution after the cloud's frozen dual Route has
    /// already been authenticated and localized by the Edge control plane.
    /// This deliberately skips the cloud Target registry: a Provider Node may
    /// own private Managed SSH endpoint descriptors which are not materialized
    /// as local Target rows. Backend permission checks still run normally.
    pub(crate) async fn execute_edge_artifact_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        request.validate()?;
        if request.source.target_id != routes.source.target_id
            || request.destination.target_id != routes.destination.target_id
        {
            return Err(
                "Edge-localized Artifact request does not match the frozen pair of Routes".into(),
            );
        }
        let backend = self.artifact_transfer_backend_for(routes).ok_or(
            "Edge Runtime has no Artifact Backend capable of handling the localized pair of Routes",
        )?;
        let receipt = backend.execute_transfer(job, routes, request).await?;
        receipt.validate_against(request)?;
        Ok(receipt)
    }

    // Identity and causal coordinates remain separate so authorization cannot accidentally reuse
    // an ambient route.
    #[allow(clippy::too_many_arguments)]
    pub async fn validate_for_tool(
        &self,
        target_id: &str,
        tool_name: &str,
        arguments: &str,
        principal_id: Option<&str>,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        self.validate_for_tool_with_routing(
            target_id,
            tool_name,
            ToolExecutionRouting::ThreadTarget,
            arguments,
            principal_id,
            agent_id,
            context_id,
            thread_id,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn validate_for_tool_with_routing(
        &self,
        target_id: &str,
        tool_name: &str,
        routing: ToolExecutionRouting,
        arguments: &str,
        principal_id: Option<&str>,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        if routing == ToolExecutionRouting::PublicWebRead
            && (tool_name != "read" || crate::tool::web_read::web_args(arguments)?.is_none())
        {
            return Err("The Runtime URL capability requires a valid public URL read".into());
        }
        if routing == ToolExecutionRouting::ResourceHost && tool_name != "read" {
            return Err("The Runtime resource capability only runs native read".into());
        }
        if routing == ToolExecutionRouting::SearchHost && tool_name != "search" {
            return Err("The Runtime search source capability only runs native search".into());
        }
        if routing == ToolExecutionRouting::SourceTarget
            && (tool_name != "read"
                || crate::tool::resource_read::workspace_target(arguments)?.as_deref()
                    != Some(target_id))
        {
            return Err(
                "READ_FORBIDDEN: the authorized route does not match the resource node".into(),
            );
        }
        let target = self
            .targets
            .get_execution_target(target_id)
            .await?
            .map(crate::browser_use::live_target)
            .ok_or_else(|| -> TargetExecutionError {
                if target_id == DEFAULT_EXECUTION_TARGET_ID {
                    Box::new(ExecutionTargetRequired::no_default())
                } else {
                    format!("Execution Target '{target_id}' does not exist").into()
                }
            })?;
        if !is_shared_runtime_host_capability(
            &target,
            routing,
            tool_name,
            arguments,
            self.message_attachment_store.is_some(),
        ) {
            self.ensure_target_authorized(&target, principal_id, agent_id, context_id, thread_id)
                .await?;
        }
        let durable_offline_queue = routing != ToolExecutionRouting::TargetInspection
            && target.status == ExecutionTargetStatus::Offline
            && (target.kind == ExecutionTargetKind::EdgeNode
                || (target.kind == ExecutionTargetKind::ManagedSsh
                    && target.provider_node_id.is_some()));
        if !target.status.accepts_jobs() && !durable_offline_queue {
            if target.id == DEFAULT_EXECUTION_TARGET_ID {
                return Err(Box::new(ExecutionTargetRequired::no_default()));
            }
            return Err(format!(
                "Execution Target '{}' is currently {} and cannot execute a new action",
                target.id,
                target.status.as_str()
            )
            .into());
        }
        if matches!(
            routing,
            ToolExecutionRouting::PublicWebRead
                | ToolExecutionRouting::ResourceHost
                | ToolExecutionRouting::SearchHost
        ) && (target.id != DEFAULT_EXECUTION_TARGET_ID
            || target.kind != ExecutionTargetKind::InProcessLocal)
        {
            return Err(
                "Runtime-owned reads and searches can only execute on the Runtime host".into(),
            );
        }
        let capability = match routing {
            ToolExecutionRouting::PublicWebRead => crate::tool::web_read::CAPABILITY,
            ToolExecutionRouting::ResourceHost => crate::tool::resource_read::HOST_CAPABILITY,
            ToolExecutionRouting::SearchHost => crate::tool::resource_search::HOST_CAPABILITY,
            _ => tool_name,
        };
        if !target.capabilities.iter().any(|name| name == capability) {
            if tool_name == "read"
                && self.message_attachment_store.is_some()
                && super::routing_and_policy::split_target_argument(arguments)
                    .ok()
                    .and_then(|inv| crate::tool::parse_file_read_args(&inv.tool_arguments))
                    .is_some_and(|args| {
                        crate::model_input::parse_attachment_uri(&args.path).is_some()
                    })
            {
                return Ok(target);
            }
            if target.id == DEFAULT_EXECUTION_TARGET_ID
                && matches!(
                    target.metadata["availability"].as_str(),
                    Some(
                        "artifact_transfer_only"
                            | "runtime_host_only"
                            | "runtime_host_and_artifact_transfer"
                    )
                )
            {
                // Hosting uploaded files or host-owned extensions must not make
                // this service host a fallback computer for shell or ordinary
                // filesystem tools.
                return Err(Box::new(ExecutionTargetRequired::no_default()));
            }
            return Err(format!(
                "Execution Target '{}' has not published tool capability '{}'",
                target.id, tool_name
            )
            .into());
        }
        if target.kind == ExecutionTargetKind::InProcessLocal {
            reject_unmanaged_ssh_invocation(&target.id, tool_name, arguments)?;
        }
        self.backend_for(&target)?;
        Ok(target)
    }

    pub async fn validate_artifact_transfer(
        &self,
        request: &crate::artifact::ArtifactTransferRequest,
        arguments: &str,
        principal_id: Option<&str>,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<(ExecutionTargetRecord, ExecutionTargetRecord), TargetExecutionError> {
        request.validate()?;
        let source = self
            .validate_for_tool(
                &request.source.target_id,
                crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME,
                arguments,
                principal_id,
                agent_id,
                context_id,
                thread_id,
            )
            .await?;
        let destination = if request.destination.target_id == request.source.target_id {
            source.clone()
        } else {
            self.validate_for_tool(
                &request.destination.target_id,
                crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME,
                arguments,
                principal_id,
                agent_id,
                context_id,
                thread_id,
            )
            .await?
        };
        Ok((source, destination))
    }

    pub(crate) async fn ensure_target_authorized(
        &self,
        target: &ExecutionTargetRecord,
        principal_id: Option<&str>,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<(), TargetExecutionError> {
        ensure_target_authorized_for_principal(target, principal_id)?;
        let Some(owner) = target.owner_principal_id.as_deref() else {
            return Ok(());
        };
        if !self
            .authorizations
            .has_execution_target_authorization_history(&target.id)
            .await?
        {
            return Ok(());
        }
        let matches = self
            .authorizations
            .has_active_execution_target_authorization(
                &target.id, owner, agent_id, context_id, thread_id,
            )
            .await?;
        if !matches {
            return Err(format!(
                "Execution Target '{}' is in scoped authorization mode, but the current Agent/Context/Thread has no valid authorization",
                target.id
            )
            .into());
        }
        Ok(())
    }

    async fn authorized_target_for_route(
        &self,
        route: &ExecutionRouteSnapshot,
        principal_id: Option<&str>,
        agent_id: &str,
        context_id: &str,
        thread_id: &str,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        let mut target = self
            .targets
            .get_execution_target(&route.target_id)
            .await?
            .ok_or_else(|| format!("Execution Target '{}' does not exist", route.target_id))?;
        if target.status == ExecutionTargetStatus::Disabled {
            return Err(format!("Execution Target '{}' is disabled", target.id).into());
        }
        if target.id == DEFAULT_EXECUTION_TARGET_ID
            && (!target.status.accepts_jobs()
                || !target
                    .capabilities
                    .iter()
                    .any(|name| name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME))
        {
            return Err(Box::new(ExecutionTargetRequired::no_default()));
        }
        self.ensure_target_authorized(&target, principal_id, agent_id, context_id, thread_id)
            .await?;
        target.provider_node_id = route.provider_node_id.clone();
        target.kind = route.backend_kind;
        target.policy_digest = route.policy_digest.clone();
        Ok(target)
    }

    fn artifact_transfer_backend_for(
        &self,
        routes: &ArtifactTransferRouteSnapshot,
    ) -> Option<Arc<dyn ArtifactTransferExecutionBackend>> {
        let backends = self
            .artifact_transfer_backends
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut names = backends.keys().cloned().collect::<Vec<_>>();
        names.sort();
        names.into_iter().find_map(|name| {
            backends
                .get(&name)
                .filter(|backend| backend.supports(&routes.source, &routes.destination))
                .cloned()
        })
    }

    fn backend_for(
        &self,
        target: &ExecutionTargetRecord,
    ) -> Result<Arc<dyn ExecutionTargetBackend>, TargetExecutionError> {
        let backend = self
            .backends
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&target.kind)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "Backend '{}' for Execution Target '{}' is not registered",
                    target.kind.as_str(),
                    target.id,
                )
            })?;
        Ok(backend)
    }
}

pub(super) fn exec_arguments_invoke_ssh(arguments: &str) -> Result<bool, TargetExecutionError> {
    let value: serde_json::Value = serde_json::from_str(arguments)?;
    let command = value
        .as_object()
        .and_then(|object| object.get("command"))
        .and_then(serde_json::Value::as_str)
        .ok_or("exec arguments are missing command")?;
    Ok(shell_command_programs(command).iter().any(|program| {
        PathBuf::from(program)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| matches!(name, "ssh" | "scp" | "sftp"))
    }))
}

pub fn reject_unmanaged_ssh_invocation(
    target_id: &str,
    tool_name: &str,
    arguments: &str,
) -> Result<(), TargetExecutionError> {
    if target_id == DEFAULT_EXECUTION_TARGET_ID
        && tool_name == "exec"
        && exec_arguments_invoke_ssh(arguments)?
    {
        return Err(
            "Agent may not invoke ssh/scp/sftp directly through local exec; select a managed_ssh Execution Target first"
                .into(),
        );
    }
    Ok(())
}

pub(super) fn shell_command_programs(command: &str) -> Vec<String> {
    let mut programs = Vec::new();
    let mut token = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut command_position = true;
    let mut wrapper = false;
    let mut command_builtin = false;
    let finish_token = |token: &mut String,
                        programs: &mut Vec<String>,
                        command_position: &mut bool,
                        wrapper: &mut bool,
                        command_builtin: &mut bool| {
        if token.is_empty() {
            return;
        }
        if *command_position {
            let value = std::mem::take(token);
            let assignment = value
                .split_once('=')
                .is_some_and(|(name, _)| !name.is_empty() && !name.contains('/'));
            let wrapper_word = matches!(
                value.as_str(),
                "command"
                    | "exec"
                    | "env"
                    | "sudo"
                    | "nohup"
                    | "time"
                    | "if"
                    | "then"
                    | "do"
                    | "while"
                    | "until"
                    | "!"
            );
            if *command_builtin && matches!(value.as_str(), "-v" | "-V") {
                // `command -v ssh` and `command -V ssh` inspect shell command
                // resolution; they do not invoke OpenSSH. End executable
                // discovery for this shell segment so the inspected name is
                // not misclassified as an unmanaged connection attempt.
                *command_position = false;
                *wrapper = false;
                *command_builtin = false;
                return;
            }
            if assignment || wrapper_word || (*wrapper && value.starts_with('-')) {
                *wrapper = wrapper_word || *wrapper;
                *command_builtin =
                    value == "command" || (*command_builtin && value.starts_with('-'));
                return;
            }
            programs.push(value);
            *command_position = false;
            *wrapper = false;
            *command_builtin = false;
        } else {
            token.clear();
        }
    };

    for character in command.chars() {
        if escaped {
            token.push(character);
            escaped = false;
            continue;
        }
        match quote {
            Some('\'') => {
                if character == '\'' {
                    quote = None;
                } else {
                    token.push(character);
                }
            }
            Some('"') => {
                if character == '"' {
                    quote = None;
                } else if character == '\\' {
                    escaped = true;
                } else {
                    token.push(character);
                }
            }
            Some(_) => unreachable!(),
            None => match character {
                '\\' => escaped = true,
                '\'' | '"' => quote = Some(character),
                ';' | '|' | '&' | '(' | ')' | '\n' => {
                    finish_token(
                        &mut token,
                        &mut programs,
                        &mut command_position,
                        &mut wrapper,
                        &mut command_builtin,
                    );
                    command_position = true;
                    wrapper = false;
                    command_builtin = false;
                }
                value if value.is_whitespace() => {
                    finish_token(
                        &mut token,
                        &mut programs,
                        &mut command_position,
                        &mut wrapper,
                        &mut command_builtin,
                    );
                }
                _ => token.push(character),
            },
        }
    }
    finish_token(
        &mut token,
        &mut programs,
        &mut command_position,
        &mut wrapper,
        &mut command_builtin,
    );
    programs
}

pub(crate) fn is_shared_channel_attach_host_tool(tool_name: &str, arguments: &str) -> bool {
    if tool_name != crate::host_tools::MORPHZ_HOST_TOOL {
        return false;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(arguments) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("action").and_then(serde_json::Value::as_str) != Some("operations") {
        return false;
    }
    let Some(ops) = obj.get("operations").and_then(serde_json::Value::as_object) else {
        return false;
    };
    match ops.get("action").and_then(serde_json::Value::as_str) {
        Some("list") => true,
        Some("describe" | "invoke") => {
            ops.get("operationId").and_then(serde_json::Value::as_str)
                == Some("channels.attach-reply")
        }
        _ => false,
    }
}

pub(crate) fn is_shared_runtime_host_capability(
    target: &ExecutionTargetRecord,
    routing: ToolExecutionRouting,
    tool_name: &str,
    arguments: &str,
    has_attachment_store: bool,
) -> bool {
    if target.id != DEFAULT_EXECUTION_TARGET_ID
        || target.kind != ExecutionTargetKind::InProcessLocal
    {
        return false;
    }
    if matches!(
        routing,
        ToolExecutionRouting::PublicWebRead | ToolExecutionRouting::SearchHost
    ) {
        return true;
    }
    if routing == ToolExecutionRouting::RuntimeHost
        && is_shared_channel_attach_host_tool(tool_name, arguments)
    {
        return true;
    }
    tool_name == "read"
        && has_attachment_store
        && super::routing_and_policy::split_target_argument(arguments)
            .ok()
            .and_then(|inv| crate::tool::parse_file_read_args(&inv.tool_arguments))
            .is_some_and(|args| crate::model_input::parse_attachment_uri(&args.path).is_some())
}

pub(crate) fn ensure_target_authorized_for_principal(
    target: &ExecutionTargetRecord,
    principal_id: Option<&str>,
) -> Result<(), TargetExecutionError> {
    if let Some(owner) = target.owner_principal_id.as_deref() {
        if Some(owner) != principal_id {
            return Err(format!(
                "Current Principal is not authorized to use Execution Target '{}'",
                target.id
            )
            .into());
        }
    }
    Ok(())
}

/// Builds the authoritative descriptor for the in-process local execution
/// environment. The caller supplies capability and policy projections so the
/// registry never needs to inspect tool or sandbox implementations directly.
pub fn local_default_registration(
    workspace_root: Option<String>,
    capabilities: Vec<String>,
    policy_digest: String,
) -> ExecutionTargetRegistration {
    ExecutionTargetRegistration {
        id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
        owner_principal_id: None,
        provider_node_id: None,
        kind: ExecutionTargetKind::InProcessLocal,
        name: "Default local execution environment".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: Some(format!(
            "{}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )),
        workspace_root,
        capabilities,
        metadata: serde_json::json!({
            "backend": "in_process_local",
            "protocol_version": 1
        }),
        policy_digest,
        last_seen_at: Some(Utc::now()),
    }
}

pub fn runtime_managed_ssh_registration(
    config: &ManagedSshTargetConfig,
    endpoint: &ManagedSshEndpoint,
    default_owner_principal_id: &str,
    permission_policy_digest: &str,
) -> Result<ExecutionTargetRegistration, TargetExecutionError> {
    runtime_managed_ssh_registration_for_host(
        config,
        endpoint,
        default_owner_principal_id,
        permission_policy_digest,
        runtime_managed_ssh_host_id(),
    )
}

pub(super) fn runtime_managed_ssh_registration_for_host(
    config: &ManagedSshTargetConfig,
    endpoint: &ManagedSshEndpoint,
    default_owner_principal_id: &str,
    permission_policy_digest: &str,
    runtime_host_id: &str,
) -> Result<ExecutionTargetRegistration, TargetExecutionError> {
    let id = config.id.trim();
    if id.is_empty() || id == DEFAULT_EXECUTION_TARGET_ID {
        return Err(
            "Runtime Managed SSH Target id must not be empty or use 'target-default'".into(),
        );
    }
    let name = config.name.trim();
    if name.is_empty() {
        return Err(format!("Runtime Managed SSH Target '{id}' name must not be empty").into());
    }
    validate_endpoint_ref(config.endpoint_ref.trim())?;
    endpoint.validate()?;
    if !endpoint.approved {
        return Err(format!(
            "Runtime Managed SSH Target '{}' endpoint '{}' has not been explicitly approved",
            id, config.endpoint_ref
        )
        .into());
    }
    let owner_principal_id = config
        .owner_principal_id
        .as_deref()
        .unwrap_or(default_owner_principal_id)
        .trim();
    if owner_principal_id.is_empty() {
        return Err(format!(
            "Runtime Managed SSH Target '{id}' owner_principal_id must not be empty"
        )
        .into());
    }
    if config
        .platform
        .as_deref()
        .is_some_and(|value| value.trim().is_empty())
    {
        return Err(format!("Runtime Managed SSH Target '{id}' platform must not be empty").into());
    }
    if config
        .workspace_root
        .as_deref()
        .is_some_and(|value| value.trim().is_empty())
    {
        return Err(
            format!("Runtime Managed SSH Target '{id}' workspace_root must not be empty").into(),
        );
    }

    let mut digest = Sha256::new();
    digest.update(b"morphz.runtime-managed-ssh-policy.v3\0");
    digest.update(permission_policy_digest.as_bytes());
    digest.update(b"\0");
    digest.update(id.as_bytes());
    digest.update(b"\0");
    digest.update(config.endpoint_ref.as_bytes());
    digest.update(b"\0");
    digest.update(endpoint.host.as_bytes());
    digest.update(b"\0");
    digest.update(endpoint.user.as_deref().unwrap_or_default().as_bytes());
    digest.update(endpoint.port.to_be_bytes());
    digest.update(endpoint.auth_mode.as_str().as_bytes());
    digest.update(b"\0");
    digest.update(
        endpoint
            .private_key_secret
            .as_deref()
            .unwrap_or_default()
            .as_bytes(),
    );
    digest.update(b"\0");
    digest.update(
        endpoint
            .private_key_passphrase_secret
            .as_deref()
            .unwrap_or_default()
            .as_bytes(),
    );
    digest.update(b"\0");
    digest.update(
        endpoint
            .password_secret
            .as_deref()
            .unwrap_or_default()
            .as_bytes(),
    );
    digest.update(endpoint.known_hosts_file.to_string_lossy().as_bytes());
    if endpoint.known_hosts_file.is_file() {
        digest.update(std::fs::read(&endpoint.known_hosts_file)?);
    }
    if let Some(config_digest) = endpoint.config_digest.as_deref() {
        digest.update(config_digest.as_bytes());
    }
    if managed_ssh_uses_host_openssh(endpoint) {
        digest.update(b"\0host-openssh\0");
        digest.update(runtime_host_id.as_bytes());
    }

    let credential_source = if managed_ssh_uses_host_openssh(endpoint) {
        "host_openssh"
    } else {
        "secret_store"
    };
    let bound_runtime_host_id =
        managed_ssh_uses_host_openssh(endpoint).then(|| runtime_host_id.to_string());

    Ok(ExecutionTargetRegistration {
        id: id.to_string(),
        owner_principal_id: Some(owner_principal_id.to_string()),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: name.to_string(),
        status: ExecutionTargetStatus::Online,
        platform: config.platform.clone(),
        workspace_root: config.workspace_root.clone(),
        capabilities: vec![
            "exec".to_string(),
            "read".to_string(),
            "write".to_string(),
            "edit".to_string(),
            "list_files".to_string(),
            "search".to_string(),
            "list_skills".to_string(),
            crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
        ],
        metadata: serde_json::json!({
            "backend": "managed_ssh",
            "execution_location": "runtime",
            "endpoint_ref": config.endpoint_ref,
            "host": endpoint.destination,
            "user": endpoint.destination.as_ref().and(endpoint.user.as_ref()),
            "port": endpoint.destination.as_ref().map(|_| endpoint.port),
            "auth_mode": endpoint.auth_mode,
            "private_key_secret": endpoint.private_key_secret,
            "private_key_passphrase_secret": endpoint.private_key_passphrase_secret,
            "private_key_secret_configured": endpoint.private_key_secret.is_some(),
            "private_key_passphrase_secret_configured": endpoint.private_key_passphrase_secret.is_some(),
            "password_secret": endpoint.password_secret,
            "password_secret_configured": endpoint.password_secret.is_some(),
            "credential_source": credential_source,
            "runtime_host_id": bound_runtime_host_id,
            "protocol_version": RUNTIME_MANAGED_SSH_PROTOCOL_VERSION
        }),
        policy_digest: format!("sha256:{:x}", digest.finalize()),
        last_seen_at: Some(Utc::now()),
    })
}

pub(super) fn runtime_managed_ssh_target_id(
    principal_id: &str,
    requested_host: &str,
    endpoint: &ManagedSshEndpoint,
    runtime_host_id: &str,
) -> String {
    let mut identity_material = format!(
        "{principal_id}\0{requested_host}\0{}\0{}",
        endpoint.user.as_deref().unwrap_or_default(),
        endpoint.port
    );
    if managed_ssh_uses_host_openssh(endpoint) {
        identity_material.push('\0');
        identity_material.push_str(runtime_host_id);
    }
    let identity_hash = format!("{:x}", Sha256::digest(identity_material.as_bytes()));
    format!("target-ssh-{}", &identity_hash[..24])
}

pub(super) fn target_visible_to_active_principal(target: &ExecutionTargetRecord) -> bool {
    let principal = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
    (target.owner_principal_id.is_none() || target.owner_principal_id == principal)
        && (!crate::browser_edge::is_browser_edge(&target.id)
            || crate::tool::CURRENT_SESSION_ID
                .try_with(|session| crate::browser_edge::accepts_session(target, session))
                .unwrap_or(false))
}

pub struct ListTargetsTool {
    pub(super) targets: Arc<dyn ExecutionTargetStore>,
}

impl ListTargetsTool {
    pub fn new(targets: Arc<dyn ExecutionTargetStore>) -> Self {
        Self { targets }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ListTargetsArgs {
    pub(super) status: Option<ExecutionTargetStatus>,
    pub(super) limit: Option<usize>,
}

#[async_trait::async_trait]
impl Tool for ListTargetsTool {
    fn name(&self) -> &str {
        "list_targets"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "List Execution Targets available to this identity; use returned stable IDs in physical-tool target params. Use resolve_target if a managed_ssh route needs rehydration.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "status": {"type": "string", "enum": ["online", "offline", "disabled"]},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100}
                },
                "additionalProperties": false
            }),
        }
    }

    async fn execute(&self, arguments: &str) -> Result<String, TargetExecutionError> {
        let args: ListTargetsArgs = serde_json::from_str(arguments)?;
        let limit = args.limit.unwrap_or(32).min(100);
        let principal = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        let session = crate::tool::CURRENT_SESSION_ID.try_with(Clone::clone).ok();
        let mut targets = Vec::new();
        if let (Some(principal_id), Some(session_id)) = (principal.as_ref(), session) {
            if args
                .status
                .is_none_or(|status| status == ExecutionTargetStatus::Online)
            {
                targets = self
                    .targets
                    .list_execution_targets(ExecutionTargetFilter {
                        owner_principal_id: Some(principal_id.clone()),
                        browser_session_id: Some(session_id),
                        limit: Some(limit),
                        ..Default::default()
                    })
                    .await?;
            }
        }
        targets.extend(
            self.targets
                .list_execution_targets(ExecutionTargetFilter {
                    owner_principal_is_null: principal.is_none(),
                    visible_to_principal_id: principal,
                    status: args.status,
                    exclude_browser_edge: true,
                    limit: Some(limit.saturating_sub(targets.len())),
                    ..Default::default()
                })
                .await?,
        );
        let targets = targets
            .into_iter()
            .filter(target_visible_to_active_principal)
            .map(crate::browser_use::live_target)
            .map(|target| {
                let runtime_availability = target_runtime_availability(&target);
                serde_json::json!({
                    "target_id": target.id,
                    "name": target.name,
                    "kind": target.kind,
                    "status": target.status,
                    "platform": target.platform,
                    "capabilities": target.capabilities,
                    "provider_node_id": target.provider_node_id,
                    "workspace_root": target.workspace_root,
                    "auth_mode": target.metadata.get("auth_mode"),
                    "private_key_secret_configured": target.metadata.get("private_key_secret_configured"),
                    "private_key_passphrase_secret_configured": target.metadata.get("private_key_passphrase_secret_configured"),
                    "password_secret_configured": target.metadata.get("password_secret_configured"),
                    "runtime_availability": runtime_availability,
                })
            })
            .collect::<Vec<_>>();
        let default_target_id = crate::tool::CURRENT_EXECUTION_TARGET_ID
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .unwrap_or_else(|| DEFAULT_EXECUTION_TARGET_ID.into());
        Ok(serde_json::json!({
            "default_target_id": default_target_id,
            "targets": targets
        })
        .to_string())
    }
}

pub struct InspectTargetTool {
    pub(super) targets: Arc<dyn ExecutionTargetStore>,
}

pub struct ResolveTargetTool {
    pub(super) targets: Arc<dyn ExecutionTargetStore>,
    pub(super) runtime_managed_ssh: Option<RuntimeManagedSshProvisioner>,
}

#[derive(Clone, Copy, Default)]
pub(super) struct ManagedSshAuthBinding<'a> {
    pub(super) mode: Option<ManagedSshAuthMode>,
    pub(super) private_key_secret: Option<&'a str>,
    pub(super) private_key_passphrase_secret: Option<&'a str>,
    pub(super) password_secret: Option<&'a str>,
}

pub(super) fn configure_managed_ssh_auth(
    endpoint: &mut ManagedSshEndpoint,
    requested: ManagedSshAuthBinding<'_>,
    fallback: ManagedSshAuthBinding<'_>,
) -> Result<(), TargetExecutionError> {
    let requested_mode = requested.mode;
    let requested_private_key_secret = requested.private_key_secret;
    let requested_private_key_passphrase_secret = requested.private_key_passphrase_secret;
    let requested_password_secret = requested.password_secret;
    if requested_mode == Some(ManagedSshAuthMode::KeyOnly) && requested_password_secret.is_some() {
        return Err("Managed SSH key_only cannot also specify password_secret".into());
    }
    if requested_mode == Some(ManagedSshAuthMode::PasswordOnly)
        && (requested_private_key_secret.is_some()
            || requested_private_key_passphrase_secret.is_some())
    {
        return Err(
            "Managed SSH password_only cannot also specify private_key_secret or private_key_passphrase_secret"
                .into(),
        );
    }
    let mode = requested_mode.unwrap_or_else(|| {
        if requested_password_secret.is_some() && requested_private_key_secret.is_some() {
            ManagedSshAuthMode::KeyThenPassword
        } else if requested_password_secret.is_some() {
            ManagedSshAuthMode::PasswordOnly
        } else if requested_private_key_secret.is_some()
            || requested_private_key_passphrase_secret.is_some()
        {
            ManagedSshAuthMode::KeyOnly
        } else {
            fallback.mode.unwrap_or_default()
        }
    });
    let private_key_secret = if mode.uses_keys() {
        requested_private_key_secret.or(fallback.private_key_secret)
    } else {
        None
    };
    let private_key_passphrase_secret = if mode.uses_keys() {
        requested_private_key_passphrase_secret.or(fallback.private_key_passphrase_secret)
    } else {
        None
    };
    let password_secret = if mode.uses_password() {
        requested_password_secret.or(fallback.password_secret)
    } else {
        None
    };
    endpoint.auth_mode = mode;
    endpoint.private_key_secret = private_key_secret.map(str::to_string);
    endpoint.private_key_passphrase_secret = private_key_passphrase_secret.map(str::to_string);
    endpoint.password_secret = password_secret.map(str::to_string);
    endpoint.validate()
}

#[derive(Clone)]
pub struct RuntimeManagedSshProvisioner {
    pub(super) targets: Arc<dyn ExecutionTargetStore>,
    pub(super) endpoints: Arc<RwLock<HashMap<String, ManagedSshEndpoint>>>,
    pub(super) secret_store: Arc<crate::secret_store::SecretStore>,
    pub(super) default_principal_id: String,
    pub(super) permission_policy_digest: String,
    pub(super) runtime_host_id: String,
    pub(super) availability_probe: Arc<dyn ManagedSshAvailabilityProbe>,
}

#[async_trait::async_trait]
pub(super) trait ManagedSshAvailabilityProbe: Send + Sync {
    async fn authenticate(&self, endpoint: &ManagedSshEndpoint)
        -> Result<(), TargetExecutionError>;
}

pub(super) struct SystemOpenSshAvailabilityProbe;

#[async_trait::async_trait]
impl ManagedSshAvailabilityProbe for SystemOpenSshAvailabilityProbe {
    async fn authenticate(
        &self,
        endpoint: &ManagedSshEndpoint,
    ) -> Result<(), TargetExecutionError> {
        let authentication = ManagedSshAuthentication::default();
        let check = run_managed_ssh_output(endpoint, &authentication, "exit 0");
        let output = tokio::time::timeout(Duration::from_secs(12), check)
            .await
            .map_err(|_| {
                format!(
                    "Timed out while verifying system OpenSSH authentication for '{}'",
                    endpoint.destination.as_deref().unwrap_or(&endpoint.host)
                )
            })??;
        if output.status.success() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "System OpenSSH on this Runtime host cannot authenticate to '{}': {}",
            endpoint.destination.as_deref().unwrap_or(&endpoint.host),
            detail.trim()
        )
        .into())
    }
}

pub(super) struct RuntimeManagedSshProvisionRequest<'a> {
    pub(super) host: &'a str,
    pub(super) user: Option<&'a str>,
    pub(super) port: Option<u16>,
    pub(super) auth_mode: Option<ManagedSshAuthMode>,
    pub(super) private_key_secret: Option<&'a str>,
    pub(super) private_key_passphrase_secret: Option<&'a str>,
    pub(super) password_secret: Option<&'a str>,
    pub(super) platform: Option<String>,
    pub(super) workspace_root: Option<String>,
}

impl RuntimeManagedSshProvisioner {
    pub fn new(
        targets: Arc<dyn ExecutionTargetStore>,
        endpoints: Arc<RwLock<HashMap<String, ManagedSshEndpoint>>>,
        secret_store: Arc<crate::secret_store::SecretStore>,
        default_principal_id: String,
        permission_policy_digest: String,
    ) -> Self {
        Self {
            targets,
            endpoints,
            secret_store,
            default_principal_id,
            permission_policy_digest,
            runtime_host_id: runtime_managed_ssh_host_id().to_string(),
            availability_probe: Arc::new(SystemOpenSshAvailabilityProbe),
        }
    }

    #[cfg(test)]
    pub(super) fn with_test_host_and_probe(
        mut self,
        runtime_host_id: &str,
        availability_probe: Arc<dyn ManagedSshAvailabilityProbe>,
    ) -> Self {
        self.runtime_host_id = runtime_host_id.to_string();
        self.availability_probe = availability_probe;
        self
    }

    pub fn belongs_to_current_runtime_host(&self, target: &ExecutionTargetRecord) -> bool {
        !managed_ssh_target_uses_host_openssh(target)
            || managed_ssh_target_runtime_host_id(target)
                .is_none_or(|owner| owner == self.runtime_host_id.as_str())
    }

    async fn verify_availability(
        &self,
        endpoint: &ManagedSshEndpoint,
    ) -> Result<(), TargetExecutionError> {
        if managed_ssh_uses_host_openssh(endpoint) {
            self.availability_probe.authenticate(endpoint).await?;
        }
        Ok(())
    }

    pub async fn register_configured_target(
        &self,
        config: &ManagedSshTargetConfig,
        endpoint: ManagedSshEndpoint,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        self.validate_secret_bindings(&endpoint)?;
        // A configured Managed SSH Target is a durable, dial-on-demand route.
        // Registering its descriptor must not turn Runtime startup into a
        // serial network health check. Authentication still happens when the
        // route is explicitly resolved or first used.
        let registration = runtime_managed_ssh_registration_for_host(
            config,
            &endpoint,
            &self.default_principal_id,
            &self.permission_policy_digest,
            &self.runtime_host_id,
        )?;
        let target = self.targets.register_execution_target(registration).await?;
        self.endpoints
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(config.endpoint_ref.clone(), endpoint);
        Ok(target)
    }

    async fn provision(
        &self,
        request: RuntimeManagedSshProvisionRequest<'_>,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        let RuntimeManagedSshProvisionRequest {
            host,
            user,
            port,
            auth_mode,
            private_key_secret,
            private_key_passphrase_secret,
            password_secret,
            platform,
            workspace_root,
        } = request;
        validate_ssh_host(host)?;
        let mut endpoint = resolve_runtime_ssh_host(host, user, port).await?;
        configure_managed_ssh_auth(
            &mut endpoint,
            ManagedSshAuthBinding {
                mode: auth_mode,
                private_key_secret,
                private_key_passphrase_secret,
                password_secret,
            },
            ManagedSshAuthBinding::default(),
        )?;
        self.validate_secret_bindings(&endpoint)?;
        let principal_id = CURRENT_PRINCIPAL_ID
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .unwrap_or_else(|| self.default_principal_id.clone());
        if principal_id.trim().is_empty() {
            return Err(
                "On-demand Managed SSH Target creation is missing the current Principal".into(),
            );
        }
        self.verify_availability(&endpoint).await?;
        let target_id =
            runtime_managed_ssh_target_id(&principal_id, host, &endpoint, &self.runtime_host_id);
        let endpoint_ref = target_id.replacen("target-ssh-", "runtime_ssh_", 1);
        let display_destination = endpoint
            .user
            .as_deref()
            .map(|user| format!("{user}@{host}:{}", endpoint.port))
            .unwrap_or_else(|| format!("{host}:{}", endpoint.port));
        let config = ManagedSshTargetConfig {
            id: target_id,
            name: format!("SSH {display_destination}"),
            endpoint_ref: endpoint_ref.clone(),
            owner_principal_id: Some(principal_id.clone()),
            platform,
            workspace_root,
        };
        let registration = runtime_managed_ssh_registration_for_host(
            &config,
            &endpoint,
            &principal_id,
            &self.permission_policy_digest,
            &self.runtime_host_id,
        )?;
        let target = self.targets.register_execution_target(registration).await?;
        if target.status != ExecutionTargetStatus::Online {
            return Err(format!(
                "Managed SSH Target '{}' was disabled by an administrator and must be explicitly enabled before use",
                target.id
            )
            .into());
        }
        self.endpoints
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(endpoint_ref, endpoint);
        Ok(target)
    }

    fn validate_secret_bindings(
        &self,
        endpoint: &ManagedSshEndpoint,
    ) -> Result<(), TargetExecutionError> {
        for (label, alias) in [
            ("private key", endpoint.private_key_secret.as_deref()),
            (
                "private key passphrase",
                endpoint.private_key_passphrase_secret.as_deref(),
            ),
            ("password", endpoint.password_secret.as_deref()),
        ] {
            let Some(alias) = alias else {
                continue;
            };
            if !self.secret_store.contains_alias(alias)? {
                return Err(format!(
                    "Managed SSH {label} Secret '{}' does not exist in the Secret Store",
                    alias
                )
                .into());
            }
        }
        Ok(())
    }

    /// Rebuilds the process-local OpenSSH route for a durable Runtime-managed
    /// target. Runtime-managed SSH has no persistent connection or heartbeat:
    /// an `offline` record after restart means the route has not been
    /// rehydrated, not that the remote machine was observed offline.
    pub async fn rehydrate(
        &self,
        target: &ExecutionTargetRecord,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        self.rehydrate_with_auth(target, None, None, None, None)
            .await
    }

    /// Restores only the process-local route descriptor for a durable Target.
    /// This is the startup path: it deliberately performs no remote network
    /// or authentication probe. Managed SSH is dial-on-demand, so remote
    /// availability is established by an actual resolve or execution.
    pub async fn restore_route(
        &self,
        target: &ExecutionTargetRecord,
    ) -> Result<(), TargetExecutionError> {
        let (endpoint, config, _) = self
            .recover_route_descriptor(target, None, None, None, None)
            .await?;
        self.endpoints
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(config.endpoint_ref, endpoint);
        Ok(())
    }

    async fn rehydrate_with_auth(
        &self,
        target: &ExecutionTargetRecord,
        auth_mode: Option<ManagedSshAuthMode>,
        private_key_secret: Option<&str>,
        private_key_passphrase_secret: Option<&str>,
        password_secret: Option<&str>,
    ) -> Result<ExecutionTargetRecord, TargetExecutionError> {
        let (endpoint, config, owner_principal_id) = self
            .recover_route_descriptor(
                target,
                auth_mode,
                private_key_secret,
                private_key_passphrase_secret,
                password_secret,
            )
            .await?;
        self.verify_availability(&endpoint).await?;
        let registration = runtime_managed_ssh_registration_for_host(
            &config,
            &endpoint,
            &owner_principal_id,
            &self.permission_policy_digest,
            &self.runtime_host_id,
        )?;
        let target = self.targets.register_execution_target(registration).await?;
        if target.status != ExecutionTargetStatus::Online {
            return Err(format!(
                "Managed SSH Target '{}' remains {} after route recovery",
                target.id,
                target.status.as_str()
            )
            .into());
        }
        self.endpoints
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(config.endpoint_ref, endpoint);
        Ok(target)
    }

    async fn recover_route_descriptor(
        &self,
        target: &ExecutionTargetRecord,
        auth_mode: Option<ManagedSshAuthMode>,
        private_key_secret: Option<&str>,
        private_key_passphrase_secret: Option<&str>,
        password_secret: Option<&str>,
    ) -> Result<(ManagedSshEndpoint, ManagedSshTargetConfig, String), TargetExecutionError> {
        if target.kind != ExecutionTargetKind::ManagedSsh
            || target.provider_node_id.is_some()
            || target
                .metadata
                .get("execution_location")
                .and_then(serde_json::Value::as_str)
                != Some("runtime")
        {
            return Err(format!(
                "Execution Target '{}' is not a Runtime-managed SSH route",
                target.id
            )
            .into());
        }
        if target.status == ExecutionTargetStatus::Disabled {
            return Err(format!(
                "Managed SSH Target '{}' was disabled by an administrator and must be explicitly enabled before use",
                target.id
            )
            .into());
        }
        let host = target
            .metadata
            .get("host")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                format!(
                    "Runtime Managed SSH Target '{}' is missing recoverable host metadata",
                    target.id
                )
            })?;
        let user = target
            .metadata
            .get("user")
            .and_then(serde_json::Value::as_str);
        let port = target
            .metadata
            .get("port")
            .and_then(serde_json::Value::as_u64)
            .map(u16::try_from)
            .transpose()
            .map_err(|_| format!("Managed SSH Target '{}' has an invalid port", target.id))?;
        let endpoint_ref = target
            .metadata
            .get("endpoint_ref")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                format!(
                    "Runtime Managed SSH Target '{}' is missing endpoint_ref metadata",
                    target.id
                )
            })?;
        validate_endpoint_ref(endpoint_ref)?;
        let owner_principal_id = target.owner_principal_id.as_deref().ok_or_else(|| {
            format!(
                "Runtime Managed SSH Target '{}' is missing owner_principal_id",
                target.id
            )
        })?;
        let fallback_auth_mode = managed_ssh_target_auth_mode(target)?;
        let fallback_password_secret = target
            .metadata
            .get("password_secret")
            .and_then(serde_json::Value::as_str);
        let fallback_private_key_secret = target
            .metadata
            .get("private_key_secret")
            .and_then(serde_json::Value::as_str);
        let fallback_private_key_passphrase_secret = target
            .metadata
            .get("private_key_passphrase_secret")
            .and_then(serde_json::Value::as_str);
        let mut endpoint = resolve_runtime_ssh_host(host, user, port).await?;
        configure_managed_ssh_auth(
            &mut endpoint,
            ManagedSshAuthBinding {
                mode: auth_mode,
                private_key_secret,
                private_key_passphrase_secret,
                password_secret,
            },
            ManagedSshAuthBinding {
                mode: Some(fallback_auth_mode),
                private_key_secret: fallback_private_key_secret,
                private_key_passphrase_secret: fallback_private_key_passphrase_secret,
                password_secret: fallback_password_secret,
            },
        )?;
        self.validate_secret_bindings(&endpoint)?;
        if managed_ssh_uses_host_openssh(&endpoint) {
            if let Some(owner_runtime_host_id) = managed_ssh_target_runtime_host_id(target) {
                if owner_runtime_host_id != self.runtime_host_id.as_str() {
                    return Err(format!(
                        "Managed SSH Target '{}' uses system OpenSSH owned by Runtime host '{}'; current Runtime host '{}' must not rehydrate it",
                        target.id, owner_runtime_host_id, self.runtime_host_id
                    )
                    .into());
                }
            }
        }
        let config = ManagedSshTargetConfig {
            id: target.id.clone(),
            name: target.name.clone(),
            endpoint_ref: endpoint_ref.to_string(),
            owner_principal_id: Some(owner_principal_id.to_string()),
            platform: target.platform.clone(),
            workspace_root: target.workspace_root.clone(),
        };
        Ok((endpoint, config, owner_principal_id.to_string()))
    }
}

pub(super) fn target_runtime_availability(target: &ExecutionTargetRecord) -> serde_json::Value {
    if target.status == ExecutionTargetStatus::Disabled {
        return serde_json::json!({
            "availability": "disabled",
            "usable_now": false,
            "recoverable": false,
            "connection_model": if target.provider_node_id.is_some() {
                "provider_heartbeat"
            } else if target.kind == ExecutionTargetKind::ManagedSsh {
                "dial_on_demand"
            } else {
                "local"
            },
            "status_explanation": "Target was explicitly disabled; this is not a transient offline state",
            "recommended_action": "only an administrator can explicitly enable this Target"
        });
    }
    if target.kind == ExecutionTargetKind::ManagedSsh && target.provider_node_id.is_none() {
        if managed_ssh_target_uses_host_openssh(target)
            && managed_ssh_target_runtime_host_id(target)
                .is_some_and(|owner| owner != runtime_managed_ssh_host_id())
        {
            return serde_json::json!({
                "availability": "owned_by_another_runtime_host",
                "usable_now": false,
                "recoverable": true,
                "connection_model": "host_openssh",
                "status_explanation": "this Target depends on system OpenSSH state owned by another Runtime host",
                "recommended_action": "execute through the owning Runtime host, or explicitly bind a portable Secret Store credential"
            });
        }
        if target.status == ExecutionTargetStatus::Online {
            return serde_json::json!({
                "availability": "ready_on_demand",
                "usable_now": true,
                "recoverable": true,
                "connection_model": "dial_on_demand",
                "status_explanation": "Runtime has configured the SSH route; SSH connections are established only while executing commands and there is no persistent connection to renew",
                "recommended_action": "use target_id directly for exec; do not interpret the absence of a persistent SSH connection as the node being offline"
            });
        }
        return serde_json::json!({
            "availability": "route_needs_rehydration",
            "usable_now": false,
            "recoverable": true,
            "connection_model": "dial_on_demand",
            "status_explanation": "the current Runtime has not rebuilt this on-demand SSH route; this does not mean the remote host was detected as offline",
            "recommended_action": "call resolve_target with this target_id to resolve the route again, then continue"
        });
    }
    if target.provider_node_id.is_some() {
        if target.status == ExecutionTargetStatus::Online {
            return serde_json::json!({
                "availability": "provider_connected",
                "usable_now": true,
                "recoverable": true,
                "connection_model": "provider_heartbeat",
                "status_explanation": "the Edge Node providing this Target has a healthy heartbeat",
                "recommended_action": "execute directly"
            });
        }
        return serde_json::json!({
            "availability": "provider_temporarily_disconnected",
            "usable_now": false,
            "recoverable": true,
            "connection_model": "provider_heartbeat",
            "status_explanation": "the heartbeat of the Edge Node providing this Target is temporarily stale; the Target has not been deleted",
            "recommended_action": "wait for the Provider Node to recover, or choose durable offline queuing when allowed"
        });
    }
    serde_json::json!({
        "availability": if target.status == ExecutionTargetStatus::Online {
            "ready"
        } else {
            "unavailable"
        },
        "usable_now": target.status == ExecutionTargetStatus::Online,
        "recoverable": target.status != ExecutionTargetStatus::Disabled,
        "connection_model": "local",
        "status_explanation": if target.status == ExecutionTargetStatus::Online {
            "Target is currently available"
        } else {
            "Target is currently unavailable"
        },
        "recommended_action": if target.status == ExecutionTargetStatus::Online {
            "execute directly"
        } else {
            "wait for Runtime to recover the Target"
        }
    })
}

impl ResolveTargetTool {
    pub fn new(targets: Arc<dyn ExecutionTargetStore>) -> Self {
        Self {
            targets,
            runtime_managed_ssh: None,
        }
    }

    pub fn with_runtime_managed_ssh(mut self, provisioner: RuntimeManagedSshProvisioner) -> Self {
        self.runtime_managed_ssh = Some(provisioner);
        self
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResolveTargetArgs {
    pub(super) target_id: Option<String>,
    #[serde(default)]
    pub(super) capabilities: Vec<String>,
    pub(super) platform: Option<String>,
    pub(super) kind: Option<ExecutionTargetKind>,
    pub(super) host: Option<String>,
    pub(super) user: Option<String>,
    pub(super) port: Option<u16>,
    pub(super) auth_mode: Option<ManagedSshAuthMode>,
    pub(super) private_key_secret: Option<String>,
    pub(super) private_key_passphrase_secret: Option<String>,
    pub(super) password_secret: Option<String>,
    pub(super) workspace_root: Option<String>,
    #[serde(default)]
    pub(super) allow_offline_queue: bool,
}

#[async_trait::async_trait]
impl Tool for ResolveTargetTool {
    fn name(&self) -> &str {
        "resolve_target"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Resolve an Execution Target by ID or capabilities/platform/kind (also rebuilds managed_ssh routes or registers OpenSSH aliases on demand). Bind credentials via Secret Store aliases—never pass raw keys/passphrases/passwords.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "target_id": {
                        "type": "string",
                        "description": "Rebuild managed_ssh in place (XOR host/user/port)"
                    },
                    "capabilities": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Required tools (managed_ssh uses exec)"
                    },
                    "platform": {"type": "string"},
                    "kind": {
                        "type": "string",
                        "enum": ["in_process_local", "edge_node", "managed_ssh", "managed_worker"]
                    },
                    "host": {
                        "type": "string",
                        "description": "SSH alias/host/IP (managed_ssh)"
                    },
                    "user": {
                        "type": "string",
                        "description": "Default OpenSSH config"
                    },
                    "port": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 65535,
                        "description": "Default OpenSSH/22"
                    },
                    "auth_mode": {
                        "type": "string",
                        "enum": ["key_only", "password_only", "key_then_password"],
                        "description": "Default key_only"
                    },
                    "private_key_secret": {
                        "type": "string",
                        "description": "Secret Store alias"
                    },
                    "private_key_passphrase_secret": {
                        "type": "string",
                        "description": "Secret Store alias"
                    },
                    "password_secret": {
                        "type": "string",
                        "description": "Secret Store alias"
                    },
                    "workspace_root": {
                        "type": "string",
                        "description": "Remote path hint"
                    },
                    "allow_offline_queue": {
                        "type": "boolean",
                        "description": "Edge offline queue"
                    }
                },
                "additionalProperties": false
            }),
        }
    }

    async fn execute(&self, arguments: &str) -> Result<String, TargetExecutionError> {
        let args: ResolveTargetArgs = serde_json::from_str(arguments)?;
        if args.target_id.is_some()
            && (args.host.is_some() || args.user.is_some() || args.port.is_some())
        {
            return Err("resolve_target.target_id cannot be used with host/user/port".into());
        }
        if (args.host.is_some() || args.user.is_some() || args.port.is_some())
            && args
                .kind
                .is_some_and(|kind| kind != ExecutionTargetKind::ManagedSsh)
        {
            return Err(
                "resolve_target.host/user/port can be used only with kind=managed_ssh".into(),
            );
        }
        if let Some(host) = args.host.as_deref() {
            validate_ssh_host(host)?;
        }
        if args.host.is_none() && (args.user.is_some() || args.port.is_some()) {
            return Err("resolve_target.user/port must be used with host".into());
        }
        if let Some(user) = args.user.as_deref() {
            validate_ssh_user(user)?;
        }
        for (field, alias) in [
            ("private_key_secret", args.private_key_secret.as_deref()),
            (
                "private_key_passphrase_secret",
                args.private_key_passphrase_secret.as_deref(),
            ),
            ("password_secret", args.password_secret.as_deref()),
        ] {
            if let Some(alias) = alias {
                validate_managed_ssh_secret_alias(field, alias)?;
            }
        }
        if args.target_id.is_none()
            && args.host.is_none()
            && (args.auth_mode.is_some()
                || args.private_key_secret.is_some()
                || args.private_key_passphrase_secret.is_some()
                || args.password_secret.is_some())
        {
            return Err(
                "resolve_target SSH authentication arguments must be used with target_id or a Managed SSH host"
                    .into(),
            );
        }
        if args.auth_mode == Some(ManagedSshAuthMode::KeyOnly) && args.password_secret.is_some() {
            return Err("resolve_target.key_only cannot also specify password_secret".into());
        }
        if args.auth_mode == Some(ManagedSshAuthMode::PasswordOnly)
            && (args.private_key_secret.is_some() || args.private_key_passphrase_secret.is_some())
        {
            return Err(
                "resolve_target.password_only cannot also specify private_key_secret or private_key_passphrase_secret"
                    .into(),
            );
        }
        if args.private_key_passphrase_secret.is_some()
            && args.private_key_secret.is_none()
            && args.target_id.is_none()
        {
            return Err(
                "resolve_target.private_key_passphrase_secret must be used with private_key_secret"
                    .into(),
            );
        }
        if args.port == Some(0) {
            return Err("resolve_target.port must be greater than 0".into());
        }
        if args
            .workspace_root
            .as_deref()
            .is_some_and(|root| root.trim().is_empty())
        {
            return Err("resolve_target.workspace_root must not be empty".into());
        }
        let selected = if let Some(target_id) = args.target_id.as_deref() {
            let target = self
                .targets
                .get_execution_target(target_id)
                .await?
                .map(crate::browser_use::live_target)
                .ok_or_else(|| format!("Execution Target '{target_id}' does not exist"))?;
            if !target_visible_to_active_principal(&target) {
                return Err(format!(
                    "Current identity cannot use Execution Target '{}'",
                    target.id
                )
                .into());
            }
            let has_auth_override = args.auth_mode.is_some()
                || args.private_key_secret.is_some()
                || args.private_key_passphrase_secret.is_some()
                || args.password_secret.is_some();
            if !has_auth_override
                && self
                    .runtime_managed_ssh
                    .as_ref()
                    .is_some_and(|provisioner| {
                        !provisioner.belongs_to_current_runtime_host(&target)
                    })
            {
                return Err(format!(
                    "Execution Target '{}' uses system OpenSSH owned by another Runtime host and cannot be selected here",
                    target.id
                )
                .into());
            }
            if has_auth_override {
                self.runtime_managed_ssh
                    .as_ref()
                    .ok_or("Current Runtime has not enabled on-demand Managed SSH Targets")?
                    .rehydrate_with_auth(
                        &target,
                        args.auth_mode,
                        args.private_key_secret.as_deref(),
                        args.private_key_passphrase_secret.as_deref(),
                        args.password_secret.as_deref(),
                    )
                    .await?
            } else if target.status == ExecutionTargetStatus::Offline
                && target.kind == ExecutionTargetKind::ManagedSsh
                && target.provider_node_id.is_none()
            {
                self.runtime_managed_ssh
                    .as_ref()
                    .ok_or("Current Runtime has not enabled on-demand Managed SSH Targets")?
                    .rehydrate(&target)
                    .await?
            } else if target.status == ExecutionTargetStatus::Online
                || (args.allow_offline_queue
                    && target.status == ExecutionTargetStatus::Offline
                    && (target.kind == ExecutionTargetKind::EdgeNode
                        || (target.kind == ExecutionTargetKind::ManagedSsh
                            && target.provider_node_id.is_some())))
            {
                target
            } else {
                return Err(format!(
                    "Execution Target '{}' currently has status {} and cannot be selected under the current policy",
                    target.id,
                    target.status.as_str()
                )
                .into());
            }
        } else if let Some(host) = args.host.as_deref() {
            let provisioner = self
                .runtime_managed_ssh
                .as_ref()
                .ok_or("Current Runtime has not enabled on-demand Managed SSH Targets")?;
            provisioner
                .provision(RuntimeManagedSshProvisionRequest {
                    host,
                    user: args.user.as_deref(),
                    port: args.port,
                    auth_mode: args.auth_mode,
                    private_key_secret: args.private_key_secret.as_deref(),
                    private_key_passphrase_secret: args.private_key_passphrase_secret.as_deref(),
                    password_secret: args.password_secret.as_deref(),
                    platform: args.platform.clone(),
                    workspace_root: args.workspace_root.clone(),
                })
                .await?
        } else {
            let mut targets = self
                .targets
                .list_execution_targets(ExecutionTargetFilter {
                    exclude_browser_edge: true,
                    limit: Some(256),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .filter(target_visible_to_active_principal)
                .map(crate::browser_use::live_target)
                .filter(|target| {
                    self.runtime_managed_ssh.as_ref().is_none_or(|provisioner| {
                        provisioner.belongs_to_current_runtime_host(target)
                    })
                })
                .filter(|target| {
                    target.status == ExecutionTargetStatus::Online
                        || (args.allow_offline_queue
                            && target.status == ExecutionTargetStatus::Offline
                            && (target.kind == ExecutionTargetKind::EdgeNode
                                || (target.kind == ExecutionTargetKind::ManagedSsh
                                    && target.provider_node_id.is_some())))
                })
                .filter(|target| args.kind.is_none_or(|kind| target.kind == kind))
                .filter(|target| {
                    args.platform.as_ref().is_none_or(|platform| {
                        target.platform.as_ref().is_some_and(|candidate| {
                            candidate.eq_ignore_ascii_case(platform)
                                || candidate
                                    .to_ascii_lowercase()
                                    .contains(&platform.to_ascii_lowercase())
                        })
                    })
                })
                .filter(|target| {
                    args.workspace_root.as_ref().is_none_or(|workspace_root| {
                        target.workspace_root.as_deref() == Some(workspace_root.as_str())
                    })
                })
                .filter(|target| {
                    args.capabilities
                        .iter()
                        .all(|required| target.capabilities.iter().any(|actual| actual == required))
                })
                .collect::<Vec<_>>();
            targets.sort_by(|left, right| {
                let left_offline = left.status != ExecutionTargetStatus::Online;
                let right_offline = right.status != ExecutionTargetStatus::Online;
                left_offline
                    .cmp(&right_offline)
                    .then_with(|| left.id.cmp(&right.id))
            });
            targets
                .into_iter()
                .next()
                .ok_or("No Execution Target satisfies the current Principal, availability, platform, and capability constraints")?
        };
        if !args.capabilities.iter().all(|required| {
            selected
                .capabilities
                .iter()
                .any(|actual| actual == required)
        }) {
            return Err(format!(
                "Execution Target '{}' does not provide all requested capabilities",
                selected.id
            )
            .into());
        }
        Ok(serde_json::json!({
            "target_id": selected.id,
            "name": selected.name,
            "kind": selected.kind,
            "status": selected.status,
            "platform": selected.platform,
            "capabilities": selected.capabilities,
            "provider_node_id": selected.provider_node_id,
            "host": selected.metadata.get("host"),
            "user": selected.metadata.get("user"),
            "port": selected.metadata.get("port"),
            "auth_mode": selected.metadata.get("auth_mode"),
            "private_key_secret_configured": selected.metadata.get("private_key_secret_configured"),
            "private_key_passphrase_secret_configured": selected.metadata.get("private_key_passphrase_secret_configured"),
            "password_secret_configured": selected.metadata.get("password_secret_configured"),
            "runtime_availability": target_runtime_availability(&selected),
            "selection": "deterministic_online_then_target_id"
        })
        .to_string())
    }
}

impl InspectTargetTool {
    pub fn new(targets: Arc<dyn ExecutionTargetStore>) -> Self {
        Self { targets }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InspectTargetArgs {
    pub(super) target_id: String,
}

#[async_trait::async_trait]
impl Tool for InspectTargetTool {
    fn name(&self) -> &str {
        "inspect_target"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Inspect an Execution Target's capabilities, platform, Workspace, Provider, and policy summary by stable ID. Credentials are never returned.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "target_id": {"type": "string"}
                },
                "required": ["target_id"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(&self, arguments: &str) -> Result<String, TargetExecutionError> {
        let args: InspectTargetArgs = serde_json::from_str(arguments)?;
        let target = self
            .targets
            .get_execution_target(&args.target_id)
            .await?
            .map(crate::browser_use::live_target)
            .ok_or_else(|| format!("Execution Target '{}' does not exist", args.target_id))?;
        if !target_visible_to_active_principal(&target) {
            return Err(format!(
                "Current identity cannot inspect Execution Target '{}'",
                target.id
            )
            .into());
        }
        let runtime_availability = target_runtime_availability(&target);
        let mut output = serde_json::to_value(target)?;
        let output_object = output
            .as_object_mut()
            .ok_or("Serialized Execution Target is not an object")?;
        if let Some(metadata) = output_object
            .get_mut("metadata")
            .and_then(serde_json::Value::as_object_mut)
        {
            metadata.remove("private_key_secret");
            metadata.remove("private_key_passphrase_secret");
            metadata.remove("password_secret");
        }
        output_object.insert("runtime_availability".to_string(), runtime_availability);
        Ok(output.to_string())
    }
}

#[cfg(test)]
mod shared_principal_guard_tests {
    use super::*;

    fn owner_bound_local_target(owner: &str) -> ExecutionTargetRecord {
        let reg = local_default_registration(
            Some("/tmp/workspace".to_string()),
            vec![
                "exec".to_string(),
                "read".to_string(),
                crate::tool::web_read::CAPABILITY.to_string(),
                crate::tool::resource_search::HOST_CAPABILITY.to_string(),
            ],
            "digest-1".to_string(),
        );
        ExecutionTargetRecord {
            id: reg.id,
            owner_principal_id: Some(owner.to_string()),
            provider_node_id: reg.provider_node_id,
            kind: reg.kind,
            name: reg.name,
            status: reg.status,
            platform: reg.platform,
            workspace_root: reg.workspace_root,
            capabilities: reg.capabilities,
            metadata: reg.metadata,
            policy_digest: reg.policy_digest,
            revision: 1,
            last_seen_at: reg.last_seen_at,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn owner_bound_local_target_blocks_non_owner_host_tools() {
        let owner = crate::config::personal_workspace_owner_principal_id(
            "11111111-2222-3333-4444-555555555555",
        );
        assert!(owner.starts_with("morphz:owner:"));
        let target = owner_bound_local_target(&owner);

        // Owner is allowed.
        assert!(ensure_target_authorized_for_principal(&target, Some(&owner)).is_ok());

        // Non-owner shared member (shared/ext/collab) and anonymous are blocked.
        assert!(ensure_target_authorized_for_principal(
            &target,
            Some("morphz:shared:0123456789abcdef0123456789abcdef")
        )
        .is_err());
        assert!(ensure_target_authorized_for_principal(&target, None).is_err());
    }

    #[test]
    fn shared_runtime_host_capability_allows_only_public_reads_search_and_attachments() {
        let owner = "morphz:owner:0123456789abcdef";
        let target = owner_bound_local_target(owner);

        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::PublicWebRead,
            "read",
            r#"{"url":"https://example.com"}"#,
            false,
        ));
        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::SearchHost,
            "web_search",
            r#"{"query":"morphz"}"#,
            false,
        ));
        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::ThreadTarget,
            "read",
            r#"{"path":"morphz://attachment/msg-1/att-1"}"#,
            true,
        ));
        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"operations","operations":{"action":"list","domain":"channels"}}"#,
            false,
        ));
        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"operations","operations":{"action":"describe","operationId":"channels.attach-reply"}}"#,
            false,
        ));
        assert!(is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"operations","operations":{"action":"invoke","operationId":"channels.attach-reply","parameters":{}}}"#,
            false,
        ));

        // Local file reads, ResourceHost, exec, non-channel host_morphz actions, and attachment URIs without store remain blocked.
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"operations","operations":{"action":"invoke","operationId":"work-tasks.list","parameters":{}}}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"operations","operations":{"action":"schema","field":"script"}}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"work-task","workTask":{"action":"list"}}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"{"action":"browser"}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_other",
            r#"{"action":"operations","operations":{"action":"list"}}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::RuntimeHost,
            "host_morphz",
            r#"not-json"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::ThreadTarget,
            "exec",
            r#"{"cmd":"ls"}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::ThreadTarget,
            "read",
            r#"{"path":"/etc/passwd"}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::ResourceHost,
            "read",
            r#"{"resource":"local://foo"}"#,
            true,
        ));
        assert!(!is_shared_runtime_host_capability(
            &target,
            ToolExecutionRouting::ThreadTarget,
            "read",
            r#"{"path":"morphz://attachment/msg-1/att-1"}"#,
            false,
        ));
    }
}
