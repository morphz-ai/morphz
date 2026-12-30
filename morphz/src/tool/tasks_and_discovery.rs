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
    snapshot_forks: bool,
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) evaluation_model_policy: Option<Arc<ContextEngine>>,
}

impl DelegateTool {
    pub fn new(bus: Arc<InMemoryEventBus>) -> Self {
        Self {
            bus,
            evaluation_model_policy: None,
            snapshot_forks: true,
        }
    }

    pub(crate) fn with_snapshot_forks(mut self, enabled: bool) -> Self {
        self.snapshot_forks = enabled;
        self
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
        let mut def = ToolDefinition {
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
                    "mode": {
                        "type": "string",
                        "enum": ["attached", "detached"],
                        "default": "attached"
                    }
                },
                "required": ["task"]
            }),
        };
        if self.snapshot_forks
            && self
                .evaluation_model_policy
                .as_ref()
                .is_some_and(|e| e.versions.is_some())
        {
            def.description = def.description.replace(
                "shares workspace/filesystem/permissions with parent",
                "shares workspace unless sealed",
            );
            let props = &mut def.parameters["properties"];
            if let Some(scope) = props["context_scope"].as_object_mut() {
                scope.remove("default");
            }
            let ids = serde_json::json!({"type":"array","items":{"type":"string"}});
            let pick = serde_json::json!({"type":"object","properties":{"base":{"type":"string","enum":["all","only"]},"include":ids,"exclude":ids},"required":["base"],"additionalProperties":false});
            props["initial_context"] = serde_json::json!({"type":"object","description":"Replaces context_scope. context_snapshot ID; all may exclude, only requires include. execution.profile=sealed (private cognition) or normal (shared workspace).","properties":{"snapshot_id":{"type":"string"},"mind":pick,"inbox":pick,"patch":{"type":"array","items":{"type":"object","description":"op: add_frame, replace_frame (expected_revision), remove_frame, relate, unrelate, append_observation."}}},"required":["snapshot_id","mind","inbox"],"additionalProperties":false});
            props["execution"] = serde_json::json!({"type":"object","properties":{"profile":{"type":"string","enum":["sealed","normal"]},"max_rounds":{"type":"integer","minimum":1},"timeout_secs":{"type":"integer","minimum":1}},"required":["profile"],"additionalProperties":false});
            props["task"]["description"]=serde_json::json!("History: new input or @original. normal uses authorized live tools and returns via delegate; sealed uses context_snapshot.result.");
            props["execution"]["description"] =
                serde_json::json!("max_rounds, timeout_secs and files apply only to sealed.");
            props["execution"]["properties"]["files"] = serde_json::json!({"type":"array","description":"Sealed read-only files, relative to caller's local workspace.","items":{"type":"object","properties":{"path":{"type":"string"},"sha256":{"type":"string","pattern":"^[0-9a-fA-F]{64}$"}},"required":["path","sha256"],"additionalProperties":false}});
        }
        def
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        use crate::orchestrator::context::cognitive_version::sealed;
        let fork = if sealed::explicit(arguments) {
            if !self.snapshot_forks {
                return Err("This tool profile supports delegate via context_scope only".into());
            }
            let (spec, implicit) = sealed::Spec::parse(arguments)?;
            let runtime = self
                .evaluation_model_policy
                .as_ref()
                .and_then(|e| e.fork_dispatch.get())
                .and_then(|w| w.upgrade())
                .ok_or("cognitive fork unavailable")?;
            let key = CURRENT_FORK_CALL
                .try_with(Clone::clone)
                .map_err(|_| "missing durable delegate call identity")?;
            Some((runtime, spec, key, implicit))
        } else {
            None
        };
        let mut args: DelegateArgs = serde_json::from_str(arguments)?;
        if args.task.trim() == crate::orchestrator::context::cognitive_version::historical::ORIGINAL
            && fork.as_ref().is_none_or(|(_, _, _, implicit)| *implicit)
        {
            return Err("@original requires an explicit historical snapshot".into());
        }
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
        // Profiles change the storage route, never the durable call identity.
        let suffix = if let Some((_, _, key, _)) = &fork {
            sealed::suffix(&parent_context_id, &parent_session_id, key)?
        } else {
            // A clock tick is not unique across parallel delegate calls (or
            // processes). Keep decimal suffixes for the original routes.
            let mut nonce = [0u8; 16];
            getrandom::fill(&mut nonce).map_err(|_| "could not allocate delegation id")?;
            u128::from_be_bytes(nonce).to_string()
        };
        let delegation_id = format!("delegation_{suffix}");
        let child = if fork
            .as_ref()
            .is_some_and(|(_, spec, _, _)| spec.execution.profile == "normal")
        {
            sealed::writable_suffix(&suffix)?
        } else {
            suffix.clone()
        };
        let child_context_id = format!("delegate-context-{child}");
        let child_session_id = format!("delegate-session-{child}");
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
        if let Some((runtime, mut spec, key, implicit)) = fork {
            if implicit {
                let owner = crate::orchestrator::context::cognitive_version::snapshot::Owner {
                    session: parent_session_id.clone(),
                    context: parent_context_id.clone(),
                    principal: CURRENT_PRINCIPAL_ID
                        .try_with(Clone::clone)?
                        .ok_or("missing principal")?,
                };
                let view = crate::tool::CURRENT_CONTEXT_VIEW_MANIFEST
                    .try_with(Clone::clone)?
                    .ok_or("missing request view")?;
                spec.initial_context.snapshot_id = self
                    .evaluation_model_policy
                    .as_ref()
                    .and_then(|c| c.versions.as_ref())
                    .ok_or("fork disabled")?
                    .capture_snapshot(&owner, Some(&view), Some(&format!("delegate:{key}")))
                    .await?
                    .snapshot_id;
            }
            payload.insert(
                "context_scope".to_owned(),
                serde_json::json!(if spec.execution.profile == "normal" {
                    "cognitive_normal"
                } else {
                    "cognitive_sealed"
                }),
            );
            let request = Event::new(
                format!("delegate_request_{suffix}"),
                format!("Parent-Agent-{parent_session_id}"),
                "cognitive_fork".into(),
                "chat/delegate".into(),
                payload,
            );
            return runtime.admit_fork(request, spec).await;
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
    roots_override: Option<Vec<PathBuf>>,
    workspace_scope: Option<PathBuf>,
    scans: std::sync::Mutex<std::collections::VecDeque<SkillScan>>,
}

