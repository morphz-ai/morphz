pub(in crate::tool) use crate::approval::{
    ApprovalAction, ApprovalProvider, ApprovalScope, CapabilityDelta, DenyAllApprovalProvider,
};
pub(in crate::tool) use crate::config::BackgroundTaskConfig;
pub(in crate::tool) use crate::event::{
    Event, InMemoryEventBus, TYPE_AGENT_CALL, TYPE_FILE_CHANGE, TYPE_SESSION_SIGNAL,
    TYPE_TOOL_OUTPUT,
};
pub(in crate::tool) use crate::execution::{
    deterministic_job_id, ExecutionJobManager, ExecutionJobSpec, JobClaim, JobHeartbeat,
    JobOutcome, JobReceipt,
};
pub(in crate::tool) use crate::llm::{ModelAttachment, ToolDefinition};
pub(in crate::tool) use crate::memory::{
    stable_thread_id, EdgeOutputStream, EventStore, ExecutionJobFilter, ExecutionJobRecord,
    ExecutionJobStatus, ExecutionJobStore, ExecutionRetrySafety, ExecutionTargetAuthorizationStore,
    ExecutionTargetStore, NewObjective, NewRuntimeTimer, NewSchedule, NewScheduledObjective,
    NewThread, NewThreadGroup, NewThreadGroupMember, NewThreadGroupPlan, ObjectiveStatus,
    ObjectiveStore, ObjectiveWaitCondition, QueryFilter, RuntimeTimerKind, RuntimeTimerRecord,
    ScheduleMutation, ScheduleRecord, ScheduleStatus, ScheduledObjectiveWaitBinding,
    SessionSignalClaim, SessionStatus, SessionStore, ThreadGroupPolicy, ThreadKind,
    ThreadLifecycle, ThreadLifetime, ThreadPromotionMutation, ThreadPromotionRequest, ThreadRecord,
    ThreadStore, ThreadSupervision, ThreadSupervisorKind,
};
pub(in crate::tool) use crate::objective::TYPE_OBJECTIVE_CONTROL;
pub(in crate::tool) use crate::orchestrator::context::{ContextEngine, ContextViewManifest};
pub(in crate::tool) use crate::permission::{
    ApprovalContext, ApprovalRequirement, FilesystemAccess, PermissionBroker, PermissionConfig,
    PermissionProfile, SandboxMode, ShellEnvironmentPolicy,
};
pub(in crate::tool) use crate::sandbox::{
    EnforcementStatus, NativeSandbox, NetworkPolicy, SandboxPolicy, ShellRequest,
};
pub(in crate::tool) use crate::scheduler::{
    KernelCommand, KernelCommandHeader, KernelCommandPayload, KernelResult, PromoteThreadCommand,
    SchedulerKernel, SpawnSupervisedGroupCommand,
};
pub(in crate::tool) use crate::timer::{TimerDisposition, TimerEngine};
#[cfg(test)]
pub(in crate::tool) use base64::Engine as _;
pub(in crate::tool) use dashmap::DashMap;
pub(in crate::tool) use glob::Pattern;
pub(in crate::tool) use serde::{Deserialize, Serialize};
pub(in crate::tool) use sha2::{Digest, Sha256};
pub(in crate::tool) use std::collections::{BTreeSet, HashMap};
pub(in crate::tool) use std::fs::{OpenOptions, Permissions};
pub(in crate::tool) use std::future::Future;
pub(in crate::tool) use std::io::Write as _;
pub(in crate::tool) use std::path::{Path, PathBuf};
pub(in crate::tool) use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
pub(in crate::tool) use std::sync::{Arc, OnceLock, RwLock};
pub(in crate::tool) use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
pub(in crate::tool) use walkdir::WalkDir;

pub(in crate::tool) const MAX_SCHEDULE_OPERATIONS: usize = 32;
pub(in crate::tool) const MAX_SCHEDULE_INTENT_CHARS: usize = 1_000_000;
pub(in crate::tool) const BACKGROUND_TERMINAL_COMMIT_RETRY_INITIAL: std::time::Duration =
    std::time::Duration::from_millis(100);
pub(in crate::tool) const BACKGROUND_TERMINAL_COMMIT_RETRY_MAX: std::time::Duration =
    std::time::Duration::from_secs(5);

