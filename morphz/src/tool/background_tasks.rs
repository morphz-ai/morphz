use super::*;

// ==========================================
// Production-grade background long-running task supervision.
// ==========================================
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundTaskStatus {
    Starting,
    Running,
    KillRequested,
    Succeeded,
    Failed,
    Killed,
}

impl BackgroundTaskStatus {
    pub(crate) fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Killed)
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::KillRequested => "kill_requested",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Killed => "killed",
        }
    }
}

pub struct BackgroundTask {
    pub id: String,
    pub cmd_str: String,
    pub pgid: i32,
    pub session_id: String,
    pub context_id: String,
    pub initiating_principal_id: Option<String>,
    pub causal_route: Option<ToolCausalRoute>,
    /// Declared by the Agent that started the process: a service it means to
    /// leave running rather than work this turn is waiting on. The distinction
    /// belongs to whoever launched it, so the Runtime does not guess it.
    pub keep_running: bool,
    /// Why this command entered the managed background lifecycle. This is
    /// audit metadata, not a completion signal.
    pub background_source: Option<String>,
    /// Edge-owned processes report their terminal fact through the central
    /// child ExecutionJob protocol. They must not publish a second local
    /// completion Event into the Edge Runtime's synthetic Session.
    pub externally_managed_terminal: bool,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub last_output_at: chrono::DateTime<chrono::Utc>,
    pub output_bytes: usize,
    pub output_tail: String,
    pub wake_generation: u64,
    pub next_wakeup_at: Option<chrono::DateTime<chrono::Utc>>,
    pub status: BackgroundTaskStatus,
    pub effective_network: bool,
    pub permission_request_available: bool,
    pub secret_env: Vec<String>,
    pub sandbox_backend: String,
    pub sandbox_status: String,
    pub artifact_path: String,
    pub ended_at: Option<chrono::DateTime<chrono::Utc>>,
    pub exit_code: Option<i32>,
}

pub(in crate::tool) static BACKGROUND_TASKS: OnceLock<Arc<DashMap<String, BackgroundTask>>> =
    OnceLock::new();

pub fn get_tasks_map() -> &'static Arc<DashMap<String, BackgroundTask>> {
    BACKGROUND_TASKS.get_or_init(|| Arc::new(DashMap::new()))
}