impl ListSkillsTool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn new_with_permissions(permissions: Arc<PermissionBroker>) -> Self {
        Self {
            permissions: Some(permissions),
            ..Self::default()
        }
    }

    /// Discover only task-supplied Skills, even under Full Access. An explicit
    /// root replaces the default pair (e.g. Harbor's nested project).
    pub(crate) fn workspace_only(mut self, task_dir: Option<&Path>) -> Result<Self, String> {
        let workspace = &self
            .permissions
            .as_ref()
            .ok_or("Missing Skill workspace")?
            .profile()
            .workspace_root;
        self.workspace_scope = Some(workspace.clone());
        self.roots_override = Some(if let Some(dir) = task_dir {
            let resolved = workspace
                .join(dir)
                .canonicalize()
                .map_err(|error| format!("Cannot resolve task Skill directory: {error}"))?;
            if !resolved.starts_with(workspace) || !resolved.is_dir() || resolved == *workspace {
                return Err(
                    "tools.task_skills_dir must be a directory inside the workspace".into(),
                );
            }
            vec![resolved]
        } else {
            vec![
                workspace.join(".agents/skills"),
                workspace.join(".morphz/skills"),
            ]
        });
        Ok(self)
    }

    #[cfg(test)]
    pub fn with_roots_for_test(mut self, roots: Vec<PathBuf>) -> Self {
        self.roots_override = Some(roots);
        self
    }
}