/// Keep process-lifecycle tests semantic across the native host shells.
/// Windows PowerShell receives UTF-16LE through `-EncodedCommand`, matching the
/// launch boundary used by Windows OpenSSH/Codex tests without nested `cmd /C`
/// quote ambiguity.
#[cfg(all(test, windows))]
pub(crate) fn platform_test_shell_command(
    _unix_command: impl AsRef<str>,
    windows_powershell_script: impl AsRef<str>,
) -> String {
    let bytes = windows_powershell_script
        .as_ref()
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();
    format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

#[cfg(all(test, not(windows)))]
pub(crate) fn platform_test_shell_command(
    unix_command: impl AsRef<str>,
    _windows_powershell_script: impl AsRef<str>,
) -> String {
    unix_command.as_ref().to_string()
}

#[cfg(test)]
pub(crate) fn powershell_test_literal(value: impl AsRef<str>) -> String {
    value.as_ref().replace('\'', "''")
}

/// A physical process exit is an irreversible fact. Once the watcher has
/// observed it, losing one Store transaction must not strand the durable Job
/// in `running`/`kill_requested`. Keep the observation alive and retry the
/// atomic Job + Event + Thread Signal commit until it is durable.
pub(in crate::tool) async fn retry_background_terminal_commit<F, Fut>(
    task_id: &str,
    initial_delay: std::time::Duration,
    mut commit: F,
) -> bool
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<bool, Box<dyn std::error::Error + Send + Sync>>>,
{
    let mut failures = 0u64;
    let mut delay = initial_delay.max(std::time::Duration::from_millis(1));
    loop {
        match commit().await {
            Ok(committed) => return committed,
            Err(error) => {
                failures = failures.saturating_add(1);
                tracing::warn!(
                    task_id,
                    failures,
                    retry_delay_ms = delay.as_millis(),
                    %error,
                    event_code = "tool.background_job.terminal_commit_retry",
                    "Retrying the durable terminal commit for an observed background-process exit"
                );
                tokio::time::sleep(delay).await;
                delay = delay
                    .saturating_mul(2)
                    .min(BACKGROUND_TERMINAL_COMMIT_RETRY_MAX);
            }
        }
    }
}

pub(in crate::tool) fn should_renew_background_execution(
    status: ExecutionJobStatus,
    claim_matches: bool,
    cancellation_requested: bool,
) -> bool {
    status == ExecutionJobStatus::Running && claim_matches && !cancellation_requested
}

pub(in crate::tool) fn executable_secret_aliases(
    runtime_managed_ssh: bool,
    approved_secret_env: &[String],
) -> Vec<String> {
    if runtime_managed_ssh {
        approved_secret_env
            .iter()
            .filter(|name| name.as_str() == "SSH_AUTH_SOCK")
            .cloned()
            .collect()
    } else {
        approved_secret_env.to_vec()
    }
}

tokio::task_local! {
    pub static CURRENT_SESSION_ID: String;
    pub static CURRENT_CONTEXT_ID: String;
    /// Runtime-only share of the selecting request's tool result budget.
    pub(crate) static CURRENT_RESULT_CHARS: Option<usize>;
    /// Exact model-visible Context residency for the physical request that
    /// selected this tool call. It is Runtime-injected and never accepted from
    /// model-authored Recall arguments.
    pub static CURRENT_CONTEXT_VIEW_MANIFEST: Option<Arc<ContextViewManifest>>;
    pub static CURRENT_OBJECTIVE_ID: Option<String>;
    pub static CURRENT_PRINCIPAL_ID: Option<String>;
    pub static CURRENT_ATTEMPT_ID: String;
    pub static CURRENT_CAUSAL_ROUTE: Option<ToolCausalRoute>;
    /// Runtime-owned request route. Never sourced from tool arguments.
    pub(crate) static CURRENT_FORK_CALL: String;
    pub(crate) static CURRENT_CALLING_MODEL: Option<String>;
    pub static CURRENT_EXECUTION_JOB: Option<ToolExecutionJobContext>;
    pub static CURRENT_EXECUTION_TARGET_ID: Option<String>;
    pub static CURRENT_TOOL_OUTPUT_SINK: Option<tokio::sync::mpsc::Sender<ToolOutputChunk>>;
    /// A central Runtime reserves this durable child identity before an Edge
    /// worker may spawn an explicitly backgrounded exec process. The Edge
    /// process owns only the physical handle; the central ExecutionJob remains
    /// the authoritative lifecycle and cancellation boundary.
    pub static CURRENT_EDGE_BACKGROUND_TASK: Option<EdgeBackgroundTaskContext>;
    /// Edge workers install this acknowledged boundary around physical tool
    /// execution. A tool sends immediately before its first irreversible OS
    /// action; the worker persists ownership and side-effect state before
    /// allowing that action to proceed.
    pub static CURRENT_PHYSICAL_SIDE_EFFECT:
        tokio::sync::mpsc::UnboundedSender<tokio::sync::oneshot::Sender<()>>;
    /// Set only by the Runtime Managed SSH backend after Target authorization.
    /// It lets the host-owned OpenSSH client read the user's SSH configuration
    /// without making that configuration available to model-authored Shell.
    pub static CURRENT_RUNTIME_MANAGED_SSH: bool;
    /// When true, secret aliases on Edge `exec` are validated and resolved by
    /// the central Runtime Secret Store rather than the Edge node's local store.
    pub(crate) static CURRENT_EDGE_REMOTE_SECRETS_DELEGATED: bool;
    /// Authorized per-command secret environment values materialized on demand
    /// from the Runtime Secret Store for one Edge `exec` invocation.
    pub(crate) static CURRENT_EDGE_MATERIALIZED_SECRETS:
        std::collections::HashMap<String, zeroize::Zeroizing<String>>;
}

mod background_scheduler;
mod background_tasks;
mod core;
mod dev_server;
mod diagnostics;
mod exec;
mod filesystem;
mod git;
mod messaging;
mod patch;
mod schedule_tx;
mod tasks_and_discovery;
mod thread_scheduler;

pub use self::background_scheduler::BackgroundTaskScheduler;
pub(crate) use self::background_tasks::{
    active_background_task_count, active_background_task_count_for_root, background_task_snapshot,
    cancel_edge_background_task, edge_background_task_snapshot, is_sensitive_environment_name,
    prefix_lines, single_change_preview, truncated_file_diff_original_length,
};
pub use self::background_tasks::{get_tasks_map, BackgroundTask, BackgroundTaskStatus};
pub(crate) use self::core::{
    current_approval_context, mark_physical_side_effect, EdgeBackgroundTaskContext,
};
pub use self::core::{
    PrincipalTool, Registry, Tool, ToolCausalRoute, ToolExecutionClass, ToolExecutionJobContext,
    ToolExecutionResult, ToolExecutionRouting, ToolOutputChunk,
};
pub use self::dev_server::DevServerTool;
pub use self::diagnostics::DiagnosticsTool;
pub use self::exec::ExecuteCommandTool;
pub(crate) use self::exec::{
    edge_exec_secret_requirement, exec_requested_secret_env, managed_exec_background_request,
    terminate_process_tree, validate_secret_env_names, SandboxPermissionMode,
};
pub use self::filesystem::{EditFileTool, ReadFileTool, SearchTool, WriteFileTool};
pub use self::git::{GitDiffTool, GitLogTool, GitStatusTool};
pub use self::messaging::{SendMessageTool, SessionSignalTool};
pub use self::schedule_tx::ScheduleTxTool;
pub(crate) use self::schedule_tx::{model_thread_receipt, scheduled_occurrence_root};
pub use self::tasks_and_discovery::{
    CheckTaskAfterTool, DelegateTool, KillTaskTool, ListSecretsTool, ListSkillsTool, ListTasksTool,
    RequestSecretTool, TaskStatusTool, WaitTaskTool,
};
pub use self::thread_scheduler::ThreadScheduler;

#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::applied_background_job;
#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::background_wake_timer_id;
#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::resolve_wake_route;
#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::BackgroundWakeKind;
#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::WakeRoute;
#[cfg(test)]
pub(in crate::tool) use self::background_scheduler::WakeSuppression;
#[cfg(test)]
pub(in crate::tool) use self::background_tasks::isolate_injected_secret_output;
pub(in crate::tool) use self::background_tasks::{
    atomic_write_text, background_check_due_payload, background_check_due_payload_from_job,
    background_execution_snapshot, diff_line_count, drain_exec_output_monitors, file_diff_preview,
    mark_background_task_terminal, monitor_pipe, prune_background_task_history,
    publish_file_change, read_text_snapshot, replacement_diff, sha256_hex,
    terminate_local_background_process, ExecutionBuffer, FileChangeRecord,
    EXEC_OUTPUT_DRAIN_TIMEOUT, MAX_TASK_WAIT_SECS,
};
pub(in crate::tool) use self::core::{approval_context, broker_from_config, extend_causal_route};
pub(in crate::tool) use self::exec::boundary_remediation;
#[cfg(all(test, unix))]
pub(in crate::tool) use self::exec::configure_noninteractive_process;
#[cfg(all(test, unix))]
pub(in crate::tool) use self::exec::exited_group_is_proven_after_denial;
#[cfg(test)]
pub(in crate::tool) use self::exec::prepare_managed_shell_command;
#[cfg(test)]
pub(in crate::tool) use self::exec::requested_capability_delta;
#[cfg(test)]
pub(in crate::tool) use self::exec::RequestedExecPermissions;
#[cfg(test)]
pub(in crate::tool) use self::filesystem::READ_TEXT_DEFAULT_CHARS;
pub(crate) use self::filesystem::{
    format_read_bytes_result, parse_file_read_args, selected_text_result, ReadFileArgs,
};
pub mod resource_read;
pub mod resource_search;
pub(crate) mod web_read;
pub(in crate::tool) use self::messaging::new_background_claimant_id;
#[cfg(test)]
pub(in crate::tool) use self::tasks_and_discovery::discover_skills_in_roots;
#[cfg(test)]
pub(in crate::tool) use self::tasks_and_discovery::parse_skill_frontmatter;
pub(in crate::tool) use self::tasks_and_discovery::tail_chars;
#[cfg(test)]
pub(in crate::tool) use self::tasks_and_discovery::CheckTaskAfterArgs;

#[cfg(test)]
mod tests;
#[cfg(test)]
#[path = "tool/tests/wake_route_tests.rs"]
mod wake_route_tests;