/// Ask the process-local physical owner to terminate one background process.
/// A missing entry means this Runtime is only a durable control-plane peer;
/// callers must keep the cancellation request rather than guessing success.
pub(in crate::tool) fn terminate_local_background_process(
    task_id: &str,
) -> Result<Option<(i32, bool)>, String> {
    let Some(process_group_id) = get_tasks_map().get(task_id).map(|task| task.pgid) else {
        return Ok(None);
    };
    if let Some(mut task) = get_tasks_map().get_mut(task_id) {
        task.status = BackgroundTaskStatus::KillRequested;
        task.wake_generation = task.wake_generation.wrapping_add(1);
        task.next_wakeup_at = None;
    }
    terminate_process_tree(process_group_id)
        .map(|killed| Some((process_group_id, killed)))
        .map_err(|error| {
            format!(
                "force-killing managed process tree {process_group_id} encountered a system error: {error}; the cancellation request remains persisted"
            )
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EdgeBackgroundTaskSnapshot {
    pub status: BackgroundTaskStatus,
    pub process_group_id: i32,
    pub artifact_path: String,
    pub exit_code: Option<i32>,
    pub output_tail: String,
}

pub(crate) fn edge_background_task_snapshot(task_id: &str) -> Option<EdgeBackgroundTaskSnapshot> {
    get_tasks_map()
        .get(task_id)
        .map(|task| EdgeBackgroundTaskSnapshot {
            status: task.status,
            process_group_id: task.pgid,
            artifact_path: task.artifact_path.clone(),
            exit_code: task.exit_code,
            output_tail: task.output_tail.clone(),
        })
}

pub(crate) fn cancel_edge_background_task(task_id: &str) -> Result<bool, String> {
    terminate_local_background_process(task_id).map(|result| result.is_some())
}

pub(in crate::tool) const MAX_RETAINED_BACKGROUND_TASKS: usize = 256;

pub(in crate::tool) fn prune_background_task_history() {
    let tasks = get_tasks_map();
    if tasks.len() <= MAX_RETAINED_BACKGROUND_TASKS {
        return;
    }
    let mut completed = tasks
        .iter()
        .filter(|entry| entry.status.is_terminal())
        .map(|entry| (entry.id.clone(), entry.ended_at.unwrap_or(entry.started_at)))
        .collect::<Vec<_>>();
    completed.sort_by_key(|(_, ended_at)| *ended_at);
    let remove_count = tasks.len().saturating_sub(MAX_RETAINED_BACKGROUND_TASKS);
    for (task_id, _) in completed.into_iter().take(remove_count) {
        tasks.remove(&task_id);
    }
}

pub(crate) fn background_task_snapshot(task: &BackgroundTask) -> serde_json::Value {
    let now = chrono::Utc::now();
    crate::local_time::localized_runtime_json(serde_json::json!({
        "task_id": task.id,
        "status": task.status,
        "command": task.cmd_str,
        "process_group_id": task.pgid,
        "session_id": task.session_id,
        "context_id": task.context_id,
        "initiating_principal_id": task.initiating_principal_id,
        "activation_id": task.causal_route.as_ref().map(|route| &route.activation_id),
        "root_turn_id": task.causal_route.as_ref().map(|route| &route.root_turn_id),
        "started_at": task.started_at,
        "ended_at": task.ended_at,
        "elapsed_secs": (task.ended_at.unwrap_or(now) - task.started_at).num_seconds().max(0),
        "last_output_at": task.last_output_at,
        "last_output_age_secs": (now - task.last_output_at).num_seconds().max(0),
        "output_bytes": task.output_bytes,
        "output_tail": task.output_tail,
        "next_wakeup_at": task.next_wakeup_at,
        "exit_code": task.exit_code,
        "effective_boundary": {
            "network_enabled": task.effective_network,
            "permission_request_available": task.permission_request_available,
            "secret_env": task.secret_env,
            "sandbox_backend": task.sandbox_backend,
            "sandbox_status": task.sandbox_status,
        },
        "artifact_path": task.artifact_path,
    }))
}

pub(in crate::tool) fn background_execution_snapshot(
    job: &ExecutionJobRecord,
    live: Option<&BackgroundTask>,
) -> serde_json::Value {
    let now = chrono::Utc::now();
    let started_at = job
        .request
        .get("started_at")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&chrono::Utc))
        .or(job.started_at)
        .unwrap_or(job.created_at);
    let ended_at = job.finished_at;
    let status = if job.cancel_requested_at.is_some() && !job.status.is_terminal() {
        "cancel_requested"
    } else {
        job.status.as_str()
    };
    crate::local_time::localized_runtime_json(serde_json::json!({
        "task_id": job.id,
        "execution_job_id": job.id,
        "target_id": job.target_id,
        "revision": job.revision,
        "status": status,
        "command": job.request.get("command"),
        "process_group_id": crate::execution::execution_job_process_group_id(job),
        "session_id": job.session_id,
        "context_id": job.context_id,
        "activation_id": job.activation_id,
        "thread_id": job.thread_id,
        "started_at": started_at,
        "ended_at": ended_at,
        "elapsed_secs": (ended_at.unwrap_or(now) - started_at).num_seconds().max(0),
        "last_output_at": live.map(|task| task.last_output_at),
        "last_output_age_secs": live.map(|task| (now - task.last_output_at).num_seconds().max(0)),
        "output_bytes": live.map_or(0, |task| task.output_bytes),
        "output_tail": live.map_or("", |task| task.output_tail.as_str()),
        "next_wakeup_at": job.checkpoint_due_at,
        "checkpoint_generation": job.checkpoint_generation,
        "checkpoint_due_at": job.checkpoint_due_at,
        "exit_code": job.exit_code,
        "error": job.error,
        "cancel_reason": job.cancel_reason,
        "effective_boundary": job.request.get("effective_boundary"),
        "artifact_path": job.request.get("artifact_path"),
        "result_refs": job.result_refs,
        "live_owner": live.is_some(),
    }))
}

pub(crate) fn active_background_task_count(session_id: &str, context_id: &str) -> usize {
    get_tasks_map()
        .iter()
        .filter(|task| task.session_id == session_id && task.context_id == context_id)
        .filter(|task| !task.keep_running)
        .filter(|task| !task.status.is_terminal())
        .count()
}

/// Counts the work a turn is still waiting on.
///
/// A process the Agent declared with `keep_running` is deliberately outliving
/// the turn, so it is not owed work: counting it kept a Thread from ever
/// closing, because a dev server never exits and the condition could never
/// clear. Anything that will finish and whose result the turn needs — a build,
/// a test run — still counts.
pub(crate) fn active_background_task_count_for_root(
    session_id: &str,
    context_id: &str,
    root_turn_id: &str,
) -> usize {
    get_tasks_map()
        .iter()
        .filter(|task| task.session_id == session_id && task.context_id == context_id)
        .filter(|task| {
            task.causal_route
                .as_ref()
                .is_some_and(|route| route.root_turn_id == root_turn_id)
        })
        .filter(|task| !task.keep_running)
        .filter(|task| !task.status.is_terminal())
        .count()
}

pub(in crate::tool) fn mark_background_task_terminal(
    task_id: &str,
    exit_code: i32,
) -> BackgroundTaskStatus {
    let tasks = get_tasks_map();
    let status = if tasks
        .get(task_id)
        .is_some_and(|task| task.status == BackgroundTaskStatus::KillRequested)
    {
        BackgroundTaskStatus::Killed
    } else if exit_code == 0 {
        BackgroundTaskStatus::Succeeded
    } else {
        BackgroundTaskStatus::Failed
    };
    if let Some(mut task) = tasks.get_mut(task_id) {
        task.status = status;
        task.exit_code = Some(exit_code);
        task.ended_at = Some(chrono::Utc::now());
        task.wake_generation = task.wake_generation.wrapping_add(1);
        task.next_wakeup_at = None;
    }
    status
}

pub(in crate::tool) const MAX_TASK_WAIT_SECS: u64 = 365 * 24 * 60 * 60;

pub(in crate::tool) fn background_check_due_payload(
    task: &BackgroundTask,
    check_after_secs: u64,
    wake_source: &str,
) -> serde_json::Map<String, serde_json::Value> {
    let elapsed_secs = (chrono::Utc::now() - task.started_at).num_seconds().max(0);
    let output_tail = if task.output_tail.is_empty() {
        "(task has not produced output yet)".to_string()
    } else {
        task.output_tail.clone()
    };
    let mut payload = serde_json::Map::new();
    payload.insert("context_id".to_string(), serde_json::json!(task.context_id));
    payload.insert("session_id".to_string(), serde_json::json!(task.session_id));
    if let Some(principal_id) = &task.initiating_principal_id {
        payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
    }
    payload.insert(
        "tool_name".to_string(),
        serde_json::json!("check_task_after"),
    );
    payload.insert("task_id".to_string(), serde_json::json!(task.id));
    payload.insert(
        "event".to_string(),
        serde_json::json!("background_task_check_due"),
    );
    payload.insert(
        "legacy_event".to_string(),
        serde_json::json!("background_task_wait_elapsed"),
    );
    payload.insert("wake_source".to_string(), serde_json::json!(wake_source));
    payload.insert(
        "check_after_secs".to_string(),
        serde_json::json!(check_after_secs),
    );
    payload.insert("wait_secs".to_string(), serde_json::json!(check_after_secs));
    payload.insert("elapsed_secs".to_string(), serde_json::json!(elapsed_secs));
    payload.insert("task_status".to_string(), serde_json::json!(task.status));
    payload.insert(
        "last_output_age_secs".to_string(),
        serde_json::json!((chrono::Utc::now() - task.last_output_at)
            .num_seconds()
            .max(0)),
    );
    payload.insert(
        "output_bytes".to_string(),
        serde_json::json!(task.output_bytes),
    );
    payload.insert(
        "artifact_path".to_string(),
        serde_json::json!(task.artifact_path),
    );
    payload.insert(
        "effective_boundary".to_string(),
        serde_json::json!({
            "network_enabled": task.effective_network,
            "permission_request_available": task.permission_request_available,
            "secret_env": task.secret_env,
            "sandbox_backend": task.sandbox_backend,
            "sandbox_status": task.sandbox_status,
        }),
    );
    payload.insert("text".to_string(), serde_json::json!(format!(
        "The checkpoint for background task {} at {} seconds has been reached; the task is still running and the Runtime did not terminate it.\n--- Recent output ---\n{}\n\nDecide how to proceed: call check_task_after if there is a specific next-check deadline; otherwise continue relying on the completion event to wake you; call kill_task if it should not continue.",
        task.id, check_after_secs, output_tail
    )));
    extend_causal_route(&mut payload, task.causal_route.as_ref());
    payload
}

pub(in crate::tool) fn background_check_due_payload_from_job(
    job: &ExecutionJobRecord,
    check_after_secs: u64,
    wake_source: &str,
) -> serde_json::Map<String, serde_json::Value> {
    let started_at = job
        .request
        .get("started_at")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&chrono::Utc))
        .or(job.started_at)
        .unwrap_or(job.created_at);
    let task_status = if job.cancel_requested_at.is_some() {
        "cancel_requested"
    } else {
        job.status.as_str()
    };
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), serde_json::json!(job.context_id)),
        ("session_id".to_string(), serde_json::json!(job.session_id)),
        ("thread_id".to_string(), serde_json::json!(job.thread_id)),
        (
            "activation_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        ("tool_name".to_string(), serde_json::json!("check_task_after")),
        ("task_id".to_string(), serde_json::json!(job.id)),
        (
            "event".to_string(),
            serde_json::json!("background_task_check_due"),
        ),
        (
            "legacy_event".to_string(),
            serde_json::json!("background_task_wait_elapsed"),
        ),
        ("wake_source".to_string(), serde_json::json!(wake_source)),
        (
            "check_after_secs".to_string(),
            serde_json::json!(check_after_secs),
        ),
        ("wait_secs".to_string(), serde_json::json!(check_after_secs)),
        (
            "elapsed_secs".to_string(),
            serde_json::json!((chrono::Utc::now() - started_at).num_seconds().max(0)),
        ),
        ("task_status".to_string(), serde_json::json!(task_status)),
        ("last_output_age_secs".to_string(), serde_json::Value::Null),
        ("output_bytes".to_string(), serde_json::Value::Null),
        ("live_owner".to_string(), serde_json::json!(false)),
        (
            "artifact_path".to_string(),
            job.request
                .get("artifact_path")
                .cloned()
                .unwrap_or(serde_json::Value::Null),
        ),
        (
            "effective_boundary".to_string(),
            job.request
                .get("effective_boundary")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({})),
        ),
        (
            "text".to_string(),
            serde_json::json!(format!(
                "The checkpoint for background task {} at {} seconds has been reached; another Runtime instance owns the task, so this scheduler has neither its in-process output buffer nor authority to terminate it. Use read_task to read persisted state; call check_task_after if there is a specific next-check deadline; call kill_task if it should not continue.",
                job.id, check_after_secs
            )),
        ),
    ]);
    if let Some(principal_id) = &job.initiating_principal_id {
        payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
    }
    payload
}