#[allow(clippy::too_many_arguments)]
async fn resolve_secret_target_id(
    explicit_target: Option<String>,
    tool_name: &str,
    session_store: Option<&Arc<dyn SessionStore>>,
    thread_store: Option<&Arc<dyn ThreadStore>>,
    target_store: Option<&Arc<dyn ExecutionTargetStore>>,
    target_authorizations: Option<&Arc<dyn ExecutionTargetAuthorizationStore>>,
    context_id: Option<&str>,
    session_id: Option<&str>,
    execution_job: Option<&ToolExecutionJobContext>,
    causal_route: Option<&ToolCausalRoute>,
    principal_id: Option<&str>,
) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
    let thread = match (causal_route, thread_store) {
        (Some(route), Some(store)) => store.get_thread(&route.thread_id).await?,
        _ => None,
    };
    let session = match (session_id, session_store) {
        (Some(id), Some(store)) => store.get_session(id).await?,
        _ => None,
    };

    if let Some(explicit) = explicit_target {
        if explicit.trim().is_empty() {
            return Err(format!("{tool_name}.target must not be empty").into());
        }
        if let Some(target_store) = target_store {
            let target = target_store
                .get_execution_target(&explicit)
                .await?
                .ok_or_else(|| format!("Execution Target '{explicit}' does not exist"))?;
            crate::execution_target::ensure_target_authorized_for_principal(&target, principal_id)?;
            if let (Some(owner), Some(authorizations)) =
                (target.owner_principal_id.as_deref(), target_authorizations)
            {
                if authorizations
                    .has_execution_target_authorization_history(&target.id)
                    .await?
                {
                    let agent_id = thread
                        .as_ref()
                        .map(|record| record.agent_id.as_str())
                        .or_else(|| session.as_ref().map(|record| record.agent_id.as_str()));
                    let ctx_id = context_id
                        .or_else(|| thread.as_ref().map(|record| record.context_id.as_str()))
                        .or_else(|| session.as_ref().map(|record| record.context_id.as_str()));
                    let tid = causal_route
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
        Ok(Some(explicit))
    } else if let Some(job_target) = execution_job.map(|job| job.target_id.clone()) {
        Ok(Some(job_target))
    } else if let Some(thread_target) = thread.as_ref().and_then(|record| record.target_id.clone())
    {
        Ok(Some(thread_target))
    } else if let Some(session_target) = session
        .as_ref()
        .and_then(|record| record.default_target_id.clone())
    {
        Ok(Some(session_target))
    } else if let Some(target_store) = target_store {
        match target_store
            .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
            .await?
        {
            Some(local)
                if local.status.accepts_jobs()
                    && local.capabilities.iter().any(|name| name == "exec") =>
            {
                Ok(Some(local.id))
            }
            _ => Ok(None),
        }
    } else {
        Ok(None)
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
            description: "List Secret Store alias names and scopes (never returns values); pass aliases via exec requested_permissions.secret_env. If a required secret is missing or needs rotation, call request_secret so the user can enter it securely in Keychain instead of pasting plaintext in chat.".to_string(),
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

        let resolved_target_id = resolve_secret_target_id(
            args.target,
            "list_secrets",
            self.session_store.as_ref(),
            self.thread_store.as_ref(),
            self.target_store.as_ref(),
            self.target_authorizations.as_ref(),
            context_id.as_deref(),
            session_id.as_deref(),
            execution_job.as_ref(),
            causal_route.as_ref(),
            principal_id.as_deref(),
        )
        .await?;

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
            "guidance": "This contains aliases only. Do not request, read, or echo values; put the required aliases in exec.requested_permissions.secret_env. If a required secret is missing, call request_secret."
        }))
        .to_string())
    }
}

pub struct RequestSecretTool {
    pub(in crate::tool) secret_store: Arc<crate::secret_store::SecretStore>,
    pub(in crate::tool) session_store: Option<Arc<dyn SessionStore>>,
    pub(in crate::tool) thread_store: Option<Arc<dyn ThreadStore>>,
    pub(in crate::tool) target_store: Option<Arc<dyn ExecutionTargetStore>>,
    pub(in crate::tool) target_authorizations: Option<Arc<dyn ExecutionTargetAuthorizationStore>>,
}

