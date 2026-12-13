use super::*;

// ==========================================
// 5. Background task control plane
// ==========================================
pub struct ListTasksTool {
    pub(in crate::tool) background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
}
pub struct TaskStatusTool {
    pub(in crate::tool) background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
}
pub struct CheckTaskAfterTool {
    pub(in crate::tool) background_scheduler: Arc<BackgroundTaskScheduler>,
    pub(in crate::tool) default_check_after_secs: u64,
}
pub struct KillTaskTool {
    pub(in crate::tool) background_scheduler: Option<Arc<BackgroundTaskScheduler>>,
}

impl CheckTaskAfterTool {
    pub fn new(background_scheduler: Arc<BackgroundTaskScheduler>, default_wait_secs: u64) -> Self {
        Self {
            background_scheduler,
            default_check_after_secs: default_wait_secs.clamp(1, MAX_TASK_WAIT_SECS),
        }
    }
}

/// Source-level compatibility for embedders. Fresh Runtime tool definitions
/// expose `check_task_after`; persisted `wait_task` calls are handled through a
/// Registry execution alias.
pub type WaitTaskTool = CheckTaskAfterTool;

impl ListTasksTool {
    pub fn new(background_scheduler: Arc<BackgroundTaskScheduler>) -> Self {
        Self {
            background_scheduler: Some(background_scheduler),
        }
    }

    #[cfg(test)]
    pub(in crate::tool) fn without_scheduler() -> Self {
        Self {
            background_scheduler: None,
        }
    }
}

impl TaskStatusTool {
    pub fn new(background_scheduler: Arc<BackgroundTaskScheduler>) -> Self {
        Self {
            background_scheduler: Some(background_scheduler),
        }
    }

    #[cfg(test)]
    pub(in crate::tool) fn without_scheduler() -> Self {
        Self {
            background_scheduler: None,
        }
    }
}

impl KillTaskTool {
    pub fn new(background_scheduler: Arc<BackgroundTaskScheduler>) -> Self {
        Self {
            background_scheduler: Some(background_scheduler),
        }
    }

    #[cfg(test)]
    pub(in crate::tool) fn without_scheduler() -> Self {
        Self {
            background_scheduler: None,
        }
    }
}

pub(in crate::tool) fn task_visible_in_current_context(task: &BackgroundTask) -> bool {
    let current_context = CURRENT_CONTEXT_ID
        .try_with(Clone::clone)
        .unwrap_or_default();
    current_context.is_empty() || task.context_id == current_context
}

pub(in crate::tool) fn require_visible_task(
    task_id: &str,
) -> Result<dashmap::mapref::one::Ref<'static, String, BackgroundTask>, String> {
    let task = get_tasks_map()
        .get(task_id)
        .ok_or_else(|| format!("Background task '{task_id}' was not found; it may have been removed by the history-retention policy"))?;
    if !task_visible_in_current_context(&task) {
        return Err(format!(
            "Background task '{task_id}' does not belong to the current Context"
        ));
    }
    Ok(task)
}

#[derive(Deserialize, Default)]
pub(in crate::tool) struct ListTasksArgs {
    #[serde(default)]
    pub(in crate::tool) include_finished: bool,
    pub(in crate::tool) session_id: Option<String>,
}

#[async_trait::async_trait]
impl Tool for ListTasksTool {
    fn name(&self) -> &str {
        "list_tasks"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "List managed background Shell tasks in this Context with run state and boundaries (prefer over exec ps).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "include_finished": {
                        "type": "boolean",
                        "description": "Default false"
                    },
                    "session_id": {
                        "type": "string"
                    }
                },
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: ListTasksArgs = serde_json::from_str(arguments)?;
        let current_context = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .unwrap_or_default();
        if let Some(scheduler) = &self.background_scheduler {
            if let Some(tasks) = scheduler
                .list_background_job_snapshots(
                    &current_context,
                    args.session_id.as_deref(),
                    args.include_finished,
                )
                .await?
            {
                return Ok(serde_json::json!({
                    "kind": "background_task_list",
                    "count": tasks.len(),
                    "tasks": tasks,
                })
                .to_string());
            }
        }
        let mut tasks = get_tasks_map()
            .iter()
            .filter(|task| task_visible_in_current_context(task))
            .filter(|task| args.include_finished || !task.status.is_terminal())
            .filter(|task| {
                args.session_id
                    .as_deref()
                    .is_none_or(|session_id| task.session_id == session_id)
            })
            .map(|task| background_task_snapshot(&task))
            .collect::<Vec<_>>();
        tasks.sort_by(|left, right| {
            left["started_at"]
                .as_str()
                .cmp(&right["started_at"].as_str())
        });
        Ok(serde_json::json!({
            "kind": "background_task_list",
            "count": tasks.len(),
            "tasks": tasks,
        })
        .to_string())
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct TaskStatusArgs {
    pub(in crate::tool) task_id: String,
}

#[derive(Deserialize)]
pub(in crate::tool) struct CheckTaskAfterArgs {
    pub(in crate::tool) task_id: String,
    #[serde(alias = "wait_secs")]
    pub(in crate::tool) check_after_secs: Option<u64>,
}

