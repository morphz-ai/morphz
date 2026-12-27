use super::artifact_staging::{
    create_canonical_directory_archive, publish_spooled_local_directory,
    validate_archive_link_target, validate_archive_relative_path, StagedArtifactKind,
};
use super::dispatcher_and_tools::{
    exec_arguments_invoke_ssh, runtime_managed_ssh_registration_for_host,
    runtime_managed_ssh_target_id, target_runtime_availability, ManagedSshAvailabilityProbe,
};
use super::edge_backends::new_artifact_relay_claimant_id;
#[cfg(windows)]
use super::managed_ssh_auth::read_windows_ssh_askpass_value;
use super::managed_ssh_auth::{
    managed_ssh_credentials, managed_ssh_endpoint_from_expanded, runtime_managed_ssh_host_id,
    ManagedSshAuthentication, ManagedSshCredentialMaterial,
};
use super::managed_ssh_backend::{
    managed_ssh_file_tool_command, managed_ssh_posix_remote_command,
    validate_managed_ssh_endpoint_for_transfer, MANAGED_SSH_FILE_TOOL_SCRIPT,
};
#[cfg(unix)]
use super::routing_and_policy::shell_quote;
use super::routing_and_policy::{build_managed_ssh_exec_arguments, shell_quote_remote_path};
use super::*;
use crate::approval::ApprovalAction;
use crate::config::ManagedSshTargetConfig;
use crate::memory::sqlite::SqliteStore;
use crate::memory::{
    EdgeExecutionStore, ExecutionJobRecord, ExecutionJobStatus, ExecutionRetrySafety,
    ExecutionTargetAuthorizationStore, ExecutionTargetKind, ExecutionTargetRecord,
    ExecutionTargetRegistration, ExecutionTargetStatus, ExecutionTargetStore,
};
use crate::secret_store::{SecretScopeKind, SecretStore, SecretValueBackend};
use crate::tool::{Tool, ToolExecutionRouting, CURRENT_PRINCIPAL_ID};
use chrono::Utc;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, RwLock};
use zeroize::Zeroizing;

#[cfg(windows)]
fn decode_windows_managed_ssh_arguments(command: &str) -> Vec<String> {
    use base64::Engine as _;

    let encoded = command
        .strip_prefix("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ")
        .expect("Windows Managed SSH command must use PowerShell EncodedCommand");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .unwrap();
    assert_eq!(bytes.len() % 2, 0);
    let units = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect::<Vec<_>>();
    let script = String::from_utf16(&units).unwrap();
    for value in script.split("(D '").skip(1) {
        let Some(encoded) = value.split_once("')").map(|(encoded, _)| encoded) else {
            continue;
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
            continue;
        };
        if let Ok(arguments) = serde_json::from_slice::<Vec<String>>(&bytes) {
            return arguments;
        }
    }
    panic!("Windows Managed SSH EncodedCommand did not contain an SSH argument array");
}

struct AlwaysAvailableManagedSshProbe;

#[async_trait::async_trait]
impl ManagedSshAvailabilityProbe for AlwaysAvailableManagedSshProbe {
    async fn authenticate(
        &self,
        _endpoint: &ManagedSshEndpoint,
    ) -> Result<(), TargetExecutionError> {
        Ok(())
    }
}

struct UnavailableManagedSshProbe;

#[async_trait::async_trait]
impl ManagedSshAvailabilityProbe for UnavailableManagedSshProbe {
    async fn authenticate(
        &self,
        _endpoint: &ManagedSshEndpoint,
    ) -> Result<(), TargetExecutionError> {
        Err("test authentication failure".into())
    }
}

fn test_runtime_managed_ssh_provisioner(
    store: Arc<dyn ExecutionTargetStore>,
    endpoints: Arc<RwLock<HashMap<String, ManagedSshEndpoint>>>,
    secrets: Arc<SecretStore>,
) -> RuntimeManagedSshProvisioner {
    RuntimeManagedSshProvisioner::new(
        store,
        endpoints,
        secrets,
        "principal-default".to_string(),
        "policy-a".to_string(),
    )
    .with_test_host_and_probe(
        runtime_managed_ssh_host_id(),
        Arc::new(AlwaysAvailableManagedSshProbe),
    )
}

#[test]
fn unmanaged_ssh_detection_distinguishes_command_lookup_from_invocation() {
    let invokes_ssh = |command: &str| {
        exec_arguments_invoke_ssh(&serde_json::json!({"command": command}).to_string()).unwrap()
    };

    assert!(!invokes_ssh("command -v ssh"));
    assert!(!invokes_ssh("command -V scp"));
    assert!(!invokes_ssh("env command -v sftp"));
    assert!(!invokes_ssh("type ssh; which scp; command -v sftp"));

    assert!(invokes_ssh("ssh root@example.invalid"));
    assert!(invokes_ssh("command ssh root@example.invalid"));
    assert!(invokes_ssh("command -p ssh root@example.invalid"));
    assert!(invokes_ssh("command -- sftp example.invalid"));
}

#[test]
fn artifact_relay_claimants_are_unique_inside_one_process() {
    let first = new_artifact_relay_claimant_id();
    let second = new_artifact_relay_claimant_id();
    assert_ne!(first, second);
    assert!(first.starts_with("artifact-relay:"));
}

#[derive(Default)]
struct TestSecretBackend {
    values: Mutex<HashMap<String, String>>,
}

impl SecretValueBackend for TestSecretBackend {
    fn backend_id(&self) -> &'static str {
        "managed_ssh_test"
    }

    fn storage_kind(&self) -> &'static str {
        "memory"
    }

    fn put(&self, locator: &str, value: &str) -> Result<(), String> {
        self.values
            .lock()
            .map_err(|_| "test secret backend poisoned".to_string())?
            .insert(locator.to_string(), value.to_string());
        Ok(())
    }

    fn get(&self, locator: &str) -> Result<Option<String>, String> {
        Ok(self
            .values
            .lock()
            .map_err(|_| "test secret backend poisoned".to_string())?
            .get(locator)
            .cloned())
    }

    fn delete(&self, locator: &str) -> Result<bool, String> {
        Ok(self
            .values
            .lock()
            .map_err(|_| "test secret backend poisoned".to_string())?
            .remove(locator)
            .is_some())
    }
}

fn test_secret_store(path: &Path) -> Arc<SecretStore> {
    Arc::new(
        SecretStore::new(
            path.join("managed-secrets.json"),
            Arc::new(TestSecretBackend::default()),
        )
        .unwrap(),
    )
}

#[test]
fn managed_ssh_artifact_paths_expand_current_user_home_without_shell_injection() {
    assert_eq!(shell_quote_remote_path("~"), "\"$HOME\"");
    assert_eq!(
        shell_quote_remote_path("~/Codes/miao-social/exports/recent 3d.pdf"),
        "\"$HOME\"/'Codes/miao-social/exports/recent 3d.pdf'"
    );
    assert_eq!(
        shell_quote_remote_path("/srv/data/recent 3d.pdf"),
        "'/srv/data/recent 3d.pdf'"
    );
}

