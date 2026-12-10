//! Shared application boundary for the full `morphz edge` command and the
//! standalone `morphz-edge` execution-node binary.
//!
//! This module owns only the user-side Execution Target lifecycle. Server-side
//! administration such as issuing pairing codes, listing all Nodes, or
//! revoking a remote Node remains part of the full Morphz control plane.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom, Write};

use crate::config::{AppConfig, StorageBackend};
use crate::edge_node::{
    generate_device_identity, EdgeCredentialCheck, EdgeGatewayClient, EdgeLocalCapabilityLease,
    EdgeLocalCapabilityLeaseStore, EdgeNodeCredentials, EdgeNodeError, EdgeNodeWorker,
    EdgeWorkerConfig,
};
use crate::llm::{Client, Message, Response, ToolDefinition};
use crate::memory::{
    ExecutionNodeRecord, ExecutionTargetKind, ExecutionTargetRegistration, ExecutionTargetStatus,
};
use crate::runtime::{MorphzRuntime, RuntimeIdentity};
use crate::sdk::PairExecutionNodeCommand;

#[derive(Debug, Clone)]
pub struct PairEdgeNodeOptions {
    pub server_url: String,
    pub pairing_code: String,
    pub node_id: Option<String>,
    pub node_name: String,
    pub credential_path: PathBuf,
    pub force: bool,
}

#[derive(Debug, Clone)]
pub struct PairedEdgeNode {
    pub node: ExecutionNodeRecord,
    pub credential_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct BootstrapEdgeNodeOptions {
    pub server_url: String,
    pub pairing_code: String,
    pub node_name: String,
    pub target_name: Option<String>,
    pub workspace: PathBuf,
    pub workers: usize,
    pub full_access: bool,
    pub lock_workspace: bool,
    pub auto_update: bool,
    pub re_pair: bool,
    pub credential_path: PathBuf,
    pub receipt_path: PathBuf,
}

fn default_auto_update_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeBootstrapReceipt {
    pub schema_version: u32,
    pub client_version: String,
    pub installed_at: chrono::DateTime<Utc>,
    pub node_id: String,
    pub server_url: String,
    #[serde(default)]
    pub target_name: Option<String>,
    pub workspace: PathBuf,
    pub workers: usize,
    pub full_access: bool,
    #[serde(default)]
    pub lock_workspace: bool,
    #[serde(default = "default_auto_update_true")]
    pub auto_update: bool,
    pub credential_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerifyEdgeCredentialsResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migrated_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EdgeNodeStatus {
    pub node_id: String,
    pub server_url: String,
    pub credential_path: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct RunEdgeNodeOptions {
    pub credential_path: PathBuf,
    pub target_id: Option<String>,
    pub target_name: Option<String>,
    pub workers: Option<usize>,
    pub lock_workspace: bool,
    pub disable_auto_update: bool,
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeNodeLockInfo {
    pub schema_version: u32,
    pub pid: u32,
    pub owner: String,
    pub node_id: String,
    pub target_id: String,
    pub server_url: String,
    pub workspace_root: String,
    pub credential_path: String,
    pub started_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeNodeLockStatus {
    pub paired: bool,
    pub node_id: Option<String>,
    pub server_url: Option<String>,
    pub running: bool,
    pub holder: Option<EdgeNodeLockInfo>,
}

pub fn edge_node_lock_path(node_id: &str) -> Result<PathBuf, EdgeNodeError> {
    edge_node_lock_path_in_dir(node_id, &standalone_edge_state_dir()?)
}

fn edge_node_lock_path_in_dir(node_id: &str, state_dir: &Path) -> Result<PathBuf, EdgeNodeError> {
    let digest = format!("{:x}", Sha256::digest(node_id.as_bytes()));
    Ok(state_dir.join(format!("runtime-{digest}.lock")))
}

struct EdgeNodeRunLock {
    release_tx: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl EdgeNodeRunLock {
    fn acquire(info: EdgeNodeLockInfo) -> Result<Self, EdgeNodeError> {
        let state_dir = standalone_edge_state_dir()?;
        Self::acquire_in_dir(info, &state_dir)
    }

    fn acquire_in_dir(info: EdgeNodeLockInfo, state_dir: &Path) -> Result<Self, EdgeNodeError> {
        std::fs::create_dir_all(state_dir)?;
        let lock_path = edge_node_lock_path_in_dir(&info.node_id, state_dir)?;
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let lock_path_clone = lock_path.clone();
        let thread = std::thread::Builder::new()
            .name("morphz-edge-lock".to_string())
            .spawn(move || {
                let mut options = std::fs::OpenOptions::new();
                options.read(true).write(true).create(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let file = match options.open(&lock_path_clone) {
                    Ok(file) => file,
                    Err(error) => {
                        let _ = ready_tx.send(Err(format!(
                            "cannot open Edge runtime lock '{}': {error}",
                            lock_path_clone.display()
                        )));
                        return;
                    }
                };
                let mut lock = fd_lock::RwLock::new(file);
                match lock.try_write() {
                    Ok(mut guard) => {
                        let payload = match serde_json::to_vec_pretty(&info) {
                            Ok(bytes) => bytes,
                            Err(error) => {
                                let _ = ready_tx.send(Err(error.to_string()));
                                return;
                            }
                        };
                        let write_res = (|| -> std::io::Result<()> {
                            guard.set_len(0)?;
                            guard.seek(SeekFrom::Start(0))?;
                            guard.write_all(&payload)?;
                            guard.flush()
                        })();
                        if let Err(error) = write_res {
                            let _ = ready_tx.send(Err(format!(
                                "cannot write Edge runtime lock '{}': {error}",
                                lock_path_clone.display()
                            )));
                            return;
                        }
                        let _ = ready_tx.send(Ok(()));
                        let _ = release_rx.recv();
                        drop(guard);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        let holder = read_lock_info(&lock_path_clone);
                        let detail = match holder {
                            Some(holder) => format!(
                                "Edge Node '{}' is already running (owner={}, pid={}, workspace='{}')",
                                info.node_id, holder.owner, holder.pid, holder.workspace_root
                            ),
                            None => format!(
                                "Edge Node '{}' is already running (lock '{}')",
                                info.node_id,
                                lock_path_clone.display()
                            ),
                        };
                        let _ = ready_tx.send(Err(detail));
                    }
                    Err(error) => {
                        let _ = ready_tx.send(Err(format!(
                            "cannot lock Edge runtime '{}': {error}",
                            lock_path_clone.display()
                        )));
                    }
                };
            })?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                release_tx: Some(release_tx),
                thread: Some(thread),
            }),
            Ok(Err(message)) => {
                let _ = thread.join();
                Err(message.into())
            }
            Err(_) => {
                let _ = thread.join();
                Err("Edge runtime lock thread exited unexpectedly".into())
            }
        }
    }
}

impl Drop for EdgeNodeRunLock {
    fn drop(&mut self) {
        self.release_tx.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn read_lock_info(lock_path: &Path) -> Option<EdgeNodeLockInfo> {
    let mut file = std::fs::File::open(lock_path).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    serde_json::from_slice::<EdgeNodeLockInfo>(&bytes).ok()
}

pub fn inspect_edge_node_lock(credential_path: &Path) -> Result<EdgeNodeLockStatus, EdgeNodeError> {
    let state_dir = standalone_edge_state_dir()?;
    inspect_edge_node_lock_in_dir(credential_path, &state_dir)
}

fn inspect_edge_node_lock_in_dir(
    credential_path: &Path,
    state_dir: &Path,
) -> Result<EdgeNodeLockStatus, EdgeNodeError> {
    if !credential_path.exists() {
        return Ok(EdgeNodeLockStatus {
            paired: false,
            node_id: None,
            server_url: None,
            running: false,
            holder: None,
        });
    }
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    let lock_path = edge_node_lock_path_in_dir(&credentials.node_id, state_dir)?;
    if !lock_path.exists() {
        return Ok(EdgeNodeLockStatus {
            paired: true,
            node_id: Some(credentials.node_id),
            server_url: Some(credentials.server_url),
            running: false,
            holder: None,
        });
    }
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(EdgeNodeLockStatus {
                paired: true,
                node_id: Some(credentials.node_id),
                server_url: Some(credentials.server_url),
                running: false,
                holder: None,
            });
        }
        Err(error) => return Err(error.into()),
    };
    let mut lock = fd_lock::RwLock::new(file);
    let result = match lock.try_write() {
        Ok(guard) => {
            drop(guard);
            Ok(EdgeNodeLockStatus {
                paired: true,
                node_id: Some(credentials.node_id),
                server_url: Some(credentials.server_url),
                running: false,
                holder: None,
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(EdgeNodeLockStatus {
            paired: true,
            node_id: Some(credentials.node_id),
            server_url: Some(credentials.server_url),
            running: true,
            holder: read_lock_info(&lock_path),
        }),
        Err(error) => Err(error.into()),
    };
    result
}

pub struct RunningEdgeNode {
    pub node_id: String,
    pub target_id: String,
    pub worker_count: usize,
    _run_lock: EdgeNodeRunLock,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    workers: tokio::task::JoinSet<Result<(), EdgeNodeError>>,
    updater_task: Option<tokio::task::JoinHandle<()>>,
    pending_exec_restart: Arc<std::sync::Mutex<Option<PathBuf>>>,
}

impl RunningEdgeNode {
    pub fn take_pending_exec_restart(&self) -> Option<PathBuf> {
        self.pending_exec_restart
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
    }

    pub async fn wait_until_stopped(&mut self) -> Result<(), EdgeNodeError> {
        while let Some(result) = self.workers.join_next().await {
            match result {
                Ok(Ok(())) => continue,
                Ok(Err(error)) => {
                    let _ = self.shutdown_tx.send(true);
                    if let Some(handle) = self.updater_task.take() {
                        handle.abort();
                        let _ = handle.await;
                    }
                    while self.workers.join_next().await.is_some() {}
                    return Err(error);
                }
                Err(join_err) => {
                    let _ = self.shutdown_tx.send(true);
                    if let Some(handle) = self.updater_task.take() {
                        handle.abort();
                        let _ = handle.await;
                    }
                    while self.workers.join_next().await.is_some() {}
                    return Err(join_err.into());
                }
            }
        }
        if let Some(handle) = self.updater_task.take() {
            if self
                .pending_exec_restart
                .lock()
                .ok()
                .is_none_or(|guard| guard.is_none())
            {
                handle.abort();
            }
            let _ = handle.await;
        }
        Ok(())
    }

    pub async fn shutdown(mut self) -> Result<(), EdgeNodeError> {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.updater_task.take() {
            handle.abort();
            let _ = handle.await;
        }
        while let Some(result) = self.workers.join_next().await {
            result??;
        }
        Ok(())
    }
}

impl Drop for RunningEdgeNode {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        self.workers.abort_all();
    }
}

pub fn default_edge_node_name() -> String {
    for env_key in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(env_key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.trim_end_matches(".local").to_string();
            }
        }
    }
    if let Ok(output) = std::process::Command::new("hostname").arg("-s").output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !text.is_empty() {
                return text;
            }
        }
    }
    if let Ok(text) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return trimmed
                .split('.')
                .next()
                .unwrap_or(trimmed)
                .trim()
                .to_string();
        }
    }
    "Morphz Edge Node".to_string()
}