// Shared live output-pipeline buffer.
pub(in crate::tool) struct ExecutionBuffer {
    pub(in crate::tool) output: std::sync::Mutex<String>,
    pub(in crate::tool) archive: std::sync::Mutex<std::fs::File>,
    pub(in crate::tool) event_pending: std::sync::Mutex<String>,
    pub(in crate::tool) archive_path: String,
    pub(in crate::tool) truncated: AtomicBool,
    pub(in crate::tool) event_flush_scheduled: AtomicBool,
    pub(in crate::tool) max_bytes: usize,
    pub(in crate::tool) event_coalesce_ms: u64,
    pub(in crate::tool) max_event_chars: usize,
    pub(in crate::tool) injected_secret_values: Vec<String>,
    pub(in crate::tool) task_id: String,
    pub(in crate::tool) bus: Arc<crate::event::InMemoryEventBus>,
    pub(in crate::tool) session_id: String,
    pub(in crate::tool) context_id: String,
    pub(in crate::tool) initiating_principal_id: Option<String>,
    pub(in crate::tool) causal_route: Option<ToolCausalRoute>,
}

impl ExecutionBuffer {
    pub(in crate::tool) fn append(self: &Arc<Self>, text: &str, publish: bool) -> String {
        // Only values explicitly injected into this child are isolated on the return path.
        // Runtime never guesses whether arbitrary text "looks like" a secret.
        let safe_text = isolate_injected_secret_output(text, &self.injected_secret_values);
        let archive_result = match self.archive.lock() {
            Ok(mut archive) => archive.write_all(safe_text.as_bytes()),
            Err(poisoned) => poisoned.into_inner().write_all(safe_text.as_bytes()),
        };
        if let Err(error) = archive_result {
            tracing::error!(event_code = "tool.exec_archive.write_failed", archive = %self.archive_path, %error, "Failed to write the raw exec-output archive");
        }
        {
            let mut guard = match self.output.lock() {
                Ok(guard) => guard,
                Err(poisoned) => {
                    tracing::error!(
                        event_code = "tool.execution_buffer.mutex_poisoned",
                        "ExecutionBuffer Mutex poisoned, recovering"
                    );
                    poisoned.into_inner()
                }
            };
            guard.push_str(&safe_text);
            if self.max_bytes == 0 {
                guard.clear();
                self.truncated.store(true, Ordering::Relaxed);
            } else if guard.len() > self.max_bytes {
                let mut keep_from = guard.len() - self.max_bytes;
                while !guard.is_char_boundary(keep_from) {
                    keep_from += 1;
                }
                guard.drain(..keep_from);
                self.truncated.store(true, Ordering::Relaxed);
            }
            if let Some(mut task) = get_tasks_map().get_mut(&self.task_id) {
                task.last_output_at = chrono::Utc::now();
                task.output_bytes = task.output_bytes.saturating_add(safe_text.len());
                task.output_tail.push_str(&safe_text);
                task.output_tail = tail_chars(&task.output_tail, 2_000);
            }
        }
        if publish {
            match self.event_pending.lock() {
                Ok(mut pending) => pending.push_str(&safe_text),
                Err(poisoned) => poisoned.into_inner().push_str(&safe_text),
            }
            if !self.event_flush_scheduled.swap(true, Ordering::SeqCst) {
                let buffer = Arc::clone(self);
                tokio::spawn(async move { buffer.flush_output_events().await });
            }
        }
        safe_text
    }

