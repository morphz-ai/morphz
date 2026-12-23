use super::*;
use crate::tool::core::{
    mark_physical_side_effect, Tool, ToolExecutionClass, ToolExecutionRouting,
};
use std::io::{Read, Seek, SeekFrom};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

const MAX_DEV_SERVERS: usize = 8;
const DEFAULT_WAIT_READY_MS: u64 = 3_000;
const MAX_WAIT_READY_MS: u64 = 15_000;
const DEFAULT_GRACE_MS: u64 = 2_000;
const MAX_GRACE_MS: u64 = 10_000;
const DEFAULT_LOG_MAX_BYTES: usize = 8_000;
const MAX_LOG_MAX_BYTES: usize = 32_000;
const MAX_LIST_SERVERS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ManagedDevServerState {
    Starting,
    Ready,
    Exited,
    Stopped,
}

#[derive(Clone)]
struct DevServerConfig {
    name: String,
    command: String,
    cwd: PathBuf,
    port: Option<u16>,
    ready_pattern: Option<String>,
}

struct ManagedDevServer {
    config: DevServerConfig,
    pid: u32,
    pgid: i32,
    state: ManagedDevServerState,
    exit_code: Option<i32>,
    restart_count: u32,
    started_at: String,
    log_path: PathBuf,
    log_bytes: Arc<AtomicU64>,
    _log_temp_keepalive: Option<Arc<Mutex<Option<tempfile::NamedTempFile>>>>,
}

static DEV_SERVERS: OnceLock<Arc<DashMap<String, Arc<tokio::sync::Mutex<ManagedDevServer>>>>> =
    OnceLock::new();

fn dev_servers_map() -> &'static Arc<DashMap<String, Arc<tokio::sync::Mutex<ManagedDevServer>>>> {
    DEV_SERVERS.get_or_init(|| Arc::new(DashMap::new()))
}

/// Manages long-lived workspace development servers / watch processes with
/// readiness probing, bounded byte-cursor log tailing, graceful SIGTERM->SIGKILL
/// shutdown, and restart tracking.
pub struct DevServerTool {
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
}

impl DevServerTool {
    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::tool) enum DevServerArgs {
    Start {
        name: String,
        command: String,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        port: Option<u16>,
        #[serde(default)]
        ready_pattern: Option<String>,
        #[serde(default)]
        wait_ready_ms: Option<u64>,
        #[serde(default)]
        approval_scope: ApprovalScope,
    },
    Status {
        name: String,
    },
    Logs {
        name: String,
        #[serde(default)]
        after_byte: Option<u64>,
        #[serde(default)]
        max_bytes: Option<usize>,
    },
    Stop {
        name: String,
        #[serde(default)]
        grace_ms: Option<u64>,
    },
    Restart {
        name: String,
        #[serde(default)]
        wait_ready_ms: Option<u64>,
        #[serde(default)]
        approval_scope: ApprovalScope,
    },
    List {
        #[serde(default)]
        cwd: Option<String>,
    },
}

