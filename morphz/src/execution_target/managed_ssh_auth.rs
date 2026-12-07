#[cfg(unix)]
use super::routing_and_policy::shell_quote;
use super::TargetExecutionError;
use crate::memory::{ExecutionTargetKind, ExecutionTargetRecord};
#[cfg(windows)]
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::io::Read as _;
use std::io::Write as _;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt as _;
use std::path::Path;
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::atomic::Ordering;
use std::sync::Arc;
use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ManagedSshAuthMode {
    #[default]
    KeyOnly,
    PasswordOnly,
    KeyThenPassword,
}

impl ManagedSshAuthMode {
    pub(super) fn uses_keys(self) -> bool {
        matches!(self, Self::KeyOnly | Self::KeyThenPassword)
    }

    pub(super) fn uses_password(self) -> bool {
        matches!(self, Self::PasswordOnly | Self::KeyThenPassword)
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::KeyOnly => "key_only",
            Self::PasswordOnly => "password_only",
            Self::KeyThenPassword => "key_then_password",
        }
    }
}

/// Host-owned connection descriptor for a Managed SSH Target. Credential
/// values stay in the Runtime Secret Store; this descriptor carries aliases
/// only. When no private-key alias is bound, OpenSSH may still use its normal
/// host configuration and ssh-agent as a compatibility source.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ManagedSshEndpoint {
    /// When present, Runtime delegates connection resolution to the host
    /// user's existing OpenSSH configuration. The resolved host/user below
    /// are retained only for validation and policy hashing.
    #[serde(skip)]
    pub destination: Option<String>,
    pub host: String,
    pub user: Option<String>,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub known_hosts_file: PathBuf,
    /// Static endpoint admission flag. Dynamic hosts are admitted by the
    /// Runtime; connection authorization follows the active Permission Profile
    /// and the Thread + Target Capability Lease policy.
    #[serde(default)]
    pub approved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_digest: Option<String>,
    #[serde(default)]
    pub auth_mode: ManagedSshAuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_passphrase_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_secret: Option<String>,
}

pub(super) const RUNTIME_MANAGED_SSH_PROTOCOL_VERSION: u64 = 4;

pub(super) fn runtime_managed_ssh_host_id() -> &'static str {
    static HOST_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HOST_ID.get_or_init(|| {
        let explicit = std::env::var("MORPHZ_RUNTIME_HOST_ID")
            .ok()
            .filter(|value| !value.trim().is_empty());
        let hostname = std::process::Command::new("hostname")
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "unknown-host".to_string());
        let user = std::env::var("USER")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "unknown-user".to_string());
        let morphz_home = crate::config::morphz_home_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| "unknown-home".to_string());
        let material = explicit.unwrap_or_else(|| format!("{hostname}\0{user}\0{morphz_home}"));
        let digest = format!("{:x}", Sha256::digest(material.as_bytes()));
        format!("runtime-host-{}", &digest[..24])
    })
}

pub(super) fn managed_ssh_uses_host_openssh(endpoint: &ManagedSshEndpoint) -> bool {
    endpoint.auth_mode == ManagedSshAuthMode::KeyOnly
        && endpoint.private_key_secret.is_none()
        && endpoint.private_key_passphrase_secret.is_none()
        && endpoint.password_secret.is_none()
}

pub(super) fn managed_ssh_target_uses_host_openssh(target: &ExecutionTargetRecord) -> bool {
    target.kind == ExecutionTargetKind::ManagedSsh
        && target.provider_node_id.is_none()
        && target
            .metadata
            .get("execution_location")
            .and_then(serde_json::Value::as_str)
            == Some("runtime")
        && target
            .metadata
            .get("auth_mode")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|mode| mode == ManagedSshAuthMode::KeyOnly.as_str())
        && target
            .metadata
            .get("private_key_secret")
            .and_then(serde_json::Value::as_str)
            .is_none()
        && target
            .metadata
            .get("password_secret")
            .and_then(serde_json::Value::as_str)
            .is_none()
}

pub(super) fn managed_ssh_target_runtime_host_id(target: &ExecutionTargetRecord) -> Option<&str> {
    target
        .metadata
        .get("runtime_host_id")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
}

pub(super) fn default_ssh_port() -> u16 {
    22
}

