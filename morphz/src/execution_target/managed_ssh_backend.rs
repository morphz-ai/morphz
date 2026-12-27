use super::artifact_staging::{
    download_managed_ssh_artifact, publish_spooled_local_artifact, spool_local_artifact,
    StagedArtifactKind,
};
use super::edge_backends::EdgeNodeBackend;
use super::managed_ssh_auth::{
    managed_ssh_credentials, managed_ssh_endpoint_secret_aliases,
    managed_ssh_target_runtime_host_id, managed_ssh_target_uses_host_openssh,
    runtime_managed_ssh_host_id, validate_endpoint_ref, ManagedSshAuthentication,
    ManagedSshCredentialMaterial, ManagedSshEndpoint,
};
use super::routing_and_policy::{
    append_managed_ssh_auth_options, build_managed_ssh_exec_arguments, route_snapshot_from_job,
    shell_quote, shell_quote_remote_path, tool_result_is_background,
    ArtifactTransferExecutionBackend, ArtifactTransferRouteSnapshot, ExecutionRouteSnapshot,
    ExecutionTargetBackend, TargetExecutionContext,
};
use super::TargetExecutionError;
use crate::approval::{ApprovalAction, CapabilityDelta};
use crate::memory::{
    EdgeExecutionStore, ExecutionJobRecord, ExecutionTargetKind, ExecutionTargetStatus,
};
use crate::tool::resource_read::{self, ReadRequest, ReadView, ResourceRef};
use crate::tool::{Tool, ToolExecutionResult};
use chrono::Utc;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

/// Routes Managed SSH either through the owning Edge Node or through the
/// current Runtime. A Target with `provider_node_id` is always remote; a
/// Runtime-local Target must name an endpoint loaded from host-owned config.
pub struct ManagedSshBackend {
    pub(super) edge: EdgeNodeBackend,
    pub(super) local_endpoints: Arc<RwLock<HashMap<String, ManagedSshEndpoint>>>,
    pub(super) stages: crate::artifact::ArtifactTransferStageStore,
    pub(super) permissions: Arc<crate::permission::PermissionBroker>,
    pub(super) secret_store: Arc<crate::secret_store::SecretStore>,
}

impl ManagedSshBackend {
    pub fn new(
        store: Arc<dyn EdgeExecutionStore>,
        local_endpoints: Arc<RwLock<HashMap<String, ManagedSshEndpoint>>>,
        stages: crate::artifact::ArtifactTransferStageStore,
        permissions: Arc<crate::permission::PermissionBroker>,
        secret_store: Arc<crate::secret_store::SecretStore>,
    ) -> Self {
        Self {
            edge: EdgeNodeBackend::managed_ssh(store),
            local_endpoints,
            stages,
            permissions,
            secret_store,
        }
    }

    async fn authentication_for(
        &self,
        endpoint: &ManagedSshEndpoint,
        job: &ExecutionJobRecord,
        target_id: &str,
    ) -> Result<ManagedSshAuthentication, TargetExecutionError> {
        if endpoint.private_key_secret.is_none()
            && endpoint.private_key_passphrase_secret.is_none()
            && endpoint.password_secret.is_none()
        {
            return Ok(ManagedSshAuthentication::default());
        }
        let private_key_alias = endpoint.private_key_secret.clone();
        let key_passphrase_alias = endpoint.private_key_passphrase_secret.clone();
        let password_alias = endpoint.password_secret.clone();
        let secret_store = Arc::clone(&self.secret_store);
        let context_id = job.context_id.clone();
        let session_id = job.session_id.clone();
        let objective_id = crate::tool::CURRENT_OBJECTIVE_ID
            .try_with(Clone::clone)
            .ok()
            .flatten();
        let target_id = target_id.to_string();
        let resolved = tokio::task::spawn_blocking(move || {
            let resolve = |alias: Option<&str>, label: &str| -> Result<Option<String>, String> {
                let Some(alias) = alias else {
                    return Ok(None);
                };
                secret_store
                    .resolve(
                        alias,
                        crate::secret_store::SecretUseContext {
                            context_id: Some(&context_id),
                            session_id: Some(&session_id),
                            objective_id: objective_id.as_deref(),
                            target_id: Some(&target_id),
                        },
                    )?
                    .map(Some)
                    .ok_or_else(|| {
                        format!("Managed SSH {label} Secret '{alias}' does not exist in the current scope")
                    })
            };
            Ok::<_, String>((
                resolve(private_key_alias.as_deref(), "private key")?,
                resolve(key_passphrase_alias.as_deref(), "private key passphrase")?,
                resolve(password_alias.as_deref(), "password")?,
            ))
        })
        .await
        .map_err(|error| format!("Managed SSH Secret Store worker failed: {error}"))??;
        Ok(ManagedSshAuthentication {
            private_key: resolved.0.map(|value| Arc::new(Zeroizing::new(value))),
            private_key_passphrase: resolved.1.map(|value| Arc::new(Zeroizing::new(value))),
            password: resolved.2.map(|value| Arc::new(Zeroizing::new(value))),
        })
    }
}

#[async_trait::async_trait]
impl ExecutionTargetBackend for ManagedSshBackend {
    fn kind(&self) -> ExecutionTargetKind {
        ExecutionTargetKind::ManagedSsh
    }

    async fn execute(
        &self,
        context: &TargetExecutionContext,
        tool: Arc<dyn Tool>,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
        if context.target.provider_node_id.is_some() {
            return self.edge.execute(context, tool, arguments).await;
        }
        if managed_ssh_target_uses_host_openssh(&context.target)
            && managed_ssh_target_runtime_host_id(&context.target)
                .is_some_and(|owner| owner != runtime_managed_ssh_host_id())
        {
            return Err(format!(
                "Runtime Managed SSH Target '{}' belongs to a different Runtime host's system OpenSSH environment",
                context.target.id
            )
            .into());
        }
        if context.target.status != ExecutionTargetStatus::Online {
            return Err(format!(
                "Runtime Managed SSH Target '{}' is currently {} and cannot execute",
                context.target.id,
                context.target.status.as_str()
            )
            .into());
        }
        if !matches!(
            tool.name(),
            "exec" | "read" | "write" | "edit" | "search" | "list_skills"
        ) {
            return Err(format!(
                "Managed SSH Target '{}' does not implement the remote execution protocol for tool '{}'",
                context.target.id,
                tool.name()
            )
            .into());
        }
        let route = route_snapshot_from_job(&context.job)?;
        let endpoint_ref = route
            .endpoint_ref
            .as_deref()
            .ok_or("Runtime Managed SSH Route is missing endpoint_ref")?;
        let endpoint = self
            .local_endpoints
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(endpoint_ref)
            .cloned()
            .ok_or_else(|| {
                format!("Runtime has no Managed SSH endpoint '{endpoint_ref}' configured")
            })?;
        // Match physical preflight: permission belongs to this job's session
        // and request, not to the process that registered the SSH backend.
        let profile = self
            .permissions
            .profile_for_session(&context.job.session_id);
        if !profile.full_access() {
            let policy_digest = self.permissions.policy_digest_for_profile(&profile);
            let required_secret_aliases = managed_ssh_endpoint_secret_aliases(&endpoint);
            let approved = crate::permission::CURRENT_DURABLE_APPROVAL
                .try_with(|grant| {
                    grant.as_ref().is_some_and(|grant| {
                        grant.policy_digest == policy_digest
                            && grant.requested.network
                            && required_secret_aliases.iter().all(|required| {
                                grant
                                    .requested
                                    .secret_env
                                    .iter()
                                    .any(|name| name == required)
                            })
                            && matches!(
                                &grant.action,
                                ApprovalAction::ToolOperation {
                                    tool,
                                    operation,
                                    ..
                                } if tool == context.job.tool_name.as_str()
                                    && operation == "execute_on_remote_target"
                            )
                    })
                })
                .unwrap_or(false);
            if !approved {
                return Err(
                    "Runtime Managed SSH lacks valid approval or a Capability Lease for the current Target; connection rejected"
                        .into(),
                );
            }
        }
        let authentication = self
            .authentication_for(&endpoint, &context.job, &context.target.id)
            .await?;
        match tool.name() {
            "exec" => {
                let credentials = managed_ssh_credentials(&endpoint, &authentication)?;
                let prepared = build_managed_ssh_exec_arguments(
                    endpoint_ref,
                    &endpoint,
                    &context.target.id,
                    arguments,
                    &credentials,
                )?;
                let result = crate::tool::CURRENT_RUNTIME_MANAGED_SSH
                    .scope(true, tool.execute_result(&prepared))
                    .await;
                if tool_result_is_background(&result) {
                    tokio::spawn(async move {
                        // Password/passphrase authentication uses a 30 second
                        // connect timeout. Keep all ephemeral credential
                        // material alive through the synchronous/background
                        // handoff so a slow connection cannot lose it midway.
                        tokio::time::sleep(std::time::Duration::from_secs(45)).await;
                        drop(credentials);
                    });
                }
                result
            }
            "read" | "write" | "edit" | "search" | "list_skills" => {
                execute_managed_ssh_file_tool(
                    &endpoint,
                    &authentication,
                    context.target.workspace_root.as_deref(),
                    Some(context.target.id.as_str()),
                    tool.name(),
                    arguments,
                    tool.max_model_input_attachment_bytes(),
                )
                .await
            }
            _ => unreachable!("Managed SSH tool support is checked above"),
        }
    }
}