#[async_trait::async_trait]
impl Tool for TaskStatusTool {
    fn name(&self) -> &str {
        "task_status"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Read authoritative state, effective boundary, and exit code for one managed background task.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" }
                },
                "required": ["task_id"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: TaskStatusArgs = serde_json::from_str(arguments)?;
        let current_context = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .unwrap_or_default();
        if let Some(scheduler) = &self.background_scheduler {
            if let Some(task) = scheduler
                .background_job_snapshot(&args.task_id, &current_context)
                .await?
            {
                return Ok(serde_json::json!({
                    "kind": "background_task_status",
                    "task": task,
                })
                .to_string());
            }
        }
        let task = require_visible_task(&args.task_id)?;
        Ok(serde_json::json!({
            "kind": "background_task_status",
            "task": background_task_snapshot(&task),
        })
        .to_string())
    }
}

#[async_trait::async_trait]
impl Tool for CheckTaskAfterTool {
    fn name(&self) -> &str {
        "check_task_after"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Schedule one future stall-supervision checkpoint for a background task (completion wakes Runtime automatically; zero polling).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" },
                    "check_after_secs": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_TASK_WAIT_SECS,
                        "description": "Omit=default"
                    }
                },
                "required": ["task_id"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: CheckTaskAfterArgs = serde_json::from_str(arguments)?;
        let current_context = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .unwrap_or_default();
        if self.background_scheduler.execution_jobs.is_some() {
            let job = self
                .background_scheduler
                .get_background_job(&args.task_id)
                .await?
                .ok_or_else(|| format!("Background task '{}' was not found", args.task_id))?;
            if !current_context.is_empty() && job.context_id != current_context {
                return Err(format!(
                    "Background task '{}' does not belong to the current Context",
                    args.task_id
                )
                .into());
            }
            if job.status.is_terminal() {
                let live = get_tasks_map().get(&args.task_id);
                return Ok(serde_json::json!({
                    "kind": "background_task_check",
                    "scheduled": false,
                    "waiting": false,
                    "task": background_execution_snapshot(&job, live.as_deref()),
                    "next_action": "The task has ended. Continue directly from the durable ExecutionJob exit code and result.",
                })
                .to_string());
            }
        }
        let task = require_visible_task(&args.task_id)?;
        let terminal = task.status.is_terminal();
        drop(task);
        if terminal {
            let task = require_visible_task(&args.task_id)?;
            return Ok(serde_json::json!({
                "kind": "background_task_check",
                "scheduled": false,
                "waiting": false,
                "task": background_task_snapshot(&task),
                "next_action": "The task has ended. Continue directly from its exit code and output.",
            })
            .to_string());
        }

        let check_after_secs = args
            .check_after_secs
            .unwrap_or(self.default_check_after_secs);
        let wakeup_at = match self
            .background_scheduler
            .schedule(&args.task_id, check_after_secs, "agent_requested")
            .await
        {
            Ok(wakeup_at) => wakeup_at,
            Err(error) => {
                if let Ok(task) = require_visible_task(&args.task_id) {
                    if task.status.is_terminal() {
                        return Ok(serde_json::json!({
                            "kind": "background_task_check",
                            "scheduled": false,
                            "waiting": false,
                            "task": background_task_snapshot(&task),
                            "next_action": "The task ended while the checkpoint was being scheduled. Continue directly from its exit code and output.",
                        })
                        .to_string());
                    }
                }
                return Err(error.into());
            }
        };
        let task = require_visible_task(&args.task_id)?;
        Ok(crate::local_time::localized_runtime_json(serde_json::json!({
            "kind": "background_task_check",
            "scheduled": true,
            "waiting": true,
            "check_after_secs": check_after_secs,
            "wait_secs": check_after_secs,
            "check_at": wakeup_at,
            "wakeup_at": wakeup_at,
            "task": background_task_snapshot(&task),
            "next_action": "If no immediate message is needed, call no_reply to end the current evaluation. Task completion or the checkpoint wakes the Runtime. Do not use sleep, ps, log polling, or immediately schedule another checkpoint.",
        }))
        .to_string())
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct KillTaskArgs {
    pub(in crate::tool) task_id: String,
}

#[async_trait::async_trait]
impl Tool for KillTaskTool {
    fn name(&self) -> &str {
        "kill_task"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        let params_json = serde_json::json!({
            "type": "object",
            "properties": {
                "task_id": { "type": "string" }
            },
            "required": ["task_id"]
        });

        ToolDefinition {
            name: "kill_task".to_string(),
            description: "Force-terminate a managed background task and its process tree."
                .to_string(),
            parameters: params_json,
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: KillTaskArgs = serde_json::from_str(arguments)?;
        if let Some(scheduler) = &self.background_scheduler {
            if scheduler.execution_jobs.is_some() {
                let current_context = CURRENT_CONTEXT_ID
                    .try_with(Clone::clone)
                    .unwrap_or_default();
                return Ok(scheduler
                    .request_cancel_and_signal(&args.task_id, &current_context)
                    .await?
                    .to_string());
            }
        }
        let tasks = get_tasks_map();

        if let Some(mut task) = tasks.get_mut(&args.task_id) {
            if !task_visible_in_current_context(&task) {
                return Err(format!(
                    "Background task '{}' does not belong to the current Context",
                    args.task_id
                )
                .into());
            }
            if task.status.is_terminal() {
                return Ok(serde_json::json!({
                    "kind": "background_task_kill",
                    "task": background_task_snapshot(&task),
                    "killed": false,
                    "reason": "task_already_finished",
                })
                .to_string());
            }
            let task_pgid = task.pgid;
            task.status = BackgroundTaskStatus::KillRequested;
            task.wake_generation = task.wake_generation.wrapping_add(1);
            task.next_wakeup_at = None;
            drop(task);
            if let Some(scheduler) = &self.background_scheduler {
                scheduler.cancel(&args.task_id).await;
            }
            match terminate_process_tree(task_pgid) {
                Ok(true) => Ok(serde_json::json!({
                    "kind": "background_task_kill",
                    "task_id": args.task_id,
                    "status": "kill_requested",
                    "process_group_id": task_pgid,
                    "killed": true,
                    "guidance": "The process-exit event carries the final killed state and exit code."
                })
                .to_string()),
                Ok(false) => {
                    if let Some(mut task) = tasks.get_mut(&args.task_id) {
                        task.status = BackgroundTaskStatus::Failed;
                        task.ended_at = Some(chrono::Utc::now());
                        task.exit_code = Some(-1);
                        task.next_wakeup_at = None;
                    }
                    Ok(serde_json::json!({
                        "kind": "background_task_kill",
                        "task_id": args.task_id,
                        "status": "failed",
                        "process_group_id": task_pgid,
                        "killed": false,
                        "reason": "process_tree_not_found"
                    })
                    .to_string())
                }
                Err(error) => {
                    if let Some(mut task) = tasks.get_mut(&args.task_id) {
                        task.status = BackgroundTaskStatus::Running;
                    }
                    Err(format!(
                        "Force-killing managed process tree {} encountered an operating-system error: {}",
                        task_pgid, error
                    )
                    .into())
                }
            }
        } else {
            Err(format!(
                "background task '{}' was not found; it may have been removed by the retention policy",
                args.task_id
            )
            .into())
        }
    }
}

// ==========================================
// 6. DelegateTool: concurrent sub-agent spawning.
// ==========================================
pub struct DelegateTool {
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) evaluation_model_policy: Option<Arc<ContextEngine>>,
}

impl DelegateTool {
    pub fn new(bus: Arc<InMemoryEventBus>) -> Self {
        Self {
            bus,
            evaluation_model_policy: None,
        }
    }

    pub fn with_evaluation_model_policy(mut self, context_engine: Arc<ContextEngine>) -> Self {
        self.evaluation_model_policy = Some(context_engine);
        self
    }
}

#[derive(Deserialize)]
pub(in crate::tool) struct DelegateArgs {
    #[serde(flatten)]
    pub(in crate::tool) model_selection: crate::model_selection::ModelSelection,
    pub(in crate::tool) task: String,
    #[serde(default)]
    pub(in crate::tool) success_when: Option<String>,
    #[serde(default = "default_delegation_scope")]
    pub(in crate::tool) context_scope: String,
    #[serde(default = "default_delegation_mode")]
    pub(in crate::tool) mode: String,
}

pub(in crate::tool) fn default_delegation_scope() -> String {
    "current_session".to_string()
}

pub(in crate::tool) fn default_delegation_mode() -> String {
    "attached".to_string()
}

#[async_trait::async_trait]
impl Tool for DelegateTool {
    fn name(&self) -> &str {
        "delegate"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "delegate".to_string(),
            description: "Delegate work to a cognitively isolated Sub Agent (shares workspace/filesystem/permissions with parent; cannot edit parent Mind). attached (default) suspends this evaluation until Sub Agent finishes (do not poll recall); detached continues in background. context_scope: current_session (Mind+Session), mind_only (Mind), blank (clean review, no Custom).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "model": {"type": "string", "description": "Omit to inherit the calling model. Other routes require Agent authorization.", "enum": self.evaluation_model_policy.as_ref().map(|policy| policy.agent_allowed_evaluation_models()).unwrap_or_default()},
                    "reasoning_effort": crate::model_selection::reasoning_effort_schema(),
                    "task": { "type": "string" },
                    "success_when": {
                        "type": "string",
                        "description": "Completion condition"
                    },
                    "context_scope": {
                        "type": "string",
                        "enum": ["current_session", "mind_only", "blank"],
                        "default": "current_session"
                    },
                    "initial_context": {"type":"object","description":"Snapshot selection: snapshot_id, mind, inbox and optional patch. Requires execution; excludes context_scope."},
                    "execution": {"type":"object","properties":{"profile":{"type":"string","enum":["normal","sealed","independent"]},"workspace_ref":{"type":"string"},"network":{"type":"string","enum":["off","pinned"]}},"required":["profile"],"additionalProperties":false},
                    "mode": {
                        "type": "string",
                        "enum": ["attached", "detached"],
                        "default": "attached"
                    }
                },
                "required": ["task"]
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        use crate::orchestrator::context::cognitive_fork::Fork;
        let mut args: DelegateArgs = serde_json::from_str(arguments)?;
        let raw: serde_json::Value = serde_json::from_str(arguments)?;
        let mut fork = Fork::parse(&raw)?;
        let mut input_hash = None;
        let calling_model = CURRENT_CALLING_MODEL.try_with(Clone::clone).ok().flatten();
        args.model_selection.authorize_delegate(
            &self
                .evaluation_model_policy
                .as_ref()
                .map(|policy| policy.agent_allowed_evaluation_models())
                .unwrap_or_default(),
            calling_model.as_deref(),
        )?;
        if args.task.trim().is_empty() {
            return Err("delegate.task must not be empty".into());
        }
        if !matches!(
            args.context_scope.as_str(),
            "current_session" | "mind_only" | "blank"
        ) {
            return Err(
                format!("Unsupported delegate.context_scope: {}", args.context_scope).into(),
            );
        }
        if !matches!(args.mode.as_str(), "attached" | "detached") {
            return Err(format!("Unsupported delegate.mode: {}", args.mode).into());
        }
        let parent_session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "delegate must be called during Session evaluation")?;
        let parent_context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "delegate is missing the current Context route")?;
        if crate::memory::cognitive_branch::restricted(&parent_context_id)
            || crate::memory::cognitive_branch::restricted(&parent_session_id)
        {
            return Err("Nested delegation unavailable".into());
        }
        let mut suffix = chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or(0)
            .to_string();
        if let Some(spec) = fork.as_mut() {
            use crate::orchestrator::context::cognitive_fork::{InitialContext, Selection};
            crate::memory::fork_workspace::check(&spec.execution)?;
            let principal = CURRENT_PRINCIPAL_ID
                .try_with(Clone::clone)?
                .ok_or("Branch requires a Principal")?;
            let route = CURRENT_CAUSAL_ROUTE
                .try_with(Clone::clone)?
                .ok_or("Missing delegation route")?;
            let attempt = route
                .model_attempt_id
                .as_deref()
                .ok_or("Missing model attempt")?;
            let call = CURRENT_LOGICAL_CALL_ID.try_with(Clone::clone)?;
            suffix = Fork::command_id(
                &parent_context_id,
                &parent_session_id,
                &principal,
                &route.activation_id,
                attempt,
                &call,
            )?;
            let engine = self
                .evaluation_model_policy
                .as_ref()
                .ok_or("ISOLATION_UNAVAILABLE")?;
            let scope = crate::memory::cognitive_snapshot::Scope {
                context_id: parent_context_id.clone(),
                session_id: parent_session_id.clone(),
                principal_id: principal,
            };
            let digest = crate::memory::cognitive_snapshot::hash(b"fork-arguments-v1", &raw)?;
            if let Some(prior) = engine
                .find_event(&parent_context_id, &format!("delegate_request_{suffix}"))
                .await?
            {
                let field = |name: &str| prior.payload.get(name).and_then(|v| v.as_str());
                if prior.topic != "chat/delegate"
                    || field("session_id") != Some(&parent_session_id)
                    || field("principal_id") != Some(&scope.principal_id)
                    || field("fork_arguments") != Some(&digest)
                {
                    return Err("Cognitive command conflict".into());
                }
                let request = crate::memory::cognitive_branch::AuditRequest {
                    delegation_id: format!("delegation_{suffix}"),
                    collection: crate::memory::cognitive_branch::AuditKind::Patch,
                    limit: 1,
                    cursor: None,
                };
                if engine
                    .session_store()
                    .ok_or("SessionStore unavailable")?
                    .get_delegation(&request.delegation_id)
                    .await?
                    .is_some()
                {
                    let page = engine
                        .snapshot_store()?
                        .audit_cognitive_branch(&scope, &request)
                        .await?;
                    return Ok(serde_json::json!({"delegation_id":request.delegation_id,"status":page.status,
                        "child_context_id":page.receipt.context_id,"child_session_id":page.receipt.session_id,
                        "mode":args.mode,"resolved_model":page.receipt.model,"receipt":page.receipt}).to_string());
                }
                self.bus.dispatch_persisted(prior).await?;
                return Ok(serde_json::json!({"delegation_id":request.delegation_id,"status":"queued","mode":args.mode}).to_string());
            }
            input_hash = Some(digest);
            if spec.initial_context.is_none() {
                let view = CURRENT_CONTEXT_VIEW_MANIFEST
                    .try_with(Clone::clone)?
                    .ok_or("Missing delegation View")?;
                let snap = engine
                    .capture_at_invocation(
                        &scope,
                        &view,
                        &format!("implicit:{suffix}"),
                        Some(format!("call_{attempt}")),
                    )
                    .await?;
                let select = |all| {
                    if all {
                        Selection::All { exclude: vec![] }
                    } else {
                        Selection::Only { include: vec![] }
                    }
                };
                spec.initial_context = Some(InitialContext {
                    snapshot_id: snap.snapshot_id,
                    mind: select(args.context_scope != "blank"),
                    inbox: select(args.context_scope == "current_session"),
                    patch: vec![],
                });
            }
            args.context_scope = "initial_context".into();
        }
        let delegation_id = format!("delegation_{suffix}");
        let (child_context_id, child_session_id) = if let Some(spec) = fork.as_ref() {
            crate::memory::cognitive_branch::ids(&suffix, &spec.execution)
        } else {
            (
                format!("delegate-context-{suffix}"),
                format!("delegate-session-{suffix}"),
            )
        };
        let mut payload = vec![
            (
                "model_alias".to_string(),
                serde_json::json!(args.model_selection.model),
            ),
            (
                "reasoning_effort".to_string(),
                serde_json::json!(args.model_selection.reasoning_effort),
            ),
            (
                "context_id".to_string(),
                serde_json::json!(parent_context_id),
            ),
            (
                "session_id".to_string(),
                serde_json::json!(parent_session_id),
            ),
            (
                "parent_context_id".to_string(),
                serde_json::json!(parent_context_id),
            ),
            (
                "parent_session_id".to_string(),
                serde_json::json!(parent_session_id),
            ),
            (
                "delegation_id".to_string(),
                serde_json::json!(delegation_id),
            ),
            (
                "child_context_id".to_string(),
                serde_json::json!(child_context_id),
            ),
            (
                "child_session_id".to_string(),
                serde_json::json!(child_session_id),
            ),
            ("task".to_string(), serde_json::json!(args.task)),
            (
                "success_when".to_string(),
                serde_json::json!(args.success_when),
            ),
            (
                "context_scope".to_string(),
                serde_json::json!(args.context_scope),
            ),
            ("mode".to_string(), serde_json::json!(args.mode)),
            (
                "text".to_string(),
                serde_json::json!("Delegation requested"),
            ),
        ]
        .into_iter()
        .collect::<serde_json::Map<_, _>>();
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        if let Some(id) = causal_route
            .as_ref()
            .and_then(|route| route.model_attempt_id.as_deref())
        {
            payload.insert("model_attempt_id".into(), serde_json::json!(id));
        }
        let resolved_model = args
            .model_selection
            .model
            .as_ref()
            .or(calling_model.as_ref());
        if let Some(principal_id) = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten() {
            payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
        }
        extend_causal_route(&mut payload, causal_route.as_ref());
        if let Some(spec) = fork {
            payload.insert("fork_arguments".into(), serde_json::json!(input_hash));
            payload.insert("cognitive_fork".into(), serde_json::to_value(spec)?);
            payload.insert(
                "fork_call_id".into(),
                serde_json::json!(CURRENT_LOGICAL_CALL_ID.try_with(Clone::clone)?),
            );
        }
        self.bus
            .publish(Event::new(
                format!("delegate_request_{suffix}"),
                format!("Parent-Agent-{parent_session_id}"),
                crate::event::TYPE_AGENT_CALL.to_string(),
                "chat/delegate".to_string(),
                payload,
            ))
            .await?;
        Ok(serde_json::json!({
            "delegation_id": delegation_id,
            "status": "queued",
            "mode": args.mode,
            "resolved_model": resolved_model,
            "child_context_id": child_context_id,
            "child_session_id": child_session_id,
            "guidance": if args.mode == "attached" {
                "The Sub Agent is queued. The Runtime waits for its result before resuming the current Session; do not poll."
            } else {
                "The Sub Agent is queued in the background. The current turn may continue or reply; its completed result will return to the current Session later."
            }
        })
        .to_string())
    }
}