pub async fn pair_edge_node(
    runtime: &MorphzRuntime,
    options: PairEdgeNodeOptions,
) -> Result<PairedEdgeNode, EdgeNodeError> {
    if options.credential_path.exists() && !options.force {
        return Err(format!(
            "this computer already has an Edge identity at '{}'; pass --force to replace it or remove it explicitly before pairing a different Agent",
            options.credential_path.display()
        )
        .into());
    }
    let identity = generate_device_identity()?;
    let gateway = EdgeGatewayClient::new(&options.server_url)?;
    let paired = gateway
        .pair(PairExecutionNodeCommand {
            code: options.pairing_code,
            node_id: options.node_id,
            name: options.node_name,
            device_key_fingerprint: identity.fingerprint.clone(),
            device_public_key: identity.public_key.clone(),
            protocol_version: 1,
            platform: Some(edge_platform()),
            capabilities: runtime.physical_tool_names(),
            metadata: edge_advertisement_metadata(),
        })
        .await?;
    EdgeNodeCredentials {
        server_url: options.server_url.trim().trim_end_matches('/').to_string(),
        node_id: paired.node.id.clone(),
        device_key_fingerprint: identity.fingerprint,
        device_public_key: identity.public_key,
        device_private_key_pkcs8: identity.private_key_pkcs8,
    }
    .save(&options.credential_path)?;
    Ok(PairedEdgeNode {
        node: paired.node,
        credential_path: options.credential_path,
    })
}