fn remote_job_fixture() -> ExecutionJobRecord {
    let now = Utc::now();
    ExecutionJobRecord {
        id: "job-a".to_string(),
        revision: 0,
        activation_id: "activation-a".to_string(),
        thread_id: "thread-a".to_string(),
        agent_id: "agent-a".to_string(),
        context_id: "context-a".to_string(),
        session_id: "session-a".to_string(),
        initiating_principal_id: Some("principal-a".to_string()),
        target_id: "target-a".to_string(),
        tool_call_id: "call-a".to_string(),
        tool_name: "exec".to_string(),
        request: serde_json::json!({
            EXECUTION_ROUTE_REQUEST_KEY: {
                "route_id": "route-a",
                "target_id": "target-a",
                "target_revision": 2,
                "provider_node_id": "node-a",
                "backend_kind": "edge_node",
                "endpoint_ref": null,
                "policy_digest": "target-policy"
            }
        }),
        status: ExecutionJobStatus::Queued,
        retry_safety: ExecutionRetrySafety::AtMostOnce,
        claimed_by: None,
        claim_token: None,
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
fn edge_route_carries_immutable_job_authority_scope() {
    let job = remote_job_fixture();
    let route = edge_command_route_from_job(&job).unwrap();
    let scope = edge_execution_scope_from_route(&route).unwrap();
    assert_eq!(scope.principal_id, "principal-a");
    assert_eq!(scope.thread_id, "thread-a");
    let frozen: ExecutionRouteSnapshot = serde_json::from_value(route).unwrap();
    assert_eq!(frozen.target_id, "target-a");
    assert_eq!(frozen.provider_node_id.as_deref(), Some("node-a"));
}

#[test]
fn remote_preflight_keeps_target_paths_target_local() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-edge".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: Some("node-a".to_string()),
        kind: ExecutionTargetKind::EdgeNode,
        name: "Edge".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec!["read".to_string()],
        metadata: serde_json::json!({}),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    let requirement =
        remote_target_approval_requirement(&target, "read", r#"{"path":"src/lib.rs"}"#).unwrap();
    assert_eq!(
        requirement.requested.read_roots,
        vec![std::path::PathBuf::from("src/lib.rs")]
    );
    assert!(matches!(
        requirement.action,
        ApprovalAction::ToolOperation { ref operation, .. }
            if operation == "execute_on_remote_target"
    ));
    let search = remote_target_approval_requirement(
        &target,
        "search",
        r#"{"query":"needle","paths":["src","tests"]}"#,
    )
    .unwrap();
    assert_eq!(
        search.requested.read_roots,
        vec![
            std::path::PathBuf::from("src"),
            std::path::PathBuf::from("tests")
        ]
    );
}

#[test]
fn runtime_managed_ssh_registration_publishes_core_tools_and_transfer() {
    let temp = tempfile::TempDir::new().unwrap();
    let known_hosts = temp.path().join("known_hosts");
    std::fs::write(&known_hosts, "server.example ssh-ed25519 AAAA\n").unwrap();
    let endpoint = ManagedSshEndpoint {
        destination: None,
        host: "server.example".to_string(),
        user: Some("deploy".to_string()),
        port: 2222,
        known_hosts_file: known_hosts,
        approved: true,
        config_digest: None,
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: None,
        private_key_passphrase_secret: None,
        password_secret: None,
    };
    let config = ManagedSshTargetConfig {
        id: "target-server".to_string(),
        name: "Server".to_string(),
        endpoint_ref: "server".to_string(),
        platform: Some("linux-x86_64".to_string()),
        workspace_root: Some("/srv/app".to_string()),
        ..ManagedSshTargetConfig::default()
    };

    let registration =
        runtime_managed_ssh_registration(&config, &endpoint, "principal-a", "policy-a").unwrap();

    assert_eq!(registration.kind, ExecutionTargetKind::ManagedSsh);
    assert_eq!(registration.status, ExecutionTargetStatus::Online);
    assert_eq!(
        registration.owner_principal_id.as_deref(),
        Some("principal-a")
    );
    assert_eq!(registration.provider_node_id, None);
    assert_eq!(
        registration.capabilities,
        vec![
            "exec",
            "read",
            "write",
            "edit",
            "search",
            "list_skills",
            "transfer"
        ]
    );
    assert_eq!(registration.metadata["execution_location"], "runtime");
    assert_eq!(registration.metadata["endpoint_ref"], "server");
    assert_eq!(registration.metadata["auth_mode"], "key_only");
    assert_eq!(registration.metadata["password_secret_configured"], false);
    assert_eq!(
        registration.metadata["private_key_secret_configured"],
        false
    );
    assert_eq!(
        registration.metadata["private_key_passphrase_secret_configured"],
        false
    );
    assert_eq!(registration.metadata["credential_source"], "host_openssh");
    assert!(registration.metadata["runtime_host_id"]
        .as_str()
        .is_some_and(|value| value.starts_with("runtime-host-")));
    assert_eq!(registration.metadata["protocol_version"], 4);
}

#[test]
fn static_managed_ssh_endpoint_accepts_a_password_secret_alias_not_a_value() {
    let temp = tempfile::TempDir::new().unwrap();
    let known_hosts = temp.path().join("known_hosts");
    std::fs::write(&known_hosts, "server.example ssh-ed25519 AAAA\n").unwrap();
    let encoded = serde_json::json!({
        "host": "server.example",
        "user": "deploy",
        "port": 22,
        "known_hosts_file": known_hosts,
        "approved": true,
        "auth_mode": "password_only",
        "password_secret": "PRODUCTION_SSH_PASSWORD"
    });
    let endpoint: ManagedSshEndpoint = serde_json::from_value(encoded.clone()).unwrap();

    endpoint.validate().unwrap();
    assert_eq!(endpoint.auth_mode, ManagedSshAuthMode::PasswordOnly);
    assert_eq!(
        endpoint.password_secret.as_deref(),
        Some("PRODUCTION_SSH_PASSWORD")
    );
    assert!(!encoded.to_string().contains("password-value"));
}

#[test]
fn managed_ssh_arguments_pin_transport_and_ignore_agent_permissions() {
    let temp = tempfile::TempDir::new().unwrap();
    let known_hosts = temp.path().join("known_hosts");
    std::fs::write(&known_hosts, "server.example ssh-ed25519 AAAA\n").unwrap();
    let endpoint = ManagedSshEndpoint {
        destination: None,
        host: "server.example".to_string(),
        user: Some("deploy".to_string()),
        port: 2222,
        known_hosts_file: known_hosts.clone(),
        approved: true,
        config_digest: None,
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: None,
        private_key_passphrase_secret: None,
        password_secret: None,
    };
    validate_managed_ssh_endpoint_for_transfer("server", &endpoint).unwrap();

    let prepared = build_managed_ssh_exec_arguments(
        "server",
        &endpoint,
        "target-server",
        r#"{
                "command":"printf '%s' \"$TOKEN\"",
                "cwd":"/srv/app dir",
                "wait_ms":2500,
                "sandbox_permissions":"use_default",
                "requested_permissions":{"write_paths":["/"]}
            }"#,
        &ManagedSshCredentialMaterial::default(),
    )
    .unwrap();
    let prepared: serde_json::Value = serde_json::from_str(&prepared).unwrap();
    let command = prepared["command"].as_str().unwrap();

    #[cfg(unix)]
    {
        assert!(command.contains("'ssh' '-F' '/dev/null'"));
        assert!(command.contains("'IdentitiesOnly=no'"));
        assert!(command.contains("'ConnectTimeout=30'"));
        assert!(command.contains("'ConnectionAttempts=1'"));
        assert!(command.contains("'ServerAliveInterval=15'"));
        assert!(command.contains("'ServerAliveCountMax=2'"));
        assert!(command.contains("'StrictHostKeyChecking=yes'"));
        assert!(command.contains("'deploy@server.example'"));
        let expected_remote =
            managed_ssh_posix_remote_command("cd -- '/srv/app dir' && printf '%s' \"$TOKEN\"");
        assert!(command.contains(&shell_quote(&expected_remote)));
    }
    #[cfg(windows)]
    {
        let arguments = decode_windows_managed_ssh_arguments(command);
        for expected in [
            "-F",
            "NUL",
            "IdentitiesOnly=no",
            "ConnectTimeout=30",
            "ConnectionAttempts=1",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=2",
            "StrictHostKeyChecking=yes",
            "deploy@server.example",
        ] {
            assert!(arguments.iter().any(|argument| argument == expected));
        }
        let expected_remote =
            managed_ssh_posix_remote_command("cd -- '/srv/app dir' && printf '%s' \"$TOKEN\"");
        assert!(arguments
            .iter()
            .any(|argument| argument == &expected_remote));
    }
    assert_eq!(prepared["sandbox_permissions"], "require_escalated");
    assert_eq!(prepared["requested_permissions"]["network"], true);
    assert_eq!(
        prepared["requested_permissions"]["read_paths"][0],
        known_hosts.to_string_lossy().as_ref()
    );
    let expected_secret_env =
        if std::env::var_os("SSH_AUTH_SOCK").is_some_and(|value| !value.is_empty()) {
            serde_json::json!(["SSH_AUTH_SOCK"])
        } else {
            serde_json::json!([])
        };
    assert_eq!(
        prepared["requested_permissions"]["secret_env"],
        expected_secret_env
    );
    assert!(prepared["requested_permissions"]
        .get("write_paths")
        .is_none());
}

#[test]
fn managed_ssh_password_uses_one_shot_askpass_without_serializing_the_value() {
    let endpoint = ManagedSshEndpoint {
        destination: Some("workspace.featurize.cn".to_string()),
        host: "workspace.featurize.cn".to_string(),
        user: Some("featurize".to_string()),
        port: 47_557,
        known_hosts_file: PathBuf::new(),
        approved: true,
        config_digest: Some("sha256:test".to_string()),
        auth_mode: ManagedSshAuthMode::PasswordOnly,
        private_key_secret: None,
        private_key_passphrase_secret: None,
        password_secret: Some("FEATURIZE_SSH_PASSWORD".to_string()),
    };
    let password = "password-value-that-must-not-be-serialized";
    let authentication = ManagedSshAuthentication {
        password: Some(Arc::new(Zeroizing::new(password.to_string()))),
        ..ManagedSshAuthentication::default()
    };
    let credentials = managed_ssh_credentials(&endpoint, &authentication).unwrap();
    let askpass = credentials.askpass.as_ref().unwrap();
    let prepared = build_managed_ssh_exec_arguments(
        "runtime_ssh_test",
        &endpoint,
        "target-ssh-test",
        r#"{"command":"whoami"}"#,
        &credentials,
    )
    .unwrap();
    let prepared_json: serde_json::Value = serde_json::from_str(&prepared).unwrap();
    let command = prepared_json["command"].as_str().unwrap();

    assert!(!prepared.contains(password));
    #[cfg(unix)]
    assert!(!std::fs::read_to_string(&askpass.helper_path)
        .unwrap()
        .contains(password));
    #[cfg(unix)]
    assert!(command.starts_with("'env' "));
    #[cfg(windows)]
    assert!(command.starts_with("powershell.exe "));
    #[cfg(unix)]
    assert!(command.contains("'PreferredAuthentications=password'"));
    #[cfg(unix)]
    assert!(command.contains("'PubkeyAuthentication=no'"));
    assert_eq!(
        prepared_json["requested_permissions"]["secret_env"],
        serde_json::json!(["FEATURIZE_SSH_PASSWORD"])
    );

    #[cfg(unix)]
    {
        let output = std::process::Command::new(&askpass.helper_path)
            .arg("Enter passphrase for key")
            .env(
                "MORPHZ_SSH_PASSWORD_FIFO",
                askpass.password_pipe_path.as_ref().unwrap(),
            )
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());

        let output = std::process::Command::new(&askpass.helper_path)
            .arg("featurize@workspace.featurize.cn's password:")
            .env(
                "MORPHZ_SSH_PASSWORD_FIFO",
                askpass.password_pipe_path.as_ref().unwrap(),
            )
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("{password}\n")
        );
    }
    #[cfg(windows)]
    {
        assert!(read_windows_ssh_askpass_value(
            "Enter passphrase for key",
            askpass.password_pipe_path.as_deref(),
            None,
        )
        .is_err());
        assert_eq!(
            read_windows_ssh_askpass_value(
                "featurize@workspace.featurize.cn's password:",
                askpass.password_pipe_path.as_deref(),
                None,
            )
            .unwrap()
            .as_str(),
            password
        );
    }
}