impl RequestSecretTool {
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

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct RequestSecretArgs {
    pub(in crate::tool) name: String,
    pub(in crate::tool) reason: String,
    pub(in crate::tool) label: Option<String>,
    pub(in crate::tool) kind: Option<String>,
    #[allow(dead_code)]
    pub(in crate::tool) suggested_scope: Option<crate::secret_store::SecretScopeKind>,
    #[allow(dead_code)]
    pub(in crate::tool) replace_existing: Option<bool>,
    pub(in crate::tool) target: Option<String>,
}

fn validate_request_secret_args(
    args: &RequestSecretArgs,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    crate::secret_store::validate_secret_name(args.name.trim())?;
    let reason = args.reason.trim();
    if reason.is_empty() {
        return Err("request_secret.reason must not be empty".into());
    }
    if reason.chars().count() > 500 {
        return Err("request_secret.reason must be at most 500 characters".into());
    }
    if let Some(label) = args.label.as_deref() {
        if label.trim().chars().count() > 120 {
            return Err("request_secret.label must be at most 120 characters".into());
        }
    }
    if let Some(kind) = args.kind.as_deref() {
        if !matches!(
            kind.trim(),
            "api_key" | "password" | "token" | "private_key" | "other"
        ) {
            return Err(
                "request_secret.kind must be one of api_key, password, token, private_key, other"
                    .into(),
            );
        }
    }
    if let Some(target) = args.target.as_deref() {
        if target.trim().is_empty() {
            return Err("request_secret.target must not be empty".into());
        }
    }
    Ok(())
}

#[async_trait::async_trait]
impl Tool for RequestSecretTool {
    fn name(&self) -> &str {
        crate::approval::REQUEST_SECRET_TOOL_NAME
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::RuntimeHost
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().to_string(),
            description: "Ask the user to securely enter a missing or expired API key, password, token, or private key via the trusted Morphz Keychain card. NEVER ask the user to paste plaintext secrets in chat. Suspends until the user saves the secret and approves once or denies; never returns secret values.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,127}$",
                        "description": "Secret Store environment variable alias name (e.g. OPENAI_API_KEY)"
                    },
                    "reason": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 500,
                        "description": "Why this secret is needed (shown to the user)"
                    },
                    "label": {
                        "type": "string",
                        "maxLength": 120,
                        "description": "Optional human-friendly title"
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["api_key", "password", "token", "private_key", "other"],
                        "description": "Optional secret category"
                    },
                    "suggested_scope": {
                        "type": "string",
                        "enum": ["runtime", "context", "session", "objective", "execution_target"],
                        "description": "Suggested Secret Store scope (defaults to session)"
                    },
                    "replace_existing": {
                        "type": "boolean",
                        "description": "Whether the user should replace an existing key value"
                    },
                    "target": {
                        "type": "string",
                        "description": "Optional execution target ID when requesting a target-scoped secret"
                    }
                },
                "required": ["name", "reason"],
                "additionalProperties": false
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, Box<dyn std::error::Error + Send + Sync>> {
        let args: RequestSecretArgs = serde_json::from_str(arguments)?;
        validate_request_secret_args(&args)?;
        Ok(Some(ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: crate::approval::REQUEST_SECRET_TOOL_NAME.to_string(),
                operation: crate::approval::REQUEST_SECRET_OPERATION.to_string(),
                target: Some(PathBuf::from(args.name.trim())),
            },
            requested: CapabilityDelta::default(),
            justification: args.reason.trim().to_string(),
            requested_scope: ApprovalScope::Once,
        }))
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: RequestSecretArgs = serde_json::from_str(arguments)?;
        validate_request_secret_args(&args)?;
        let name = args.name.trim();
        let context_id = CURRENT_CONTEXT_ID.try_with(Clone::clone).ok();
        let session_id = CURRENT_SESSION_ID.try_with(Clone::clone).ok();
        let objective_id = CURRENT_OBJECTIVE_ID.try_with(Clone::clone).ok().flatten();
        let execution_job = CURRENT_EXECUTION_JOB.try_with(Clone::clone).ok().flatten();
        let causal_route = CURRENT_CAUSAL_ROUTE.try_with(Clone::clone).ok().flatten();
        let principal_id = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();

        let resolved_target_id = resolve_secret_target_id(
            args.target,
            "request_secret",
            self.session_store.as_ref(),
            self.thread_store.as_ref(),
            self.target_store.as_ref(),
            self.target_authorizations.as_ref(),
            context_id.as_deref(),
            session_id.as_deref(),
            execution_job.as_ref(),
            causal_route.as_ref(),
            principal_id.as_deref(),
        )
        .await?;

        let availability = self.secret_store.check_availability(
            name,
            crate::secret_store::SecretUseContext {
                context_id: context_id.as_deref(),
                session_id: session_id.as_deref(),
                objective_id: objective_id.as_deref(),
                target_id: resolved_target_id.as_deref(),
            },
        )?;
        let payload = match availability {
            crate::secret_store::SecretAvailability::Managed(meta) => serde_json::json!({
                "status": "provided",
                "name": meta.name,
                "secret_ref": meta.secret_ref,
                "scope_kind": meta.scope_kind,
                "scope_id": meta.scope_id,
                "value_backend": meta.value_backend,
                "guidance": "Secret is now stored in the Secret Store. Never request, read, or echo its value; reference only the alias name in exec.requested_permissions.secret_env."
            }),
            crate::secret_store::SecretAvailability::BootstrapEnv => serde_json::json!({
                "status": "provided",
                "name": name,
                "source": "process_env",
                "guidance": "Secret alias is available in the host environment. Reference only the alias name in exec.requested_permissions.secret_env."
            }),
            crate::secret_store::SecretAvailability::OutOfScope { scope_kind } => {
                serde_json::json!({
                    "status": "scope_mismatch",
                    "name": name,
                    "existing_scope_kind": scope_kind,
                    "guidance": "A secret with this alias exists, but its scope does not authorize the current Session/Context/Target. Ask the user to adjust its scope in Keychain or use the authorized scope."
                })
            }
            crate::secret_store::SecretAvailability::Missing => serde_json::json!({
                "status": "missing",
                "name": name,
                "guidance": "The request was approved, but no secret value with this alias was saved in the Secret Store yet. Do not ask for plaintext in chat."
            }),
        };
        Ok(crate::local_time::localized_runtime_json(payload).to_string())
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