pub async fn bootstrap_edge_node(
    runtime: &MorphzRuntime,
    options: BootstrapEdgeNodeOptions,
) -> Result<EdgeBootstrapReceipt, EdgeNodeError> {
    if !options.re_pair {
        if options.credential_path.exists() {
            return Err(format!(
                "this computer already has an Edge identity at '{}'; revoke or remove it explicitly before pairing a different Agent",
                options.credential_path.display()
            )
            .into());
        }
        if options.receipt_path.exists() {
            return Err(format!(
                "this computer already has an Edge bootstrap receipt at '{}'; the one-time bootstrap will not overwrite it",
                options.receipt_path.display()
            )
            .into());
        }
    }
    let workspace = std::fs::canonicalize(&options.workspace).map_err(|error| {
        format!(
            "Edge workspace '{}' is not accessible: {error}",
            options.workspace.display()
        )
    })?;
    if !workspace.is_dir() {
        return Err(format!(
            "Edge workspace '{}' is not a directory",
            workspace.display()
        )
        .into());
    }
    let _guard = EdgeBootstrapGuard::acquire(&options.receipt_path)?;
    let server_url = options.server_url.trim().trim_end_matches('/').to_string();
    let target_name = options
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| options.node_name.clone());
    let paired = pair_edge_node(
        runtime,
        PairEdgeNodeOptions {
            server_url: server_url.clone(),
            pairing_code: options.pairing_code,
            node_id: None,
            node_name: options.node_name,
            credential_path: options.credential_path.clone(),
            force: options.re_pair,
        },
    )
    .await?;
    let receipt = EdgeBootstrapReceipt {
        schema_version: 1,
        client_version: crate::build_info::VERSION.to_string(),
        installed_at: Utc::now(),
        node_id: paired.node.id,
        server_url,
        target_name: Some(target_name),
        workspace,
        workers: options.workers.max(1),
        full_access: options.full_access,
        lock_workspace: options.lock_workspace,
        auto_update: options.auto_update,
        credential_path: options.credential_path,
    };
    save_edge_bootstrap_receipt(&options.receipt_path, &receipt)?;
    Ok(receipt)
}

pub fn init_edge_bootstrap_receipt(
    credential_path: &Path,
    receipt_path: &Path,
    workspace: &Path,
    target_name: Option<String>,
    workers: usize,
    full_access: bool,
    lock_workspace: bool,
    auto_update: bool,
) -> Result<EdgeBootstrapReceipt, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    let canonical_workspace = std::fs::canonicalize(workspace).map_err(|error| {
        format!(
            "Edge workspace '{}' is not accessible: {error}",
            workspace.display()
        )
    })?;
    if !canonical_workspace.is_dir() {
        return Err(format!(
            "Edge workspace '{}' is not a directory",
            canonical_workspace.display()
        )
        .into());
    }
    let target_name = target_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(default_edge_node_name);
    let receipt = EdgeBootstrapReceipt {
        schema_version: 1,
        client_version: crate::build_info::VERSION.to_string(),
        installed_at: Utc::now(),
        node_id: credentials.node_id,
        server_url: credentials.server_url,
        target_name: Some(target_name),
        workspace: canonical_workspace,
        workers: workers.max(1),
        full_access,
        lock_workspace,
        auto_update,
        credential_path: credential_path.to_path_buf(),
    };
    save_edge_bootstrap_receipt(receipt_path, &receipt)?;
    Ok(receipt)
}

fn normalize_edge_server_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

fn migrate_legacy_cloud_server_url(raw: &str) -> Option<String> {
    let normalized = normalize_edge_server_url(raw);
    for prefix in ["https://cloud.morphz.ai", "http://cloud.morphz.ai"] {
        if normalized == prefix {
            return Some("https://morphz.cloud".to_string());
        }
        if let Some(rest) = normalized.strip_prefix(prefix) {
            if rest.starts_with('/') {
                return Some(format!("https://morphz.cloud{rest}"));
            }
        }
    }
    None
}

pub async fn verify_edge_credentials(
    credential_path: &Path,
    expected_server_url: Option<&str>,
    migrate_url: bool,
) -> Result<VerifyEdgeCredentialsResult, EdgeNodeError> {
    if !credential_path.exists() {
        return Ok(VerifyEdgeCredentialsResult {
            status: "missing".to_string(),
            node_id: None,
            server_url: None,
            migrated_from: None,
            detail: Some(format!(
                "Edge credential file not found at '{}'",
                credential_path.display()
            )),
        });
    }
    let mut credentials = EdgeNodeCredentials::load(credential_path)?;
    let mut migrated_from: Option<String> = None;
    let normalized_current = normalize_edge_server_url(&credentials.server_url);
    if normalized_current != credentials.server_url {
        credentials.server_url = normalized_current.clone();
    }
    if migrate_url {
        if let Some(migrated) = migrate_legacy_cloud_server_url(&credentials.server_url) {
            let allow_migration = expected_server_url
                .map(normalize_edge_server_url)
                .is_none_or(|expected| expected == migrated);
            if allow_migration {
                migrated_from = Some(credentials.server_url.clone());
                credentials.server_url = migrated;
                credentials.save(credential_path)?;
            }
        }
    }
    if let Some(expected) = expected_server_url
        .map(normalize_edge_server_url)
        .filter(|value| !value.is_empty())
    {
        if expected != credentials.server_url {
            return Ok(VerifyEdgeCredentialsResult {
                status: "server_mismatch".to_string(),
                node_id: Some(credentials.node_id),
                server_url: Some(credentials.server_url),
                migrated_from,
                detail: Some(format!("Credential belongs to another server ({expected})")),
            });
        }
    }

    let gateway = EdgeGatewayClient::new(&credentials.server_url)?;
    let (status, detail) = match gateway.verify_credentials(&credentials).await {
        EdgeCredentialCheck::Valid => ("valid".to_string(), None),
        EdgeCredentialCheck::Sleeping(detail) => ("sleeping".to_string(), Some(detail)),
        EdgeCredentialCheck::Revoked(detail) => ("revoked".to_string(), Some(detail)),
        EdgeCredentialCheck::NetworkError(detail) => ("network_error".to_string(), Some(detail)),
    };
    Ok(VerifyEdgeCredentialsResult {
        status,
        node_id: Some(credentials.node_id),
        server_url: Some(credentials.server_url),
        migrated_from,
        detail,
    })
}

pub fn default_edge_bootstrap_receipt_path() -> Result<PathBuf, EdgeNodeError> {
    Ok(standalone_edge_state_dir()?.join("bootstrap-receipt.json"))
}