    pub(in crate::tool) async fn flush_output_events(self: Arc<Self>) {
        loop {
            tokio::time::sleep(tokio::time::Duration::from_millis(
                self.event_coalesce_ms.max(1),
            ))
            .await;
            let pending = match self.event_pending.lock() {
                Ok(mut pending) => std::mem::take(&mut *pending),
                Err(poisoned) => {
                    let mut pending = poisoned.into_inner();
                    std::mem::take(&mut *pending)
                }
            };
            if !pending.is_empty() {
                self.publish_output_event(pending).await;
            }
            self.event_flush_scheduled.store(false, Ordering::SeqCst);
            let has_pending = match self.event_pending.lock() {
                Ok(pending) => !pending.is_empty(),
                Err(poisoned) => !poisoned.into_inner().is_empty(),
            };
            if !has_pending
                || self
                    .event_flush_scheduled
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_err()
            {
                break;
            }
        }
    }

    pub(in crate::tool) async fn publish_output_event(&self, text: String) {
        let total_chars = text.chars().count();
        let truncated = total_chars > self.max_event_chars;
        let rendered = if truncated {
            let tail = text
                .chars()
                .rev()
                .take(self.max_event_chars)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>();
            format!(
                "[This event merged {total_chars} characters and shows only the final {} characters; see {} for the complete output]\n{tail}",
                self.max_event_chars, self.archive_path
            )
        } else {
            text
        };
        let mut payload = serde_json::Map::new();
        payload.insert("context_id".to_string(), serde_json::json!(self.context_id));
        payload.insert("session_id".to_string(), serde_json::json!(self.session_id));
        if let Some(principal_id) = &self.initiating_principal_id {
            payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
        }
        payload.insert("task_id".to_string(), serde_json::json!(self.task_id));
        payload.insert(
            "coalesced_chars".to_string(),
            serde_json::json!(total_chars),
        );
        payload.insert("truncated".to_string(), serde_json::json!(truncated));
        payload.insert("text".to_string(), serde_json::json!(rendered));
        extend_causal_route(&mut payload, self.causal_route.as_ref());
        let event = Event::new(
            format!(
                "task_out_{}_{}",
                self.task_id,
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ),
            "System-TaskMonitor".to_string(),
            "task_output".to_string(),
            format!("task/output/{}", self.task_id),
            payload,
        );
        let _ = self.bus.publish(event).await;
    }

