use super::managed_ssh_auth::{
    managed_ssh_endpoint_secret_aliases, validate_endpoint_ref, validate_managed_ssh_secret_alias,
    ManagedSshAuthMode, ManagedSshCredentialMaterial, ManagedSshEndpoint,
};
use super::managed_ssh_backend::managed_ssh_posix_remote_command;
use super::{
    TargetExecutionError, ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY, DEFAULT_EXECUTION_TARGET_ID,
    EDGE_EXECUTION_SCOPE_KEY, EXECUTION_ROUTE_REQUEST_KEY,
};
use crate::approval::{
    ApprovalAction, ApprovalScope, CapabilityDelta, CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY,
};
use crate::memory::{ExecutionJobRecord, ExecutionTargetKind, ExecutionTargetRecord};
use crate::tool::{Tool, ToolExecutionResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;

/// Cloud authority copied from the immutable parent Job into the Edge
/// command. It lets the Provider Node scope its own local Capability Lease to
/// the same logical work without trusting model-authored arguments.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeExecutionScope {
    pub principal_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
}

/// Immutable one-hop Route selected before an Execution Job becomes
/// claimable. A later Target heartbeat may update the registry, but it cannot
/// silently move an already-created physical action to another provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionRouteSnapshot {
    pub route_id: String,
    pub target_id: String,
    pub target_revision: u64,
    pub provider_node_id: Option<String>,
    pub backend_kind: ExecutionTargetKind,
    pub endpoint_ref: Option<String>,
    pub policy_digest: String,
}

/// Immutable dual-endpoint route carried by one Artifact Transfer
/// ExecutionJob. `ExecutionJob.target_id` remains the coordinator (currently
/// the destination); these two snapshots are the authoritative data route.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArtifactTransferRouteSnapshot {
    pub source: ExecutionRouteSnapshot,
    pub destination: ExecutionRouteSnapshot,
}

pub const EDGE_ARTIFACT_DATA_CHANNEL_KEY: &str = "_morphz_edge_artifact_channel";

/// Private instruction between Runtime and an authenticated Edge Worker.  It
/// is never accepted from the model-facing transfer arguments and never
/// contains a credential or an arbitrary server-side path.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EdgeArtifactDataDirection {
    RuntimeToEdge,
    EdgeToRuntime,
}

/// Representation carried by the private Runtime↔Edge byte channel. This is
/// deliberately distinct from the logical Artifact media type/digest in the
/// final Receipt: a directory travels as a canonical archive, while its
/// logical identity is still computed from the materialized tree.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EdgeArtifactPayloadKind {
    #[default]
    File,
    DirectoryArchive,
    /// Edge→Runtime cannot know the source kind until the target-local
    /// permission check and Tool execution have inspected it.
    Detect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeArtifactDataChannel {
    pub direction: EdgeArtifactDataDirection,
    #[serde(default)]
    pub payload_kind: EdgeArtifactPayloadKind,
    /// Digest of the exact bytes carried by this channel. For a directory
    /// this is the canonical archive digest, not the logical directory digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_size_bytes: Option<u64>,
}

pub fn attach_edge_artifact_data_channel(
    route: &mut serde_json::Value,
    channel: &EdgeArtifactDataChannel,
) -> Result<(), TargetExecutionError> {
    route
        .as_object_mut()
        .ok_or("Edge Artifact Route must be encoded as a JSON object")?
        .insert(
            EDGE_ARTIFACT_DATA_CHANNEL_KEY.to_string(),
            serde_json::to_value(channel)?,
        );
    Ok(())
}