pub fn load_edge_bootstrap_receipt(path: &Path) -> Result<EdgeBootstrapReceipt, EdgeNodeError> {
    let receipt = serde_json::from_slice::<EdgeBootstrapReceipt>(&std::fs::read(path)?)?;
    if receipt.schema_version != 1 || receipt.workers == 0 {
        return Err(format!(
            "unsupported or invalid Edge bootstrap receipt '{}'",
            path.display()
        )
        .into());
    }
    Ok(receipt)
}

fn save_edge_bootstrap_receipt(
    path: &Path,
    receipt: &EdgeBootstrapReceipt,
) -> Result<(), EdgeNodeError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, serde_json::to_vec_pretty(receipt)?)?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

struct EdgeBootstrapGuard(PathBuf);

impl EdgeBootstrapGuard {
    fn acquire(receipt_path: &Path) -> Result<Self, EdgeNodeError> {
        let lock_path = receipt_path.with_extension("bootstrap.lock");
        if let Some(parent) = lock_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
            .map_err(|error| {
                format!(
                    "another Edge bootstrap is active (lock '{}'): {error}",
                    lock_path.display()
                )
            })?;
        use std::io::Write;
        writeln!(file, "{}", std::process::id())?;
        Ok(Self(lock_path))
    }
}

impl Drop for EdgeBootstrapGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn edge_node_status(credential_path: &Path) -> Result<EdgeNodeStatus, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    Ok(EdgeNodeStatus {
        node_id: credentials.node_id,
        server_url: credentials.server_url,
        credential_path: credential_path.to_path_buf(),
    })
}

pub async fn rotate_edge_node_key(
    runtime: &MorphzRuntime,
    credential_path: &Path,
) -> Result<EdgeNodeStatus, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    let gateway = EdgeGatewayClient::new(&credentials.server_url)?;
    let node = gateway
        .heartbeat_node(
            &credentials,
            &crate::edge_node::EdgeNodeAdvertisement {
                platform: Some(edge_platform()),
                capabilities: runtime.physical_tool_names(),
                metadata: edge_advertisement_metadata(),
                targets: Vec::new(),
            },
        )
        .await?;
    let identity = generate_device_identity()?;
    let replacement = EdgeNodeCredentials {
        server_url: credentials.server_url.clone(),
        node_id: credentials.node_id.clone(),
        device_key_fingerprint: identity.fingerprint.clone(),
        device_public_key: identity.public_key.clone(),
        device_private_key_pkcs8: identity.private_key_pkcs8.clone(),
    };
    let pending_path = credential_path.with_extension("json.rotate-pending");
    replacement.save(&pending_path)?;
    if let Err(error) = gateway
        .rotate_device_key(&credentials, node.revision, &identity)
        .await
    {
        let _ = std::fs::remove_file(&pending_path);
        return Err(error);
    }
    std::fs::rename(&pending_path, credential_path).map_err(|error| {
        format!(
            "server key rotation succeeded, but replacing local credentials '{}' with '{}' failed: {error}",
            pending_path.display(),
            credential_path.display()
        )
    })?;
    Ok(EdgeNodeStatus {
        node_id: credentials.node_id,
        server_url: credentials.server_url,
        credential_path: credential_path.to_path_buf(),
    })
}

pub fn list_edge_local_leases(
    credential_path: &Path,
) -> Result<Vec<EdgeLocalCapabilityLease>, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    Ok(EdgeLocalCapabilityLeaseStore::for_node(&credentials.node_id).list())
}

pub fn revoke_edge_local_lease(
    credential_path: &Path,
    lease_id: &str,
) -> Result<bool, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(credential_path)?;
    EdgeLocalCapabilityLeaseStore::for_node(&credentials.node_id).revoke(lease_id)
}

pub async fn start_edge_node(
    runtime: MorphzRuntime,
    app_config: &AppConfig,
    options: RunEdgeNodeOptions,
) -> Result<RunningEdgeNode, EdgeNodeError> {
    let credentials = EdgeNodeCredentials::load(&options.credential_path)?;
    let target_id = options
        .target_id
        .unwrap_or_else(|| format!("target-{}-workspace", credentials.node_id));
    let target_name = options
        .target_name
        .unwrap_or_else(|| "Edge Workspace".to_string());
    let owner = options
        .owner
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("cli")
        .to_string();
    let run_lock = EdgeNodeRunLock::acquire(EdgeNodeLockInfo {
        schema_version: 1,
        pid: std::process::id(),
        owner,
        node_id: credentials.node_id.clone(),
        target_id: target_id.clone(),
        server_url: credentials.server_url.clone(),
        workspace_root: app_config.permissions.workspace_root.clone(),
        credential_path: options.credential_path.to_string_lossy().into_owned(),
        started_at: Utc::now(),
    })?;
    let worker_count = options
        .workers
        .unwrap_or(app_config.edge_execution.max_in_flight_per_node)
        .clamp(1, app_config.edge_execution.max_in_flight_per_node.max(1));
    let capabilities = runtime.physical_tool_names();
    let target = ExecutionTargetRegistration {
        id: target_id.clone(),
        owner_principal_id: None,
        provider_node_id: Some(credentials.node_id.clone()),
        kind: ExecutionTargetKind::EdgeNode,
        name: target_name,
        status: ExecutionTargetStatus::Online,
        platform: Some(edge_platform()),
        workspace_root: Some(app_config.permissions.workspace_root.clone()),
        capabilities: capabilities.clone(),
        metadata: serde_json::json!({
            "backend": "edge_node",
            "protocol_version": 1,
            "workspace_identity": target_id,
        }),
        policy_digest: runtime.execution_policy_digest(),
        last_seen_at: Some(Utc::now()),
    };
    let gateway = EdgeGatewayClient::new(&credentials.server_url)?;
    let advertisement = crate::edge_node::EdgeNodeAdvertisement {
        platform: target.platform.clone(),
        capabilities,
        metadata: edge_advertisement_metadata(),
        targets: vec![target],
    };
    let activity = Arc::new(crate::edge_node::EdgeNodeActivity::default());
    let (release_hint_tx, release_hint_rx) =
        tokio::sync::watch::channel::<Option<String>>(None);
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut workers = tokio::task::JoinSet::new();
    for index in 0..worker_count {
        let worker = EdgeNodeWorker::new(
            gateway.clone(),
            credentials.clone(),
            advertisement.clone(),
            runtime.clone(),
            EdgeWorkerConfig {
                worker_id: format!("{}-{}-{index}", credentials.node_id, std::process::id()),
                lease_seconds: app_config.edge_execution.default_command_lease.as_secs(),
                lock_workspace: options.lock_workspace,
                ..Default::default()
            },
        )
        .with_activity(Arc::clone(&activity))
        .with_release_hint_sender(release_hint_tx.clone());
        workers.spawn(worker.run_until_shutdown(shutdown_rx.clone()));
    }
    let pending_exec_restart = Arc::new(std::sync::Mutex::new(None));
    let updater_task = spawn_auto_update_task(
        credentials.server_url.clone(),
        !options.disable_auto_update,
        runtime,
        activity,
        release_hint_rx,
        shutdown_tx.clone(),
        shutdown_rx,
        Arc::clone(&pending_exec_restart),
    );
    Ok(RunningEdgeNode {
        node_id: credentials.node_id,
        target_id,
        worker_count,
        _run_lock: run_lock,
        shutdown_tx,
        workers,
        updater_task,
        pending_exec_restart,
    })
}