impl ManagedSshEndpoint {
    pub fn load(endpoint_ref: &str) -> Result<Self, TargetExecutionError> {
        validate_endpoint_ref(endpoint_ref)?;
        let home = crate::config::morphz_home_dir()
            .ok_or("Cannot resolve Managed SSH endpoint because the Morphz user configuration directory is unavailable")?;
        let path = home
            .join("edge")
            .join("ssh")
            .join(format!("{endpoint_ref}.json"));
        let endpoint: Self = serde_json::from_slice(&std::fs::read(&path).map_err(|error| {
            format!(
                "Managed SSH endpoint '{}' is not configured ({}): {error}",
                endpoint_ref,
                path.display()
            )
        })?)?;
        endpoint.validate()?;
        Ok(endpoint)
    }

    pub fn validate(&self) -> Result<(), TargetExecutionError> {
        if let Some(host) = self.destination.as_deref() {
            validate_ssh_host(host)?;
        }
        if self.host.trim().is_empty()
            || self.host.starts_with('-')
            || self.host.chars().any(char::is_whitespace)
        {
            return Err(
                "Managed SSH host must not be empty, start with '-', or contain whitespace".into(),
            );
        }
        if self.user.as_deref().is_some_and(|user| {
            user.is_empty() || user.starts_with('-') || user.chars().any(char::is_whitespace)
        }) {
            return Err(
                "Managed SSH user must not be empty, start with '-', or contain whitespace".into(),
            );
        }
        if self.port == 0 {
            return Err("Managed SSH port must be greater than 0".into());
        }
        match (
            self.auth_mode.uses_password(),
            self.password_secret.as_deref(),
        ) {
            (true, Some(alias)) => validate_managed_ssh_secret_alias("password_secret", alias)?,
            (true, None) => {
                return Err(format!(
                    "Managed SSH auth_mode={} requires password_secret",
                    self.auth_mode.as_str()
                )
                .into())
            }
            (false, Some(_)) => {
                return Err("Managed SSH key_only cannot bind password_secret".into())
            }
            (false, None) => {}
        }
        if self.auth_mode.uses_keys() {
            if let Some(alias) = self.private_key_secret.as_deref() {
                validate_managed_ssh_secret_alias("private_key_secret", alias)?;
            }
            if let Some(alias) = self.private_key_passphrase_secret.as_deref() {
                validate_managed_ssh_secret_alias("private_key_passphrase_secret", alias)?;
                if self.private_key_secret.is_none() {
                    return Err(
                        "Managed SSH private_key_passphrase_secret requires private_key_secret"
                            .into(),
                    );
                }
            }
        } else if self.private_key_secret.is_some() || self.private_key_passphrase_secret.is_some()
        {
            return Err(
                "Managed SSH password_only must not bind private_key_secret or private_key_passphrase_secret"
                    .into(),
            );
        }
        if self.destination.is_none()
            && (!self.known_hosts_file.is_absolute() || !self.known_hosts_file.is_file())
        {
            return Err(format!(
                "Managed SSH known_hosts_file must be an existing absolute file: {}",
                self.known_hosts_file.display()
            )
            .into());
        }
        Ok(())
    }
}

pub(super) fn validate_managed_ssh_secret_alias(
    field: &str,
    alias: &str,
) -> Result<(), TargetExecutionError> {
    if alias == "SSH_AUTH_SOCK" {
        return Err(
            format!("Managed SSH {field} cannot use the reserved SSH_AUTH_SOCK alias").into(),
        );
    }
    if alias.is_empty()
        || alias.len() > 128
        || !alias.starts_with(|character: char| character.is_ascii_alphabetic() || character == '_')
        || !alias
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
    {
        return Err(format!("Managed SSH {field} must be a valid Secret Store alias").into());
    }
    Ok(())
}

pub(super) fn managed_ssh_endpoint_secret_aliases(endpoint: &ManagedSshEndpoint) -> Vec<String> {
    let mut aliases = Vec::new();
    if endpoint.auth_mode.uses_keys()
        && endpoint.private_key_secret.is_none()
        && std::env::var_os("SSH_AUTH_SOCK").is_some_and(|value| !value.is_empty())
    {
        aliases.push("SSH_AUTH_SOCK".to_string());
    }
    if let Some(alias) = endpoint.private_key_secret.as_ref() {
        aliases.push(alias.clone());
    }
    if let Some(alias) = endpoint.private_key_passphrase_secret.as_ref() {
        aliases.push(alias.clone());
    }
    if let Some(alias) = endpoint.password_secret.as_ref() {
        aliases.push(alias.clone());
    }
    aliases
}