pub fn edge_artifact_data_channel_from_route(
    route: &serde_json::Value,
) -> Result<Option<EdgeArtifactDataChannel>, TargetExecutionError> {
    route
        .get(EDGE_ARTIFACT_DATA_CHANNEL_KEY)
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

impl ExecutionRouteSnapshot {
    pub fn freeze(target: &ExecutionTargetRecord) -> Self {
        Self {
            route_id: format!("route:{}:r{}", target.id, target.revision),
            target_id: target.id.clone(),
            target_revision: target.revision,
            provider_node_id: target.provider_node_id.clone(),
            backend_kind: target.kind,
            endpoint_ref: target
                .metadata
                .get("endpoint_ref")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            policy_digest: target.policy_digest.clone(),
        }
    }
}

pub fn attach_route_snapshot(
    request: &mut serde_json::Value,
    route: &ExecutionRouteSnapshot,
) -> Result<(), TargetExecutionError> {
    let object = request
        .as_object_mut()
        .ok_or("Execution Job request must be a JSON object")?;
    object.insert(
        EXECUTION_ROUTE_REQUEST_KEY.to_string(),
        serde_json::to_value(route)?,
    );
    Ok(())
}

pub fn attach_artifact_transfer_routes(
    request: &mut serde_json::Value,
    routes: &ArtifactTransferRouteSnapshot,
) -> Result<(), TargetExecutionError> {
    let object = request
        .as_object_mut()
        .ok_or("Artifact Transfer Execution Job request must be a JSON object")?;
    object.insert(
        ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY.to_string(),
        serde_json::to_value(routes)?,
    );
    // The ordinary dispatcher and Edge protocol still need one coordinator
    // route. The destination owns atomic publication, so it is the natural
    // coordinator in v1.
    object.insert(
        EXECUTION_ROUTE_REQUEST_KEY.to_string(),
        serde_json::to_value(&routes.destination)?,
    );
    Ok(())
}

pub fn artifact_transfer_routes_from_job(
    job: &ExecutionJobRecord,
) -> Result<ArtifactTransferRouteSnapshot, TargetExecutionError> {
    let routes: ArtifactTransferRouteSnapshot = serde_json::from_value(
        job.request
            .get(ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY)
            .cloned()
            .ok_or("Artifact Transfer Execution Job is missing its frozen pair of Routes")?,
    )?;
    if routes.destination.target_id != job.target_id {
        return Err("Artifact Transfer coordinator and destination Route are inconsistent".into());
    }
    Ok(routes)
}

pub fn route_snapshot_from_job(
    job: &ExecutionJobRecord,
) -> Result<ExecutionRouteSnapshot, TargetExecutionError> {
    let route = job
        .request
        .get(EXECUTION_ROUTE_REQUEST_KEY)
        .ok_or("Execution Job is missing its frozen Execution Route")?;
    let route: ExecutionRouteSnapshot = serde_json::from_value(route.clone())?;
    if route.target_id != job.target_id {
        return Err("Execution Job target_id and frozen Route are inconsistent".into());
    }
    Ok(route)
}

pub fn edge_command_route_from_job(
    job: &ExecutionJobRecord,
) -> Result<serde_json::Value, TargetExecutionError> {
    let mut value = serde_json::to_value(route_snapshot_from_job(job)?)?;
    let principal_id = job
        .initiating_principal_id
        .clone()
        .ok_or("Remote Execution Job is missing its authoritative Principal")?;
    value
        .as_object_mut()
        .ok_or("Execution Route must be encoded as a JSON object")?
        .insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(EdgeExecutionScope {
                principal_id,
                agent_id: job.agent_id.clone(),
                context_id: job.context_id.clone(),
                session_id: job.session_id.clone(),
                thread_id: job.thread_id.clone(),
                objective_id: job
                    .request
                    .get(CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY)
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            })?,
        );
    Ok(value)
}

/// Encode an Artifact Transfer's dual immutable route together with the
/// authority scope that the Edge Node must independently enforce.  The scope
/// is intentionally outside `ArtifactTransferRouteSnapshot`: it is execution
/// authority, not part of the data route itself.
pub fn edge_artifact_transfer_route_from_job(
    job: &ExecutionJobRecord,
    routes: &ArtifactTransferRouteSnapshot,
) -> Result<serde_json::Value, TargetExecutionError> {
    let mut value = serde_json::to_value(routes)?;
    let principal_id = job
        .initiating_principal_id
        .clone()
        .ok_or("Remote Artifact Transfer Job is missing its authoritative Principal")?;
    value
        .as_object_mut()
        .ok_or("Artifact Transfer Route must be encoded as a JSON object")?
        .insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(EdgeExecutionScope {
                principal_id,
                agent_id: job.agent_id.clone(),
                context_id: job.context_id.clone(),
                session_id: job.session_id.clone(),
                thread_id: job.thread_id.clone(),
                objective_id: job
                    .request
                    .get(CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY)
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            })?,
        );
    Ok(value)
}