#[allow(clippy::too_many_arguments)]
fn spawn_auto_update_task(
    server_url: String,
    auto_update_enabled: bool,
    runtime: MorphzRuntime,
    activity: Arc<crate::edge_node::EdgeNodeActivity>,
    mut release_hint_rx: tokio::sync::watch::Receiver<Option<String>>,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
    pending_exec_restart: Arc<std::sync::Mutex<Option<PathBuf>>>,
) -> Option<tokio::task::JoinHandle<()>> {
    let exe = match std::env::current_exe() {
        Ok(path) => std::fs::canonicalize(&path).unwrap_or(path),
        Err(_) => return None,
    };
    let eligibility = crate::edge_update::check_auto_update_eligibility(&exe, auto_update_enabled);
    if eligibility != crate::edge_update::AutoUpdateEligibility::Eligible {
        tracing::debug!(
            ?eligibility,
            executable = %exe.display(),
            event_code = "edge.auto_update.skipped_startup",
            "Automatic self-update disabled for this Edge process"
        );
        return None;
    }
    let Some(target) = crate::edge_update::current_edge_release_target() else {
        return None;
    };
    let Ok(release_base_url) = crate::edge_update::release_base_url_from_server_url(&server_url) else {
        return None;
    };
    let Ok(current_sha) = crate::edge_update::compute_file_sha256(&exe) else {
        return None;
    };
    let Ok(state_dir) = standalone_edge_state_dir() else {
        return None;
    };
    let Ok(http) = crate::edge_update::build_edge_update_http_client() else {
        return None;
    };

    Some(tokio::spawn(async move {
        let mut failures: std::collections::HashMap<String, (u32, tokio::time::Instant)> =
            std::collections::HashMap::new();
        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            let maybe_hint = release_hint_rx.borrow().clone();
            let Some(hint_sha) = maybe_hint else {
                tokio::select! {
                    changed = release_hint_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                }
                continue;
            };
            if hint_sha == current_sha {
                tokio::select! {
                    changed = release_hint_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                }
                continue;
            }

            if crate::edge_update::recent_auto_update_blocked(
                &state_dir,
                &hint_sha,
                Utc::now().timestamp(),
            ) {
                tracing::warn!(
                    target_sha = %hint_sha,
                    event_code = "edge.auto_update.crash_loop_guard",
                    "Skipping auto-update to avoid rapid repeat restart for the same release"
                );
                tokio::select! {
                    changed = release_hint_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                }
                continue;
            }

            if let Some((_, retry_after)) = failures.get(&hint_sha) {
                let now = tokio::time::Instant::now();
                if now < *retry_after {
                    tokio::select! {
                        _ = tokio::time::sleep_until(*retry_after) => {}
                        changed = release_hint_rx.changed() => {
                            if changed.is_err() {
                                return;
                            }
                            continue;
                        }
                        changed = shutdown_rx.changed() => {
                            if changed.is_err() || *shutdown_rx.borrow() {
                                return;
                            }
                        }
                    }
                }
            }

            let confirmed_sha = match crate::edge_update::fetch_remote_release_sha256(
                &http,
                &release_base_url,
                target,
            )
            .await
            {
                Ok(sha) => sha,
                Err(error) => {
                    let count = failures.get(&hint_sha).map_or(1, |(c, _)| c.saturating_add(1));
                    let wait = crate::edge_update::auto_update_backoff_duration(count);
                    failures.insert(hint_sha, (count, tokio::time::Instant::now() + wait));
                    tracing::warn!(%error, event_code = "edge.auto_update.sha_fetch_failed", "Failed to verify latest morphz-edge SHA-256");
                    continue;
                }
            };
            if confirmed_sha == current_sha {
                tokio::select! {
                    changed = release_hint_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                }
                continue;
            }

            if confirmed_sha != hint_sha {
                if let Some((_, retry_after)) = failures.get(&confirmed_sha) {
                    let now = tokio::time::Instant::now();
                    if now < *retry_after {
                        tokio::select! {
                            _ = tokio::time::sleep_until(*retry_after) => {}
                            changed = release_hint_rx.changed() => {
                                if changed.is_err() {
                                    return;
                                }
                                continue;
                            }
                            changed = shutdown_rx.changed() => {
                                if changed.is_err() || *shutdown_rx.borrow() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }

            let mut staged = match crate::edge_update::download_and_stage_edge_binary(
                &http,
                &release_base_url,
                target,
                &exe,
                &confirmed_sha,
                true,
            )
            .await
            {
                Ok(staged) => staged,
                Err(error) => {
                    let count = failures
                        .get(&confirmed_sha)
                        .or_else(|| failures.get(&hint_sha))
                        .map_or(1, |(c, _)| c.saturating_add(1));
                    let retry_after = tokio::time::Instant::now()
                        + crate::edge_update::auto_update_backoff_duration(count);
                    failures.insert(confirmed_sha.clone(), (count, retry_after));
                    if hint_sha != confirmed_sha {
                        failures.insert(hint_sha.clone(), (count, retry_after));
                    }
                    tracing::warn!(%error, event_code = "edge.auto_update.stage_failed", "Failed to download/verify morphz-edge update");
                    continue;
                }
            };

            activity.start_draining();
            if !activity.wait_until_idle(&runtime, &mut shutdown_rx).await {
                return;
            }

            match crate::edge_update::install_staged_edge_binary(&mut staged, &state_dir, &current_sha)
            {
                Ok(()) => {
                    tracing::info!(
                        from_sha = %current_sha,
                        to_sha = %confirmed_sha,
                        event_code = "edge.auto_update.installed",
                        "Installed verified morphz-edge update; restarting seamlessly in-place"
                    );
                    if let Ok(mut guard) = pending_exec_restart.lock() {
                        *guard = Some(exe);
                    }
                    let _ = shutdown_tx.send(true);
                    return;
                }
                Err(error) => {
                    activity.stop_draining();
                    let count = failures
                        .get(&confirmed_sha)
                        .or_else(|| failures.get(&hint_sha))
                        .map_or(1, |(c, _)| c.saturating_add(1));
                    let retry_after = tokio::time::Instant::now()
                        + crate::edge_update::auto_update_backoff_duration(count);
                    failures.insert(confirmed_sha.clone(), (count, retry_after));
                    if hint_sha != confirmed_sha {
                        failures.insert(hint_sha.clone(), (count, retry_after));
                    }
                    tracing::warn!(%error, event_code = "edge.auto_update.install_failed", "Failed to install staged morphz-edge update");
                }
            }
        }
    }))
}

/// Construct the standalone Node's local execution host without inheriting
/// model Providers, cloud storage, Dashboard, or Context configuration.
pub async fn build_standalone_edge_runtime(
    source: &AppConfig,
    protected_paths: impl IntoIterator<Item = PathBuf>,
) -> Result<(MorphzRuntime, AppConfig), EdgeNodeError> {
    let state_dir = standalone_edge_state_dir()?;
    std::fs::create_dir_all(&state_dir)?;
    let mut config = standalone_edge_config(source, &state_dir, protected_paths);
    let artifact_dir = PathBuf::from(&config.background_task.artifact_dir);
    std::fs::create_dir_all(&artifact_dir)?;
    let artifact_dir_text = artifact_dir.to_string_lossy().into_owned();
    if !config.permissions.read_roots.contains(&artifact_dir_text) {
        config.permissions.read_roots.push(artifact_dir_text);
    }
    let runtime = MorphzRuntime::builder(config.clone(), Arc::new(EdgeOfflineClient))
        .identity(RuntimeIdentity {
            agent_id: "morphz-edge".to_string(),
            context_id: "morphz-edge-local".to_string(),
            principal_id: "morphz-edge-local".to_string(),
        })
        .database_path(config.storage.sqlite.path.clone())
        .approval_provider(Arc::new(EdgeFailFastApprovalProvider))
        .build()
        .await?;
    Ok((runtime, config))
}

pub fn standalone_edge_artifact_dir(state_dir: &Path) -> PathBuf {
    let dir_name = state_dir
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(|name| format!("{name}-artifacts"))
        .unwrap_or_else(|| "morphz-edge-artifacts".to_string());
    match state_dir
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        Some(parent) => parent.join(&dir_name),
        None => std::env::temp_dir().join(&dir_name),
    }
}

pub fn standalone_edge_config(
    source: &AppConfig,
    state_dir: &Path,
    protected_paths: impl IntoIterator<Item = PathBuf>,
) -> AppConfig {
    let mut config = AppConfig::default();
    config.storage.backend = StorageBackend::Sqlite;
    config.storage.sqlite.path = state_dir.join("runtime.db").to_string_lossy().into_owned();
    config.permissions = source.permissions.clone();
    config.permissions.auto_review_model = None;
    if config.permissions.reviewer == crate::permission::ReviewerKind::AutoReview {
        config.permissions.reviewer = crate::permission::ReviewerKind::User;
    }
    if config.permissions.mode == crate::permission::PermissionMode::AutoReview {
        config.permissions.mode = crate::permission::PermissionMode::RequestApproval;
    }
    config.background_task = source.background_task.clone();
    config.background_task.artifact_dir = standalone_edge_artifact_dir(state_dir)
        .to_string_lossy()
        .into_owned();
    config.edge_execution = source.edge_execution.clone();
    config.managed_ssh = source.managed_ssh.clone();
    for path in protected_paths
        .into_iter()
        .chain(std::env::current_exe().ok())
        .chain(Some(state_dir.to_path_buf()))
    {
        let protected = path.to_string_lossy().into_owned();
        if !config.permissions.protected_paths.contains(&protected) {
            config.permissions.protected_paths.push(protected);
        }
    }
    config
}

pub fn standalone_edge_state_dir() -> Result<PathBuf, EdgeNodeError> {
    if let Some(path) = std::env::var_os("MORPHZ_EDGE_STATE_DIR").filter(|value| !value.is_empty())
    {
        return Ok(PathBuf::from(path));
    }
    Ok(crate::config::morphz_home_dir()
        .ok_or("cannot determine Morphz user configuration directory")?
        .join("edge"))
}

fn edge_platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

fn edge_advertisement_metadata() -> serde_json::Value {
    let client_binary = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "morphz-edge".to_string());
    serde_json::json!({
        "client_version": crate::build_info::VERSION,
        "client_binary": client_binary,
        "transport": "outbound_http_long_poll"
    })
}

pub(crate) struct EdgeFailFastApprovalProvider;

#[async_trait::async_trait]
impl crate::approval::ApprovalProvider for EdgeFailFastApprovalProvider {
    async fn review(
        &self,
        _request: &crate::approval::ApprovalRequest,
    ) -> Result<crate::approval::ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
        Err(
            "morphz-edge is headless; permission review must be escalated to the control plane"
                .into(),
        )
    }
}