#[async_trait::async_trait]
impl Tool for DevServerTool {
    fn name(&self) -> &str {
        "dev_server"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "dev_server".to_string(),
            description: "Manage long-lived workspace development servers or watch processes (start, status, byte-cursor logs, graceful stop, restart, list).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["start", "status", "logs", "stop", "restart", "list"] },
                    "name": { "type": "string" },
                    "command": { "type": "string" },
                    "cwd": { "type": "string" },
                    "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                    "ready_pattern": { "type": "string" },
                    "wait_ready_ms": { "type": "integer", "minimum": 0, "maximum": MAX_WAIT_READY_MS },
                    "after_byte": { "type": "integer", "minimum": 0 },
                    "max_bytes": { "type": "integer", "minimum": 128, "maximum": MAX_LOG_MAX_BYTES },
                    "grace_ms": { "type": "integer", "minimum": 100, "maximum": MAX_GRACE_MS },
                    "approval_scope": { "type": "string", "enum": ["once", "thread", "objective", "session"], "default": "thread" }
                },
                "required": ["action"]
            }),
        }
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety_for_arguments(&self, arguments: &str) -> ExecutionRetrySafety {
        match serde_json::from_str::<DevServerArgs>(arguments) {
            Ok(
                DevServerArgs::Status { .. }
                | DevServerArgs::Logs { .. }
                | DevServerArgs::List { .. },
            ) => ExecutionRetrySafety::Idempotent,
            _ => ExecutionRetrySafety::AtMostOnce,
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: DevServerArgs = serde_json::from_str(arguments)?;
        match args {
            DevServerArgs::Start {
                cwd,
                approval_scope,
                ..
            } => {
                let target = cwd.as_deref().unwrap_or(".");
                let mut req = self
                    .permissions
                    .approval_requirement_for_path(
                        target,
                        FilesystemAccess::Write,
                        self.name(),
                        "start",
                    )?
                    .1;
                if let Some(req) = req.as_mut() {
                    req.requested_scope = approval_scope;
                }
                Ok(req)
            }
            DevServerArgs::Restart {
                name,
                approval_scope,
                ..
            } => {
                let existing_cwd = dev_servers_map().get(&name).and_then(|entry| {
                    entry
                        .value()
                        .try_lock()
                        .ok()
                        .map(|guard| guard.config.cwd.to_string_lossy().into_owned())
                });
                let Some(cwd) = existing_cwd else {
                    return Ok(None);
                };
                let mut req = self
                    .permissions
                    .approval_requirement_for_path(
                        &cwd,
                        FilesystemAccess::Write,
                        self.name(),
                        "restart",
                    )?
                    .1;
                if let Some(req) = req.as_mut() {
                    req.requested_scope = approval_scope;
                }
                Ok(req)
            }
            _ => Ok(None),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: DevServerArgs = serde_json::from_str(arguments)?;
        match args {
            DevServerArgs::Start {
                name,
                command,
                cwd,
                port,
                ready_pattern,
                wait_ready_ms,
                ..
            } => {
                let clean_name = validate_server_name(&name)?;
                if command.trim().is_empty() {
                    return Err("dev_server start requires a non-empty command".into());
                }
                let resolved_cwd = self
                    .permissions
                    .authorize_path(
                        cwd.as_deref().unwrap_or("."),
                        FilesystemAccess::Write,
                        self.name(),
                        "start",
                        approval_context(),
                    )
                    .await?;
                if !resolved_cwd.is_dir() {
                    return Err(format!(
                        "dev_server cwd '{}' is not a directory",
                        resolved_cwd.display()
                    )
                    .into());
                }
                let map = dev_servers_map();
                if let Some(existing) = map.get(&clean_name) {
                    let guard = existing.value().lock().await;
                    if matches!(
                        guard.state,
                        ManagedDevServerState::Starting | ManagedDevServerState::Ready
                    ) {
                        return Err(format!(
                            "dev_server '{clean_name}' is already running (pid={}, pgid={})",
                            guard.pid, guard.pgid
                        )
                        .into());
                    }
                }
                let active_count = count_active_servers().await;
                if active_count >= MAX_DEV_SERVERS {
                    return Err(format!(
                        "maximum of {MAX_DEV_SERVERS} concurrent dev_server instances reached"
                    )
                    .into());
                }
                mark_physical_side_effect().await?;
                let config = DevServerConfig {
                    name: clean_name.clone(),
                    command,
                    cwd: resolved_cwd,
                    port,
                    ready_pattern,
                };
                let remove_sensitive = self.permissions.profile().shell_environment_policy
                    == ShellEnvironmentPolicy::RemoveSensitive;
                let wait_ms = wait_ready_ms
                    .unwrap_or(DEFAULT_WAIT_READY_MS)
                    .min(MAX_WAIT_READY_MS);
                let handle = spawn_managed_server(config, 0, remove_sensitive).await?;
                map.insert(clean_name.clone(), Arc::clone(&handle));
                wait_for_readiness(&handle, wait_ms).await;
                let guard = handle.lock().await;
                Ok(serde_json::to_string(&server_status_json(&guard))?)
            }
            DevServerArgs::Status { name } => {
                let handle = get_server_handle(&name)?;
                let guard = handle.lock().await;
                Ok(serde_json::to_string(&server_status_json(&guard))?)
            }
            DevServerArgs::Logs {
                name,
                after_byte,
                max_bytes,
            } => {
                let handle = get_server_handle(&name)?;
                let (log_path, state) = {
                    let guard = handle.lock().await;
                    (guard.log_path.clone(), guard.state)
                };
                let max_bytes = max_bytes
                    .unwrap_or(DEFAULT_LOG_MAX_BYTES)
                    .clamp(128, MAX_LOG_MAX_BYTES);
                let start = after_byte.unwrap_or(0);
                let (chunk, next_byte, total_bytes, truncated) =
                    read_log_range(&log_path, start, max_bytes)?;
                Ok(serde_json::json!({
                    "name": name.trim(),
                    "state": state,
                    "chunk": chunk,
                    "next_byte": next_byte,
                    "total_bytes": total_bytes,
                    "truncated": truncated
                })
                .to_string())
            }
            DevServerArgs::Stop { name, grace_ms } => {
                let handle = get_server_handle(&name)?;
                mark_physical_side_effect().await?;
                let grace = grace_ms
                    .unwrap_or(DEFAULT_GRACE_MS)
                    .clamp(100, MAX_GRACE_MS);
                stop_server_handle(&handle, grace).await?;
                let guard = handle.lock().await;
                Ok(serde_json::to_string(&server_status_json(&guard))?)
            }
            DevServerArgs::Restart {
                name,
                wait_ready_ms,
                ..
            } => {
                let clean_name = validate_server_name(&name)?;
                let handle = get_server_handle(&clean_name)?;
                let (config, prev_restarts) = {
                    let guard = handle.lock().await;
                    (guard.config.clone(), guard.restart_count)
                };
                self.permissions
                    .authorize_path(
                        &config.cwd.to_string_lossy(),
                        FilesystemAccess::Write,
                        self.name(),
                        "restart",
                        approval_context(),
                    )
                    .await?;
                mark_physical_side_effect().await?;
                stop_server_handle(&handle, DEFAULT_GRACE_MS).await?;
                let remove_sensitive = self.permissions.profile().shell_environment_policy
                    == ShellEnvironmentPolicy::RemoveSensitive;
                let new_handle =
                    spawn_managed_server(config, prev_restarts + 1, remove_sensitive).await?;
                dev_servers_map().insert(clean_name, Arc::clone(&new_handle));
                let wait_ms = wait_ready_ms
                    .unwrap_or(DEFAULT_WAIT_READY_MS)
                    .min(MAX_WAIT_READY_MS);
                wait_for_readiness(&new_handle, wait_ms).await;
                let guard = new_handle.lock().await;
                Ok(serde_json::to_string(&server_status_json(&guard))?)
            }
            DevServerArgs::List { cwd } => {
                let cwd_filter = cwd
                    .as_deref()
                    .map(|c| std::fs::canonicalize(c).unwrap_or_else(|_| PathBuf::from(c)));
                let handles: Vec<Arc<tokio::sync::Mutex<ManagedDevServer>>> = dev_servers_map()
                    .iter()
                    .map(|entry| Arc::clone(entry.value()))
                    .collect();
                let mut servers = Vec::new();
                for handle in handles {
                    let guard = handle.lock().await;
                    if let Some(filter) = cwd_filter.as_ref() {
                        if !guard.config.cwd.starts_with(filter) {
                            continue;
                        }
                    }
                    servers.push(server_status_json(&guard));
                    if servers.len() >= MAX_LIST_SERVERS {
                        break;
                    }
                }
                servers.sort_by(|a, b| {
                    a["name"]
                        .as_str()
                        .unwrap_or("")
                        .cmp(b["name"].as_str().unwrap_or(""))
                });
                Ok(serde_json::json!({ "servers": servers }).to_string())
            }
        }
    }
}

fn validate_server_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("dev_server name must be 1..=64 characters".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(format!("invalid dev_server name '{trimmed}'"));
    }
    Ok(trimmed.to_string())
}

