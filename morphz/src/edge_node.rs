//! Outbound Morphz Edge Node protocol client and worker loop.
//!
//! The Node never opens an inbound port. It authenticates with a device-only
//! credential, advertises explicitly scoped Targets, long-polls durable
//! commands, and executes them through the same local Tool registry,
//! PermissionBroker and NativeSandbox used by a single-machine Runtime.

pub(crate) mod computer;
use std::error::Error;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use reqwest::StatusCode;
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::approval::{
    capability_lease_policy_digest, reusable_capabilities, reusable_capabilities_cover,
    ApprovalAction, CapabilityDelta,
};
use crate::artifact::{
    execution_arguments_from_transfer_request, transfer_request_from_tool_arguments,
    ArtifactLocation, ArtifactOverwritePolicy, ArtifactTransferStageKind,
    ARTIFACT_TRANSFER_TOOL_NAME,
};
pub use crate::execution_target::ManagedSshEndpoint;
use crate::execution_target::{
    edge_artifact_data_channel_from_route, edge_execution_scope_from_route,
    materialize_edge_directory_archive, prepare_managed_ssh_exec_arguments,
    stage_edge_directory_archive, ArtifactTransferRouteSnapshot, EdgeApprovalEscalation,
    EdgeArtifactDataChannel, EdgeArtifactDataDirection, EdgeArtifactPayloadKind,
    EdgeExecutionAuthority, EdgeExecutionScope, ExecutionRouteSnapshot,
    DEFAULT_EXECUTION_TARGET_ID, EDGE_EXECUTION_AUTHORITY_KEY, EDGE_EXECUTION_SCOPE_KEY,
};
use crate::memory::{
    CapabilityLeaseScope, EdgeCommandRecord, EdgeCommandStatus, ExecutionJobRecord,
    ExecutionNodeRecord, ExecutionTargetKind, ExecutionTargetRegistration,
};
use crate::permission::{
    ApprovalRequirement, DurableApprovalGrant, EdgePermissionOverride, PermissionMode,
};
use crate::runtime::MorphzRuntime;
use crate::sdk::{
    execution_node_connection_proof_message, AppendEdgeOutputCommand,
    CancelEdgeBackgroundExecutionCommand, ClaimEdgeCommand, ConnectExecutionNodeCommand,
    EdgeBackgroundExecutionLease, EscalateEdgeCommandApproval, ExecutionNodeConnection,
    ExecutionNodeHeartbeatCommand, ExecutionNodeIdentityChallenge,
    FinishEdgeBackgroundExecutionCommand, FinishEdgeCommand,
    HeartbeatEdgeBackgroundExecutionCommand, HeartbeatEdgeCommand,
    MaterializeEdgeCommandSecretsCommand, MaterializedEdgeCommandSecrets, PairExecutionNodeCommand,
    PairedExecutionNode, ReserveEdgeBackgroundExecutionCommand, RotateExecutionNodeKeyCommand,
};

pub type EdgeNodeError = Box<dyn Error + Send + Sync>;

#[derive(Debug)]
struct EdgeRuntimeSleeping;
impl std::fmt::Display for EdgeRuntimeSleeping {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Cloud Runtime is idle; Edge maintenance was not accepted")
    }
}
impl Error for EdgeRuntimeSleeping {}

#[derive(Debug, Clone)]
pub struct EdgeNodeRevoked {
    pub detail: String,
}
impl std::fmt::Display for EdgeNodeRevoked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Edge Node registration was revoked or removed: {}",
            self.detail
        )
    }
}
impl Error for EdgeNodeRevoked {}

#[derive(Debug, Clone)]
pub struct EdgeAuthUnauthorized {
    pub detail: String,
}
impl std::fmt::Display for EdgeAuthUnauthorized {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Edge Node authorization rejected (HTTP 401): {}",
            self.detail
        )
    }
}
impl Error for EdgeAuthUnauthorized {}

#[derive(Debug, Clone)]
struct EdgeRetryableGatewayError {
    status: StatusCode,
    detail: String,
}
impl std::fmt::Display for EdgeRetryableGatewayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Edge Gateway returned HTTP {}: {}",
            self.status, self.detail
        )
    }
}
impl Error for EdgeRetryableGatewayError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EdgeCredentialCheck {
    Valid,
    Sleeping(String),
    Revoked(String),
    NetworkError(String),
}

fn is_runtime_sleep_response(status: StatusCode, bytes: &[u8]) -> bool {
    if status != StatusCode::SERVICE_UNAVAILABLE || bytes.len() > 1024 {
        return false;
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    value.get("retryable").and_then(serde_json::Value::as_bool) == Some(true)
        && match value.get("error").and_then(serde_json::Value::as_str) {
            Some("edge_runtime_sleeping") => {
                value.get("admission").and_then(serde_json::Value::as_str) == Some("not_accepted")
            }
            Some("runtime_parking") => true,
            _ => false,
        }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeLocalCapabilityLease {
    pub id: String,
    pub principal_id: String,
    pub agent_id: String,
    #[serde(default)]
    pub session_id: String,
    pub thread_id: String,
    #[serde(default = "default_edge_lease_scope")]
    pub scope: CapabilityLeaseScope,
    #[serde(default)]
    pub scope_id: String,
    pub target_id: String,
    pub capability: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub requested: CapabilityDelta,
    pub policy_digest: String,
    pub issued_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

fn default_edge_lease_scope() -> CapabilityLeaseScope {
    CapabilityLeaseScope::Thread
}

impl EdgeLocalCapabilityLease {
    fn active_at(&self, now: DateTime<Utc>) -> bool {
        self.revoked_at.is_none() && self.expires_at > now
    }

    fn effective_scope_id(&self) -> &str {
        if self.scope_id.is_empty() {
            &self.thread_id
        } else {
            &self.scope_id
        }
    }

    fn effective_capabilities(&self) -> Vec<String> {
        if self.capabilities.is_empty() {
            vec![self.capability.clone()]
        } else {
            self.capabilities.clone()
        }
    }
}

/// Provider-local lease registry. It never leaves the Edge Node and is not a
/// substitute for the cloud CapabilityLease. Both sides independently check
/// their own policy digest and either side may revoke.
#[derive(Clone)]
pub struct EdgeLocalCapabilityLeaseStore {
    path: Option<PathBuf>,
    leases: Arc<std::sync::Mutex<Vec<EdgeLocalCapabilityLease>>>,
}

impl EdgeLocalCapabilityLeaseStore {
    pub fn for_node(node_id: &str) -> Self {
        let file_id = format!("{:x}", Sha256::digest(node_id.as_bytes()));
        let path = crate::config::morphz_home_dir().map(|home| {
            home.join("edge")
                .join(format!("local-capability-leases-{file_id}.json"))
        });
        let leases = path
            .as_deref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            leases: Arc::new(std::sync::Mutex::new(leases)),
        }
    }

    pub fn list(&self) -> Vec<EdgeLocalCapabilityLease> {
        let mut leases = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        leases.sort_by_key(|lease| lease.issued_at);
        leases
    }

    pub fn revoke(&self, lease_id: &str) -> Result<bool, EdgeNodeError> {
        let mut leases = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(lease) = leases.iter_mut().find(|lease| lease.id == lease_id) else {
            return Ok(false);
        };
        if lease.revoked_at.is_none() {
            lease.revoked_at = Some(Utc::now());
            self.persist(&leases)?;
        }
        Ok(true)
    }

    fn covers(
        &self,
        scope: &EdgeExecutionScope,
        target_id: &str,
        legacy_capability: &str,
        capabilities: &[String],
        requested: &CapabilityDelta,
        policy_digest: &str,
    ) -> bool {
        let now = Utc::now();
        self.leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .any(|lease| {
                lease.active_at(now)
                    && lease.principal_id == scope.principal_id
                    && lease.target_id == target_id
                    && (reusable_capabilities_cover(&lease.effective_capabilities(), capabilities)
                        || lease.capability == legacy_capability)
                    && match lease.scope {
                        CapabilityLeaseScope::Thread => {
                            lease.effective_scope_id() == scope.thread_id
                        }
                        CapabilityLeaseScope::Objective => scope
                            .objective_id
                            .as_deref()
                            .is_some_and(|objective_id| lease.effective_scope_id() == objective_id),
                        CapabilityLeaseScope::Session => {
                            lease.effective_scope_id() == scope.session_id
                        }
                        CapabilityLeaseScope::Principal => {
                            lease.effective_scope_id() == scope.agent_id
                        }
                    }
                    && lease.policy_digest == policy_digest
                    && requested.is_subset_of(&lease.requested)
            })
    }

    #[cfg(test)]
    fn grant(&self, lease: EdgeLocalCapabilityLease) -> Result<(), EdgeNodeError> {
        let mut leases = self
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        leases.retain(|current| current.id != lease.id);
        leases.push(lease);
        self.persist(&leases)
    }

    fn persist(&self, leases: &[EdgeLocalCapabilityLease]) -> Result<(), EdgeNodeError> {
        let Some(path) = self.path.as_deref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temporary = path.with_extension("json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(leases)?)?;
        restrict_secret_file(&temporary)?;
        std::fs::rename(&temporary, path)?;
        restrict_secret_file(path)?;
        Ok(())
    }
}

pub struct EdgeDeviceIdentity {
    pub private_key_pkcs8: String,
    pub public_key: String,
    pub fingerprint: String,
}

pub fn generate_device_identity() -> Result<EdgeDeviceIdentity, EdgeNodeError> {
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
        .map_err(|_| "failed to generate Edge Ed25519 device key")?;
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref())
        .map_err(|_| "failed to parse newly generated Edge Ed25519 device key")?;
    let public_key = key_pair.public_key().as_ref();
    Ok(EdgeDeviceIdentity {
        private_key_pkcs8: encode_hex(pkcs8.as_ref()),
        public_key: encode_hex(public_key),
        fingerprint: format!("sha256:{:x}", Sha256::digest(public_key)),
    })
}

// Deliberately no Debug: this value contains the device private key.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeNodeCredentials {
    pub server_url: String,
    pub node_id: String,
    pub device_key_fingerprint: String,
    pub device_public_key: String,
    pub device_private_key_pkcs8: String,
}

impl EdgeNodeCredentials {
    pub fn default_path() -> Result<PathBuf, EdgeNodeError> {
        Ok(crate::edge_app::standalone_edge_state_dir()?.join("credentials.json"))
    }

    pub fn load(path: &Path) -> Result<Self, EdgeNodeError> {
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(format!(
                    "this Morphz Edge Node is not paired yet; run 'morphz-edge pair' first (credentials: '{}')",
                    path.display()
                )
                .into());
            }
            Err(error) => return Err(error.into()),
        };
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub fn save(&self, path: &Path) -> Result<(), EdgeNodeError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temporary = path.with_extension("json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        restrict_secret_file(&temporary)?;
        std::fs::rename(&temporary, path)?;
        restrict_secret_file(path)?;
        Ok(())
    }
}

#[cfg(unix)]
fn restrict_secret_file(path: &Path) -> Result<(), EdgeNodeError> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn restrict_secret_file(_path: &Path) -> Result<(), EdgeNodeError> {
    // Windows deployments should additionally use an OS credential vault.
    // The bearer credential is still kept outside the workspace and never
    // enters a Prompt, Event or Execution Job.
    Ok(())
}

#[derive(Debug, Clone)]
pub struct EdgeNodeAdvertisement {
    pub platform: Option<String>,
    pub capabilities: Vec<String>,
    pub metadata: serde_json::Value,
    pub targets: Vec<ExecutionTargetRegistration>,
}

#[derive(Debug, Clone)]
pub struct EdgeWorkerConfig {
    pub worker_id: String,
    pub lease_seconds: u64,
    pub claim_wait_seconds: u64,
    pub heartbeat_interval: Duration,
    pub lock_workspace: bool,
}

impl Default for EdgeWorkerConfig {
    fn default() -> Self {
        Self {
            worker_id: format!("edge-worker-{}", std::process::id()),
            lease_seconds: 30,
            claim_wait_seconds: 20,
            heartbeat_interval: Duration::from_secs(10),
            lock_workspace: false,
        }
    }
}

#[derive(Clone)]
pub struct EdgeGatewayClient {
    base_url: String,
    http: reqwest::Client,
    connection: Arc<tokio::sync::RwLock<Option<ExecutionNodeConnection>>>,
    connection_refresh: Arc<tokio::sync::Mutex<()>>,
}

impl EdgeGatewayClient {
    pub fn new(server_url: impl Into<String>) -> Result<Self, EdgeNodeError> {
        let base_url = server_url.into().trim_end_matches('/').to_string();
        if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
            return Err("Edge server URL must start with http:// or https://".into());
        }
        let mut http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30))
            .tcp_keepalive(Some(Duration::from_secs(30)))
            .pool_idle_timeout(Some(Duration::from_secs(60)));
        if crate::http_transport::is_local_or_loopback_endpoint(&base_url) {
            http = http.no_proxy();
        }
        Ok(Self {
            base_url,
            http: http.build()?,
            connection: Arc::new(tokio::sync::RwLock::new(None)),
            connection_refresh: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    pub async fn clear_connection(&self) {
        *self.connection.write().await = None;
    }

    pub async fn verify_credentials(
        &self,
        credentials: &EdgeNodeCredentials,
    ) -> EdgeCredentialCheck {
        match self.perform_connect(credentials).await {
            Ok(_) => EdgeCredentialCheck::Valid,
            Err(error) => {
                if error.downcast_ref::<EdgeRuntimeSleeping>().is_some() {
                    EdgeCredentialCheck::Sleeping(error.to_string())
                } else if let Some(revoked) = error.downcast_ref::<EdgeNodeRevoked>() {
                    EdgeCredentialCheck::Revoked(revoked.detail.clone())
                } else if let Some(auth) = error.downcast_ref::<EdgeAuthUnauthorized>() {
                    EdgeCredentialCheck::Revoked(auth.detail.clone())
                } else {
                    EdgeCredentialCheck::NetworkError(error.to_string())
                }
            }
        }
    }

    pub async fn pair(
        &self,
        command: PairExecutionNodeCommand,
    ) -> Result<PairedExecutionNode, EdgeNodeError> {
        self.send_json(self.http.post(self.url("/api/edge/pair")).json(&command))
            .await
    }

    pub async fn heartbeat_node(
        &self,
        credentials: &EdgeNodeCredentials,
        advertisement: &EdgeNodeAdvertisement,
    ) -> Result<ExecutionNodeRecord, EdgeNodeError> {
        let (record, _) = self
            .heartbeat_node_with_release_hint(credentials, advertisement)
            .await?;
        Ok(record)
    }

    pub async fn heartbeat_node_with_release_hint(
        &self,
        credentials: &EdgeNodeCredentials,
        advertisement: &EdgeNodeAdvertisement,
    ) -> Result<(ExecutionNodeRecord, Option<String>), EdgeNodeError> {
        let command = ExecutionNodeHeartbeatCommand {
            platform: advertisement.platform.clone(),
            capabilities: advertisement.capabilities.clone(),
            metadata: advertisement.metadata.clone(),
            targets: advertisement.targets.clone(),
        };
        let url = self.url(&format!(
            "/api/edge/nodes/{}/heartbeat",
            credentials.node_id
        ));
        let release_target = crate::edge_update::current_edge_release_target();
        self.send_authorized_json_with_headers(credentials, true, || {
            let request = self.http.post(&url).json(&command);
            match release_target {
                Some(target) => {
                    request.header(crate::edge_update::EDGE_RELEASE_TARGET_HEADER, target)
                }
                None => request,
            }
        })
        .await
        .map(|(record, headers)| {
            let release_hint = headers
                .get(crate::edge_update::EDGE_LATEST_SHA256_HEADER)
                .and_then(|value| value.to_str().ok())
                .and_then(crate::edge_update::normalize_sha256_hex);
            (record, release_hint)
        })
    }

    pub async fn rotate_device_key(
        &self,
        credentials: &EdgeNodeCredentials,
        expected_revision: u64,
        identity: &EdgeDeviceIdentity,
    ) -> Result<ExecutionNodeRecord, EdgeNodeError> {
        let node: ExecutionNodeRecord = self
            .send_json(
                self.authorized(
                    self.http.post(self.url(&format!(
                        "/api/edge/nodes/{}/rotate-key",
                        credentials.node_id
                    ))),
                    credentials,
                )
                .await?
                .json(&RotateExecutionNodeKeyCommand {
                    expected_revision,
                    device_key_fingerprint: identity.fingerprint.clone(),
                    device_public_key: identity.public_key.clone(),
                }),
            )
            .await?;
        // The server atomically invalidates the old connection credential.
        // Never attempt another request with it after a successful rotation.
        *self.connection.write().await = None;
        Ok(node)
    }

    pub async fn claim(
        &self,
        credentials: &EdgeNodeCredentials,
        config: &EdgeWorkerConfig,
    ) -> Result<Option<EdgeCommandRecord>, EdgeNodeError> {
        let wait_seconds = config.claim_wait_seconds.min(25);
        let url = self.url(&format!(
            "/api/edge/nodes/{}/jobs/claim?wait_seconds={}",
            credentials.node_id, wait_seconds
        ));
        let payload = ClaimEdgeCommand {
            worker_id: config.worker_id.clone(),
            lease_seconds: config.lease_seconds,
        };
        let timeout = Duration::from_secs(wait_seconds.saturating_add(25));
        for attempt in 0..2 {
            let response = self
                .authorized(self.http.post(&url), credentials)
                .await?
                .timeout(timeout)
                .json(&payload)
                .send()
                .await?;
            if response.status() == StatusCode::NO_CONTENT {
                return Ok(None);
            }
            match decode_response_with_scope::<serde_json::Value>(response, true).await {
                Ok(value) => {
                    return Ok(value
                        .get("job")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()?);
                }
                Err(error)
                    if attempt == 0 && error.downcast_ref::<EdgeAuthUnauthorized>().is_some() =>
                {
                    self.clear_connection().await;
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    pub async fn heartbeat_command(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        side_effect_started: bool,
        progress: Option<String>,
        lease_seconds: u64,
    ) -> Result<EdgeCommandRecord, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/heartbeat",
                    credentials.node_id, command.job_id
                ))),
                credentials,
            )
            .await?
            .json(&HeartbeatEdgeCommand {
                expected_revision: command.revision,
                claim_token: claim_token.to_string(),
                lease_seconds,
                side_effect_started,
                progress,
            }),
        )
        .await
    }

    pub async fn finish_command(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        status: EdgeCommandStatus,
        output: Option<String>,
        error: Option<String>,
    ) -> Result<EdgeCommandRecord, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        let url = self.url(&format!(
            "/api/edge/nodes/{}/jobs/{}/finish",
            credentials.node_id, command.job_id
        ));
        let payload = FinishEdgeCommand {
            expected_revision: command.revision,
            claim_token: claim_token.to_string(),
            status,
            output,
            error,
        };
        let mut refreshed_auth = false;
        let mut retry_attempts = 0_u32;
        let max_retry_attempts = 3_u32;
        loop {
            match self
                .send_json_once(
                    self.authorized(self.http.post(&url), credentials)
                        .await?
                        .json(&payload),
                    false,
                )
                .await
            {
                Ok(record) => return Ok(record),
                Err(err) => {
                    if !refreshed_auth && err.downcast_ref::<EdgeAuthUnauthorized>().is_some() {
                        refreshed_auth = true;
                        self.clear_connection().await;
                        continue;
                    }
                    retry_attempts += 1;
                    let retryable = err.downcast_ref::<EdgeRuntimeSleeping>().is_some()
                        || err.downcast_ref::<EdgeRetryableGatewayError>().is_some()
                        || err.downcast_ref::<reqwest::Error>().is_some();
                    if retryable && retry_attempts < max_retry_attempts {
                        let delay_secs = 1_u64 << (retry_attempts - 1);
                        tokio::time::sleep(Duration::from_secs(delay_secs)).await;
                        continue;
                    }
                    return Err(err);
                }
            }
        }
    }

    pub async fn escalate_command_approval(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        escalation: &EdgeApprovalEscalation,
    ) -> Result<EdgeCommandRecord, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/escalate-approval",
                    credentials.node_id, command.job_id
                ))),
                credentials,
            )
            .await?
            .json(&EscalateEdgeCommandApproval {
                expected_revision: command.revision,
                claim_token: claim_token.to_string(),
                escalation: escalation.clone(),
            }),
        )
        .await
    }

    pub async fn materialize_command_secrets(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        secret_env: &[String],
    ) -> Result<std::collections::HashMap<String, zeroize::Zeroizing<String>>, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        let response: MaterializedEdgeCommandSecrets = self
            .send_json(
                self.authorized(
                    self.http.post(self.url(&format!(
                        "/api/edge/nodes/{}/jobs/{}/secrets/materialize",
                        credentials.node_id, command.job_id
                    ))),
                    credentials,
                )
                .await?
                .json(&MaterializeEdgeCommandSecretsCommand {
                    claim_token: claim_token.to_string(),
                    secret_env: secret_env.to_vec(),
                }),
            )
            .await?;
        Ok(response
            .secret_env
            .into_iter()
            .map(|(name, value)| (name, zeroize::Zeroizing::new(value)))
            .collect())
    }

    pub async fn reserve_background_execution(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        worker_id: &str,
        background_source: &str,
        lease_seconds: u64,
    ) -> Result<EdgeBackgroundExecutionLease, EdgeNodeError> {
        let parent_claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        let mut digest = Sha256::new();
        digest.update(b"morphz.edge-background-claim.v1\0");
        digest.update(parent_claim_token.as_bytes());
        digest.update(command.job_id.as_bytes());
        let child_claim_token = format!("edge-background-{:x}", digest.finalize());
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/background/reserve",
                    credentials.node_id, command.job_id
                ))),
                credentials,
            )
            .await?
            .json(&ReserveEdgeBackgroundExecutionCommand {
                expected_parent_revision: command.revision,
                parent_claim_token: parent_claim_token.to_string(),
                worker_id: worker_id.to_string(),
                child_claim_token,
                lease_seconds,
                background_source: background_source.to_string(),
            }),
        )
        .await
    }

    pub async fn heartbeat_background_execution(
        &self,
        credentials: &EdgeNodeCredentials,
        parent_job_id: &str,
        lease: &EdgeBackgroundExecutionLease,
        side_effect_started: bool,
        progress_ref: Option<String>,
        lease_seconds: u64,
    ) -> Result<ExecutionJobRecord, EdgeNodeError> {
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/background/{}/heartbeat",
                    credentials.node_id, parent_job_id, lease.job.id
                ))),
                credentials,
            )
            .await?
            .json(&HeartbeatEdgeBackgroundExecutionCommand {
                expected_revision: lease.job.revision,
                claim_token: lease.claim_token.clone(),
                lease_seconds,
                side_effect_started,
                progress_ref,
            }),
        )
        .await
    }

    pub async fn finish_background_execution(
        &self,
        credentials: &EdgeNodeCredentials,
        parent_job_id: &str,
        lease: &EdgeBackgroundExecutionLease,
        exit_code: i32,
        output: String,
        residual_note: String,
    ) -> Result<bool, EdgeNodeError> {
        #[derive(Deserialize)]
        struct FinishReceipt {
            committed: bool,
        }
        let receipt: FinishReceipt = self
            .send_json(
                self.authorized(
                    self.http.post(self.url(&format!(
                        "/api/edge/nodes/{}/jobs/{}/background/{}/finish",
                        credentials.node_id, parent_job_id, lease.job.id
                    ))),
                    credentials,
                )
                .await?
                .json(&FinishEdgeBackgroundExecutionCommand {
                    claim_token: lease.claim_token.clone(),
                    exit_code,
                    output,
                    residual_note,
                }),
            )
            .await?;
        Ok(receipt.committed)
    }

    pub async fn cancel_background_execution(
        &self,
        credentials: &EdgeNodeCredentials,
        parent_job_id: &str,
        lease: &EdgeBackgroundExecutionLease,
        reason: &str,
    ) -> Result<ExecutionJobRecord, EdgeNodeError> {
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/background/{}/cancel",
                    credentials.node_id, parent_job_id, lease.job.id
                ))),
                credentials,
            )
            .await?
            .json(&CancelEdgeBackgroundExecutionCommand {
                expected_revision: lease.job.revision,
                claim_token: lease.claim_token.clone(),
                reason: reason.to_string(),
            }),
        )
        .await
    }

    pub async fn append_output(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        chunk: crate::tool::ToolOutputChunk,
    ) -> Result<crate::memory::EdgeCommandOutputChunk, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Command is missing claim_token")?;
        self.send_json(
            self.authorized(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/jobs/{}/output",
                    credentials.node_id, command.job_id
                ))),
                credentials,
            )
            .await?
            .json(&AppendEdgeOutputCommand {
                claim_token: claim_token.to_string(),
                stream: chunk.stream,
                text: chunk.text,
            }),
        )
        .await
    }

    pub async fn download_artifact(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        destination: &Path,
        channel: &EdgeArtifactDataChannel,
    ) -> Result<(u64, String), EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Artifact Command is missing claim_token")?;
        if let Some(parent) = destination.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let partial = destination.with_extension("partial");
        if tokio::fs::try_exists(destination).await? {
            let (size, digest) = hash_edge_file(destination).await?;
            if validate_edge_channel_payload(channel, size, &digest).is_ok() {
                return Ok((size, digest));
            }
        }
        let mut last_error: Option<EdgeNodeError> = None;
        for attempt in 0..5_u32 {
            let offset = tokio::fs::metadata(&partial)
                .await
                .map(|metadata| metadata.len())
                .unwrap_or(0);
            let response = self
                .authorized(
                    self.http.get(self.url(&format!(
                        "/api/edge/nodes/{}/jobs/{}/artifact/download?offset={offset}",
                        credentials.node_id, command.job_id
                    ))),
                    credentials,
                )
                .await?
                .timeout(Duration::from_secs(300))
                .header("x-morphz-claim-token", claim_token)
                .send()
                .await;
            let response = match response {
                Ok(response) if response.status().is_success() => response,
                Ok(response) => {
                    last_error = Some(decode_edge_error(response).await);
                    edge_transfer_backoff(attempt).await;
                    continue;
                }
                Err(error) => {
                    last_error = Some(error.into());
                    edge_transfer_backoff(attempt).await;
                    continue;
                }
            };
            let server_offset = response
                .headers()
                .get("x-morphz-artifact-offset")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok());
            if server_offset != Some(offset) {
                let _ = tokio::fs::remove_file(&partial).await;
                last_error = Some("Edge Artifact download offset negotiation failed".into());
                edge_transfer_backoff(attempt).await;
                continue;
            }
            let mut file = tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&partial)
                .await?;
            let mut stream = response.bytes_stream();
            use tokio::io::AsyncWriteExt as _;
            let mut stream_failed = None;
            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(chunk) => {
                        file.write_all(&chunk).await?;
                        file.flush().await?;
                    }
                    Err(error) => {
                        stream_failed = Some(error);
                        break;
                    }
                }
            }
            if let Some(error) = stream_failed {
                last_error = Some(error.into());
                edge_transfer_backoff(attempt).await;
                continue;
            }
            file.sync_all().await?;
            drop(file);
            let (size_bytes, digest) = hash_edge_file(&partial).await?;
            if let Err(error) = validate_edge_channel_payload(channel, size_bytes, &digest) {
                let _ = tokio::fs::remove_file(&partial).await;
                last_error = Some(error);
                edge_transfer_backoff(attempt).await;
                continue;
            }
            tokio::fs::rename(&partial, destination).await?;
            return Ok((size_bytes, digest));
        }
        Err(last_error.unwrap_or_else(|| "Edge Artifact download retries exhausted".into()))
    }

    pub async fn upload_artifact(
        &self,
        credentials: &EdgeNodeCredentials,
        command: &EdgeCommandRecord,
        source: &Path,
        channel: &EdgeArtifactDataChannel,
    ) -> Result<EdgeArtifactUploadReceipt, EdgeNodeError> {
        let claim_token = command
            .claim_token
            .as_deref()
            .ok_or("claimed Edge Artifact Command is missing claim_token")?;
        let (size_bytes, content_digest) = hash_edge_file(source).await?;
        validate_edge_channel_payload(channel, size_bytes, &content_digest)?;
        let mut last_error: Option<EdgeNodeError> = None;
        for attempt in 0..5_u32 {
            let status: EdgeArtifactUploadStatus = match self
                .send_json(
                    self.authorized(
                        self.http.get(self.url(&format!(
                            "/api/edge/nodes/{}/jobs/{}/artifact/upload",
                            credentials.node_id, command.job_id
                        ))),
                        credentials,
                    )
                    .await?
                    .header("x-morphz-claim-token", claim_token),
                )
                .await
            {
                Ok(status) => status,
                Err(error) => {
                    last_error = Some(error);
                    edge_transfer_backoff(attempt).await;
                    continue;
                }
            };
            if status.completed {
                return Ok(EdgeArtifactUploadReceipt {
                    job_id: command.job_id.clone(),
                    content_digest,
                    size_bytes,
                });
            }
            if status.offset > size_bytes {
                return Err("Runtime Artifact upload offset exceeds Edge source size".into());
            }
            let mut file = tokio::fs::File::open(source).await?;
            use tokio::io::AsyncSeekExt as _;
            file.seek(std::io::SeekFrom::Start(status.offset)).await?;
            let stream = futures_util::stream::try_unfold(file, |mut file| async move {
                use tokio::io::AsyncReadExt as _;
                let mut buffer = vec![0_u8; 128 * 1024];
                let count = file.read(&mut buffer).await?;
                if count == 0 {
                    Ok::<_, std::io::Error>(None)
                } else {
                    buffer.truncate(count);
                    Ok(Some((buffer, file)))
                }
            });
            let result: Result<EdgeArtifactUploadReceipt, EdgeNodeError> = self
                .send_json(
                    self.authorized(
                        self.http.put(self.url(&format!(
                            "/api/edge/nodes/{}/jobs/{}/artifact/upload",
                            credentials.node_id, command.job_id
                        ))),
                        credentials,
                    )
                    .await?
                    .timeout(Duration::from_secs(300))
                    .header("x-morphz-claim-token", claim_token)
                    .header("x-morphz-artifact-offset", status.offset)
                    .header("x-morphz-artifact-total-size", size_bytes)
                    .header("x-morphz-content-digest", &content_digest)
                    .body(reqwest::Body::wrap_stream(stream)),
                )
                .await;
            match result {
                Ok(receipt) => {
                    validate_edge_channel_payload(
                        channel,
                        receipt.size_bytes,
                        &receipt.content_digest,
                    )?;
                    return Ok(receipt);
                }
                Err(error) => {
                    last_error = Some(error);
                    edge_transfer_backoff(attempt).await;
                }
            }
        }
        Err(last_error.unwrap_or_else(|| "Edge Artifact upload retries exhausted".into()))
    }

    async fn authorized(
        &self,
        request: reqwest::RequestBuilder,
        credentials: &EdgeNodeCredentials,
    ) -> Result<reqwest::RequestBuilder, EdgeNodeError> {
        Ok(request.bearer_auth(self.connection_token(credentials).await?))
    }

    async fn connection_token(
        &self,
        credentials: &EdgeNodeCredentials,
    ) -> Result<String, EdgeNodeError> {
        let refresh_before = chrono::Utc::now() + chrono::Duration::seconds(30);
        if let Some(connection) = self.connection.read().await.as_ref() {
            if connection.expires_at > refresh_before {
                return Ok(connection.token.clone());
            }
        }
        let _guard = self.connection_refresh.lock().await;
        if let Some(connection) = self.connection.read().await.as_ref() {
            if connection.expires_at > refresh_before {
                return Ok(connection.token.clone());
            }
        }
        let connection = self.perform_connect(credentials).await?;
        let token = connection.token.clone();
        *self.connection.write().await = Some(connection);
        Ok(token)
    }

    async fn perform_connect(
        &self,
        credentials: &EdgeNodeCredentials,
    ) -> Result<ExecutionNodeConnection, EdgeNodeError> {
        let challenge: ExecutionNodeIdentityChallenge = self
            .send_json_once(
                self.http.post(self.url(&format!(
                    "/api/edge/nodes/{}/challenge",
                    credentials.node_id
                ))),
                true,
            )
            .await?;
        let private_key = decode_hex(&credentials.device_private_key_pkcs8)?;
        let key_pair = Ed25519KeyPair::from_pkcs8(&private_key)
            .map_err(|_| "Edge device private key is corrupted or invalid")?;
        if encode_hex(key_pair.public_key().as_ref()) != credentials.device_public_key {
            return Err(Box::new(EdgeNodeRevoked {
                detail: "Edge device private key does not match the paired public key".to_string(),
            }));
        }
        let proof = execution_node_connection_proof_message(
            &credentials.node_id,
            &challenge.challenge_id,
            &challenge.nonce,
        );
        self.send_json_once(
            self.http
                .post(self.url(&format!("/api/edge/nodes/{}/connect", credentials.node_id)))
                .json(&ConnectExecutionNodeCommand {
                    challenge_id: challenge.challenge_id,
                    nonce: challenge.nonce,
                    signature: encode_hex(key_pair.sign(&proof).as_ref()),
                }),
            true,
        )
        .await
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    async fn send_authorized_json_with_headers<T, F>(
        &self,
        credentials: &EdgeNodeCredentials,
        is_node_lifecycle: bool,
        build: F,
    ) -> Result<(T, reqwest::header::HeaderMap), EdgeNodeError>
    where
        T: DeserializeOwned,
        F: Fn() -> reqwest::RequestBuilder,
    {
        for attempt in 0..2 {
            let request = self.authorized(build(), credentials).await?;
            match self
                .send_json_with_headers(request, is_node_lifecycle)
                .await
            {
                Err(error)
                    if attempt == 0 && error.downcast_ref::<EdgeAuthUnauthorized>().is_some() =>
                {
                    continue;
                }
                result => return result,
            }
        }
        unreachable!("loop returns on second attempt")
    }

    async fn send_json_once<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
        is_node_lifecycle: bool,
    ) -> Result<T, EdgeNodeError> {
        self.send_json_with_headers(request, is_node_lifecycle)
            .await
            .map(|(value, _)| value)
    }

    async fn send_json_with_headers<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
        is_node_lifecycle: bool,
    ) -> Result<(T, reqwest::header::HeaderMap), EdgeNodeError> {
        let response = request.send().await?;
        let headers = response.headers().clone();
        let decoded = decode_response_with_scope(response, is_node_lifecycle).await;
        if let Err(ref error) = decoded {
            if error.downcast_ref::<EdgeAuthUnauthorized>().is_some() {
                self.clear_connection().await;
            }
        }
        decoded.map(|value| (value, headers))
    }

    async fn send_json<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, EdgeNodeError> {
        self.send_json_once(request, false).await
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EdgeArtifactUploadReceipt {
    pub job_id: String,
    pub content_digest: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct EdgeArtifactUploadStatus {
    job_id: String,
    offset: u64,
    completed: bool,
}

async fn hash_edge_file(path: &Path) -> Result<(u64, String), EdgeNodeError> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut size = 0_u64;
    use tokio::io::AsyncReadExt as _;
    let mut buffer = vec![0_u8; 128 * 1024];
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        size = size.saturating_add(count as u64);
    }
    Ok((size, format!("sha256:{:x}", hasher.finalize())))
}