#[test]
fn managed_ssh_private_key_is_ephemeral_and_passphrase_uses_askpass() {
    let endpoint = ManagedSshEndpoint {
        destination: Some("compute.example".to_string()),
        host: "compute.example".to_string(),
        user: Some("researcher".to_string()),
        port: 22,
        known_hosts_file: PathBuf::new(),
        approved: true,
        config_digest: Some("sha256:test".to_string()),
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: Some("SCNET_SSH_KEY".to_string()),
        private_key_passphrase_secret: Some("SCNET_SSH_KEY_PASSPHRASE".to_string()),
        password_secret: None,
    };
    let private_key =
        "-----BEGIN OPENSSH PRIVATE KEY-----\ntest-material\n-----END OPENSSH PRIVATE KEY-----";
    let passphrase = "private-key-passphrase";
    let authentication = ManagedSshAuthentication {
        private_key: Some(Arc::new(Zeroizing::new(private_key.to_string()))),
        private_key_passphrase: Some(Arc::new(Zeroizing::new(passphrase.to_string()))),
        password: None,
    };
    let credentials = managed_ssh_credentials(&endpoint, &authentication).unwrap();
    let identity_path = credentials.identity.as_ref().unwrap().path.clone();
    assert_eq!(
        std::fs::read_to_string(&identity_path).unwrap(),
        format!("{private_key}\n")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&identity_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    let prepared = build_managed_ssh_exec_arguments(
        "runtime_ssh_test",
        &endpoint,
        "target-ssh-test",
        r#"{"command":"hostname"}"#,
        &credentials,
    )
    .unwrap();
    let prepared_json: serde_json::Value = serde_json::from_str(&prepared).unwrap();
    let command = prepared_json["command"].as_str().unwrap();
    assert!(!prepared.contains(private_key));
    assert!(!prepared.contains(passphrase));
    #[cfg(unix)]
    assert!(command.starts_with("'env' "));
    #[cfg(unix)]
    assert!(command.contains("'-u' 'SCNET_SSH_KEY'"));
    #[cfg(unix)]
    assert!(command.contains("'-u' 'SCNET_SSH_KEY_PASSPHRASE'"));
    #[cfg(unix)]
    assert!(command.contains("'-u' 'SSH_AUTH_SOCK'"));
    #[cfg(unix)]
    assert!(command.contains("'IdentityFile=none'"));
    #[cfg(unix)]
    assert!(command.contains("'IdentitiesOnly=yes'"));
    #[cfg(unix)]
    assert!(command.contains(&shell_quote(&identity_path.display().to_string())));
    #[cfg(unix)]
    assert!(command.contains("'BatchMode=no'"));
    #[cfg(unix)]
    assert!(command.contains("'PreferredAuthentications=publickey'"));
    #[cfg(windows)]
    assert!(command.starts_with("powershell.exe "));
    assert_eq!(
        prepared_json["requested_permissions"]["secret_env"],
        serde_json::json!(["SCNET_SSH_KEY", "SCNET_SSH_KEY_PASSPHRASE"])
    );

    let askpass = credentials.askpass.as_ref().unwrap();
    #[cfg(unix)]
    {
        let output = std::process::Command::new(&askpass.helper_path)
            .arg(format!(
                "Enter passphrase for key '{}':",
                identity_path.display()
            ))
            .env(
                "MORPHZ_SSH_KEY_PASSPHRASE_FIFO",
                askpass.key_passphrase_pipe_path.as_ref().unwrap(),
            )
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("{passphrase}\n")
        );
    }
    #[cfg(windows)]
    assert_eq!(
        read_windows_ssh_askpass_value(
            &format!("Enter passphrase for key '{}':", identity_path.display()),
            None,
            askpass.key_passphrase_pipe_path.as_deref(),
        )
        .unwrap()
        .as_str(),
        passphrase
    );

    drop(credentials);
    assert!(!identity_path.exists());
}

#[test]
fn managed_ssh_private_key_preflight_uses_only_target_bound_secrets() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-ssh-key".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: "SSH compute.example".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({
            "execution_location": "runtime",
            "auth_mode": "key_only",
            "private_key_secret": "SCNET_SSH_KEY",
            "private_key_passphrase_secret": "SCNET_SSH_KEY_PASSPHRASE"
        }),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    let requirement = remote_target_approval_requirement(
        &target,
        "exec",
        r#"{"command":"hostname","requested_permissions":{"secret_env":["UNRELATED"]}}"#,
    )
    .unwrap();
    assert_eq!(
        requirement.requested.secret_env,
        vec!["SCNET_SSH_KEY", "SCNET_SSH_KEY_PASSPHRASE"]
    );
}

#[test]
fn managed_ssh_password_preflight_uses_only_the_target_bound_secret() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-ssh-password".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: "SSH featurize@workspace.featurize.cn:47557".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({
            "execution_location": "runtime",
            "auth_mode": "password_only",
            "password_secret": "FEATURIZE_SSH_PASSWORD"
        }),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    let requirement = remote_target_approval_requirement(
        &target,
        "exec",
        r#"{
                "command":"whoami",
                "requested_permissions":{"secret_env":["UNRELATED_SECRET"]}
            }"#,
    )
    .unwrap();

    assert_eq!(
        requirement.requested.secret_env,
        vec!["FEATURIZE_SSH_PASSWORD"]
    );
}

#[test]
fn runtime_host_uses_openssh_config_without_static_endpoint_files() {
    let endpoint = managed_ssh_endpoint_from_expanded(
        "production",
        "host production\nhostname server.example\nuser deploy\nport 2222\n",
    )
    .unwrap();
    assert_eq!(endpoint.destination.as_deref(), Some("production"));
    assert_eq!(endpoint.host, "server.example");
    assert_eq!(endpoint.user.as_deref(), Some("deploy"));
    assert_eq!(endpoint.port, 2222);
    assert!(endpoint.config_digest.is_some());

    let prepared = build_managed_ssh_exec_arguments(
        "runtime_alias",
        &endpoint,
        "target-ssh-runtime",
        r#"{"command":"uname -a","cwd":"/srv/app"}"#,
        &ManagedSshCredentialMaterial::default(),
    )
    .unwrap();
    let prepared: serde_json::Value = serde_json::from_str(&prepared).unwrap();
    let command = prepared["command"].as_str().unwrap();
    #[cfg(unix)]
    {
        assert!(command.starts_with("'ssh' "));
        assert!(!command.contains("'-F' '/dev/null'"));
        assert!(!command.contains("'IdentitiesOnly=no'"));
        assert!(command.contains("'ConnectTimeout=30'"));
        assert!(command.contains("'ConnectionAttempts=1'"));
        assert!(command.contains("'ServerAliveInterval=15'"));
        assert!(command.contains("'ServerAliveCountMax=2'"));
        assert!(command.contains("'StrictHostKeyChecking=yes'"));
        assert!(command.contains("'-l' 'deploy'"));
        assert!(command.contains("'-p' '2222'"));
        assert!(command.contains("'--' 'production'"));
    }
    #[cfg(windows)]
    {
        let arguments = decode_windows_managed_ssh_arguments(command);
        assert!(!arguments.iter().any(|argument| argument == "-F"));
        assert!(!arguments
            .iter()
            .any(|argument| argument == "IdentitiesOnly=no"));
        for expected in [
            "ConnectTimeout=30",
            "ConnectionAttempts=1",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=2",
            "StrictHostKeyChecking=yes",
            "-l",
            "deploy",
            "-p",
            "2222",
            "--",
            "production",
        ] {
            assert!(arguments.iter().any(|argument| argument == expected));
        }
    }
    assert_eq!(prepared["requested_permissions"]["network"], true);
    assert_eq!(
        prepared["requested_permissions"]["read_paths"],
        serde_json::json!([])
    );
}