#[async_trait::async_trait]
impl ArtifactTransferExecutionBackend for ManagedSshBackend {
    fn name(&self) -> &'static str {
        "runtime_managed_ssh"
    }

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool {
        let supported = |route: &ExecutionRouteSnapshot| {
            route.backend_kind == ExecutionTargetKind::InProcessLocal
                || (route.backend_kind == ExecutionTargetKind::ManagedSsh
                    && route.provider_node_id.is_none())
        };
        supported(source)
            && supported(destination)
            && (source.backend_kind == ExecutionTargetKind::ManagedSsh
                || destination.backend_kind == ExecutionTargetKind::ManagedSsh)
    }

    async fn execute_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError> {
        request.validate()?;
        self.authorize_artifact_transfer(routes, request).await?;

        let spool_path = self
            .stages
            .prepare_stage_path(
                &job.id,
                crate::artifact::ArtifactTransferStageKind::RuntimeSource,
            )
            .await?;
        let staged = match routes.source.backend_kind {
            ExecutionTargetKind::InProcessLocal => {
                let source = self.local_transfer_path(
                    &request.source.path,
                    crate::permission::FilesystemAccess::Read,
                )?;
                spool_local_artifact(&source, &spool_path, &self.permissions.profile()).await?
            }
            ExecutionTargetKind::ManagedSsh => {
                let endpoint = self.endpoint_for_route(&routes.source)?;
                let authentication = self
                    .authentication_for(&endpoint, job, &routes.source.target_id)
                    .await?;
                download_managed_ssh_artifact(
                    &endpoint,
                    &authentication,
                    &request.source.path,
                    &spool_path,
                )
                .await?
            }
            _ => {
                return Err(
                    "Runtime Managed SSH transport received an unsupported source Route".into(),
                )
            }
        };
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

        match routes.destination.backend_kind {
            ExecutionTargetKind::InProcessLocal => {
                let destination = self.local_transfer_path(
                    &request.destination.path,
                    crate::permission::FilesystemAccess::Write,
                )?;
                publish_spooled_local_artifact(
                    request,
                    &spool_path,
                    &destination,
                    staged.kind,
                    &self.permissions.profile(),
                )
                .await?;
            }
            ExecutionTargetKind::ManagedSsh => {
                let endpoint = self.endpoint_for_route(&routes.destination)?;
                let authentication = self
                    .authentication_for(&endpoint, job, &routes.destination.target_id)
                    .await?;
                upload_managed_ssh_artifact(
                    &endpoint,
                    &authentication,
                    &spool_path,
                    &request.destination.path,
                    request.overwrite,
                    &request.transfer_id,
                    &staged.payload_digest,
                    staged.logical_digest(),
                    staged.kind,
                )
                .await?;
            }
            _ => {
                return Err(
                    "Runtime Managed SSH transport received an unsupported destination Route"
                        .into(),
                )
            }
        }

        let artifact_id = format!("artifact:{}", staged.logical_digest());
        let descriptor =
            |location: crate::artifact::ArtifactLocation| crate::artifact::ArtifactDescriptor {
                artifact_id: artifact_id.clone(),
                location,
                content_digest: Some(staged.logical_digest().to_string()),
                size_bytes: Some(staged.logical_size_bytes()),
                media_type: request.media_type.clone().or_else(|| {
                    (staged.kind == StagedArtifactKind::DirectoryArchive)
                        .then(|| "application/vnd.morphz.directory".to_string())
                }),
                origin: request.origin.clone(),
            };
        let receipt = crate::artifact::ArtifactTransferReceipt {
            transfer_id: request.transfer_id.clone(),
            source: descriptor(request.source.clone()),
            destination: descriptor(request.destination.clone()),
            transport: "runtime_managed_ssh".to_string(),
            bytes_transferred: staged.logical_size_bytes(),
        };
        let _ = self.stages.remove_job(&job.id).await;
        Ok(receipt)
    }
}