fn get_server_handle(
    name: &str,
) -> Result<Arc<tokio::sync::Mutex<ManagedDevServer>>, Box<dyn std::error::Error + Send + Sync>> {
    let clean = validate_server_name(name)?;
    dev_servers_map()
        .get(&clean)
        .map(|entry| Arc::clone(entry.value()))
        .ok_or_else(|| format!("dev_server '{clean}' was not found").into())
}

async fn count_active_servers() -> usize {
    let handles: Vec<_> = dev_servers_map()
        .iter()
        .map(|e| Arc::clone(e.value()))
        .collect();
    let mut active = 0usize;
    for handle in handles {
        let guard = handle.lock().await;
        if matches!(
            guard.state,
            ManagedDevServerState::Starting | ManagedDevServerState::Ready
        ) {
            active += 1;
        }
    }
    active
}

async fn spawn_managed_server(
    config: DevServerConfig,
    restart_count: u32,
    remove_sensitive_env: bool,
) -> Result<Arc<tokio::sync::Mutex<ManagedDevServer>>, Box<dyn std::error::Error + Send + Sync>> {
    let log_file = tempfile::Builder::new()
        .prefix(&format!("morphz-dev-{}-", config.name))
        .suffix(".log")
        .tempfile()
        .map_err(|e| format!("failed to create dev_server log file: {e}"))?;
    let log_path = log_file.path().to_path_buf();
    let log_keepalive = Arc::new(Mutex::new(Some(log_file)));

    #[cfg(unix)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.args(["-lc", &config.command]);
        unsafe {
            c.pre_exec(|| {
                let _ = nix::unistd::setsid();
                Ok(())
            });
        }
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("cmd");
        c.args(["/C", &config.command]);
        c
    };

    cmd.current_dir(&config.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if remove_sensitive_env {
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str() {
                if crate::tool::is_sensitive_environment_name(name) {
                    cmd.env_remove(&key);
                }
            }
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn dev_server '{}': {e}", config.name))?;
    let pid = child.id().unwrap_or(0);
    let pgid = pid as i32;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let log_bytes = Arc::new(AtomicU64::new(0));

    let server = ManagedDevServer {
        config,
        pid,
        pgid,
        state: ManagedDevServerState::Starting,
        exit_code: None,
        restart_count,
        started_at: chrono::Utc::now().to_rfc3339(),
        log_path: log_path.clone(),
        log_bytes: Arc::clone(&log_bytes),
        _log_temp_keepalive: Some(log_keepalive),
    };
    let handle = Arc::new(tokio::sync::Mutex::new(server));

    // Pipe stdout and stderr into the bounded log file without polling.
    let writer_file = Arc::new(Mutex::new(
        OpenOptions::new()
            .append(true)
            .create(true)
            .open(&log_path)
            .map_err(|e| format!("failed to open dev_server log writer: {e}"))?,
    ));
    let pump_stream = |stream: Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>,
                       writer: Arc<Mutex<std::fs::File>>,
                       counter: Arc<AtomicU64>,
                       h: Arc<tokio::sync::Mutex<ManagedDevServer>>| {
        if let Some(stream) = stream {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let bytes_added = (line.len() + 1) as u64;
                    if let Ok(mut f) = writer.lock() {
                        let _ = f.write_all(line.as_bytes());
                        let _ = f.write_all(b"\n");
                        let _ = f.flush();
                    }
                    counter.fetch_add(bytes_added, Ordering::Relaxed);
                    let guard = h.try_lock();
                    if let Ok(mut g) = guard {
                        if g.state == ManagedDevServerState::Starting {
                            if let Some(pat) = g.config.ready_pattern.as_deref() {
                                if line.contains(pat) {
                                    g.state = ManagedDevServerState::Ready;
                                }
                            }
                        }
                    }
                }
            });
        }
    };
    pump_stream(
        stdout.map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
        Arc::clone(&writer_file),
        Arc::clone(&log_bytes),
        Arc::clone(&handle),
    );
    pump_stream(
        stderr.map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
        writer_file,
        log_bytes,
        Arc::clone(&handle),
    );

    let exit_handle = Arc::clone(&handle);
    tokio::spawn(async move {
        if let Ok(status) = child.wait().await {
            let mut guard = exit_handle.lock().await;
            guard.exit_code = status.code();
            if guard.state != ManagedDevServerState::Stopped {
                guard.state = ManagedDevServerState::Exited;
            }
        }
    });

    Ok(handle)
}