async fn decode_edge_error(response: reqwest::Response) -> EdgeNodeError {
    let status = response.status();
    let detail = response
        .text()
        .await
        .unwrap_or_else(|error| error.to_string());
    format!("Edge Gateway returned HTTP {status}: {detail}").into()
}

async fn edge_transfer_backoff(attempt: u32) {
    let millis = 100_u64.saturating_mul(1_u64 << attempt.min(5));
    tokio::time::sleep(std::time::Duration::from_millis(millis)).await;
}

fn validate_edge_channel_payload(
    channel: &EdgeArtifactDataChannel,
    size_bytes: u64,
    digest: &str,
) -> Result<(), EdgeNodeError> {
    if channel
        .size_bytes
        .is_some_and(|expected| expected != size_bytes)
        || channel
            .expected_digest
            .as_deref()
            .is_some_and(|expected| expected != digest)
    {
        return Err(
            "Edge Artifact byte digest or size does not match the frozen data channel".into(),
        );
    }
    Ok(())
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len() * 2);
    use std::fmt::Write as _;
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing to String cannot fail");
    }
    encoded
}

fn decode_hex(value: &str) -> Result<Vec<u8>, EdgeNodeError> {
    if !value.len().is_multiple_of(2) {
        return Err("Edge key hex length must be even".into());
    }
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let high = edge_hex_nibble(pair[0]).ok_or("Edge key contains a non-hex character")?;
            let low = edge_hex_nibble(pair[1]).ok_or("Edge key contains a non-hex character")?;
            Ok((high << 4) | low)
        })
        .collect()
}

fn edge_hex_nibble(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
async fn decode_response<T: DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, EdgeNodeError> {
    decode_response_with_scope(response, false).await
}

fn is_transient_cell_or_gateway_error(
    has_fence_error_header: bool,
    status: StatusCode,
    error_code: Option<&str>,
) -> bool {
    has_fence_error_header
        || matches!(
            error_code,
            Some(
                "cell_not_active_on_node"
                    | "cell_parking"
                    | "cell_starting"
                    | "stale_compute_fence"
                    | "cell_proxy_unavailable"
                    | "edge_gateway_unavailable"
            )
        )
        || matches!(
            status,
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT
        )
}

fn is_revoked_node_response(
    status: StatusCode,
    error_code: Option<&str>,
    is_node_lifecycle: bool,
) -> bool {
    matches!(
        error_code,
        Some("edge_node_route_not_found" | "edge_node_revoked")
    ) || (is_node_lifecycle
        && ((status == StatusCode::NOT_FOUND && error_code == Some("not_found"))
            || (status == StatusCode::FORBIDDEN && error_code == Some("forbidden"))))
}

async fn decode_response_with_scope<T: DeserializeOwned>(
    response: reqwest::Response,
    is_node_lifecycle: bool,
) -> Result<T, EdgeNodeError> {
    let status = response.status();
    let has_fence_error_header = response
        .headers()
        .get("x-morphz-node-fence-error")
        .and_then(|value| value.to_str().ok())
        == Some("1");
    let bytes = response.bytes().await?;
    if !status.is_success() {
        if is_runtime_sleep_response(status, &bytes) {
            return Err(Box::new(EdgeRuntimeSleeping));
        }
        let parsed = serde_json::from_slice::<serde_json::Value>(&bytes).ok();
        let error = parsed.as_ref().and_then(|value| value.get("error"));
        let error_code = error.and_then(|value| {
            value
                .as_str()
                .or_else(|| value.get("code").and_then(serde_json::Value::as_str))
        });
        let detail = parsed
            .as_ref()
            .and_then(|value| value.get("message"))
            .and_then(serde_json::Value::as_str)
            .or_else(|| {
                error
                    .and_then(|value| value.get("message"))
                    .and_then(serde_json::Value::as_str)
            })
            .or(error_code)
            .map(str::to_string)
            .unwrap_or_else(|| String::from_utf8_lossy(&bytes).into_owned());
        if status == StatusCode::UNAUTHORIZED {
            return Err(Box::new(EdgeAuthUnauthorized { detail }));
        }
        if is_transient_cell_or_gateway_error(has_fence_error_header, status, error_code) {
            return Err(Box::new(EdgeRetryableGatewayError { status, detail }));
        }
        if is_revoked_node_response(status, error_code, is_node_lifecycle) {
            return Err(Box::new(EdgeNodeRevoked { detail }));
        }
        return Err(format!("Edge Gateway returned HTTP {status}: {detail}").into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

/// Tracks in-flight local execution work so an Edge Node can drain new claims
/// and wait for idle before performing an in-place auto-update restart.
#[derive(Debug, Default)]
pub struct EdgeNodeActivity {
    in_flight_jobs: AtomicUsize,
    in_flight_background: AtomicUsize,
    in_flight_claims: AtomicUsize,
    draining: AtomicBool,
    idle_notify: tokio::sync::Notify,
}

pub struct EdgeActivityJobGuard {
    activity: Arc<EdgeNodeActivity>,
}

impl Drop for EdgeActivityJobGuard {
    fn drop(&mut self) {
        self.activity.in_flight_jobs.fetch_sub(1, Ordering::SeqCst);
        self.activity.idle_notify.notify_waiters();
    }
}

pub struct EdgeActivityBackgroundGuard {
    activity: Arc<EdgeNodeActivity>,
}

impl Drop for EdgeActivityBackgroundGuard {
    fn drop(&mut self) {
        self.activity
            .in_flight_background
            .fetch_sub(1, Ordering::SeqCst);
        self.activity.idle_notify.notify_waiters();
    }
}

pub struct EdgeActivityClaimGuard {
    activity: Arc<EdgeNodeActivity>,
}

impl Drop for EdgeActivityClaimGuard {
    fn drop(&mut self) {
        let prev = self
            .activity
            .in_flight_claims
            .fetch_sub(1, Ordering::SeqCst);
        if prev == 1 {
            self.activity.idle_notify.notify_waiters();
        }
    }
}

impl EdgeNodeActivity {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_job(self: &Arc<Self>) -> EdgeActivityJobGuard {
        self.in_flight_jobs.fetch_add(1, Ordering::SeqCst);
        EdgeActivityJobGuard {
            activity: Arc::clone(self),
        }
    }

    pub fn begin_background(self: &Arc<Self>) -> EdgeActivityBackgroundGuard {
        self.in_flight_background.fetch_add(1, Ordering::SeqCst);
        EdgeActivityBackgroundGuard {
            activity: Arc::clone(self),
        }
    }

    pub fn begin_claim(self: &Arc<Self>) -> EdgeActivityClaimGuard {
        self.in_flight_claims.fetch_add(1, Ordering::SeqCst);
        EdgeActivityClaimGuard {
            activity: Arc::clone(self),
        }
    }

    pub fn start_draining(&self) {
        self.draining.store(true, Ordering::SeqCst);
        self.idle_notify.notify_waiters();
    }

    pub fn stop_draining(&self) {
        self.draining.store(false, Ordering::SeqCst);
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst)
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight_jobs
            .load(Ordering::SeqCst)
            .saturating_add(self.in_flight_background.load(Ordering::SeqCst))
            .saturating_add(self.in_flight_claims.load(Ordering::SeqCst))
    }

    pub async fn wait_until_idle(
        &self,
        runtime: &MorphzRuntime,
        shutdown: &mut tokio::sync::watch::Receiver<bool>,
    ) -> bool {
        loop {
            if *shutdown.borrow() {
                return false;
            }
            let notified = self.idle_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let active_terminals = runtime.active_terminal_count();
            if self.in_flight_count() == 0 && active_terminals == 0 {
                return true;
            }
            if active_terminals > 0 {
                tokio::select! {
                    _ = &mut notified => {}
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            return false;
                        }
                    }
                }
            } else {
                tokio::select! {
                    _ = &mut notified => {}
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            return false;
                        }
                    }
                }
            }
        }
    }
}

/// One outbound Node process can multiplex multiple Jobs by running this
/// method in several tasks. Server-side claim limits remain authoritative.
#[derive(Clone)]
pub struct EdgeNodeWorker {
    gateway: EdgeGatewayClient,
    credentials: EdgeNodeCredentials,
    advertisement: EdgeNodeAdvertisement,
    runtime: MorphzRuntime,
    config: EdgeWorkerConfig,
    local_leases: EdgeLocalCapabilityLeaseStore,
    state_marker: Arc<AtomicU8>,
    activity: Arc<EdgeNodeActivity>,
    release_hint_tx: Option<tokio::sync::watch::Sender<Option<String>>>,
    viewer_tx: Option<tokio::sync::watch::Sender<bool>>,
}

#[derive(Debug, Clone)]
enum PreparedEdgeArtifactChannel {
    RuntimeToEdge {
        channel: EdgeArtifactDataChannel,
        stage: PathBuf,
    },
    EdgeToRuntime {
        channel: EdgeArtifactDataChannel,
        stage: PathBuf,
    },
}

impl PreparedEdgeArtifactChannel {
    fn stage(&self) -> &Path {
        match self {
            Self::RuntimeToEdge { channel, stage } | Self::EdgeToRuntime { channel, stage } => {
                let _ = channel.direction;
                stage
            }
        }
    }
}

async fn prepare_edge_artifact_upload(
    stage: &Path,
    output: &str,
    channel: &EdgeArtifactDataChannel,
) -> Result<(PathBuf, EdgeArtifactDataChannel), EdgeNodeError> {
    let receipt: crate::artifact::ArtifactTransferReceipt = serde_json::from_str(output)?;
    let is_directory = receipt.source.media_type.as_deref()
        == Some("application/vnd.morphz.directory")
        || tokio::fs::metadata(stage).await?.is_dir();
    if !is_directory {
        let mut upload_channel = channel.clone();
        upload_channel.payload_kind = EdgeArtifactPayloadKind::File;
        return Ok((stage.to_path_buf(), upload_channel));
    }

    let archive = stage.with_extension("archive");
    let (size_bytes, digest) = stage_edge_directory_archive(stage, &archive).await?;
    let mut upload_channel = channel.clone();
    upload_channel.payload_kind = EdgeArtifactPayloadKind::DirectoryArchive;
    upload_channel.expected_digest = Some(digest);
    upload_channel.size_bytes = Some(size_bytes);
    Ok((archive, upload_channel))
}

async fn cleanup_edge_artifact_stages(stage: &Path) {
    for path in [
        stage.to_path_buf(),
        stage.with_extension("tree"),
        stage.with_extension("archive"),
        stage.with_extension("metadata.json"),
        stage.with_extension("archive.metadata.json"),
    ] {
        let _ = tokio::fs::remove_file(&path).await;
        let _ = tokio::fs::remove_dir_all(&path).await;
    }
}

const EDGE_OUTPUT_CHUNK_BYTES: usize = 60 * 1024;

#[cfg(test)]
async fn close_and_drain_buffered_tool_output(
    output_rx: &mut tokio::sync::mpsc::Receiver<crate::tool::ToolOutputChunk>,
) -> Vec<crate::tool::ToolOutputChunk> {
    output_rx.close();
    let mut buffered = Vec::new();
    while let Some(chunk) = output_rx.recv().await {
        buffered.push(chunk);
    }
    buffered
}

fn bounded_edge_output_chunks(
    chunk: crate::tool::ToolOutputChunk,
) -> Vec<crate::tool::ToolOutputChunk> {
    if chunk.text.len() <= EDGE_OUTPUT_CHUNK_BYTES {
        return vec![chunk];
    }
    let mut chunks = Vec::new();
    let mut remaining = chunk.text.as_str();
    while !remaining.is_empty() {
        let mut split = remaining.len().min(EDGE_OUTPUT_CHUNK_BYTES);
        while split > 0 && !remaining.is_char_boundary(split) {
            split -= 1;
        }
        let (text, rest) = remaining.split_at(split.max(1));
        chunks.push(crate::tool::ToolOutputChunk {
            stream: chunk.stream,
            text: text.to_string(),
        });
        remaining = rest;
    }
    chunks
}