pub(super) fn validate_ssh_host(host: &str) -> Result<(), TargetExecutionError> {
    if host.is_empty()
        || host.starts_with('-')
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(
            "Managed SSH host may contain only letters, digits, dots, hyphens, and underscores, and must not start with '-'".into(),
        );
    }
    Ok(())
}

pub(super) fn validate_ssh_user(user: &str) -> Result<(), TargetExecutionError> {
    if user.is_empty() || user.starts_with('-') || user.chars().any(char::is_whitespace) {
        return Err(
            "Managed SSH user must not be empty, start with '-', or contain whitespace".into(),
        );
    }
    Ok(())
}

pub(super) async fn resolve_runtime_ssh_host(
    host: &str,
    user: Option<&str>,
    port: Option<u16>,
) -> Result<ManagedSshEndpoint, TargetExecutionError> {
    validate_ssh_host(host)?;
    if let Some(user) = user {
        validate_ssh_user(user)?;
    }
    if port == Some(0) {
        return Err("Managed SSH port must be greater than 0".into());
    }
    let mut command = tokio::process::Command::new("ssh");
    command.arg("-G");
    if let Some(user) = user {
        command.arg("-l").arg(user);
    }
    if let Some(port) = port {
        command.arg("-p").arg(port.to_string());
    }
    command
        .arg("--")
        .arg(host)
        .stdin(std::process::Stdio::null());
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), command.output())
        .await
        .map_err(|_| format!("Timed out while resolving SSH host '{host}'"))??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Runtime failed to resolve SSH host '{}': {}",
            host,
            stderr.trim()
        )
        .into());
    }
    if output.stdout.len() > 1024 * 1024 {
        return Err(
            format!("Expanded configuration for SSH host '{host}' is unexpectedly large").into(),
        );
    }
    let expanded = String::from_utf8(output.stdout)?;
    managed_ssh_endpoint_from_expanded(host, &expanded)
}

pub(super) fn managed_ssh_endpoint_from_expanded(
    ssh_host: &str,
    expanded: &str,
) -> Result<ManagedSshEndpoint, TargetExecutionError> {
    validate_ssh_host(ssh_host)?;
    let field = |name: &str| {
        expanded.lines().find_map(|line| {
            line.split_once(' ')
                .filter(|(key, value)| *key == name && !value.trim().is_empty())
                .map(|(_, value)| value.trim().to_string())
        })
    };
    let host =
        field("hostname").ok_or_else(|| format!("SSH host '{ssh_host}' is missing hostname"))?;
    let user = field("user");
    let port = field("port")
        .as_deref()
        .unwrap_or("22")
        .parse::<u16>()
        .map_err(|_| format!("SSH host '{ssh_host}' has an invalid port"))?;
    let endpoint = ManagedSshEndpoint {
        destination: Some(ssh_host.to_string()),
        host,
        user,
        port,
        known_hosts_file: PathBuf::new(),
        approved: true,
        config_digest: Some(format!("sha256:{:x}", Sha256::digest(expanded.as_bytes()))),
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: None,
        private_key_passphrase_secret: None,
        password_secret: None,
    };
    endpoint.validate()?;
    Ok(endpoint)
}

pub(super) fn validate_endpoint_ref(endpoint_ref: &str) -> Result<(), TargetExecutionError> {
    if endpoint_ref.is_empty()
        || !endpoint_ref
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Managed SSH endpoint_ref may contain only letters, digits, dots, hyphens, and underscores".into());
    }
    Ok(())
}

#[derive(Clone, Default)]
pub(super) struct ManagedSshAuthentication {
    pub(super) private_key: Option<Arc<Zeroizing<String>>>,
    pub(super) private_key_passphrase: Option<Arc<Zeroizing<String>>>,
    pub(super) password: Option<Arc<Zeroizing<String>>>,
}

pub(super) struct ManagedSshAskpass {
    pub(super) _directory: tempfile::TempDir,
    pub(super) _pipes: Vec<ManagedSshSecretPipe>,
    pub(super) helper_path: PathBuf,
    pub(super) password_pipe_path: Option<PathBuf>,
    pub(super) key_passphrase_pipe_path: Option<PathBuf>,
}