pub fn edge_execution_scope_from_route(
    route: &serde_json::Value,
) -> Result<EdgeExecutionScope, TargetExecutionError> {
    let value = route
        .get(EDGE_EXECUTION_SCOPE_KEY)
        .ok_or("Edge Command is missing its authoritative Execution Scope")?;
    Ok(serde_json::from_value(value.clone())?)
}

pub fn prepare_managed_ssh_exec_arguments(
    endpoint_ref: &str,
    endpoint: &ManagedSshEndpoint,
    target_id: &str,
    arguments: &str,
) -> Result<String, TargetExecutionError> {
    validate_endpoint_ref(endpoint_ref)?;
    endpoint.validate()?;
    if !endpoint.approved {
        return Err(format!(
            "Managed SSH endpoint '{endpoint_ref}' has not been explicitly approved"
        )
        .into());
    }
    if endpoint.auth_mode.uses_password() || endpoint.private_key_secret.is_some() {
        return Err("Managed SSH Secret authentication must be resolved and executed by the Runtime Secret Store".into());
    }
    let credentials = ManagedSshCredentialMaterial {
        askpass: None,
        identity: None,
        scrubbed_environment: Vec::new(),
    };
    build_managed_ssh_exec_arguments(endpoint_ref, endpoint, target_id, arguments, &credentials)
}

pub(super) fn build_managed_ssh_exec_arguments(
    endpoint_ref: &str,
    endpoint: &ManagedSshEndpoint,
    target_id: &str,
    arguments: &str,
    credentials: &ManagedSshCredentialMaterial,
) -> Result<String, TargetExecutionError> {
    let mut arguments: serde_json::Value = serde_json::from_str(arguments)?;
    let object = arguments
        .as_object_mut()
        .ok_or("Managed SSH exec arguments must be a JSON object")?;
    let remote_command = object
        .get("command")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .ok_or("Managed SSH exec is missing a non-empty command")?;
    let remote_command = match object.get("cwd").and_then(serde_json::Value::as_str) {
        Some(cwd) if !cwd.trim().is_empty() => {
            format!("cd -- {} && {remote_command}", shell_quote(cwd))
        }
        _ => remote_command.to_string(),
    };
    let mut ssh = vec!["ssh".to_string()];
    if endpoint.destination.is_none() {
        ssh.extend([
            "-F".to_string(),
            if cfg!(windows) { "NUL" } else { "/dev/null" }.to_string(),
        ]);
        if credentials.identity.is_none() {
            ssh.extend(["-o".to_string(), "IdentitiesOnly=no".to_string()]);
        }
    }
    credentials.append_identity_arguments(&mut ssh);
    append_managed_ssh_auth_options(
        &mut ssh,
        endpoint.auth_mode,
        endpoint.private_key_passphrase_secret.is_some(),
    );
    append_managed_ssh_transport_liveness_options(&mut ssh);
    ssh.extend(["-o".to_string(), "StrictHostKeyChecking=yes".to_string()]);
    let destination = match endpoint.destination.as_deref() {
        Some(host) => {
            if let Some(user) = endpoint.user.as_deref() {
                ssh.extend(["-l".to_string(), user.to_string()]);
            }
            ssh.extend(["-p".to_string(), endpoint.port.to_string()]);
            host.to_string()
        }
        None => {
            ssh.extend([
                "-o".to_string(),
                format!("UserKnownHostsFile={}", endpoint.known_hosts_file.display()),
                "-p".to_string(),
                endpoint.port.to_string(),
            ]);
            endpoint
                .user
                .as_deref()
                .map(|user| format!("{user}@{}", endpoint.host))
                .unwrap_or_else(|| endpoint.host.clone())
        }
    };
    ssh.extend([
        "--".to_string(),
        destination,
        managed_ssh_posix_remote_command(&remote_command),
    ]);
    let ssh = credentials.render_shell_command(ssh)?;
    let wait_ms = object
        .get("wait_ms")
        .cloned()
        .unwrap_or(serde_json::json!(10_000));
    let background = object
        .get("background")
        .cloned()
        .unwrap_or(serde_json::json!(false));
    let managed_wait_ms = if background.as_bool().unwrap_or(false) {
        serde_json::Value::Null
    } else {
        wait_ms
    };
    let keep_running = object
        .get("keep_running")
        .cloned()
        .unwrap_or(serde_json::json!(false));
    let read_paths = endpoint
        .destination
        .is_none()
        .then(|| endpoint.known_hosts_file.clone())
        .into_iter()
        .collect::<Vec<_>>();
    let secret_env = managed_ssh_endpoint_secret_aliases(endpoint);
    Ok(serde_json::to_string(&serde_json::json!({
        "command": ssh,
        "cwd": ".",
        "wait_ms": managed_wait_ms,
        "background": background,
        "keep_running": keep_running,
        "sandbox_permissions": "require_escalated",
        "requested_permissions": {
            "network": true,
            "read_paths": read_paths,
            "secret_env": secret_env
        },
        "justification": format!(
            "Runtime uses locally preauthorized Managed SSH endpoint '{}' to execute Target '{}'",
            endpoint_ref, target_id
        )
    }))?)
}