// ==========================================
// 7. ListSkillsTool: conventional automatic skill discovery.
// ==========================================
#[derive(Default)]
pub struct ListSkillsTool {
    pub(in crate::tool) permissions: Option<Arc<PermissionBroker>>,
    #[cfg(test)]
    pub(in crate::tool) roots_override: Option<Vec<PathBuf>>,
}

impl ListSkillsTool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self {
            permissions: Some(permissions),
            #[cfg(test)]
            roots_override: None,
        }
    }

    #[cfg(test)]
    pub fn with_roots_for_test(mut self, roots: Vec<PathBuf>) -> Self {
        self.roots_override = Some(roots);
        self
    }
}

pub struct ListSecretsTool {
    pub(in crate::tool) secret_store: Arc<crate::secret_store::SecretStore>,
    pub(in crate::tool) session_store: Option<Arc<dyn SessionStore>>,
    pub(in crate::tool) thread_store: Option<Arc<dyn ThreadStore>>,
    pub(in crate::tool) target_store: Option<Arc<dyn ExecutionTargetStore>>,
    pub(in crate::tool) target_authorizations: Option<Arc<dyn ExecutionTargetAuthorizationStore>>,
}

impl ListSecretsTool {
    pub fn new(secret_store: Arc<crate::secret_store::SecretStore>) -> Self {
        Self {
            secret_store,
            session_store: None,
            thread_store: None,
            target_store: None,
            target_authorizations: None,
        }
    }