impl ManagedSshAskpass {
    fn new(
        password: Option<&str>,
        key_passphrase: Option<&str>,
    ) -> Result<Self, TargetExecutionError> {
        validate_managed_ssh_prompt_secret("password", password)?;
        validate_managed_ssh_prompt_secret("private key passphrase", key_passphrase)?;
        if password.is_none() && key_passphrase.is_none() {
            return Err("Managed SSH askpass requires at least one prompted credential".into());
        }
        let directory = tempfile::Builder::new()
            .prefix("morphz-ssh-askpass-")
            .tempdir()?;
        #[cfg(unix)]
        let helper_path = {
            use std::os::unix::fs::PermissionsExt;
            let helper_path = directory.path().join("askpass");
            std::fs::write(
                &helper_path,
                b"#!/bin/sh\nset -eu\ncase \"${1-}\" in\n  *assphrase*|*ASSPHRASE*) fifo=${MORPHZ_SSH_KEY_PASSPHRASE_FIFO-} ;;\n  *assword*|*ASSWORD*) fifo=${MORPHZ_SSH_PASSWORD_FIFO-} ;;\n  *) exit 1 ;;\nesac\n[ -n \"$fifo\" ] || exit 1\nIFS= read -r secret < \"$fifo\"\nprintf '%s\\n' \"$secret\"\n",
            )?;
            std::fs::set_permissions(&helper_path, std::fs::Permissions::from_mode(0o700))?;
            helper_path
        };
        #[cfg(windows)]
        let helper_path = std::env::current_exe().map_err(|error| {
            format!("failed to locate Morphz for the Windows SSH askpass helper: {error}")
        })?;
        let mut pipes = Vec::new();
        let password_pipe_path = password
            .map(|secret| create_managed_ssh_secret_pipe(directory.path(), "password.pipe", secret))
            .transpose()?
            .map(|(path, pipe)| {
                pipes.push(pipe);
                path
            });
        let key_passphrase_pipe_path = key_passphrase
            .map(|secret| {
                create_managed_ssh_secret_pipe(directory.path(), "key-passphrase.pipe", secret)
            })
            .transpose()?
            .map(|(path, pipe)| {
                pipes.push(pipe);
                path
            });
        Ok(Self {
            _directory: directory,
            _pipes: pipes,
            helper_path,
            password_pipe_path,
            key_passphrase_pipe_path,
        })
    }

    pub(super) fn apply_to_command(&self, command: &mut tokio::process::Command) {
        command
            .env("SSH_ASKPASS", &self.helper_path)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", "morphz-managed-ssh");
        #[cfg(windows)]
        command.env("MORPHZ_INTERNAL_SSH_ASKPASS", "1");
        if let Some(path) = self.password_pipe_path.as_ref() {
            command.env("MORPHZ_SSH_PASSWORD_FIFO", path);
        }
        if let Some(path) = self.key_passphrase_pipe_path.as_ref() {
            command.env("MORPHZ_SSH_KEY_PASSPHRASE_FIFO", path);
        }
    }

    #[cfg(unix)]
    fn command_prefix(&self) -> Vec<String> {
        let mut prefix = vec![
            "env".to_string(),
            format!("SSH_ASKPASS={}", self.helper_path.display()),
            "SSH_ASKPASS_REQUIRE=force".to_string(),
            "DISPLAY=morphz-managed-ssh".to_string(),
        ];
        if let Some(path) = self.password_pipe_path.as_ref() {
            prefix.push(format!("MORPHZ_SSH_PASSWORD_FIFO={}", path.display()));
        }
        if let Some(path) = self.key_passphrase_pipe_path.as_ref() {
            prefix.push(format!("MORPHZ_SSH_KEY_PASSPHRASE_FIFO={}", path.display()));
        }
        prefix
    }
}

#[cfg(unix)]
pub(super) type ManagedSshSecretPipe = std::fs::File;

#[cfg(windows)]
pub(super) struct ManagedSshSecretPipe {
    pub(super) path: PathBuf,
    pub(super) stop: Arc<std::sync::atomic::AtomicBool>,
    pub(super) thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(windows)]