    pub(in crate::tool) async fn flush_pending_now(&self) {
        let pending = match self.event_pending.lock() {
            Ok(mut pending) => std::mem::take(&mut *pending),
            Err(poisoned) => {
                let mut pending = poisoned.into_inner();
                std::mem::take(&mut *pending)
            }
        };
        if !pending.is_empty() {
            self.publish_output_event(pending).await;
        }
    }

    pub(in crate::tool) fn get_all(&self) -> String {
        let guard = match self.output.lock() {
            Ok(guard) => guard,
            Err(poisoned) => {
                tracing::error!(
                    event_code = "tool.execution_buffer.get_all_mutex_poisoned",
                    "ExecutionBuffer Mutex poisoned in get_all, recovering"
                );
                poisoned.into_inner()
            }
        };
        if self.truncated.load(Ordering::Relaxed) {
            format!(
                "[Context preview was truncated at the buffer limit; complete raw output: {}]\n{}",
                self.archive_path, *guard
            )
        } else {
            guard.clone()
        }
    }
}

pub(in crate::tool) async fn monitor_pipe<R>(
    reader: R,
    buffer: Arc<ExecutionBuffer>,
    publish_ref: Arc<AtomicBool>,
    stream: EdgeOutputStream,
    mut output_sink: Option<tokio::sync::mpsc::Sender<ToolOutputChunk>>,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut reader = BufReader::new(reader);
    // Child processes do not guarantee UTF-8 output. In particular, cmd.exe
    // writes redirected output in the active Windows OEM code page. Reading
    // directly into String makes Tokio stop at the first invalid byte, closes
    // the pipe, and can make the child itself fail with a broken output pipe.
    // Keep the physical pipe byte-oriented and decode only after one complete
    // chunk has been consumed so arbitrary local encodings cannot interrupt
    // process execution or discard the rest of its output.
    let mut line = Vec::new();
    while let Ok(n) = reader.read_until(b'\n', &mut line).await {
        if n == 0 {
            break;
        }
        let publish = publish_ref.load(Ordering::SeqCst);
        let decoded = decode_exec_output_chunk(&line);
        let safe_text = buffer.append(&decoded, publish);
        if let Some(sink) = &output_sink {
            if sink
                .send(ToolOutputChunk {
                    stream,
                    text: safe_text,
                })
                .await
                .is_err()
            {
                // The Edge parent command closes its bounded live-stream
                // receiver as soon as exec returns a background receipt. The
                // physical pipe monitor must outlive that transport sink: it
                // still owns archive capture, process backpressure, local
                // progress Events, and the eventual background terminal fact.
                // Dropping only the sink prevents a long-running child from
                // receiving SIGPIPE or blocking on a full OS pipe after the
                // parent command has completed.
                output_sink = None;
            }
        }
        line.clear();
    }
}