pub(crate) struct EdgeOfflineClient;

#[async_trait::async_trait]
impl Client for EdgeOfflineClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        Err("morphz-edge is an execution-only binary and cannot evaluate models".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};
    use tokio::sync::Mutex;

    async fn accept_pairing(
        axum::extract::State(codes): axum::extract::State<Arc<Mutex<Vec<String>>>>,
        Json(command): Json<PairExecutionNodeCommand>,
    ) -> Json<crate::sdk::PairedExecutionNode> {
        codes.lock().await.push(command.code);
        let now = Utc::now();
        Json(crate::sdk::PairedExecutionNode {
            node: ExecutionNodeRecord {
                id: "node-bootstrap-test".to_string(),
                revision: 1,
                owner_principal_id: "principal-bootstrap-test".to_string(),
                name: command.name,
                status: crate::memory::ExecutionNodeStatus::Online,
                device_key_fingerprint: command.device_key_fingerprint,
                device_public_key: command.device_public_key,
                protocol_version: command.protocol_version,
                platform: command.platform,
                capabilities: command.capabilities,
                metadata: command.metadata,
                created_at: now,
                updated_at: now,
                last_seen_at: Some(now),
            },
        })
    }

    #[test]
    fn standalone_config_keeps_execution_policy_but_drops_control_plane_state() {
        let directory = tempfile::tempdir().unwrap();
        let mut source = AppConfig::default();
        source
            .provider_instances
            .insert("provider".to_string(), Default::default());
        source.auth_accounts.insert(
            "account".to_string(),
            crate::config::AuthAccountConfig::default(),
        );
        source.model_routes.insert(
            "model".to_string(),
            crate::config::ModelRouteConfig::default(),
        );
        source.permissions.workspace_root = directory.path().to_string_lossy().into_owned();
        source.edge_execution.max_in_flight_per_node = 3;
        let protected = directory.path().join("morphz.toml");

        let config = standalone_edge_config(&source, directory.path(), [protected.clone()]);

        assert_eq!(config.storage.backend, StorageBackend::Sqlite);
        assert_eq!(
            config.storage.sqlite.path,
            directory.path().join("runtime.db").to_string_lossy()
        );
        assert!(config.provider_instances.is_empty());
        assert!(config.auth_accounts.is_empty());
        assert!(config.model_routes.is_empty());
        assert_eq!(
            config.permissions.workspace_root,
            source.permissions.workspace_root
        );
        assert_eq!(config.edge_execution.max_in_flight_per_node, 3);
        assert!(config
            .permissions
            .protected_paths
            .contains(&protected.to_string_lossy().into_owned()));
        assert!(config
            .permissions
            .protected_paths
            .contains(&directory.path().to_string_lossy().into_owned()));
        let expected_artifact_dir = standalone_edge_artifact_dir(directory.path());
        assert_eq!(
            PathBuf::from(&config.background_task.artifact_dir),
            expected_artifact_dir
        );
        assert!(
            !expected_artifact_dir.starts_with(directory.path()),
            "Edge exec archive directory must stay outside protected state_dir: {}",
            expected_artifact_dir.display()
        );
    }

    #[test]
    fn bootstrap_receipt_round_trips_without_a_pairing_code() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bootstrap-receipt.json");
        let receipt = EdgeBootstrapReceipt {
            schema_version: 1,
            client_version: "0.1.0".to_string(),
            installed_at: Utc::now(),
            node_id: "node-a".to_string(),
            server_url: "https://edge.example".to_string(),
            target_name: Some("node-a".to_string()),
            workspace: directory.path().to_path_buf(),
            workers: 4,
            full_access: false,
            lock_workspace: false,
            auto_update: true,
            credential_path: directory.path().join("credentials.json"),
        };

        save_edge_bootstrap_receipt(&path, &receipt).unwrap();
        let bytes = std::fs::read_to_string(&path).unwrap();
        assert!(!bytes.contains("pair_"));
        assert_eq!(load_edge_bootstrap_receipt(&path).unwrap(), receipt);
    }

    #[tokio::test]
    async fn bootstrap_pairs_once_and_persists_only_long_lived_device_state() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let codes = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/api/edge/pair", post(accept_pairing))
            .with_state(codes.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let config = AppConfig::default();
        let runtime = MorphzRuntime::builder(config, Arc::new(EdgeOfflineClient))
            .database_path(directory.path().join("runtime.db").to_string_lossy())
            .build()
            .await
            .unwrap();
        let credential_path = directory.path().join("credentials.json");
        let receipt_path = directory.path().join("bootstrap-receipt.json");
        let receipt = bootstrap_edge_node(
            &runtime,
            BootstrapEdgeNodeOptions {
                server_url: format!("http://{address}/"),
                pairing_code: "pair_one_time_secret".to_string(),
                node_name: "Bootstrap test node".to_string(),
                target_name: Some("Bootstrap test target".to_string()),
                workspace: workspace.clone(),
                workers: 3,
                full_access: false,
                lock_workspace: false,
                auto_update: true,
                re_pair: false,
                credential_path: credential_path.clone(),
                receipt_path: receipt_path.clone(),
            },
        )
        .await
        .unwrap();

        assert_eq!(receipt.node_id, "node-bootstrap-test");
        assert_eq!(receipt.workspace, std::fs::canonicalize(workspace).unwrap());
        assert_eq!(receipt.server_url, format!("http://{address}"));
        assert_eq!(codes.lock().await.as_slice(), ["pair_one_time_secret"]);
        assert!(credential_path.exists());
        let persisted = std::fs::read_to_string(receipt_path).unwrap();
        assert!(!persisted.contains("pair_one_time_secret"));

        let replay = bootstrap_edge_node(
            &runtime,
            BootstrapEdgeNodeOptions {
                server_url: format!("http://{address}"),
                pairing_code: "pair_replay_must_not_be_sent".to_string(),
                node_name: "Replay".to_string(),
                target_name: None,
                workspace: receipt.workspace,
                workers: 1,
                full_access: false,
                lock_workspace: false,
                auto_update: true,
                re_pair: false,
                credential_path,
                receipt_path: directory.path().join("bootstrap-receipt.json"),
            },
        )
        .await
        .unwrap_err();
        assert!(replay.to_string().contains("already has an Edge identity"));
        assert_eq!(codes.lock().await.len(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn standalone_edge_runtime_normalizes_auto_review_and_fails_fast() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let mut config = AppConfig::default();
        config.permissions.mode = crate::permission::PermissionMode::AutoReview;
        config.permissions.workspace_root = workspace.to_string_lossy().into_owned();
        let state_dir = directory.path().join("edge-state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let edge_config =
            standalone_edge_config(&config, &state_dir, std::iter::empty::<PathBuf>());

        let runtime = MorphzRuntime::builder(edge_config.clone(), Arc::new(EdgeOfflineClient))
            .database_path(edge_config.storage.sqlite.path.clone())
            .approval_provider(Arc::new(EdgeFailFastApprovalProvider))
            .build()
            .await
            .unwrap();
        let profile = &runtime.config().permissions;
        assert_eq!(
            profile.mode,
            crate::permission::PermissionMode::RequestApproval
        );
        assert_eq!(profile.reviewer, crate::permission::ReviewerKind::User);

        let request = crate::approval::ApprovalRequest {
            approval_id: "edge-auto-review-test".to_string(),
            context_id: "ctx-1".to_string(),
            session_id: "sess-1".to_string(),
            attempt_id: "attempt-1".to_string(),
            thread_id: "thread-1".to_string(),
            root_turn_id: "turn-1".to_string(),
            trigger_event_id: "evt-1".to_string(),
            trigger_sequence: 1,
            model_alias: None,
            action: crate::approval::ApprovalAction::Shell {
                command: "ls".to_string(),
                cwd: workspace,
            },
            requested: crate::approval::CapabilityDelta::default(),
            justification: "test fail-fast".to_string(),
            lease_offer: None,
        };
        let err = runtime
            .review_edge_tool_permission(&request)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("control plane"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn edge_run_lock_prevents_concurrent_same_node_and_inspects_holder() {
        let directory = tempfile::tempdir().unwrap();
        let state_dir = directory.path().join("edge-state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let credential_path = state_dir.join("credentials.json");

        let unpaired = inspect_edge_node_lock_in_dir(&credential_path, &state_dir).unwrap();
        assert!(!unpaired.paired);
        assert!(!unpaired.running);
        assert!(unpaired.holder.is_none());

        EdgeNodeCredentials {
            server_url: "https://cloud.morphz.ai/edge".to_string(),
            node_id: "node-lock-test".to_string(),
            device_key_fingerprint: "fp".to_string(),
            device_public_key: "pub".to_string(),
            device_private_key_pkcs8: "priv".to_string(),
        }
        .save(&credential_path)
        .unwrap();

        let idle = inspect_edge_node_lock_in_dir(&credential_path, &state_dir).unwrap();
        assert!(idle.paired);
        assert!(!idle.running);
        assert_eq!(idle.node_id.as_deref(), Some("node-lock-test"));

        let info = EdgeNodeLockInfo {
            schema_version: 1,
            pid: std::process::id(),
            owner: "cli".to_string(),
            node_id: "node-lock-test".to_string(),
            target_id: "target-node-lock-test-workspace".to_string(),
            server_url: "https://cloud.morphz.ai/edge".to_string(),
            workspace_root: "/tmp/workspace".to_string(),
            credential_path: credential_path.to_string_lossy().into_owned(),
            started_at: Utc::now(),
        };
        let lock = EdgeNodeRunLock::acquire_in_dir(info.clone(), &state_dir).unwrap();

        let busy = inspect_edge_node_lock_in_dir(&credential_path, &state_dir).unwrap();
        assert!(busy.running);
        assert_eq!(busy.holder.as_ref().map(|h| h.owner.as_str()), Some("cli"));
        assert_eq!(
            busy.holder.as_ref().map(|h| h.pid),
            Some(std::process::id())
        );

        let dup_err = EdgeNodeRunLock::acquire_in_dir(
            EdgeNodeLockInfo {
                owner: "desktop".to_string(),
                ..info
            },
            &state_dir,
        )
        .err()
        .expect("second lock for same node must fail");
        let msg = dup_err.to_string();
        assert!(msg.contains("already running"), "unexpected msg: {msg}");
        assert!(msg.contains("owner=cli"), "unexpected msg: {msg}");

        drop(lock);
        let released = inspect_edge_node_lock_in_dir(&credential_path, &state_dir).unwrap();
        assert!(released.paired);
        assert!(!released.running);
        assert!(released.holder.is_none());
    }

    #[tokio::test]
    async fn verify_edge_credentials_handles_missing_mismatch_migration_and_remote_states() {
        let directory = tempfile::tempdir().unwrap();
        let cred_path = directory.path().join("credentials.json");

        let missing = verify_edge_credentials(&cred_path, None, true).await.unwrap();
        assert_eq!(missing.status, "missing");

        let identity = generate_device_identity().unwrap();
        let legacy_creds = EdgeNodeCredentials {
            server_url: "https://cloud.morphz.ai/edge".to_string(),
            node_id: "node-migrate-test".to_string(),
            device_key_fingerprint: identity.fingerprint.clone(),
            device_public_key: identity.public_key.clone(),
            device_private_key_pkcs8: identity.private_key_pkcs8.clone(),
        };
        legacy_creds.save(&cred_path).unwrap();

        let mismatch = verify_edge_credentials(&cred_path, Some("https://other.example/edge"), true)
            .await
            .unwrap();
        assert_eq!(mismatch.status, "server_mismatch");

        let mode = Arc::new(Mutex::new("valid".to_string()));
        let app = Router::new()
            .route(
                "/api/edge/nodes/:id/challenge",
                post({
                    let mode = mode.clone();
                    move || {
                        let mode = mode.clone();
                        async move {
                            let state = mode.lock().await.clone();
                            match state.as_str() {
                                "revoked" => (
                                    axum::http::StatusCode::NOT_FOUND,
                                    Json(serde_json::json!({ "error": "edge_node_route_not_found", "message": "not found" })),
                                )
                                    .into_response(),
                                "sleeping" => (
                                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                                    Json(serde_json::json!({
                                        "retryable": true,
                                        "error": "edge_runtime_sleeping",
                                        "admission": "not_accepted"
                                    })),
                                )
                                    .into_response(),
                                _ => Json(serde_json::json!({
                                    "challenge_id": "chl-1",
                                    "nonce": "nonce-1",
                                    "expires_at": Utc::now() + chrono::Duration::minutes(1)
                                }))
                                .into_response(),
                            }
                        }
                    }
                }),
            )
            .route(
                "/api/edge/nodes/:id/connect",
                post(|| async move {
                    Json(serde_json::json!({
                        "token": "edge-conn-tok",
                        "expires_at": Utc::now() + chrono::Duration::minutes(15)
                    }))
                }),
            );
        use axum::response::IntoResponse as _;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // Verify legacy URL migration from cloud.morphz.ai -> morphz.cloud
        let migrated_check = verify_edge_credentials(&cred_path, Some("https://morphz.cloud/edge"), true)
            .await
            .unwrap();
        assert_eq!(migrated_check.migrated_from.as_deref(), Some("https://cloud.morphz.ai/edge"));
        assert_eq!(migrated_check.server_url.as_deref(), Some("https://morphz.cloud/edge"));
        let saved_after_migration = EdgeNodeCredentials::load(&cred_path).unwrap();
        assert_eq!(saved_after_migration.server_url, "https://morphz.cloud/edge");

        // Point credentials to the local test server to verify valid / sleeping / revoked states.
        let local_creds = EdgeNodeCredentials {
            server_url: format!("http://{address}"),
            ..saved_after_migration
        };
        local_creds.save(&cred_path).unwrap();

        let valid = verify_edge_credentials(&cred_path, Some(&format!("http://{address}/")), false)
            .await
            .unwrap();
        assert_eq!(valid.status, "valid");

        *mode.lock().await = "sleeping".to_string();
        let sleeping = verify_edge_credentials(&cred_path, None, false).await.unwrap();
        assert_eq!(sleeping.status, "sleeping");

        *mode.lock().await = "revoked".to_string();
        let revoked = verify_edge_credentials(&cred_path, None, false).await.unwrap();
        assert_eq!(revoked.status, "revoked");

        server.abort();
    }
}