impl Drop for ManagedSshSecretPipe {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Connect once to release a server blocked in ConnectNamedPipe. The
        // server observes `stop` before writing any credential bytes.
        for _ in 0..100 {
            if self
                .thread
                .as_ref()
                .is_none_or(|thread| thread.is_finished())
            {
                break;
            }
            if std::fs::OpenOptions::new()
                .read(true)
                .open(&self.path)
                .is_ok()
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(super) fn validate_managed_ssh_prompt_secret(
    label: &str,
    secret: Option<&str>,
) -> Result<(), TargetExecutionError> {
    let Some(secret) = secret else {
        return Ok(());
    };
    if secret.is_empty() {
        return Err(format!("Managed SSH {label} Secret must not be empty").into());
    }
    if secret.contains(['\0', '\r', '\n']) {
        return Err(format!(
            "Managed SSH {label} Secret must not contain NUL or newline characters"
        )
        .into());
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn create_managed_ssh_secret_pipe(
    directory: &Path,
    name: &str,
    secret: &str,
) -> Result<(PathBuf, ManagedSshSecretPipe), TargetExecutionError> {
    let path = directory.join(name);
    nix::unistd::mkfifo(
        &path,
        nix::sys::stat::Mode::S_IRUSR | nix::sys::stat::Mode::S_IWUSR,
    )?;
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)?;
    // OpenSSH may invoke askpass again after a rejected identity. Keep a few
    // one-shot values buffered without ever placing the secret in argv/env.
    for _ in 0..4 {
        pipe.write_all(secret.as_bytes())?;
        pipe.write_all(b"\n")?;
    }
    pipe.flush()?;
    Ok((path, pipe))
}

#[cfg(windows)]
pub(super) fn create_managed_ssh_secret_pipe(
    _directory: &Path,
    name: &str,
    secret: &str,
) -> Result<(PathBuf, ManagedSshSecretPipe), TargetExecutionError> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FlushFileBuffers, WriteFile, PIPE_ACCESS_OUTBOUND,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    let mut random = [0_u8; 16];
    getrandom::fill(&mut random).map_err(|error| {
        std::io::Error::other(format!(
            "failed to generate a random Managed SSH pipe name: {error}"
        ))
    })?;
    let suffix = random
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let path = PathBuf::from(format!(
        r"\\.\pipe\morphz-ssh-askpass-{}-{name}-{suffix}",
        std::process::id()
    ));
    let pipe_name = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let secret = Zeroizing::new(format!("{secret}\n").into_bytes());
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_for_thread = Arc::clone(&stop);
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
    let thread = std::thread::Builder::new()
        .name(format!("morphz-ssh-askpass-{name}"))
        .spawn(move || {
            let mut ready_tx = Some(ready_tx);
            for _ in 0..4 {
                let handle = unsafe {
                    CreateNamedPipeW(
                        pipe_name.as_ptr(),
                        PIPE_ACCESS_OUTBOUND,
                        PIPE_TYPE_BYTE
                            | PIPE_READMODE_BYTE
                            | PIPE_WAIT
                            | PIPE_REJECT_REMOTE_CLIENTS,
                        1,
                        u32::try_from(secret.len()).unwrap_or(u32::MAX),
                        0,
                        0,
                        std::ptr::null_mut(),
                    )
                };
                if handle == INVALID_HANDLE_VALUE {
                    if let Some(sender) = ready_tx.take() {
                        let _ = sender.send(Err(format!(
                            "CreateNamedPipeW failed with OS error {}",
                            unsafe { GetLastError() }
                        )));
                    }
                    return;
                }
                if let Some(sender) = ready_tx.take() {
                    let _ = sender.send(Ok(()));
                }
                let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) } != 0
                    || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
                if connected && !stop_for_thread.load(Ordering::Acquire) {
                    let mut written = 0_u32;
                    unsafe {
                        WriteFile(
                            handle,
                            secret.as_ptr().cast(),
                            u32::try_from(secret.len()).unwrap_or(u32::MAX),
                            &mut written,
                            std::ptr::null_mut(),
                        );
                        FlushFileBuffers(handle);
                    }
                }
                unsafe {
                    DisconnectNamedPipe(handle);
                    CloseHandle(handle);
                }
                if stop_for_thread.load(Ordering::Acquire) {
                    break;
                }
            }
        })?;
    ready_rx
        .recv()
        .map_err(|_| "Windows SSH askpass pipe server exited before startup")??;
    Ok((
        path.clone(),
        ManagedSshSecretPipe {
            path,
            stop,
            thread: Some(thread),
        },
    ))
}