pub(in crate::tool) fn decode_exec_output_chunk(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return std::borrow::Cow::Borrowed(text);
    }
    #[cfg(windows)]
    if let Some(text) = decode_windows_oem_output(bytes) {
        return std::borrow::Cow::Owned(text);
    }
    std::borrow::Cow::Owned(String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(windows)]
pub(in crate::tool) fn decode_windows_oem_output(bytes: &[u8]) -> Option<String> {
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_OEMCP};

    let byte_count = i32::try_from(bytes.len()).ok()?;
    let wide_count = unsafe {
        MultiByteToWideChar(
            CP_OEMCP,
            0,
            bytes.as_ptr(),
            byte_count,
            std::ptr::null_mut(),
            0,
        )
    };
    if wide_count <= 0 {
        return None;
    }
    let mut wide = vec![0_u16; wide_count as usize];
    let converted = unsafe {
        MultiByteToWideChar(
            CP_OEMCP,
            0,
            bytes.as_ptr(),
            byte_count,
            wide.as_mut_ptr(),
            wide_count,
        )
    };
    (converted == wide_count).then(|| String::from_utf16_lossy(&wide))
}

pub(in crate::tool) const EXEC_OUTPUT_DRAIN_TIMEOUT: tokio::time::Duration =
    tokio::time::Duration::from_secs(1);

