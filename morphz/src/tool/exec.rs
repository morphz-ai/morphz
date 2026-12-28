use super::*;

// ==========================================
// 5. ExecuteCommandTool: asynchronous detach and process-group termination.
// ==========================================

pub struct ExecuteCommandTool {
    pub(in crate::tool) bus: Arc<crate::event::InMemoryEventBus>,
    pub(in crate::tool) background_config: Arc<BackgroundTaskConfig>,
    pub(in crate::tool) background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
    pub(in crate::tool) permissions: Arc<PermissionBroker>,
    pub(in crate::tool) secret_store: Arc<crate::secret_store::SecretStore>,
    pub(in crate::tool) sandbox: NativeSandbox,
    pub(in crate::tool) max_sync_wait: tokio::time::Duration,
}

impl ExecuteCommandTool {
    pub fn new(bus: Arc<crate::event::InMemoryEventBus>) -> Self {
        Self::new_with_config(bus, Arc::new(BackgroundTaskConfig::default()))
    }

    pub fn new_with_config(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
    ) -> Self {
        Self::new_with_configs(
            bus,
            background_config,
            Arc::new(PermissionConfig::default()),
            30,
        )
    }

    pub fn new_with_configs(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
        config: Arc<PermissionConfig>,
        tool_timeout_secs: u64,
    ) -> Self {
        Self::new_with_runtime(
            bus,
            background_config,
            config,
            Arc::new(DenyAllApprovalProvider::new(
                "the current ExecuteCommandTool has no approval provider configured",
            )),
            tool_timeout_secs,
        )
    }

    pub fn new_with_runtime(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
        config: Arc<PermissionConfig>,
        approval: Arc<dyn ApprovalProvider>,
        tool_timeout_secs: u64,
    ) -> Self {
        let profile = PermissionProfile::from_config(&config)
            .unwrap_or_else(|error| panic!("invalid PermissionConfig: {error}"));
        Self::new_with_permissions(
            bus,
            background_config,
            Arc::new(PermissionBroker::new(Arc::new(profile), approval)),
            tool_timeout_secs,
        )
    }

    pub fn new_with_permissions(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
        permissions: Arc<PermissionBroker>,
        tool_timeout_secs: u64,
    ) -> Self {
        Self::new_with_permissions_and_scheduler(
            bus,
            background_config,
            permissions,
            tool_timeout_secs,
            None,
        )
    }

    pub fn new_with_permissions_and_scheduler(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
        permissions: Arc<PermissionBroker>,
        tool_timeout_secs: u64,
        background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
    ) -> Self {
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::native_default()
                .expect("Failed to initialize the default Secret Store metadata catalog"),
        );
        Self::new_with_permissions_scheduler_and_secret_store(
            bus,
            background_config,
            permissions,
            tool_timeout_secs,
            background_scheduler,
            secret_store,
        )
    }

    pub fn new_with_permissions_scheduler_and_secret_store(
        bus: Arc<crate::event::InMemoryEventBus>,
        background_config: Arc<BackgroundTaskConfig>,
        permissions: Arc<PermissionBroker>,
        tool_timeout_secs: u64,
        background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
        secret_store: Arc<crate::secret_store::SecretStore>,
    ) -> Self {
        let max_sync_wait_ms = tool_timeout_secs
            .saturating_mul(1000)
            .saturating_sub(250)
            .max(100);
        Self {
            bus,
            background_config,
            background_scheduler,
            permissions,
            secret_store,
            sandbox: NativeSandbox::for_current_platform(),
            max_sync_wait: tokio::time::Duration::from_millis(max_sync_wait_ms),
        }
    }

    pub(in crate::tool) fn validate_secret_aliases(
        &self,
        names: &[String],
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let validated = validate_secret_env_names(names)?;
        if validated.is_empty() {
            return Ok(());
        }
        if CURRENT_EDGE_REMOTE_SECRETS_DELEGATED
            .try_with(|delegated| *delegated)
            .unwrap_or(false)
        {
            return Ok(());
        }
        if let Ok(missing) = CURRENT_EDGE_MATERIALIZED_SECRETS.try_with(|secrets| {
            validated
                .iter()
                .find(|name| !secrets.contains_key(name.as_str()))
                .cloned()
        }) {
            if let Some(name) = missing {
                return Err(format!(
                    "secret_env '{}' was not materialized by the Runtime Secret Store for this Edge command",
                    name
                )
                .into());
            }
            return Ok(());
        }
        for name in validated {
            if !self.secret_store.contains_alias(&name)? {
                return Err(format!(
                    "secret_env '{}' does not exist in the Secret Store or Runtime bootstrap environment",
                    name
                )
                .into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SandboxPermissionMode {
    #[default]
    UseDefault,
    RequireEscalated,
}

#[derive(Debug, Deserialize, Default)]
pub(in crate::tool) struct RequestedExecPermissions {
    #[serde(default)]
    pub(in crate::tool) network: bool,
    #[serde(default)]
    pub(in crate::tool) read_paths: Vec<String>,
    #[serde(default)]
    pub(in crate::tool) write_paths: Vec<String>,
    #[serde(default)]
    pub(in crate::tool) secret_env: Vec<String>,
}

pub(in crate::tool) fn requested_capability_delta(
    requested: &RequestedExecPermissions,
    profile: &PermissionProfile,
    base_policy: &SandboxPolicy,
) -> Result<CapabilityDelta, Box<dyn std::error::Error + Send + Sync>> {
    let canonical_base_reads = canonicalize_permission_roots(&base_policy.read_roots)?;
    let canonical_base_writes = canonicalize_permission_roots(&base_policy.write_roots)?;
    let mut delta = CapabilityDelta {
        network: requested.network && base_policy.network == NetworkPolicy::Deny,
        secret_env: validate_secret_env_names(&requested.secret_env)?,
        ..CapabilityDelta::default()
    };

    for input in &requested.write_paths {
        let root = profile.canonical_permission_root(input)?;
        if !path_is_covered_by(&root, &canonical_base_writes) {
            push_unique_permission_root(&mut delta.write_roots, root);
        }
    }

    for input in &requested.read_paths {
        let root = profile.canonical_permission_root(input)?;
        if path_is_covered_by(&root, &canonical_base_reads)
            || path_is_covered_by(&root, &delta.write_roots)
        {
            continue;
        }
        push_unique_permission_root(&mut delta.read_roots, root);
    }

    Ok(delta)
}

pub(crate) fn validate_secret_env_names(
    names: &[String],
) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
    let mut validated = Vec::new();
    for name in names {
        let normalized = name.trim();
        if normalized.is_empty()
            || !normalized
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '_')
        {
            return Err(
                format!("secret_env contains invalid environment-variable name '{name}'").into(),
            );
        }
        if !validated.iter().any(|existing| existing == normalized) {
            validated.push(normalized.to_string());
        }
    }
    Ok(validated)
}

pub(crate) fn exec_requested_secret_env(
    arguments: &str,
) -> Result<Vec<String>, Box<dyn std::error::Error + Send + Sync>> {
    let args: ExecuteCommandArgs = serde_json::from_str(arguments)?;
    validate_secret_env_names(&args.requested_permissions.secret_env)
}

/// Bind a remote secret request to the same parsed action used by the
/// executing Tool. It does not resolve secrets or inspect the remote host.
pub(crate) fn edge_exec_secret_requirement(
    arguments: &str,
    default_cwd: &Path,
) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
    let args: ExecuteCommandArgs = serde_json::from_str(arguments)?;
    let secret_env = validate_secret_env_names(&args.requested_permissions.secret_env)?;
    if secret_env.is_empty() {
        return Ok(None);
    }
    if args.sandbox_permissions != SandboxPermissionMode::RequireEscalated {
        return Err("secret_env requires sandbox_permissions=require_escalated".into());
    }
    if args.background && args.wait_ms.is_some() {
        return Err("exec.background=true cannot be combined with wait_ms".into());
    }
    let justification = args
        .justification
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .ok_or("require_escalated requires a non-empty justification")?;
    let managed = prepare_managed_shell_command(&args.command, args.background)?;
    let cwd = args
        .cwd
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| default_cwd.to_path_buf());
    Ok(Some(ApprovalRequirement {
        action: ApprovalAction::Shell {
            command: managed.command,
            cwd,
        },
        requested: CapabilityDelta {
            network: args.requested_permissions.network,
            read_roots: args
                .requested_permissions
                .read_paths
                .into_iter()
                .map(PathBuf::from)
                .collect(),
            write_roots: args
                .requested_permissions
                .write_paths
                .into_iter()
                .map(PathBuf::from)
                .collect(),
            secret_env,
        },
        justification: justification.to_string(),
        requested_scope: args.approval_scope,
    }))
}