/// Internal Windows OpenSSH askpass entry point. It is called before normal
/// CLI parsing, reads exactly one credential from a local named pipe, and
/// never accepts a value through argv or the environment.
#[cfg(windows)]
pub fn run_windows_ssh_askpass_if_requested() -> Result<bool, TargetExecutionError> {
    if std::env::var_os("MORPHZ_INTERNAL_SSH_ASKPASS").as_deref() != Some(std::ffi::OsStr::new("1"))
    {
        return Ok(false);
    }
    let prompt = std::env::args_os()
        .nth(1)
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let password_pipe = std::env::var_os("MORPHZ_SSH_PASSWORD_FIFO").map(PathBuf::from);
    let key_passphrase_pipe = std::env::var_os("MORPHZ_SSH_KEY_PASSPHRASE_FIFO").map(PathBuf::from);
    let value = read_windows_ssh_askpass_value(
        &prompt,
        password_pipe.as_deref(),
        key_passphrase_pipe.as_deref(),
    )?;
    println!("{}", value.as_str());
    Ok(true)
}

#[cfg(windows)]
pub(super) fn read_windows_ssh_askpass_value(
    prompt: &str,
    password_pipe: Option<&Path>,
    key_passphrase_pipe: Option<&Path>,
) -> Result<Zeroizing<String>, TargetExecutionError> {
    let prompt = prompt.to_ascii_lowercase();
    let (pipe, label) = if prompt.contains("passphrase") {
        (key_passphrase_pipe, "MORPHZ_SSH_KEY_PASSPHRASE_FIFO")
    } else if prompt.contains("password") {
        (password_pipe, "MORPHZ_SSH_PASSWORD_FIFO")
    } else {
        return Err("Windows SSH askpass received an unsupported prompt".into());
    };
    let pipe = pipe.ok_or_else(|| format!("Windows SSH askpass is missing {label}"))?;
    let mut pipe = std::fs::OpenOptions::new().read(true).open(pipe)?;
    let mut bytes = Zeroizing::new(Vec::new());
    let mut buffer = [0_u8; 1024];
    loop {
        match pipe.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => bytes.extend_from_slice(&buffer[..read]),
            // Windows byte-mode named pipes report their normal disconnected
            // end as either BROKEN_PIPE (109) or NO_DATA (232/233), rather
            // than a Unix-style zero-byte EOF.
            Err(error) if matches!(error.raw_os_error(), Some(109 | 232 | 233)) => break,
            Err(error) => return Err(error.into()),
        }
    }
    let mut value = Zeroizing::new(String::from_utf8(bytes.to_vec())?);
    while value.ends_with('\r') || value.ends_with('\n') {
        value.pop();
    }
    if value.is_empty() {
        return Err("Windows SSH askpass received an empty credential".into());
    }
    Ok(value)
}

#[cfg(not(windows))]
pub fn run_windows_ssh_askpass_if_requested() -> Result<bool, TargetExecutionError> {
    Ok(false)
}

pub(super) struct ManagedSshIdentityFile {
    pub(super) _directory: tempfile::TempDir,
    pub(super) path: PathBuf,
}

impl ManagedSshIdentityFile {
    fn new(private_key: &str) -> Result<Self, TargetExecutionError> {
        if private_key.trim().is_empty() {
            return Err("Managed SSH private-key Secret must not be empty".into());
        }
        if private_key.contains('\0') {
            return Err("Managed SSH private-key Secret must not contain NUL".into());
        }
        let directory = tempfile::Builder::new()
            .prefix("morphz-ssh-identity-")
            .tempdir()?;
        #[cfg(windows)]
        protect_windows_managed_ssh_path(directory.path(), true)?;
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))?;
            let path = directory.path().join("identity");
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?;
            file.write_all(private_key.as_bytes())?;
            if !private_key.ends_with('\n') {
                file.write_all(b"\n")?;
            }
            file.flush()?;
            file.sync_all()?;
            Self {
                _directory: directory,
                path,
            }
        };
        #[cfg(windows)]
        let identity = {
            let path = directory.path().join("identity");
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            file.write_all(private_key.as_bytes())?;
            if !private_key.ends_with('\n') {
                file.write_all(b"\n")?;
            }
            file.flush()?;
            file.sync_all()?;
            protect_windows_managed_ssh_path(&path, false)?;
            Self {
                _directory: directory,
                path,
            }
        };
        Ok(identity)
    }
}