pub(in crate::tool) async fn drain_exec_output_monitors(
    stdout_task: &mut tokio::task::JoinHandle<()>,
    stderr_task: &mut tokio::task::JoinHandle<()>,
    timeout: tokio::time::Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut stdout_drained = false;
    let mut stderr_drained = false;
    loop {
        if stdout_drained && stderr_drained {
            return true;
        }
        tokio::select! {
            _ = &mut *stdout_task, if !stdout_drained => stdout_drained = true,
            _ = &mut *stderr_task, if !stderr_drained => stderr_drained = true,
            _ = tokio::time::sleep_until(deadline) => break,
        }
    }
    if !stdout_drained {
        stdout_task.abort();
        let _ = stdout_task.await;
    }
    if !stderr_drained {
        stderr_task.abort();
        let _ = stderr_task.await;
    }
    false
}

#[derive(Debug)]
pub(in crate::tool) struct FileSnapshot {
    pub(in crate::tool) content: String,
    pub(in crate::tool) sha256: String,
    pub(in crate::tool) bytes: usize,
    pub(in crate::tool) permissions: Permissions,
}

pub(in crate::tool) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(in crate::tool) fn isolate_injected_secret_output(
    input: &str,
    injected_values: &[String],
) -> String {
    injected_values
        .iter()
        .fold(input.to_string(), |output, value| {
            if value.is_empty() {
                output
            } else {
                output.replace(value, "[INJECTED_SECRET_BLOCKED]")
            }
        })
}

pub(crate) fn is_sensitive_environment_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.contains("TOKEN")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
        || upper.contains("CREDENTIAL")
        || upper.contains("API_KEY")
        || upper.ends_with("_KEY")
        || upper.starts_with("OPENAI_")
        || upper.starts_with("AWS_")
        || upper.starts_with("GITHUB_")
        || upper == "SSH_AUTH_SOCK"
}

pub(in crate::tool) fn read_text_snapshot(path: &Path) -> Result<FileSnapshot, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|error| {
        format!(
            "Failed to read file metadata '{}': {}",
            path.display(),
            error
        )
    })?;
    if metadata.file_type().is_symlink() {
        return Err(format!(
            "direct modification of symlink '{}' is prohibited because atomic replacement would change symlink semantics",
            path.display()
        ));
    }
    if !metadata.is_file() {
        return Err(format!("'{}' is not a regular file", path.display()));
    }
    let bytes = std::fs::read(path)
        .map_err(|error| format!("Failed to read file '{}': {}", path.display(), error))?;
    let content = String::from_utf8(bytes.clone())
        .map_err(|_| format!("File '{}' is not UTF-8 text", path.display()))?;
    Ok(FileSnapshot {
        sha256: sha256_hex(&bytes),
        bytes: bytes.len(),
        content,
        permissions: metadata.permissions(),
    })
}

pub(in crate::tool) fn atomic_write_text(
    path: &Path,
    content: &str,
    permissions: Option<Permissions>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Write path '{}' has no parent directory", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|error| {
        format!(
            "Failed to create directory '{}': {}",
            parent.display(),
            error
        )
    })?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file");
    let temp_path = parent.join(format!(
        ".{}.morphz-tmp-{}-{}",
        file_name,
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|error| {
                format!(
                    "failed to create atomic-write temporary file '{}': {}",
                    temp_path.display(),
                    error
                )
            })?;
        file.write_all(content.as_bytes())
            .map_err(|error| format!("Failed to write temporary file: {}", error))?;
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)
                .map_err(|error| format!("Failed to preserve file permissions: {}", error))?;
        }
        file.sync_all()
            .map_err(|error| format!("Failed to sync temporary file: {}", error))?;
        drop(file);
        std::fs::rename(&temp_path, path).map_err(|error| {
            format!(
                "atomic replacement '{}' -> '{}' failed: {}",
                temp_path.display(),
                path.display(),
                error
            )
        })?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    result
}

pub(in crate::tool) fn diff_line_count(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.bytes().filter(|byte| *byte == b'\n').count() + usize::from(!text.ends_with('\n'))
    }
}

pub(crate) fn prefix_lines(text: &str, prefix: char) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut output = String::new();
    for segment in text.split_inclusive('\n') {
        output.push(prefix);
        output.push_str(segment);
    }
    if !text.ends_with('\n') && !output.ends_with('\n') {
        output.push('\n');
    }
    output
}