async fn wait_for_readiness(handle: &Arc<tokio::sync::Mutex<ManagedDevServer>>, wait_ms: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
    loop {
        let (state, port, ready_pattern, log_path) = {
            let guard = handle.lock().await;
            (
                guard.state,
                guard.config.port,
                guard.config.ready_pattern.clone(),
                guard.log_path.clone(),
            )
        };
        if matches!(
            state,
            ManagedDevServerState::Ready
                | ManagedDevServerState::Exited
                | ManagedDevServerState::Stopped
        ) {
            return;
        }
        let mut became_ready = port.is_none() && ready_pattern.is_none();
        if let Some(port) = port {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
            {
                became_ready = true;
            }
        }
        if !became_ready {
            if let Some(pat) = ready_pattern.as_deref() {
                if let Ok(text) = std::fs::read_to_string(&log_path) {
                    if text.contains(pat) {
                        became_ready = true;
                    }
                }
            }
        }
        if became_ready {
            let mut guard = handle.lock().await;
            if guard.state == ManagedDevServerState::Starting {
                guard.state = ManagedDevServerState::Ready;
            }
            return;
        }
        if tokio::time::Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn stop_server_handle(
    handle: &Arc<tokio::sync::Mutex<ManagedDevServer>>,
    grace_ms: u64,
) -> Result<(), String> {
    let (pgid, already_done) = {
        let guard = handle.lock().await;
        (
            guard.pgid,
            matches!(
                guard.state,
                ManagedDevServerState::Exited | ManagedDevServerState::Stopped
            ),
        )
    };
    if already_done {
        let mut guard = handle.lock().await;
        guard.state = ManagedDevServerState::Stopped;
        return Ok(());
    }

    #[cfg(unix)]
    if pgid > 0 {
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(pgid),
            nix::sys::signal::Signal::SIGTERM,
        );
    }

    let deadline = tokio::time::Instant::now() + Duration::from_millis(grace_ms);
    while tokio::time::Instant::now() < deadline {
        let done = {
            let guard = handle.lock().await;
            matches!(
                guard.state,
                ManagedDevServerState::Exited | ManagedDevServerState::Stopped
            )
        };
        if done || !crate::execution::local_process_tree_exists(pgid).unwrap_or(false) {
            let mut guard = handle.lock().await;
            guard.state = ManagedDevServerState::Stopped;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    let _ = crate::tool::exec::terminate_process_tree(pgid);
    let mut guard = handle.lock().await;
    guard.state = ManagedDevServerState::Stopped;
    Ok(())
}

fn read_log_range(
    path: &Path,
    after_byte: u64,
    max_bytes: usize,
) -> Result<(String, u64, u64, bool), String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("failed to read dev_server log '{}': {e}", path.display()))?;
    let total_bytes = file
        .metadata()
        .map(|m| m.len())
        .map_err(|e| format!("failed to stat dev_server log: {e}"))?;
    let start = after_byte.min(total_bytes);
    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("failed to seek dev_server log: {e}"))?;
    let to_read = ((total_bytes - start) as usize).min(max_bytes);
    let mut buf = vec![0u8; to_read];
    file.read_exact(&mut buf)
        .map_err(|e| format!("failed to read dev_server log range: {e}"))?;
    let next_byte = start + buf.len() as u64;
    let truncated = next_byte < total_bytes;
    let chunk = String::from_utf8_lossy(&buf).into_owned();
    Ok((chunk, next_byte, total_bytes, truncated))
}