#[test]
fn system_openssh_target_identity_is_scoped_to_the_runtime_host() {
    let endpoint = managed_ssh_endpoint_from_expanded(
        "mini-m4.local",
        "host mini-m4.local\nhostname mini-m4.local\nuser shafreeck\nport 22\n",
    )
    .unwrap();
    let first = runtime_managed_ssh_target_id(
        "principal-a",
        "mini-m4.local",
        &endpoint,
        "runtime-host-mini-m2",
    );
    let second = runtime_managed_ssh_target_id(
        "principal-a",
        "mini-m4.local",
        &endpoint,
        "runtime-host-mbp",
    );
    assert_ne!(first, second);
}

#[test]
fn secret_backed_ssh_target_identity_is_portable_between_runtime_hosts() {
    let mut endpoint = managed_ssh_endpoint_from_expanded(
        "mini-m4.local",
        "host mini-m4.local\nhostname mini-m4.local\nuser shafreeck\nport 22\n",
    )
    .unwrap();
    endpoint.private_key_secret = Some("SCNET_SSH_KEY".to_string());
    let first = runtime_managed_ssh_target_id(
        "principal-a",
        "mini-m4.local",
        &endpoint,
        "runtime-host-mini-m2",
    );
    let second = runtime_managed_ssh_target_id(
        "principal-a",
        "mini-m4.local",
        &endpoint,
        "runtime-host-mbp",
    );
    assert_eq!(first, second);
}