async fn forward_edge_tool_output(
    gateway: EdgeGatewayClient,
    credentials: EdgeNodeCredentials,
    command: EdgeCommandRecord,
    mut output_rx: tokio::sync::mpsc::Receiver<crate::tool::ToolOutputChunk>,
    mut close_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), EdgeNodeError> {
    let mut closing = false;
    loop {
        tokio::select! {
            _ = &mut close_rx, if !closing => {
                closing = true;
                // Preserve chunks already accepted by the bounded channel,
                // but stop making the parent command wait for a detached
                // child's pipe monitors to reach EOF.
                output_rx.close();
            }
            chunk = output_rx.recv() => {
                let Some(chunk) = chunk else {
                    return Ok(());
                };
                for chunk in bounded_edge_output_chunks(chunk) {
                    gateway.append_output(&credentials, &command, chunk).await?;
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct EdgeBackgroundReceipt {
    local_task_id: String,
    background_source: String,
}

fn edge_background_receipt(output: &str) -> Option<EdgeBackgroundReceipt> {
    let value: serde_json::Value = serde_json::from_str(output).ok()?;
    (value.get("execution").and_then(serde_json::Value::as_str) == Some("background"))
        .then(|| EdgeBackgroundReceipt {
            local_task_id: value
                .get("task_id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
            background_source: value
                .get("background_source")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("wait_timeout")
                .to_string(),
        })
        .filter(|receipt| !receipt.local_task_id.is_empty())
}

fn rewrite_edge_background_receipt(
    output: &str,
    central_task_id: &str,
) -> Result<String, EdgeNodeError> {
    let mut value: serde_json::Value = serde_json::from_str(output)?;
    let object = value
        .as_object_mut()
        .ok_or("managed background receipt must be a JSON object")?;
    object.insert("task_id".to_string(), serde_json::json!(central_task_id));
    object.insert("owner".to_string(), serde_json::json!("edge_worker"));
    Ok(serde_json::to_string(&value)?)
}

async fn supervise_edge_background_task(
    gateway: EdgeGatewayClient,
    credentials: EdgeNodeCredentials,
    parent_job_id: String,
    mut lease: EdgeBackgroundExecutionLease,
    local_task_id: String,
    lease_seconds: u64,
    heartbeat_interval: Duration,
) {
    let mut heartbeat = tokio::time::interval(heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        heartbeat.tick().await;
        let Some(snapshot) = crate::tool::edge_background_task_snapshot(&local_task_id) else {
            tracing::error!(
                parent_execution_job_id = %parent_job_id,
                execution_job_id = %lease.job.id,
                local_task_id = %local_task_id,
                event_code = "edge.background.local_owner_missing",
                "Edge background supervisor lost its local process handle"
            );
            return;
        };
        if snapshot.status.is_terminal() {
            let residual_note = format!(
                "\n[full Edge stdout/stderr archive remains on node '{}' at '{}']",
                credentials.node_id, snapshot.artifact_path
            );
            match gateway
                .finish_background_execution(
                    &credentials,
                    &parent_job_id,
                    &lease,
                    snapshot.exit_code.unwrap_or(-1),
                    snapshot.output_tail,
                    residual_note,
                )
                .await
            {
                Ok(_) => return,
                Err(error) => {
                    // The process has already reached a local terminal state,
                    // but the durable owner is still this Worker. Keep retrying
                    // the idempotent terminal commit instead of abandoning a
                    // Running ExecutionJob after a transient transport or
                    // database failure. A later ownership conflict fences this
                    // Worker through the same endpoint.
                    tracing::error!(
                        parent_execution_job_id = %parent_job_id,
                        execution_job_id = %lease.job.id,
                        %error,
                        event_code = "edge.background.terminal_commit_failed",
                        "Edge background terminal result could not be committed; retrying while ownership remains valid"
                    );
                    continue;
                }
            }
        }
        match gateway
            .heartbeat_background_execution(
                &credentials,
                &parent_job_id,
                &lease,
                true,
                Some(crate::execution::edge_background_process_progress_ref(
                    &credentials.node_id,
                    snapshot.process_group_id,
                    &snapshot.artifact_path,
                )),
                lease_seconds,
            )
            .await
        {
            Ok(job) => {
                let cancelled = job.cancel_requested_at.is_some();
                lease.job = job;
                if cancelled {
                    if let Err(error) = crate::tool::cancel_edge_background_task(&local_task_id) {
                        tracing::error!(
                            execution_job_id = %lease.job.id,
                            %error,
                            event_code = "edge.background.cancel_failed",
                            "Edge Worker could not terminate the cancelled background process group"
                        );
                    }
                }
            }
            Err(error) => {
                // Lost ownership is a fence, not a reason to continue an
                // unowned process. The new owner/reconciliation path decides
                // the durable terminal state.
                let _ = crate::tool::cancel_edge_background_task(&local_task_id);
                tracing::warn!(
                    parent_execution_job_id = %parent_job_id,
                    execution_job_id = %lease.job.id,
                    %error,
                    event_code = "edge.background.ownership_lost",
                    "Edge background heartbeat lost ownership; terminated the local process"
                );
                return;
            }
        }
    }
}

impl EdgeNodeWorker {
    pub fn new(
        gateway: EdgeGatewayClient,
        credentials: EdgeNodeCredentials,
        advertisement: EdgeNodeAdvertisement,
        runtime: MorphzRuntime,
        config: EdgeWorkerConfig,
    ) -> Self {
        let local_leases = EdgeLocalCapabilityLeaseStore::for_node(&credentials.node_id);
        Self {
            gateway,
            credentials,
            advertisement,
            runtime,
            config,
            local_leases,
            state_marker: Arc::new(AtomicU8::new(0)),
            activity: Arc::new(EdgeNodeActivity::default()),
            release_hint_tx: None,
            viewer_tx: None,
        }
    }

    pub fn with_activity(mut self, activity: Arc<EdgeNodeActivity>) -> Self {
        self.activity = activity;
        self
    }

    pub(crate) fn with_viewer_sender(mut self, tx: tokio::sync::watch::Sender<bool>) -> Self {
        self.viewer_tx = Some(tx);
        self
    }
    pub fn with_release_hint_sender(
        mut self,
        release_hint_tx: tokio::sync::watch::Sender<Option<String>>,
    ) -> Self {
        self.release_hint_tx = Some(release_hint_tx);
        self
    }

    fn report_worker_state(&self, next: u8, label: &str) {
        let prev = self.state_marker.swap(next, Ordering::SeqCst);
        if prev != next {
            eprintln!("MORPHZ_EDGE_STATE={label}");
        }
    }

    pub async fn advertise(&self) -> Result<ExecutionNodeRecord, EdgeNodeError> {
        // Pairing a profile must not require restarting the Edge worker.
        // Refresh only this dynamic capability, never widen a locked workspace.
        let dynamic = {
            let mut advertisement = self.advertisement.clone();
            let online = !self.config.lock_workspace && crate::browser_use::paired();
            let refresh = |names: &mut Vec<String>| {
                let tool = crate::host_tools::BROWSER_USE;
                if !online {
                    names.retain(|n| n != tool);
                } else if !names.iter().any(|n| n == tool) {
                    names.push(tool.into());
                }
            };
            refresh(&mut advertisement.capabilities);
            for target in &mut advertisement.targets {
                if target.provider_node_id.as_deref() == Some(self.credentials.node_id.as_str())
                    && target.kind == crate::memory::ExecutionTargetKind::EdgeNode
                {
                    refresh(&mut target.capabilities);
                }
            }
            advertisement
        };
        let advertisement = &dynamic;
        let (record, release_hint) = self
            .gateway
            .heartbeat_node_with_release_hint(&self.credentials, advertisement)
            .await?;
        if let Some(tx) = &self.viewer_tx {
            let available = !self.config.lock_workspace
                && advertisement.capabilities.iter().any(|c| {
                    matches!(
                        c.as_str(),
                        crate::computer_use::TOOL | crate::host_tools::BROWSER_USE
                    )
                });
            tx.send_if_modified(|old| std::mem::replace(old, available) != available);
        }
        if let (Some(sha), Some(tx)) = (release_hint, &self.release_hint_tx) {
            tx.send_if_modified(|current| {
                if current.as_deref() == Some(sha.as_str()) {
                    false
                } else {
                    *current = Some(sha);
                    true
                }
            });
        }
        Ok(record)
    }

    /// Claims and completes at most one Job. `false` means the bounded
    /// long-poll returned without work and is not an error.
    pub async fn poll_once(&self) -> Result<bool, EdgeNodeError> {
        self.advertise().await?;
        self.report_worker_state(1, "online");
        if self.activity.is_draining() {
            tokio::time::sleep(Duration::from_millis(250)).await;
            return Ok(false);
        }
        let claim_guard = self.activity.begin_claim();
        if self.activity.is_draining() {
            drop(claim_guard);
            tokio::time::sleep(Duration::from_millis(250)).await;
            return Ok(false);
        }
        let Some(mut command) = self.gateway.claim(&self.credentials, &self.config).await? else {
            return Ok(false);
        };
        let _job_guard = self.activity.begin_job();
        drop(claim_guard);

        // Generic physical tools are at-most-once after execution starts. Keep
        // preflight non-destructive before side_effect_started_at is recorded so
        // an uncovered Edge capability can cleanly escalate back to Cloud.
        let reconcile_safe_transfer = command.tool_name == ARTIFACT_TRANSFER_TOOL_NAME;
        let exec_defers_side_effect_until_spawn = command.tool_name == "exec";
        command = self
            .gateway
            .heartbeat_command(
                &self.credentials,
                &command,
                false,
                Some("local preflight started".to_string()),
                self.config.lease_seconds,
            )
            .await?;
        if command.status == EdgeCommandStatus::CancelRequested {
            self.finish_cancelled_command(&command).await?;
            return Ok(true);
        }

        let (execution_command, provider_local_preauthorized, artifact_channel) =
            match self.prepare_execution_command(&command).await {
                Ok(prepared) => prepared,
                Err(error) => {
                    self.finish_preflight_failure(&command, &error).await?;
                    return Ok(true);
                }
            };
        let internal_stage = artifact_channel.as_ref().map(|channel| match channel {
            PreparedEdgeArtifactChannel::RuntimeToEdge { channel, stage } => {
                crate::artifact::InternalArtifactStage {
                    path: if channel.payload_kind == EdgeArtifactPayloadKind::DirectoryArchive {
                        stage.with_extension("tree")
                    } else {
                        stage.clone()
                    },
                    access: crate::permission::FilesystemAccess::Read,
                }
            }
            PreparedEdgeArtifactChannel::EdgeToRuntime { stage, .. } => {
                crate::artifact::InternalArtifactStage {
                    path: stage.clone(),
                    access: crate::permission::FilesystemAccess::Write,
                }
            }
        });
        let (local_authority_approved, permission_override, delegated_grant) =
            match crate::artifact::CURRENT_INTERNAL_ARTIFACT_STAGE
                .scope(
                    internal_stage.clone(),
                    self.authorize_local_capability(
                        &execution_command,
                        provider_local_preauthorized,
                    ),
                )
                .await
            {
                Ok(EdgeAuthorizationOutcome::Allowed {
                    provider_local_preauthorized,
                    permission_override,
                    durable_grant,
                }) => (
                    provider_local_preauthorized,
                    permission_override,
                    durable_grant,
                ),
                Ok(EdgeAuthorizationOutcome::EscalateToControlPlane(escalation)) => {
                    match self
                        .gateway
                        .escalate_command_approval(&self.credentials, &command, &escalation)
                        .await
                    {
                        Ok(_) => {
                            tracing::info!(
                                execution_job_id = %command.job_id,
                                target_id = %command.target_id,
                                event_code = "edge.approval.escalated_to_control_plane",
                                "Edge Node escalated uncovered capability requirement to the control plane and released its worker"
                            );
                            return Ok(true);
                        }
                        Err(error) => {
                            let msg: EdgeNodeError = format!(
                                "Control plane rejected Edge approval escalation (upgrade the control plane or allow --full-access on Edge): {error}"
                            )
                            .into();
                            self.finish_preflight_failure(&command, &msg).await?;
                            return Ok(true);
                        }
                    }
                }
                Ok(EdgeAuthorizationOutcome::Denied(reason)) => {
                    let msg: EdgeNodeError = reason.into();
                    self.finish_preflight_failure(&command, &msg).await?;
                    return Ok(true);
                }
                Err(error) => {
                    self.finish_preflight_failure(&command, &error).await?;
                    return Ok(true);
                }
            };
        if !reconcile_safe_transfer && !exec_defers_side_effect_until_spawn {
            command = self
                .gateway
                .heartbeat_command(
                    &self.credentials,
                    &command,
                    true,
                    Some("local sandbox and tool execution started".to_string()),
                    self.config.lease_seconds,
                )
                .await?;
            if command.status == EdgeCommandStatus::CancelRequested {
                self.finish_cancelled_command(&command).await?;
                return Ok(true);
            }
        }
        let edge_node_exec = execution_command.tool_name == "exec"
            && serde_json::from_value::<ExecutionRouteSnapshot>(command.route.clone())
                .is_ok_and(|route| route.backend_kind == ExecutionTargetKind::EdgeNode);
        let materialized_secrets = if edge_node_exec {
            let requested_secrets =
                match crate::tool::exec_requested_secret_env(&execution_command.arguments) {
                    Ok(secrets) => secrets,
                    Err(error) => {
                        self.finish_preflight_failure(&command, &error).await?;
                        return Ok(true);
                    }
                };
            if requested_secrets.is_empty() {
                None
            } else {
                match self
                    .gateway
                    .materialize_command_secrets(&self.credentials, &command, &requested_secrets)
                    .await
                {
                    Ok(secrets) => Some(secrets),
                    Err(error) => {
                        self.finish_preflight_failure(&command, &error).await?;
                        return Ok(true);
                    }
                }
            }
        } else {
            None
        };
        let requested_background = if execution_command.tool_name == "exec" {
            match crate::tool::managed_exec_background_request(&execution_command.arguments) {
                Ok(request) => request,
                Err(error) => {
                    let error: EdgeNodeError = error;
                    self.finish_preflight_failure(&command, &error).await?;
                    return Ok(true);
                }
            }
        } else {
            None
        };
        let mut background_lease = if let Some(request) = requested_background.as_ref() {
            match self
                .gateway
                .reserve_background_execution(
                    &self.credentials,
                    &command,
                    &self.config.worker_id,
                    &request.background_source,
                    self.config.lease_seconds,
                )
                .await
            {
                Ok(lease) => Some(lease),
                Err(error) => {
                    self.finish_preflight_failure(&command, &error).await?;
                    return Ok(true);
                }
            }
        } else {
            None
        };
        let edge_background_context = (execution_command.tool_name == "exec").then(|| {
            crate::tool::EdgeBackgroundTaskContext {
                task_id: background_lease.as_ref().map_or_else(
                    || format!("edge-local-background-{}", command.job_id),
                    |lease| lease.job.id.clone(),
                ),
            }
        });
        let (output_tx, output_rx) = tokio::sync::mpsc::channel(64);
        let (output_close_tx, output_close_rx) = tokio::sync::oneshot::channel();
        let output_forwarder = forward_edge_tool_output(
            self.gateway.clone(),
            self.credentials.clone(),
            command.clone(),
            output_rx,
            output_close_rx,
        );
        tokio::pin!(output_forwarder);
        let (side_effect_tx, mut side_effect_rx) = tokio::sync::mpsc::unbounded_channel();
        let execution = crate::tool::CURRENT_EDGE_BACKGROUND_TASK.scope(
            edge_background_context,
            crate::artifact::CURRENT_ARTIFACT_TRANSFER_SIDE_EFFECT.scope(
                side_effect_tx.clone(),
                crate::tool::CURRENT_PHYSICAL_SIDE_EFFECT.scope(
                    side_effect_tx,
                    crate::artifact::CURRENT_INTERNAL_ARTIFACT_STAGE.scope(
                        internal_stage,
                        self.runtime
                            .execute_edge_tool_streaming_with_authority_and_secrets(
                                &execution_command,
                                local_authority_approved,
                                permission_override,
                                delegated_grant,
                                materialized_secrets,
                                Some(output_tx),
                            ),
                    ),
                ),
            ),
        );
        tokio::pin!(execution);
        let mut heartbeat = tokio::time::interval(self.config.heartbeat_interval);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut side_effect_open = true;
        let mut side_effect_recorded = command.side_effect_started_at.is_some();
        let mut execution_result = None;
        let mut output_forwarded = false;
        let mut output_close_tx = Some(output_close_tx);
        loop {
            tokio::select! {
                result = &mut execution, if execution_result.is_none() => {
                    execution_result = Some(result);
                    if let Some(close) = output_close_tx.take() {
                        let _ = close.send(());
                    }
                }
                output_result = &mut output_forwarder, if !output_forwarded => {
                    if let Err(error) = output_result {
                        tracing::warn!(
                            execution_job_id = %command.job_id,
                            %error,
                            event_code = "edge.output.forwarding_failed",
                            "Edge output forwarding failed; preserving command ownership and terminal delivery"
                        );
                    }
                    output_forwarded = true;
                }
                side_effect = side_effect_rx.recv(), if side_effect_open => {
                    let Some(acknowledge) = side_effect else {
                        side_effect_open = false;
                        continue;
                    };
                    // The Artifact backend is blocked on this acknowledgement
                    // immediately before it makes the destination visible.
                    // Persist the remote side-effect boundary first so a
                    // cancelled or crashed Worker can never be replayed as if
                    // publication had not started.
                    if let Some(lease) = background_lease.as_mut() {
                        lease.job = self.gateway.heartbeat_background_execution(
                            &self.credentials,
                            &command.job_id,
                            lease,
                            true,
                            Some(format!(
                                "edge://{}/{}/output",
                                self.credentials.node_id, lease.job.id
                            )),
                            self.config.lease_seconds,
                        ).await?;
                    }
                    command = self.gateway.heartbeat_command(
                        &self.credentials,
                        &command,
                        true,
                        Some("artifact destination publication started".to_string()),
                        self.config.lease_seconds,
                    ).await?;
                    side_effect_recorded = true;
                    let _ = acknowledge.send(());
                }
                _ = heartbeat.tick() => {
                    if let Some(lease) = background_lease.as_mut() {
                        lease.job = self.gateway.heartbeat_background_execution(
                            &self.credentials,
                            &command.job_id,
                            lease,
                            side_effect_recorded,
                            Some(format!(
                                "edge://{}/{}/output",
                                self.credentials.node_id, lease.job.id
                            )),
                            self.config.lease_seconds,
                        ).await?;
                    }
                    command = self.gateway.heartbeat_command(
                        &self.credentials,
                        &command,
                        (!reconcile_safe_transfer && !exec_defers_side_effect_until_spawn)
                            || side_effect_recorded,
                        Some("tool execution in progress".to_string()),
                        self.config.lease_seconds,
                    ).await?;
                    if command.status == EdgeCommandStatus::CancelRequested {
                        // Dropping the Tool future requests cancellation. OS process
                        // tools remain responsible for terminating their managed
                        // process group before their future is released.
                        if let Some(mut lease) = background_lease.take() {
                            lease.job = self.gateway.cancel_background_execution(
                                &self.credentials,
                                &command.job_id,
                                &lease,
                                "parent Edge Command was cancelled before its background receipt was delivered",
                            ).await?;
                            let _ = crate::tool::cancel_edge_background_task(&lease.job.id);
                            let _ = self.gateway.finish_background_execution(
                                &self.credentials,
                                &command.job_id,
                                &lease,
                                -9,
                                String::new(),
                                "\n[Edge background launch was cancelled before receipt delivery]".to_string(),
                            ).await;
                        }
                        self.finish_cancelled_command(&command).await?;
                        return Ok(true);
                    }
                    self.advertise().await?;
                }
            }
            if output_forwarded {
                if let Some(result) = execution_result.take() {
                    let mut succeeded = false;
                    match result {
                        Ok(mut output) => {
                            let mut background_supervisor = None;
                            if let Some(receipt) = edge_background_receipt(&output) {
                                if background_lease.is_none() {
                                    let mut lease = self
                                        .gateway
                                        .reserve_background_execution(
                                            &self.credentials,
                                            &command,
                                            &self.config.worker_id,
                                            &receipt.background_source,
                                            self.config.lease_seconds,
                                        )
                                        .await?;
                                    lease.job = self
                                        .gateway
                                        .heartbeat_background_execution(
                                            &self.credentials,
                                            &command.job_id,
                                            &lease,
                                            true,
                                            Some(format!(
                                                "edge://{}/{}/output",
                                                self.credentials.node_id, lease.job.id
                                            )),
                                            self.config.lease_seconds,
                                        )
                                        .await?;
                                    background_lease = Some(lease);
                                }
                                let lease = background_lease
                                    .take()
                                    .ok_or("Edge background receipt has no durable child lease")?;
                                if requested_background.is_some()
                                    && receipt.local_task_id != lease.job.id
                                {
                                    return Err(format!(
                                        "Edge explicit background receipt task '{}' does not match reserved child '{}'",
                                        receipt.local_task_id, lease.job.id
                                    )
                                    .into());
                                }
                                let mut lease = lease;
                                let snapshot = crate::tool::edge_background_task_snapshot(
                                    &receipt.local_task_id,
                                )
                                .ok_or_else(|| {
                                    format!(
                                        "Edge background receipt '{}' has no physical process owner checkpoint",
                                        receipt.local_task_id
                                    )
                                })?;
                                let progress_ref =
                                    crate::execution::edge_background_process_progress_ref(
                                        &self.credentials.node_id,
                                        snapshot.process_group_id,
                                        &snapshot.artifact_path,
                                    );
                                lease.job = self
                                    .gateway
                                    .heartbeat_background_execution(
                                        &self.credentials,
                                        &command.job_id,
                                        &lease,
                                        true,
                                        Some(progress_ref),
                                        self.config.lease_seconds,
                                    )
                                    .await?;
                                output = rewrite_edge_background_receipt(&output, &lease.job.id)?;
                                background_supervisor = Some((lease, receipt.local_task_id));
                            }
                            let upload_error =
                                if let Some(PreparedEdgeArtifactChannel::EdgeToRuntime {
                                    channel,
                                    stage,
                                }) = artifact_channel.as_ref()
                                {
                                    match prepare_edge_artifact_upload(stage, &output, channel)
                                        .await
                                    {
                                        Ok((upload_path, upload_channel)) => self
                                            .gateway
                                            .upload_artifact(
                                                &self.credentials,
                                                &command,
                                                &upload_path,
                                                &upload_channel,
                                            )
                                            .await
                                            .err(),
                                        Err(error) => Some(error),
                                    }
                                } else {
                                    None
                                };
                            if let Some(error) = upload_error {
                                self.gateway
                                    .finish_command(
                                        &self.credentials,
                                        &command,
                                        EdgeCommandStatus::Failed,
                                        None,
                                        Some(format!("Artifact upload failed: {error}")),
                                    )
                                    .await?;
                            } else {
                                succeeded = true;
                                self.gateway
                                    .finish_command(
                                        &self.credentials,
                                        &command,
                                        EdgeCommandStatus::Succeeded,
                                        Some(output),
                                        None,
                                    )
                                    .await?;
                                if let Some((lease, local_task_id)) = background_supervisor {
                                    let bg_guard = self.activity.begin_background();
                                    let gateway = self.gateway.clone();
                                    let credentials = self.credentials.clone();
                                    let job_id = command.job_id.clone();
                                    let lease_seconds = self.config.lease_seconds;
                                    let heartbeat_interval = self.config.heartbeat_interval;
                                    tokio::spawn(async move {
                                        let _bg_guard = bg_guard;
                                        supervise_edge_background_task(
                                            gateway,
                                            credentials,
                                            job_id,
                                            lease,
                                            local_task_id,
                                            lease_seconds,
                                            heartbeat_interval,
                                        )
                                        .await;
                                    });
                                }
                            }
                        }
                        Err(error) => {
                            if let Some(lease) = background_lease.take() {
                                let _ = self
                                    .gateway
                                    .finish_background_execution(
                                        &self.credentials,
                                        &command.job_id,
                                        &lease,
                                        -1,
                                        String::new(),
                                        format!("\n[Edge background spawn failed: {error}]"),
                                    )
                                    .await;
                            }
                            self.gateway
                                .finish_command(
                                    &self.credentials,
                                    &command,
                                    EdgeCommandStatus::Failed,
                                    None,
                                    Some(error.to_string()),
                                )
                                .await?;
                        }
                    }
                    // Preserve partial stages after a transport failure so a
                    // recovered deterministic Job resumes instead of sending
                    // the prefix again. Successful publication can be swept.
                    if succeeded {
                        if let Some(channel) = artifact_channel.as_ref() {
                            cleanup_edge_artifact_stages(channel.stage()).await;
                        }
                    }
                    return Ok(true);
                }
            }
        }
    }

    async fn finish_preflight_failure(
        &self,
        command: &EdgeCommandRecord,
        error: &EdgeNodeError,
    ) -> Result<(), EdgeNodeError> {
        self.gateway
            .finish_command(
                &self.credentials,
                command,
                EdgeCommandStatus::Failed,
                None,
                Some(format!("Edge local preflight failed: {error}")),
            )
            .await?;
        Ok(())
    }

    async fn finish_cancelled_command(
        &self,
        command: &EdgeCommandRecord,
    ) -> Result<(), EdgeNodeError> {
        self.gateway
            .finish_command(
                &self.credentials,
                command,
                EdgeCommandStatus::Cancelled,
                None,
                Some("cancelled by cloud control plane".to_string()),
            )
            .await?;
        Ok(())
    }

    async fn prepare_execution_command(
        &self,
        command: &EdgeCommandRecord,
    ) -> Result<(EdgeCommandRecord, bool, Option<PreparedEdgeArtifactChannel>), EdgeNodeError> {
        if self.config.lock_workspace
            && matches!(
                command.tool_name.as_str(),
                crate::computer_use::TOOL | crate::host_tools::BROWSER_USE
            )
        {
            return Err("a workspace-locked Edge cannot access the desktop".into());
        }
        if command.tool_name == ARTIFACT_TRANSFER_TOOL_NAME {
            let channel = edge_artifact_data_channel_from_route(&command.route)?;
            let routes: ArtifactTransferRouteSnapshot =
                serde_json::from_value(command.route.clone())?;
            if routes.source.backend_kind == ExecutionTargetKind::ManagedSsh
                || routes.destination.backend_kind == ExecutionTargetKind::ManagedSsh
            {
                if channel.is_some() {
                    return Err(
                        "Edge proxy Managed SSH v1 does not accept a Runtime byte channel".into(),
                    );
                }
                let prepared = prepare_edge_proxy_artifact_transfer_command(
                    command,
                    &self.credentials.node_id,
                )?;
                // The transfer dispatcher below performs the exact local
                // filesystem/network approval. Avoid asking twice through the
                // generic Tool preflight, whose route shape is single-target.
                return Ok((prepared, true, None));
            }
            let stage = if channel.is_some() {
                Some(
                    self.runtime
                        .artifact_transfer_stages()
                        .prepare_stage_path(&command.job_id, ArtifactTransferStageKind::EdgeLocal)
                        .await?,
                )
            } else {
                None
            };
            if let (Some(channel), Some(stage)) = (channel.as_ref(), stage.as_ref()) {
                if channel.direction == EdgeArtifactDataDirection::RuntimeToEdge {
                    self.gateway
                        .download_artifact(&self.credentials, command, stage, channel)
                        .await?;
                }
            }
            let materialized_stage = match (channel.as_ref(), stage.as_ref()) {
                (Some(channel), Some(stage))
                    if channel.direction == EdgeArtifactDataDirection::RuntimeToEdge
                        && channel.payload_kind == EdgeArtifactPayloadKind::DirectoryArchive =>
                {
                    let tree = stage.with_extension("tree");
                    materialize_edge_directory_archive(stage, &tree).await?;
                    Some(tree)
                }
                _ => None,
            };
            let prepared = prepare_edge_local_artifact_transfer_command(
                command,
                &self.credentials.node_id,
                channel.as_ref(),
                materialized_stage.as_deref().or(stage.as_deref()),
            )?;
            let artifact_channel = match (channel, stage) {
                (Some(channel), Some(stage))
                    if channel.direction == EdgeArtifactDataDirection::RuntimeToEdge =>
                {
                    Some(PreparedEdgeArtifactChannel::RuntimeToEdge { channel, stage })
                }
                (Some(channel), Some(stage)) => {
                    Some(PreparedEdgeArtifactChannel::EdgeToRuntime { channel, stage })
                }
                _ => None,
            };
            return Ok((prepared, false, artifact_channel));
        }
        let route: ExecutionRouteSnapshot = serde_json::from_value(command.route.clone())?;
        if route.target_id != command.target_id
            || route.provider_node_id.as_deref() != Some(self.credentials.node_id.as_str())
        {
            return Err(format!(
                "frozen Route for Edge Command '{}' is inconsistent with Target/Provider",
                command.job_id
            )
            .into());
        }
        match route.backend_kind {
            ExecutionTargetKind::EdgeNode => Ok((command.clone(), false, None)),
            ExecutionTargetKind::ManagedSsh => {
                let endpoint_ref = route
                    .endpoint_ref
                    .as_deref()
                    .ok_or("Managed SSH Route is missing endpoint_ref")?;
                let endpoint = ManagedSshEndpoint::load(endpoint_ref)?;
                if command.tool_name != "exec" {
                    return Err(format!(
                        "Managed SSH v1 supports only exec; Target '{}' received unsupported tool '{}'",
                        command.target_id, command.tool_name
                    )
                    .into());
                }
                let mut prepared = command.clone();
                prepared.arguments = prepare_managed_ssh_exec_arguments(
                    endpoint_ref,
                    &endpoint,
                    &command.target_id,
                    &command.arguments,
                )?;
                Ok((prepared, true, None))
            }
            other => Err(format!(
                "Edge Node cannot serve a Route with backend_kind='{}'",
                other.as_str()
            )
            .into()),
        }
    }

    async fn authorize_local_capability(
        &self,
        command: &EdgeCommandRecord,
        provider_local_preauthorized: bool,
    ) -> Result<EdgeAuthorizationOutcome, EdgeNodeError> {
        if provider_local_preauthorized {
            return Ok(EdgeAuthorizationOutcome::Allowed {
                provider_local_preauthorized: true,
                permission_override: None,
                durable_grant: None,
            });
        }
        let authority: Option<EdgeExecutionAuthority> = command
            .route
            .get(EDGE_EXECUTION_AUTHORITY_KEY)
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;

        if authority.as_ref().is_some_and(|auth| auth.full_access) && !self.config.lock_workspace {
            let permission_override = Some(EdgePermissionOverride {
                mode: PermissionMode::FullAccess,
                enforce_protected_paths: true,
            });
            match self
                .runtime
                .edge_tool_approval_requirement_with_override(command, permission_override.clone())
            {
                Ok(None) => {
                    return Ok(EdgeAuthorizationOutcome::Allowed {
                        provider_local_preauthorized: false,
                        permission_override,
                        durable_grant: None,
                    });
                }
                Ok(Some(requirement)) => {
                    let edge_policy_digest = crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE
                        .sync_scope(permission_override.clone(), || {
                            self.runtime.execution_policy_digest()
                        });
                    return Ok(EdgeAuthorizationOutcome::EscalateToControlPlane(
                        EdgeApprovalEscalation {
                            requirement,
                            edge_policy_digest,
                            workspace_root: self
                                .runtime
                                .execution_workspace_root()
                                .to_string_lossy()
                                .into_owned(),
                            escalated_at: Utc::now(),
                        },
                    ));
                }
                Err(error) => return Ok(EdgeAuthorizationOutcome::Denied(error.to_string())),
            }
        }

        let (requirement, permission_override_for_exec) =
            match self.runtime.edge_tool_approval_requirement(command) {
                Ok(None) => {
                    let workspace = self.runtime.execution_workspace_root();
                    let secret_requirement = if command.tool_name == "exec"
                        && serde_json::from_value::<ExecutionRouteSnapshot>(command.route.clone())
                            .is_ok_and(|route| route.backend_kind == ExecutionTargetKind::EdgeNode)
                    {
                        crate::tool::edge_exec_secret_requirement(&command.arguments, &workspace)?
                    } else {
                        None
                    };
                    let Some(secret_requirement) = secret_requirement else {
                        return Ok(EdgeAuthorizationOutcome::Allowed {
                            provider_local_preauthorized: false,
                            permission_override: None,
                            durable_grant: None,
                        });
                    };
                    (secret_requirement, None)
                }
                Ok(Some(requirement)) => (requirement, None),
                Err(error) => {
                    if self.config.lock_workspace {
                        return Ok(EdgeAuthorizationOutcome::Denied(error.to_string()));
                    }
                    // Even if local config defaulted to `ApprovalPolicy::Never` (e.g.
                    // an older service receipt), let RequestApproval compute the
                    // canonical requirement so Cloud grants & escalation still work.
                    let request_override = EdgePermissionOverride {
                        mode: PermissionMode::RequestApproval,
                        enforce_protected_paths: true,
                    };
                    match self.runtime.edge_tool_approval_requirement_with_override(
                        command,
                        Some(request_override.clone()),
                    ) {
                        Ok(None) => {
                            return Ok(EdgeAuthorizationOutcome::Allowed {
                                provider_local_preauthorized: false,
                                permission_override: None,
                                durable_grant: None,
                            });
                        }
                        Ok(Some(requirement)) => (requirement, Some(request_override)),
                        Err(_) => return Ok(EdgeAuthorizationOutcome::Denied(error.to_string())),
                    }
                }
            };

        if self.config.lock_workspace {
            return Ok(EdgeAuthorizationOutcome::Denied(format!(
                "Edge node is locked to its workspace (--lock-workspace) and refuses out-of-workspace capability: {}",
                requirement.justification
            )));
        }

        let edge_policy_digest = crate::permission::CURRENT_EDGE_PERMISSION_OVERRIDE
            .sync_scope(permission_override_for_exec.clone(), || {
                self.runtime.execution_policy_digest()
            });
        let scope = edge_execution_scope_from_route(&command.route)?;
        let route: ExecutionRouteSnapshot = serde_json::from_value(command.route.clone())?;
        let capability = requirement.action.lease_capability();
        let capabilities = reusable_capabilities(&requirement.action, &requirement.requested);
        let policy_digest =
            capability_lease_policy_digest(&edge_policy_digest, &route.policy_digest);
        if requirement.requested_scope != crate::approval::ApprovalScope::Once
            && requirement.requested.secret_env.is_empty()
            && self.local_leases.covers(
                &scope,
                &command.target_id,
                &capability,
                &capabilities,
                &requirement.requested,
                &policy_digest,
            )
        {
            return Ok(EdgeAuthorizationOutcome::Allowed {
                provider_local_preauthorized: true,
                permission_override: permission_override_for_exec,
                durable_grant: None,
            });
        }

        let workspace_root = self.runtime.execution_workspace_root();
        if authority.as_ref().is_some_and(|auth| {
            cloud_authority_covers_requirement(auth, &requirement, &workspace_root)
        }) {
            let cloud_grant = authority
                .as_ref()
                .and_then(|auth| auth.approval_grant.as_ref())
                .expect("covered grant");
            return Ok(EdgeAuthorizationOutcome::Allowed {
                provider_local_preauthorized: false,
                permission_override: permission_override_for_exec,
                durable_grant: Some(DurableApprovalGrant {
                    approval_id: cloud_grant.approval_id.clone(),
                    grant_id: cloud_grant.grant_id.clone(),
                    policy_digest: edge_policy_digest,
                    action: requirement.action,
                    requested: requirement.requested,
                }),
            });
        }

        Ok(EdgeAuthorizationOutcome::EscalateToControlPlane(
            EdgeApprovalEscalation {
                requirement,
                edge_policy_digest,
                workspace_root: workspace_root.to_string_lossy().into_owned(),
                escalated_at: Utc::now(),
            },
        ))
    }

    /// Persistent outbound loop with bounded exponential reconnect backoff.
    /// A clean shutdown signal interrupts both long-poll and local execution;
    /// the cloud reconciler then applies the same side-effect-boundary rules
    /// used for process crashes and network loss.
    pub async fn run_until_shutdown(
        self,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> Result<(), EdgeNodeError> {
        let mut failures = 0_u32;
        loop {
            if *shutdown.borrow() {
                return Ok(());
            }
            let poll = self.poll_once();
            tokio::pin!(poll);
            let result = tokio::select! {
                result = &mut poll => result,
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return Ok(());
                    }
                    continue;
                }
            };
            match result {
                Ok(_) => failures = 0,
                Err(error) => {
                    if let Some(revoked) = error.downcast_ref::<EdgeNodeRevoked>() {
                        eprintln!(
                            "MORPHZ_EDGE_REVOKED:node_id={} {}",
                            self.credentials.node_id, revoked.detail
                        );
                        tracing::error!(
                            event_code = "edge.node.revoked",
                            detail = %revoked.detail,
                            "Edge Node registration was revoked on the server; stopping worker"
                        );
                        return Err(error);
                    }
                    let delay = if error.downcast_ref::<EdgeRuntimeSleeping>().is_some() {
                        // Not a heartbeat ACK and not a successful claim. Quiet,
                        // bounded polling reconnects promptly after user/timer work.
                        failures = 0;
                        self.report_worker_state(2, "sleeping");
                        2
                    } else {
                        failures = failures.saturating_add(1);
                        let delay = 1_u64.checked_shl(failures.min(6)).unwrap_or(60).min(60);
                        self.report_worker_state(3, "retrying");
                        tracing::warn!(event_code = "edge.connection_or_execution.retrying", %error, delay_seconds = delay, "Edge Node connection or execution failed; retrying with backoff");
                        delay
                    };
                    let base_ms = delay.saturating_mul(1000);
                    let jitter_ms =
                        u64::from(Utc::now().timestamp_subsec_nanos() % 250).saturating_mul(delay);
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(base_ms.saturating_add(jitter_ms))) => {}
                        changed = shutdown.changed() => {
                            if changed.is_err() || *shutdown.borrow() {
                                return Ok(());
                            }
                        }
                    }
                }
            }
        }
    }
}

enum EdgeAuthorizationOutcome {
    Allowed {
        provider_local_preauthorized: bool,
        permission_override: Option<EdgePermissionOverride>,
        durable_grant: Option<DurableApprovalGrant>,
    },
    EscalateToControlPlane(EdgeApprovalEscalation),
    Denied(String),
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let mut prefix = path.to_path_buf();
    let mut suffix = Vec::new();
    while let Some(name) = prefix.file_name() {
        suffix.push(name.to_os_string());
        if !prefix.pop() {
            break;
        }
        if let Ok(mut canon) = std::fs::canonicalize(&prefix) {
            for component in suffix.into_iter().rev() {
                canon.push(component);
            }
            return canon;
        }
    }
    path.to_path_buf()
}

fn root_covers_canonical(granted_root: &Path, required_root: &Path, workspace_root: &Path) -> bool {
    if required_root.starts_with(granted_root) {
        return true;
    }
    if granted_root.is_absolute()
        && !granted_root.starts_with(workspace_root)
        && !canonicalize_best_effort(granted_root).starts_with(workspace_root)
    {
        let canonical_grant = canonicalize_best_effort(granted_root);
        if required_root.starts_with(&canonical_grant) {
            return true;
        }
    }
    false
}

pub(crate) fn cloud_authority_covers_requirement(
    authority: &EdgeExecutionAuthority,
    requirement: &ApprovalRequirement,
    workspace_root: &Path,
) -> bool {
    let Some(grant) = authority.approval_grant.as_ref() else {
        return false;
    };
    let action_matches = match (&grant.action, &requirement.action) {
        (
            ApprovalAction::Shell {
                command: granted_command,
                cwd: granted_cwd,
            },
            ApprovalAction::Shell { command, cwd },
        ) => {
            let resolve_cwd = |dir: &Path| {
                if dir.is_relative() {
                    canonicalize_best_effort(&workspace_root.join(dir))
                } else {
                    canonicalize_best_effort(dir)
                }
            };
            let canonical_granted_cwd = resolve_cwd(granted_cwd);
            let canonical_req_cwd = resolve_cwd(cwd);
            granted_command == command && canonical_granted_cwd == canonical_req_cwd
        }
        (
            ApprovalAction::ToolOperation {
                tool: granted_tool,
                operation: granted_operation,
                target: granted_target,
            },
            ApprovalAction::ToolOperation {
                tool,
                operation,
                target,
            },
        ) => {
            granted_tool == tool
                && (granted_operation == operation
                    || (!matches!(
                        tool.as_str(),
                        crate::computer_use::TOOL | crate::host_tools::BROWSER_USE
                    ) && granted_operation == "execute_on_remote_target"))
                && (granted_target.is_none()
                    || granted_target == target
                    || granted_target
                        .as_deref()
                        .zip(target.as_deref())
                        .is_some_and(|(g, r)| root_covers_canonical(g, r, workspace_root)))
        }
        (
            ApprovalAction::ToolOperation {
                tool: granted_tool,
                operation: granted_operation,
                target: granted_target,
            },
            ApprovalAction::Shell { cwd, .. },
        ) => {
            granted_tool == "exec"
                && granted_operation == "execute_on_remote_target"
                && requirement.requested.secret_env.is_empty()
                && granted_target
                    .as_deref()
                    .is_none_or(|g| g == cwd || root_covers_canonical(g, cwd, workspace_root))
        }
        _ => false,
    };
    if !action_matches {
        return false;
    }
    if requirement.requested.network && !grant.requested.network {
        return false;
    }
    if !requirement
        .requested
        .secret_env
        .iter()
        .all(|name| grant.requested.secret_env.contains(name))
    {
        return false;
    }
    if !requirement.requested.read_roots.iter().all(|req| {
        grant
            .requested
            .read_roots
            .iter()
            .any(|g| root_covers_canonical(g, req, workspace_root))
            || grant
                .requested
                .write_roots
                .iter()
                .any(|g| root_covers_canonical(g, req, workspace_root))
    }) {
        return false;
    }
    if !requirement.requested.write_roots.iter().all(|req| {
        grant
            .requested
            .write_roots
            .iter()
            .any(|g| root_covers_canonical(g, req, workspace_root))
    }) {
        return false;
    }
    true
}

fn prepare_edge_proxy_artifact_transfer_command(
    command: &EdgeCommandRecord,
    node_id: &str,
) -> Result<EdgeCommandRecord, EdgeNodeError> {
    let routes: ArtifactTransferRouteSnapshot = serde_json::from_value(command.route.clone())?;
    let belongs_to_node = |route: &ExecutionRouteSnapshot| {
        matches!(
            route.backend_kind,
            ExecutionTargetKind::EdgeNode | ExecutionTargetKind::ManagedSsh
        ) && route.provider_node_id.as_deref() == Some(node_id)
    };
    if command.provider_node_id != node_id
        || !belongs_to_node(&routes.source)
        || !belongs_to_node(&routes.destination)
        || (routes.source.backend_kind != ExecutionTargetKind::ManagedSsh
            && routes.destination.backend_kind != ExecutionTargetKind::ManagedSsh)
    {
        return Err(format!(
            "Edge Artifact proxy Command '{}' is not an authoritative Route for the current Node",
            command.job_id
        )
        .into());
    }
    let scope = edge_execution_scope_from_route(&command.route)?;
    let localize_route = |mut route: ExecutionRouteSnapshot| {
        route.provider_node_id = None;
        if route.backend_kind == ExecutionTargetKind::EdgeNode {
            route.target_id = DEFAULT_EXECUTION_TARGET_ID.to_string();
            route.backend_kind = ExecutionTargetKind::InProcessLocal;
            route.endpoint_ref = None;
        }
        route
    };
    let localized = ArtifactTransferRouteSnapshot {
        source: localize_route(routes.source.clone()),
        destination: localize_route(routes.destination.clone()),
    };
    let mut request = transfer_request_from_tool_arguments(
        &command.arguments,
        format!("transfer:{}", command.job_id),
    )?;
    if request.source.target_id != routes.source.target_id
        || request.destination.target_id != routes.destination.target_id
    {
        return Err("Edge Artifact proxy request does not match the frozen Route".into());
    }
    request.source.target_id = localized.source.target_id.clone();
    request.destination.target_id = localized.destination.target_id.clone();

    let mut route = serde_json::to_value(&localized)?;
    route
        .as_object_mut()
        .ok_or("Edge Artifact proxy Route must be an object")?
        .insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(scope)?,
        );
    if let Some(authority) = command.route.get(EDGE_EXECUTION_AUTHORITY_KEY).cloned() {
        route
            .as_object_mut()
            .ok_or("Edge Artifact proxy Route must be an object")?
            .insert(EDGE_EXECUTION_AUTHORITY_KEY.to_string(), authority);
    }
    let mut prepared = command.clone();
    prepared.target_id = localized.destination.target_id.clone();
    prepared.arguments = execution_arguments_from_transfer_request(&request)?;
    prepared.route = route;
    Ok(prepared)
}

/// Localize the cloud-authoritative dual Target route into the Edge Node's
/// own execution namespace.  The remote Target IDs remain frozen in the
/// cloud-side Job/Receipt; the physical Tool only ever sees `target-default`
/// and is therefore authorized by the Edge Node's existing PermissionBroker.
fn prepare_edge_local_artifact_transfer_command(
    command: &EdgeCommandRecord,
    node_id: &str,
    channel: Option<&EdgeArtifactDataChannel>,
    stage: Option<&Path>,
) -> Result<EdgeCommandRecord, EdgeNodeError> {
    let routes: ArtifactTransferRouteSnapshot = serde_json::from_value(command.route.clone())?;
    let edge_route = match channel.map(|channel| channel.direction) {
        None if routes.source.backend_kind == ExecutionTargetKind::EdgeNode
            && routes.destination.backend_kind == ExecutionTargetKind::EdgeNode
            && routes.source.target_id == routes.destination.target_id =>
        {
            &routes.source
        }
        Some(EdgeArtifactDataDirection::RuntimeToEdge)
            if (routes.source.backend_kind == ExecutionTargetKind::InProcessLocal
                || routes.source.backend_kind == ExecutionTargetKind::EdgeNode)
                && routes.destination.backend_kind == ExecutionTargetKind::EdgeNode =>
        {
            &routes.destination
        }
        Some(EdgeArtifactDataDirection::EdgeToRuntime)
            if routes.source.backend_kind == ExecutionTargetKind::EdgeNode
                && (routes.destination.backend_kind == ExecutionTargetKind::InProcessLocal
                    || routes.destination.backend_kind == ExecutionTargetKind::EdgeNode) =>
        {
            &routes.source
        }
        _ => {
            return Err(format!(
                "dual Routes for Edge Artifact Command '{}' are inconsistent with the data channel",
                command.job_id
            )
            .into())
        }
    };
    if edge_route.target_id != command.target_id
        || edge_route.provider_node_id.as_deref() != Some(node_id)
        || command.provider_node_id != node_id
    {
        return Err(format!(
            "Edge Artifact Command '{}' is not an authoritative Route for the current Node",
            command.job_id
        )
        .into());
    }

    let scope = edge_execution_scope_from_route(&command.route)?;
    let mut request = transfer_request_from_tool_arguments(
        &command.arguments,
        format!("transfer:{}", command.job_id),
    )?;
    if request.source.target_id != routes.source.target_id
        || request.destination.target_id != routes.destination.target_id
    {
        return Err(format!(
            "request location for Edge Artifact Command '{}' is inconsistent with the frozen Route",
            command.job_id
        )
        .into());
    }
    match channel.map(|channel| channel.direction) {
        None => {
            request.source.target_id = DEFAULT_EXECUTION_TARGET_ID.to_string();
            request.destination.target_id = DEFAULT_EXECUTION_TARGET_ID.to_string();
        }
        Some(EdgeArtifactDataDirection::RuntimeToEdge) => {
            let stage = stage.ok_or("Runtime-to-Edge Artifact Command is missing a local stage")?;
            request.source = ArtifactLocation {
                target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
                workspace_identity: None,
                path: stage.to_string_lossy().into_owned(),
            };
            request.destination.target_id = DEFAULT_EXECUTION_TARGET_ID.to_string();
            // File payload bytes are the logical Artifact. A directory payload
            // is only a transport archive, so retain the caller's logical
            // precondition and let the local directory Tool validate it.
            if channel.is_some_and(|value| value.payload_kind == EdgeArtifactPayloadKind::File) {
                request.expected_source_digest =
                    channel.and_then(|value| value.expected_digest.clone());
            }
        }
        Some(EdgeArtifactDataDirection::EdgeToRuntime) => {
            let stage = stage.ok_or("Edge-to-Runtime Artifact Command is missing a local stage")?;
            request.source.target_id = DEFAULT_EXECUTION_TARGET_ID.to_string();
            request.destination = ArtifactLocation {
                target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
                workspace_identity: None,
                path: stage.to_string_lossy().into_owned(),
            };
            request.overwrite = ArtifactOverwritePolicy::Replace;
        }
    }

    let mut local_route = serde_json::to_value(edge_route)?;
    let object = local_route
        .as_object_mut()
        .ok_or("Edge local Route must be encoded as a JSON object")?;
    object.insert(
        "target_id".to_string(),
        serde_json::Value::String(DEFAULT_EXECUTION_TARGET_ID.to_string()),
    );
    object.insert(
        EDGE_EXECUTION_SCOPE_KEY.to_string(),
        serde_json::to_value(scope)?,
    );
    if let Some(authority) = command.route.get(EDGE_EXECUTION_AUTHORITY_KEY).cloned() {
        object.insert(EDGE_EXECUTION_AUTHORITY_KEY.to_string(), authority);
    }

    let mut prepared = command.clone();
    prepared.arguments = execution_arguments_from_transfer_request(&request)?;
    prepared.route = local_route;
    Ok(prepared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifact::{ArtifactLocation, ArtifactOverwritePolicy, ArtifactTransferRequest};
    use axum::{
        body::{to_bytes, Body},
        extract::{Path as AxumPath, State},
        http::{HeaderMap, StatusCode},
        response::{IntoResponse, Response},
        routing::{get, post},
        Json, Router,
    };
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn sleeping_gateway_is_not_a_successful_claim_or_an_authentication_failure() {
        let sleeping =
            r#"{"error":"edge_runtime_sleeping","admission":"not_accepted","retryable":true}"#;
        let response = reqwest::Response::from(
            axum::http::Response::builder()
                .status(503)
                .body(sleeping)
                .unwrap(),
        );
        let error = decode_response::<serde_json::Value>(response)
            .await
            .unwrap_err();
        assert!(error.downcast_ref::<EdgeRuntimeSleeping>().is_some());
        for status in [400, 401, 403, 429, 502] {
            assert!(!is_runtime_sleep_response(
                StatusCode::from_u16(status).unwrap(),
                sleeping.as_bytes()
            ));
        }
        for body in [
            r#"{"error":"runtime_response_lost","admission":"unknown","retryable":true}"#,
            r#"{"error":"edge_runtime_sleeping","admission":"unknown","retryable":true}"#,
            r#"{"error":"edge_runtime_sleeping"}"#,
            "not json",
        ] {
            assert!(!is_runtime_sleep_response(
                StatusCode::SERVICE_UNAVAILABLE,
                body.as_bytes()
            ));
        }
        assert!(is_runtime_sleep_response(
            StatusCode::SERVICE_UNAVAILABLE,
            br#"{"error":"runtime_parking","retryable":true}"#
        ));
    }

    #[tokio::test]
    async fn edge_revocation_uses_error_codes_and_node_scope_not_display_copy() {
        for (status, body, node_lifecycle, revoked) in [
            (404, r#"{"error":"edge_node_route_not_found"}"#, false, true),
            (
                403,
                r#"{"error":{"code":"edge_node_revoked","message":"Device retired"}}"#,
                false,
                true,
            ),
            (
                404,
                r#"{"error":{"code":"not_found","message":"Execution Node 不存在或已撤销"}}"#,
                true,
                true,
            ),
            (403, r#"{"error":{"code":"forbidden"}}"#, true, true),
            (
                404,
                r#"{"error":{"code":"not_found","message":"Target not found"}}"#,
                false,
                false,
            ),
            (
                503,
                r#"{"message":"Last known state: node revoked"}"#,
                true,
                false,
            ),
            (404, r#"{"error":"cell_not_active_on_node"}"#, true, false),
            (403, "<html>Cloudflare challenge</html>", true, false),
            (404, "<html>404 Not Found</html>", true, false),
        ] {
            let response = reqwest::Response::from(
                axum::http::Response::builder()
                    .status(status)
                    .body(body)
                    .unwrap(),
            );
            let error = decode_response_with_scope::<serde_json::Value>(response, node_lifecycle)
                .await
                .unwrap_err();
            assert_eq!(
                error.downcast_ref::<EdgeNodeRevoked>().is_some(),
                revoked,
                "{status}, node lifecycle: {node_lifecycle}: {error}"
            );
        }

        let transient_cell_res = reqwest::Response::from(
            axum::http::Response::builder()
                .status(404)
                .body(r#"{"error":"cell_not_active_on_node"}"#)
                .unwrap(),
        );
        let transient_cell_err =
            decode_response_with_scope::<serde_json::Value>(transient_cell_res, true)
                .await
                .unwrap_err();
        assert!(transient_cell_err
            .downcast_ref::<EdgeNodeRevoked>()
            .is_none());
        assert!(transient_cell_err
            .downcast_ref::<EdgeRetryableGatewayError>()
            .is_some());

        let fence_header_res = reqwest::Response::from(
            axum::http::Response::builder()
                .status(404)
                .header("x-morphz-node-fence-error", "1")
                .body(r#"{"error":{"code":"not_found"}}"#)
                .unwrap(),
        );
        let fence_header_err =
            decode_response_with_scope::<serde_json::Value>(fence_header_res, true)
                .await
                .unwrap_err();
        assert!(fence_header_err.downcast_ref::<EdgeNodeRevoked>().is_none());
        assert!(fence_header_err
            .downcast_ref::<EdgeRetryableGatewayError>()
            .is_some());
    }

    #[tokio::test]
    async fn node_revoked_404_stops_worker_and_401_clears_cached_token_with_retry() {
        let identity = generate_device_identity().unwrap();
        let credentials = EdgeNodeCredentials {
            server_url: "http://127.0.0.1".to_string(),
            node_id: "node-resilience-test".to_string(),
            device_key_fingerprint: identity.fingerprint,
            device_public_key: identity.public_key,
            device_private_key_pkcs8: identity.private_key_pkcs8,
        };

        let challenge_calls = Arc::new(AtomicUsize::new(0));
        let heartbeat_calls = Arc::new(AtomicUsize::new(0));
        let finish_calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/api/edge/nodes/:id/challenge",
                post({
                    let challenge_calls = challenge_calls.clone();
                    move || {
                        let challenge_calls = challenge_calls.clone();
                        async move {
                            let n = challenge_calls.fetch_add(1, Ordering::SeqCst);
                            if n >= 2 {
                                return (
                                    StatusCode::NOT_FOUND,
                                    Json(serde_json::json!({
                                        "error": "edge_node_route_not_found",
                                        "message": "node revoked"
                                    })),
                                )
                                    .into_response();
                            }
                            Json(serde_json::json!({
                                "challenge_id": format!("chl-{n}"),
                                "nonce": "nonce-1",
                                "expires_at": Utc::now() + chrono::Duration::minutes(5)
                            }))
                            .into_response()
                        }
                    }
                }),
            )
            .route(
                "/api/edge/nodes/:id/connect",
                post(|| async move {
                    Json(serde_json::json!({
                        "token": "fresh-tok",
                        "expires_at": Utc::now() + chrono::Duration::minutes(15)
                    }))
                }),
            )
            .route(
                "/api/edge/nodes/:id/heartbeat",
                post({
                    let heartbeat_calls = heartbeat_calls.clone();
                    move || {
                        let heartbeat_calls = heartbeat_calls.clone();
                        async move {
                            let n = heartbeat_calls.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                return (
                                    StatusCode::UNAUTHORIZED,
                                    Json(serde_json::json!({
                                        "error": "unauthorized",
                                        "message": "expired connection token"
                                    })),
                                )
                                    .into_response();
                            }
                            let now = Utc::now();
                            Json(ExecutionNodeRecord {
                                id: "node-resilience-test".to_string(),
                                revision: 1,
                                owner_principal_id: "principal-1".to_string(),
                                name: "test".to_string(),
                                status: crate::memory::ExecutionNodeStatus::Online,
                                device_key_fingerprint: "fp".to_string(),
                                device_public_key: "pub".to_string(),
                                protocol_version: 1,
                                platform: None,
                                capabilities: Vec::new(),
                                metadata: serde_json::json!({}),
                                created_at: now,
                                updated_at: now,
                                last_seen_at: Some(now),
                            })
                            .into_response()
                        }
                    }
                }),
            )
            .route(
                "/api/edge/nodes/:id/jobs/:job_id/finish",
                post({
                    let finish_calls = finish_calls.clone();
                    move || {
                        let finish_calls = finish_calls.clone();
                        async move {
                            let n = finish_calls.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                return (
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    Json(serde_json::json!({
                                        "error": "upstream_unavailable",
                                        "message": "transient 503"
                                    })),
                                )
                                    .into_response();
                            }
                            let now = Utc::now();
                            Json(EdgeCommandRecord {
                                job_id: "job-1".to_string(),
                                revision: 2,
                                target_id: "target-1".to_string(),
                                provider_node_id: "node-resilience-test".to_string(),
                                tool_name: "read".to_string(),
                                arguments: "{}".to_string(),
                                route: serde_json::json!({}),
                                status: EdgeCommandStatus::Succeeded,
                                claimed_by: Some("w-1".to_string()),
                                claim_token: Some("claim-1".to_string()),
                                lease_expires_at: None,
                                heartbeat_at: Some(now),
                                side_effect_started_at: None,
                                progress: None,
                                output: Some("ok".to_string()),
                                error: None,
                                created_at: now,
                                updated_at: now,
                                finished_at: Some(now),
                            })
                            .into_response()
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let creds = EdgeNodeCredentials {
            server_url: format!("http://{addr}"),
            ..credentials
        };
        let client = EdgeGatewayClient::new(&creds.server_url).unwrap();
        let ad = EdgeNodeAdvertisement {
            platform: None,
            capabilities: Vec::new(),
            metadata: serde_json::json!({}),
            targets: Vec::new(),
        };

        // Heartbeat gets 401 on attempt 0 -> clears cached token -> re-challenges -> succeeds on attempt 1.
        let record = client.heartbeat_node(&creds, &ad).await.unwrap();
        assert_eq!(record.id, "node-resilience-test");
        assert_eq!(challenge_calls.load(Ordering::SeqCst), 2);
        assert_eq!(heartbeat_calls.load(Ordering::SeqCst), 2);

        // finish_command gets 503 on attempt 0 -> retries -> succeeds on attempt 1.
        let now = Utc::now();
        let cmd = EdgeCommandRecord {
            job_id: "job-1".to_string(),
            revision: 1,
            target_id: "target-1".to_string(),
            provider_node_id: "node-resilience-test".to_string(),
            tool_name: "read".to_string(),
            arguments: "{}".to_string(),
            route: serde_json::json!({}),
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("w-1".to_string()),
            claim_token: Some("claim-1".to_string()),
            lease_expires_at: None,
            heartbeat_at: Some(now),
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };
        let finished = client
            .finish_command(
                &creds,
                &cmd,
                EdgeCommandStatus::Succeeded,
                Some("ok".to_string()),
                None,
            )
            .await
            .unwrap();
        assert_eq!(finished.status, EdgeCommandStatus::Succeeded);
        assert_eq!(finish_calls.load(Ordering::SeqCst), 2);

        // Revoked 404 challenge classifies as EdgeCredentialCheck::Revoked and EdgeNodeRevoked.
        client.clear_connection().await;
        let check = client.verify_credentials(&creds).await;
        assert!(
            matches!(check, EdgeCredentialCheck::Revoked(_)),
            "got {check:?}"
        );

        server.abort();
    }

    #[test]
    fn missing_edge_credentials_explain_the_pairing_action() {
        let temp = tempfile::TempDir::new().unwrap();
        let missing = temp.path().join("edge/credentials.json");
        let error = match EdgeNodeCredentials::load(&missing) {
            Ok(_) => panic!("missing credentials unexpectedly loaded"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("not paired yet"), "{error}");
        assert!(error.contains("morphz-edge pair"), "{error}");
        assert!(error.contains(&missing.display().to_string()), "{error}");
    }

    struct EdgeWorkerTestClient;

    #[async_trait::async_trait]
    impl crate::llm::Client for EdgeWorkerTestClient {
        async fn create_completion(
            &self,
            _messages: Vec<crate::llm::Message>,
            _tools: Vec<crate::llm::ToolDefinition>,
        ) -> Result<crate::llm::Response, Box<dyn std::error::Error + Send + Sync>> {
            Err("Edge worker execution test does not evaluate a model".into())
        }
    }

    #[derive(Clone)]
    struct EdgeWorkerGatewayState {
        node: ExecutionNodeRecord,
        queued: Arc<tokio::sync::Mutex<VecDeque<EdgeCommandRecord>>>,
        active: Arc<tokio::sync::Mutex<HashMap<String, EdgeCommandRecord>>>,
        finished: Arc<tokio::sync::Mutex<Vec<EdgeCommandRecord>>>,
        output_sequence: Arc<AtomicUsize>,
        command_heartbeats: Arc<AtomicUsize>,
        background_jobs: Arc<tokio::sync::Mutex<HashMap<String, ExecutionJobRecord>>>,
        background_finished: Arc<tokio::sync::Mutex<Vec<ExecutionJobRecord>>>,
    }

    async fn test_worker_node_heartbeat(
        State(state): State<EdgeWorkerGatewayState>,
        Json(_command): Json<ExecutionNodeHeartbeatCommand>,
    ) -> Json<ExecutionNodeRecord> {
        Json(state.node)
    }

    async fn test_worker_claim(
        State(state): State<EdgeWorkerGatewayState>,
        Json(_claim): Json<ClaimEdgeCommand>,
    ) -> Response {
        let Some(command) = state.queued.lock().await.pop_front() else {
            return StatusCode::NO_CONTENT.into_response();
        };
        state
            .active
            .lock()
            .await
            .insert(command.job_id.clone(), command.clone());
        Json(serde_json::json!({ "job": command })).into_response()
    }

    async fn test_worker_command_heartbeat(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, job_id)): AxumPath<(String, String)>,
        Json(heartbeat): Json<HeartbeatEdgeCommand>,
    ) -> Response {
        let mut active = state.active.lock().await;
        let command = active.get_mut(&job_id).unwrap();
        assert_eq!(command.revision, heartbeat.expected_revision);
        command.revision += 1;
        command.heartbeat_at = Some(Utc::now());
        command.lease_expires_at =
            Some(Utc::now() + chrono::Duration::seconds(heartbeat.lease_seconds as i64));
        if heartbeat.side_effect_started && command.side_effect_started_at.is_none() {
            command.side_effect_started_at = Some(Utc::now());
        }
        command.progress = heartbeat.progress;
        state.command_heartbeats.fetch_add(1, Ordering::SeqCst);
        Json(command.clone()).into_response()
    }

    async fn test_worker_append_output(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, job_id)): AxumPath<(String, String)>,
        Json(command): Json<AppendEdgeOutputCommand>,
    ) -> Json<crate::memory::EdgeCommandOutputChunk> {
        // Model a slow central consumer so a chatty foreground process can
        // fill the bounded local channel. Command heartbeats must remain
        // independent of this forwarding backpressure.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let sequence = state.output_sequence.fetch_add(1, Ordering::SeqCst) as u64 + 1;
        Json(crate::memory::EdgeCommandOutputChunk {
            job_id,
            sequence,
            stream: command.stream,
            text: command.text,
            created_at: Utc::now(),
        })
    }

    async fn test_worker_finish(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, job_id)): AxumPath<(String, String)>,
        Json(finish): Json<FinishEdgeCommand>,
    ) -> Json<EdgeCommandRecord> {
        let mut active = state.active.lock().await;
        let mut command = active.remove(&job_id).unwrap();
        assert_eq!(command.revision, finish.expected_revision);
        command.revision += 1;
        command.status = finish.status;
        command.output = finish.output;
        command.error = finish.error;
        command.updated_at = Utc::now();
        command.finished_at = Some(command.updated_at);
        drop(active);
        state.finished.lock().await.push(command.clone());
        Json(command)
    }

    async fn test_worker_reserve_background(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, parent_job_id)): AxumPath<(String, String)>,
        Json(reserve): Json<ReserveEdgeBackgroundExecutionCommand>,
    ) -> Json<EdgeBackgroundExecutionLease> {
        let now = Utc::now();
        let task_id = format!("background-{parent_job_id}");
        let job = ExecutionJobRecord {
            id: task_id.clone(),
            revision: 2,
            activation_id: format!("activation-{parent_job_id}"),
            thread_id: "thread-a".to_string(),
            agent_id: "agent-a".to_string(),
            context_id: "context-a".to_string(),
            session_id: "session-a".to_string(),
            initiating_principal_id: Some("principal-a".to_string()),
            target_id: "target-edge-background".to_string(),
            tool_call_id: format!("{parent_job_id}:background"),
            tool_name: "exec/background".to_string(),
            request: serde_json::json!({
                "background_source": reserve.background_source,
            }),
            status: crate::memory::ExecutionJobStatus::Running,
            retry_safety: crate::memory::ExecutionRetrySafety::ReconcileRequired,
            claimed_by: Some(reserve.worker_id),
            claim_token: Some(reserve.child_claim_token.clone()),
            lease_expires_at: Some(now + chrono::Duration::seconds(30)),
            heartbeat_at: Some(now),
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
            started_at: Some(now),
            updated_at: now,
            finished_at: None,
        };
        state
            .background_jobs
            .lock()
            .await
            .insert(task_id, job.clone());
        Json(EdgeBackgroundExecutionLease {
            job,
            claim_token: reserve.child_claim_token,
        })
    }

    async fn test_worker_heartbeat_background(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, _parent_job_id, task_id)): AxumPath<(String, String, String)>,
        Json(heartbeat): Json<HeartbeatEdgeBackgroundExecutionCommand>,
    ) -> Json<ExecutionJobRecord> {
        let mut jobs = state.background_jobs.lock().await;
        let job = jobs.get_mut(&task_id).unwrap();
        assert_eq!(job.revision, heartbeat.expected_revision);
        assert_eq!(
            job.claim_token.as_deref(),
            Some(heartbeat.claim_token.as_str())
        );
        job.revision += 1;
        job.heartbeat_at = Some(Utc::now());
        job.lease_expires_at = Some(Utc::now() + chrono::Duration::seconds(30));
        if heartbeat.side_effect_started && job.side_effect_started_at.is_none() {
            job.side_effect_started_at = Some(Utc::now());
        }
        job.progress_ref = heartbeat.progress_ref;
        Json(job.clone())
    }

    async fn test_worker_finish_background(
        State(state): State<EdgeWorkerGatewayState>,
        AxumPath((_node_id, _parent_job_id, task_id)): AxumPath<(String, String, String)>,
        Json(finish): Json<FinishEdgeBackgroundExecutionCommand>,
    ) -> Json<serde_json::Value> {
        let mut jobs = state.background_jobs.lock().await;
        let job = jobs.get_mut(&task_id).unwrap();
        assert_eq!(
            job.claim_token.as_deref(),
            Some(finish.claim_token.as_str())
        );
        job.revision += 1;
        job.status = if finish.exit_code == 0 {
            crate::memory::ExecutionJobStatus::Succeeded
        } else {
            crate::memory::ExecutionJobStatus::Failed
        };
        job.exit_code = Some(finish.exit_code);
        job.finished_at = Some(Utc::now());
        job.updated_at = job.finished_at.unwrap();
        state.background_finished.lock().await.push(job.clone());
        Json(serde_json::json!({ "committed": true }))
    }

    fn edge_worker_test_command(
        job_id: &str,
        node_id: &str,
        target_id: &str,
        arguments: serde_json::Value,
    ) -> EdgeCommandRecord {
        let mut route = serde_json::to_value(ExecutionRouteSnapshot {
            route_id: format!("route:{target_id}:r1"),
            target_id: target_id.to_string(),
            target_revision: 1,
            provider_node_id: Some(node_id.to_string()),
            backend_kind: ExecutionTargetKind::EdgeNode,
            endpoint_ref: None,
            policy_digest: "edge-worker-test-policy".to_string(),
        })
        .unwrap();
        route.as_object_mut().unwrap().insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(scope()).unwrap(),
        );
        let now = Utc::now();
        EdgeCommandRecord {
            job_id: job_id.to_string(),
            revision: 1,
            target_id: target_id.to_string(),
            provider_node_id: node_id.to_string(),
            tool_name: "exec".to_string(),
            arguments: arguments.to_string(),
            route,
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("edge-worker-test".to_string()),
            claim_token: Some(format!("claim-{job_id}")),
            lease_expires_at: Some(now + chrono::Duration::seconds(1)),
            heartbeat_at: Some(now),
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        }
    }

    #[derive(Clone)]
    struct InterruptedArtifactUploadState {
        job_id: String,
        expected_digest: String,
        expected_size: u64,
        stored: Arc<tokio::sync::Mutex<Vec<u8>>>,
        offsets: Arc<tokio::sync::Mutex<Vec<u64>>>,
        attempts: Arc<AtomicUsize>,
    }

    async fn inspect_interrupted_artifact_upload(
        State(state): State<InterruptedArtifactUploadState>,
    ) -> impl IntoResponse {
        let offset = state.stored.lock().await.len() as u64;
        Json(EdgeArtifactUploadStatus {
            job_id: state.job_id,
            offset,
            completed: offset == state.expected_size,
        })
    }

    async fn receive_interrupted_artifact_upload(
        State(state): State<InterruptedArtifactUploadState>,
        headers: HeaderMap,
        body: Body,
    ) -> Response {
        let offset = headers
            .get("x-morphz-artifact-offset")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap();
        state.offsets.lock().await.push(offset);
        let bytes = to_bytes(body, usize::MAX).await.unwrap();
        let mut stored = state.stored.lock().await;
        if offset != stored.len() as u64 {
            return StatusCode::CONFLICT.into_response();
        }
        if state.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            // Simulate a network/server failure after a durable prefix has
            // arrived. The Edge client must inspect the authoritative offset
            // and seek its source instead of appending the whole file again.
            let retained = (bytes.len() / 2).max(1);
            stored.extend_from_slice(&bytes[..retained]);
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        stored.extend_from_slice(&bytes);
        if stored.len() as u64 != state.expected_size {
            return StatusCode::CONFLICT.into_response();
        }
        Json(EdgeArtifactUploadReceipt {
            job_id: state.job_id,
            content_digest: state.expected_digest,
            size_bytes: state.expected_size,
        })
        .into_response()
    }

    fn scope() -> EdgeExecutionScope {
        EdgeExecutionScope {
            principal_id: "principal-a".to_string(),
            agent_id: "agent-a".to_string(),
            context_id: "context-a".to_string(),
            session_id: "session-a".to_string(),
            thread_id: "thread-a".to_string(),
            objective_id: None,
        }
    }

    #[tokio::test]
    async fn parent_output_drain_is_bounded_by_buffer_not_background_sender_lifetime() {
        let (output_tx, mut output_rx) = tokio::sync::mpsc::channel(4);
        output_tx
            .send(crate::tool::ToolOutputChunk {
                stream: crate::memory::EdgeOutputStream::Stdout,
                text: "before-background-receipt".to_string(),
            })
            .await
            .unwrap();
        let background_monitor_sender = output_tx.clone();

        let buffered = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            close_and_drain_buffered_tool_output(&mut output_rx),
        )
        .await
        .expect("Edge parent drain waited for a background monitor sender to close");

        assert_eq!(buffered.len(), 1);
        assert_eq!(buffered[0].text, "before-background-receipt");
        assert!(
            background_monitor_sender
                .send(crate::tool::ToolOutputChunk {
                    stream: crate::memory::EdgeOutputStream::Stdout,
                    text: "after-background-receipt".to_string(),
                })
                .await
                .is_err(),
            "closed parent receiver must reject post-receipt stream chunks"
        );
    }

    #[tokio::test]
    async fn edge_worker_detaches_two_services_and_runs_sibling_before_background_exit() {
        let workspace = tempfile::TempDir::new().unwrap();
        let database = crate::test_sqlite::TempSqliteDb::new().unwrap();
        let release_first = workspace.path().join("release-first-service");
        let release_second = workspace.path().join("release-second-service");
        let first_completed = workspace.path().join("first-service-completed");
        let second_completed = workspace.path().join("second-service-completed");
        let sibling_completed = workspace.path().join("sibling-completed");
        let foreground_completed = workspace.path().join("foreground-completed");
        let node_id = "node-edge-background";
        let target_id = "target-edge-background";
        let foreground_literal =
            crate::tool::powershell_test_literal(foreground_completed.display().to_string());
        let release_first_literal =
            crate::tool::powershell_test_literal(release_first.display().to_string());
        let release_second_literal =
            crate::tool::powershell_test_literal(release_second.display().to_string());
        let first_completed_literal =
            crate::tool::powershell_test_literal(first_completed.display().to_string());
        let second_completed_literal =
            crate::tool::powershell_test_literal(second_completed.display().to_string());
        let sibling_literal =
            crate::tool::powershell_test_literal(sibling_completed.display().to_string());
        let foreground_command = crate::tool::platform_test_shell_command(
            format!(
                "dd if=/dev/zero bs=16384 count=96 2>/dev/null; sleep 0.15; printf foreground; touch '{}'",
                foreground_completed.display()
            ),
            format!(
                "[Console]::Out.Write(('0' * (16384 * 96))); Start-Sleep -Milliseconds 150; [Console]::Out.Write('foreground'); New-Item -ItemType File -Force -Path '{foreground_literal}' | Out-Null"
            ),
        );
        let first_service_command = crate::tool::platform_test_shell_command(
            format!(
                "i=0; while [ ! -f '{}' ] && [ \"$i\" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done; touch '{}'",
                release_first.display(),
                first_completed.display()
            ),
            format!(
                "$i=0; while (-not (Test-Path -LiteralPath '{release_first_literal}') -and $i -lt 250) {{ Start-Sleep -Milliseconds 20; $i++ }}; New-Item -ItemType File -Force -Path '{first_completed_literal}' | Out-Null"
            ),
        );
        let second_service_command = crate::tool::platform_test_shell_command(
            format!(
                "i=0; while [ ! -f '{}' ] && [ \"$i\" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done; touch '{}'",
                release_second.display(),
                second_completed.display()
            ),
            format!(
                "$i=0; while (-not (Test-Path -LiteralPath '{release_second_literal}') -and $i -lt 250) {{ Start-Sleep -Milliseconds 20; $i++ }}; New-Item -ItemType File -Force -Path '{second_completed_literal}' | Out-Null"
            ),
        );
        let sibling_command = crate::tool::platform_test_shell_command(
            format!("touch '{}'", sibling_completed.display()),
            format!("New-Item -ItemType File -Force -Path '{sibling_literal}' | Out-Null"),
        );
        let foreground_wait_ms = if cfg!(windows) { 8_000 } else { 1_000 };
        let sibling_wait_ms = if cfg!(windows) { 5_000 } else { 1_000 };
        let commands = VecDeque::from([
            edge_worker_test_command(
                "edge-preflight-failure",
                node_id,
                target_id,
                serde_json::json!({
                    "command": "sleep 1 & echo unsafe-sibling",
                    "cwd": workspace.path()
                }),
            ),
            edge_worker_test_command(
                "edge-long-foreground",
                node_id,
                target_id,
                serde_json::json!({
                    "command": foreground_command,
                    "cwd": workspace.path(),
                    "wait_ms": foreground_wait_ms
                }),
            ),
            edge_worker_test_command(
                "edge-background-parent-1",
                node_id,
                target_id,
                serde_json::json!({
                    "command": first_service_command,
                    "cwd": workspace.path(),
                    "wait_ms": 10,
                    "keep_running": true
                }),
            ),
            edge_worker_test_command(
                "edge-background-parent-2",
                node_id,
                target_id,
                serde_json::json!({
                    "command": second_service_command,
                    "cwd": workspace.path(),
                    "background": true,
                    "keep_running": true
                }),
            ),
            edge_worker_test_command(
                "edge-quick-sibling",
                node_id,
                target_id,
                serde_json::json!({
                    "command": sibling_command,
                    "cwd": workspace.path(),
                    "wait_ms": sibling_wait_ms
                }),
            ),
        ]);
        let now = Utc::now();
        let state = EdgeWorkerGatewayState {
            node: ExecutionNodeRecord {
                id: node_id.to_string(),
                revision: 1,
                owner_principal_id: "principal-a".to_string(),
                name: "Edge background test node".to_string(),
                status: crate::memory::ExecutionNodeStatus::Online,
                device_key_fingerprint: "test-fingerprint".to_string(),
                device_public_key: "test-public-key".to_string(),
                protocol_version: 1,
                platform: Some("test-unix".to_string()),
                capabilities: vec!["exec".to_string()],
                metadata: serde_json::json!({"test": true}),
                created_at: now,
                updated_at: now,
                last_seen_at: Some(now),
            },
            queued: Arc::new(tokio::sync::Mutex::new(commands)),
            active: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            finished: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            output_sequence: Arc::new(AtomicUsize::new(0)),
            command_heartbeats: Arc::new(AtomicUsize::new(0)),
            background_jobs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            background_finished: Arc::new(tokio::sync::Mutex::new(Vec::new())),
        };
        let app = Router::new()
            .route(
                "/api/edge/nodes/:node_id/heartbeat",
                post(test_worker_node_heartbeat),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/claim",
                post(test_worker_claim),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
                post(test_worker_command_heartbeat),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/output",
                post(test_worker_append_output),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/finish",
                post(test_worker_finish),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/reserve",
                post(test_worker_reserve_background),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/:task_id/heartbeat",
                post(test_worker_heartbeat_background),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/background/:task_id/finish",
                post(test_worker_finish_background),
            )
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let mut config = crate::config::AppConfig::default();
        config.permissions.mode = crate::permission::PermissionMode::FullAccess;
        config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
        config.background_task.artifact_dir = workspace
            .path()
            .join("artifacts")
            .to_string_lossy()
            .into_owned();
        config.background_task.timeout_notify_enabled = false;
        let runtime = MorphzRuntime::builder(config, Arc::new(EdgeWorkerTestClient))
            .database_path(database.path().to_string_lossy())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let gateway = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
        *gateway.connection.write().await = Some(ExecutionNodeConnection {
            token: "edge-worker-test-connection".to_string(),
            expires_at: Utc::now() + chrono::Duration::minutes(5),
        });
        let credentials = EdgeNodeCredentials {
            server_url: format!("http://{address}"),
            node_id: node_id.to_string(),
            device_key_fingerprint: "unused".to_string(),
            device_public_key: "unused".to_string(),
            device_private_key_pkcs8: "unused".to_string(),
        };
        let advertisement = EdgeNodeAdvertisement {
            platform: Some("test-unix".to_string()),
            capabilities: vec!["exec".to_string()],
            metadata: serde_json::json!({"test": true}),
            targets: vec![ExecutionTargetRegistration {
                id: target_id.to_string(),
                owner_principal_id: None,
                provider_node_id: Some(node_id.to_string()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Edge background test target".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("test-unix".to_string()),
                workspace_root: Some(workspace.path().to_string_lossy().into_owned()),
                capabilities: vec!["exec".to_string()],
                metadata: serde_json::json!({"test": true}),
                policy_digest: "edge-worker-test-policy".to_string(),
                last_seen_at: Some(Utc::now()),
            }],
        };
        let worker = EdgeNodeWorker::new(
            gateway,
            credentials,
            advertisement,
            runtime.clone(),
            EdgeWorkerConfig {
                worker_id: "edge-worker-test".to_string(),
                lease_seconds: 2,
                claim_wait_seconds: 1,
                heartbeat_interval: std::time::Duration::from_millis(25),
                lock_workspace: false,
            },
        );

        for expected_job in [
            "edge-preflight-failure",
            "edge-long-foreground",
            "edge-background-parent-1",
            "edge-background-parent-2",
            "edge-quick-sibling",
        ] {
            // Keep the harness deadline distinct from the exercised
            // `wait_ms=1_000` boundary. Using the same one-second deadline for
            // both made the test depend on which timer won under CI load,
            // instead of testing whether the worker kept renewing its lease.
            let harness_deadline = if cfg!(windows) {
                // A debug Windows build needs longer to forward the 1.5 MiB
                // high-output fixture through the local HTTP gateway. The
                // exercised lease remains two seconds and its independent
                // heartbeat count below still proves it was renewed.
                std::time::Duration::from_secs(12)
            } else {
                std::time::Duration::from_secs(3)
            };
            tokio::time::timeout(harness_deadline, worker.poll_once())
                .await
                .unwrap_or_else(|_| {
                    panic!("Edge parent command '{expected_job}' occupied its lease")
                })
                .unwrap();
        }
        assert!(sibling_completed.exists());
        assert!(foreground_completed.exists());
        assert!(
            !first_completed.exists() && !second_completed.exists(),
            "background services ended before the sibling command proved worker availability"
        );
        tokio::fs::write(&release_first, b"release").await.unwrap();
        tokio::fs::write(&release_second, b"release").await.unwrap();

        let finished = state.finished.lock().await.clone();
        assert_eq!(finished.len(), 5);
        assert_eq!(finished[0].job_id, "edge-preflight-failure");
        assert_eq!(finished[0].status, EdgeCommandStatus::Failed);
        assert!(finished[0].side_effect_started_at.is_none());
        assert!(finished[0]
            .error
            .as_deref()
            .is_some_and(|error| error.contains("cannot safely normalize")));
        for (index, expected_job) in [
            "edge-long-foreground",
            "edge-background-parent-1",
            "edge-background-parent-2",
            "edge-quick-sibling",
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(finished[index + 1].job_id, expected_job);
            assert_eq!(finished[index + 1].status, EdgeCommandStatus::Succeeded);
        }
        let first_receipt: serde_json::Value =
            serde_json::from_str(finished[2].output.as_deref().unwrap()).unwrap();
        let second_receipt: serde_json::Value =
            serde_json::from_str(finished[3].output.as_deref().unwrap()).unwrap();
        assert_eq!(first_receipt["execution"], "background");
        assert_eq!(second_receipt["execution"], "background");
        let task_ids = [
            first_receipt["task_id"].as_str().unwrap().to_string(),
            second_receipt["task_id"].as_str().unwrap().to_string(),
        ];

        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !first_completed.exists() || !second_completed.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Edge background services did not continue after their parent receipts");
        let terminal_jobs = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let terminals = state.background_finished.lock().await.clone();
                if terminals.len() == task_ids.len() {
                    break terminals;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Edge background terminal Jobs were not durably recorded");
        assert_eq!(terminal_jobs.len(), 2);
        for task_id in &task_ids {
            let terminal_job = terminal_jobs
                .iter()
                .find(|job| job.id == *task_id)
                .expect("central terminal Edge background Job");
            assert_eq!(
                terminal_jobs
                    .iter()
                    .filter(|job| job.id == *task_id)
                    .count(),
                1,
                "one Edge background exit must have exactly one central terminal Job"
            );
            let checkpoint: serde_json::Value = serde_json::from_str(
                terminal_job
                    .progress_ref
                    .as_deref()
                    .expect("Edge background process checkpoint"),
            )
            .unwrap();
            assert_eq!(checkpoint["kind"], "edge_background_process");
            assert_eq!(checkpoint["node_id"], node_id);
            assert!(checkpoint["process_group_id"]
                .as_i64()
                .is_some_and(|pgid| pgid > 1));
            assert!(checkpoint["artifact_path"]
                .as_str()
                .is_some_and(|path| !path.is_empty()));
            assert_eq!(
                crate::execution::execution_job_process_group_id(terminal_job),
                None,
                "the central Runtime must not treat an Edge PID namespace as local"
            );
            assert!(runtime.get_execution_job(task_id).await.unwrap().is_none());
        }
        let local_terminal_events = runtime
            .query_events(crate::memory::QueryFilter {
                topic: Some("chat/tool_output".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(
            local_terminal_events.iter().all(|event| event
                .payload
                .get("task_id")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|task_id| !task_ids.iter().any(|value| value == task_id))),
            "Edge-local Runtime must not duplicate central background terminal facts"
        );
        assert!(
            state.command_heartbeats.load(Ordering::SeqCst) >= 8,
            "long foreground execution and sibling commands must keep renewing their Edge leases"
        );
        server.abort();
    }

    #[tokio::test]
    async fn edge_artifact_upload_resumes_from_the_server_offset_after_interruption() {
        let temp = tempfile::TempDir::new().unwrap();
        let source = temp.path().join("resumable.bin");
        let bytes = (0..(384 * 1024 + 37))
            .map(|index| (index % 251) as u8)
            .collect::<Vec<_>>();
        tokio::fs::write(&source, &bytes).await.unwrap();
        let (size_bytes, content_digest) = hash_edge_file(&source).await.unwrap();
        let state = InterruptedArtifactUploadState {
            job_id: "edge-resumable-upload".to_string(),
            expected_digest: content_digest.clone(),
            expected_size: size_bytes,
            stored: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            offsets: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            attempts: Arc::new(AtomicUsize::new(0)),
        };
        let app = Router::new()
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/artifact/upload",
                get(inspect_interrupted_artifact_upload).put(receive_interrupted_artifact_upload),
            )
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
        *client.connection.write().await = Some(ExecutionNodeConnection {
            token: "test-connection".to_string(),
            expires_at: Utc::now() + chrono::Duration::minutes(5),
        });
        let credentials = EdgeNodeCredentials {
            server_url: format!("http://{address}"),
            node_id: "node-a".to_string(),
            device_key_fingerprint: "unused".to_string(),
            device_public_key: "unused".to_string(),
            device_private_key_pkcs8: "unused".to_string(),
        };
        let now = Utc::now();
        let command = EdgeCommandRecord {
            job_id: state.job_id.clone(),
            revision: 1,
            target_id: "target-edge".to_string(),
            provider_node_id: credentials.node_id.clone(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            arguments: "{}".to_string(),
            route: serde_json::json!({}),
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("worker-a".to_string()),
            claim_token: Some("claim-a".to_string()),
            lease_expires_at: Some(now + chrono::Duration::minutes(1)),
            heartbeat_at: Some(now),
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };
        let receipt = client
            .upload_artifact(
                &credentials,
                &command,
                &source,
                &EdgeArtifactDataChannel {
                    direction: EdgeArtifactDataDirection::EdgeToRuntime,
                    payload_kind: EdgeArtifactPayloadKind::File,
                    expected_digest: Some(content_digest.clone()),
                    size_bytes: Some(size_bytes),
                    max_size_bytes: None,
                },
            )
            .await
            .unwrap();
        server.abort();

        assert_eq!(receipt.content_digest, content_digest);
        assert_eq!(receipt.size_bytes, size_bytes);
        assert_eq!(*state.stored.lock().await, bytes);
        let offsets = state.offsets.lock().await.clone();
        assert_eq!(offsets.len(), 2);
        assert_eq!(offsets[0], 0);
        assert!(offsets[1] > 0 && offsets[1] < size_bytes);
    }

    #[test]
    fn provider_local_lease_is_thread_target_and_policy_scoped() {
        let store = EdgeLocalCapabilityLeaseStore {
            path: None,
            leases: Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        let requested = CapabilityDelta {
            network: true,
            read_roots: vec![PathBuf::from("/workspace")],
            ..CapabilityDelta::default()
        };
        let capabilities = vec!["network".to_string(), "filesystem.read".to_string()];
        store
            .grant(EdgeLocalCapabilityLease {
                id: "lease-a".to_string(),
                principal_id: "principal-a".to_string(),
                agent_id: "agent-a".to_string(),
                session_id: "session-a".to_string(),
                thread_id: "thread-a".to_string(),
                scope: CapabilityLeaseScope::Thread,
                scope_id: "thread-a".to_string(),
                target_id: "target-a".to_string(),
                capability: "exec".to_string(),
                capabilities: capabilities.clone(),
                requested: requested.clone(),
                policy_digest: "policy-a".to_string(),
                issued_at: Utc::now(),
                expires_at: Utc::now() + chrono::Duration::minutes(5),
                revoked_at: None,
            })
            .unwrap();
        assert!(store.covers(
            &scope(),
            "target-a",
            "exec",
            &capabilities,
            &requested,
            "policy-a"
        ));
        let mut other_thread = scope();
        other_thread.thread_id = "thread-b".to_string();
        assert!(!store.covers(
            &other_thread,
            "target-a",
            "exec",
            &capabilities,
            &requested,
            "policy-a"
        ));
        assert!(!store.covers(
            &scope(),
            "target-b",
            "exec",
            &capabilities,
            &requested,
            "policy-a"
        ));
        assert!(!store.covers(
            &scope(),
            "target-a",
            "exec",
            &capabilities,
            &requested,
            "policy-b"
        ));
        assert!(store.revoke("lease-a").unwrap());
        assert!(!store.covers(
            &scope(),
            "target-a",
            "exec",
            &capabilities,
            &requested,
            "policy-a"
        ));
    }

    #[test]
    fn provider_local_scoped_directory_lease_reuses_across_tools_without_crossing_scope() {
        let store = EdgeLocalCapabilityLeaseStore {
            path: None,
            leases: Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        let project_root = PathBuf::from("/workspace/projects/new-app");
        let granted = CapabilityDelta {
            write_roots: vec![project_root.clone()],
            ..CapabilityDelta::default()
        };
        let capabilities = vec![
            "filesystem.read".to_string(),
            "filesystem.write".to_string(),
        ];
        let now = Utc::now();
        store
            .grant(EdgeLocalCapabilityLease {
                id: "lease-session-directory".to_string(),
                principal_id: "principal-a".to_string(),
                agent_id: "originating-agent".to_string(),
                session_id: "session-a".to_string(),
                thread_id: "originating-thread".to_string(),
                scope: CapabilityLeaseScope::Session,
                scope_id: "session-a".to_string(),
                target_id: "target-a".to_string(),
                capability: "exec".to_string(),
                capabilities: capabilities.clone(),
                requested: granted.clone(),
                policy_digest: "policy-a".to_string(),
                issued_at: now,
                expires_at: now + chrono::Duration::minutes(5),
                revoked_at: None,
            })
            .unwrap();
        let requested_write = CapabilityDelta {
            write_roots: vec![project_root.join("src")],
            ..CapabilityDelta::default()
        };
        let mut same_session = scope();
        same_session.agent_id = "delegated-agent".to_string();
        same_session.thread_id = "later-thread".to_string();
        assert!(store.covers(
            &same_session,
            "target-a",
            "write:create",
            &capabilities,
            &requested_write,
            "policy-a"
        ));
        let mut other_session = same_session.clone();
        other_session.session_id = "session-b".to_string();
        assert!(!store.covers(
            &other_session,
            "target-a",
            "edit:edit",
            &capabilities,
            &requested_write,
            "policy-a"
        ));

        store
            .grant(EdgeLocalCapabilityLease {
                id: "lease-objective-directory".to_string(),
                principal_id: "principal-a".to_string(),
                agent_id: "originating-agent".to_string(),
                session_id: "session-a".to_string(),
                thread_id: "originating-thread".to_string(),
                scope: CapabilityLeaseScope::Objective,
                scope_id: "objective-a".to_string(),
                target_id: "target-a".to_string(),
                capability: "exec".to_string(),
                capabilities: capabilities.clone(),
                requested: granted,
                policy_digest: "policy-a".to_string(),
                issued_at: now,
                expires_at: now + chrono::Duration::minutes(5),
                revoked_at: None,
            })
            .unwrap();
        other_session.objective_id = Some("objective-a".to_string());
        assert!(store.covers(
            &other_session,
            "target-a",
            "edit:edit",
            &capabilities,
            &requested_write,
            "policy-a"
        ));
        other_session.objective_id = Some("objective-b".to_string());
        assert!(!store.covers(
            &other_session,
            "target-a",
            "edit:edit",
            &capabilities,
            &requested_write,
            "policy-a"
        ));
    }

    #[test]
    fn edge_local_artifact_transfer_is_localized_without_losing_authority() {
        let now = Utc::now();
        let route = ExecutionRouteSnapshot {
            route_id: "route:target-edge:r3".to_string(),
            target_id: "target-edge".to_string(),
            target_revision: 3,
            provider_node_id: Some("node-a".to_string()),
            backend_kind: ExecutionTargetKind::EdgeNode,
            endpoint_ref: None,
            policy_digest: "edge-policy".to_string(),
        };
        let routes = ArtifactTransferRouteSnapshot {
            source: route.clone(),
            destination: route,
        };
        let request = ArtifactTransferRequest {
            transfer_id: "transfer-a".to_string(),
            source: ArtifactLocation {
                target_id: "target-edge".to_string(),
                workspace_identity: Some("workspace-a".to_string()),
                path: "input/source.bin".to_string(),
            },
            destination: ArtifactLocation {
                target_id: "target-edge".to_string(),
                workspace_identity: Some("workspace-a".to_string()),
                path: "output/destination.bin".to_string(),
            },
            overwrite: ArtifactOverwritePolicy::Deny,
            expected_source_digest: None,
            media_type: Some("application/octet-stream".to_string()),
            origin: None,
        };
        let mut route_value = serde_json::to_value(routes).unwrap();
        route_value.as_object_mut().unwrap().insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(scope()).unwrap(),
        );
        let command = EdgeCommandRecord {
            job_id: "job-a".to_string(),
            revision: 1,
            target_id: "target-edge".to_string(),
            provider_node_id: "node-a".to_string(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            arguments: execution_arguments_from_transfer_request(&request).unwrap(),
            route: route_value,
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("worker-a".to_string()),
            claim_token: Some("claim-a".to_string()),
            lease_expires_at: None,
            heartbeat_at: None,
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };

        let prepared =
            prepare_edge_local_artifact_transfer_command(&command, "node-a", None, None).unwrap();
        let localized =
            transfer_request_from_tool_arguments(&prepared.arguments, "unused").unwrap();
        assert_eq!(localized.transfer_id, "transfer-a");
        assert_eq!(localized.source.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(localized.destination.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(localized.source.path, "input/source.bin");
        assert_eq!(localized.destination.path, "output/destination.bin");
        assert_eq!(
            edge_execution_scope_from_route(&prepared.route).unwrap(),
            scope()
        );
        let local_route: ExecutionRouteSnapshot =
            serde_json::from_value(prepared.route.clone()).unwrap();
        assert_eq!(local_route.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert!(
            prepare_edge_local_artifact_transfer_command(&command, "node-b", None, None).is_err()
        );
    }

    #[test]
    fn runtime_edge_channels_localize_only_the_edge_physical_boundary() {
        let now = Utc::now();
        let local = ExecutionRouteSnapshot {
            route_id: "route:target-default:r1".to_string(),
            target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
            target_revision: 1,
            provider_node_id: None,
            backend_kind: ExecutionTargetKind::InProcessLocal,
            endpoint_ref: None,
            policy_digest: "runtime-policy".to_string(),
        };
        let edge = ExecutionRouteSnapshot {
            route_id: "route:target-edge:r2".to_string(),
            target_id: "target-edge".to_string(),
            target_revision: 2,
            provider_node_id: Some("node-a".to_string()),
            backend_kind: ExecutionTargetKind::EdgeNode,
            endpoint_ref: None,
            policy_digest: "edge-policy".to_string(),
        };
        let request = ArtifactTransferRequest {
            transfer_id: "transfer-cross".to_string(),
            source: ArtifactLocation {
                target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
                workspace_identity: None,
                path: "/runtime/source.bin".to_string(),
            },
            destination: ArtifactLocation {
                target_id: "target-edge".to_string(),
                workspace_identity: None,
                path: "edge/destination.bin".to_string(),
            },
            overwrite: ArtifactOverwritePolicy::Deny,
            expected_source_digest: Some(format!("sha256:{}", "a".repeat(64))),
            media_type: None,
            origin: None,
        };
        let routes = ArtifactTransferRouteSnapshot {
            source: local,
            destination: edge,
        };
        let mut route_value = serde_json::to_value(routes).unwrap();
        route_value.as_object_mut().unwrap().insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(scope()).unwrap(),
        );
        let channel = EdgeArtifactDataChannel {
            direction: EdgeArtifactDataDirection::RuntimeToEdge,
            payload_kind: EdgeArtifactPayloadKind::File,
            expected_digest: request.expected_source_digest.clone(),
            size_bytes: Some(7),
            max_size_bytes: None,
        };
        crate::execution_target::attach_edge_artifact_data_channel(&mut route_value, &channel)
            .unwrap();
        let command = EdgeCommandRecord {
            job_id: "job-cross".to_string(),
            revision: 1,
            target_id: "target-edge".to_string(),
            provider_node_id: "node-a".to_string(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            arguments: execution_arguments_from_transfer_request(&request).unwrap(),
            route: route_value,
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("worker-a".to_string()),
            claim_token: Some("claim-a".to_string()),
            lease_expires_at: Some(Utc::now() + chrono::Duration::minutes(1)),
            heartbeat_at: None,
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };
        let stage = PathBuf::from("/runtime-owned/edge-local.bin");
        let prepared = prepare_edge_local_artifact_transfer_command(
            &command,
            "node-a",
            Some(&channel),
            Some(&stage),
        )
        .unwrap();
        let localized =
            transfer_request_from_tool_arguments(&prepared.arguments, "unused").unwrap();
        assert_eq!(localized.source.path, stage.to_string_lossy());
        assert_eq!(localized.destination.path, "edge/destination.bin");
        assert_eq!(localized.source.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(localized.destination.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(localized.expected_source_digest, channel.expected_digest);

        let directory_channel = EdgeArtifactDataChannel {
            direction: EdgeArtifactDataDirection::RuntimeToEdge,
            payload_kind: EdgeArtifactPayloadKind::DirectoryArchive,
            expected_digest: Some(format!("sha256:{}", "b".repeat(64))),
            size_bytes: Some(11),
            max_size_bytes: None,
        };
        let directory_stage = PathBuf::from("/runtime-owned/edge-local.tree");
        let directory_prepared = prepare_edge_local_artifact_transfer_command(
            &command,
            "node-a",
            Some(&directory_channel),
            Some(&directory_stage),
        )
        .unwrap();
        let directory_request =
            transfer_request_from_tool_arguments(&directory_prepared.arguments, "unused").unwrap();
        assert_eq!(
            directory_request.source.path,
            directory_stage.to_string_lossy()
        );
        // The archive digest protects channel bytes; the original digest is a
        // logical directory precondition and must survive localization.
        assert_eq!(
            directory_request.expected_source_digest,
            request.expected_source_digest
        );
    }

    #[tokio::test]
    async fn edge_directory_upload_uses_canonical_payload_without_changing_logical_receipt() {
        let temp = tempfile::TempDir::new().unwrap();
        let stage = temp.path().join("edge-local.bin");
        tokio::fs::create_dir_all(stage.join("nested"))
            .await
            .unwrap();
        tokio::fs::write(stage.join("nested/value.txt"), b"value")
            .await
            .unwrap();
        let logical_digest = format!("sha256:{}", "c".repeat(64));
        let location = ArtifactLocation {
            target_id: DEFAULT_EXECUTION_TARGET_ID.to_string(),
            workspace_identity: None,
            path: stage.display().to_string(),
        };
        let descriptor = crate::artifact::ArtifactDescriptor {
            artifact_id: format!("artifact:{logical_digest}"),
            location: location.clone(),
            content_digest: Some(logical_digest.clone()),
            size_bytes: Some(5),
            media_type: Some("application/vnd.morphz.directory".to_string()),
            origin: None,
        };
        let output = serde_json::to_string(&crate::artifact::ArtifactTransferReceipt {
            transfer_id: "directory-edge-upload".to_string(),
            source: descriptor.clone(),
            destination: descriptor,
            transport: "local_tree_copy".to_string(),
            bytes_transferred: 5,
        })
        .unwrap();
        let channel = EdgeArtifactDataChannel {
            direction: EdgeArtifactDataDirection::EdgeToRuntime,
            payload_kind: EdgeArtifactPayloadKind::Detect,
            expected_digest: None,
            size_bytes: None,
            max_size_bytes: None,
        };
        let (archive, payload_channel) = prepare_edge_artifact_upload(&stage, &output, &channel)
            .await
            .unwrap();
        assert_eq!(
            payload_channel.payload_kind,
            EdgeArtifactPayloadKind::DirectoryArchive
        );
        assert!(payload_channel.expected_digest.is_some());
        assert!(payload_channel.size_bytes.unwrap() > 0);
        assert!(tokio::fs::metadata(&archive).await.unwrap().is_file());

        let materialized = temp.path().join("materialized");
        materialize_edge_directory_archive(&archive, &materialized)
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read(materialized.join("nested/value.txt"))
                .await
                .unwrap(),
            b"value"
        );
        // The wire digest intentionally differs from and does not overwrite
        // the logical directory digest carried in `output`.
        assert_ne!(payload_channel.expected_digest, Some(logical_digest));
    }

    #[test]
    fn edge_proxy_localizes_edge_endpoint_but_preserves_managed_ssh_endpoint() {
        let now = Utc::now();
        let source = ExecutionRouteSnapshot {
            route_id: "route:edge:r1".to_string(),
            target_id: "target-edge".to_string(),
            target_revision: 1,
            provider_node_id: Some("node-a".to_string()),
            backend_kind: ExecutionTargetKind::EdgeNode,
            endpoint_ref: None,
            policy_digest: "edge-policy".to_string(),
        };
        let destination = ExecutionRouteSnapshot {
            route_id: "route:ssh:r4".to_string(),
            target_id: "target-ssh".to_string(),
            target_revision: 4,
            provider_node_id: Some("node-a".to_string()),
            backend_kind: ExecutionTargetKind::ManagedSsh,
            endpoint_ref: Some("server-a".to_string()),
            policy_digest: "ssh-policy".to_string(),
        };
        let routes = ArtifactTransferRouteSnapshot {
            source,
            destination,
        };
        let request = ArtifactTransferRequest {
            transfer_id: "transfer-proxy".to_string(),
            source: ArtifactLocation {
                target_id: "target-edge".to_string(),
                workspace_identity: None,
                path: "output/result.bin".to_string(),
            },
            destination: ArtifactLocation {
                target_id: "target-ssh".to_string(),
                workspace_identity: None,
                path: "/srv/result.bin".to_string(),
            },
            overwrite: ArtifactOverwritePolicy::Replace,
            expected_source_digest: None,
            media_type: None,
            origin: None,
        };
        let mut route = serde_json::to_value(routes).unwrap();
        route.as_object_mut().unwrap().insert(
            EDGE_EXECUTION_SCOPE_KEY.to_string(),
            serde_json::to_value(scope()).unwrap(),
        );
        let command = EdgeCommandRecord {
            job_id: "job-proxy".to_string(),
            revision: 1,
            target_id: "target-ssh".to_string(),
            provider_node_id: "node-a".to_string(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.to_string(),
            arguments: execution_arguments_from_transfer_request(&request).unwrap(),
            route,
            status: EdgeCommandStatus::Claimed,
            claimed_by: Some("worker-a".to_string()),
            claim_token: Some("claim-a".to_string()),
            lease_expires_at: None,
            heartbeat_at: None,
            side_effect_started_at: None,
            progress: None,
            output: None,
            error: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };

        let prepared = prepare_edge_proxy_artifact_transfer_command(&command, "node-a").unwrap();
        let localized: ArtifactTransferRouteSnapshot =
            serde_json::from_value(prepared.route.clone()).unwrap();
        assert_eq!(
            localized.source.backend_kind,
            ExecutionTargetKind::InProcessLocal
        );
        assert_eq!(localized.source.target_id, DEFAULT_EXECUTION_TARGET_ID);
        assert_eq!(
            localized.destination.backend_kind,
            ExecutionTargetKind::ManagedSsh
        );
        assert_eq!(localized.destination.target_id, "target-ssh");
        assert_eq!(localized.destination.provider_node_id, None);
        assert_eq!(
            localized.destination.endpoint_ref.as_deref(),
            Some("server-a")
        );
        let localized_request =
            transfer_request_from_tool_arguments(&prepared.arguments, "unused").unwrap();
        assert_eq!(
            localized_request.source.target_id,
            DEFAULT_EXECUTION_TARGET_ID
        );
        assert_eq!(localized_request.destination.target_id, "target-ssh");
        assert_eq!(
            edge_execution_scope_from_route(&prepared.route).unwrap(),
            scope()
        );
        assert!(prepare_edge_proxy_artifact_transfer_command(&command, "node-b").is_err());
    }

    #[test]
    fn cloud_authority_covers_requirement_handles_symlinks_and_rejects_escape() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(dir.path()).unwrap().join("workspace");
        let outside = std::fs::canonicalize(dir.path()).unwrap().join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "top-secret").unwrap();
        #[cfg(unix)]
        let workspace_link = {
            let link = workspace.join("link.txt");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let workspace_link = workspace.join("link.txt");

        let grant = DurableApprovalGrant {
            approval_id: "apr-1".to_string(),
            grant_id: "grant-1".to_string(),
            policy_digest: "cloud-digest".to_string(),
            action: ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "read_file".to_string(),
                target: Some(secret.clone()),
            },
            requested: CapabilityDelta {
                read_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
        };
        let authority = EdgeExecutionAuthority {
            permission_mode: PermissionMode::RequestApproval,
            full_access: false,
            network: false,
            policy_digest: "cloud-digest".to_string(),
            approval_grant: Some(grant),
        };

        let matching_req = ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "read_file".to_string(),
                target: Some(secret.clone()),
            },
            requested: CapabilityDelta {
                read_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
            justification: "read outside".to_string(),
            requested_scope: crate::approval::ApprovalScope::Thread,
        };
        assert!(cloud_authority_covers_requirement(
            &authority,
            &matching_req,
            &workspace
        ));

        // Operation mismatch or elevated capability must not be covered.
        let write_req = ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "write".to_string(),
                operation: "write_file".to_string(),
                target: Some(secret.clone()),
            },
            requested: CapabilityDelta {
                write_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
            justification: "write outside".to_string(),
            requested_scope: crate::approval::ApprovalScope::Thread,
        };
        assert!(!cloud_authority_covers_requirement(
            &authority, &write_req, &workspace
        ));

        let net_req = ApprovalRequirement {
            requested: CapabilityDelta {
                network: true,
                read_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
            ..matching_req.clone()
        };
        assert!(!cloud_authority_covers_requirement(
            &authority, &net_req, &workspace
        ));

        let secret_env_req = ApprovalRequirement {
            requested: CapabilityDelta {
                secret_env: vec!["API_KEY".to_string()],
                read_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
            ..matching_req.clone()
        };
        assert!(!cloud_authority_covers_requirement(
            &authority,
            &secret_env_req,
            &workspace
        ));

        // An in-workspace grant for `workspace_link` must NOT cover its outside canonical target.
        let in_workspace_authority = EdgeExecutionAuthority {
            permission_mode: PermissionMode::RequestApproval,
            full_access: false,
            network: false,
            policy_digest: "cloud-digest".to_string(),
            approval_grant: Some(DurableApprovalGrant {
                approval_id: "apr-2".to_string(),
                grant_id: "grant-2".to_string(),
                policy_digest: "cloud-digest".to_string(),
                action: ApprovalAction::ToolOperation {
                    tool: "read".to_string(),
                    operation: "read_file".to_string(),
                    target: Some(workspace_link),
                },
                requested: CapabilityDelta {
                    read_roots: vec![workspace.clone()],
                    ..CapabilityDelta::default()
                },
            }),
        };
        let canonical_escape_req = ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "read_file".to_string(),
                target: Some(secret.clone()),
            },
            requested: CapabilityDelta {
                read_roots: vec![secret.clone()],
                ..CapabilityDelta::default()
            },
            justification: "symlink escape".to_string(),
            requested_scope: crate::approval::ApprovalScope::Thread,
        };
        assert!(!cloud_authority_covers_requirement(
            &in_workspace_authority,
            &canonical_escape_req,
            &workspace
        ));

        let mut remote_preflight_authority = authority.clone();
        if let Some(grant) = remote_preflight_authority.approval_grant.as_mut() {
            grant.action = ApprovalAction::ToolOperation {
                tool: "read".to_string(),
                operation: "execute_on_remote_target".to_string(),
                target: Some(secret),
            };
        }
        assert!(cloud_authority_covers_requirement(
            &remote_preflight_authority,
            &matching_req,
            &workspace
        ));
        assert!(!cloud_authority_covers_requirement(
            &remote_preflight_authority,
            &write_req,
            &workspace
        ));
    }

    #[test]
    fn edge_secret_grant_binds_the_exact_shell_action_and_directory() {
        use crate::approval::ApprovalScope;
        let dir = tempfile::tempdir().unwrap();
        let workspace = std::fs::canonicalize(dir.path()).unwrap();
        let sub = workspace.join("sub");
        std::fs::create_dir(&sub).unwrap();
        let need = |command: &str, cwd: &Path| ApprovalRequirement {
            action: ApprovalAction::Shell {
                command: command.into(),
                cwd: cwd.into(),
            },
            requested: CapabilityDelta {
                secret_env: vec!["TEST_ALIAS".into()],
                ..CapabilityDelta::default()
            },
            justification: "Validate the actual grant coordinates".into(),
            requested_scope: ApprovalScope::Once,
        };
        let original = need("printf 'test'", Path::new("."));
        let mut authority = EdgeExecutionAuthority {
            permission_mode: PermissionMode::RequestApproval,
            full_access: false,
            network: false,
            policy_digest: "cloud".into(),
            approval_grant: Some(DurableApprovalGrant {
                approval_id: "approval".into(),
                grant_id: "grant".into(),
                policy_digest: "cloud".into(),
                action: original.action,
                requested: original.requested,
            }),
        };
        assert!(cloud_authority_covers_requirement(
            &authority,
            &need("printf 'test'", &workspace),
            &workspace
        ));
        assert!(!cloud_authority_covers_requirement(
            &authority,
            &need("printf 'test'", &sub),
            &workspace
        ));
        assert!(!cloud_authority_covers_requirement(
            &authority,
            &need("printf 'different'", &workspace),
            &workspace
        ));
        authority.approval_grant.as_mut().unwrap().action = ApprovalAction::ToolOperation {
            tool: "exec".into(),
            operation: "execute_on_remote_target".into(),
            target: None,
        };
        assert!(!cloud_authority_covers_requirement(
            &authority,
            &need("printf 'test'", &workspace),
            &workspace
        ));
    }

    fn sdk_error_response(error: crate::sdk::SdkError) -> Response {
        let status = match error.code {
            crate::sdk::SdkErrorCode::InvalidArgument => StatusCode::BAD_REQUEST,
            crate::sdk::SdkErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
            crate::sdk::SdkErrorCode::Forbidden => StatusCode::FORBIDDEN,
            crate::sdk::SdkErrorCode::NotFound => StatusCode::NOT_FOUND,
            crate::sdk::SdkErrorCode::Conflict => StatusCode::CONFLICT,
            crate::sdk::SdkErrorCode::ResourceExhausted => StatusCode::TOO_MANY_REQUESTS,
            crate::sdk::SdkErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            crate::sdk::SdkErrorCode::Internal | crate::sdk::SdkErrorCode::CredentialMissing => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        (status, Json(serde_json::json!({"error": error.message}))).into_response()
    }

    fn bearer_from_headers(headers: &HeaderMap) -> Result<String, StatusCode> {
        headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|val| val.to_str().ok())
            .and_then(|val| val.strip_prefix("Bearer "))
            .map(str::to_string)
            .ok_or(StatusCode::UNAUTHORIZED)
    }

    async fn sdk_gw_pair(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        Json(cmd): Json<PairExecutionNodeCommand>,
    ) -> Response {
        match sdk.pair_execution_node(cmd).await {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_challenge(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath(node_id): AxumPath<String>,
    ) -> Response {
        match sdk.create_execution_node_identity_challenge(&node_id).await {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_connect(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath(node_id): AxumPath<String>,
        Json(cmd): Json<ConnectExecutionNodeCommand>,
    ) -> Response {
        match sdk.connect_execution_node(&node_id, cmd).await {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_heartbeat_node(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath(node_id): AxumPath<String>,
        headers: HeaderMap,
        Json(cmd): Json<ExecutionNodeHeartbeatCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk.heartbeat_execution_node(&node_id, &token, cmd).await {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_claim(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath(node_id): AxumPath<String>,
        headers: HeaderMap,
        Json(cmd): Json<ClaimEdgeCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk.claim_edge_command(&node_id, &token, cmd).await {
            Ok(Some(res)) => Json(serde_json::json!({ "job": res })).into_response(),
            Ok(None) => {
                sdk.runtime()
                    .wait_for_edge_command_change(std::time::Duration::from_millis(200))
                    .await;
                StatusCode::NO_CONTENT.into_response()
            }
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_heartbeat_cmd(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath((node_id, job_id)): AxumPath<(String, String)>,
        headers: HeaderMap,
        Json(cmd): Json<HeartbeatEdgeCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk
            .heartbeat_edge_command(&node_id, &token, &job_id, cmd)
            .await
        {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_output(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath((node_id, job_id)): AxumPath<(String, String)>,
        headers: HeaderMap,
        Json(cmd): Json<AppendEdgeOutputCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk
            .append_edge_command_output(&node_id, &token, &job_id, cmd)
            .await
        {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_finish(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath((node_id, job_id)): AxumPath<(String, String)>,
        headers: HeaderMap,
        Json(cmd): Json<FinishEdgeCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk
            .finish_edge_command(&node_id, &token, &job_id, cmd)
            .await
        {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_escalate(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath((node_id, job_id)): AxumPath<(String, String)>,
        headers: HeaderMap,
        Json(cmd): Json<EscalateEdgeCommandApproval>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        match sdk
            .escalate_edge_command_approval(&node_id, &token, &job_id, cmd)
            .await
        {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        }
    }

    async fn sdk_gw_materialize_secrets(
        State(sdk): State<Arc<crate::sdk::MorphzSdk>>,
        AxumPath((node_id, job_id)): AxumPath<(String, String)>,
        headers: HeaderMap,
        Json(cmd): Json<MaterializeEdgeCommandSecretsCommand>,
    ) -> Response {
        let token = match bearer_from_headers(&headers) {
            Ok(t) => t,
            Err(status) => return status.into_response(),
        };
        let mut response = match sdk
            .materialize_edge_command_secrets(&node_id, &token, &job_id, cmd)
            .await
        {
            Ok(res) => Json(res).into_response(),
            Err(err) => sdk_error_response(err),
        };
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("no-store"),
        );
        response
    }

    type PlannedEdgeCalls = Arc<std::sync::Mutex<HashMap<String, Vec<(String, String)>>>>;

    struct EdgeE2eClient {
        actions: PlannedEdgeCalls,
        call_index: std::sync::Mutex<HashMap<String, usize>>,
    }

    impl EdgeE2eClient {
        fn new(actions: PlannedEdgeCalls) -> Self {
            Self {
                actions,
                call_index: std::sync::Mutex::new(HashMap::new()),
            }
        }
    }

    #[async_trait::async_trait]
    impl crate::llm::Client for EdgeE2eClient {
        async fn create_completion(
            &self,
            _messages: Vec<crate::llm::Message>,
            _tools: Vec<crate::llm::ToolDefinition>,
        ) -> Result<crate::llm::Response, crate::runtime::RuntimeError> {
            Err("bound completion required".into())
        }

        async fn create_completion_bound_stream(
            &self,
            binding: &crate::llm::ModelAttemptBinding,
            messages: Vec<crate::llm::Message>,
            tools: Vec<crate::llm::ToolDefinition>,
            _measurement: Option<crate::llm::PromptTokenCount>,
            _stream: crate::llm::ModelStreamSender,
        ) -> Result<crate::llm::Response, crate::runtime::RuntimeError> {
            if tools.is_empty()
                && messages
                    .iter()
                    .any(|m| m.content.contains("\"approval_request\""))
            {
                return Ok(crate::llm::Response {
                    content: serde_json::json!({
                        "decision": "allow_once",
                        "rationale": "approved by cloud auto review",
                        "risk_tags": []
                    })
                    .to_string(),
                    tool_calls: Vec::new(),
                });
            }
            let session_id = binding
                .request_session_id
                .as_deref()
                .ok_or("missing session_id in binding")?;
            let step = {
                let mut counts = self.call_index.lock().unwrap();
                let entry = counts.entry(session_id.to_string()).or_default();
                let current = *entry;
                *entry += 1;
                current
            };
            let planned = self
                .actions
                .lock()
                .unwrap()
                .get(session_id)
                .and_then(|items| items.get(step))
                .cloned();
            if let Some((tool_name, args_json)) = planned {
                return Ok(crate::llm::Response {
                    content: String::new(),
                    tool_calls: vec![crate::llm::ToolCallRepr {
                        id: format!("call-{session_id}-{step}"),
                        r#type: "function".to_string(),
                        func_name: tool_name,
                        arguments: args_json,
                    }],
                });
            }
            let tool_summary = messages
                .iter()
                .filter(|m| m.role == "tool")
                .map(|m| m.content.as_str())
                .collect::<Vec<_>>()
                .join("\n---\n");
            Ok(crate::llm::Response {
                content: format!("DONE:{tool_summary}"),
                tool_calls: Vec::new(),
            })
        }
    }

    struct EdgeInMemorySecretBackend {
        values: std::sync::Mutex<HashMap<String, String>>,
    }

    impl EdgeInMemorySecretBackend {
        fn new() -> Self {
            Self {
                values: std::sync::Mutex::new(HashMap::new()),
            }
        }
    }

    impl crate::secret_store::SecretValueBackend for EdgeInMemorySecretBackend {
        fn backend_id(&self) -> &'static str {
            "edge_test_memory"
        }

        fn storage_kind(&self) -> &'static str {
            "memory"
        }

        fn put(&self, locator: &str, value: &str) -> Result<(), String> {
            self.values
                .lock()
                .unwrap()
                .insert(locator.to_string(), value.to_string());
            Ok(())
        }

        fn get(&self, locator: &str) -> Result<Option<String>, String> {
            Ok(self.values.lock().unwrap().get(locator).cloned())
        }

        fn delete(&self, locator: &str) -> Result<bool, String> {
            Ok(self.values.lock().unwrap().remove(locator).is_some())
        }
    }

    struct EdgeE2eHarness {
        cloud_runtime: MorphzRuntime,
        _edge_runtime: MorphzRuntime,
        #[cfg(unix)]
        sdk: Arc<crate::sdk::MorphzSdk>,
        #[cfg(unix)]
        node_id: String,
        target_id: String,
        edge_workspace: PathBuf,
        #[cfg(unix)]
        edge_artifact_dir: PathBuf,
        edge_credential_path: PathBuf,
        planned_calls: PlannedEdgeCalls,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
        server_handle: tokio::task::AbortHandle,
        worker_handle: tokio::task::AbortHandle,
        _dir: tempfile::TempDir,
    }

    impl Drop for EdgeE2eHarness {
        fn drop(&mut self) {
            let _ = self.shutdown_tx.send(true);
            self.worker_handle.abort();
            self.server_handle.abort();
        }
    }

    async fn spawn_edge_e2e_harness(
        cloud_mode: PermissionMode,
        lock_workspace: bool,
    ) -> EdgeE2eHarness {
        spawn_edge_e2e_harness_with_secrets(cloud_mode, lock_workspace, None).await
    }

    async fn spawn_edge_e2e_harness_with_secrets(
        cloud_mode: PermissionMode,
        lock_workspace: bool,
        cloud_secret_store: Option<Arc<crate::secret_store::SecretStore>>,
    ) -> EdgeE2eHarness {
        spawn_edge_e2e_harness_with_options(cloud_mode, false, lock_workspace, cloud_secret_store)
            .await
    }

    async fn spawn_edge_e2e_harness_with_options(
        cloud_mode: PermissionMode,
        edge_full_access: bool,
        lock_workspace: bool,
        cloud_secret_store: Option<Arc<crate::secret_store::SecretStore>>,
    ) -> EdgeE2eHarness {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let cloud_root = base.join("cloud-workspace");
        let edge_workspace = base.join("edge-workspace");
        let edge_state_dir = base.join("edge-state");
        std::fs::create_dir_all(&cloud_root).unwrap();
        std::fs::create_dir_all(&edge_workspace).unwrap();
        std::fs::create_dir_all(&edge_state_dir).unwrap();

        let planned_calls = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let mut cloud_config = crate::config::AppConfig::default();
        cloud_config.permissions.mode = cloud_mode;
        cloud_config.permissions.workspace_root = cloud_root.to_string_lossy().into_owned();
        cloud_config.execution_targets.local_enabled = false;
        cloud_config.edge_execution.max_in_flight_per_node = 1;
        cloud_config.edge_execution.reconcile_interval = crate::config::HumanDuration::from_secs(1);
        cloud_config.edge_execution.node_stale_after = crate::config::HumanDuration::from_secs(10);
        cloud_config.background_task.artifact_dir =
            base.join("cloud-artifacts").to_string_lossy().into_owned();
        let mut cloud_builder = MorphzRuntime::builder(
            cloud_config,
            Arc::new(EdgeE2eClient::new(Arc::clone(&planned_calls))),
        )
        .database_path(base.join("cloud.db").to_string_lossy())
        .tool_policy(crate::runtime::RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        });
        if let Some(secret_store) = cloud_secret_store {
            cloud_builder = cloud_builder.secret_store(secret_store);
        }
        let cloud_runtime = cloud_builder.build().await.unwrap();
        cloud_runtime.start().await.unwrap();

        let sdk = Arc::new(crate::sdk::MorphzSdk::new(cloud_runtime.clone()));
        let router = Router::new()
            .route("/api/edge/pair", post(sdk_gw_pair))
            .route("/api/edge/nodes/:node_id/challenge", post(sdk_gw_challenge))
            .route("/api/edge/nodes/:node_id/connect", post(sdk_gw_connect))
            .route(
                "/api/edge/nodes/:node_id/heartbeat",
                post(sdk_gw_heartbeat_node),
            )
            .route("/api/edge/nodes/:node_id/jobs/claim", post(sdk_gw_claim))
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
                post(sdk_gw_heartbeat_cmd),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/output",
                post(sdk_gw_output),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/finish",
                post(sdk_gw_finish),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/escalate-approval",
                post(sdk_gw_escalate),
            )
            .route(
                "/api/edge/nodes/:node_id/jobs/:job_id/secrets/materialize",
                post(sdk_gw_materialize_secrets),
            )
            .with_state(sdk.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let principal_id = cloud_runtime.identity().principal_id.clone();
        let pairing = sdk
            .create_node_pairing_code(
                &principal_id,
                crate::sdk::CreateNodePairingCodeCommand {
                    expires_in_seconds: 60,
                },
            )
            .await
            .unwrap();
        let gateway = EdgeGatewayClient::new(format!("http://{addr}")).unwrap();
        let device = generate_device_identity().unwrap();
        let paired = gateway
            .pair(PairExecutionNodeCommand {
                code: pairing.code,
                node_id: None,
                name: "Edge E2E Node".to_string(),
                device_key_fingerprint: device.fingerprint.clone(),
                device_public_key: device.public_key.clone(),
                protocol_version: 1,
                platform: Some("edge-e2e".to_string()),
                capabilities: vec!["read".into(), "write".into(), "exec".into()],
                metadata: serde_json::json!({}),
            })
            .await
            .unwrap();
        let edge_credential_path = edge_state_dir.join("credentials.json");
        let credentials = EdgeNodeCredentials {
            server_url: format!("http://{addr}"),
            node_id: paired.node.id.clone(),
            device_key_fingerprint: device.fingerprint,
            device_public_key: device.public_key,
            device_private_key_pkcs8: device.private_key_pkcs8,
        };
        credentials.save(&edge_credential_path).unwrap();

        let mut source_edge_config = crate::config::AppConfig::default();
        if edge_full_access && !lock_workspace {
            source_edge_config.permissions.mode = PermissionMode::FullAccess;
            source_edge_config.permissions.sandbox_mode =
                crate::permission::SandboxMode::DangerFullAccess;
            source_edge_config.permissions.approval_policy =
                crate::permission::ApprovalPolicy::Never;
            source_edge_config.permissions.reviewer = crate::permission::ReviewerKind::Deny;
        } else {
            source_edge_config.permissions.mode = PermissionMode::RequestApproval;
        }
        source_edge_config.permissions.workspace_root =
            edge_workspace.to_string_lossy().into_owned();
        let edge_config = crate::edge_app::standalone_edge_config(
            &source_edge_config,
            &edge_state_dir,
            [edge_credential_path.clone()],
        );
        #[cfg(unix)]
        let edge_artifact_dir = PathBuf::from(&edge_config.background_task.artifact_dir);
        let edge_empty_secrets = Arc::new(
            crate::secret_store::SecretStore::new(
                base.join("edge-empty-secrets.json"),
                Arc::new(EdgeInMemorySecretBackend::new()),
            )
            .unwrap(),
        );
        let edge_runtime = MorphzRuntime::builder(
            edge_config.clone(),
            Arc::new(crate::edge_app::EdgeOfflineClient),
        )
        .database_path(edge_config.storage.sqlite.path.clone())
        .secret_store(edge_empty_secrets)
        .approval_provider(Arc::new(crate::edge_app::EdgeFailFastApprovalProvider))
        .build()
        .await
        .unwrap();

        let target_id = format!("target-e2e-{}", paired.node.id);
        let advertisement = EdgeNodeAdvertisement {
            platform: Some("edge-e2e".to_string()),
            capabilities: vec!["read".into(), "write".into(), "exec".into()],
            metadata: serde_json::json!({}),
            targets: vec![ExecutionTargetRegistration {
                id: target_id.clone(),
                owner_principal_id: Some(principal_id),
                provider_node_id: Some(paired.node.id.clone()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Edge E2E Target".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("edge-e2e".to_string()),
                workspace_root: Some(edge_workspace.to_string_lossy().into_owned()),
                capabilities: vec!["read".into(), "write".into(), "exec".into()],
                metadata: serde_json::json!({"node_owned_tool_approval": true}),
                policy_digest: edge_runtime.execution_policy_digest(),
                last_seen_at: Some(Utc::now()),
            }],
        };

        let worker = EdgeNodeWorker::new(
            gateway,
            credentials,
            advertisement,
            edge_runtime.clone(),
            EdgeWorkerConfig {
                worker_id: "edge-e2e-worker".to_string(),
                lease_seconds: 30,
                claim_wait_seconds: 1,
                heartbeat_interval: std::time::Duration::from_millis(50),
                lock_workspace,
            },
        );
        worker.advertise().await.unwrap();
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let worker_task =
            tokio::spawn(async move { worker.run_until_shutdown(shutdown_rx).await.unwrap() });

        EdgeE2eHarness {
            cloud_runtime,
            _edge_runtime: edge_runtime,
            #[cfg(unix)]
            sdk,
            #[cfg(unix)]
            node_id: paired.node.id,
            target_id,
            edge_workspace,
            #[cfg(unix)]
            edge_artifact_dir,
            edge_credential_path,
            planned_calls,
            shutdown_tx,
            server_handle: server.abort_handle(),
            worker_handle: worker_task.abort_handle(),
            _dir: dir,
        }
    }

    async fn create_e2e_session(
        runtime: &MorphzRuntime,
        session_id: &str,
        mode: Option<PermissionMode>,
    ) -> crate::runtime::SessionHandle {
        let session = runtime
            .ensure_session(crate::memory::NewSession {
                id: session_id.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        if let Some(mode) = mode {
            runtime
                .update_session(
                    session_id,
                    crate::memory::SessionUpdate {
                        permission_mode: Some(Some(mode)),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
        }
        session
    }

    async fn wait_reply_or_dump(
        runtime: &MorphzRuntime,
        session_id: &str,
        root_turn_id: &str,
        timeout: std::time::Duration,
    ) -> crate::event::Event {
        match runtime
            .wait_for_turn_reply(session_id, root_turn_id, timeout)
            .await
        {
            Ok(event) => event,
            Err(error) => {
                let jobs = runtime
                    .list_execution_jobs(crate::memory::ExecutionJobFilter {
                        include_terminal: true,
                        ..Default::default()
                    })
                    .await
                    .unwrap_or_default();
                let events = runtime
                    .query_events(crate::memory::QueryFilter {
                        session_id: Some(session_id.to_string()),
                        ..Default::default()
                    })
                    .await
                    .unwrap_or_default();
                panic!("wait_for_turn_reply failed: {error}\njobs: {jobs:#?}\nevents: {events:#?}");
            }
        }
    }

    #[tokio::test]
    async fn e2e_cloud_full_access_grants_out_of_workspace_while_enforcing_edge_protected_paths() {
        let harness = spawn_edge_e2e_harness(PermissionMode::RequestApproval, false).await;
        let outside = harness
            .edge_workspace
            .parent()
            .unwrap()
            .join("outside-full");
        std::fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("shared.txt");
        std::fs::write(&outside_file, "outside-full-content").unwrap();

        let outside_written = outside.join("created.txt");
        let exec_cmd = crate::tool::platform_test_shell_command(
            "printf 'outside-exec-ok'",
            "[Console]::Write('outside-exec-ok')",
        );
        let session_full_id = "sess-edge-full-access";
        let session_protected_id = "sess-edge-protected";
        {
            let mut planned = harness.planned_calls.lock().unwrap();
            planned.insert(
                session_full_id.to_string(),
                vec![
                    (
                        "read".to_string(),
                        serde_json::json!({"path": outside_file.to_string_lossy()}).to_string(),
                    ),
                    (
                        "write".to_string(),
                        serde_json::json!({
                            "path": outside_written.to_string_lossy(),
                            "content": "outside-write-ok",
                            "mode": "create",
                        })
                        .to_string(),
                    ),
                    (
                        "exec".to_string(),
                        serde_json::json!({
                            "command": exec_cmd,
                            "cwd": outside.to_string_lossy(),
                        })
                        .to_string(),
                    ),
                ],
            );
            planned.insert(
                session_protected_id.to_string(),
                vec![(
                    "read".to_string(),
                    serde_json::json!({
                        "path": harness.edge_credential_path.to_string_lossy()
                    })
                    .to_string(),
                )],
            );
        }

        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let sess_full = create_e2e_session(
            &harness.cloud_runtime,
            session_full_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let receipt = sess_full
            .send_as_principal_with_options(
                "read, write and exec outside workspace",
                "Test-Human",
                principal_id.clone(),
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_full_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let reply_text = reply.payload["text"].as_str().unwrap_or("");
        assert!(reply_text.contains("outside-exec-ok"), "{reply_text}");
        assert_eq!(
            std::fs::read_to_string(&outside_written).unwrap(),
            "outside-write-ok"
        );
        let tool_outputs = harness
            .cloud_runtime
            .query_events(crate::memory::QueryFilter {
                session_id: Some(session_full_id.to_string()),
                types: vec![crate::event::TYPE_TOOL_OUTPUT.to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(
            tool_outputs.iter().any(|event| {
                event
                    .payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .is_some_and(|t| t.contains("outside-full-content"))
            }),
            "expected outside read output in {tool_outputs:#?}"
        );

        let sess_prot = create_e2e_session(
            &harness.cloud_runtime,
            session_protected_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let prot_receipt = sess_prot
            .send_as_principal_with_options(
                "attempt reading credentials",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let prot_reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_protected_id,
            &prot_receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let prot_text = prot_reply.payload["text"].as_str().unwrap_or("");
        assert!(prot_text.contains("protected_paths"), "{prot_text}");
    }

    #[tokio::test]
    async fn e2e_edge_lock_workspace_refuses_cloud_full_access_out_of_workspace() {
        let harness = spawn_edge_e2e_harness(PermissionMode::FullAccess, true).await;
        let outside = harness
            .edge_workspace
            .parent()
            .unwrap()
            .join("outside-lock");
        std::fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("locked.txt");

        let session_id = "sess-edge-locked";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![(
                "write".to_string(),
                serde_json::json!({
                    "path": outside_file.to_string_lossy(),
                    "content": "must-not-write",
                    "mode": "create",
                })
                .to_string(),
            )],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "write locked outside file",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let text = reply.payload["text"].as_str().unwrap_or("");
        assert!(
            !outside_file.exists(),
            "locked outside file must not be written"
        );
        assert!(text.contains("lock-workspace"), "{text}");
    }

    #[cfg(unix)]
    async fn wait_for_pending_approval_in_collapsed_snapshot(
        runtime: &MorphzRuntime,
        context_id: &str,
        session_id: &str,
        exclude_approval_id: Option<&str>,
    ) -> String {
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let collapsed = runtime
                    .scheduler_snapshot(
                        context_id,
                        crate::scheduler::SchedulerQuery {
                            include_job_details: false,
                            include_terminal: false,
                            limit: 50,
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                assert!(collapsed
                    .threads
                    .iter()
                    .flat_map(|t| t.activations.iter())
                    .all(|a| a.jobs.is_empty()));
                if let Some(entry) = collapsed.pending_approvals.iter().find(|item| {
                    item.session_id == session_id
                        && exclude_approval_id.is_none_or(|prev| item.approval.id != prev)
                }) {
                    return entry.approval.id.clone();
                }
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("escalated approval did not surface in collapsed scheduler_snapshot")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_request_approval_escalates_symlink_frees_worker_and_allows_once() {
        let harness = spawn_edge_e2e_harness(PermissionMode::RequestApproval, false).await;
        let outside = harness.edge_workspace.parent().unwrap().join("outside-esc");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, harness.edge_workspace.join("escape-dir")).unwrap();
        let target_file = outside.join("created.txt");
        std::fs::write(harness.edge_workspace.join("local.txt"), "local-ok").unwrap();

        let sess_esc_id = "sess-edge-escalate-allow";
        let sess_fast_id = "sess-edge-fast-sibling";
        {
            let mut planned = harness.planned_calls.lock().unwrap();
            planned.insert(
                sess_esc_id.to_string(),
                vec![(
                    "write".to_string(),
                    serde_json::json!({
                        "path": "escape-dir/created.txt",
                        "content": "secret-from-outside",
                        "mode": "create",
                    })
                    .to_string(),
                )],
            );
            planned.insert(
                sess_fast_id.to_string(),
                vec![(
                    "read".to_string(),
                    serde_json::json!({"path": "local.txt"}).to_string(),
                )],
            );
        }

        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let sess_esc = create_e2e_session(
            &harness.cloud_runtime,
            sess_esc_id,
            Some(PermissionMode::RequestApproval),
        )
        .await;
        let sess_fast = create_e2e_session(
            &harness.cloud_runtime,
            sess_fast_id,
            Some(PermissionMode::FullAccess),
        )
        .await;

        let esc_receipt = sess_esc
            .send_as_principal_with_options(
                "write through symlink",
                "Test-Human",
                principal_id.clone(),
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let context_id = harness.cloud_runtime.identity().context_id.clone();
        // Edge resolves `escape-dir/created.txt` -> `outside/created.txt`, detects the outside
        // symlink target on the node, escalates directly to Cloud, and frees its worker.
        let edge_approval_id = wait_for_pending_approval_in_collapsed_snapshot(
            &harness.cloud_runtime,
            &context_id,
            sess_esc_id,
            None,
        )
        .await;
        assert!(!target_file.exists());

        // Verify the Edge worker was released and can execute a sibling job concurrently!
        let fast_receipt = sess_fast
            .send_as_principal_with_options(
                "read local file",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let fast_reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            sess_fast_id,
            &fast_receipt.event_id,
            std::time::Duration::from_secs(10),
        )
        .await;
        assert!(
            fast_reply.payload["text"]
                .as_str()
                .unwrap_or("")
                .contains("local-ok"),
            "sibling job did not run while escalated job waited: {:?}",
            fast_reply.payload
        );

        // Now approve the Edge-escalated canonical path on Cloud -> requeues -> succeeds!
        harness
            .cloud_runtime
            .decide_approval(
                &edge_approval_id,
                crate::approval::ApprovalDecision::AllowOnce {
                    rationale: "operator approved".to_string(),
                    risk_tags: Vec::new(),
                },
            )
            .await
            .unwrap();

        let _esc_reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            sess_esc_id,
            &esc_receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&target_file).unwrap(),
            "secret-from-outside"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_request_approval_escalation_denied_cancels_cleanly_without_deadlock() {
        let harness = spawn_edge_e2e_harness(PermissionMode::RequestApproval, false).await;
        let outside = harness
            .edge_workspace
            .parent()
            .unwrap()
            .join("outside-deny");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, harness.edge_workspace.join("escape-dir")).unwrap();
        let denied_file = outside.join("denied.txt");

        let session_id = "sess-edge-escalate-deny";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![(
                "write".to_string(),
                serde_json::json!({
                    "path": "escape-dir/denied.txt",
                    "content": "secret-deny",
                    "mode": "create",
                })
                .to_string(),
            )],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::RequestApproval),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "write through symlink deny",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let context_id = harness.cloud_runtime.identity().context_id.clone();
        let edge_approval_id = wait_for_pending_approval_in_collapsed_snapshot(
            &harness.cloud_runtime,
            &context_id,
            session_id,
            None,
        )
        .await;

        harness
            .cloud_runtime
            .decide_approval(
                &edge_approval_id,
                crate::approval::ApprovalDecision::Deny {
                    rationale: "denied by test operator".to_string(),
                    risk_tags: Vec::new(),
                },
            )
            .await
            .unwrap();

        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let text = reply.payload["text"].as_str().unwrap_or("");
        assert!(!denied_file.exists(), "denied outside file must not exist");
        assert!(text.contains("denied by test operator"), "{text}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_cloud_auto_review_approves_edge_escalation_without_offline_model_error() {
        let harness = spawn_edge_e2e_harness(PermissionMode::AutoReview, false).await;
        let outside = harness
            .edge_workspace
            .parent()
            .unwrap()
            .join("outside-auto");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, harness.edge_workspace.join("escape-dir")).unwrap();
        let auto_file = outside.join("auto.txt");

        let session_id = "sess-edge-auto-review";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![(
                "write".to_string(),
                serde_json::json!({
                    "path": "escape-dir/auto.txt",
                    "content": "secret-auto-approved",
                    "mode": "create",
                })
                .to_string(),
            )],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::AutoReview),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "write through symlink via cloud auto review",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let text = reply.payload["text"].as_str().unwrap_or("");
        assert_eq!(
            std::fs::read_to_string(&auto_file).unwrap(),
            "secret-auto-approved"
        );
        assert!(
            !text.contains("cannot evaluate models"),
            "unexpected offline model error: {text}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_cloud_full_access_materializes_runtime_secret_into_edge_exec_and_redacts_output() {
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::new(
                secret_dir.path().join("cloud-secrets.json"),
                Arc::new(EdgeInMemorySecretBackend::new()),
            )
            .unwrap(),
        );
        let secret_value = "fc-secret-edge-value-99182736";
        secret_store
            .put(
                "FIRECRAWL_API_KEY",
                secret_value,
                crate::secret_store::SecretScopeKind::Runtime,
                None,
            )
            .unwrap();
        let harness = spawn_edge_e2e_harness_with_secrets(
            PermissionMode::FullAccess,
            false,
            Some(secret_store),
        )
        .await;

        let out_file = harness.edge_workspace.join("secret-proof.txt");
        let session_id = "sess-edge-secret-full";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![(
                "exec".to_string(),
                serde_json::json!({
                    "command": format!(
                        "printf '%s' \"$FIRECRAWL_API_KEY\" > {} && printf 'LEAK:%s\\n' \"$FIRECRAWL_API_KEY\"",
                        out_file.display()
                    ),
                    "sandbox_permissions": "require_escalated",
                    "requested_permissions": {
                        "secret_env": ["FIRECRAWL_API_KEY"]
                    },
                    "justification": "run firecrawl command with managed secret"
                })
                .to_string(),
            )],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "use firecrawl secret on edge",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let reply_text = reply.payload["text"].as_str().unwrap_or("");
        assert_eq!(std::fs::read_to_string(&out_file).unwrap(), secret_value);
        assert!(
            reply_text.contains("LEAK:[INJECTED_SECRET_BLOCKED]"),
            "expected redacted echo in tool output: {reply_text}"
        );
        assert!(
            !reply_text.contains(secret_value),
            "plaintext secret leaked in reply: {reply_text}"
        );

        let jobs = harness
            .cloud_runtime
            .list_execution_jobs(crate::memory::ExecutionJobFilter {
                session_id: Some(session_id.to_string()),
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!jobs.is_empty());
        for job in &jobs {
            if let Some(cmd) = harness
                .cloud_runtime
                .get_edge_command(&job.id)
                .await
                .unwrap()
            {
                let serialized = serde_json::to_string(&cmd).unwrap();
                assert!(
                    !serialized.contains(secret_value),
                    "plaintext secret persisted in EdgeCommandRecord: {serialized}"
                );
            }
        }
        for entry in std::fs::read_dir(&harness.edge_artifact_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() {
                let archive = std::fs::read_to_string(&path).unwrap_or_default();
                assert!(
                    !archive.contains(secret_value),
                    "plaintext secret leaked into Edge archive {}",
                    path.display()
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_request_approval_escalates_secret_env_and_materializes_only_after_approval() {
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::new(
                secret_dir.path().join("cloud-secrets.json"),
                Arc::new(EdgeInMemorySecretBackend::new()),
            )
            .unwrap(),
        );
        let secret_value = "fc-secret-request-approval-4412";
        secret_store
            .put(
                "FIRECRAWL_API_KEY",
                secret_value,
                crate::secret_store::SecretScopeKind::Runtime,
                None,
            )
            .unwrap();
        let harness = spawn_edge_e2e_harness_with_secrets(
            PermissionMode::RequestApproval,
            false,
            Some(secret_store),
        )
        .await;

        let out_file = harness.edge_workspace.join("approved-secret.txt");
        let session_id = "sess-edge-secret-approval";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": "echo warm-up-exec"
                    })
                    .to_string(),
                ),
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": format!(
                            "printf '%s' \"$FIRECRAWL_API_KEY\" > {} && printf 'ECHO:%s\\n' \"$FIRECRAWL_API_KEY\"",
                            out_file.display()
                        ),
                        "sandbox_permissions": "require_escalated",
                        "requested_permissions": {
                            "secret_env": ["FIRECRAWL_API_KEY"]
                        },
                        "justification": "use FIRECRAWL_API_KEY on edge after thread already used exec"
                    })
                    .to_string(),
                ),
            ],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let context_id = harness.cloud_runtime.identity().context_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::RequestApproval),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "warm up exec then run command with FIRECRAWL_API_KEY",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        // First exec is an ordinary in-workspace command so it runs without approval;
        // only the second exec requesting FIRECRAWL_API_KEY requires approval and preserves
        // the real Shell command + agent justification.
        let secret_approval_id = wait_for_pending_approval_in_collapsed_snapshot(
            &harness.cloud_runtime,
            &context_id,
            session_id,
            None,
        )
        .await;
        let secret_approval = harness
            .cloud_runtime
            .get_pending_approval(&secret_approval_id)
            .await
            .unwrap()
            .expect("secret approval record");
        assert_eq!(
            secret_approval.request.justification,
            "use FIRECRAWL_API_KEY on edge after thread already used exec"
        );
        assert!(
            matches!(secret_approval.request.action, ApprovalAction::Shell { .. }),
            "secret_env approval should preserve Shell action: {:?}",
            secret_approval.request.action
        );
        assert!(!out_file.exists(), "command must not spawn before approval");

        // While waiting approval, control plane must refuse secret materialization.
        let jobs = harness
            .cloud_runtime
            .list_execution_jobs(crate::memory::ExecutionJobFilter {
                session_id: Some(session_id.to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let waiting_job = jobs
            .iter()
            .find(|job| !job.status.is_terminal())
            .expect("waiting secret job");
        let token = "test-invalid-before-approval-claim";
        let _ = harness
            .sdk
            .materialize_edge_command_secrets(
                &harness.node_id,
                "invalid-device-token",
                &waiting_job.id,
                MaterializeEdgeCommandSecretsCommand {
                    claim_token: token.to_string(),
                    secret_env: vec!["FIRECRAWL_API_KEY".to_string()],
                },
            )
            .await
            .unwrap_err();

        harness
            .cloud_runtime
            .decide_approval(
                &secret_approval_id,
                crate::approval::ApprovalDecision::AllowOnce {
                    rationale: "operator approved secret_env".to_string(),
                    risk_tags: Vec::new(),
                },
            )
            .await
            .unwrap();

        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let reply_text = reply.payload["text"].as_str().unwrap_or("");
        assert_eq!(std::fs::read_to_string(&out_file).unwrap(), secret_value);
        assert!(
            reply_text.contains("ECHO:[INJECTED_SECRET_BLOCKED]"),
            "{reply_text}"
        );
        assert!(!reply_text.contains(secret_value), "{reply_text}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_edge_secret_materialization_enforces_scope_and_rejects_unauthorized_aliases() {
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::new(
                secret_dir.path().join("cloud-secrets.json"),
                Arc::new(EdgeInMemorySecretBackend::new()),
            )
            .unwrap(),
        );
        secret_store
            .put(
                "OTHER_TARGET_KEY",
                "other-target-secret",
                crate::secret_store::SecretScopeKind::ExecutionTarget,
                Some("target-someone-else".to_string()),
            )
            .unwrap();
        let harness = spawn_edge_e2e_harness_with_secrets(
            PermissionMode::FullAccess,
            false,
            Some(secret_store),
        )
        .await;

        let marker = harness.edge_workspace.join("should-not-exist.txt");
        let session_id = "sess-edge-secret-scope-reject";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": format!("touch {}", marker.display()),
                        "sandbox_permissions": "require_escalated",
                        "requested_permissions": {
                            "secret_env": ["MISSING_SECRET"]
                        },
                        "justification": "missing secret must block execution"
                    })
                    .to_string(),
                ),
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": format!("touch {}", marker.display()),
                        "sandbox_permissions": "require_escalated",
                        "requested_permissions": {
                            "secret_env": ["OTHER_TARGET_KEY"]
                        },
                        "justification": "cross-target secret must block execution"
                    })
                    .to_string(),
                ),
            ],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "attempt unauthorized secrets on edge",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let text = reply.payload["text"].as_str().unwrap_or("");
        assert!(
            !marker.exists(),
            "failed secret preflight must not spawn command"
        );
        assert!(
            text.contains("not permitted in the current scope"),
            "{text}"
        );
        let jobs = harness
            .cloud_runtime
            .list_execution_jobs(crate::memory::ExecutionJobFilter {
                session_id: Some(session_id.to_string()),
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap();
        let mut errors = Vec::new();
        for job in &jobs {
            if let Some(error) = &job.error {
                errors.push(error.clone());
            }
            if let Some(cmd) = harness
                .cloud_runtime
                .get_edge_command(&job.id)
                .await
                .unwrap()
            {
                if let Some(error) = cmd.error {
                    errors.push(error);
                }
            }
        }
        assert!(
            errors.iter().any(|err| err.contains("MISSING_SECRET")),
            "expected MISSING_SECRET rejection in job errors: {errors:?}"
        );
        assert!(
            errors
                .iter()
                .any(|err| err.contains("not permitted in the current scope")),
            "expected cross-target scope rejection in job errors: {errors:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_edge_exec_archive_file_is_readable_while_state_dir_stays_protected() {
        let harness = spawn_edge_e2e_harness(PermissionMode::FullAccess, false).await;
        let session_id = "sess-edge-archive-readable";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": "echo EDGE_ARCHIVE_MARKER_VALUE"
                    })
                    .to_string(),
                ),
                (
                    "read".to_string(),
                    serde_json::json!({
                        "path": harness.edge_credential_path.to_string_lossy()
                    })
                    .to_string(),
                ),
            ],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let first_receipt = session
            .send_as_principal_with_options(
                "run exec and try reading credential",
                "Test-Human",
                principal_id.clone(),
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let first_reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &first_receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let first_text = first_reply.payload["text"].as_str().unwrap_or("");
        assert!(
            first_text.contains("protected_paths"),
            "credential file in state_dir must stay protected: {first_text}"
        );

        let archive_file = std::fs::read_dir(&harness.edge_artifact_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| path.extension().and_then(|ext| ext.to_str()) == Some("log"))
            .expect("edge exec archive log file");
        let verify_session_id = "sess-edge-archive-readable-read";
        harness.planned_calls.lock().unwrap().insert(
            verify_session_id.to_string(),
            vec![(
                "read".to_string(),
                serde_json::json!({
                    "path": archive_file.to_string_lossy()
                })
                .to_string(),
            )],
        );
        let verify_session = create_e2e_session(
            &harness.cloud_runtime,
            verify_session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let second_receipt = verify_session
            .send_as_principal_with_options(
                "read edge archive log",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let second_reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            verify_session_id,
            &second_receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let second_text = second_reply.payload["text"].as_str().unwrap_or("");
        assert!(
            second_text.contains("EDGE_ARCHIVE_MARKER_VALUE"),
            "expected readable edge archive log, got: {second_text}"
        );
    }

    #[tokio::test]
    async fn e2e_edge_read_delivers_middle_and_tail_with_the_calling_context_budget() {
        let harness = spawn_edge_e2e_harness(PermissionMode::FullAccess, false).await;
        let session_id = "edge-read-context-budget";
        let path = harness.edge_workspace.join("edge-large.txt");
        let content = format!(
            "{}MIDDLE_PROOF{}TAIL_PROOF",
            "a".repeat(12_000),
            "b".repeat(12_000)
        );
        std::fs::write(&path, &content).unwrap();
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![(
                "read".to_string(),
                serde_json::json!({"path":path}).to_string(),
            )],
        );
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::FullAccess),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "read edge file",
                "Test-Human",
                harness.cloud_runtime.identity().principal_id.clone(),
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        let text = reply.payload["text"].as_str().unwrap_or("");
        assert!(
            text.contains("complete=true") && text.contains(&content),
            "expected a single intact tool page, received {} bytes, beginning {:.190}",
            text.len(),
            text
        );
    }

    #[tokio::test]
    async fn heartbeat_sends_release_target_and_notifies_release_hint_watch() {
        let Some(expected_target) = crate::edge_update::current_edge_release_target() else {
            return;
        };
        let expected_sha = "b".repeat(64);
        let seen_target = Arc::new(std::sync::Mutex::new(None::<String>));
        let seen_target_capture = Arc::clone(&seen_target);
        let hint_sha = expected_sha.clone();

        let app = Router::new()
            .route(
                "/api/edge/nodes/:id/challenge",
                post(|| async {
                    Json(ExecutionNodeIdentityChallenge {
                        challenge_id: "ch-1".to_string(),
                        nonce: "nonce-1".to_string(),
                        expires_at: Utc::now() + chrono::Duration::minutes(5),
                    })
                }),
            )
            .route(
                "/api/edge/nodes/:id/connect",
                post(|| async {
                    Json(ExecutionNodeConnection {
                        token: "conn-tok-1".to_string(),
                        expires_at: Utc::now() + chrono::Duration::minutes(15),
                    })
                }),
            )
            .route(
                "/api/edge/nodes/:id/heartbeat",
                post(move |headers: axum::http::HeaderMap| {
                    let seen_target_capture = Arc::clone(&seen_target_capture);
                    let hint_sha = hint_sha.clone();
                    async move {
                        let target_header = headers
                            .get(crate::edge_update::EDGE_RELEASE_TARGET_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        *seen_target_capture.lock().unwrap() = target_header;
                        let mut resp_headers = axum::http::HeaderMap::new();
                        resp_headers.insert(
                            axum::http::header::HeaderName::from_static(
                                crate::edge_update::EDGE_LATEST_SHA256_HEADER,
                            ),
                            axum::http::HeaderValue::from_str(&hint_sha).unwrap(),
                        );
                        (
                            resp_headers,
                            Json(ExecutionNodeRecord {
                                id: "node-hint-1".to_string(),
                                revision: 1,
                                owner_principal_id: "principal-1".to_string(),
                                name: "Hint Node".to_string(),
                                status: crate::memory::ExecutionNodeStatus::Online,
                                device_key_fingerprint: "fp-1".to_string(),
                                device_public_key: "pk-1".to_string(),
                                protocol_version: 1,
                                platform: None,
                                capabilities: Vec::new(),
                                metadata: serde_json::json!({}),
                                last_seen_at: Some(Utc::now()),
                                created_at: Utc::now(),
                                updated_at: Utc::now(),
                            }),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let identity = generate_device_identity().unwrap();
        let creds = EdgeNodeCredentials {
            server_url: format!("http://{addr}"),
            node_id: "node-hint-1".to_string(),
            device_key_fingerprint: identity.fingerprint,
            device_public_key: identity.public_key,
            device_private_key_pkcs8: identity.private_key_pkcs8,
        };
        let gateway = EdgeGatewayClient::new(&creds.server_url).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let mut cfg = crate::config::AppConfig::default();
        cfg.permissions.workspace_root = temp.path().to_string_lossy().into_owned();
        let runtime = MorphzRuntime::builder(cfg, Arc::new(crate::edge_app::EdgeOfflineClient))
            .database_path(temp.path().join("hint.db").to_string_lossy())
            .build()
            .await
            .unwrap();
        let (tx, rx) = tokio::sync::watch::channel(None);
        let worker = EdgeNodeWorker::new(
            gateway,
            creds,
            EdgeNodeAdvertisement {
                platform: Some("test".to_string()),
                capabilities: Vec::new(),
                metadata: serde_json::json!({}),
                targets: Vec::new(),
            },
            runtime,
            EdgeWorkerConfig::default(),
        )
        .with_release_hint_sender(tx);

        worker.advertise().await.unwrap();
        assert_eq!(
            seen_target.lock().unwrap().as_deref(),
            Some(expected_target)
        );
        assert_eq!(rx.borrow().as_deref(), Some(expected_sha.as_str()));

        server.abort();
    }

    #[test]
    fn edge_node_activity_claim_to_job_handoff_prevents_premature_idle() {
        let activity = Arc::new(EdgeNodeActivity::new());
        assert_eq!(activity.in_flight_count(), 0);

        let claim_guard = activity.begin_claim();
        assert_eq!(activity.in_flight_count(), 1);

        let job_guard = activity.begin_job();
        assert_eq!(activity.in_flight_count(), 2);

        drop(claim_guard);
        assert_eq!(activity.in_flight_count(), 1);

        drop(job_guard);
        assert_eq!(activity.in_flight_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_request_approval_runs_in_workspace_exec_and_files_on_edge_without_approval() {
        let harness = spawn_edge_e2e_harness(PermissionMode::RequestApproval, false).await;
        let session_id = "sess-edge-in-workspace-direct";
        let created_file = harness.edge_workspace.join("hello.txt");
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![
                (
                    "write".to_string(),
                    serde_json::json!({
                        "path": "hello.txt",
                        "content": "edge-direct-ok",
                        "mode": "create",
                    })
                    .to_string(),
                ),
                (
                    "read".to_string(),
                    serde_json::json!({"path": "hello.txt"}).to_string(),
                ),
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": "cat hello.txt",
                    })
                    .to_string(),
                ),
            ],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::RequestApproval),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "write, read and exec inside workspace",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&created_file).unwrap(),
            "edge-direct-ok"
        );
        let reply_text = reply.payload["text"].as_str().unwrap_or("");
        assert!(reply_text.contains("edge-direct-ok"), "{reply_text}");
        let approvals = harness
            .cloud_runtime
            .query_events(crate::memory::QueryFilter {
                session_id: Some(session_id.to_string()),
                types: vec!["approval_requested".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(
            approvals.is_empty(),
            "in-workspace Edge operations should not prompt approvals: {approvals:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn e2e_cloud_sandbox_full_access_edge_runs_commands_directly_under_request_approval_but_gates_secret_env(
    ) {
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::new(
                secret_dir.path().join("cloud-secrets.json"),
                Arc::new(EdgeInMemorySecretBackend::new()),
            )
            .unwrap(),
        );
        let secret_value = "sbx-secret-7788";
        secret_store
            .put(
                "SANDBOX_API_KEY",
                secret_value,
                crate::secret_store::SecretScopeKind::Runtime,
                None,
            )
            .unwrap();
        let harness = spawn_edge_e2e_harness_with_options(
            PermissionMode::RequestApproval,
            true,
            false,
            Some(secret_store),
        )
        .await;
        let outside = harness
            .edge_workspace
            .parent()
            .unwrap()
            .join("outside-sandbox-ok");
        std::fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("note.txt");
        let secret_out = harness.edge_workspace.join("sandbox-secret-out.txt");
        let session_id = "sess-sandbox-full-access-edge";
        harness.planned_calls.lock().unwrap().insert(
            session_id.to_string(),
            vec![
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": format!("printf 'sandbox-free-exec' > {} && cat {}", outside_file.display(), outside_file.display()),
                    })
                    .to_string(),
                ),
                (
                    "exec".to_string(),
                    serde_json::json!({
                        "command": format!("printf '%s' \"$SANDBOX_API_KEY\" > {} && printf 'OK'", secret_out.display()),
                        "sandbox_permissions": "require_escalated",
                        "requested_permissions": {
                            "secret_env": ["SANDBOX_API_KEY"]
                        },
                        "justification": "调用需要 SANDBOX_API_KEY 凭据的云端沙盒命令"
                    })
                    .to_string(),
                ),
            ],
        );
        let principal_id = harness.cloud_runtime.identity().principal_id.clone();
        let context_id = harness.cloud_runtime.identity().context_id.clone();
        let session = create_e2e_session(
            &harness.cloud_runtime,
            session_id,
            Some(PermissionMode::RequestApproval),
        )
        .await;
        let receipt = session
            .send_as_principal_with_options(
                "run free sandbox exec then secret_env exec",
                "Test-Human",
                principal_id,
                None,
                crate::runtime::SessionMessageOptions {
                    target_id: Some(harness.target_id.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let approval_id = wait_for_pending_approval_in_collapsed_snapshot(
            &harness.cloud_runtime,
            &context_id,
            session_id,
            None,
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&outside_file).unwrap(),
            "sandbox-free-exec",
            "first command without secret_env should already have executed freely inside full-access sandbox"
        );
        assert!(
            !secret_out.exists(),
            "second command with secret_env must wait for approval"
        );
        let approval = harness
            .cloud_runtime
            .get_pending_approval(&approval_id)
            .await
            .unwrap()
            .expect("pending secret_env approval");
        assert_eq!(
            approval.request.justification,
            "调用需要 SANDBOX_API_KEY 凭据的云端沙盒命令"
        );
        assert!(matches!(
            approval.request.action,
            ApprovalAction::Shell { .. }
        ));

        harness
            .cloud_runtime
            .decide_approval(
                &approval_id,
                crate::approval::ApprovalDecision::AllowOnce {
                    rationale: "approved sandbox secret_env".to_string(),
                    risk_tags: Vec::new(),
                },
            )
            .await
            .unwrap();
        let _reply = wait_reply_or_dump(
            &harness.cloud_runtime,
            session_id,
            &receipt.event_id,
            std::time::Duration::from_secs(15),
        )
        .await;
        assert_eq!(std::fs::read_to_string(&secret_out).unwrap(), secret_value);
        let approvals = harness
            .cloud_runtime
            .query_events(crate::memory::QueryFilter {
                session_id: Some(session_id.to_string()),
                types: vec!["approval_requested".to_string()],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            approvals.len(),
            1,
            "only secret_env should require approval"
        );
    }

    #[tokio::test]
    async fn wait_until_idle_does_not_miss_concurrent_notify() {
        let temp = tempfile::tempdir().unwrap();
        let mut cfg = crate::config::AppConfig::default();
        cfg.permissions.workspace_root = temp.path().to_string_lossy().into_owned();
        let runtime = MorphzRuntime::builder(cfg, Arc::new(crate::edge_app::EdgeOfflineClient))
            .database_path(temp.path().join("idle.db").to_string_lossy())
            .build()
            .await
            .unwrap();
        let activity = Arc::new(EdgeNodeActivity::default());
        let (_tx, mut shutdown) = tokio::sync::watch::channel(false);
        let guard = activity.begin_job();
        let waiter_activity = Arc::clone(&activity);
        let waiter = tokio::spawn(async move {
            waiter_activity
                .wait_until_idle(&runtime, &mut shutdown)
                .await
        });
        tokio::task::yield_now().await;
        drop(guard);
        let idle = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("wait_until_idle should wake promptly when last job finishes")
            .unwrap();
        assert!(idle);
    }
}