fn server_status_json(s: &ManagedDevServer) -> serde_json::Value {
    serde_json::json!({
        "name": s.config.name,
        "pid": s.pid,
        "pgid": s.pgid,
        "cwd": s.config.cwd.display().to_string(),
        "port": s.config.port,
        "state": s.state,
        "exit_code": s.exit_code,
        "restart_count": s.restart_count,
        "started_at": s.started_at,
        "log_bytes": s.log_bytes.load(Ordering::Relaxed),
        "log_path": s.log_path.display().to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_broker(root: &Path) -> Arc<PermissionBroker> {
        let config = PermissionConfig {
            workspace_root: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        broker_from_config(Arc::new(config))
    }

    #[tokio::test]
    async fn dev_server_starts_tails_cursor_logs_restarts_and_stops_cleanly() {
        let dir = TempDir::new().unwrap();
        let tool = DevServerTool::new_with_permissions(test_broker(dir.path()));
        let name = format!("test-srv-{}", std::process::id());

        let started: serde_json::Value = serde_json::from_str(
            &tool
                .execute(
                    &serde_json::json!({
                        "action": "start",
                        "name": name,
                        "command": "echo 'SERVER_READY_LINE'; sleep 30",
                        "ready_pattern": "SERVER_READY_LINE",
                        "wait_ready_ms": 3000
                    })
                    .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(started["state"], "ready");
        assert_eq!(started["restart_count"], 0);

        let logs1: serde_json::Value = serde_json::from_str(
            &tool
                .execute(
                    &serde_json::json!({ "action": "logs", "name": name, "after_byte": 0 })
                        .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(logs1["chunk"]
            .as_str()
            .unwrap()
            .contains("SERVER_READY_LINE"));
        let next_byte = logs1["next_byte"].as_u64().unwrap();
        assert!(next_byte > 0);

        let logs2: serde_json::Value = serde_json::from_str(
            &tool
                .execute(
                    &serde_json::json!({ "action": "logs", "name": name, "after_byte": next_byte })
                        .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(logs2["chunk"], "");

        let listed: serde_json::Value = serde_json::from_str(
            &tool
                .execute(&serde_json::json!({ "action": "list" }).to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(listed["servers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == name));

        let restarted: serde_json::Value = serde_json::from_str(
            &tool
                .execute(&serde_json::json!({ "action": "restart", "name": name, "wait_ready_ms": 3000 }).to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(restarted["state"], "ready");
        assert_eq!(restarted["restart_count"], 1);

        let stopped: serde_json::Value = serde_json::from_str(
            &tool
                .execute(
                    &serde_json::json!({ "action": "stop", "name": name, "grace_ms": 1000 })
                        .to_string(),
                )
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stopped["state"], "stopped");
    }
}