pub(super) fn append_managed_ssh_auth_options(
    arguments: &mut Vec<String>,
    mode: ManagedSshAuthMode,
    has_key_passphrase: bool,
) {
    match mode {
        ManagedSshAuthMode::KeyOnly if !has_key_passphrase => {
            arguments.extend(["-o".to_string(), "BatchMode=yes".to_string()]);
        }
        ManagedSshAuthMode::KeyOnly => arguments.extend([
            "-o".to_string(),
            "BatchMode=no".to_string(),
            "-o".to_string(),
            "PreferredAuthentications=publickey".to_string(),
        ]),
        ManagedSshAuthMode::PasswordOnly => arguments.extend([
            "-o".to_string(),
            "BatchMode=no".to_string(),
            "-o".to_string(),
            "PreferredAuthentications=password".to_string(),
            "-o".to_string(),
            "PubkeyAuthentication=no".to_string(),
            "-o".to_string(),
            "NumberOfPasswordPrompts=1".to_string(),
        ]),
        ManagedSshAuthMode::KeyThenPassword => arguments.extend([
            "-o".to_string(),
            "BatchMode=no".to_string(),
            "-o".to_string(),
            "PreferredAuthentications=publickey,password".to_string(),
            "-o".to_string(),
            "NumberOfPasswordPrompts=1".to_string(),
        ]),
    }
}

pub(super) fn append_managed_ssh_transport_liveness_options(arguments: &mut Vec<String>) {
    // Authentication mode must not decide whether the transport can occupy a
    // durable Execution Job forever. ConnectTimeout bounds connection setup,
    // while protocol keepalives detect a dead established
    // connection without imposing a wall-clock limit on a legitimate long
    // remote command.
    arguments.extend([
        "-o".to_string(),
        "ConnectTimeout=30".to_string(),
        "-o".to_string(),
        "ConnectionAttempts=1".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=15".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=2".to_string(),
    ]);
}

pub(crate) fn is_prepared_managed_ssh_exec_command(command: &str) -> bool {
    #[cfg(unix)]
    {
        command.starts_with("'ssh' ")
            || (command.starts_with("'env' ") && command.contains(" 'ssh' "))
    }
    #[cfg(windows)]
    {
        command.starts_with("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ")
    }
}