pub(in crate::tool) fn replacement_diff(
    path: &str,
    hunks: &[(usize, usize, usize, String, String)],
) -> String {
    let mut diff = format!("--- a/{path}\n+++ b/{path}\n");
    for (old_start, old_count, new_start, old_text, new_text) in hunks {
        diff.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            old_start,
            old_count,
            new_start,
            diff_line_count(new_text)
        ));
        diff.push_str(&prefix_lines(old_text, '-'));
        diff.push_str(&prefix_lines(new_text, '+'));
    }
    diff
}

const DIFF_PREVIEW_CHARS: usize = 8_000;

pub(in crate::tool) fn file_diff_preview(text: &str) -> String {
    let original = text.chars().count();
    if original <= DIFF_PREVIEW_CHARS {
        return text.to_string();
    }
    let head = text.chars().take(DIFF_PREVIEW_CHARS).collect::<String>();
    format!("{head}\n...[diff truncated; original length {original} characters]")
}

/// Reproduce a single committed hunk with the executor's own line and
/// truncation rules. Callers must still compare the complete preview.
pub(crate) fn single_change_preview(path: &str, line: usize, old: &str, new: &str) -> String {
    file_diff_preview(&replacement_diff(
        path,
        &[(
            line,
            diff_line_count(old),
            line,
            old.to_owned(),
            new.to_owned(),
        )],
    ))
}

/// Recognize only the exact preview emitted above, including the Unicode
/// character boundary. A file containing marker-like prose is not sufficient.
pub(crate) fn truncated_file_diff_original_length(diff: &str) -> Option<usize> {
    let (head, marker) = diff.rsplit_once('\n')?;
    let digits = marker
        .strip_prefix("...[diff truncated; original length ")?
        .strip_suffix(" characters]")?;
    let original = digits.parse::<usize>().ok()?;
    (original > DIFF_PREVIEW_CHARS
        && original.to_string() == digits
        && head.chars().count() == DIFF_PREVIEW_CHARS)
        .then_some(original)
}

pub(in crate::tool) struct FileChangeRecord<'a> {
    pub(in crate::tool) path: &'a str,
    pub(in crate::tool) operation: &'a str,
    pub(in crate::tool) before_sha256: Option<&'a str>,
    pub(in crate::tool) after_sha256: &'a str,
    pub(in crate::tool) bytes_before: usize,
    pub(in crate::tool) bytes_after: usize,
    pub(in crate::tool) diff: &'a str,
}

pub(in crate::tool) async fn publish_file_change(
    bus: Option<&Arc<crate::event::InMemoryEventBus>>,
    change: FileChangeRecord<'_>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(bus) = bus else {
        return Ok(());
    };
    let session_id = CURRENT_SESSION_ID
        .try_with(Clone::clone)
        .unwrap_or_else(|_| "default_session".to_string());
    let context_id = CURRENT_CONTEXT_ID
        .try_with(Clone::clone)
        .unwrap_or_else(|_| session_id.clone());
    let mut payload = vec![
        ("context_id".to_string(), serde_json::json!(context_id)),
        ("session_id".to_string(), serde_json::json!(session_id)),
        ("path".to_string(), serde_json::json!(change.path)),
        ("operation".to_string(), serde_json::json!(change.operation)),
        (
            "before_sha256".to_string(),
            serde_json::json!(change.before_sha256),
        ),
        (
            "after_sha256".to_string(),
            serde_json::json!(change.after_sha256),
        ),
        (
            "bytes_before".to_string(),
            serde_json::json!(change.bytes_before),
        ),
        (
            "bytes_after".to_string(),
            serde_json::json!(change.bytes_after),
        ),
        ("diff".to_string(), serde_json::json!(change.diff)),
        (
            "text".to_string(),
            serde_json::json!(format!(
                "File change committed: operation={} path={} sha256={}\n{}",
                change.operation,
                change.path,
                change.after_sha256,
                file_diff_preview(change.diff)
            )),
        ),
    ]
    .into_iter()
    .collect::<serde_json::Map<_, _>>();
    let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
    extend_causal_route(&mut payload, causal_route.as_ref());
    bus.publish(Event::new(
        format!(
            "file_change_{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ),
        "System-CodingTools".to_string(),
        TYPE_FILE_CHANGE.to_string(),
        "chat/file_change".to_string(),
        payload,
    ))
    .await?;
    Ok(())
}