pub(in crate::tool) fn canonicalize_permission_roots(
    roots: &[PathBuf],
) -> Result<Vec<PathBuf>, Box<dyn std::error::Error + Send + Sync>> {
    roots
        .iter()
        .map(|root| {
            std::fs::canonicalize(root).map_err(|error| {
                format!(
                    "Failed to resolve current sandbox permission directory '{}': {error}",
                    root.display()
                )
                .into()
            })
        })
        .collect()
}

pub(in crate::tool) fn path_is_covered_by(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}

pub(in crate::tool) fn push_unique_permission_root(roots: &mut Vec<PathBuf>, root: PathBuf) {
    if !roots.iter().any(|existing| existing == &root) {
        roots.push(root);
    }
}

pub(in crate::tool) fn apply_capability_delta(policy: &mut SandboxPolicy, delta: &CapabilityDelta) {
    if delta.network {
        policy.network = NetworkPolicy::Allow;
    }
    for root in &delta.read_roots {
        policy.add_read_root(root.clone());
    }
    for root in &delta.write_roots {
        policy.add_write_root(root.clone());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::tool) struct ShellAsyncOperator {
    pub(in crate::tool) byte_start: usize,
    pub(in crate::tool) nesting_depth: usize,
}

#[derive(Debug, Default)]
pub(in crate::tool) struct ShellSyntaxAnalysis {
    pub(in crate::tool) async_operators: Vec<ShellAsyncOperator>,
    pub(in crate::tool) incompatible_ampersand_redirect: Option<usize>,
    pub(in crate::tool) depends_on_shell_job_control: bool,
    pub(in crate::tool) error_nodes: usize,
    pub(in crate::tool) heredoc_async_operator: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::tool) struct ManagedShellCommand {
    pub(in crate::tool) command: String,
    pub(in crate::tool) background: bool,
    pub(in crate::tool) background_source: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ManagedExecBackgroundRequest {
    pub background_source: String,
}

pub(in crate::tool) fn inspect_shell_syntax(
    node: tree_sitter::Node<'_>,
    source: &[u8],
    command_depth: usize,
    analysis: &mut ShellSyntaxAnalysis,
) {
    let kind = node.kind();
    if kind == "ERROR" {
        analysis.error_nodes += 1;
    }
    let nested_depth = command_depth
        + usize::from(matches!(
            kind,
            "command_substitution" | "process_substitution" | "subshell" | "compound_statement"
        ));
    if kind == "&"
        && node
            .parent()
            .is_some_and(|parent| parent.kind() != "binary_expression")
    {
        if node.parent().is_some_and(|parent| {
            parent.kind() == "ERROR"
                && parent.child_count() == 1
                && parent
                    .parent()
                    .is_some_and(|grandparent| grandparent.kind() == "heredoc_redirect")
        }) {
            // tree-sitter-bash 0.25 represents the valid `command <<EOF &`
            // terminator as a one-token ERROR inside heredoc_redirect. This
            // is the grammar's only known error shape we accept, and only the
            // complete-program check below may normalize it.
            analysis.heredoc_async_operator = Some(node.start_byte());
        }
        analysis.async_operators.push(ShellAsyncOperator {
            byte_start: node.start_byte(),
            nesting_depth: command_depth,
        });
    } else if matches!(kind, "&>" | "&>>") {
        // The Runtime executes `/bin/sh`, where these Bash redirections are
        // parsed as an asynchronous list on systems such as Debian/dash.
        analysis.incompatible_ampersand_redirect = Some(node.start_byte());
    } else if kind == "special_variable_name"
        && node
            .utf8_text(source)
            .is_ok_and(|text| text.trim_start_matches('$') == "!")
    {
        analysis.depends_on_shell_job_control = true;
    } else if kind == "command_name" {
        let command = node.utf8_text(source).unwrap_or_default();
        if matches!(command, "wait" | "jobs" | "fg" | "bg" | "disown" | "trap") {
            analysis.depends_on_shell_job_control = true;
        }
    }

    let mut cursor = node.walk();
    if cursor.goto_first_child() {
        loop {
            inspect_shell_syntax(cursor.node(), source, nested_depth, analysis);
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
}

pub(in crate::tool) fn top_level_async_is_complete_program(
    root: tree_sitter::Node<'_>,
    operator: &ShellAsyncOperator,
    analysis: &ShellSyntaxAnalysis,
) -> bool {
    if operator.nesting_depth != 0 {
        return false;
    }
    let mut statement_count = 0usize;
    let mut found_operator = false;
    let mut cursor = root.walk();
    if cursor.goto_first_child() {
        loop {
            let child = cursor.node();
            if child.kind() == "&" && child.start_byte() == operator.byte_start {
                found_operator = true;
            } else if child.kind() != "comment" {
                if found_operator {
                    return false;
                }
                if child.is_named() {
                    statement_count += 1;
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
    if found_operator && statement_count == 1 {
        return true;
    }
    if analysis.heredoc_async_operator != Some(operator.byte_start) || analysis.error_nodes != 1 {
        return false;
    }
    // The grammar nests the valid heredoc terminator beneath the sole
    // redirected_statement rather than exposing it as a direct program child.
    // Requiring that exact one-statement/one-error shape keeps this exception
    // narrower than a source-level heuristic.
    let mut named_statements = 0usize;
    let mut cursor = root.walk();
    if cursor.goto_first_child() {
        loop {
            let child = cursor.node();
            if child.is_named() && child.kind() != "comment" {
                named_statements += 1;
                if child.kind() != "redirected_statement" {
                    return false;
                }
            } else if child.kind() != "comment" {
                return false;
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
    named_statements == 1
}

pub(in crate::tool) fn prepare_managed_shell_command(
    command: &str,
    explicitly_backgrounded: bool,
) -> Result<ManagedShellCommand, Box<dyn std::error::Error + Send + Sync>> {
    if command.trim().is_empty() {
        return Err("exec.command must not be empty".into());
    }
    let mut parser = tree_sitter::Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .map_err(|error| format!("failed to initialize the Shell syntax parser: {error}"))?;
    let tree = parser
        .parse(command, None)
        .ok_or("Shell syntax parser did not produce a syntax tree")?;
    let root = tree.root_node();
    let mut analysis = ShellSyntaxAnalysis::default();
    inspect_shell_syntax(root, command.as_bytes(), 0, &mut analysis);
    if analysis.incompatible_ampersand_redirect.is_some() {
        return Err("exec cannot safely run Bash-only '&>' or '&>>' through the portable /bin/sh boundary. Use portable redirections such as '>file 2>&1'.".into());
    }
    let supported_heredoc_async_error = analysis.error_nodes == 1
        && analysis.heredoc_async_operator.is_some()
        && analysis
            .async_operators
            .first()
            .is_some_and(|operator| top_level_async_is_complete_program(root, operator, &analysis));
    if root.has_error() && command.contains('&') && !supported_heredoc_async_error {
        return Err("exec found ambiguous Shell syntax containing '&' and will not guess whether it is job control. Use a valid portable /bin/sh command and background=true for managed background execution.".into());
    }
    match analysis.async_operators.as_slice() {
        [] => Ok(ManagedShellCommand {
            command: command.to_string(),
            background: explicitly_backgrounded,
            background_source: explicitly_backgrounded.then_some("explicit_parameter"),
        }),
        [operator]
            if !analysis.depends_on_shell_job_control
                && top_level_async_is_complete_program(root, operator, &analysis) =>
        {
            let mut normalized = command.to_string();
            normalized.remove(operator.byte_start);
            Ok(ManagedShellCommand {
                command: normalized,
                background: true,
                background_source: Some(if explicitly_backgrounded {
                    "explicit_parameter"
                } else {
                    "normalized_shell_async"
                }),
            })
        }
        _ => Err(
            "exec cannot safely normalize this Shell job-control program. Split it into exec(background=true) for the one background command, then perform readiness checks or dependent commands separately. Constructs with sibling commands, nested or multiple '&', $!, wait/jobs/fg/bg/disown, or other Shell job-control dependencies are not rewritten."
                .into(),
        ),
    }
}

/// Pure Edge preflight used to reserve the central child ExecutionJob before
/// the local process crosses its spawn boundary. `None` means the command may
/// still be automatically handed off after `wait_ms`, but was not explicitly
/// requested as background work before spawn.
pub(crate) fn managed_exec_background_request(
    arguments: &str,
) -> Result<Option<ManagedExecBackgroundRequest>, Box<dyn std::error::Error + Send + Sync>> {
    let args: ExecuteCommandArgs = serde_json::from_str(arguments)?;
    if args.background && args.wait_ms.is_some() {
        return Err("exec.background=true cannot be combined with wait_ms; remove wait_ms because explicit managed background execution returns immediately after spawn".into());
    }
    let command = prepare_managed_shell_command(&args.command, args.background)?;
    Ok(command
        .background_source
        .map(|source| ManagedExecBackgroundRequest {
            background_source: source.to_string(),
        }))
}

pub(in crate::tool) fn terminate_residual_process_group(
    pgid: i32,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    if crate::execution::local_process_tree_exists(pgid)? {
        terminate_process_tree(pgid).map_err(Into::into)
    } else {
        Ok(false)
    }
}

/// Terminates the operating-system process-tree owner used by one managed exec.
///
/// Unix stores a real process-group ID. Windows stores the PID of the Morphz
/// sandbox runner: closing that client process also closes its Morphz command-
/// runner transport, whose Job Object then terminates every sandbox descendant.
#[cfg(unix)]
pub(crate) fn terminate_process_tree(process_group_id: i32) -> Result<bool, String> {
    if process_group_id <= 1 {
        return Err(format!(
            "refusing to terminate invalid process group {process_group_id}"
        ));
    }
    match nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(process_group_id),
        nix::sys::signal::Signal::SIGKILL,
    ) {
        Ok(()) => Ok(true),
        Err(nix::errno::Errno::ESRCH) => Ok(false),
        Err(nix::errno::Errno::EPERM)
            if cfg!(target_os = "macos")
                && exited_group_is_proven_after_denial(
                    || crate::execution::local_process_tree_exists(process_group_id),
                    std::thread::sleep,
                ) =>
        {
            Ok(false)
        }
        Err(error) => Err(format!(
            "failed to terminate managed process group {process_group_id}: {error}"
        )),
    }
}

/// Darwin can return EPERM while the last exited descendant's group is being
/// retired, then ESRCH a few milliseconds later. Never turn EPERM itself into
/// absence, retry the signal, or assume a timed-out probe means success. The
/// bounded grace is only for an already-denied cleanup; an extant/inaccessible
/// group still returns the original error. No steady-state polling is added.
#[cfg(unix)]
pub(in crate::tool) fn exited_group_is_proven_after_denial(
    mut exists: impl FnMut() -> Result<bool, String>,
    mut grace: impl FnMut(std::time::Duration),
) -> bool {
    for check in 0..3 {
        match exists() {
            Ok(false) => return true,
            Ok(true) => {}
            Err(_) => return false,
        }
        if check < 2 {
            grace(std::time::Duration::from_millis(5));
        }
    }
    false
}

#[cfg(windows)]
pub(crate) fn terminate_process_tree(process_id: i32) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    let process_id = u32::try_from(process_id)
        .map_err(|_| format!("managed Windows process ID {process_id} is invalid"))?;
    let handle = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, process_id) };
    if handle == 0 {
        let error = unsafe { GetLastError() };
        return if error == ERROR_INVALID_PARAMETER {
            Ok(false)
        } else {
            Err(format!(
                "failed to open managed Windows process {process_id} for termination: OS error {error}"
            ))
        };
    }
    // Windows retains an exited process while another owner still holds a
    // handle. TerminateProcess then returns ACCESS_DENIED, even though there
    // is nothing left to cancel. Check the process handle, not just its PID.
    if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
        unsafe { CloseHandle(handle) };
        return Ok(false);
    }
    let terminated = unsafe { TerminateProcess(handle, 1) };
    let error = (terminated == 0).then(|| unsafe { GetLastError() });
    // The process can exit between the readiness check and termination.
    let already_exited =
        error.is_some() && unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0;
    unsafe {
        CloseHandle(handle);
    }
    if already_exited {
        Ok(false)
    } else if let Some(error) = error {
        Err(format!(
            "failed to terminate managed Windows process tree {process_id}: OS error {error}"
        ))
    } else {
        Ok(true)
    }
}

/// Fail-closed lifetime guard for one foreground managed process tree.
///
/// A physical Tool future can be cancelled by an Objective fence, an Edge
/// command cancellation or Runtime shutdown. Dropping `tokio::process::Child`
/// alone is not a sufficient process-tree boundary: descendants may keep
/// running after the shell exits. Keeping this guard in the same future makes
/// cancellation terminate the whole descendant tree even when normal async
/// cleanup code is never polled again.
pub(in crate::tool) struct ManagedProcessTreeGuard {
    pub(in crate::tool) pgid: i32,
    pub(in crate::tool) armed: bool,
    pub(in crate::tool) task_id: Option<String>,
    #[cfg(windows)]
    pub(in crate::tool) job: Option<codex_utils_pty::JobObject>,
}

impl ManagedProcessTreeGuard {
    pub(in crate::tool) fn new(
        pgid: i32,
        #[cfg(windows)] job: Option<codex_utils_pty::JobObject>,
    ) -> Self {
        Self {
            pgid,
            armed: true,
            task_id: None,
            #[cfg(windows)]
            job,
        }
    }

    pub(in crate::tool) fn track_task(&mut self, task_id: &str) {
        self.task_id = Some(task_id.to_string());
    }

    pub(in crate::tool) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ManagedProcessTreeGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        #[cfg(windows)]
        if let Some(job) = self.job.as_ref() {
            let _ = job.terminate();
        }
        let _ = terminate_process_tree(self.pgid);
        if let Some(task_id) = self.task_id.as_deref() {
            get_tasks_map().remove(task_id);
        }
    }
}

/// Establish the physical boundary shared by every non-interactive `exec`.
///
/// Piping stdout/stderr is not enough to make a child non-interactive. Programs
/// such as OpenSSH may bypass stdin and open the process's controlling
/// `/dev/tty` directly for host-key or password prompts. A detached session
/// makes that open fail immediately, while null stdin gives ordinary prompt
/// readers EOF. On Unix, `setsid` also creates the process group owned by the
/// guard. On Windows, CREATE_NEW_PROCESS_GROUP identifies the trusted runner;
/// closing its Codex transport terminates the runner-owned Job Object tree.
pub(in crate::tool) fn configure_noninteractive_process(
    command: &mut tokio::process::Command,
    trusted_startup_stdin: bool,
) {
    if trusted_startup_stdin {
        command.stdin(std::process::Stdio::piped());
    } else {
        command.stdin(std::process::Stdio::null());
    }
    command.env("SSH_ASKPASS_REQUIRE", "never");
    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            if nix::libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    #[cfg(windows)]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ExecuteCommandArgs {
    pub(in crate::tool) command: String,
    pub(in crate::tool) cwd: Option<String>,
    pub(in crate::tool) wait_ms: Option<u64>,
    // The orchestrator applies this to the model's view, never to the process
    // pipes, durable receipt, or log archive.
    #[serde(rename = "max_output_tokens")]
    _max_output_tokens: Option<std::num::NonZeroUsize>,
    #[serde(default)]
    pub(in crate::tool) background: bool,
    #[serde(default)]
    pub(in crate::tool) keep_running: bool,
    #[serde(default)]
    pub(in crate::tool) sandbox_permissions: SandboxPermissionMode,
    #[serde(default)]
    pub(in crate::tool) requested_permissions: RequestedExecPermissions,
    pub(in crate::tool) justification: Option<String>,
    #[serde(default)]
    pub(in crate::tool) approval_scope: ApprovalScope,
}

pub(in crate::tool) fn boundary_remediation(
    permission_request_available: bool,
    network_enabled: bool,
) -> String {
    if !permission_request_available {
        return "The current Permission Profile does not allow requesting additional capabilities; do not retry.".to_string();
    }
    let network = if network_enabled {
        "Network access is enabled; do not misclassify ordinary network-service errors as sandbox denials."
    } else {
        "Network access is disabled."
    };
    format!(
        "{network} Retry the same necessary command once with sandbox_permissions=require_escalated only when stderr or other evidence clearly shows that the failure was caused by missing network access, an out-of-boundary directory, or a secret environment variable. List only the minimum capabilities in requested_permissions and provide a justification. protected_paths and approval denials cannot be overridden."
    )
}

#[async_trait::async_trait]
impl Tool for ExecuteCommandTool {
    fn name(&self) -> &str {
        "exec"
    }

    fn definition(&self) -> ToolDefinition {
        let params_json = serde_json::json!({
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "Shell command (no '&'; secrets via requested_permissions.secret_env)"
                },
                "cwd": {
                    "type": "string",
                    "description": "Default workspace_root"
                },
                "wait_ms": {
                    "type": "integer",
                    "description": "Sync cap ms (default 10000)"
                },
                "max_output_tokens": {
                    "type": "integer", "minimum": 1,
                    "description": "Optional estimated foreground output budget. Shows head and tail. Read artifact_path for the full log."
                },
                "background": {
                    "type": "boolean",
                    "description": "Start background task immediately (omit wait_ms)"
                },
                "keep_running": {
                    "type": "boolean",
                    "description": "True only for persistent servers/watchers"
                },
                "sandbox_permissions": {
                    "type": "string",
                    "enum": ["use_default", "require_escalated"],
                    "description": "Default use_default; require_escalated only after boundary error"
                },
                "requested_permissions": {
                    "type": "object",
                    "description": "Minimal grants for require_escalated",
                    "properties": {
                        "network": { "type": "boolean" },
                        "read_paths": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Extra relative paths"
                        },
                        "write_paths": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Extra relative paths"
                        },
                        "secret_env": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Secret alias names only"
                        }
                    },
                    "additionalProperties": false
                },
                "justification": {
                    "type": "string",
                    "description": "Required for require_escalated"
                },
                "approval_scope": {
                    "type": "string",
                    "enum": ["once", "thread", "objective", "session"],
                    "default": "thread"
                }
            },
            "required": ["command"]
        });

        ToolDefinition {
            name: "exec".to_string(),
            description: "Run a Shell command in the OS sandbox (prefer read/search/edit/write for files; use resolve_target+target for managed_ssh instead of ssh/scp). Use require_escalated only for needed network/path/secret grants. Use background=true (never shell '&') for long tasks and verify completion separately.".to_string(),
            parameters: params_json,
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: ExecuteCommandArgs = serde_json::from_str(arguments)?;
        if args.background && args.wait_ms.is_some() {
            return Err("exec.background=true cannot be combined with wait_ms; remove wait_ms because explicit managed background execution returns immediately after spawn".into());
        }
        self.validate_secret_aliases(&args.requested_permissions.secret_env)?;
        let managed_command = prepare_managed_shell_command(&args.command, args.background)?;
        let command = managed_command.command.as_str();
        let profile = self.permissions.profile();
        if profile.enforce_protected_paths {
            let cwd_input = args.cwd.as_deref().unwrap_or(".");
            let resolved_cwd = profile.resolve_candidate(cwd_input)?;
            if resolved_cwd.protected {
                return Err(format!(
                    "exec.cwd '{}' matches a protected_paths rule that cannot be overridden",
                    cwd_input
                )
                .into());
            }
        }
        if profile.sandbox_mode != SandboxMode::WorkspaceWrite {
            return Ok(None);
        }
        let cwd_input = args.cwd.as_deref().unwrap_or(".");
        let resolved_cwd = profile.resolve_candidate(cwd_input)?;
        if resolved_cwd.protected {
            return Err(format!(
                "exec.cwd '{}' matches a protected_paths rule that cannot be overridden",
                cwd_input
            )
            .into());
        }
        if !resolved_cwd.candidate.is_dir() {
            return Err(format!("exec.cwd '{}' is not an existing directory", cwd_input).into());
        }
        let exec_cwd = std::fs::canonicalize(&resolved_cwd.candidate)?;
        let policy = SandboxPolicy {
            read_roots: profile.read_roots.clone(),
            write_roots: profile.write_roots.clone(),
            denied_read_paths: Vec::new(),
            denied_write_paths: Vec::new(),
            denied_read_patterns: Vec::new(),
            denied_write_patterns: Vec::new(),
            network: if profile.network {
                NetworkPolicy::Allow
            } else {
                NetworkPolicy::Deny
            },
            fail_closed: true,
        };
        let mut requested =
            requested_capability_delta(&args.requested_permissions, profile.as_ref(), &policy)?;
        let canonical_reads = canonicalize_permission_roots(&policy.read_roots)?;
        let canonical_writes = canonicalize_permission_roots(&policy.write_roots)?;
        if !path_is_covered_by(&exec_cwd, &canonical_reads)
            && !path_is_covered_by(&exec_cwd, &canonical_writes)
            && !path_is_covered_by(&exec_cwd, &requested.read_roots)
            && !path_is_covered_by(&exec_cwd, &requested.write_roots)
        {
            push_unique_permission_root(&mut requested.read_roots, exec_cwd.clone());
        }
        match args.sandbox_permissions {
            SandboxPermissionMode::UseDefault if !requested.is_empty() => Err(
                "requested_permissions can be used only with sandbox_permissions=require_escalated"
                    .into(),
            ),
            SandboxPermissionMode::RequireEscalated if !requested.is_empty() => {
                let justification = args
                    .justification
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or("require_escalated requires a non-empty justification")?;
                let mut requirement = self.permissions.approval_requirement_for_delta(
                    ApprovalAction::Shell {
                        command: command.to_string(),
                        cwd: exec_cwd,
                    },
                    requested,
                    justification.to_string(),
                )?;
                if let Some(requirement) = requirement.as_mut() {
                    requirement.requested_scope = args.approval_scope;
                }
                Ok(requirement)
            }
            SandboxPermissionMode::RequireEscalated | SandboxPermissionMode::UseDefault => Ok(None),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        // `exec` is also wrapped by the orchestrator's whole-tool timeout. Permission review,
        // sandbox preparation and process spawning consume part of that same budget, so the
        // synchronous child wait must be measured from tool entry rather than process start.
        // Otherwise an approval delay can let the outer timeout cancel this future while the
        // child is still in `Starting`, before its background watcher has been installed.
        let sync_budget_started_at = tokio::time::Instant::now();
        let args: ExecuteCommandArgs = serde_json::from_str(arguments)?;
        if args.background && args.wait_ms.is_some() {
            return Err("exec.background=true cannot be combined with wait_ms; remove wait_ms because explicit managed background execution returns immediately after spawn".into());
        }
        self.validate_secret_aliases(&args.requested_permissions.secret_env)?;
        let managed_command = prepare_managed_shell_command(&args.command, args.background)?;
        let cmd_trimmed = managed_command.command.as_str();

        let mut request_context = approval_context();
        let mut session_id = request_context.session_id.clone();
        if session_id.is_empty() {
            if let Ok(fallback_id) = CURRENT_SESSION_ID.try_with(|id| id.clone()) {
                session_id = fallback_id;
            }
        }
        if session_id.is_empty() {
            session_id = "default_session".to_string();
        }
        let context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .unwrap_or_else(|_| session_id.clone());
        let attempt_id = CURRENT_ATTEMPT_ID
            .try_with(Clone::clone)
            .unwrap_or_else(|_| "unknown-attempt".to_string());
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        let initiating_principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        let execution_job_context = CURRENT_EXECUTION_JOB.try_with(Clone::clone).ok().flatten();
        request_context.session_id = session_id.clone();
        request_context.context_id = context_id.clone();
        request_context.attempt_id = attempt_id.clone();

        use std::process::Stdio;
        let cwd_input = args.cwd.as_deref().unwrap_or(".");
        let profile = self.permissions.profile();
        let permission_request_available = profile.permission_request_available();
        let resolved_cwd = profile.resolve_candidate(cwd_input)?;
        if resolved_cwd.protected {
            return Err(format!(
                "exec.cwd '{}' matches a protected_paths rule that cannot be overridden",
                cwd_input
            )
            .into());
        }
        let exec_cwd = resolved_cwd.candidate;
        if !exec_cwd.is_dir() {
            return Err(format!("exec.cwd '{}' is not an existing directory", cwd_input).into());
        }
        let exec_cwd = std::fs::canonicalize(&exec_cwd)?;
        let runtime_managed_ssh = CURRENT_RUNTIME_MANAGED_SSH
            .try_with(|enabled| *enabled)
            .unwrap_or(false);
        if !runtime_managed_ssh {
            // Keep this check at the physical exec boundary as well as in the
            // orchestrator preflight. ExecuteCommandTool is also used by tests
            // and embedding callers that do not necessarily pass through that
            // preflight. The transport policy must hold at every entry point.
            crate::execution_target::reject_unmanaged_ssh_invocation(
                crate::execution_target::DEFAULT_EXECUTION_TARGET_ID,
                "exec",
                arguments,
            )?;
        }
        let (prepared, effective_network, approved_secret_env) = if runtime_managed_ssh {
            if !crate::execution_target::is_prepared_managed_ssh_exec_command(cmd_trimmed)
                || !args.requested_permissions.network
                || !args.requested_permissions.write_paths.is_empty()
                || args.sandbox_permissions != SandboxPermissionMode::RequireEscalated
            {
                return Err(
                    "Runtime Managed SSH authority allows only internally generated ssh commands and fixed network/Target-bound credential capabilities"
                        .into(),
                );
            }
            (
                self.sandbox.prepare_unconfined_shell(cmd_trimmed),
                true,
                validate_secret_env_names(&args.requested_permissions.secret_env)?,
            )
        } else if profile.sandbox_mode == SandboxMode::WorkspaceWrite {
            let mut policy = SandboxPolicy {
                read_roots: profile.read_roots.clone(),
                write_roots: profile.write_roots.clone(),
                denied_read_paths: Vec::new(),
                denied_write_paths: Vec::new(),
                denied_read_patterns: Vec::new(),
                denied_write_patterns: Vec::new(),
                network: if profile.network {
                    NetworkPolicy::Allow
                } else {
                    NetworkPolicy::Deny
                },
                fail_closed: true,
            };
            policy.network = if profile.network {
                NetworkPolicy::Allow
            } else {
                NetworkPolicy::Deny
            };

            let mut requested =
                requested_capability_delta(&args.requested_permissions, profile.as_ref(), &policy)?;
            let canonical_reads = canonicalize_permission_roots(&policy.read_roots)?;
            let canonical_writes = canonicalize_permission_roots(&policy.write_roots)?;
            if !path_is_covered_by(&exec_cwd, &canonical_reads)
                && !path_is_covered_by(&exec_cwd, &canonical_writes)
                && !path_is_covered_by(&exec_cwd, &requested.read_roots)
                && !path_is_covered_by(&exec_cwd, &requested.write_roots)
            {
                push_unique_permission_root(&mut requested.read_roots, exec_cwd.clone());
            }
            match args.sandbox_permissions {
                SandboxPermissionMode::UseDefault if !requested.is_empty() => {
                    return Err("requested_permissions can be used only with sandbox_permissions=require_escalated".into());
                }
                SandboxPermissionMode::RequireEscalated if !requested.is_empty() => {
                    let justification = args
                        .justification
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .ok_or("require_escalated requires a non-empty justification")?;
                    self.permissions
                        .authorize_delta(
                            ApprovalAction::Shell {
                                command: cmd_trimmed.to_string(),
                                cwd: exec_cwd.clone(),
                            },
                            requested.clone(),
                            justification.to_string(),
                            request_context,
                        )
                        .await?;
                    apply_capability_delta(&mut policy, &requested);
                }
                SandboxPermissionMode::RequireEscalated | SandboxPermissionMode::UseDefault => {}
            }
            for path in profile.sandbox_protected_paths(&policy.read_roots) {
                policy.deny_path(path);
            }
            for pattern in profile.sandbox_protected_patterns(&policy.read_roots) {
                policy.deny_pattern(pattern);
            }
            let effective_network = policy.network == NetworkPolicy::Allow;
            let prepared = self.sandbox.prepare_shell(&ShellRequest {
                command: cmd_trimmed.to_string(),
                cwd: exec_cwd.clone(),
                policy,
            })?;
            (prepared, effective_network, requested.secret_env)
        } else {
            (
                self.sandbox.prepare_unconfined_shell(cmd_trimmed),
                true,
                validate_secret_env_names(&args.requested_permissions.secret_env)?,
            )
        };
        tracing::info!(
            backend = prepared.report.backend.as_str(),
            status = ?prepared.report.status,
            network_enabled = effective_network,
            event_code = "tool.exec_boundary.prepared",
            "Prepared the operating-system execution boundary for exec"
        );
        let sandbox_backend = prepared.report.backend.as_str().to_string();
        let mut sandbox_status =
            if runtime_managed_ssh || profile.sandbox_mode == SandboxMode::DangerFullAccess {
                // This is an intentional permission-mode choice, not a broken or
                // missing native sandbox. Keeping it distinct prevents callers
                // from recommending sandbox repair or administrator privileges
                // for an ordinary command failure in Full Access mode.
                "disabled"
            } else {
                match prepared.report.status {
                    EnforcementStatus::Enforced => "enforced",
                    EnforcementStatus::Pending => "pending",
                    EnforcementStatus::Unavailable => "unavailable",
                }
            }
            .to_string();
        let startup_stdin = prepared.startup_stdin.clone();
        let startup_receipt = prepared.startup_receipt.clone();
        let mut cmd = prepared.into_tokio_command();
        // An unconfined command may run in a readable but non-writable project.
        // Keep the workspace-local temp boundary for confined commands only.
        let command_tmp = if profile.full_access() {
            std::env::temp_dir()
        } else {
            let path = profile.workspace_root.join(".morphz/tmp");
            std::fs::create_dir_all(&path).map_err(|error| {
                format!(
                    "failed to prepare sandbox temporary directory '{}': {error}",
                    path.display()
                )
            })?;
            path
        };
        cmd.current_dir(&exec_cwd)
            .env("TMPDIR", command_tmp)
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_noninteractive_process(&mut cmd, startup_stdin.is_some());
        if profile.shell_environment_policy == ShellEnvironmentPolicy::RemoveSensitive {
            for (key, _) in std::env::vars() {
                if is_sensitive_environment_name(&key) {
                    cmd.env_remove(key);
                }
            }
        }
        let effective_secret_env = approved_secret_env.clone();
        let objective_id = CURRENT_OBJECTIVE_ID.try_with(Clone::clone).ok().flatten();
        let target_id = execution_job_context
            .as_ref()
            .map(|job| job.target_id.clone());
        let secret_store = Arc::clone(&self.secret_store);
        let secret_context_id = context_id.clone();
        let secret_session_id = session_id.clone();
        let secrets_to_inject =
            executable_secret_aliases(runtime_managed_ssh, &approved_secret_env);
        let resolved_secret_env = if secrets_to_inject.is_empty() {
            Vec::new()
        } else if let Ok(materialized) = CURRENT_EDGE_MATERIALIZED_SECRETS.try_with(|secrets| {
            secrets_to_inject
                .iter()
                .map(|name| {
                    let value = secrets.get(name.as_str()).ok_or_else(|| {
                        format!(
                            "secret_env '{}' was not materialized by the Runtime Secret Store for this Edge command",
                            name
                        )
                    })?;
                    Ok((name.clone(), value.as_str().to_string()))
                })
                .collect::<Result<Vec<(String, String)>, String>>()
        }) {
            materialized?
        } else {
            tokio::task::spawn_blocking(move || -> Result<Vec<(String, String)>, String> {
                secrets_to_inject
                    .into_iter()
                    .map(|name| {
                        let value = secret_store
                            .resolve(
                                &name,
                                crate::secret_store::SecretUseContext {
                                    context_id: Some(&secret_context_id),
                                    session_id: Some(&secret_session_id),
                                    objective_id: objective_id.as_deref(),
                                    target_id: target_id.as_deref(),
                                },
                            )?
                            .ok_or_else(|| {
                                format!("secret_env '{}' does not exist in Runtime", name)
                            })?;
                        Ok((name, value))
                    })
                    .collect()
            })
            .await
            .map_err(|error| {
                format!("Secret Store blocking task terminated unexpectedly: {error}")
            })??
        };
        let mut injected_secret_values = Vec::with_capacity(resolved_secret_env.len());
        for (name, value) in resolved_secret_env {
            cmd.env(&name, &value);
            injected_secret_values.push(value);
        }

        let artifact_dir = std::path::PathBuf::from(&self.background_config.artifact_dir);
        std::fs::create_dir_all(&artifact_dir).map_err(|error| {
            format!(
                "failed to create exec raw-output archive directory '{}': {}",
                artifact_dir.display(),
                error
            )
        })?;

        if let (Some(scheduler), Some(parent)) =
            (&self.background_scheduler, execution_job_context.as_ref())
        {
            if scheduler.execution_jobs.is_some() {
                scheduler
                    .ensure_parent_accepts_background_child(parent)
                    .await?;
            }
        }

        let edge_background_task = CURRENT_EDGE_BACKGROUND_TASK
            .try_with(Clone::clone)
            .ok()
            .flatten();
        let durable_task_id = if let Some(edge) = edge_background_task.as_ref() {
            Some(edge.task_id.clone())
        } else {
            match (
                self.background_scheduler.as_ref(),
                execution_job_context.as_ref(),
            ) {
                (Some(scheduler), Some(parent)) if scheduler.execution_jobs.is_some() => {
                    Some(scheduler.durable_task_identity(parent)?.0)
                }
                _ => None,
            }
        };
        let explicit_background_source = managed_command.background_source.map(str::to_string);
        let reserved_background = if managed_command.background {
            match (
                self.background_scheduler.as_ref(),
                execution_job_context.as_ref(),
                durable_task_id.as_ref(),
            ) {
                (Some(scheduler), Some(parent), Some(task_id))
                    if scheduler.execution_jobs.is_some() =>
                {
                    let archive_path = artifact_dir.join(format!("{task_id}.log"));
                    Some((
                        Arc::clone(scheduler),
                        scheduler
                            .reserve_execution_job(
                                task_id,
                                parent,
                                serde_json::json!({
                                    "kind": "background_exec",
                                    "parent_job_id": parent.parent_job_id,
                                    "task_id": task_id,
                                    "command": cmd_trimmed,
                                    "started_at": serde_json::Value::Null,
                                    "artifact_path": archive_path,
                                    "keep_running": args.keep_running,
                                    "background_source": explicit_background_source,
                                    "effective_boundary": {
                                        "network_enabled": effective_network,
                                        "permission_request_available": permission_request_available,
                                        "secret_env": effective_secret_env,
                                        "sandbox_backend": sandbox_backend,
                                        "sandbox_status": sandbox_status,
                                    }
                                }),
                            )
                            .await?,
                    ))
                }
                // Edge Commands already have a durable central owner before
                // local spawn. Their background child handoff is transported
                // by the parent command receipt rather than a fabricated Job
                // in the Edge-local Runtime database.
                _ if CURRENT_TOOL_OUTPUT_SINK
                    .try_with(|sink| sink.is_some())
                    .unwrap_or(false) =>
                {
                    None
                }
                _ => {
                    return Err("exec.background=true requires a durable Runtime ExecutionJob owner before process spawn".into());
                }
            }
        } else {
            None
        };

        // On Edge, claim alone is not evidence that a process exists. Persist
        // the real spawn boundary before crossing it so preflight failures can
        // remain safely terminal without masquerading as side-effect loss.
        mark_physical_side_effect().await?;
        #[cfg(windows)]
        let outer_job = {
            let job = match codex_utils_pty::JobObject::create_without_breakaway() {
                Ok(job) => job,
                Err(error) => {
                    if let Some((scheduler, reserved)) = reserved_background {
                        scheduler
                            .fail_reserved_execution(
                                reserved,
                                format!(
                                    "Managed background process Job could not be created: {error}"
                                ),
                            )
                            .await?;
                    }
                    return Err(format!(
                        "failed to create the managed Windows process Job: {error}"
                    )
                    .into());
                }
            };
            job.prepare_suspended_spawn(&mut cmd);
            Some(job)
        };
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(error) => {
                if let Some((scheduler, reserved)) = reserved_background {
                    scheduler
                        .fail_reserved_execution(
                            reserved,
                            format!("Managed background process failed to spawn: {error}"),
                        )
                        .await?;
                }
                return Err(error.into());
            }
        };
        if let Some(receipt) = startup_receipt {
            let admitted = tokio::task::spawn_blocking(move || receipt.wait())
                .await
                .map_err(|error| format!("Linux sandbox admission task terminated: {error}"))
                .and_then(|result| result.map_err(|error| error.to_string()));
            if let Err(error) = admitted {
                let _ = child.kill().await;
                if let Some((scheduler, reserved)) = reserved_background {
                    scheduler
                        .fail_reserved_execution(reserved, error.to_string())
                        .await?;
                }
                return Err(error.into());
            }
            sandbox_status = "enforced".into();
        }
        let raw_pid = child.id().ok_or("Failed to obtain process ID")?;
        #[cfg(windows)]
        let outer_job = match outer_job {
            Some(job) => match job.assign_and_resume_process(raw_pid) {
                Ok(true) => Some(job),
                Ok(false) => None,
                Err(error) => {
                    let _ = child.kill().await;
                    if let Some((scheduler, reserved)) = reserved_background {
                        scheduler
                            .fail_reserved_execution(
                                reserved,
                                format!(
                                    "Managed background process could not enter its Windows Job: {error}"
                                ),
                            )
                            .await?;
                    }
                    return Err(format!(
                        "failed to assign the managed Windows process to its Job: {error}"
                    )
                    .into());
                }
            },
            None => None,
        };
        if let Some(payload) = startup_stdin {
            let mut stdin = child
                .stdin
                .take()
                .ok_or("trusted sandbox helper did not expose its startup request pipe")?;
            if let Err(error) = async {
                stdin.write_all(&payload).await?;
                stdin.shutdown().await
            }
            .await
            {
                let _ = child.kill().await;
                return Err(format!(
                    "failed to deliver the private sandbox startup request: {error}"
                )
                .into());
            }
        }
        let pid = i32::try_from(raw_pid).map_err(|_| {
            format!("spawned process ID {raw_pid} exceeds Morphz's durable process-owner range")
        })?;
        let mut process_tree_guard = ManagedProcessTreeGuard::new(
            pid,
            #[cfg(windows)]
            outer_job,
        );

        let task_id = durable_task_id.unwrap_or_else(|| {
            format!(
                "task_{}_{}",
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
                pid
            )
        });
        let archive_path = artifact_dir.join(format!("{}.log", task_id));
        process_tree_guard.track_task(&task_id);
        // Publish the live PGID immediately after spawn. Objective cancellation
        // can now always find this process even while archive/pipes/background
        // attachment are still being prepared.
        let tasks = get_tasks_map();
        let now = chrono::Utc::now();
        tasks.insert(
            task_id.clone(),
            BackgroundTask {
                id: task_id.clone(),
                cmd_str: cmd_trimmed.to_string(),
                pgid: pid,
                session_id: session_id.clone(),
                context_id: context_id.clone(),
                initiating_principal_id: initiating_principal_id.clone(),
                causal_route: causal_route.clone(),
                keep_running: args.keep_running,
                background_source: explicit_background_source.clone(),
                externally_managed_terminal: edge_background_task.is_some(),
                started_at: now,
                last_output_at: now,
                output_bytes: 0,
                output_tail: String::new(),
                wake_generation: 0,
                next_wakeup_at: None,
                status: BackgroundTaskStatus::Starting,
                effective_network,
                permission_request_available,
                secret_env: effective_secret_env.clone(),
                sandbox_backend: sandbox_backend.clone(),
                sandbox_status: sandbox_status.clone(),
                artifact_path: archive_path.to_string_lossy().to_string(),
                ended_at: None,
                exit_code: None,
            },
        );
        let mut durable_background_attached = false;
        if let Some((scheduler, reserved)) = reserved_background {
            if let Err(error) = scheduler
                .activate_reserved_execution(
                    reserved,
                    now,
                    pid,
                    Some(archive_path.to_string_lossy().into_owned()),
                )
                .await
            {
                if let Some(mut task) = tasks.get_mut(&task_id) {
                    task.status = BackgroundTaskStatus::KillRequested;
                }
                let _ = terminate_process_tree(pid);
                let _ = child.wait().await;
                tasks.remove(&task_id);
                return Err(error);
            }
            durable_background_attached = true;
        }
        if let (Some(scheduler), Some(parent)) =
            (&self.background_scheduler, execution_job_context.as_ref())
        {
            if scheduler.execution_jobs.is_some() {
                if let Err(error) = scheduler
                    .ensure_parent_accepts_background_child(parent)
                    .await
                {
                    if let Some(mut task) = tasks.get_mut(&task_id) {
                        task.status = BackgroundTaskStatus::KillRequested;
                    }
                    let _ = terminate_process_tree(pid);
                    let _ = child.wait().await;
                    tasks.remove(&task_id);
                    return Err(error);
                }
            }
        }
        let archive = match std::fs::File::create(&archive_path) {
            Ok(archive) => archive,
            Err(error) => {
                let _ = terminate_process_tree(pid);
                let _ = child.wait().await;
                tasks.remove(&task_id);
                return Err(format!(
                    "failed to create exec raw-output archive '{}': {}",
                    archive_path.display(),
                    error
                )
                .into());
            }
        };

        let stdout = child.stdout.take().ok_or("Failed to capture stdout pipe")?;
        let stderr = child.stderr.take().ok_or("Failed to capture stderr pipe")?;

        let bus_clone = Arc::clone(&self.bus);
        let session_id_clone = session_id.clone();
        let context_id_clone = context_id.clone();
        let task_id_clone = task_id.clone();

        // Shared buffer.
        let buffer = Arc::new(ExecutionBuffer {
            output: std::sync::Mutex::new(String::new()),
            archive: std::sync::Mutex::new(archive),
            event_pending: std::sync::Mutex::new(String::new()),
            archive_path: archive_path.to_string_lossy().to_string(),
            truncated: AtomicBool::new(false),
            event_flush_scheduled: AtomicBool::new(false),
            max_bytes: self.background_config.max_output_buffer_bytes,
            event_coalesce_ms: self.background_config.output_event_coalesce_ms,
            max_event_chars: self.background_config.max_output_event_chars,
            injected_secret_values,
            task_id: task_id_clone.clone(),
            bus: bus_clone,
            session_id: session_id_clone,
            context_id: context_id_clone,
            initiating_principal_id: initiating_principal_id.clone(),
            causal_route: causal_route.clone(),
        });

        // Shared event-publication flag. Output remains synchronous and unpublished for the first N
        // seconds; publication starts only after the process detaches.
        let publish_flag = Arc::new(AtomicBool::new(false));
        let output_sink = CURRENT_TOOL_OUTPUT_SINK
            .try_with(Clone::clone)
            .ok()
            .flatten();

        let buffer_out = Arc::clone(&buffer);
        let publish_out = Arc::clone(&publish_flag);
        let stdout_sink = output_sink.clone();
        let mut stdout_task = tokio::spawn(async move {
            monitor_pipe(
                stdout,
                buffer_out,
                publish_out,
                EdgeOutputStream::Stdout,
                stdout_sink,
            )
            .await;
        });

        let buffer_err = Arc::clone(&buffer);
        let publish_err = Arc::clone(&publish_flag);
        let mut stderr_task = tokio::spawn(async move {
            monitor_pipe(
                stderr,
                buffer_err,
                publish_err,
                EdgeOutputStream::Stderr,
                output_sink,
            )
            .await;
        });

        // Wait synchronously for the configured interval.
        let requested_wait = tokio::time::Duration::from_millis(args.wait_ms.unwrap_or(10_000));
        let remaining_sync_budget = self
            .max_sync_wait
            .saturating_sub(sync_budget_started_at.elapsed());
        let wait_duration = requested_wait.min(remaining_sync_budget);
        let wait_result = if managed_command.background {
            None
        } else {
            Some(tokio::time::timeout(wait_duration, child.wait()).await)
        };

        match wait_result {
            Some(Ok(exit_status_res)) => {
                // The command completed within the synchronous interval.
                tasks.remove(&task_id);
                process_tree_guard.disarm();
                // `/bin/sh -c 'command &'` can exit while descendants keep running. The lexical
                // guard above catches normal cases; this process-group check is the fail-closed
                // backstop for dynamically constructed shell commands.
                let residual_processes_terminated = terminate_residual_process_group(pid)?;
                // Process exit does not imply asynchronous pipe readers have drained their kernel
                // pipes. Wait for both readers before loading the preview so artifacts and returned
                // results include trailing output.
                let output_drained = drain_exec_output_monitors(
                    &mut stdout_task,
                    &mut stderr_task,
                    EXEC_OUTPUT_DRAIN_TIMEOUT,
                )
                .await;
                let code = exit_status_res
                    .map(|s| s.code().unwrap_or(-1))
                    .unwrap_or(-1);
                let output_str = buffer.get_all();
                let boundary_remediation = (code != 0)
                    .then(|| boundary_remediation(permission_request_available, effective_network));
                if residual_processes_terminated {
                    return Err(format!(
                        "exec detected child processes still alive after the shell process exited and terminated the remaining managed process tree. Self-backgrounding is prohibited; let the foreground command run past wait_ms so the Runtime can manage it.\n--- Captured output ---\n{output_str}"
                    )
                    .into());
                }
                if !output_drained {
                    return Err(format!(
                        "exec shell exited but inherited output pipes remained open. A detached descendant escaped the managed process tree; self-daemonizing commands are prohibited because their completion cannot be tracked safely. Run the service in the foreground and let wait_ms hand it off to the Runtime.\n--- Captured output ---\n{output_str}"
                    )
                    .into());
                }
                Ok(serde_json::json!({
                    "kind": "exec_result",
                    "execution": "completed",
                    "process_status": if code == 0 { "succeeded" } else { "failed" },
                    "exit_code": code,
                    "effective_boundary": {
                        "network_enabled": effective_network,
                        "permission_request_available": permission_request_available,
                        "secret_env": effective_secret_env,
                        "sandbox_backend": sandbox_backend,
                        "sandbox_status": sandbox_status,
                    },
                    "artifact_path": buffer.archive_path,
                    "output_empty": output_str.is_empty(),
                    "output": output_str,
                    "boundary_remediation": boundary_remediation,
                })
                .to_string())
            }
            Some(Err(_)) | None => {
                // The synchronous interval elapsed; detach as a background long-running task.
                if let Some(mut task) = tasks.get_mut(&task_id) {
                    if task.background_source.is_none() {
                        task.background_source = Some("wait_timeout".to_string());
                    }
                }
                if !durable_background_attached {
                    if let (Some(scheduler), Some(parent)) =
                        (&self.background_scheduler, execution_job_context.as_ref())
                    {
                        if scheduler.execution_jobs.is_some() {
                            if let Err(error) =
                                scheduler.attach_execution_job(&task_id, parent).await
                            {
                                let _ = terminate_process_tree(pid);
                                let _ = child.wait().await;
                                let _ = drain_exec_output_monitors(
                                    &mut stdout_task,
                                    &mut stderr_task,
                                    EXEC_OUTPUT_DRAIN_TIMEOUT,
                                )
                                .await;
                                tasks.remove(&task_id);
                                return Err(format!(
                                    "background process could not be handed off to a persistent ExecutionJob, so its managed process tree was terminated: {error}"
                                )
                                .into());
                            }
                            durable_background_attached = true;
                        }
                    }
                }
                publish_flag.store(true, Ordering::SeqCst);
                if let Some(mut task) = tasks.get_mut(&task_id) {
                    task.status = BackgroundTaskStatus::Running;
                }

                // An optional watchdog checkpoint wakes the LLM but never kills automatically. It is
                // disabled by default; the normal path relies only on task-completion Events. When
                // the agent has an explicit supervision deadline, `check_task_after` can override
                // the next check time, or `kill_task` can terminate the task.
                if self.background_config.timeout_notify_enabled {
                    if let Some(scheduler) = &self.background_scheduler {
                        let _ = scheduler
                            .schedule(
                                &task_id,
                                self.background_config.timeout_notify_secs.max(1),
                                "runtime_default",
                            )
                            .await;
                    }
                }

                // Start a background coroutine that removes the map entry on final process exit and
                // publishes a completion Event for the model.
                let bus_cleanup = Arc::clone(&self.bus);
                let task_id_cleanup = task_id.clone();
                let session_id_cleanup = session_id.clone();
                let context_id_cleanup = context_id.clone();
                let buffer_cleanup = Arc::clone(&buffer);
                let background_scheduler_cleanup = self.background_scheduler.clone();
                tokio::spawn(async move {
                    let wait_res = child.wait().await;
                    process_tree_guard.disarm();
                    let residual_cleanup = terminate_residual_process_group(pid);
                    let output_drained = drain_exec_output_monitors(
                        &mut stdout_task,
                        &mut stderr_task,
                        EXEC_OUTPUT_DRAIN_TIMEOUT,
                    )
                    .await;
                    buffer_cleanup.flush_pending_now().await;
                    let tasks_cleanup = get_tasks_map();

                    let code = if output_drained {
                        wait_res.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1)
                    } else {
                        -1
                    };
                    let output_str = buffer_cleanup.get_all();
                    let residual_note = if !output_drained {
                        "\n[Runtime stopped waiting for inherited output pipes after the managed shell exited. A self-daemonized descendant escaped the managed process tree, so this execution was failed instead of leaving its Activation permanently running.]"
                    } else {
                        match residual_cleanup {
                        Ok(true) => "\n[Runtime terminated an unmanaged child process tree left after the shell exited. Do not self-background processes in exec commands.]",
                        Ok(false) => "",
                        Err(_) => "\n[Runtime could not confirm that the managed process tree was fully cleaned up after the shell exited.]",
                        }
                    };
                    if durable_background_attached {
                        if let Some(scheduler) = &background_scheduler_cleanup {
                            let scheduler_for_commit = Arc::clone(scheduler);
                            let retry_task_id = task_id_cleanup.clone();
                            let retry_output = Arc::<str>::from(output_str);
                            let retry_residual_note = Arc::<str>::from(residual_note);
                            retry_background_terminal_commit(
                                &task_id_cleanup,
                                BACKGROUND_TERMINAL_COMMIT_RETRY_INITIAL,
                                move || {
                                    let scheduler = Arc::clone(&scheduler_for_commit);
                                    let task_id = retry_task_id.clone();
                                    let output = Arc::clone(&retry_output);
                                    let residual_note = Arc::clone(&retry_residual_note);
                                    async move {
                                        scheduler
                                            .finish_background_execution(
                                                &task_id,
                                                code,
                                                output.as_ref(),
                                                residual_note.as_ref(),
                                            )
                                            .await
                                    }
                                },
                            )
                            .await;
                            scheduler.cancel(&task_id_cleanup).await;
                            prune_background_task_history();
                            return;
                        }
                    }
                    let externally_managed_terminal = tasks_cleanup
                        .get(&task_id_cleanup)
                        .is_some_and(|task| task.externally_managed_terminal);
                    if externally_managed_terminal {
                        // The Edge supervisor owns the central ExecutionJob
                        // commit and wake. Keep the terminal snapshot/artifact
                        // available for that supervisor, but never emit a
                        // duplicate local synthetic-session result.
                        mark_background_task_terminal(&task_id_cleanup, code);
                        prune_background_task_history();
                        return;
                    }
                    if let Some(scheduler) = &background_scheduler_cleanup {
                        scheduler.cancel(&task_id_cleanup).await;
                    }
                    // Legacy (non-ExecutionJob) tasks publish directly through
                    // the EventBus, so finalize them immediately before that
                    // publication. The durable ExecutionJob path above is
                    // finalized inside finish_background_execution only after
                    // its completion Event has been appended atomically.
                    let final_status = mark_background_task_terminal(&task_id_cleanup, code);
                    let effective_boundary = tasks_cleanup.get(&task_id_cleanup).map(|task| {
                        serde_json::json!({
                            "network_enabled": task.effective_network,
                            "permission_request_available": task.permission_request_available,
                            "secret_env": task.secret_env,
                            "sandbox_backend": task.sandbox_backend,
                            "sandbox_status": task.sandbox_status,
                        })
                    });

                    let mut payload = serde_json::Map::new();
                    payload.insert(
                        "context_id".to_string(),
                        serde_json::json!(context_id_cleanup),
                    );
                    payload.insert(
                        "session_id".to_string(),
                        serde_json::json!(session_id_cleanup),
                    );
                    payload.insert("task_id".to_string(), serde_json::json!(task_id_cleanup));
                    payload.insert("task_status".to_string(), serde_json::json!(final_status));
                    payload.insert(
                        "process_status".to_string(),
                        serde_json::json!(if code == 0 { "succeeded" } else { "failed" }),
                    );
                    payload.insert("exit_code".to_string(), serde_json::json!(code));
                    if code != 0 {
                        let permission_request_available = tasks_cleanup
                            .get(&task_id_cleanup)
                            .is_some_and(|task| task.permission_request_available);
                        let effective_network = tasks_cleanup
                            .get(&task_id_cleanup)
                            .is_some_and(|task| task.effective_network);
                        payload.insert(
                            "boundary_remediation".to_string(),
                            serde_json::json!(boundary_remediation(
                                permission_request_available,
                                effective_network,
                            )),
                        );
                    }
                    if let Some(effective_boundary) = effective_boundary {
                        payload.insert("effective_boundary".to_string(), effective_boundary);
                    }
                    payload.insert(
                        "artifact_path".to_string(),
                        serde_json::json!(buffer_cleanup.archive_path),
                    );
                    payload.insert(
                        "text".to_string(),
                        serde_json::json!(format!(
                            "\n[Background task {} finished with exit code {}]{}\n--- Output ---\n{}",
                            task_id_cleanup, code, residual_note, output_str
                        )),
                    );
                    let causal_route = tasks_cleanup
                        .get(&task_id_cleanup)
                        .and_then(|task| task.causal_route.clone());
                    if let Some(principal_id) = tasks_cleanup
                        .get(&task_id_cleanup)
                        .and_then(|task| task.initiating_principal_id.clone())
                    {
                        payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
                    }
                    extend_causal_route(&mut payload, causal_route.as_ref());

                    let ev = Event::new(
                        format!(
                            "task_exit_{}_{}",
                            task_id_cleanup,
                            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
                        ),
                        "System-TaskMonitor".to_string(),
                        crate::event::TYPE_TOOL_OUTPUT.to_string(),
                        "chat/tool_output".to_string(),
                        payload,
                    );
                    let _ = bus_cleanup.publish(ev).await;
                    prune_background_task_history();
                });

                let elapsed_str = if managed_command.background {
                    "0 ms (explicit managed background)".to_string()
                } else {
                    format!("{} ms", wait_duration.as_millis())
                };

                let output_str = buffer.get_all();
                Ok(serde_json::json!({
                    "kind": "exec_result",
                    "execution": "background",
                    "task_status": "running",
                    "task_id": task_id,
                    "background_source": explicit_background_source.as_deref().unwrap_or("wait_timeout"),
                    "completion_pending": true,
                    "waited": elapsed_str,
                    "effective_boundary": {
                        "network_enabled": effective_network,
                        "permission_request_available": permission_request_available,
                        "secret_env": effective_secret_env,
                        "sandbox_backend": sandbox_backend,
                        "sandbox_status": sandbox_status,
                    },
                    "artifact_path": buffer.archive_path,
                    "output_empty": output_str.is_empty(),
                    "output": output_str,
                    "guidance": "This receipt proves only that the Runtime owns a successfully spawned process; it is not task completion or service readiness. Task completion wakes the Runtime through Inbox. Before reporting success, verify the relevant readiness condition, terminal task status, or final artifact. For ordinary waiting, call no_reply instead of a waiting tool. Use check_task_after for one checkpoint only when there is a real deadline or stall-monitoring need; call kill_task when work should not continue. Do not poll with sleep, ps, or repeated empty-log reads.",
                })
                .to_string())
            }
        }
    }
}

#[cfg(all(test, unix))]
mod process_group_guard_tests {
    use super::terminate_process_tree;

    #[test]
    fn terminate_process_tree_rejects_non_positive_and_init_pgids() {
        // Test pgid <= 1 without sending SIGKILL to self or all user processes.
        // We assert pgid = 1 fails cleanly with an invalid-pgid guard error
        // (and 0 / -1 must likewise be rejected before invoking killpg).
        for bad in [-1, 0, 1] {
            let err = terminate_process_tree(bad)
                .expect_err(&format!("expected rejection for unsafe pgid {bad}"));
            assert!(
                err.contains("refusing to terminate invalid process group"),
                "unexpected error for pgid {bad}: {err}"
            );
        }
    }
}