#[tokio::test]
async fn configured_system_openssh_registration_does_not_probe_remote() {
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(temp.path().join("configured-ssh.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let provisioner = RuntimeManagedSshProvisioner::new(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        Arc::clone(&endpoints),
        test_secret_store(temp.path()),
        "principal-default".to_string(),
        "policy-a".to_string(),
    )
    .with_test_host_and_probe("runtime-host-test-a", Arc::new(UnavailableManagedSshProbe));
    let endpoint = managed_ssh_endpoint_from_expanded(
        "mini-m4.local",
        "host mini-m4.local\nhostname mini-m4.local\nuser shafreeck\nport 22\n",
    )
    .unwrap();
    let config = ManagedSshTargetConfig {
        id: "target-configured-mini-m4".to_string(),
        name: "mini-m4".to_string(),
        endpoint_ref: "runtime_alias".to_string(),
        owner_principal_id: Some("principal-default".to_string()),
        platform: None,
        workspace_root: None,
    };

    let target = provisioner
        .register_configured_target(&config, endpoint)
        .await
        .unwrap();

    // The injected probe always fails. Online proves registration did not
    // invoke it: configured routes are dialed only when actually used.
    assert_eq!(target.status, ExecutionTargetStatus::Online);
    assert_eq!(target.metadata["credential_source"], "host_openssh");
    assert_eq!(target.metadata["runtime_host_id"], "runtime-host-test-a");
    assert!(target.last_seen_at.is_some());
    assert!(endpoints.read().unwrap().contains_key("runtime_alias"));
}

#[tokio::test]
async fn durable_system_openssh_route_restore_does_not_probe_remote() {
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(temp.path().join("restored-ssh.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let endpoint = managed_ssh_endpoint_from_expanded(
        "mini-m4.local",
        "host mini-m4.local\nhostname mini-m4.local\nuser shafreeck\nport 22\n",
    )
    .unwrap();
    let config = ManagedSshTargetConfig {
        id: "target-restored-mini-m4".to_string(),
        name: "mini-m4".to_string(),
        endpoint_ref: "runtime_alias".to_string(),
        owner_principal_id: Some("principal-default".to_string()),
        platform: None,
        workspace_root: None,
    };
    let registration = runtime_managed_ssh_registration_for_host(
        &config,
        &endpoint,
        "principal-default",
        "policy-a",
        "runtime-host-test-a",
    )
    .unwrap();
    let target = store.register_execution_target(registration).await.unwrap();
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let provisioner = RuntimeManagedSshProvisioner::new(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        Arc::clone(&endpoints),
        test_secret_store(temp.path()),
        "principal-default".to_string(),
        "policy-a".to_string(),
    )
    .with_test_host_and_probe("runtime-host-test-a", Arc::new(UnavailableManagedSshProbe));

    provisioner.restore_route(&target).await.unwrap();

    assert!(endpoints.read().unwrap().contains_key("runtime_alias"));
    let persisted = store
        .get_execution_target(&target.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.status, ExecutionTargetStatus::Online);
    assert_eq!(persisted.revision, target.revision);
}

#[tokio::test]
async fn system_openssh_target_cannot_be_rehydrated_by_another_runtime_host() {
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(temp.path().join("foreign-ssh.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let endpoint = managed_ssh_endpoint_from_expanded(
        "localhost",
        "host localhost\nhostname localhost\nuser shafreeck\nport 22\n",
    )
    .unwrap();
    let config = ManagedSshTargetConfig {
        id: "target-owned-by-a".to_string(),
        name: "localhost".to_string(),
        endpoint_ref: "runtime_alias".to_string(),
        owner_principal_id: Some("principal-default".to_string()),
        platform: None,
        workspace_root: None,
    };
    let registration = runtime_managed_ssh_registration_for_host(
        &config,
        &endpoint,
        "principal-default",
        "policy-a",
        "runtime-host-test-a",
    )
    .unwrap();
    let target = store.register_execution_target(registration).await.unwrap();
    let provisioner = RuntimeManagedSshProvisioner::new(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        endpoints,
        test_secret_store(temp.path()),
        "principal-default".to_string(),
        "policy-a".to_string(),
    )
    .with_test_host_and_probe(
        "runtime-host-test-b",
        Arc::new(AlwaysAvailableManagedSshProbe),
    );

    assert!(!provisioner.belongs_to_current_runtime_host(&target));
    let error = provisioner.rehydrate(&target).await.unwrap_err();
    assert!(error.to_string().contains("must not rehydrate"));
}

#[test]
fn managed_ssh_commands_enter_posix_sh_before_runtime_syntax() {
    let wrapped = managed_ssh_posix_remote_command(
        "if test -f /tmp/example; then printf file; else printf absent; fi",
    );
    assert!(wrapped.starts_with("exec sh -c "));
    if std::process::Command::new("fish")
        .arg("--version")
        .output()
        .is_ok()
    {
        let output = std::process::Command::new("fish")
            .arg("-c")
            .arg(&wrapped)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).unwrap(), "absent");
    }
}

#[tokio::test]
async fn managed_ssh_backend_checks_the_job_policy_not_startup_or_another_session() {
    use crate::permission::{
        DurableApprovalGrant, PermissionBroker, PermissionConfig, PermissionMode::*,
        PermissionProfile, CURRENT_DURABLE_APPROVAL, CURRENT_REQUEST_PERMISSION_MODE,
    };
    let temp = tempfile::tempdir().unwrap();
    let db = SqliteStore::new(temp.path().join("auth.db").to_str().unwrap())
        .await
        .unwrap();
    let now = Utc::now();
    let mut job = remote_job_fixture();
    let target = ExecutionTargetRecord {
        id: job.target_id.clone(),
        revision: 1,
        owner_principal_id: job.initiating_principal_id.clone(),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: "test".into(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec!["exec".into(), "list_skills".into()],
        metadata: serde_json::json!({"endpoint_ref":"test"}),
        policy_digest: "test".into(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    attach_route_snapshot(&mut job.request, &ExecutionRouteSnapshot::freeze(&target)).unwrap();
    // A missing target secret is our stop point AFTER authorization. Never dial.
    let endpoint = ManagedSshEndpoint {
        destination: None,
        host: "fixture.invalid".into(),
        user: None,
        port: 22,
        known_hosts_file: temp.path().join("hosts"),
        approved: true,
        config_digest: None,
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: Some("ABSENT_TEST_KEY".into()),
        private_key_passphrase_secret: None,
        password_secret: None,
    };
    let store = Arc::new(db);
    for startup in [RequestApproval, FullAccess] {
        let permissions = Arc::new(PermissionBroker::new(
            Arc::new(
                PermissionProfile::from_config(&PermissionConfig {
                    workspace_root: temp.path().to_string_lossy().into_owned(),
                    mode: startup,
                    ..Default::default()
                })
                .unwrap(),
            ),
            Arc::new(crate::approval::DenyAllApprovalProvider::new("test")),
        ));
        let backend = ManagedSshBackend::new(
            store.clone(),
            Arc::new(RwLock::new(HashMap::from([(
                "test".into(),
                endpoint.clone(),
            )]))),
            crate::artifact::ArtifactTransferStageStore::new(temp.path().join("stages")),
            permissions.clone(),
            test_secret_store(temp.path()),
        );
        let tools: [Arc<dyn Tool>; 2] = [
            Arc::new(crate::tool::ExecuteCommandTool::new(Arc::new(
                crate::event::InMemoryEventBus::new(),
            ))),
            Arc::new(crate::tool::ListSkillsTool::new()),
        ];
        for tool in tools {
            job.tool_name = tool.name().into();
            let context = TargetExecutionContext {
                target: target.clone(),
                job: job.clone(),
            };
            let run = || backend.execute(&context, tool.clone(), "{}");
            let denied = |error: TargetExecutionError| {
                assert!(
                    error.to_string().contains("lacks valid approval"),
                    "{error}"
                )
            };
            let admitted = |error: TargetExecutionError| {
                assert!(error.to_string().contains("ABSENT_TEST_KEY"), "{error}")
            };
            permissions.set_session_permission_mode(&job.session_id, Some(FullAccess));
            admitted(run().await.err().unwrap());
            denied(
                CURRENT_REQUEST_PERMISSION_MODE
                    .scope((job.session_id.clone(), Some(RequestApproval)), run())
                    .await
                    .err()
                    .unwrap(),
            );
            permissions.set_session_permission_mode(&job.session_id, Some(AutoReview));
            denied(run().await.err().unwrap());
            denied(
                CURRENT_REQUEST_PERMISSION_MODE
                    .scope(("other".into(), Some(FullAccess)), run())
                    .await
                    .err()
                    .unwrap(),
            );
            admitted(
                CURRENT_REQUEST_PERMISSION_MODE
                    .scope((job.session_id.clone(), Some(FullAccess)), run())
                    .await
                    .err()
                    .unwrap(),
            );
            let mut grant = DurableApprovalGrant {
                approval_id: "approved".into(),
                grant_id: "capability-lease:fixture".into(),
                policy_digest: crate::tool::CURRENT_SESSION_ID
                    .sync_scope(job.session_id.clone(), || permissions.policy_digest()),
                action: ApprovalAction::ToolOperation {
                    tool: job.tool_name.clone(),
                    operation: "execute_on_remote_target".into(),
                    target: None,
                },
                requested: crate::approval::CapabilityDelta {
                    network: true,
                    secret_env: vec!["ABSENT_TEST_KEY".into()],
                    ..Default::default()
                },
            };
            admitted(
                CURRENT_DURABLE_APPROVAL
                    .scope(Some(grant.clone()), run())
                    .await
                    .err()
                    .unwrap(),
            );
            grant.requested.network = false;
            denied(
                CURRENT_DURABLE_APPROVAL
                    .scope(Some(grant.clone()), run())
                    .await
                    .err()
                    .unwrap(),
            );
            grant.requested.network = true;
            grant.policy_digest = "obsolete".into();
            denied(
                CURRENT_DURABLE_APPROVAL
                    .scope(Some(grant), run())
                    .await
                    .err()
                    .unwrap(),
            );
        }
    }
}

#[test]
fn managed_ssh_preflight_always_requests_network_approval() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-ssh-a".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: "SSH production".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: None,
        workspace_root: None,
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({"host": "production"}),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };
    let requirement =
        remote_target_approval_requirement(&target, "exec", r#"{"command":"uname -a"}"#).unwrap();
    assert!(requirement.requested.network);
    assert!(requirement.justification.contains("Runtime"));
    assert!(requirement.justification.contains("target-ssh-a"));
    assert!(requirement.justification.contains("SSH production"));
}

#[tokio::test]
async fn resolve_target_provisions_a_runtime_ssh_host_without_prior_registration() {
    if std::process::Command::new("ssh")
        .arg("-V")
        .output()
        .is_err()
    {
        return;
    }
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(temp.path().join("runtime-ssh.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let provisioner = test_runtime_managed_ssh_provisioner(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        Arc::clone(&endpoints),
        test_secret_store(temp.path()),
    );
    let tool = ResolveTargetTool::new(Arc::clone(&store) as Arc<dyn ExecutionTargetStore>)
        .with_runtime_managed_ssh(provisioner);

    let output = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(
                r#"{
                        "kind":"managed_ssh",
                        "host":"localhost",
                        "user":"deploy",
                        "port":2222,
                        "capabilities":["exec"],
                        "workspace_root":"/srv/app"
                    }"#,
            ),
        )
        .await
        .unwrap();
    let output: serde_json::Value = serde_json::from_str(&output).unwrap();
    let target_id = output["target_id"].as_str().unwrap();
    let target = store
        .get_execution_target(target_id)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(output["kind"], "managed_ssh");
    assert_eq!(output["host"], "localhost");
    assert_eq!(output["user"], "deploy");
    assert_eq!(output["port"], 2222);
    assert_eq!(target.owner_principal_id.as_deref(), Some("principal-a"));
    assert_eq!(target.workspace_root.as_deref(), Some("/srv/app"));
    assert_eq!(target.metadata["execution_location"], "runtime");
    assert_eq!(endpoints.read().unwrap().len(), 1);

    let second = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(
                r#"{
                        "kind":"managed_ssh",
                        "host":"localhost",
                        "user":"root",
                        "port":2222,
                        "capabilities":["exec"]
                    }"#,
            ),
        )
        .await
        .unwrap();
    let second: serde_json::Value = serde_json::from_str(&second).unwrap();
    assert_ne!(second["target_id"], output["target_id"]);
    assert_eq!(second["user"], "root");
    assert_eq!(endpoints.read().unwrap().len(), 2);

    let first = store
        .get_execution_target(target_id)
        .await
        .unwrap()
        .unwrap();
    store
        .set_execution_target_status(target_id, first.revision, ExecutionTargetStatus::Offline)
        .await
        .unwrap();
    endpoints.write().unwrap().clear();

    let recovered = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(&format!(r#"{{"target_id":"{target_id}"}}"#)),
        )
        .await
        .unwrap();
    let recovered: serde_json::Value = serde_json::from_str(&recovered).unwrap();
    assert_eq!(recovered["target_id"], target_id);
    assert_eq!(recovered["status"], "online");
    assert_eq!(
        recovered["runtime_availability"]["availability"],
        "ready_on_demand"
    );
    assert_eq!(endpoints.read().unwrap().len(), 1);
}

#[tokio::test]
async fn resolve_target_binds_and_recovers_a_password_secret_without_persisting_its_value() {
    if std::process::Command::new("ssh")
        .arg("-V")
        .output()
        .is_err()
    {
        return;
    }
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            temp.path()
                .join("runtime-ssh-password.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    let secrets = test_secret_store(temp.path());
    let password = "runtime-secret-value";
    secrets
        .put(
            "FEATURIZE_SSH_PASSWORD",
            password,
            SecretScopeKind::Runtime,
            None,
        )
        .unwrap();
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let provisioner = test_runtime_managed_ssh_provisioner(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        Arc::clone(&endpoints),
        Arc::clone(&secrets),
    );
    let tool = ResolveTargetTool::new(Arc::clone(&store) as Arc<dyn ExecutionTargetStore>)
        .with_runtime_managed_ssh(provisioner);

    let output = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(
                r#"{
                        "kind":"managed_ssh",
                        "host":"localhost",
                        "user":"featurize",
                        "port":47557,
                        "password_secret":"FEATURIZE_SSH_PASSWORD"
                    }"#,
            ),
        )
        .await
        .unwrap();
    assert!(!output.contains(password));
    let output: serde_json::Value = serde_json::from_str(&output).unwrap();
    assert_eq!(output["auth_mode"], "password_only");
    assert_eq!(output["password_secret_configured"], true);
    let target_id = output["target_id"].as_str().unwrap();
    let target = store
        .get_execution_target(target_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(target.metadata["auth_mode"], "password_only");
    assert_eq!(target.metadata["password_secret"], "FEATURIZE_SSH_PASSWORD");
    assert!(!serde_json::to_string(&target).unwrap().contains(password));

    store
        .set_execution_target_status(target_id, target.revision, ExecutionTargetStatus::Offline)
        .await
        .unwrap();
    endpoints.write().unwrap().clear();
    let recovered = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(&format!(r#"{{"target_id":"{target_id}"}}"#)),
        )
        .await
        .unwrap();
    let recovered: serde_json::Value = serde_json::from_str(&recovered).unwrap();
    assert_eq!(recovered["auth_mode"], "password_only");
    let endpoint = endpoints.read().unwrap().values().next().unwrap().clone();
    assert_eq!(endpoint.auth_mode, ManagedSshAuthMode::PasswordOnly);
    assert_eq!(
        endpoint.password_secret.as_deref(),
        Some("FEATURIZE_SSH_PASSWORD")
    );

    let key_only = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(&format!(
                r#"{{"target_id":"{target_id}","auth_mode":"key_only"}}"#
            )),
        )
        .await
        .unwrap();
    let key_only: serde_json::Value = serde_json::from_str(&key_only).unwrap();
    assert_eq!(key_only["auth_mode"], "key_only");
    assert_eq!(key_only["password_secret_configured"], false);
}

#[tokio::test]
async fn resolve_target_binds_and_recovers_private_key_secrets_without_persisting_values() {
    if std::process::Command::new("ssh")
        .arg("-V")
        .output()
        .is_err()
    {
        return;
    }
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(
            temp.path()
                .join("runtime-ssh-private-key.db")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    let secrets = test_secret_store(temp.path());
    let private_key =
        "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-test-value\n-----END OPENSSH PRIVATE KEY-----";
    let passphrase = "secret-passphrase-value";
    secrets
        .put("SCNET_SSH_KEY", private_key, SecretScopeKind::Runtime, None)
        .unwrap();
    secrets
        .put(
            "SCNET_SSH_KEY_PASSPHRASE",
            passphrase,
            SecretScopeKind::Runtime,
            None,
        )
        .unwrap();
    let endpoints = Arc::new(RwLock::new(HashMap::new()));
    let provisioner = test_runtime_managed_ssh_provisioner(
        Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        Arc::clone(&endpoints),
        Arc::clone(&secrets),
    );
    let tool = ResolveTargetTool::new(Arc::clone(&store) as Arc<dyn ExecutionTargetStore>)
        .with_runtime_managed_ssh(provisioner);

    let output = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(
                r#"{
                        "kind":"managed_ssh",
                        "host":"localhost",
                        "user":"researcher",
                        "private_key_secret":"SCNET_SSH_KEY",
                        "private_key_passphrase_secret":"SCNET_SSH_KEY_PASSPHRASE"
                    }"#,
            ),
        )
        .await
        .unwrap();
    assert!(!output.contains(private_key));
    assert!(!output.contains(passphrase));
    let output: serde_json::Value = serde_json::from_str(&output).unwrap();
    assert_eq!(output["auth_mode"], "key_only");
    assert_eq!(output["private_key_secret_configured"], true);
    assert_eq!(output["private_key_passphrase_secret_configured"], true);
    let target_id = output["target_id"].as_str().unwrap();
    let target = store
        .get_execution_target(target_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(target.metadata["private_key_secret"], "SCNET_SSH_KEY");
    assert_eq!(
        target.metadata["private_key_passphrase_secret"],
        "SCNET_SSH_KEY_PASSPHRASE"
    );
    let serialized_target = serde_json::to_string(&target).unwrap();
    assert!(!serialized_target.contains(private_key));
    assert!(!serialized_target.contains(passphrase));

    store
        .set_execution_target_status(target_id, target.revision, ExecutionTargetStatus::Offline)
        .await
        .unwrap();
    endpoints.write().unwrap().clear();
    let recovered = CURRENT_PRINCIPAL_ID
        .scope(
            Some("principal-a".to_string()),
            tool.execute(&format!(r#"{{"target_id":"{target_id}"}}"#)),
        )
        .await
        .unwrap();
    let recovered: serde_json::Value = serde_json::from_str(&recovered).unwrap();
    assert_eq!(recovered["auth_mode"], "key_only");
    assert_eq!(recovered["private_key_secret_configured"], true);
    let endpoint = endpoints.read().unwrap().values().next().unwrap().clone();
    assert_eq!(
        endpoint.private_key_secret.as_deref(),
        Some("SCNET_SSH_KEY")
    );
    assert_eq!(
        endpoint.private_key_passphrase_secret.as_deref(),
        Some("SCNET_SSH_KEY_PASSPHRASE")
    );
}

#[test]
fn runtime_managed_ssh_offline_is_described_as_recoverable_route_state() {
    let now = Utc::now();
    let target = ExecutionTargetRecord {
        id: "target-ssh-a".to_string(),
        revision: 2,
        owner_principal_id: Some("principal-a".to_string()),
        provider_node_id: None,
        kind: ExecutionTargetKind::ManagedSsh,
        name: "SSH production".to_string(),
        status: ExecutionTargetStatus::Offline,
        platform: None,
        workspace_root: None,
        capabilities: vec!["exec".to_string()],
        metadata: serde_json::json!({
            "execution_location": "runtime",
            "host": "production"
        }),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };

    let availability = target_runtime_availability(&target);
    assert_eq!(availability["availability"], "route_needs_rehydration");
    assert_eq!(availability["recoverable"], true);
    assert!(availability["status_explanation"]
        .as_str()
        .unwrap()
        .contains("does not mean the remote host"));
}

#[test]
fn direct_ssh_programs_are_distinguished_from_ordinary_arguments() {
    assert!(exec_arguments_invoke_ssh(r#"{"command":"ssh server uptime"}"#).unwrap());
    assert!(
        exec_arguments_invoke_ssh(r#"{"command":"cd repo && /usr/bin/scp file server:/tmp"}"#)
            .unwrap()
    );
    assert!(
        exec_arguments_invoke_ssh(r#"{"command":"env SSH_AUTH_SOCK=/tmp/agent sftp server"}"#)
            .unwrap()
    );
    assert!(!exec_arguments_invoke_ssh(r#"{"command":"echo ssh server"}"#).unwrap());
    assert!(!exec_arguments_invoke_ssh(r#"{"command":"rg ssh docs"}"#).unwrap());
}

#[tokio::test]
async fn canonical_directory_archive_is_stable_and_safely_published() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    let first_archive = temp.path().join("first.tar");
    let second_archive = temp.path().join("second.tar");
    let destination = temp.path().join("destination");
    tokio::fs::create_dir_all(source.join("nested"))
        .await
        .unwrap();
    tokio::fs::write(source.join("root.txt"), b"root")
        .await
        .unwrap();
    tokio::fs::write(source.join("nested/leaf.txt"), b"leaf")
        .await
        .unwrap();

    let first = create_canonical_directory_archive(&source, &first_archive)
        .await
        .unwrap();
    let second = create_canonical_directory_archive(&source, &second_archive)
        .await
        .unwrap();
    assert_eq!(first.kind, StagedArtifactKind::DirectoryArchive);
    assert_eq!(first.payload_digest, second.payload_digest);
    assert_eq!(first.payload_size_bytes, second.payload_size_bytes);
    assert_eq!(first.logical_digest, second.logical_digest);
    assert_eq!(first.logical_size_bytes, second.logical_size_bytes);
    let (logical_size, logical_digest) = crate::artifact::inspect_local_directory_artifact(&source)
        .await
        .unwrap();
    assert_eq!(first.logical_size_bytes, Some(logical_size));
    assert_eq!(
        first.logical_digest.as_deref(),
        Some(logical_digest.as_str())
    );
    assert_ne!(
        first.payload_digest,
        first.logical_digest.clone().unwrap(),
        "transport envelope and logical directory identity are distinct"
    );

    let request = crate::artifact::ArtifactTransferRequest {
        transfer_id: "directory-cross-target".to_string(),
        source: crate::artifact::ArtifactLocation {
            target_id: "target-source".to_string(),
            workspace_identity: None,
            path: source.display().to_string(),
        },
        destination: crate::artifact::ArtifactLocation {
            target_id: "target-default".to_string(),
            workspace_identity: None,
            path: destination.display().to_string(),
        },
        overwrite: crate::artifact::ArtifactOverwritePolicy::Deny,
        expected_source_digest: first.logical_digest.clone(),
        media_type: None,
        origin: None,
    };
    let profile =
        crate::permission::PermissionProfile::from_config(&crate::permission::PermissionConfig {
            workspace_root: temp.path().to_string_lossy().into_owned(),
            ..Default::default()
        })
        .unwrap();
    publish_spooled_local_directory(&request, &first_archive, &destination, &profile)
        .await
        .unwrap();
    assert_eq!(
        tokio::fs::read(destination.join("nested/leaf.txt"))
            .await
            .unwrap(),
        b"leaf"
    );
    // A retry after publication reconciles by canonical content digest.
    publish_spooled_local_directory(&request, &first_archive, &destination, &profile)
        .await
        .unwrap();
}

#[test]
fn managed_ssh_file_tool_bootstrap_does_not_depend_on_the_login_shell() {
    let bootstrap = managed_ssh_file_tool_command();
    let command = managed_ssh_posix_remote_command(&bootstrap);
    assert!(bootstrap.starts_with("if "));
    assert!(command.starts_with("exec sh -c "));

    if std::process::Command::new("fish")
        .arg("--version")
        .output()
        .is_err()
        || std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
    {
        return;
    }

    let temp = tempfile::TempDir::new().unwrap();
    let request = serde_json::json!({
        "operation": "read",
        "workspace_root": temp.path().display().to_string(),
        "arguments": {"path": ".", "view": "entries"}
    });
    let mut child = std::process::Command::new("fish")
        .arg("-c")
        .arg(&command)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    std::io::Write::write_all(
        child.stdin.as_mut().unwrap(),
        serde_json::to_string(&request).unwrap().as_bytes(),
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "fish must be able to hand the bootstrap to sh: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
}

fn invoke_ssh_helper(request: &[u8]) -> Vec<u8> {
    let mut child = std::process::Command::new("python3")
        .arg("-c")
        .arg(MANAGED_SSH_FILE_TOOL_SCRIPT)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    std::io::Write::write_all(child.stdin.as_mut().unwrap(), request).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "Managed SSH file protocol helper failed with status {:?}; stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr),
    );
    output.stdout
}

#[tokio::test]
async fn managed_ssh_read_uses_native_image_views_and_pins_the_source() {
    use super::managed_ssh_backend::{decode_file_response, file_request};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde_json::{json, Value};
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|r| r.status.success())
    {
        return;
    }
    let temp = tempfile::TempDir::new().unwrap();
    let path = temp.path().join("no-extension");
    let pixels = image::RgbImage::from_fn(9, 6, |x, y| image::Rgb([x as u8, y as u8, 20]));
    pixels
        .save_with_format(&path, image::ImageFormat::Png)
        .unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let read = |args: Value, limit: usize| {
        let (input, request) = file_request(
            temp.path().to_str(),
            Some("test-node"),
            "read",
            &args.to_string(),
        )
        .unwrap();
        decode_file_response(
            "read",
            request,
            Some("test-node"),
            Some(limit),
            invoke_ssh_helper(&input),
        )
    };
    let path_args = json!({"path":"no-extension"});
    let metadata = read(json!({"path":"no-extension","view":"metadata"}), 8)
        .await
        .unwrap();
    assert!(metadata.model_attachments.is_empty());
    let meta: Value = serde_json::from_str(&metadata.text).unwrap();
    let reference = &meta["ref"];
    assert_eq!(reference["source"], "workspace:test-node");
    assert_eq!(reference["id"], "no-extension");
    assert!(reference["revision"]
        .as_str()
        .unwrap()
        .starts_with("ssh-file:"));
    assert_eq!(meta["content"]["size_bytes"], bytes.len());
    assert_eq!(meta["content"]["width"], 9);
    assert!(meta["content"]["available_views"]
        .as_array()
        .unwrap()
        .contains(&json!("image")));
    for args in [
        path_args.clone(),
        json!({"path":"no-extension","view":"auto"}),
        json!({"path":"no-extension","view":"image"}),
        json!({"ref":reference}),
        json!({"ref":reference,"view":"image","select":{"original":true}}),
    ] {
        let output = read(args, bytes.len()).await.unwrap();
        let value: Value = serde_json::from_str(&output.text).unwrap();
        assert_eq!(value["ref"], *reference);
        assert_eq!(value["view"], "image");
        assert_eq!(value["content"]["height"], 6);
        assert_eq!(value["kind"], "resource_read");
        assert!(value["complete"].as_bool().unwrap());
        assert_eq!(output.model_attachments.len(), 1);
        let attachment = &output.model_attachments[0];
        assert_eq!(attachment.media_type, "image/png");
        assert_eq!(STANDARD.decode(&attachment.data_base64).unwrap(), bytes);
        assert!(!output.text.contains(&attachment.data_base64));
    }
    let crop = read(
        json!({"ref":reference,"view":"image","select":{"crop":[2,1,3,4]}}),
        4096,
    )
    .await
    .unwrap();
    let rendered = image::load_from_memory(
        &STANDARD
            .decode(&crop.model_attachments[0].data_base64)
            .unwrap(),
    )
    .unwrap()
    .to_rgb8();
    assert_eq!(
        rendered,
        image::imageops::crop_imm(&pixels, 2, 1, 3, 4).to_image()
    );
    let page = read(
        json!({"ref":reference,"view":"bytes","select":{"limit":4}}),
        8,
    )
    .await
    .unwrap();
    let value: Value = serde_json::from_str(&page.text).unwrap();
    assert!(page.model_attachments.is_empty());
    assert_eq!(value["content"]["hex"], "89504e47");
    assert_eq!(value["next"]["ref"], *reference);
    for (args, error) in [
        (
            json!({"path":"no-extension","query":"hello"}),
            "READ_INVALID_SELECTION",
        ),
        (
            json!({"path":"no-extension","expected_sha256":"0".repeat(64)}),
            "READ_VERSION_CHANGED",
        ),
        (
            json!({"ref":reference,"view":"image","select":{"crop":[8,1,3,4]}}),
            "READ_RANGE",
        ),
        (
            json!({"ref":{"source":"workspace:other-node","id":"no-extension"}}),
            "READ_FORBIDDEN",
        ),
        (
            json!({"path":"no-extension","view":"image","select":{"original":true,"crop":[1,1,2,2]}}),
            "READ_INVALID_SELECTION",
        ),
    ] {
        assert!(read(args, 4096)
            .await
            .unwrap_err()
            .to_string()
            .contains(error));
    }
    assert!(read(path_args.clone(), 8)
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_OUTPUT_LIMIT"));
    let (input, request) = file_request(
        temp.path().to_str(),
        Some("test-node"),
        "read",
        &path_args.to_string(),
    )
    .unwrap();
    let mut shortened = invoke_ssh_helper(&input);
    shortened.pop();
    assert!(
        decode_file_response("read", request, Some("test-node"), None, shortened)
            .await
            .unwrap_err()
            .to_string()
            .contains("READ_VERSION_CHANGED")
    );
    std::fs::write(&path, b"\x89PNG\r\n\x1a\nincomplete").unwrap();
    assert!(read(json!({"ref":reference}), 4096)
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
    assert!(read(path_args.clone(), 4096).await.is_err());

    for (format, mime) in [
        (image::ImageFormat::Jpeg, "image/jpeg"),
        (image::ImageFormat::Gif, "image/gif"),
        (image::ImageFormat::WebP, "image/webp"),
    ] {
        pixels.save_with_format(&path, format).unwrap();
        let output = read(path_args.clone(), 4096).await.unwrap();
        let attachment = &output.model_attachments[0];
        assert_eq!(attachment.media_type, mime);
        assert_eq!(
            STANDARD.decode(&attachment.data_base64).unwrap(),
            std::fs::read(&path).unwrap()
        );
    }
    // A metadata request for a large image must not fetch the full image.
    pixels
        .save_with_format(&path, image::ImageFormat::Png)
        .unwrap();
    let size = crate::tool::resource_read::INPUT_BUDGET as u64 + 1;
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(size)
        .unwrap();
    let output = read(json!({"path":"no-extension","view":"metadata"}), 8)
        .await
        .unwrap();
    assert!(output.model_attachments.is_empty());
    assert_eq!(
        serde_json::from_str::<Value>(&output.text).unwrap()["content"]["size_bytes"],
        size
    );
    assert!(read(path_args, 4096)
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_INPUT_LIMIT"));
}

#[tokio::test]
async fn managed_ssh_protocol_supports_core_file_tools() {
    use serde_json::json;
    let python = std::process::Command::new("python3")
        .arg("--version")
        .output();
    if !python.is_ok_and(|output| output.status.success()) {
        return;
    }
    fn invoke(request: serde_json::Value) -> serde_json::Value {
        let (input, _) = super::managed_ssh_backend::file_request(
            request["workspace_root"].as_str(),
            request["target_id"].as_str(),
            request["operation"].as_str().unwrap(),
            &request["arguments"].to_string(),
        )
        .unwrap();
        serde_json::from_slice(&invoke_ssh_helper(&input)).unwrap()
    }
    let temp = tempfile::TempDir::new().unwrap();
    let workspace = temp.path().display().to_string();
    let written = invoke(serde_json::json!({
        "operation": "write",
        "workspace_root": &workspace,
        "arguments": {"path": "src/lib.rs", "content": "pub fn generated() {}\n", "mode": "create"}
    }));
    // The protocol deliberately does not create missing parent directories.
    assert_eq!(written["ok"], false);
    std::fs::create_dir_all(temp.path().join("src")).unwrap();
    let written = invoke(serde_json::json!({
        "operation": "write",
        "workspace_root": &workspace,
        "arguments": {"path": "src/lib.rs", "content": "pub fn generated() {}\n", "mode": "create"}
    }));
    assert_eq!(written["ok"], true);

    let remote = |arguments: serde_json::Value| {
        let (input, request) = super::managed_ssh_backend::file_request(
            Some(&workspace),
            Some("test-node"),
            "read",
            &arguments.to_string(),
        )
        .unwrap();
        super::managed_ssh_backend::decode_file_response(
            "read",
            request,
            Some("test-node"),
            None,
            invoke_ssh_helper(&input),
        )
    };
    let read = remote(json!({"path":"src/lib.rs","query":"generated"}))
        .await
        .unwrap();
    assert!(read.text.contains("generated"));
    let digest = read
        .text
        .split("sha256=")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    assert_eq!(digest.len(), 64);
    let edited = invoke(serde_json::json!({
        "operation": "edit",
        "workspace_root": &workspace,
        "arguments": {
            "path": "src/lib.rs",
            "expected_sha256": digest,
            "edits": [{"old_text": "generated", "new_text": "remote_generated"}]
        }
    }));
    assert_eq!(edited["ok"], true);

    let listed = invoke(serde_json::json!({
        "operation": "read",
        "workspace_root": &workspace,
        "arguments": {"path": "src", "select":{"glob":"**/*.rs","recursive":true}}
    }));
    assert_eq!(listed["ok"], true);
    let listing: serde_json::Value =
        serde_json::from_str(listed["output"].as_str().unwrap()).unwrap();
    let listing = &listing["content"];
    assert_eq!(listing["count"], 1);
    assert!(listing["visited"]
        .as_u64()
        .is_some_and(|visited| visited > 0));
    assert_eq!(listing["entries"][0]["path"], "lib.rs");

    let search = invoke(serde_json::json!({
        "operation": "search",
        "workspace_root": &workspace,
        "arguments": {"paths": ["src"], "query": "remote_generated", "glob": "**/*.rs"}
    }));
    assert_eq!(search["ok"], true);
    let payload: serde_json::Value =
        serde_json::from_str(search["output"].as_str().unwrap()).unwrap();
    assert_eq!(payload["count"], 1);
    assert!(payload["visited"]
        .as_u64()
        .is_some_and(|visited| visited > 0));
    assert!(payload["scanned_bytes"]
        .as_u64()
        .is_some_and(|bytes| bytes > 0));
    assert_eq!(payload["matches"][0]["path"], "src/lib.rs");

    let first = remote(
        json!({"ref":{"source":"workspace:test-node","id":"src/lib.rs"},
        "view":"text","select":{"limit":8}}),
    )
    .await
    .unwrap();
    let first: serde_json::Value = serde_json::from_str(&first.text).unwrap();
    assert_eq!(first["content"]["text"], "pub fn r");
    let continuation = first["next"].clone();
    let second = remote(continuation.clone()).await.unwrap();
    assert!(second.text.contains("emote_ge"));
    let long = "abc🦀".repeat(6000);
    std::fs::write(temp.path().join("src/lib.rs"), &long).unwrap();
    assert!(remote(continuation)
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_VERSION_CHANGED"));
    let wrong =
        remote(json!({"ref":{"source":"workspace:wrong-node","id":"src/lib.rs"},"view":"text"}));
    assert!(wrong
        .await
        .unwrap_err()
        .to_string()
        .contains("READ_FORBIDDEN"));
    let stale = remote(json!({"path":"src/lib.rs","offset":4,"expected_sha256":digest}));
    assert!(stale
        .await
        .unwrap_err()
        .to_string()
        .contains("version conflict"));
    let small = remote(json!({"path":"src/lib.rs","offset":3,"select":{"limit":3}}))
        .await
        .unwrap();
    assert!(small.text.contains("next_offset=6, complete=false"));
    assert!(small.text.ends_with("🦀ab"));
    let large = crate::tool::CURRENT_RESULT_CHARS
        .scope(Some(30_000), async {
            remote(json!({"path":"src/lib.rs"})).await.unwrap()
        })
        .await;
    assert!(large.text.contains("complete=true") && large.text.ends_with(&long));
}

#[test]
fn directory_archive_rejects_escaping_paths_and_links() {
    assert!(validate_archive_relative_path(Path::new("../escape")).is_err());
    assert!(validate_archive_relative_path(Path::new("/absolute")).is_err());
    assert!(validate_archive_link_target(Path::new("../../secret")).is_err());
    assert!(validate_archive_link_target(Path::new("nested/file")).is_ok());
}

#[test]
fn managed_ssh_protocol_supports_list_skills() {
    let python = std::process::Command::new("python3")
        .arg("--version")
        .output();
    if !python.is_ok_and(|output| output.status.success()) {
        return;
    }
    let fake_home = tempfile::TempDir::new().unwrap();
    let pdf_dir = fake_home.path().join(".agents").join("skills").join("pdf");
    std::fs::create_dir_all(&pdf_dir).unwrap();
    std::fs::write(
        pdf_dir.join("SKILL.md"),
        "---\nname: pdf\ndescription: >\n  Read and edit PDF documents.\n---\n# PDF\n",
    )
    .unwrap();

    let request = serde_json::json!({
        "operation": "list_skills",
        "target_id": "target-ssh-prod",
        "arguments": {}
    });
    let mut child = std::process::Command::new("python3")
        .arg("-c")
        .arg(MANAGED_SSH_FILE_TOOL_SCRIPT)
        .env("HOME", fake_home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    std::io::Write::write_all(
        child.stdin.as_mut().unwrap(),
        serde_json::to_string(&request).unwrap().as_bytes(),
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
    let payload: serde_json::Value =
        serde_json::from_str(envelope["output"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "ok");
    assert_eq!(payload["target_id"], "target-ssh-prod");
    assert_eq!(payload["skills"].as_array().unwrap().len(), 1);
    assert_eq!(payload["skills"][0]["name"], "pdf");
    assert_eq!(
        payload["skills"][0]["description"],
        "Read and edit PDF documents."
    );
    assert_eq!(payload["skills"][0]["target_id"], "target-ssh-prod");
    let roots = payload["scanned_roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0]["exists"], true);
    assert_eq!(roots[0]["readable"], true);
    assert_eq!(roots[1]["exists"], false);
}

#[tokio::test]
async fn validate_for_tool_with_routing_rejects_offline_edge_for_target_inspection() {
    let temp = tempfile::TempDir::new().unwrap();
    let store = Arc::new(
        crate::memory::sqlite::SqliteStore::new(
            temp.path()
                .join("target-inspection.sqlite")
                .to_str()
                .unwrap(),
        )
        .await
        .unwrap(),
    );
    store
        .register_execution_target(ExecutionTargetRegistration {
            id: "edge-offline".to_string(),
            owner_principal_id: Some("principal-1".to_string()),
            provider_node_id: Some("node-1".to_string()),
            kind: ExecutionTargetKind::EdgeNode,
            name: "Offline Edge".to_string(),
            status: ExecutionTargetStatus::Offline,
            platform: Some("linux-x86_64".to_string()),
            workspace_root: Some("/workspace".to_string()),
            capabilities: vec!["exec".to_string(), "list_skills".to_string()],
            metadata: serde_json::json!({}),
            policy_digest: "digest".to_string(),
            last_seen_at: None,
        })
        .await
        .unwrap();
    let dispatcher = ExecutionTargetDispatcher::new(
        store.clone() as Arc<dyn ExecutionTargetStore>,
        store.clone() as Arc<dyn ExecutionTargetAuthorizationStore>,
    );
    dispatcher.register_backend(Arc::new(InProcessLocalBackend));
    dispatcher.register_backend(Arc::new(EdgeNodeBackend::new(
        store as Arc<dyn EdgeExecutionStore>,
    )));

    dispatcher
        .validate_for_tool(
            "edge-offline",
            "exec",
            "{}",
            Some("principal-1"),
            "agent-1",
            "ctx-1",
            "thread-1",
        )
        .await
        .expect("ThreadTarget durable exec may still queue on an offline Edge Node");

    let err = dispatcher
        .validate_for_tool_with_routing(
            "edge-offline",
            "list_skills",
            ToolExecutionRouting::TargetInspection,
            "{}",
            Some("principal-1"),
            "agent-1",
            "ctx-1",
            "thread-1",
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("offline"),
        "TargetInspection on an offline Edge Node must reject immediately, got: {err}"
    );
}

#[test]
fn edge_node_preflight_allows_ordinary_commands_and_gates_secret_env_with_shell_action() {
    let now = Utc::now();
    let mut target = ExecutionTargetRecord {
        id: "target-edge-1".to_string(),
        revision: 1,
        owner_principal_id: Some("principal-1".to_string()),
        provider_node_id: Some("node-1".to_string()),
        kind: ExecutionTargetKind::EdgeNode,
        name: "Cloud Sandbox".to_string(),
        status: ExecutionTargetStatus::Online,
        platform: Some("linux-x86_64".to_string()),
        workspace_root: Some("/workspace".to_string()),
        capabilities: vec!["read".into(), "write".into(), "exec".into()],
        metadata: serde_json::json!({}),
        policy_digest: "policy-a".to_string(),
        created_at: now,
        updated_at: now,
        last_seen_at: Some(now),
    };

    assert!(
        edge_node_preflight_approval_requirement(&target, "read", r#"{"path":"README.md"}"#)
            .unwrap()
            .is_some(),
        "older paired workers retain control-plane approval"
    );
    target.metadata["node_owned_tool_approval"] = serde_json::json!(true);
    assert!(
        edge_node_preflight_approval_requirement(&target, "read", r#"{"path":"README.md"}"#)
            .unwrap()
            .is_none()
    );
    assert!(
        edge_node_preflight_approval_requirement(&target, "exec", r#"{"command":"ls -la"}"#)
            .unwrap()
            .is_none()
    );

    let secret_req = edge_node_preflight_approval_requirement(
        &target,
        "exec",
        r#"{
            "command":"printf 'request fixture'",
            "sandbox_permissions":"require_escalated",
            "requested_permissions":{"network":true,"secret_env":["API_KEY"]},
            "justification":"调用外部 API 需要传入 API_KEY"
        }"#,
    )
    .unwrap()
    .expect("secret_env requires preflight approval");
    assert_eq!(secret_req.justification, "调用外部 API 需要传入 API_KEY");
    assert_eq!(secret_req.requested.secret_env, vec!["API_KEY".to_string()]);
    assert!(secret_req.requested.network);
    assert!(matches!(
        secret_req.action,
        ApprovalAction::Shell { ref command, ref cwd }
            if command == "printf 'request fixture'" && cwd == std::path::Path::new("/workspace")
    ));
    assert!(edge_node_preflight_approval_requirement(
        &target,
        "exec",
        r#"{"command":"printf 'fixture'","requested_permissions":{"secret_env":["API_KEY"]}}"#
    )
    .is_err());
}