// A Skill page may encounter thousands of non-Skill entries. Keep the directory
// handle, not a materialized catalog or a list of previously inspected names.
#[derive(Default)]
struct SkillPosition {
    root: usize,
    directory: Option<(String, tokio::fs::ReadDir)>,
}

struct SkillScan {
    token: String,
    created: std::time::Instant,
    scope: resource_read::ReadScope,
    roots: Vec<(PathBuf, bool)>,
    position: SkillPosition,
}

#[cfg(test)]
pub(in crate::tool) async fn discover_skills_in_roots(
    roots: &[PathBuf],
    target_id: &str,
    permissions: Option<&PermissionBroker>,
) -> Result<(Vec<SkillCatalogEntry>, Vec<ScannedSkillRoot>), Box<dyn std::error::Error + Send + Sync>>
{
    let classified: Vec<(PathBuf, bool)> = roots.iter().map(|r| (r.clone(), false)).collect();
    discover_skills_in_classified_roots(
        &classified,
        target_id,
        permissions,
        None,
        &mut SkillPosition::default(),
    )
    .await
}

async fn discover_skills_in_classified_roots(
    roots: &[(PathBuf, bool)],
    target_id: &str,
    permissions: Option<&PermissionBroker>,
    workspace: Option<&Path>,
    position: &mut SkillPosition,
) -> Result<(Vec<SkillCatalogEntry>, Vec<ScannedSkillRoot>), Box<dyn std::error::Error + Send + Sync>>
{
    let mut skills = Vec::new();
    let mut scanned_roots = Vec::new();
    let mut inspected = 0;
    let mut bytes = 0;
    for (index, (skills_dir, trusted_bundled)) in roots.iter().enumerate().skip(position.root) {
        let resume = position.directory.take();
        position.root = index + 1;
        let root_display = skills_dir.to_string_lossy().into_owned();
        if let Some(workspace) = workspace {
            if !skills_dir.exists() {
                continue;
            }
            if !skills_dir.canonicalize()?.starts_with(workspace) {
                return Err("Task Skill root escapes the workspace".into());
            }
        }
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
                Ok(crate::permission::PathDecision::NeedsApproval { .. }) if *trusted_bundled => {}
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
        let Ok(meta) = skills_dir.metadata() else {
            return Err("Cannot validate Skill directory".into());
        };
        let stamp = resource_read::file_stamp(&meta).1;
        let mut entries = if let Some((previous, entries)) = resume {
            if previous != stamp {
                return Err("Skill directory changed. Restart list_skills without a cursor".into());
            }
            entries
        } else {
            match tokio::fs::read_dir(skills_dir).await {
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
            }
        };
        let mut root_record = ScannedSkillRoot {
            path: root_display,
            exists: true,
            readable: true,
            error: None,
        };
        loop {
            if inspected >= 256 || skills.len() >= 48 || bytes >= 24 * 1024 {
                position.root = index;
                position.directory = Some((stamp, entries));
                break;
            }
            let Some(entry) = entries.next_entry().await? else {
                break;
            };
            inspected += 1;
            let path = entry.path();
            if !path.is_dir() || (workspace.is_some() && !entry.file_type().await?.is_dir()) {
                continue;
            }
            let skill_md_path = path.join("SKILL.md");
            if !skill_md_path.is_file() {
                continue;
            }
            if let Some(workspace) = workspace {
                if skill_md_path.is_symlink()
                    || !skill_md_path.canonicalize()?.starts_with(workspace)
                {
                    root_record.error = Some("Skipped Skill outside task discovery scope".into());
                    continue;
                }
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
                    Ok(crate::permission::PathDecision::NeedsApproval { .. })
                        if *trusted_bundled => {}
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
            // Only the frontmatter belongs in discovery. The selected body
            // is opened separately by the ordinary authorized read tool.
            let content = match read_skill_header(&skill_md_path).await {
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
            bytes += name.len() + description.len() + skill_md_display.len() + target_id.len();
            skills.push(SkillCatalogEntry {
                name,
                description,
                path: skill_md_display,
                target_id: target_id.to_string(),
            });
        }
        scanned_roots.push(root_record);
        if position.directory.is_some() {
            break;
        }
    }
    skills.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok((skills, scanned_roots))
}

async fn read_skill_header(path: &Path) -> std::io::Result<String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let file = tokio::fs::File::open(path).await?;
    let mut reader = BufReader::new(file.take(16 * 1024));
    let mut header = String::new();
    loop {
        let offset = header.len();
        if reader.read_line(&mut header).await? == 0 {
            break;
        }
        let delimiter = header[offset..].trim_end() == "---";
        if (offset == 0 && !delimiter) || (offset > 0 && delimiter) {
            break;
        }
    }
    Ok(header)
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ListSkillsArgs {
    cursor: Option<String>,
}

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
            "properties": {"cursor":{"type":"string","description":"Use next to continue discovery"}},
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
        let args: ListSkillsArgs = if arguments.trim().is_empty() {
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

        let mut paths_to_scan: Vec<(PathBuf, bool)> = Vec::new();
        let push_unique_root = |list: &mut Vec<(PathBuf, bool)>, path: PathBuf, bundled: bool| {
            if let Some(existing) = list.iter_mut().find(|(p, _)| *p == path) {
                existing.1 |= bundled;
            } else {
                list.push((path, bundled));
            }
        };
        if let Some(roots) = self.roots_override.as_ref() {
            for root in roots {
                push_unique_root(&mut paths_to_scan, root.clone(), false);
            }
        } else {
            if let Some(bundled_raw) = std::env::var_os("MORPHZ_BUNDLED_SKILLS_DIR") {
                for dir in std::env::split_paths(&bundled_raw) {
                    if !dir.as_os_str().is_empty() && dir.is_dir() {
                        push_unique_root(&mut paths_to_scan, dir, true);
                    }
                }
            }
            if let Some(broker) = self.permissions.as_ref() {
                let workspace_root = broker.profile().workspace_root.clone();
                for rel in [".morphz/skills", ".agents/skills"] {
                    let candidate = workspace_root.join(rel);
                    if candidate.is_dir() {
                        push_unique_root(&mut paths_to_scan, candidate, false);
                    }
                }
            }
            let home = std::env::var_os("HOME").filter(|value| !value.is_empty());
            #[cfg(windows)]
            let home = home.or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()));
            if let Some(home) = home {
                let home_path = Path::new(&home);
                push_unique_root(
                    &mut paths_to_scan,
                    home_path.join(".agents").join("skills"),
                    false,
                );
                push_unique_root(
                    &mut paths_to_scan,
                    home_path.join(".morphz").join("skills"),
                    false,
                );
            }
        }
        let scope = resource_read::ReadScope::current(
            self.permissions
                .as_ref()
                .map(|broker| broker.policy_digest())
                .unwrap_or_default(),
        );
        let mut position = if let Some(cursor) = args.cursor {
            let mut scans = self
                .scans
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let index = scans
                .iter()
                .position(|scan| {
                    scan.token == cursor
                        && scan.scope == scope
                        && scan.roots == paths_to_scan
                        && scan.created.elapsed() < std::time::Duration::from_secs(180)
                })
                .ok_or("Invalid or stale list_skills cursor")?;
            scans.remove(index).expect("matched live cursor").position
        } else {
            SkillPosition::default()
        };
        let (skills, scanned_roots) = discover_skills_in_classified_roots(
            &paths_to_scan,
            &target_id,
            self.permissions.as_deref(),
            self.workspace_scope.as_deref(),
            &mut position,
        )
        .await?;
        let next = if position.directory.is_some() {
            let token = resource_read::token()?;
            let mut scans = self
                .scans
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if scans.len() >= 16 {
                scans.pop_front();
            }
            scans.push_back(SkillScan {
                token: token.clone(),
                scope,
                created: std::time::Instant::now(),
                roots: paths_to_scan.clone(),
                position,
            });
            Some(serde_json::json!({"cursor":token}))
        } else {
            None
        };
        let has_root_error = scanned_roots.iter().any(|root| root.error.is_some());
        let status = if next.is_some() && skills.is_empty() {
            "more"
        } else if paths_to_scan.is_empty() && self.workspace_scope.is_none() {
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
            "more" => "No Skill on this page. Use next to continue discovery.".to_owned(),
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
            "complete": next.is_none(),
            "next": next,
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

#[cfg(test)]
mod bundled_skills_tests {
    use super::*;
    use crate::tool::core::Tool;
    use tempfile::TempDir;

    #[tokio::test]
    async fn list_skills_pages_headers_and_rejects_reused_cursors() {
        let dir = TempDir::new().unwrap();
        for i in 0..51 {
            let skill = dir.path().join(format!("skill-{i}"));
            std::fs::create_dir_all(&skill).unwrap();
            std::fs::write(
                skill.join("SKILL.md"),
                "---\ndescription: metadata\n---\nprivate-body",
            )
            .unwrap();
        }
        let tool = ListSkillsTool::new().with_roots_for_test(vec![dir.path().to_owned()]);
        let first = tool.execute("{}").await.unwrap();
        assert!(!first.contains("private-body"));
        let page: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(page["complete"], false);
        let cursor = page["next"].to_string();
        let second = tool.execute(&cursor).await.unwrap();
        let next: serde_json::Value = serde_json::from_str(&second).unwrap();
        assert_eq!(next["complete"], true);
        let names: std::collections::BTreeSet<_> = [page, next]
            .iter()
            .flat_map(|p| p["skills"].as_array().unwrap())
            .map(|s| s["path"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(names.len(), 51);
        assert!(tool.execute(&cursor).await.is_err());
    }

    #[tokio::test]
    async fn list_skills_discovers_workspace_and_bundled_coding_skills() {
        let workspace = TempDir::new().unwrap();
        let ws_skill_dir = workspace.path().join(".morphz/skills/local-helper");
        std::fs::create_dir_all(&ws_skill_dir).unwrap();
        std::fs::write(
            ws_skill_dir.join("SKILL.md"),
            "---\nname: local-helper\ndescription: Workspace local skill\n---\n# Local\n",
        )
        .unwrap();

        let bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../application/harnesses/skills/coding");
        let cfg = PermissionConfig {
            workspace_root: workspace.path().to_string_lossy().into_owned(),
            read_only_outside_workspace: false,
            ..Default::default()
        };
        let broker = broker_from_config(Arc::new(cfg));
        let tool = ListSkillsTool::new_with_permissions(broker);

        let prev = std::env::var_os("MORPHZ_BUNDLED_SKILLS_DIR");
        unsafe {
            std::env::set_var("MORPHZ_BUNDLED_SKILLS_DIR", &bundled);
        }
        let result = tool.execute("{}").await;
        match prev {
            Some(v) => unsafe { std::env::set_var("MORPHZ_BUNDLED_SKILLS_DIR", v) },
            None => unsafe { std::env::remove_var("MORPHZ_BUNDLED_SKILLS_DIR") },
        }

        let json: serde_json::Value = serde_json::from_str(&result.unwrap()).unwrap();
        let names: Vec<&str> = json["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["name"].as_str())
            .collect();
        assert!(
            names.contains(&"local-helper"),
            "missing workspace skill: {names:?}"
        );
        for expected in [
            "repo-onboarding",
            "bugfix-tdd",
            "code-review-selfcheck",
            "feature-spec-plan",
            "git-worktree-workflow",
            "test-and-debug",
            "refactor-safe",
        ] {
            assert!(
                names.contains(&expected),
                "missing bundled skill {expected}: {names:?}"
            );
        }
    }

    #[test]
    fn bundled_coding_harness_v1_4_parses_with_runtime_loader() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let v1_4_path = root.join("../application/harnesses/morphz-coding.hns");
        let v1_0_path = root.join("../application/harnesses/legacy/morphz-coding-1.0.0.hns");
        let v1_4_src = std::fs::read_to_string(&v1_4_path).unwrap();
        let v1_0_src = std::fs::read_to_string(&v1_0_path).unwrap();

        let pkg_1_4 = crate::harness_package::HarnessPackage::from_source(&v1_4_path, &v1_4_src)
            .expect("morphz-coding.hns@1.4.0 must parse cleanly");
        assert_eq!(pkg_1_4.manifest.id, "morphz.coding");
        assert_eq!(pkg_1_4.manifest.version, "1.4.0");
        assert!(pkg_1_4.manifest.native_work);
        assert_eq!(
            pkg_1_4.entry.declared_tools.as_ref(),
            Some(&pkg_1_4.manifest.tools)
        );
        for removed in [
            "git_read",
            "git_status",
            "git_diff",
            "git_log",
            "apply_patch",
        ] {
            assert!(!pkg_1_4.manifest.tools.iter().any(|t| t == removed));
        }
        for required in [
            "read",
            "edit",
            "exec",
            "diagnostics",
            "dev_server",
            "list_skills",
            "terminal",
        ] {
            assert!(
                pkg_1_4.manifest.tools.iter().any(|t| t == required),
                "missing tool {required} in morphz.coding@1.4.0: {:?}",
                pkg_1_4.manifest.tools
            );
        }

        let pkg_1_0 = crate::harness_package::HarnessPackage::from_source(&v1_0_path, &v1_0_src)
            .expect("legacy morphz-coding-1.0.0.hns must remain parseable");
        assert_eq!(pkg_1_0.manifest.id, "morphz.coding");
        assert_eq!(pkg_1_0.manifest.version, "1.0.0");
        assert_ne!(pkg_1_0.artifact_hash, pkg_1_4.artifact_hash);
    }
}