impl ManagedSshBackend {
    async fn authorize_artifact_transfer(
        &self,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<(), TargetExecutionError> {
        let mut requested = CapabilityDelta::default();
        if routes.source.backend_kind == ExecutionTargetKind::InProcessLocal {
            extend_local_transfer_delta(
                self.permissions.as_ref(),
                &request.source.path,
                crate::permission::FilesystemAccess::Read,
                &mut requested,
            )?;
        } else {
            requested.network = true;
            requested
                .read_roots
                .push(PathBuf::from(&request.source.path));
        }
        if routes.destination.backend_kind == ExecutionTargetKind::InProcessLocal {
            extend_local_transfer_delta(
                self.permissions.as_ref(),
                &request.destination.path,
                crate::permission::FilesystemAccess::Write,
                &mut requested,
            )?;
        } else {
            requested.network = true;
            requested
                .write_roots
                .push(PathBuf::from(&request.destination.path));
        }
        for route in [&routes.source, &routes.destination] {
            if route.backend_kind != ExecutionTargetKind::ManagedSsh
                || route.provider_node_id.is_some()
            {
                continue;
            }
            let endpoint = self.endpoint_for_route(route)?;
            for alias in managed_ssh_endpoint_secret_aliases(&endpoint) {
                if !requested.secret_env.contains(&alias) {
                    requested.secret_env.push(alias);
                }
            }
        }
        self.permissions
            .authorize_delta(
                ApprovalAction::ToolOperation {
                    tool: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
                    operation: "transfer".to_string(),
                    target: None,
                },
                requested,
                format!(
                    "Artifact Transfer reads '{}' from Target '{}' and writes '{}' to Target '{}'",
                    request.source.path,
                    request.source.target_id,
                    request.destination.path,
                    request.destination.target_id
                ),
                crate::tool::current_approval_context(),
            )
            .await?;
        Ok(())
    }

    fn local_transfer_path(
        &self,
        path: &str,
        access: crate::permission::FilesystemAccess,
    ) -> Result<PathBuf, TargetExecutionError> {
        match self.permissions.profile().inspect_path(path, access)? {
            crate::permission::PathDecision::Allowed(path)
            | crate::permission::PathDecision::NeedsApproval {
                candidate: path, ..
            } => Ok(path),
            crate::permission::PathDecision::Denied(reason) => Err(reason.into()),
        }
    }

    fn endpoint_for_route(
        &self,
        route: &ExecutionRouteSnapshot,
    ) -> Result<ManagedSshEndpoint, TargetExecutionError> {
        if route.backend_kind != ExecutionTargetKind::ManagedSsh || route.provider_node_id.is_some()
        {
            return Err("Route is not a Runtime Managed SSH endpoint".into());
        }
        let endpoint_ref = route
            .endpoint_ref
            .as_deref()
            .ok_or("Runtime Managed SSH Route is missing endpoint_ref")?;
        let endpoint = self
            .local_endpoints
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(endpoint_ref)
            .cloned()
            .ok_or_else(|| {
                format!("Runtime has no Managed SSH endpoint '{endpoint_ref}' configured")
            })?;
        validate_managed_ssh_endpoint_for_transfer(endpoint_ref, &endpoint)?;
        Ok(endpoint)
    }
}

pub(super) fn extend_local_transfer_delta(
    permissions: &crate::permission::PermissionBroker,
    path: &str,
    access: crate::permission::FilesystemAccess,
    requested: &mut CapabilityDelta,
) -> Result<(), TargetExecutionError> {
    match permissions.profile().inspect_path(path, access)? {
        crate::permission::PathDecision::Allowed(_) => {}
        crate::permission::PathDecision::Denied(reason) => return Err(reason.into()),
        crate::permission::PathDecision::NeedsApproval {
            resolved_anchor, ..
        } => match access {
            crate::permission::FilesystemAccess::Read => requested.read_roots.push(resolved_anchor),
            crate::permission::FilesystemAccess::Write => {
                requested.write_roots.push(resolved_anchor)
            }
        },
    }
    Ok(())
}

pub(super) fn validate_managed_ssh_endpoint_for_transfer(
    endpoint_ref: &str,
    endpoint: &ManagedSshEndpoint,
) -> Result<(), TargetExecutionError> {
    validate_endpoint_ref(endpoint_ref)?;
    endpoint.validate()?;
    if !endpoint.approved {
        return Err(format!(
            "Managed SSH endpoint '{endpoint_ref}' has not been explicitly approved"
        )
        .into());
    }
    Ok(())
}

pub(super) fn validate_remote_artifact_path(path: &str) -> Result<(), TargetExecutionError> {
    if path.trim().is_empty() {
        return Err("Remote Artifact path must not be empty".into());
    }
    if path.bytes().any(|byte| matches!(byte, 0 | b'\n' | b'\r')) {
        return Err("Remote Artifact path must not contain NUL or newline characters".into());
    }
    Ok(())
}

pub(super) struct PreparedManagedSshCommand {
    pub(super) command: tokio::process::Command,
    pub(super) _credentials: ManagedSshCredentialMaterial,
}

pub(super) fn managed_ssh_posix_remote_command(remote_command: &str) -> String {
    // The SSH server always gives the command string to the account's login
    // shell first. Runtime-generated commands use POSIX syntax, while the
    // account may use fish/csh. Keep the outer command deliberately minimal
    // and enter `sh` explicitly before interpreting any Runtime or user
    // command.
    format!("exec sh -c {}", shell_quote(remote_command))
}

pub(super) fn managed_ssh_command(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    remote_command: &str,
) -> Result<PreparedManagedSshCommand, TargetExecutionError> {
    endpoint.validate()?;
    let credentials = managed_ssh_credentials(endpoint, authentication)?;
    let mut command = tokio::process::Command::new("ssh");
    if endpoint.destination.is_none() {
        command.arg("-F").arg("/dev/null");
        if credentials.identity.is_none() {
            command.arg("-o").arg("IdentitiesOnly=no");
        }
    }
    credentials.append_identity_to_command(&mut command);
    let mut auth_arguments = Vec::new();
    append_managed_ssh_auth_options(
        &mut auth_arguments,
        endpoint.auth_mode,
        endpoint.private_key_passphrase_secret.is_some(),
    );
    command
        .args(auth_arguments)
        .arg("-o")
        .arg("StrictHostKeyChecking=yes");
    credentials.apply_to_command(&mut command);
    let destination = match endpoint.destination.as_deref() {
        Some(host) => {
            if let Some(user) = endpoint.user.as_deref() {
                command.arg("-l").arg(user);
            }
            command.arg("-p").arg(endpoint.port.to_string());
            host.to_string()
        }
        None => {
            command
                .arg("-o")
                .arg(format!(
                    "UserKnownHostsFile={}",
                    endpoint.known_hosts_file.display()
                ))
                .arg("-p")
                .arg(endpoint.port.to_string());
            endpoint
                .user
                .as_deref()
                .map(|user| format!("{user}@{}", endpoint.host))
                .unwrap_or_else(|| endpoint.host.clone())
        }
    };
    command
        .arg("--")
        .arg(destination)
        .arg(managed_ssh_posix_remote_command(remote_command))
        .kill_on_drop(true);
    Ok(PreparedManagedSshCommand {
        command,
        _credentials: credentials,
    })
}

// The explicit transfer invariants are deliberately kept visible at this protocol boundary.
#[allow(clippy::too_many_arguments)]
pub(super) async fn upload_managed_ssh_artifact(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    spool: &std::path::Path,
    remote_path: &str,
    overwrite: crate::artifact::ArtifactOverwritePolicy,
    transfer_id: &str,
    expected_payload_digest: &str,
    logical_digest: &str,
    kind: StagedArtifactKind,
) -> Result<(), TargetExecutionError> {
    validate_remote_artifact_path(remote_path)?;
    let (parent, name) = remote_parent_and_name(remote_path)?;
    let digest_marker = format!("{parent}/.{name}.morphz-artifact-digest");
    if overwrite == crate::artifact::ArtifactOverwritePolicy::Deny {
        let probe = match kind {
            StagedArtifactKind::File => format!(
                "if test -f {path}; then if command -v sha256sum >/dev/null 2>&1; then sha256sum -- {path}; else shasum -a 256 -- {path}; fi; elif test -e {path}; then printf wrong-type; fi",
                path = shell_quote_remote_path(remote_path)
            ),
            StagedArtifactKind::DirectoryArchive => format!(
                "if test -d {path}; then if test -f {marker}; then cat -- {marker}; else printf unknown-directory; fi; elif test -e {path}; then printf wrong-type; fi",
                path = shell_quote_remote_path(remote_path),
                marker = shell_quote_remote_path(&digest_marker)
            ),
        };
        let output = run_managed_ssh_output(endpoint, authentication, &probe).await?;
        if !output.status.success() {
            return Err(format!(
                "Managed SSH failed to inspect destination '{}': {}",
                remote_path,
                String::from_utf8_lossy(&output.stderr).trim()
            )
            .into());
        }
        if let Some(value) = String::from_utf8(output.stdout)?.split_whitespace().next() {
            let actual = if kind == StagedArtifactKind::File {
                format!("sha256:{}", value.to_ascii_lowercase())
            } else {
                value.to_string()
            };
            return if actual == logical_digest {
                Ok(())
            } else {
                Err(format!(
                    "Managed SSH destination '{}' already exists with different content",
                    remote_path
                )
                .into())
            };
        }
    }
    let temporary = format!(
        "{parent}/.morphz-transfer-{}-{}.part",
        sanitize_transfer_id(transfer_id),
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    );
    let upload = format!(
        "set -eu; test -d {parent}; umask 077; trap 'rm -f -- {tmp}' EXIT HUP INT TERM; cat > {tmp}; trap - EXIT HUP INT TERM",
        parent = shell_quote_remote_path(parent),
        tmp = shell_quote_remote_path(&temporary),
    );
    let mut prepared = managed_ssh_command(endpoint, authentication, &upload)?;
    prepared
        .command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = prepared.command.spawn()?;
    let mut stdin = child.stdin.take().ok_or("SSH upload is missing stdin")?;
    let mut reader = tokio::fs::File::open(spool).await?;
    let total_bytes = tokio::fs::metadata(spool).await?.len();
    crate::artifact::report_artifact_bytes("uploading", 0, Some(total_bytes));
    let mut sent = 0_u64;
    let mut buffer = vec![0_u8; 128 * 1024];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        stdin.write_all(&buffer[..count]).await?;
        sent = sent.saturating_add(count as u64);
        crate::artifact::report_artifact_bytes("uploading", sent, Some(total_bytes));
    }
    stdin.shutdown().await?;
    drop(stdin);
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        return Err(format!(
            "Managed SSH failed to write temporary Artifact '{}': {}",
            remote_path,
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    let mut cleanup = RemoteTransferStagingGuard::new(
        endpoint.clone(),
        authentication.clone(),
        temporary.clone(),
    );
    let verified = remote_file_digest(endpoint, authentication, &temporary).await?;
    if verified != expected_payload_digest {
        return Err(format!(
            "Managed SSH destination digest validation failed: expected '{}', actual '{}'",
            expected_payload_digest, verified
        )
        .into());
    }
    let publish = match (kind, overwrite) {
        (StagedArtifactKind::File, crate::artifact::ArtifactOverwritePolicy::Deny) => format!(
            "set -eu; ln -- {tmp} {dest}; rm -f -- {tmp}",
            tmp = shell_quote_remote_path(&temporary),
            dest = shell_quote_remote_path(remote_path)
        ),
        (StagedArtifactKind::File, crate::artifact::ArtifactOverwritePolicy::Replace) => format!(
            "set -eu; mv -f -- {tmp} {dest}",
            tmp = shell_quote_remote_path(&temporary),
            dest = shell_quote_remote_path(remote_path)
        ),
        (StagedArtifactKind::DirectoryArchive, overwrite) => {
            let temporary_tree = format!("{temporary}.tree");
            let marker_partial = format!("{temporary}.digest");
            let backup = format!("{temporary}.backup");
            let prepublish = format!(
                "command -v tar >/dev/null 2>&1; rm -rf -- {tree} {backup}; mkdir -- {tree}; tar -xf {tmp} -C {tree}; printf '%s\\n' {digest} > {marker_partial}",
                tree = shell_quote_remote_path(&temporary_tree),
                backup = shell_quote_remote_path(&backup),
                tmp = shell_quote_remote_path(&temporary),
                digest = shell_quote(logical_digest),
                marker_partial = shell_quote_remote_path(&marker_partial),
            );
            match overwrite {
                crate::artifact::ArtifactOverwritePolicy::Deny => format!(
                    "set -eu; test ! -e {dest}; {prepublish}; trap 'rm -rf -- {tree} {backup}; rm -f -- {tmp} {marker_partial}; if test ! -d {dest}; then rm -f -- {marker}; fi' EXIT HUP INT TERM; mv -- {marker_partial} {marker}; mv -- {tree} {dest}; rm -f -- {tmp}; trap - EXIT HUP INT TERM",
                    dest = shell_quote_remote_path(remote_path),
                    tree = shell_quote_remote_path(&temporary_tree),
                    backup = shell_quote_remote_path(&backup),
                    tmp = shell_quote_remote_path(&temporary),
                    marker_partial = shell_quote_remote_path(&marker_partial),
                    marker = shell_quote_remote_path(&digest_marker),
                ),
                crate::artifact::ArtifactOverwritePolicy::Replace => format!(
                    "set -eu; {prepublish}; trap 'rm -rf -- {tree}; rm -f -- {tmp} {marker_partial}; if test -e {backup} && test ! -e {dest}; then mv -- {backup} {dest}; fi' EXIT HUP INT TERM; if test -e {dest}; then mv -- {dest} {backup}; fi; mv -- {marker_partial} {marker}; mv -- {tree} {dest}; rm -rf -- {backup}; rm -f -- {tmp}; trap - EXIT HUP INT TERM",
                    tree = shell_quote_remote_path(&temporary_tree),
                    tmp = shell_quote_remote_path(&temporary),
                    marker_partial = shell_quote_remote_path(&marker_partial),
                    backup = shell_quote_remote_path(&backup),
                    dest = shell_quote_remote_path(remote_path),
                    marker = shell_quote_remote_path(&digest_marker),
                ),
            }
        }
    };
    crate::artifact::mark_artifact_transfer_side_effect().await?;
    let output = run_managed_ssh_output(endpoint, authentication, &publish).await?;
    if !output.status.success() {
        return Err(format!(
            "Managed SSH failed to atomically publish '{}' (parent '{}', file '{}'): {}",
            remote_path,
            parent,
            name,
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    cleanup.disarm();
    Ok(())
}

pub(super) fn remote_parent_and_name(path: &str) -> Result<(&str, &str), TargetExecutionError> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Remote Artifact destination cannot be the root directory".into());
    }
    match trimmed.rsplit_once('/') {
        Some(("", name)) if !name.is_empty() => Ok(("/", name)),
        Some((parent, name)) if !parent.is_empty() && !name.is_empty() => Ok((parent, name)),
        None => Ok((".", trimmed)),
        _ => Err("Remote Artifact destination has no valid file name".into()),
    }
}

pub(super) fn sanitize_transfer_id(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .take(96)
        .collect()
}

pub(super) async fn remote_file_digest(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    path: &str,
) -> Result<String, TargetExecutionError> {
    let command = format!(
        "set -eu; if command -v sha256sum >/dev/null 2>&1; then sha256sum -- {path}; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- {path}; else exit 127; fi",
        path = shell_quote_remote_path(path)
    );
    let output = run_managed_ssh_output(endpoint, authentication, &command).await?;
    if !output.status.success() {
        return Err(format!(
            "Managed SSH remote has no usable SHA-256 tool or digest computation failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    let hex = String::from_utf8(output.stdout)?
        .split_whitespace()
        .next()
        .ok_or("Managed SSH SHA-256 output is empty")?
        .to_ascii_lowercase();
    if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Managed SSH SHA-256 output has an invalid format".into());
    }
    Ok(format!("sha256:{hex}"))
}

pub(super) async fn run_managed_ssh_output(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    remote_command: &str,
) -> Result<std::process::Output, TargetExecutionError> {
    let mut prepared = managed_ssh_command(endpoint, authentication, remote_command)?;
    prepared
        .command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(prepared.command.output().await?)
}

/// Small provider-side protocol for the core file tools. The program is sent
/// as an OpenSSH command while the model-authored arguments travel over stdin
/// as JSON, so paths and file contents never become shell syntax.
pub(super) const MANAGED_SSH_FILE_TOOL_SCRIPT: &str = r#"
import fnmatch
import datetime
import hashlib
import json
import os
import pathlib
import stat
import sys
import tempfile

def emit(ok, output=None, error=None):
    print(json.dumps({"ok": ok, "output": output, "error": error}, ensure_ascii=False))

def resolve_path(value, workspace_root):
    path = os.path.expanduser(value)
    if not os.path.isabs(path) and workspace_root:
        path = os.path.join(workspace_root, path)
    return os.path.abspath(path)

def path_matches(relative, pattern):
    relative = relative.replace(os.sep, "/")
    if pattern in ("*", "**/*"):
        return True
    pure = pathlib.PurePosixPath(relative)
    return pure.match(pattern) or fnmatch.fnmatch(relative, pattern) or (
        pattern.startswith("**/") and fnmatch.fnmatch(relative, pattern[3:])
    )

def read_tool(args, workspace_root):
    ref = args.get("ref")
    node = request.get("target_id")
    if ref:
        if "path" in args or ref.get("source") not in ("file", "workspace:" + str(node)):
            raise ValueError("READ_FORBIDDEN: resource does not belong to this node")
        original = ref["id"]
    else:
        original = args["path"]
    path = resolve_path(original, workspace_root)
    if not os.path.exists(path):
        return "System error: read failed because file path '{}' does not exist; verify the path.".format(original)
    meta = os.stat(path)
    if not (stat.S_ISDIR(meta.st_mode) or stat.S_ISREG(meta.st_mode)):
        raise ValueError("READ_UNSUPPORTED_TYPE: only a regular file or directory is readable")
    def stamp(current):
        return "ssh-file:" + hashlib.sha256(repr((current.st_dev, current.st_ino,
            current.st_mtime_ns, current.st_ctime_ns, current.st_size)).encode()).hexdigest()
    revision = stamp(meta)
    if (ref or {}).get("revision") not in (None, revision):
        raise ValueError("READ_VERSION_CHANGED: remote file changed")
    ref = {"source": "workspace:" + str(node), "id": original, "revision": revision}
    view = args.get("view", "auto")
    selectors = args.get("select", {}).copy()
    if args.get("limit") is not None:
        selectors["limit"] = args["limit"]
    def only(*names):
        if any(name not in names for name in selectors) or "cursor" in args:
            raise ValueError("READ_INVALID_SELECTION: use the returned continuation")
    def result(view, content, following=None):
        if stamp(os.stat(path)) != revision:
            raise ValueError("READ_VERSION_CHANGED: remote file changed during the read")
        value = json.dumps({"kind":"resource_read","ref":ref,"view":view,"content":content,
            "observed_at":datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "next":following,"complete":following is None},ensure_ascii=False)
        if len(value.encode()) > 48 * 1024:
            raise ValueError("READ_OUTPUT_LIMIT: select a smaller page")
        return value
    def continuation(next_view, select):
        return {"ref":ref,"view":next_view,"select":select}
    if stat.S_ISDIR(meta.st_mode):
        if view == "metadata":
            only()
            return result(view, {"kind":"directory","available_views":["entries","metadata"]})
        if view not in ("auto","entries"):
            raise ValueError("READ_UNSUPPORTED_VIEW: remote directory supports entries")
        only("offset","limit","recursive","glob","include_hidden","include_directories")
        start = selectors.get("offset", 0)
        if not isinstance(start, int) or start < 0 or start >= MAX_DISCOVERY_VISITS:
            raise ValueError("READ_INPUT_LIMIT: bare SSH directory continuation exceeds the inspected-entry budget")
        limit = min(max(selectors.get("limit",25),1),50)
        recursive = selectors.get("recursive", False)
        pattern = selectors.get("glob", "**/*")
        discover = recursive or "glob" in selectors
        hidden = selectors.get("include_hidden", not discover)
        dirs = selectors.get("include_directories", not discover)
        def walk(folder, depth=0):
            if depth >= 128:
                raise ValueError("READ_INPUT_LIMIT: directory nesting exceeds traversal budget")
            with os.scandir(folder) as entries:
                for item in entries:
                    if item.is_symlink() or (not hidden and item.name.startswith(".")):
                        yield None
                        continue
                    yield item
                    if recursive and item.is_dir(follow_symlinks=False):
                        yield from walk(item.path, depth+1)
        items, after, examined = [], None, 0
        for i, item in enumerate(walk(path)):
            if i < start:
                continue
            if i >= MAX_DISCOVERY_VISITS:
                raise ValueError("READ_INPUT_LIMIT: narrow the remote directory selection")
            if len(items) >= limit or examined >= 256:
                after = continuation("entries", {**selectors, "offset":i,"limit":limit})
                break
            examined += 1
            if item is None:
                continue
            folder = item.is_dir(follow_symlinks=False)
            if not ((dirs and folder) or item.is_file(follow_symlinks=False)):
                continue
            rel = os.path.relpath(item.path, path).replace(os.sep, "/")
            if not path_matches(rel, pattern):
                continue
            items.append({"name":item.name,"path":rel,"kind":"directory" if folder else "file",
                "bytes":item.stat(follow_symlinks=False).st_size,
                "ref":{"source":ref["source"],"id":os.path.join(original,rel)}})
        return result("entries",{"entries":items,"root":original,"glob":pattern,"count":len(items),
            "visited":examined,"truncated":after is not None,"order":"source_iterator"},after)
    def read_span(offset, length):
        with open(path, "rb") as handle:
            if stamp(os.fstat(handle.fileno())) != revision:
                raise ValueError("READ_VERSION_CHANGED: remote file was replaced before opening")
            handle.seek(offset)
            data = handle.read(length)
            if stamp(os.fstat(handle.fileno())) != revision or stamp(os.stat(path)) != revision:
                raise ValueError("READ_VERSION_CHANGED: remote file changed during the read")
            return data

    if view != "bytes":
        # Only identify image sources here. The same native reader as local
        # files and attachments selects, validates and renders the view.
        signatures = request["image_signatures"]
        header = read_span(0, max(offset + len(prefix) for _, parts in signatures for offset, prefix in parts))
        if any(all(header.startswith(bytes(prefix), offset) for offset, prefix in parts)
               for _, parts in signatures):
            if view not in ("auto","image","metadata","ocr"):
                raise ValueError("READ_UNSUPPORTED_VIEW: use image, metadata or bytes")
            limit = request["image_source_limit"]
            if view != "metadata" and meta.st_size > limit:
                raise ValueError("READ_INPUT_LIMIT: image exceeds the bounded format reader")
            return ({"revision":revision,"size_bytes":meta.st_size},
                    read_span(0, min(meta.st_size, limit)))
    if view == "metadata":
        only()
        return result(view,{"kind":"file","name":os.path.basename(path),"size_bytes":meta.st_size,
            "available_views":["text","bytes","metadata"],"backend":"bare_managed_ssh"})
    if view not in ("auto","text","bytes"):
        raise ValueError("READ_UNSUPPORTED_VIEW: no such view for this remote file")
    if request["path_text"]:
        if meta.st_size <= request["small_text_source_bytes"]:
            return selected_text(args, read_span(0, meta.st_size))
        if any(args.get(k) is not None for k in ("offset","expected_sha256","start_line","end_line","query")):
            raise ValueError("READ_INPUT_LIMIT: use a versioned byte continuation for a large remote file")
    only("byte_offset","limit")
    start = selectors.get("byte_offset",0)
    if start>meta.st_size:
        raise ValueError("READ_RANGE: byte offset outside the remote file")
    limit = min(selectors.get("limit",256),1024)
    raw = read_span(start, limit if view=="bytes" else request["text_bytes"] + 4)
    if view=="bytes":
        end = start + len(raw)
        return result(view,{"hex":raw.hex(),"start_byte":start,"end_byte":end},
            continuation(view,{"byte_offset":end,"limit":limit}) if end<meta.st_size else None)
    try:
        body = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        if error.end != len(raw) or start+len(raw)>=meta.st_size or error.reason != "unexpected end of data":
            if view=="auto":
                return result("metadata",{"kind":"file","name":os.path.basename(path),"size_bytes":meta.st_size,
                    "available_views":["bytes","metadata"],"semantic_reader_available":False,"backend":"bare_managed_ssh"})
            raise
        body = raw[:error.start].decode("utf-8")
    value = body[:selectors.get("limit")].encode("utf-8")[:request["text_bytes"]].decode("utf-8","ignore")
    return {"text_span":value,"revision":revision,"size_bytes":meta.st_size}

def selected_text(args, data):
    digest = hashlib.sha256(data).hexdigest()
    if args.get("expected_sha256") is not None and args["expected_sha256"] != digest:
        raise ValueError("read version conflict: file changed")
    text = data.decode("utf-8")
    # Select at the source. The Runtime applies its own paging and versioned
    # continuation to the selected text, without receiving unrelated lines.
    def selection(body):
        return {"selected_text":body,"sha256":digest,"source_bytes":len(data)}
    if args.get("query") is None and args.get("start_line") is None and args.get("end_line") is None:
        return selection(text)

    lines = text.splitlines()
    total = len(lines)
    start = args.get("start_line") or 1
    end = min(args.get("end_line") or total, total)
    if start == 0 or (total > 0 and start > total) or end < start:
        raise ValueError("invalid line range: start_line={}, end_line={}, total lines={}".format(start, end, total))
    selected = set()
    query = args.get("query")
    match_count = 0
    shown_matches = 0
    if query is not None:
        query = query.strip()
        if not query:
            raise ValueError("query must not be empty")
        needle = query.lower()
        context = min(args.get("context_lines", 3), 20)
        max_matches = min(max(args.get("max_matches", 20), 1), 100)
        for line_number in range(start, end + 1):
            if needle in lines[line_number - 1].lower():
                match_count += 1
                if shown_matches < max_matches:
                    shown_matches += 1
                    context_start = max(start, line_number - context)
                    context_end = min(end, line_number + context)
                    selected.update(range(context_start, context_end + 1))
        body = "[query={}, matches={}, shown={}, lines={}..{}, total-lines={}]\n".format(
            json.dumps(query, ensure_ascii=False), match_count, shown_matches, start, end, total
        )
    else:
        if total > 0:
            selected.update(range(start, end + 1))
        body = "[lines={}..{}, total-lines={}]\n".format(start, end, total)
    for line_number in sorted(selected):
        body += "{:>6} | {}\n".format(line_number, lines[line_number - 1])
    return selection(body)

def write_tool(args, workspace_root):
    original = args["path"]
    path = resolve_path(original, workspace_root)
    content = args["content"]
    data = content.encode("utf-8")
    mode = args["mode"]
    current_mode = None
    if mode == "create":
        if os.path.exists(path):
            raise ValueError("create refuses to overwrite existing file '{}'; read it first, then use edit or overwrite".format(original))
        operation = "create"
    elif mode == "overwrite":
        if not os.path.exists(path):
            raise ValueError("overwrite target '{}' does not exist; use mode=create for a new file".format(original))
        with open(path, "rb") as handle:
            before = handle.read()
        current = hashlib.sha256(before).hexdigest()
        expected = args.get("expected_sha256")
        if not expected:
            raise ValueError("overwrite requires expected_sha256 from the most recent read")
        if expected != current:
            raise ValueError("file version conflict: '{}' current sha256={}, expected_sha256={}. Read the file again before modifying it".format(original, current, expected))
        current_mode = os.stat(path).st_mode & 0o7777
        operation = "overwrite"
    else:
        raise ValueError("write.mode supports only create or overwrite; received '{}'".format(mode))

    parent = os.path.dirname(path) or "."
    if not os.path.isdir(parent):
        raise ValueError("parent directory '{}' does not exist".format(parent))
    descriptor, temporary = tempfile.mkstemp(prefix=".morphz-write-", dir=parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if current_mode is not None:
            os.chmod(temporary, current_mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    digest = hashlib.sha256(data).hexdigest()
    return "file written: operation={} path={} bytes={} sha256={}".format(operation, original, len(data), digest)

def edit_tool(args, workspace_root):
    if "operations" in args or "dry_run" in args:
        raise ValueError("Bare SSH edit supports only single-file edits")
    original = args["path"]
    path = resolve_path(original, workspace_root)
    if not os.path.isfile(path):
        raise ValueError("edit target '{}' does not exist or is not a file".format(original))
    with open(path, "rb") as handle:
        before = handle.read()
    digest = hashlib.sha256(before).hexdigest()
    expected = args.get("expected_sha256")
    if expected != digest:
        raise ValueError("file version conflict: '{}' current sha256={}, expected_sha256={}. Read the file again before editing it".format(original, digest, expected))
    text = before.decode("utf-8")
    edits = args.get("edits") or []
    if not edits:
        raise ValueError("edit.edits requires at least one item")
    replacements = []
    for index, edit in enumerate(edits):
        old = edit.get("old_text", "")
        new = edit.get("new_text", "")
        if not old:
            raise ValueError("edit.edits[{}].old_text must not be empty".format(index))
        starts = []
        cursor = 0
        while True:
            found = text.find(old, cursor)
            if found < 0:
                break
            starts.append(found)
            cursor = found + len(old)
        if not starts:
            raise ValueError("edit.edits[{}].old_text has no exact match in '{}'; read the file again with more context".format(index, original))
        replace_all = bool(edit.get("replace_all", False))
        if not replace_all and len(starts) != 1:
            raise ValueError("edit.edits[{}].old_text matches {} times; provide more context or set replace_all=true".format(index, len(starts)))
        for start in starts if replace_all else starts[:1]:
            replacements.append((start, start + len(old), new))
    replacements.sort(key=lambda item: item[0])
    for left, right in zip(replacements, replacements[1:]):
        if left[1] > right[0]:
            raise ValueError("two edit replacement ranges overlap; merge them into one larger exact replacement")
    parts = []
    cursor = 0
    for start, end, new in replacements:
        parts.append(text[cursor:start])
        parts.append(new)
        cursor = end
    parts.append(text[cursor:])
    updated = "".join(parts)
    if updated == text:
        raise ValueError("edit produced no content change")
    data = updated.encode("utf-8")
    parent = os.path.dirname(path) or "."
    descriptor, temporary = tempfile.mkstemp(prefix=".morphz-edit-", dir=parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, os.stat(path).st_mode & 0o7777)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    after_digest = hashlib.sha256(data).hexdigest()
    return "file edited: path={} replacements={} bytes={} sha256={}".format(original, len(replacements), len(data), after_digest)

MAX_DISCOVERY_VISITS = 20000
MAX_SEARCH_BYTES = 64 * 1024 * 1024

def discovery_entries(root, include_hidden):
    for directory, directories, files in os.walk(root, followlinks=False):
        if not include_hidden:
            directories[:] = sorted(name for name in directories if not name.startswith("."))
            files = [name for name in files if not name.startswith(".")]
        else:
            directories.sort()
        for name in directories:
            path = os.path.join(directory, name)
            yield path, os.path.relpath(path, root), "dir"
        for name in sorted(files):
            path = os.path.join(directory, name)
            yield path, os.path.relpath(path, root), "file"

def search_tool(args, workspace_root):
    query = args["query"].strip()
    if not query:
        raise ValueError("search.query must not be empty")
    inputs = args.get("paths") or []
    if not inputs:
        raise ValueError("search.paths requires at least one path")
    pattern = args.get("glob", "**/*")
    limit = min(max(args.get("max_matches", 100), 1), 1000)
    context_lines = min(max(args.get("context_lines", 2), 0), 20)
    case_sensitive = bool(args.get("case_sensitive", False))
    include_hidden = bool(args.get("include_hidden", False))
    needle = query if case_sensitive else query.lower()
    matches = []
    truncated = False
    visited = 0
    scanned_bytes = 0

    for original in inputs:
        root = resolve_path(original, workspace_root)
        if os.path.isfile(root):
            candidates = [(root, os.path.basename(root), "file")]
        elif os.path.isdir(root):
            candidates = discovery_entries(root, include_hidden)
        else:
            raise ValueError("search path '{}' does not exist".format(original))

        for path, relative, kind in candidates:
            if visited == MAX_DISCOVERY_VISITS:
                truncated = True
                break
            visited += 1
            if kind != "file":
                continue
            if not path_matches(relative, pattern):
                continue
            try:
                size = os.path.getsize(path)
                if size > 2 * 1024 * 1024:
                    continue
                if scanned_bytes + size > MAX_SEARCH_BYTES:
                    truncated = True
                    break
                scanned_bytes += size
                with open(path, "r", encoding="utf-8") as handle:
                    lines = handle.read().splitlines()
            except (OSError, UnicodeError):
                continue
            for index, line in enumerate(lines):
                haystack = line if case_sensitive else line.lower()
                if needle not in haystack:
                    continue
                if len(matches) == limit:
                    truncated = True
                    break
                number = index + 1
                start = max(1, number - context_lines)
                end = min(len(lines), number + context_lines)
                display_path = original if os.path.isfile(root) else original.rstrip("/") + "/" + relative.replace(os.sep, "/")
                matches.append({
                    "path": display_path,
                    "line": number,
                    "context": [{"line": row, "text": lines[row - 1]} for row in range(start, end + 1)],
                })
            if truncated:
                break
        if truncated:
            break
    return json.dumps({"query": args["query"], "count": len(matches), "visited": visited, "scanned_bytes": scanned_bytes, "truncated": truncated, "matches": matches}, ensure_ascii=False, indent=2)

def unquote_frontmatter_value(value):
    trimmed = value.strip()
    if len(trimmed) >= 2 and (
        (trimmed.startswith('"') and trimmed.endswith('"'))
        or (trimmed.startswith("'") and trimmed.endswith("'"))
    ):
        return trimmed[1:-1]
    return trimmed

def parse_skill_frontmatter(default_name, content):
    name = default_name
    description = "No detailed description"
    if not content.startswith("---"):
        return (name, description)
    stripped = content[3:]
    end_idx = stripped.find("---")
    if end_idx < 0:
        return (name, description)
    lines = stripped[:end_idx].splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        if ":" not in line:
            index += 1
            continue
        raw_key, raw_value = line.split(":", 1)
        key = raw_key.strip()
        value = raw_value.strip()
        if key == "name":
            parsed = unquote_frontmatter_value(value)
            if parsed:
                name = parsed
        elif key == "description":
            if value in (">", "|-", "|", ">-"):
                literal = value.startswith("|")
                parts = []
                index += 1
                while index < len(lines):
                    continuation = lines[index]
                    if not continuation.strip():
                        index += 1
                        continue
                    if not continuation.startswith(" ") and not continuation.startswith("\t"):
                        index -= 1
                        break
                    parts.append(continuation.strip())
                    index += 1
                parsed = ("\n" if literal else " ").join(parts)
                if parsed:
                    description = parsed
            else:
                parsed = unquote_frontmatter_value(value)
                if parsed:
                    description = parsed
        index += 1
    return (name, description)

def list_skills_tool(args, target_id):
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ValueError("list_skills arguments must be a JSON object")
    if args:
        raise ValueError("unknown argument(s) for list_skills: {}".format(", ".join(sorted(args.keys()))))
    resolved_target_id = target_id or "managed-ssh"
    home = os.environ.get("HOME") or (os.environ.get("USERPROFILE") if os.name == "nt" else None)
    roots = []
    if home:
        roots.append(os.path.join(home, ".agents", "skills"))
        roots.append(os.path.join(home, ".morphz", "skills"))
    scanned_roots = []
    skills = []
    for skills_dir in roots:
        if not os.path.exists(skills_dir):
            scanned_roots.append({"path": skills_dir, "exists": False, "readable": False})
            continue
        try:
            names = sorted(os.listdir(skills_dir))
        except OSError as error:
            scanned_roots.append({
                "path": skills_dir,
                "exists": True,
                "readable": False,
                "error": str(error),
            })
            continue
        root_entry = {"path": skills_dir, "exists": True, "readable": True}
        for entry in names:
            entry_path = os.path.join(skills_dir, entry)
            if not os.path.isdir(entry_path):
                continue
            skill_md = os.path.join(entry_path, "SKILL.md")
            if not os.path.exists(skill_md):
                continue
            try:
                with open(skill_md, "r", encoding="utf-8") as handle:
                    content = handle.read()
            except (OSError, UnicodeError) as error:
                if "error" not in root_entry:
                    root_entry["error"] = "failed to read '{}': {}".format(skill_md, error)
                continue
            name, description = parse_skill_frontmatter(entry, content)
            skills.append({
                "name": name,
                "description": description,
                "path": skill_md,
                "target_id": resolved_target_id,
            })
        scanned_roots.append(root_entry)
    skills.sort(key=lambda item: (item["name"], item["path"]))
    has_root_error = any("error" in root for root in scanned_roots)
    if not roots:
        status = "home_unavailable"
        guidance = "HOME is not configured on Target '{}', so Skill directories cannot be located.".format(resolved_target_id)
    elif skills and has_root_error:
        status = "partial"
        guidance = "Some Skill directories on Target '{}' were unreadable, while {} Skill(s) were discovered. Use read with target='{}' on SKILL.md and keep execution on the same Target.".format(resolved_target_id, len(skills), resolved_target_id)
    elif skills:
        status = "ok"
        guidance = "Select the item most relevant to the current intent and use read with target='{}' on its SKILL.md path. Keep discovery, reading, and execution on Target '{}'. Do not preload every Skill.".format(resolved_target_id, resolved_target_id)
    elif has_root_error:
        status = "unreadable"
        guidance = "Skill directories on Target '{}' could not be scanned due to filesystem errors (see scanned_roots); this does not prove no Skills are installed.".format(resolved_target_id)
    else:
        status = "empty"
        guidance = "No Skills were found in scanned_roots on Target '{}'. Claim that a capability is missing only if the direct tools in this turn also cannot satisfy the intent.".format(resolved_target_id)
    return json.dumps({
        "status": status,
        "target_id": resolved_target_id,
        "scanned_roots": scanned_roots,
        "skills": skills,
        "guidance": guidance,
    }, ensure_ascii=False)

try:
    request = json.load(sys.stdin)
    operation = request["operation"]
    arguments = request["arguments"]
    workspace_root = request.get("workspace_root")
    if operation == "read":
        result = read_tool(arguments, workspace_root)
    elif operation == "write":
        result = write_tool(arguments, workspace_root)
    elif operation == "edit":
        result = edit_tool(arguments, workspace_root)
    elif operation == "search":
        result = search_tool(arguments, workspace_root)
    elif operation == "list_skills":
        result = list_skills_tool(arguments, request.get("target_id"))
    else:
        raise ValueError("unsupported Managed SSH core tool '{}'".format(operation))
    if isinstance(result, tuple):
        # One JSON header followed by binary source bytes on the same SSH
        # stream. Keep binary data out of tool text and diagnostics.
        descriptor, payload = result
        emit(True, output=descriptor)
        sys.stdout.flush()
        sys.stdout.buffer.write(payload)
    else:
        emit(True, output=result)
except Exception as error:
    emit(False, error="{}: {}".format(type(error).__name__, error))
"#;

pub(super) fn file_request(
    workspace_root: Option<&str>,
    target_id: Option<&str>,
    operation: &str,
    arguments: &str,
) -> Result<(Vec<u8>, Option<ReadRequest>), TargetExecutionError> {
    let read = (operation == "read")
        .then(|| ReadRequest::parse(arguments))
        .transpose()?;
    let image_source_limit = match read.as_ref().map(|r| r.view) {
        Some(ReadView::Metadata) => resource_read::IMAGE_HEADER_BUDGET,
        _ => resource_read::INPUT_BUDGET,
    };
    let arguments: serde_json::Value = serde_json::from_str(arguments)?;
    let request = serde_json::to_vec(&serde_json::json!({
        "operation": operation,
        "arguments": arguments,
        "workspace_root": workspace_root,
        "target_id": target_id,
        "image_source_limit": image_source_limit,
        "path_text": read.as_ref().is_some_and(ReadRequest::legacy),
        "text_bytes": resource_read::PAGE_BUDGET,
        "small_text_source_bytes": resource_read::SMALL_TEXT_SOURCE_BYTES,
        "image_signatures": read.as_ref().map(|_| resource_read::IMAGE_SIGNATURES),
    }))?;
    Ok((request, read))
}

pub(super) async fn execute_managed_ssh_file_tool(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    workspace_root: Option<&str>,
    target_id: Option<&str>,
    operation: &str,
    arguments: &str,
    max_model_input_attachment_bytes: Option<usize>,
) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
    let (request, read) = file_request(workspace_root, target_id, operation, arguments)?;
    let command = managed_ssh_file_tool_command();
    let output =
        run_managed_ssh_output_with_input(endpoint, authentication, &command, &request).await?;
    if !output.status.success() {
        return Err(format!(
            "Managed SSH tool '{}' failed: {}",
            operation,
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    decode_file_response(
        operation,
        read,
        target_id,
        max_model_input_attachment_bytes,
        output.stdout,
    )
    .await
}

#[derive(serde::Deserialize)]
struct FileResponse {
    ok: bool,
    output: Option<FileOutput>,
    error: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum FileOutput {
    Text(String),
    Selection {
        selected_text: String,
        sha256: String,
        source_bytes: usize,
    },
    TextSpan {
        text_span: String,
        revision: String,
        size_bytes: u64,
    },
    Image {
        revision: String,
        size_bytes: u64,
    },
}

pub(super) async fn decode_file_response(
    operation: &str,
    read: Option<ReadRequest>,
    target_id: Option<&str>,
    max_attachment: Option<usize>,
    stdout: Vec<u8>,
) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
    let header_len = stdout
        .iter()
        .position(|&b| b == b'\n')
        .unwrap_or(stdout.len());
    let response: FileResponse = serde_json::from_slice(&stdout[..header_len])
        .map_err(|e| format!("Managed SSH tool '{operation}' returned an invalid response: {e}"))?;
    if !response.ok {
        return Err(format!(
            "Managed SSH tool '{operation}' was rejected by the remote: {}",
            response.error.as_deref().unwrap_or("unknown error")
        )
        .into());
    }
    let start = (header_len + 1).min(stdout.len());
    let (revision, size, span) = match response.output {
        Some(FileOutput::Text(text)) if start == stdout.len() => {
            return Ok(ToolExecutionResult::text(text));
        }
        Some(FileOutput::Selection {
            selected_text,
            sha256,
            source_bytes,
        }) if operation == "read" && start == stdout.len() => {
            let request = read
                .filter(ReadRequest::legacy)
                .ok_or("Unexpected text selection")?;
            if source_bytes > resource_read::SMALL_TEXT_SOURCE_BYTES
                || sha256.len() != 64
                || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
                || request
                    .expected_sha256
                    .as_ref()
                    .is_some_and(|expected| expected != &sha256)
            {
                return Err("READ_VERSION_CHANGED: invalid remote file version".into());
            }
            return crate::tool::selected_text_result(
                &request.into(),
                &selected_text,
                source_bytes,
                &sha256,
            );
        }
        Some(FileOutput::TextSpan {
            text_span,
            revision,
            size_bytes,
        }) if operation == "read"
            && start == stdout.len()
            && text_span.len() <= resource_read::PAGE_BUDGET =>
        {
            (revision, size_bytes, Some(text_span))
        }
        Some(FileOutput::Image {
            revision,
            size_bytes,
        }) if operation == "read" => (revision, size_bytes, None),
        _ => return Err("Invalid Managed SSH response payload".into()),
    };
    let request = read.ok_or("Missing Managed SSH read request")?;
    let node = target_id.ok_or("Missing Managed SSH read target")?;
    let source = request.reference();
    let workspace = format!("workspace:{node}");
    if source.source != "file" && source.source != workspace {
        return Err("READ_FORBIDDEN: resource does not belong to this node".into());
    }
    if !revision
        .strip_prefix("ssh-file:")
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return Err("READ_INVALID: invalid Managed SSH file revision".into());
    }
    source.check_revision(&revision)?;
    let reference = ResourceRef::new(workspace, source.id).pinned(revision);
    if let Some(text) = span {
        if !matches!(request.view, ReadView::Text | ReadView::Auto) {
            return Err("READ_UNSUPPORTED_VIEW: unexpected remote text".into());
        }
        return resource_read::seekable_text_page(&reference, &request, &text, size);
    }
    let expected = match request.view {
        ReadView::Metadata => size.min(resource_read::IMAGE_HEADER_BUDGET as u64),
        ReadView::Auto | ReadView::Image | ReadView::Ocr => size,
        _ => return Err("READ_UNSUPPORTED_VIEW: unexpected image payload".into()),
    };
    if expected > resource_read::INPUT_BUDGET as u64 || (stdout.len() - start) as u64 != expected {
        return Err("READ_VERSION_CHANGED: invalid Managed SSH image length".into());
    }
    resource_read::run_blocking(move || {
        let name = reference.id.rsplit('/').next().unwrap_or("image");
        resource_read::image_read(
            &reference,
            name,
            &stdout[start..],
            size,
            &request,
            max_attachment.unwrap_or(usize::MAX),
        )
    })
    .await
}

pub(super) fn managed_ssh_file_tool_command() -> String {
    let script = shell_quote(MANAGED_SSH_FILE_TOOL_SCRIPT);
    format!(
        "if command -v python3 >/dev/null 2>&1; then exec python3 -c {script}; elif command -v python >/dev/null 2>&1; then exec python -c {script}; else echo 'Managed SSH Target requires Python 3 to execute core file tools' >&2; exit 127; fi"
    )
}

pub(super) async fn run_managed_ssh_output_with_input(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
    remote_command: &str,
    input: &[u8],
) -> Result<std::process::Output, TargetExecutionError> {
    let mut prepared = managed_ssh_command(endpoint, authentication, remote_command)?;
    prepared
        .command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = prepared.command.spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or("Failed to open Managed SSH stdin")?;
    stdin.write_all(input).await?;
    stdin.shutdown().await?;
    drop(stdin);
    // A remote peer cannot enlarge the native reader budget through a
    // misleading descriptor or a stream with no terminating newline.
    async fn bounded_output(
        pipe: impl tokio::io::AsyncRead + Unpin,
        limit: usize,
    ) -> std::io::Result<Vec<u8>> {
        let mut data = Vec::new();
        pipe.take(limit as u64 + 1).read_to_end(&mut data).await?;
        if data.len() > limit {
            return Err(std::io::Error::other(
                "Managed SSH response exceeded its budget",
            ));
        }
        Ok(data)
    }
    let stdout = child.stdout.take().ok_or("Missing Managed SSH stdout")?;
    let stderr = child.stderr.take().ok_or("Missing Managed SSH stderr")?;
    let (stdout, stderr, status) = tokio::try_join!(
        bounded_output(stdout, resource_read::INPUT_BUDGET + 64 * 1024),
        bounded_output(stderr, 64 * 1024),
        child.wait()
    )?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub(super) struct RemoteTransferStagingGuard {
    pub(super) endpoint: ManagedSshEndpoint,
    pub(super) authentication: ManagedSshAuthentication,
    pub(super) path: String,
    pub(super) armed: bool,
}

impl RemoteTransferStagingGuard {
    fn new(
        endpoint: ManagedSshEndpoint,
        authentication: ManagedSshAuthentication,
        path: String,
    ) -> Self {
        Self {
            endpoint,
            authentication,
            path,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for RemoteTransferStagingGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let endpoint = self.endpoint.clone();
        let authentication = self.authentication.clone();
        let command = format!("rm -f -- {}", shell_quote_remote_path(&self.path));
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = run_managed_ssh_output(&endpoint, &authentication, &command).await;
            });
        }
    }
}