/// Replace inherited Windows ACLs with a protected DACL that grants access
/// only to the Runtime user. The directory is protected before the private
/// key is created, so the key is never exposed through the host Temp ACL.
#[cfg(windows)]
pub(super) fn protect_windows_managed_ssh_path(
    path: &Path,
    inherit_to_children: bool,
) -> Result<(), TargetExecutionError> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_INSUFFICIENT_BUFFER, GENERIC_ALL,
    };
    use windows_sys::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE,
        SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct TokenHandle(windows_sys::Win32::Foundation::HANDLE);
    impl Drop for TokenHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    let mut token = 0;
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let token = TokenHandle(token);

    let mut required = 0_u32;
    let first =
        unsafe { GetTokenInformation(token.0, TokenUser, std::ptr::null_mut(), 0, &mut required) };
    if first != 0 || required == 0 || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
        return Err(std::io::Error::last_os_error().into());
    }
    let words = usize::try_from(required)
        .unwrap_or(usize::MAX)
        .div_ceil(std::mem::size_of::<usize>());
    let mut token_user = vec![0_usize; words];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            token_user.as_mut_ptr().cast(),
            required,
            &mut required,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    let user_sid = unsafe { (*(token_user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    if user_sid.is_null() {
        return Err("Windows access token did not contain a user SID".into());
    }

    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: GENERIC_ALL,
        grfAccessMode: SET_ACCESS,
        grfInheritance: if inherit_to_children {
            SUB_CONTAINERS_AND_OBJECTS_INHERIT
        } else {
            0
        },
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: user_sid.cast(),
        },
    };
    let mut acl = std::ptr::null_mut();
    let status = unsafe { SetEntriesInAclW(1, &access, std::ptr::null(), &mut acl) };
    if status != 0 {
        return Err(format!("SetEntriesInAclW failed with Windows error {status}").into());
    }
    struct LocalAcl(*mut windows_sys::Win32::Security::ACL);
    impl Drop for LocalAcl {
        fn drop(&mut self) {
            unsafe {
                LocalFree(self.0.cast());
            }
        }
    }
    let acl = LocalAcl(acl);
    let mut wide_path = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide_path.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl.0,
            std::ptr::null(),
        )
    };
    if status != 0 {
        return Err(format!("SetNamedSecurityInfoW failed with Windows error {status}").into());
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct ManagedSshCredentialMaterial {
    pub(super) askpass: Option<ManagedSshAskpass>,
    pub(super) identity: Option<ManagedSshIdentityFile>,
    pub(super) scrubbed_environment: Vec<String>,
}

impl ManagedSshCredentialMaterial {
    fn new(
        endpoint: &ManagedSshEndpoint,
        authentication: &ManagedSshAuthentication,
    ) -> Result<Self, TargetExecutionError> {
        let private_key = match endpoint.private_key_secret.as_deref() {
            Some(alias) => Some(authentication.private_key.as_deref().ok_or_else(|| {
                format!("Managed SSH private-key Secret '{alias}' was not resolved")
            })?),
            None => None,
        };
        let key_passphrase = match endpoint.private_key_passphrase_secret.as_deref() {
            Some(alias) => Some(
                authentication
                    .private_key_passphrase
                    .as_deref()
                    .ok_or_else(|| {
                        format!(
                            "Managed SSH private-key passphrase Secret '{alias}' was not resolved"
                        )
                    })?,
            ),
            None => None,
        };
        let password = match endpoint.password_secret.as_deref() {
            Some(alias) => Some(authentication.password.as_deref().ok_or_else(|| {
                format!("Managed SSH password Secret '{alias}' was not resolved")
            })?),
            None => None,
        };
        let askpass = if password.is_some() || key_passphrase.is_some() {
            Some(ManagedSshAskpass::new(
                password.map(|value| value.as_str()),
                key_passphrase.map(|value| value.as_str()),
            )?)
        } else {
            None
        };
        let identity = private_key
            .map(|value| ManagedSshIdentityFile::new(value.as_str()))
            .transpose()?;
        let mut scrubbed_environment = [
            endpoint.private_key_secret.as_ref(),
            endpoint.private_key_passphrase_secret.as_ref(),
            endpoint.password_secret.as_ref(),
        ]
        .into_iter()
        .flatten()
        .cloned()
        .collect::<Vec<_>>();
        if endpoint.private_key_secret.is_some() {
            scrubbed_environment.push("SSH_AUTH_SOCK".to_string());
        }
        scrubbed_environment.sort();
        scrubbed_environment.dedup();
        Ok(Self {
            askpass,
            identity,
            scrubbed_environment,
        })
    }

    pub(super) fn apply_to_command(&self, command: &mut tokio::process::Command) {
        for name in &self.scrubbed_environment {
            command.env_remove(name);
        }
        if let Some(askpass) = self.askpass.as_ref() {
            askpass.apply_to_command(command);
        }
    }

    #[cfg(unix)]
    fn command_prefix(&self) -> Vec<String> {
        let mut prefix = self
            .askpass
            .as_ref()
            .map(ManagedSshAskpass::command_prefix)
            .unwrap_or_else(|| {
                if self.scrubbed_environment.is_empty() {
                    Vec::new()
                } else {
                    vec!["env".to_string()]
                }
            });
        if !prefix.is_empty() {
            let removals = self
                .scrubbed_environment
                .iter()
                .flat_map(|name| ["-u".to_string(), name.clone()])
                .collect::<Vec<_>>();
            prefix.splice(1..1, removals);
        }
        prefix
    }

    #[cfg(unix)]
    pub(super) fn render_shell_command(
        &self,
        ssh: Vec<String>,
    ) -> Result<String, TargetExecutionError> {
        let mut command = self.command_prefix();
        command.extend(ssh);
        Ok(command
            .iter()
            .map(|part| shell_quote(part))
            .collect::<Vec<_>>()
            .join(" "))
    }

    #[cfg(windows)]
    pub(super) fn render_shell_command(
        &self,
        mut ssh: Vec<String>,
    ) -> Result<String, TargetExecutionError> {
        if ssh.first().map(String::as_str) != Some("ssh") {
            return Err("Managed SSH shell command is missing the ssh executable".into());
        }
        ssh.remove(0);
        let decode =
            |value: &str| base64::engine::general_purpose::STANDARD.encode(value.as_bytes());
        let mut script = "function D([string]$v) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($v)) }; $ErrorActionPreference='Stop'; ".to_string();
        for name in &self.scrubbed_environment {
            script.push_str(&format!(
                "Remove-Item -LiteralPath ('Env:' + (D '{}')) -ErrorAction SilentlyContinue; ",
                decode(name)
            ));
        }
        if let Some(askpass) = self.askpass.as_ref() {
            let mut environment = vec![
                ("SSH_ASKPASS", askpass.helper_path.display().to_string()),
                ("SSH_ASKPASS_REQUIRE", "force".to_string()),
                ("DISPLAY", "morphz-managed-ssh".to_string()),
                ("MORPHZ_INTERNAL_SSH_ASKPASS", "1".to_string()),
            ];
            if let Some(path) = askpass.password_pipe_path.as_ref() {
                environment.push(("MORPHZ_SSH_PASSWORD_FIFO", path.display().to_string()));
            }
            if let Some(path) = askpass.key_passphrase_pipe_path.as_ref() {
                environment.push(("MORPHZ_SSH_KEY_PASSPHRASE_FIFO", path.display().to_string()));
            }
            for (name, value) in environment {
                script.push_str(&format!(
                    "Set-Item -LiteralPath ('Env:' + (D '{}')) -Value (D '{}'); ",
                    decode(name),
                    decode(&value)
                ));
            }
        }
        let arguments = serde_json::to_string(&ssh)?;
        script.push_str(&format!(
            "$a = @(ConvertFrom-Json -InputObject (D '{}')); & (D '{}') @a; exit $LASTEXITCODE",
            decode(&arguments),
            decode("ssh.exe")
        ));
        let encoded = base64::engine::general_purpose::STANDARD.encode(
            script
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        Ok(format!(
            "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}"
        ))
    }

    pub(super) fn append_identity_arguments(&self, arguments: &mut Vec<String>) {
        if let Some(identity) = self.identity.as_ref() {
            arguments.extend([
                "-o".to_string(),
                "IdentityFile=none".to_string(),
                "-o".to_string(),
                "IdentitiesOnly=yes".to_string(),
                "-i".to_string(),
                identity.path.display().to_string(),
            ]);
        }
    }

    pub(super) fn append_identity_to_command(&self, command: &mut tokio::process::Command) {
        if let Some(identity) = self.identity.as_ref() {
            command
                .arg("-o")
                .arg("IdentityFile=none")
                .arg("-o")
                .arg("IdentitiesOnly=yes")
                .arg("-i")
                .arg(&identity.path);
        }
    }
}

pub(super) fn managed_ssh_credentials(
    endpoint: &ManagedSshEndpoint,
    authentication: &ManagedSshAuthentication,
) -> Result<ManagedSshCredentialMaterial, TargetExecutionError> {
    ManagedSshCredentialMaterial::new(endpoint, authentication)
}