    pub fn with_target_scope(
        mut self,
        session_store: Arc<dyn SessionStore>,
        thread_store: Arc<dyn ThreadStore>,
        target_store: Arc<dyn ExecutionTargetStore>,
        target_authorizations: Arc<dyn ExecutionTargetAuthorizationStore>,
    ) -> Self {
        self.session_store = Some(session_store);
        self.thread_store = Some(thread_store);
        self.target_store = Some(target_store);
        self.target_authorizations = Some(target_authorizations);
        self
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ListSecretsArgs {
    pub(in crate::tool) target: Option<String>,
}

#[async_trait::async_trait]
impl Tool for ListSecretsTool {
    fn name(&self) -> &str {
        "list_secrets"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "List Secret Store alias names and scopes (never returns values); pass aliases via exec requested_permissions.secret_env.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Target ID"
                    }
                },
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: ListSecretsArgs = if arguments.trim().is_empty() {
            ListSecretsArgs::default()
        } else {
            serde_json::from_str(arguments)?
        };
        let context_id = CURRENT_CONTEXT_ID.try_with(Clone::clone).ok();
        let session_id = CURRENT_SESSION_ID.try_with(Clone::clone).ok();
        let objective_id = CURRENT_OBJECTIVE_ID.try_with(Clone::clone).ok().flatten();
        let execution_job = CURRENT_EXECUTION_JOB.try_with(Clone::clone).ok().flatten();
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        let principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();

        let thread = match (causal_route.as_ref(), self.thread_store.as_ref()) {
            (Some(route), Some(store)) => store.get_thread(&route.thread_id).await?,
            _ => None,
        };
        let session = match (session_id.as_deref(), self.session_store.as_ref()) {
            (Some(id), Some(store)) => store.get_session(id).await?,
            _ => None,
        };

        let resolved_target_id = if let Some(explicit) = args.target {
            if explicit.trim().is_empty() {
                return Err("list_secrets.target must not be empty".into());
            }
            if let Some(target_store) = self.target_store.as_ref() {
                let target = target_store
                    .get_execution_target(&explicit)
                    .await?
                    .ok_or_else(|| format!("Execution Target '{explicit}' does not exist"))?;
                crate::execution_target::ensure_target_authorized_for_principal(
                    &target,
                    principal_id.as_deref(),
                )?;
                if let (Some(owner), Some(authorizations)) = (
                    target.owner_principal_id.as_deref(),
                    self.target_authorizations.as_ref(),
                ) {
                    if authorizations
                        .has_execution_target_authorization_history(&target.id)
                        .await?
                    {
                        let agent_id = thread
                            .as_ref()
                            .map(|record| record.agent_id.as_str())
                            .or_else(|| session.as_ref().map(|record| record.agent_id.as_str()));
                        let ctx_id = context_id
                            .as_deref()
                            .or_else(|| thread.as_ref().map(|record| record.context_id.as_str()))
                            .or_else(|| session.as_ref().map(|record| record.context_id.as_str()));
                        let tid = causal_route
                            .as_ref()
                            .map(|route| route.thread_id.as_str())
                            .or_else(|| thread.as_ref().map(|record| record.id.as_str()));
                        let authorized = match (agent_id, ctx_id, tid) {
                            (Some(agent_id), Some(ctx_id), Some(tid)) => {
                                authorizations
                                    .has_active_execution_target_authorization(
                                        &target.id, owner, agent_id, ctx_id, tid,
                                    )
                                    .await?
                            }
                            _ => false,
                        };
                        if !authorized {
                            return Err(format!(
                                "Execution Target '{}' is in scoped authorization mode, but the current Agent/Context/Thread has no valid authorization",
                                target.id
                            )
                            .into());
                        }
                    }
                }
            }
            Some(explicit)
        } else if let Some(job_target) = execution_job.as_ref().map(|job| job.target_id.clone()) {
            Some(job_target)
        } else if let Some(thread_target) =
            thread.as_ref().and_then(|record| record.target_id.clone())
        {
            Some(thread_target)
        } else if let Some(session_target) = session
            .as_ref()
            .and_then(|record| record.default_target_id.clone())
        {
            Some(session_target)
        } else if let Some(target_store) = self.target_store.as_ref() {
            match target_store
                .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
                .await?
            {
                Some(local)
                    if local.status.accepts_jobs()
                        && local.capabilities.iter().any(|name| name == "exec") =>
                {
                    Some(local.id)
                }
                _ => None,
            }
        } else {
            None
        };

        let secrets = self
            .secret_store
            .list_authorized(crate::secret_store::SecretUseContext {
                context_id: context_id.as_deref(),
                session_id: session_id.as_deref(),
                objective_id: objective_id.as_deref(),
                target_id: resolved_target_id.as_deref(),
            })?;
        Ok(crate::local_time::localized_runtime_json(serde_json::json!({
            "status": if secrets.is_empty() { "empty" } else { "ok" },
            "target_id": resolved_target_id,
            "secrets": secrets,
            "value_backend": self.secret_store.backend_id(),
            "guidance": "This contains aliases only. Do not request, read, or echo values; put the required aliases in exec.requested_permissions.secret_env."
        }))
        .to_string())
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(in crate::tool) struct SkillCatalogEntry {
    pub(in crate::tool) name: String,
    pub(in crate::tool) description: String,
    pub(in crate::tool) path: String,
    pub(in crate::tool) target_id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(in crate::tool) struct ScannedSkillRoot {
    pub(in crate::tool) path: String,
    pub(in crate::tool) exists: bool,
    pub(in crate::tool) readable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(in crate::tool) error: Option<String>,
}

pub(in crate::tool) fn unquote_frontmatter_value(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

pub(in crate::tool) fn parse_skill_frontmatter(
    default_name: &str,
    content: &str,
) -> (String, String) {
    let mut name = default_name.to_string();
    let mut description = "No detailed description".to_string();
    let Some(stripped) = content.strip_prefix("---") else {
        return (name, description);
    };
    let Some(end_idx) = stripped.find("---") else {
        return (name, description);
    };
    let lines = stripped[..end_idx].lines().collect::<Vec<_>>();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let Some((raw_key, raw_value)) = line.split_once(':') else {
            index += 1;
            continue;
        };
        let key = raw_key.trim();
        let value = raw_value.trim();
        if key == "name" {
            let parsed = unquote_frontmatter_value(value);
            if !parsed.is_empty() {
                name = parsed;
            }
        } else if key == "description" {
            if value == ">" || value == "|-" || value == "|" || value == ">-" {
                let literal = value.starts_with('|');
                let mut parts = Vec::new();
                index += 1;
                while index < lines.len() {
                    let continuation = lines[index];
                    if continuation.trim().is_empty() {
                        index += 1;
                        continue;
                    }
                    if !continuation.starts_with(' ') && !continuation.starts_with('\t') {
                        index -= 1;
                        break;
                    }
                    parts.push(continuation.trim());
                    index += 1;
                }
                let parsed = if literal {
                    parts.join("\n")
                } else {
                    parts.join(" ")
                };
                if !parsed.is_empty() {
                    description = parsed;
                }
            } else {
                let parsed = unquote_frontmatter_value(value);
                if !parsed.is_empty() {
                    description = parsed;
                }
            }
        }
        index += 1;
    }
    (name, description)
}

pub(in crate::tool) async fn discover_skills_in_roots(
    roots: &[PathBuf],
    target_id: &str,
    permissions: Option<&PermissionBroker>,
) -> Result<(Vec<SkillCatalogEntry>, Vec<ScannedSkillRoot>), Box<dyn std::error::Error + Send + Sync>>
{
    let mut skills = Vec::new();
    let mut scanned_roots = Vec::new();
    for skills_dir in roots {
        let root_display = skills_dir.to_string_lossy().into_owned();
        if let Some(broker) = permissions {
            match broker
                .profile()
                .inspect_path(&root_display, FilesystemAccess::Read)
            {
                Ok(crate::permission::PathDecision::Allowed(_)) => {}
                Ok(crate::permission::PathDecision::Denied(reason)) => {
                    scanned_roots.push(ScannedSkillRoot {
                        path: root_display,
                        exists: skills_dir.exists(),
                        readable: false,
                        error: Some(reason),
                    });
                    continue;
                }
                Ok(crate::permission::PathDecision::NeedsApproval { .. }) => {
                    scanned_roots.push(ScannedSkillRoot {
                        path: root_display,
                        exists: skills_dir.exists(),
                        readable: false,
                        error: Some(
                            "path is outside configured read_roots for this Target".to_string(),
                        ),
                    });
                    continue;
                }
                Err(error) => {
                    scanned_roots.push(ScannedSkillRoot {
                        path: root_display,
                        exists: false,
                        readable: false,
                        error: Some(error.to_string()),
                    });
                    continue;
                }
            }
        }
        if !skills_dir.exists() {
            scanned_roots.push(ScannedSkillRoot {
                path: root_display,
                exists: false,
                readable: false,
                error: None,
            });
            continue;
        }
        let mut entries = match tokio::fs::read_dir(skills_dir).await {
            Ok(entries) => entries,
            Err(error) => {
                scanned_roots.push(ScannedSkillRoot {
                    path: root_display,
                    exists: true,
                    readable: false,
                    error: Some(error.to_string()),
                });
                continue;
            }
        };
        let mut root_record = ScannedSkillRoot {
            path: root_display,
            exists: true,
            readable: true,
            error: None,
        };
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let skill_md_path = path.join("SKILL.md");
            if !skill_md_path.exists() {
                continue;
            }
            let skill_md_display = skill_md_path.to_string_lossy().into_owned();
            if let Some(broker) = permissions {
                match broker
                    .profile()
                    .inspect_path(&skill_md_display, FilesystemAccess::Read)
                {
                    Ok(crate::permission::PathDecision::Allowed(_)) => {}
                    Ok(crate::permission::PathDecision::Denied(reason)) => {
                        if root_record.error.is_none() {
                            root_record.error =
                                Some(format!("skipped '{}': {reason}", skill_md_path.display()));
                        }
                        continue;
                    }
                    Ok(crate::permission::PathDecision::NeedsApproval { .. }) => {
                        if root_record.error.is_none() {
                            root_record.error = Some(format!(
                                "skipped '{}': path is outside configured read_roots",
                                skill_md_path.display()
                            ));
                        }
                        continue;
                    }
                    Err(error) => {
                        if root_record.error.is_none() {
                            root_record.error =
                                Some(format!("skipped '{}': {error}", skill_md_path.display()));
                        }
                        continue;
                    }
                }
            }
            let content = match tokio::fs::read_to_string(&skill_md_path).await {
                Ok(content) => content,
                Err(error) => {
                    if root_record.error.is_none() {
                        root_record.error = Some(format!(
                            "failed to read '{}': {error}",
                            skill_md_path.display()
                        ));
                    }
                    continue;
                }
            };
            let default_name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("unknown");
            let (name, description) = parse_skill_frontmatter(default_name, &content);
            skills.push(SkillCatalogEntry {
                name,
                description,
                path: skill_md_display,
                target_id: target_id.to_string(),
            });
        }
        scanned_roots.push(root_record);
    }
    skills.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok((skills, scanned_roots))
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ListSkillsArgs {}

#[async_trait::async_trait]
impl Tool for ListSkillsTool {
    fn name(&self) -> &str {
        "list_skills"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::TargetInspection
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        let params_json = serde_json::json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        });

        ToolDefinition {
            name: "list_skills".to_string(),
            description: "Discover installed Skill names/descriptions/paths on active Target (read only relevant SKILL.md; never preload all).".to_string(),
            parameters: params_json,
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let _: ListSkillsArgs = if arguments.trim().is_empty() {
            ListSkillsArgs::default()
        } else {
            serde_json::from_str(arguments)?
        };
        let target_id = CURRENT_EXECUTION_TARGET_ID
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .or_else(|| {
                CURRENT_EXECUTION_JOB
                    .try_with(Clone::clone)
                    .ok()
                    .flatten()
                    .map(|job| job.target_id)
            })
            .unwrap_or_else(|| crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string());

        let mut paths_to_scan = Vec::new();
        #[cfg(test)]
        if let Some(roots) = self.roots_override.as_ref() {
            paths_to_scan.extend(roots.iter().cloned());
        }
        if paths_to_scan.is_empty() {
            let home = std::env::var_os("HOME").filter(|value| !value.is_empty());
            #[cfg(windows)]
            let home = home.or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()));
            if let Some(home) = home {
                let home_path = Path::new(&home);
                paths_to_scan.push(home_path.join(".agents").join("skills"));
                paths_to_scan.push(home_path.join(".morphz").join("skills"));
            }
        }
        let (skills, scanned_roots) =
            discover_skills_in_roots(&paths_to_scan, &target_id, self.permissions.as_deref())
                .await?;
        let has_root_error = scanned_roots.iter().any(|root| root.error.is_some());
        let status = if paths_to_scan.is_empty() {
            "home_unavailable"
        } else if !skills.is_empty() && has_root_error {
            "partial"
        } else if !skills.is_empty() {
            "ok"
        } else if has_root_error {
            "unreadable"
        } else {
            "empty"
        };
        let guidance = match status {
            "home_unavailable" => format!(
                "HOME is not configured on Target '{target_id}', so Skill directories cannot be located."
            ),
            "partial" => format!(
                "Some Skill directories on Target '{target_id}' were unreadable, while {} Skill(s) were discovered. Use read with target='{target_id}' on SKILL.md and keep execution on the same Target.",
                skills.len()
            ),
            "ok" => format!(
                "Select the item most relevant to the current intent and use read with target='{target_id}' on its SKILL.md path. Keep discovery, reading, and execution on Target '{target_id}'. Do not preload every Skill."
            ),
            "unreadable" => format!(
                "Skill directories on Target '{target_id}' could not be scanned due to filesystem or permission errors (see scanned_roots); this does not prove no Skills are installed."
            ),
            _ => format!(
                "No Skills were found in scanned_roots on Target '{target_id}'. Claim that a capability is missing only if the direct tools in this turn also cannot satisfy the intent."
            ),
        };
        Ok(serde_json::json!({
            "status": status,
            "target_id": target_id,
            "scanned_roots": scanned_roots,
            "skills": skills,
            "guidance": guidance,
        })
        .to_string())
    }
}

pub(in crate::tool) fn tail_chars(s: &str, max_chars: usize) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s.to_string();
    }
    let tail: String = s.chars().skip(total - max_chars).collect();
    format!(
        "... [first {} characters omitted]\n{}",
        total - max_chars,
        tail
    )
}