pub(super) fn tool_result_is_background(
    result: &Result<Box<ToolExecutionResult>, TargetExecutionError>,
) -> bool {
    result
        .as_ref()
        .ok()
        .and_then(|result| serde_json::from_str::<serde_json::Value>(&result.text).ok())
        .is_some_and(|value| {
            value.get("execution").and_then(serde_json::Value::as_str) == Some("background")
        })
}

pub(super) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Quotes a path for a remote POSIX shell while preserving the conventional
/// current-user home shorthand. Artifact transfer commands do not run through
/// an interactive shell, so quoting the whole `~/...` value would otherwise
/// turn `~` into a literal directory name.
pub(super) fn shell_quote_remote_path(value: &str) -> String {
    if value == "~" {
        return "\"$HOME\"".to_string();
    }
    if let Some(relative) = value.strip_prefix("~/") {
        if relative.is_empty() {
            "\"$HOME\"".to_string()
        } else {
            format!("\"$HOME\"/{}", shell_quote(relative))
        }
    } else {
        shell_quote(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetInvocation {
    pub target_id: String,
    pub explicit_target: bool,
    /// Tool arguments after removing the Runtime-owned `target` routing field.
    pub tool_arguments: String,
}

/// Extracts the model-visible routing field without leaking it into individual
/// tool argument structs. This lets every physical tool share one protocol and
/// keeps logical tools completely unaware of Execution Targets.
pub fn split_target_argument(arguments: &str) -> Result<TargetInvocation, TargetExecutionError> {
    let mut value: serde_json::Value = serde_json::from_str(arguments)?;
    let object = value
        .as_object_mut()
        .ok_or("Physical-tool arguments must be a JSON object")?;
    let (target_id, explicit_target) = match object.remove("target") {
        None | Some(serde_json::Value::Null) => (DEFAULT_EXECUTION_TARGET_ID.to_string(), false),
        Some(serde_json::Value::String(value)) if !value.trim().is_empty() => (value, true),
        Some(_) => return Err("Physical-tool target must be a non-empty string".into()),
    };
    Ok(TargetInvocation {
        target_id,
        explicit_target,
        tool_arguments: serde_json::to_string(&value)?,
    })
}

fn concise_remote_justification(
    target: &ExecutionTargetRecord,
    tool_name: &str,
    object: &serde_json::Map<String, serde_json::Value>,
    path: Option<&std::path::Path>,
    execution_location: &str,
) -> String {
    if let Some(justification) = object
        .get("justification")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return justification.to_string();
    }
    let detail = match tool_name {
        "exec" => object
            .get("command")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|cmd| {
                let single_line = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
                let mut chars = single_line.chars();
                let preview: String = chars.by_ref().take(120).collect();
                if chars.next().is_some() {
                    format!(" command `{preview}...`")
                } else {
                    format!(" command `{preview}`")
                }
            })
            .unwrap_or_default(),
        _ => path
            .map(|p| format!(" on '{}'", p.display()))
            .unwrap_or_default(),
    };
    format!(
        "{execution_location} '{tool_name}'{detail} on Execution Target '{}' ({}) requires approval",
        target.id, target.name
    )
}

/// Cloud-side preflight boundary for Edge Node targets.
///
/// Ordinary path/command/network rules mirror local execution and are evaluated
/// authoritatively on the Edge Node against its live PermissionProfile (e.g.
/// `WorkspaceWrite` on a user machine vs `--full-access` inside an isolated
/// Cloud Sandbox). Only `secret_env` materialization is pre-checked on the
/// Cloud control plane before dispatching the command, using the command's
/// actual `Shell` action and the agent's `justification`.
pub fn edge_node_preflight_approval_requirement(
    target: &ExecutionTargetRecord,
    tool_name: &str,
    arguments: &str,
) -> Result<Option<crate::permission::ApprovalRequirement>, TargetExecutionError> {
    let browser_node = crate::browser_edge::is_browser_edge(&target.id);
    let mobile_node = crate::mobile_sandbox::is_mobile_edge_target(&target.id);
    if (browser_node || mobile_node) && matches!(tool_name, "read" | "write" | "edit" | "search") {
        let value: serde_json::Value = serde_json::from_str(arguments)?;
        let path = match (tool_name, value.get("path")) {
            ("read", None) => value["ref"]["id"].as_str(),
            (_, path) => path.and_then(serde_json::Value::as_str),
        };
        let allowed_root = (tool_name == "search" && path.is_none())
            || (matches!(tool_name, "read" | "search") && matches!(path, Some("." | "/workspace")));
        if allowed_root || path.is_some_and(crate::mobile_sandbox::mobile_workspace_file) {
            return Ok(None);
        }
        return Err(if mobile_node {
            "Mobile sandbox file operations are limited to /workspace/".into()
        } else {
            "Browser file operations are limited to the current Browser Workspace".into()
        });
    }
    if tool_name == "exec" {
        if let Some(need) = crate::tool::edge_exec_secret_requirement(
            arguments,
            std::path::Path::new(target.workspace_root.as_deref().unwrap_or(".")),
        )? {
            return Ok(Some(need));
        }
    }
    if target.metadata["node_owned_tool_approval"].as_bool() != Some(true) {
        // A newly upgraded control plane cannot assume an older paired
        // worker enforces the Node-owned approval contract.
        return remote_target_approval_requirement(target, tool_name, arguments).map(Some);
    }
    Ok(None)
}

/// Cloud-side authorization boundary for a non-local Target. It deliberately
/// does not canonicalize paths against the cloud host: paths belong to the
/// Target Workspace and are validated again by the Provider Node's real
/// PermissionProfile and native sandbox.
pub fn remote_target_approval_requirement(
    target: &ExecutionTargetRecord,
    tool_name: &str,
    arguments: &str,
) -> Result<crate::permission::ApprovalRequirement, TargetExecutionError> {
    let value: serde_json::Value = serde_json::from_str(arguments)?;
    let object = value
        .as_object()
        .ok_or("Remote physical-tool arguments must be a JSON object")?;
    let requested_scope = object
        .get("approval_scope")
        .cloned()
        .map(serde_json::from_value::<ApprovalScope>)
        .transpose()?
        .unwrap_or_default();
    let referenced_path = if tool_name == "read" {
        object.get("ref").and_then(|reference| {
            let source = reference.get("source")?.as_str()?;
            (source == "file" || source.starts_with("workspace:"))
                .then(|| reference.get("id")?.as_str())
                .flatten()
        })
    } else {
        None
    };
    let path = object
        .get("path")
        .or_else(|| object.get("cwd"))
        .and_then(serde_json::Value::as_str)
        .or(referenced_path)
        .filter(|value| !value.trim().is_empty())
        .map(std::path::PathBuf::from);
    let mut requested = CapabilityDelta::default();
    match tool_name {
        "read" | "search" | "list_skills" | "git_status" | "git_diff" | "git_log"
        | "diagnostics" => {
            if let Some(path) = path.clone() {
                requested.read_roots.push(path);
            }
            if tool_name == "search" {
                for path in json_string_array(object.get("paths")) {
                    let path = std::path::PathBuf::from(path);
                    if !requested.read_roots.contains(&path) {
                        requested.read_roots.push(path);
                    }
                }
            }
        }
        "write" | "edit" => {
            if let Some(path) = path.clone() {
                requested.write_roots.push(path);
            }
            if let Some(ops) = object
                .get("operations")
                .filter(|_| tool_name == "edit")
                .and_then(serde_json::Value::as_array)
            {
                for op in ops {
                    for key in ["path", "from", "to"] {
                        if let Some(raw) = op.get(key).and_then(serde_json::Value::as_str) {
                            let trimmed = raw.trim();
                            if !trimmed.is_empty() {
                                let buf = std::path::PathBuf::from(trimmed);
                                if !requested.write_roots.contains(&buf) {
                                    requested.write_roots.push(buf);
                                }
                            }
                        }
                    }
                }
            }
        }
        "dev_server" => {
            let action = object
                .get("action")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if matches!(action, "start" | "restart") {
                if let Some(cwd_path) = path.clone() {
                    requested.write_roots.push(cwd_path);
                }
            }
        }
        "exec" => {
            if let Some(permissions) = object
                .get("requested_permissions")
                .and_then(serde_json::Value::as_object)
            {
                requested.network = permissions
                    .get("network")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                requested.read_roots = json_string_array(permissions.get("read_paths"))
                    .into_iter()
                    .map(std::path::PathBuf::from)
                    .collect();
                requested.write_roots = json_string_array(permissions.get("write_paths"))
                    .into_iter()
                    .map(std::path::PathBuf::from)
                    .collect();
                requested.secret_env = json_string_array(permissions.get("secret_env"));
            }
        }
        _ => {}
    }
    if target.kind == ExecutionTargetKind::ManagedSsh {
        requested.network = true;
        if target.provider_node_id.is_none() {
            // Runtime Managed SSH credentials are Target-owned bindings. Do
            // not let model-authored exec arguments select unrelated local
            // secrets for a remote command.
            requested.secret_env.clear();
            requested.secret_env = managed_ssh_target_secret_aliases(target)?;
        }
    }
    let execution_location =
        if target.kind == ExecutionTargetKind::ManagedSsh && target.provider_node_id.is_none() {
            "Runtime"
        } else {
            "Provider Node"
        };
    let justification = concise_remote_justification(
        target,
        tool_name,
        object,
        path.as_deref(),
        execution_location,
    );
    Ok(crate::permission::ApprovalRequirement {
        action: ApprovalAction::ToolOperation {
            tool: tool_name.to_string(),
            operation: "execute_on_remote_target".to_string(),
            target: path,
        },
        requested,
        justification,
        requested_scope,
    })
}

pub fn remote_artifact_transfer_approval_requirement(
    source: &ExecutionTargetRecord,
    destination: &ExecutionTargetRecord,
    request: &crate::artifact::ArtifactTransferRequest,
) -> Result<Option<crate::permission::ApprovalRequirement>, TargetExecutionError> {
    let mut requested = CapabilityDelta::default();
    if source.kind != ExecutionTargetKind::InProcessLocal {
        requested
            .read_roots
            .push(PathBuf::from(&request.source.path));
        extend_transfer_transport_capability(source, &mut requested)?;
    }
    if destination.kind != ExecutionTargetKind::InProcessLocal {
        requested
            .write_roots
            .push(PathBuf::from(&request.destination.path));
        extend_transfer_transport_capability(destination, &mut requested)?;
    }
    if requested.is_empty() {
        return Ok(None);
    }
    Ok(Some(crate::permission::ApprovalRequirement {
        action: ApprovalAction::ToolOperation {
            tool: crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            operation: "transfer".to_string(),
            target: None,
        },
        requested,
        justification: format!(
            "Artifact Transfer will read '{}' from Target '{}' and write '{}' to Target '{}'; source and destination remain subject to each Target's local PermissionProfile",
            request.source.path,
            source.id,
            request.destination.path,
            destination.id,
        ),
        requested_scope: ApprovalScope::Once,
    }))
}

pub(super) fn extend_transfer_transport_capability(
    target: &ExecutionTargetRecord,
    requested: &mut CapabilityDelta,
) -> Result<(), TargetExecutionError> {
    if target.kind == ExecutionTargetKind::ManagedSsh {
        requested.network = true;
        if target.provider_node_id.is_none() {
            for alias in managed_ssh_target_secret_aliases(target)? {
                if !requested.secret_env.contains(&alias) {
                    requested.secret_env.push(alias);
                }
            }
        }
    }
    Ok(())
}

pub(super) fn managed_ssh_target_auth_mode(
    target: &ExecutionTargetRecord,
) -> Result<ManagedSshAuthMode, TargetExecutionError> {
    match target.metadata.get("auth_mode") {
        None | Some(serde_json::Value::Null) => Ok(ManagedSshAuthMode::KeyOnly),
        Some(value) => Ok(serde_json::from_value(value.clone()).map_err(|_| {
            format!(
                "Runtime Managed SSH Target '{}' has an invalid auth_mode",
                target.id
            )
        })?),
    }
}

pub(super) fn managed_ssh_target_secret_aliases(
    target: &ExecutionTargetRecord,
) -> Result<Vec<String>, TargetExecutionError> {
    let mode = managed_ssh_target_auth_mode(target)?;
    let mut aliases = Vec::new();
    if mode.uses_keys() {
        if let Some(alias) = target
            .metadata
            .get("private_key_secret")
            .and_then(serde_json::Value::as_str)
        {
            validate_managed_ssh_secret_alias("private_key_secret", alias)?;
            aliases.push(alias.to_string());
            if let Some(passphrase_alias) = target
                .metadata
                .get("private_key_passphrase_secret")
                .and_then(serde_json::Value::as_str)
            {
                validate_managed_ssh_secret_alias(
                    "private_key_passphrase_secret",
                    passphrase_alias,
                )?;
                aliases.push(passphrase_alias.to_string());
            }
        } else if std::env::var_os("SSH_AUTH_SOCK").is_some_and(|value| !value.is_empty()) {
            aliases.push("SSH_AUTH_SOCK".to_string());
        }
    }
    if mode.uses_password() {
        let alias = target
            .metadata
            .get("password_secret")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                format!(
                    "Runtime Managed SSH Target '{}' is missing its password Secret binding",
                    target.id
                )
            })?;
        validate_managed_ssh_secret_alias("password_secret", alias)?;
        aliases.push(alias.to_string());
    }
    Ok(aliases)
}

pub(super) fn json_string_array(value: Option<&serde_json::Value>) -> Vec<String> {
    value
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_string)
        .collect()
}

#[async_trait::async_trait]
pub trait ExecutionTargetBackend: Send + Sync {
    fn kind(&self) -> ExecutionTargetKind;

    async fn execute(
        &self,
        context: &TargetExecutionContext,
        tool: Arc<dyn Tool>,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, TargetExecutionError>;
}

/// Route-pair transport selected by Runtime for cross-Target Artifact
/// movement. It is separate from the model Tool registry: callers cannot name
/// one of these implementations or supply credentials.
#[async_trait::async_trait]
pub trait ArtifactTransferExecutionBackend: Send + Sync {
    fn name(&self) -> &'static str;

    fn supports(
        &self,
        source: &ExecutionRouteSnapshot,
        destination: &ExecutionRouteSnapshot,
    ) -> bool;

    async fn execute_transfer(
        &self,
        job: &ExecutionJobRecord,
        routes: &ArtifactTransferRouteSnapshot,
        request: &crate::artifact::ArtifactTransferRequest,
    ) -> Result<crate::artifact::ArtifactTransferReceipt, TargetExecutionError>;
}

#[derive(Debug, Clone)]
pub struct TargetExecutionContext {
    pub target: ExecutionTargetRecord,
    pub job: ExecutionJobRecord,
}

/// Existing single-process tool implementation exposed through the same
/// backend contract future Edge/SSH/managed workers use.
pub struct InProcessLocalBackend;

#[async_trait::async_trait]
impl ExecutionTargetBackend for InProcessLocalBackend {
    fn kind(&self) -> ExecutionTargetKind {
        ExecutionTargetKind::InProcessLocal
    }

    async fn execute(
        &self,
        context: &TargetExecutionContext,
        tool: Arc<dyn Tool>,
        arguments: &str,
    ) -> Result<Box<ToolExecutionResult>, TargetExecutionError> {
        if context.target.id != DEFAULT_EXECUTION_TARGET_ID {
            return Err(format!(
                "InProcessLocal Backend can execute only '{}' and cannot implicitly proxy '{}'",
                DEFAULT_EXECUTION_TARGET_ID, context.target.id
            )
            .into());
        }
        crate::tool::CURRENT_EXECUTION_TARGET_ID
            .scope(
                Some(context.target.id.clone()),
                tool.execute_result(arguments),
            )
            .await
    }
}
