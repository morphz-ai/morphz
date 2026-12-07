use super::*;

pub struct BackgroundTaskScheduler {
    pub(in crate::tool) bus: Arc<InMemoryEventBus>,
    pub(in crate::tool) events: Arc<dyn EventStore>,
    pub(in crate::tool) timers: Arc<TimerEngine>,
    pub(in crate::tool) claimant_id: String,
    pub(in crate::tool) execution_jobs: Option<Arc<ExecutionJobManager<dyn ExecutionJobStore>>>,
    pub(in crate::tool) sessions: Option<Arc<dyn SessionStore>>,
}

pub(in crate::tool) struct ReservedBackgroundExecution {
    pub(in crate::tool) job: ExecutionJobRecord,
    pub(in crate::tool) claim_token: String,
}

impl BackgroundTaskScheduler {
    pub fn new(
        bus: Arc<InMemoryEventBus>,
        events: Arc<dyn EventStore>,
        timers: Arc<TimerEngine>,
    ) -> Self {
        Self {
            bus,
            events,
            timers,
            claimant_id: new_background_claimant_id(),
            execution_jobs: None,
            sessions: None,
        }
    }

    pub fn new_with_execution_jobs(
        bus: Arc<InMemoryEventBus>,
        events: Arc<dyn EventStore>,
        timers: Arc<TimerEngine>,
        execution_jobs: Arc<ExecutionJobManager<dyn ExecutionJobStore>>,
    ) -> Self {
        Self {
            bus,
            events,
            timers,
            claimant_id: new_background_claimant_id(),
            execution_jobs: Some(execution_jobs),
            sessions: None,
        }
    }

    pub fn with_session_store(mut self, sessions: Arc<dyn SessionStore>) -> Self {
        self.sessions = Some(sessions);
        self
    }

    pub(crate) fn durable_task_identity(
        &self,
        parent: &ToolExecutionJobContext,
    ) -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
        let child_tool_call_id = format!("{}:background", parent.tool_call_id);
        let job_id = deterministic_job_id(&parent.activation_id, &child_tool_call_id)?;
        Ok((job_id, child_tool_call_id))
    }

    pub(in crate::tool) async fn ensure_parent_accepts_background_child(
        &self,
        parent: &ToolExecutionJobContext,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        let parent_job = manager
            .store()
            .get_execution_job(&parent.parent_job_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Parent ExecutionJob '{}' does not exist",
                    parent.parent_job_id
                )
            })?;
        if parent_job.status != ExecutionJobStatus::Running
            || parent_job.cancel_requested_at.is_some()
        {
            return Err(format!(
                "parent ExecutionJob '{}' is cancelled or no longer running; background child attachment rejected",
                parent.parent_job_id
            )
            .into());
        }
        Ok(())
    }

    pub(in crate::tool) async fn attach_execution_job(
        &self,
        task_id: &str,
        parent: &ToolExecutionJobContext,
    ) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
        let request = {
            let task = get_tasks_map().get(task_id).ok_or_else(|| {
                format!("Live handle for background process '{task_id}' does not exist")
            })?;
            serde_json::json!({
                "kind": "background_exec",
                "parent_job_id": parent.parent_job_id,
                "task_id": task.id,
                "command": task.cmd_str,
                "process_group_id": task.pgid,
                "started_at": task.started_at,
                "artifact_path": task.artifact_path,
                "keep_running": task.keep_running,
                "background_source": task.background_source,
                "effective_boundary": {
                    "network_enabled": task.effective_network,
                    "permission_request_available": task.permission_request_available,
                    "secret_env": task.secret_env,
                    "sandbox_backend": task.sandbox_backend,
                    "sandbox_status": task.sandbox_status,
                }
            })
        };
        let reserved = self.reserve_execution_job(task_id, parent, request).await?;
        self.activate_reserved_execution(
            reserved,
            get_tasks_map()
                .get(task_id)
                .map(|task| task.started_at)
                .unwrap_or_else(chrono::Utc::now),
            get_tasks_map()
                .get(task_id)
                .map(|task| task.pgid)
                .ok_or_else(|| {
                    format!("Live handle for background process '{task_id}' disappeared")
                })?,
            get_tasks_map()
                .get(task_id)
                .map(|task| task.artifact_path.clone()),
        )
        .await
    }

    pub(in crate::tool) async fn reserve_execution_job(
        &self,
        task_id: &str,
        parent: &ToolExecutionJobContext,
        request: serde_json::Value,
    ) -> Result<ReservedBackgroundExecution, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        self.ensure_parent_accepts_background_child(parent).await?;
        let (_, child_tool_call_id) = self.durable_task_identity(parent)?;
        let mut job = manager
            .ensure(ExecutionJobSpec {
                activation_id: parent.activation_id.clone(),
                thread_id: parent.thread_id.clone(),
                agent_id: parent.agent_id.clone(),
                context_id: parent.context_id.clone(),
                session_id: parent.session_id.clone(),
                initiating_principal_id: parent.initiating_principal_id.clone(),
                target_id: parent.target_id.clone(),
                tool_call_id: child_tool_call_id,
                tool_name: "exec/background".to_string(),
                request,
                retry_safety: ExecutionRetrySafety::ReconcileRequired,
                requires_approval: false,
            })
            .await?;
        if job.id != task_id {
            return Err(format!(
                "background task ID '{}' does not match derived ExecutionJob '{}'",
                task_id, job.id
            )
            .into());
        }
        if job.status != ExecutionJobStatus::Queued {
            return Err(format!(
                "background ExecutionJob '{}' is currently {} and cannot adopt a new process",
                job.id,
                job.status.as_str()
            )
            .into());
        }
        self.ensure_parent_accepts_background_child(parent).await?;
        let claim_token = format!(
            "background-claim-{}-{}-{}",
            job.id,
            self.claimant_id,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        );
        let lease_expires_at = chrono::Utc::now() + chrono::Duration::minutes(2);
        job = applied_background_job(
            manager
                .claim(
                    &job.id,
                    job.revision,
                    JobClaim {
                        worker_id: &self.claimant_id,
                        claim_token: &claim_token,
                        lease_expires_at,
                        approval_ref: None,
                    },
                )
                .await?,
            "claim",
        )?;
        if let Err(error) = self.ensure_parent_accepts_background_child(parent).await {
            for _ in 0..8 {
                match manager
                    .request_cancel(&job.id, job.revision, Some(&error.to_string()))
                    .await?
                {
                    JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => break,
                    JobReceipt::Conflict { current, .. } if !current.status.is_terminal() => {
                        job = current;
                    }
                    JobReceipt::Conflict { .. }
                    | JobReceipt::Rejected { .. }
                    | JobReceipt::NotFound { .. } => break,
                }
            }
            return Err(error);
        }
        Ok(ReservedBackgroundExecution { job, claim_token })
    }

    pub(crate) async fn reserve_edge_execution(
        &self,
        task_id: &str,
        parent: &ToolExecutionJobContext,
        request: serde_json::Value,
        worker_id: &str,
        claim_token: &str,
        lease_seconds: u64,
    ) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        self.ensure_parent_accepts_background_child(parent).await?;
        let (_, child_tool_call_id) = self.durable_task_identity(parent)?;
        let mut job = manager
            .ensure(ExecutionJobSpec {
                activation_id: parent.activation_id.clone(),
                thread_id: parent.thread_id.clone(),
                agent_id: parent.agent_id.clone(),
                context_id: parent.context_id.clone(),
                session_id: parent.session_id.clone(),
                initiating_principal_id: parent.initiating_principal_id.clone(),
                target_id: parent.target_id.clone(),
                tool_call_id: child_tool_call_id,
                tool_name: "exec/background".to_string(),
                request,
                retry_safety: ExecutionRetrySafety::ReconcileRequired,
                requires_approval: false,
            })
            .await?;
        if job.id != task_id {
            return Err(format!(
                "background task ID '{}' does not match derived ExecutionJob '{}'",
                task_id, job.id
            )
            .into());
        }
        if job.status == ExecutionJobStatus::Running
            && job.claim_token.as_deref() == Some(claim_token)
            && job.claimed_by.as_deref() == Some(worker_id)
            && job.side_effect_started_at.is_none()
        {
            return Ok(job);
        }
        if job.status != ExecutionJobStatus::Queued {
            return Err(format!(
                "background ExecutionJob '{}' is currently {} and cannot adopt a new Edge process",
                job.id,
                job.status.as_str()
            )
            .into());
        }
        job = applied_background_job(
            manager
                .claim(
                    &job.id,
                    job.revision,
                    JobClaim {
                        worker_id,
                        claim_token,
                        lease_expires_at: chrono::Utc::now()
                            + chrono::Duration::seconds(
                                i64::try_from(lease_seconds.clamp(5, 300)).unwrap_or(30),
                            ),
                        approval_ref: None,
                    },
                )
                .await?,
            "Edge background claim",
        )?;
        if let Err(error) = self.ensure_parent_accepts_background_child(parent).await {
            let _ = manager
                .request_cancel(&job.id, job.revision, Some(&error.to_string()))
                .await;
            return Err(error);
        }
        Ok(job)
    }

    pub(crate) async fn heartbeat_edge_execution(
        &self,
        task_id: &str,
        expected_revision: u64,
        claim_token: &str,
        lease_seconds: u64,
        side_effect_started: bool,
        progress_ref: Option<&str>,
    ) -> Result<JobReceipt, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        manager
            .heartbeat(
                task_id,
                expected_revision,
                JobHeartbeat {
                    claim_token,
                    lease_expires_at: chrono::Utc::now()
                        + chrono::Duration::seconds(
                            i64::try_from(lease_seconds.clamp(5, 300)).unwrap_or(30),
                        ),
                    side_effect_started_at: side_effect_started.then(chrono::Utc::now),
                    progress_ref,
                },
            )
            .await
    }

    pub(crate) async fn cancel_edge_execution(
        &self,
        task_id: &str,
        expected_revision: u64,
        claim_token: &str,
        reason: &str,
    ) -> Result<JobReceipt, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        let job = manager
            .store()
            .get_execution_job(task_id)
            .await?
            .ok_or_else(|| format!("Background ExecutionJob '{task_id}' does not exist"))?;
        if job.claim_token.as_deref() != Some(claim_token) {
            return Err(format!(
                "Background ExecutionJob '{task_id}' is owned by a different worker"
            )
            .into());
        }
        manager
            .request_cancel(task_id, expected_revision, Some(reason))
            .await
    }

    pub(crate) async fn finish_edge_execution(
        &self,
        task_id: &str,
        claim_token: &str,
        exit_code: i32,
        output: &str,
        residual_note: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        let job = manager
            .store()
            .get_execution_job(task_id)
            .await?
            .ok_or_else(|| format!("Background ExecutionJob '{task_id}' does not exist"))?;
        if job.claim_token.as_deref() != Some(claim_token) {
            return Err(format!(
                "Background ExecutionJob '{task_id}' is owned by a different worker"
            )
            .into());
        }
        self.finish_background_execution(task_id, exit_code, output, residual_note)
            .await
    }

    pub(in crate::tool) async fn activate_reserved_execution(
        &self,
        mut reserved: ReservedBackgroundExecution,
        started_at: chrono::DateTime<chrono::Utc>,
        process_group_id: i32,
        artifact_path: Option<String>,
    ) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        let progress_ref = crate::execution::local_background_process_progress_ref(
            process_group_id,
            artifact_path.as_deref().unwrap_or_default(),
        );
        reserved.job = applied_background_job(
            manager
                .heartbeat(
                    &reserved.job.id,
                    reserved.job.revision,
                    JobHeartbeat {
                        claim_token: &reserved.claim_token,
                        lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                        side_effect_started_at: Some(started_at),
                        progress_ref: Some(&progress_ref),
                    },
                )
                .await?,
            "side-effect boundary",
        )?;
        self.spawn_execution_heartbeat(reserved.job.id.clone(), reserved.claim_token.clone());
        Ok(reserved.job)
    }

    pub(in crate::tool) async fn fail_reserved_execution(
        &self,
        reserved: ReservedBackgroundExecution,
        error: impl Into<String>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        applied_background_job(
            manager
                .finish(
                    &reserved.job.id,
                    reserved.job.revision,
                    Some(&reserved.claim_token),
                    JobOutcome::Failed {
                        result_event_id: None,
                        result_refs: Vec::new(),
                        error: error.into(),
                        exit_code: None,
                    },
                )
                .await?,
            "pre-spawn failure",
        )?;
        Ok(())
    }

    pub(in crate::tool) fn spawn_execution_heartbeat(&self, job_id: String, claim_token: String) {
        let Some(manager) = self.execution_jobs.clone() else {
            return;
        };
        let timers = Arc::clone(&self.timers);
        tokio::spawn(async move {
            let mut last_heartbeat_at = std::time::Instant::now();
            loop {
                // Cancellation can be requested by another Runtime process.
                // Poll the fenced Job cheaply while keeping lease writes at
                // their established 30-second cadence.
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let Ok(Some(job)) = manager.store().get_execution_job(&job_id).await else {
                    break;
                };
                let owns_job = job.claim_token.as_deref() == Some(claim_token.as_str());
                let renewable = should_renew_background_execution(
                    job.status,
                    owns_job,
                    job.cancel_requested_at.is_some(),
                );
                if job.status.is_terminal() || !owns_job {
                    break;
                }
                if job.cancel_requested_at.is_some() {
                    if let Err(error) = timers.cancel(&background_wake_timer_id(&job_id)).await {
                        tracing::warn!(
                            execution_job_id = %job_id,
                            %error,
                            event_code = "tool.background_job.remote_cancel_timer_failed",
                            "Could not cancel a background checkpoint after observing a durable cancellation request"
                        );
                    }
                    match terminate_local_background_process(&job_id) {
                        Ok(Some((process_group_id, killed))) => tracing::info!(
                            execution_job_id = %job_id,
                            process_group_id,
                            killed,
                            event_code = "tool.background_job.remote_cancel_observed",
                            "The physical background owner observed a cross-Runtime cancellation request"
                        ),
                        Ok(None) => tracing::debug!(
                            execution_job_id = %job_id,
                            event_code = "tool.background_job.remote_cancel_owner_gone",
                            "The durable cancellation owner no longer has a live process handle"
                        ),
                        Err(error) => {
                            tracing::error!(
                                execution_job_id = %job_id,
                                %error,
                                event_code = "tool.background_job.remote_cancel_failed",
                                "The physical background owner could not terminate its managed process tree; retrying"
                            );
                            continue;
                        }
                    }
                    break;
                }
                if !renewable {
                    break;
                }
                if last_heartbeat_at.elapsed() < std::time::Duration::from_secs(30) {
                    continue;
                }
                let progress_ref = job.progress_ref.as_deref().or_else(|| {
                    job.request
                        .get("artifact_path")
                        .and_then(serde_json::Value::as_str)
                });
                match manager
                    .heartbeat(
                        &job.id,
                        job.revision,
                        JobHeartbeat {
                            claim_token: &claim_token,
                            lease_expires_at: chrono::Utc::now() + chrono::Duration::minutes(2),
                            side_effect_started_at: None,
                            progress_ref,
                        },
                    )
                    .await
                {
                    Ok(JobReceipt::Applied { .. }) | Ok(JobReceipt::Existing { .. }) => {
                        last_heartbeat_at = std::time::Instant::now();
                    }
                    Ok(JobReceipt::Conflict { .. }) => continue,
                    Ok(_) | Err(_) => break,
                }
            }
        });
    }

    pub(in crate::tool) async fn finish_background_execution(
        &self,
        task_id: &str,
        exit_code: i32,
        output: &str,
        residual_note: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Ok(false);
        };
        for _ in 0..4 {
            let Some(job) = manager.store().get_execution_job(task_id).await? else {
                return Err(format!("Background ExecutionJob '{task_id}' does not exist").into());
            };
            if job.status.is_terminal() {
                self.maybe_escalate_terminal_background_result(&job).await?;
                return Ok(false);
            }
            let cancelled = job.cancel_requested_at.is_some();
            let status_text = if cancelled {
                "cancelled"
            } else if exit_code == 0 {
                "succeeded"
            } else {
                "failed"
            };
            let text = format!(
                "\n[background task {} finished, status: {}, exit code: {}]{}\n--- output ---\n{}",
                task_id, status_text, exit_code, residual_note, output
            );
            let mut payload = serde_json::Map::from_iter([
                ("context_id".to_string(), serde_json::json!(job.context_id)),
                ("session_id".to_string(), serde_json::json!(job.session_id)),
                (
                    "attempt_id".to_string(),
                    serde_json::json!(job.activation_id),
                ),
                (
                    "activation_id".to_string(),
                    serde_json::json!(job.activation_id),
                ),
                ("thread_id".to_string(), serde_json::json!(job.thread_id)),
                (
                    "tool_call_id".to_string(),
                    serde_json::json!(job.tool_call_id),
                ),
                ("caused_by".to_string(), serde_json::json!(job.tool_call_id)),
                ("tool_name".to_string(), serde_json::json!(job.tool_name)),
                ("tool_status".to_string(), serde_json::json!(status_text)),
                ("wake_policy".to_string(), serde_json::json!("immediate")),
                (
                    "output_empty".to_string(),
                    serde_json::json!(output.is_empty()),
                ),
                ("task_id".to_string(), serde_json::json!(task_id)),
                ("task_status".to_string(), serde_json::json!(status_text)),
                ("process_status".to_string(), serde_json::json!(status_text)),
                ("exit_code".to_string(), serde_json::json!(exit_code)),
                ("text".to_string(), serde_json::json!(text)),
            ]);
            if let Some(effective_boundary) = job.request.get("effective_boundary") {
                payload.insert("effective_boundary".to_string(), effective_boundary.clone());
            }
            if exit_code != 0 {
                let permission_request_available = job
                    .request
                    .pointer("/effective_boundary/permission_request_available")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let effective_network = job
                    .request
                    .pointer("/effective_boundary/network_enabled")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                payload.insert(
                    "boundary_remediation".to_string(),
                    serde_json::json!(boundary_remediation(
                        permission_request_available,
                        effective_network,
                    )),
                );
            }
            let artifact_path = job
                .request
                .get("artifact_path")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned);
            if let Some(path) = artifact_path.as_deref() {
                payload.insert("artifact_path".to_string(), serde_json::json!(path));
            }
            if let Some(route) = get_tasks_map()
                .get(task_id)
                .and_then(|task| task.causal_route.clone())
            {
                payload.insert(
                    "root_turn_id".to_string(),
                    serde_json::json!(route.root_turn_id),
                );
                payload.insert(
                    "trigger_event_id".to_string(),
                    serde_json::json!(route.trigger_event_id),
                );
                payload.insert(
                    "trigger_sequence".to_string(),
                    serde_json::json!(route.trigger_sequence),
                );
            }
            let event = Event::new(
                format!("background_output_{}", job.id),
                "System-TaskMonitor".to_string(),
                TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                payload,
            );
            let result_refs = artifact_path.into_iter().collect::<Vec<_>>();
            let outcome = if cancelled {
                JobOutcome::Cancelled {
                    result_event_id: Some(event.id.clone()),
                    result_refs,
                    reason: job.cancel_reason.clone(),
                    exit_code: Some(exit_code),
                }
            } else if exit_code == 0 {
                JobOutcome::Succeeded {
                    result_event_id: Some(event.id.clone()),
                    result_refs,
                    exit_code: Some(exit_code),
                }
            } else {
                JobOutcome::Failed {
                    result_event_id: Some(event.id.clone()),
                    result_refs,
                    error: format!("Background process exited with code {exit_code}"),
                    exit_code: Some(exit_code),
                }
            };
            // A detached service may legitimately outlive the Execution
            // Thread that launched it. Its physical terminal fact and result
            // Event must still commit, but a terminal (or deleted) owner can
            // no longer accept a Direct Signal. Re-evaluate on every retry so
            // a Thread racing to terminal state cannot permanently strand the
            // Job in running + cancel_requested. Supervisor-owned attached
            // children must not Session-escalate: that would steal the result
            // from their parent Thread supervisor.
            let owner = if let Some(sessions) = self.sessions.as_ref() {
                sessions.get_thread(&job.thread_id).await?
            } else {
                None
            };
            let route = if self.sessions.is_none() {
                WakeRoute::DirectThread {
                    thread_id: job.thread_id.clone(),
                }
            } else {
                resolve_wake_route(
                    BackgroundWakeKind::TerminalResult,
                    false,
                    &job.session_id,
                    owner.as_ref(),
                )
            };
            let wake_thread = matches!(route, WakeRoute::DirectThread { .. });
            match &route {
                WakeRoute::DirectThread { .. } => {}
                WakeRoute::SessionEscalation { .. } if owner.is_none() => {
                    tracing::warn!(
                        execution_job_id = %job.id,
                        thread_id = %job.thread_id,
                        event_code = "tool.background_result.owner_missing",
                        "Committing a background result without a Direct Signal because its Thread owner is missing"
                    );
                }
                WakeRoute::SessionEscalation { .. } => {}
                WakeRoute::Suppress { reason } => {
                    tracing::info!(
                        execution_job_id = %job.id,
                        thread_id = %job.thread_id,
                        ?reason,
                        event_code = "tool.background_result.supervisor_owned_suppressed",
                        "Persisting a background result without Session escalation because typed wake routing forbids upgrading a supervisor-owned child"
                    );
                }
            }
            match manager
                .finish_with_event(
                    &job.id,
                    job.revision,
                    job.claim_token.as_deref(),
                    outcome,
                    &event,
                    wake_thread,
                )
                .await?
            {
                JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                    // The in-memory task must remain non-terminal until its
                    // completion Event and exact Thread Signal are durable.
                    // Otherwise an Evaluation
                    // finishing concurrently can observe "0 active tasks",
                    // commit no_reply, and terminalize the Thread before this
                    // causal result reaches its mailbox.
                    mark_background_task_terminal(task_id, exit_code);
                    if wake_thread {
                        self.bus.dispatch_persisted(event).await?;
                    } else if matches!(route, WakeRoute::SessionEscalation { .. }) {
                        self.bus.dispatch_persisted(event.clone()).await?;
                        self.escalate_terminal_result_to_session(&job, &event)
                            .await?;
                    } else {
                        self.bus.dispatch_persisted(event).await?;
                    }
                    return Ok(true);
                }
                JobReceipt::Conflict { .. } => continue,
                JobReceipt::Rejected { reason, .. } => return Err(reason.into()),
                JobReceipt::NotFound { .. } => {
                    return Err(
                        format!("Background ExecutionJob '{task_id}' does not exist").into(),
                    );
                }
            }
        }
        Err(format!(
            "Background ExecutionJob '{task_id}' remained in revision contention during completion"
        )
        .into())
    }

    pub(in crate::tool) async fn get_background_job(
        &self,
        task_id: &str,
    ) -> Result<Option<ExecutionJobRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Ok(None);
        };
        Ok(manager
            .store()
            .get_execution_job(task_id)
            .await?
            .filter(|job| job.tool_name == "exec/background"))
    }

    /// Repairs the crash window between a detached background Job/result Event
    /// terminal commit and its directed Thread Signal. Replaying this scan is
    /// safe because Event and Signal identities are deterministic and the
    /// transaction-local append is idempotent.
    pub async fn recover_terminal_background_outboxes(
        &self,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Ok(0);
        };
        let jobs = manager
            .store()
            .list_terminal_execution_jobs_needing_signal("exec/background")
            .await?;
        let mut armed = 0;
        for job in jobs {
            if let Some(sessions) = self.sessions.as_ref() {
                match sessions.get_thread(&job.thread_id).await? {
                    Some(thread) if !thread.lifecycle.is_terminal() => {}
                    Some(thread) => {
                        tracing::debug!(
                            execution_job_id = %job.id,
                            thread_id = %thread.id,
                            thread_lifecycle = thread.lifecycle.as_str(),
                            event_code = "tool.background_result.thread_terminal_escalation",
                            "Recovering a terminal background result by escalating to the owning Session"
                        );
                        self.maybe_escalate_terminal_background_result(&job).await?;
                        armed += 1;
                        continue;
                    }
                    None => {
                        tracing::warn!(
                            execution_job_id = %job.id,
                            thread_id = %job.thread_id,
                            event_code = "tool.background_result.owner_missing_escalation",
                            "Recovering a terminal background result whose Thread owner is missing by escalating to the owning Session"
                        );
                        self.maybe_escalate_terminal_background_result(&job).await?;
                        armed += 1;
                        continue;
                    }
                }
            }
            let event_id = job.result_event_id.as_deref().ok_or_else(|| {
                format!(
                    "Background ExecutionJob '{}' is lost but has no result Event",
                    job.id
                )
            })?;
            let mut events = self
                .events
                .query(QueryFilter {
                    event_id: Some(event_id.to_string()),
                    ..Default::default()
                })
                .await?;
            if events.len() != 1 {
                return Err(format!(
                    "background ExecutionJob '{}' has an invalid number of lost-result Events '{}': {}",
                    job.id,
                    event_id,
                    events.len()
                )
                .into());
            }
            self.events
                .append_to_thread(events.remove(0), &job.thread_id)
                .await?;
            armed += 1;
        }
        Ok(armed)
    }

    pub(in crate::tool) async fn background_job_snapshot(
        &self,
        task_id: &str,
        context_id: &str,
    ) -> Result<Option<serde_json::Value>, Box<dyn std::error::Error + Send + Sync>> {
        let Some(job) = self.get_background_job(task_id).await? else {
            return Ok(None);
        };
        if !context_id.is_empty() && job.context_id != context_id {
            return Err(format!(
                "Background task '{task_id}' does not belong to the current Context"
            )
            .into());
        }
        let live = get_tasks_map().get(task_id);
        Ok(Some(background_execution_snapshot(&job, live.as_deref())))
    }

    pub(in crate::tool) async fn list_background_job_snapshots(
        &self,
        context_id: &str,
        session_id: Option<&str>,
        include_finished: bool,
    ) -> Result<Option<Vec<serde_json::Value>>, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Ok(None);
        };
        let jobs = manager
            .store()
            .list_execution_jobs(ExecutionJobFilter {
                context_id: (!context_id.is_empty()).then(|| context_id.to_string()),
                session_id: session_id.map(ToOwned::to_owned),
                tool_name: Some("exec/background".to_string()),
                include_terminal: include_finished,
                ..Default::default()
            })
            .await?;
        let mut snapshots = jobs
            .into_iter()
            .map(|job| {
                let live = get_tasks_map().get(&job.id);
                background_execution_snapshot(&job, live.as_deref())
            })
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| {
            left["started_at"]
                .as_str()
                .cmp(&right["started_at"].as_str())
        });
        Ok(Some(snapshots))
    }

    pub(in crate::tool) async fn request_cancel_and_signal(
        &self,
        task_id: &str,
        context_id: &str,
    ) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
        let Some(manager) = &self.execution_jobs else {
            return Err("Background-task Scheduler has no ExecutionJob Store configured".into());
        };
        let mut job = self
            .get_background_job(task_id)
            .await?
            .ok_or_else(|| format!("Background task '{task_id}' was not found"))?;
        if !context_id.is_empty() && job.context_id != context_id {
            return Err(format!(
                "Background task '{task_id}' does not belong to the current Context"
            )
            .into());
        }
        if job.status.is_terminal() {
            let live = get_tasks_map().get(task_id);
            return Ok(serde_json::json!({
                "kind": "background_task_kill",
                "task": background_execution_snapshot(&job, live.as_deref()),
                "killed": false,
                "reason": "task_already_finished",
            }));
        }
        for _ in 0..4 {
            match manager
                .request_cancel(&job.id, job.revision, Some("Agent requested kill_task"))
                .await?
            {
                JobReceipt::Applied { job: updated, .. }
                | JobReceipt::Existing { job: updated, .. } => {
                    job = updated;
                    break;
                }
                JobReceipt::Conflict { current, .. } => {
                    job = current;
                    if job.status.is_terminal() {
                        break;
                    }
                }
                JobReceipt::Rejected {
                    current, reason, ..
                } => {
                    return Err(format!(
                        "background ExecutionJob '{}' cancellation request was rejected: {}",
                        current.id, reason
                    )
                    .into());
                }
                JobReceipt::NotFound { .. } => {
                    return Err(
                        format!("Background ExecutionJob '{task_id}' does not exist").into(),
                    );
                }
            }
        }
        if job.status.is_terminal() {
            let live = get_tasks_map().get(task_id);
            return Ok(serde_json::json!({
                "kind": "background_task_kill",
                "task": background_execution_snapshot(&job, live.as_deref()),
                "killed": false,
                "reason": "task_finished_during_cancel",
            }));
        }
        let Some((task_pgid, killed)) = terminate_local_background_process(task_id)? else {
            return Ok(serde_json::json!({
                "kind": "background_task_kill",
                "task_id": task_id,
                "execution_job_id": job.id,
                "status": "cancel_requested",
                "killed": false,
                "owner_local": false,
                "reason": "owned_by_another_runtime",
                "guidance": "Cancellation intent is durable. The Runtime instance holding the physical process polls this fenced Job and will terminate the managed process tree; observe the terminal ExecutionJob result instead of retrying kill_task."
            }));
        };
        self.cancel(task_id).await;
        if killed {
            Ok(serde_json::json!({
                "kind": "background_task_kill",
                "task_id": task_id,
                "execution_job_id": job.id,
                "status": "cancel_requested",
                "process_group_id": task_pgid,
                "killed": true,
                "owner_local": true,
                "guidance": "Cancellation intent is durable. The ExecutionJob reaches terminal cancelled only after the observed process exit is committed."
            }))
        } else {
            Ok(serde_json::json!({
                "kind": "background_task_kill",
                "task_id": task_id,
                "execution_job_id": job.id,
                "status": "cancel_requested",
                "process_group_id": task_pgid,
                "killed": false,
                "owner_local": true,
                "reason": "process_group_not_found",
                "guidance": "Cancellation intent is durable. Wait for the process watcher to commit the real terminal state; the Runtime does not guess cancelled from ESRCH."
            }))
        }
    }

    /// Physically terminates every live exec process owned by one Activation.
    /// The durable ExecutionJob cancellation is performed first by the
    /// Orchestrator; this method closes the OS side of that same causal route.
    /// A detached child that raced the first store scan is fenced here too by
    /// persisting cancellation on its derived background Job before killpg.
    pub async fn cancel_live_tasks_for_activation(
        &self,
        activation_id: &str,
        reason: &str,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let live_tasks = get_tasks_map()
            .iter()
            .filter(|entry| {
                entry
                    .causal_route
                    .as_ref()
                    .is_some_and(|route| route.activation_id == activation_id)
            })
            .map(|entry| (entry.id.clone(), entry.pgid))
            .collect::<Vec<_>>();
        let mut targeted = 0usize;
        for (task_id, pgid) in live_tasks {
            if let (Some(manager), Some(mut job)) = (
                self.execution_jobs.as_ref(),
                self.get_background_job(&task_id).await?,
            ) {
                for _ in 0..8 {
                    if job.status.is_terminal() || job.cancel_requested_at.is_some() {
                        break;
                    }
                    match manager
                        .request_cancel(&job.id, job.revision, Some(reason))
                        .await?
                    {
                        JobReceipt::Applied { job: current, .. }
                        | JobReceipt::Existing { job: current, .. }
                        | JobReceipt::Conflict { current, .. } => job = current,
                        JobReceipt::Rejected { .. } => break,
                        JobReceipt::NotFound { .. } => break,
                    }
                }
            }
            if let Some(mut task) = get_tasks_map().get_mut(&task_id) {
                task.status = BackgroundTaskStatus::KillRequested;
                task.wake_generation = task.wake_generation.wrapping_add(1);
                task.next_wakeup_at = None;
            }
            self.cancel(&task_id).await;
            match terminate_process_tree(pgid) {
                Ok(_) => targeted = targeted.saturating_add(1),
                Err(error) => {
                    return Err(format!(
                        "failed to terminate managed process tree {} for Activation '{}': {}; cancellation intent remains persisted",
                        pgid, activation_id, error
                    )
                    .into());
                }
            }
        }
        Ok(targeted)
    }

    pub fn register_timer_handler(
        self: &Arc<Self>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let scheduler = Arc::downgrade(self);
        self.timers
            .register_handler(RuntimeTimerKind::BackgroundWake, move |timer| {
                let scheduler = scheduler.clone();
                async move {
                    let Some(scheduler) = scheduler.upgrade() else {
                        return Ok(TimerDisposition::Complete);
                    };
                    scheduler.dispatch_timer(timer).await
                }
            })
    }

    pub(in crate::tool) async fn schedule(
        &self,
        task_id: &str,
        check_after_secs: u64,
        wake_source: &str,
    ) -> Result<chrono::DateTime<chrono::Utc>, String> {
        if !(1..=MAX_TASK_WAIT_SECS).contains(&check_after_secs) {
            return Err(format!(
                "check_after_secs must be between 1 and {MAX_TASK_WAIT_SECS} seconds"
            ));
        }
        if let Some(manager) = self.execution_jobs.as_ref() {
            // Durable path: the semantic checkpoint (generation + due_at) and
            // the physical BackgroundWake timer are committed in one Store
            // transaction, so a peer Runtime claiming the timer sees the same
            // authoritative state. The local task map is refreshed only after
            // the commit and remains a same-process convenience hint.
            match get_tasks_map().get(task_id) {
                Some(task) if task.status.is_terminal() => {
                    return Err(format!(
                        "Background task '{task_id}' has already ended; no further wait is needed"
                    ));
                }
                Some(_) => {}
                None => {
                    return Err(format!(
                        "background task '{task_id}' was not found; it may have been removed by the history retention policy"
                    ));
                }
            }
            let registration = manager
                .store()
                .register_background_checkpoint(task_id, check_after_secs, wake_source)
                .await
                .map_err(|error| {
                    format!("Failed to persist background-task checkpoint: {error}")
                })?;
            if let Some(mut task) = get_tasks_map().get_mut(task_id) {
                task.wake_generation = registration.checkpoint_generation;
                task.next_wakeup_at = Some(registration.due_at);
            }
            // The composite transaction wrote the Timer row directly, so the
            // dispatcher never observed it through TimerEngine::schedule.
            self.timers.notify_schedule_changed();
            return Ok(registration.due_at);
        }
        let (generation, wakeup_at) = {
            let tasks = get_tasks_map();
            let mut task = tasks
                .get_mut(task_id)
                .ok_or_else(|| format!("Background task '{task_id}' was not found; it may have been removed by the history-retention policy"))?;
            if task.status.is_terminal() {
                return Err(format!(
                    "Background task '{task_id}' has already ended; no further wait is needed"
                ));
            }
            task.wake_generation = task.wake_generation.wrapping_add(1);
            let generation = task.wake_generation;
            let wakeup_at = chrono::Utc::now()
                + chrono::Duration::seconds(i64::try_from(check_after_secs).unwrap_or(i64::MAX));
            task.next_wakeup_at = Some(wakeup_at);
            (generation, wakeup_at)
        };
        if let Err(error) = self
            .timers
            .schedule(NewRuntimeTimer {
                id: background_wake_timer_id(task_id),
                generation,
                kind: RuntimeTimerKind::BackgroundWake,
                owner_id: task_id.to_string(),
                due_at: wakeup_at,
                payload: serde_json::json!({
                    "task_id": task_id,
                    "generation": generation,
                    "check_after_secs": check_after_secs,
                    "wake_source": wake_source,
                }),
            })
            .await
        {
            if let Some(mut task) = get_tasks_map().get_mut(task_id) {
                if task.wake_generation == generation {
                    task.next_wakeup_at = None;
                }
            }
            return Err(format!(
                "Failed to persist background-task wake-up: {error}"
            ));
        }
        Ok(wakeup_at)
    }

    pub async fn cancel(&self, task_id: &str) {
        if let Err(error) = self.timers.cancel(&background_wake_timer_id(task_id)).await {
            tracing::warn!(event_code = "tool.background_timer.cancel_failed", task_id, %error, "Failed to cancel the background-task wake Timer");
        }
    }

    pub(in crate::tool) async fn dispatch_timer(
        self: Arc<Self>,
        timer: RuntimeTimerRecord,
    ) -> Result<TimerDisposition, Box<dyn std::error::Error + Send + Sync>> {
        let generation = timer
            .payload
            .get("generation")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(timer.generation);
        let check_after_secs = timer
            .payload
            .get("check_after_secs")
            .or_else(|| timer.payload.get("wait_secs"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or_default();
        let wake_source = timer
            .payload
            .get("wake_source")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("runtime");
        let authoritative_job = if let Some(manager) = self.execution_jobs.as_ref() {
            let Some(job) = self.get_background_job(&timer.owner_id).await? else {
                return Ok(TimerDisposition::Complete);
            };
            if job.checkpoint_generation != Some(generation) || job.checkpoint_due_at.is_none() {
                return Ok(TimerDisposition::Complete);
            }
            if job.status.is_terminal() {
                manager
                    .store()
                    .clear_background_checkpoint(&job.id, generation)
                    .await?;
                return Ok(TimerDisposition::Complete);
            }
            if job
                .checkpoint_due_at
                .is_some_and(|due| due > chrono::Utc::now())
            {
                return Ok(TimerDisposition::Reschedule {
                    due_at: job.checkpoint_due_at.expect("checked Some"),
                    reason: Some("durable background checkpoint is not due yet".to_string()),
                });
            }
            Some(job)
        } else {
            None
        };
        let mut payload = {
            let tasks = get_tasks_map();
            match tasks.get_mut(&timer.owner_id) {
                Some(mut task) => {
                    // In durable mode the local map is output/PGID cache only;
                    // lifecycle, generation, and due time came from the Job
                    // above. Keep the old checks solely for the memory-only
                    // scheduler used by isolated tests/embedders.
                    if authoritative_job.is_none() {
                        if task.status.is_terminal() || task.wake_generation != generation {
                            return Ok(TimerDisposition::Complete);
                        }
                        if task
                            .next_wakeup_at
                            .is_some_and(|due| due > chrono::Utc::now())
                        {
                            return Ok(TimerDisposition::Reschedule {
                                due_at: task.next_wakeup_at.expect("checked Some"),
                                reason: Some("background checkpoint is not due yet".to_string()),
                            });
                        }
                        task.next_wakeup_at = None;
                    }
                    background_check_due_payload(&task, check_after_secs, wake_source)
                }
                None => {
                    // Runtime Timers are claimed from a shared Store, while an
                    // OS process handle exists only in the Runtime that
                    // launched it. A peer must still deliver the durable
                    // checkpoint instead of consuming the Timer as an orphan.
                    let Some(job) = authoritative_job.as_ref() else {
                        return Ok(TimerDisposition::Complete);
                    };
                    background_check_due_payload_from_job(job, check_after_secs, wake_source)
                }
            }
        };
        if let Some(job) = authoritative_job.as_ref() {
            payload.insert(
                "task_status".to_string(),
                serde_json::json!(if job.cancel_requested_at.is_some() {
                    "cancel_requested"
                } else {
                    job.status.as_str()
                }),
            );
            payload.insert("execution_job_id".to_string(), serde_json::json!(job.id));
            payload.insert(
                "execution_job_revision".to_string(),
                serde_json::json!(job.revision),
            );
        }
        let event = Event::new(
            format!("task_check_due_{}_g{}", timer.owner_id, generation),
            "System-TaskMonitor".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            payload,
        );
        let thread_id = if let Some(job) = authoritative_job.as_ref() {
            Some(job.thread_id.clone())
        } else {
            get_tasks_map().get(&timer.owner_id).and_then(|task| {
                task.causal_route
                    .as_ref()
                    .map(|route| route.thread_id.clone())
            })
        }
        .ok_or_else(|| {
            format!(
                "Background-task checkpoint '{}' is missing an authoritative Thread route",
                timer.owner_id
            )
        })?;
        // Typed routing owns the Thread→Session decision. An early terminal/
        // missing-owner escalate would steal supervisor-owned attached children.
        let owner = if let Some(sessions) = self.sessions.as_ref() {
            sessions.get_thread(&thread_id).await?
        } else {
            None
        };
        // Without a Session store the original Thread mailbox is the only route.
        let route = if self.sessions.is_none() {
            WakeRoute::DirectThread {
                thread_id: thread_id.clone(),
            }
        } else {
            resolve_wake_route(
                BackgroundWakeKind::Checkpoint,
                authoritative_job
                    .as_ref()
                    .is_some_and(|job| job.status.is_terminal()),
                authoritative_job
                    .as_ref()
                    .map(|job| job.session_id.as_str())
                    .unwrap_or(""),
                owner.as_ref(),
            )
        };
        match route {
            WakeRoute::DirectThread { thread_id: target } => {
                if let (Some(job), Some(sessions)) =
                    (authoritative_job.as_ref(), self.sessions.as_ref())
                {
                    match sessions
                        .claim_background_thread_wake(&event, &job.id, generation, &target)
                        .await?
                    {
                        crate::memory::BackgroundThreadWakeClaim::Accepted { event } => {
                            self.bus.dispatch_persisted(event).await?;
                        }
                        crate::memory::BackgroundThreadWakeClaim::Existing { .. }
                        | crate::memory::BackgroundThreadWakeClaim::StaleCheckpoint => {}
                        crate::memory::BackgroundThreadWakeClaim::MissingThread
                        | crate::memory::BackgroundThreadWakeClaim::InactiveThread { .. } => {
                            // The Thread changed after the optimistic route
                            // read. Re-resolve through the atomic Session path;
                            // it owns the same generation CAS.
                            return self
                                .escalate_checkpoint_to_session(
                                    Some(job),
                                    event.payload.clone(),
                                    generation,
                                )
                                .await;
                        }
                    }
                } else {
                    self.events.append_to_thread(event.clone(), &target).await?;
                    self.bus.dispatch_persisted(event).await?;
                }
                Ok(TimerDisposition::Complete)
            }
            WakeRoute::SessionEscalation { .. } => {
                if owner.is_none() {
                    tracing::warn!(
                        task_id = %timer.owner_id,
                        thread_id,
                        event_code = "tool.background_checkpoint.thread_missing_escalation",
                        "Escalating a background checkpoint to the owning Session because its durable Thread owner is missing"
                    );
                } else {
                    tracing::info!(
                        task_id = %timer.owner_id,
                        thread_id,
                        thread_lifecycle = owner
                            .as_ref()
                            .map(|thread| thread.lifecycle.as_str())
                            .unwrap_or("missing"),
                        event_code = "tool.background_checkpoint.thread_terminal_escalation",
                        "Escalating a background checkpoint to the owning Session because its Execution Thread is terminal"
                    );
                }
                self.escalate_checkpoint_to_session(
                    authoritative_job.as_ref(),
                    event.payload.clone(),
                    generation,
                )
                .await
            }
            WakeRoute::Suppress { reason } => {
                if let Some(job) = authoritative_job.as_ref() {
                    if let Some(sessions) = self.sessions.as_ref() {
                        let outcome = match reason {
                            WakeSuppression::JobAlreadyTerminal => {
                                "background_checkpoint_job_terminal"
                            }
                            WakeSuppression::SupervisorOwnedChild => {
                                "background_checkpoint_supervisor_owned_child"
                            }
                        };
                        sessions
                            .suppress_background_checkpoint(
                                &event, &job.id, generation, outcome, false,
                            )
                            .await?;
                    } else if let Some(manager) = self.execution_jobs.as_ref() {
                        manager
                            .store()
                            .clear_background_checkpoint(&job.id, generation)
                            .await?;
                    }
                }
                tracing::debug!(
                    task_id = %timer.owner_id,
                    thread_id,
                    ?reason,
                    event_code = "tool.background_checkpoint.wake_suppressed",
                    "Background checkpoint wake was suppressed by typed wake routing"
                );
                Ok(TimerDisposition::Complete)
            }
        }
    }

    /// Controlled Thread→Session escalation for one due background checkpoint.
    /// The checkpoint payload becomes a fresh DialogueTurn root in the owning
    /// Session (a Runtime Wake Event); the terminal Thread identity is
    /// preserved only as `source_thread_id`/`source_activation_id` provenance.
    /// Route resolution, Event persistence, DialogueTurn creation, and
    /// checkpoint clearing happen in one Store transaction.
    pub(in crate::tool) async fn escalate_checkpoint_to_session(
        &self,
        job: Option<&ExecutionJobRecord>,
        mut payload: serde_json::Map<String, serde_json::Value>,
        generation: u64,
    ) -> Result<TimerDisposition, Box<dyn std::error::Error + Send + Sync>> {
        let Some(job) = job else {
            // Without the durable Job there is no authoritative Session route;
            // silent convergence is the only safe disposition for a stale timer.
            return Ok(TimerDisposition::Complete);
        };
        let Some(sessions) = self.sessions.as_ref() else {
            return Ok(TimerDisposition::Complete);
        };
        prepare_background_session_wake_payload(&mut payload);
        if let Some(owner) = sessions.get_thread(&job.thread_id).await? {
            if !owner.response_annotations.is_off() {
                payload.insert(
                    "response_annotations".into(),
                    serde_json::json!(owner.response_annotations),
                );
            }
        }
        payload.insert("session_id".to_string(), serde_json::json!(job.session_id));
        payload.insert("context_id".to_string(), serde_json::json!(job.context_id));
        payload.insert(
            "source_thread_id".to_string(),
            serde_json::json!(job.thread_id),
        );
        payload.insert(
            "source_activation_id".to_string(),
            serde_json::json!(job.activation_id),
        );
        payload.insert(
            "checkpoint_generation".to_string(),
            serde_json::json!(generation),
        );
        payload.insert("wake_kind".to_string(), serde_json::json!("checkpoint"));
        let event = Event::new(
            format!("background_wake_{}_g{}", job.id, generation),
            "System-TaskMonitor".to_string(),
            crate::event::TYPE_RUNTIME_WAKE.to_string(),
            "runtime/background_wake".to_string(),
            payload,
        );
        match sessions
            .claim_background_session_wake(&event, &job.id, Some(generation))
            .await?
        {
            crate::memory::BackgroundSessionWakeClaim::Accepted { event } => {
                self.bus.dispatch_persisted(event).await?;
            }
            crate::memory::BackgroundSessionWakeClaim::Existing { event_id } => {
                tracing::debug!(
                    execution_job_id = %job.id,
                    event_id,
                    event_code = "tool.background_checkpoint.wake_replay",
                    "Background checkpoint wake was already committed; skipping redelivery"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint => {
                tracing::debug!(
                    execution_job_id = %job.id,
                    generation,
                    event_code = "tool.background_checkpoint.stale_generation",
                    "Dropped a background checkpoint wake whose durable generation no longer matches"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::ArchivedSession => {
                tracing::warn!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_code = "tool.background_checkpoint.session_archived",
                    "Background checkpoint wake was suppressed for an archived Session and recorded atomically"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::MissingSession => {
                tracing::error!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_code = "tool.background_checkpoint.session_missing",
                    "Background checkpoint wake found no owning Session; ExecutionJob Session foreign key integrity is broken"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id,
            } => {
                tracing::error!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_context_id = %job.context_id,
                    registered_context_id,
                    event_code = "tool.background_checkpoint.context_route_conflict",
                    "Background checkpoint wake Context route conflicted with its Session registry; checkpoint was closed with operator attention"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::ForbiddenPrincipal { principal_id } => {
                tracing::warn!(
                    execution_job_id = %job.id,
                    principal_id,
                    event_code = "tool.background_checkpoint.principal_unbound",
                    "Dropped a background checkpoint wake whose principal is no longer bound to the Session"
                );
            }
        }
        Ok(TimerDisposition::Complete)
    }

    /// Controlled Thread→Session escalation for one terminal background result
    /// whose owning Execution Thread can no longer accept a Direct Signal.
    /// The physical TYPE_TOOL_OUTPUT result Event remains the Job's
    /// `result_event_id`; this wake Event is a fresh DialogueTurn root.
    /// Pass `expected_checkpoint_generation = None` so an unrelated armed
    /// checkpoint is not cleared.
    pub(in crate::tool) async fn escalate_terminal_result_to_session(
        &self,
        job: &ExecutionJobRecord,
        result_event: &Event,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let Some(sessions) = self.sessions.as_ref() else {
            return Ok(());
        };
        let mut payload = result_event.payload.clone();
        prepare_background_session_wake_payload(&mut payload);
        payload.insert("session_id".to_string(), serde_json::json!(job.session_id));
        payload.insert("context_id".to_string(), serde_json::json!(job.context_id));
        payload.insert(
            "source_thread_id".to_string(),
            serde_json::json!(job.thread_id),
        );
        payload.insert(
            "source_activation_id".to_string(),
            serde_json::json!(job.activation_id),
        );
        payload.insert(
            "result_event_id".to_string(),
            serde_json::json!(result_event.id),
        );
        payload.insert(
            "wake_kind".to_string(),
            serde_json::json!("terminal_result"),
        );
        payload.insert(
            "event".to_string(),
            serde_json::json!("background_task_terminal"),
        );
        if let Some(principal_id) = job.initiating_principal_id.as_deref() {
            payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
        }
        let event = Event::new(
            format!("background_wake_result_{}", job.id),
            "System-TaskMonitor".to_string(),
            crate::event::TYPE_RUNTIME_WAKE.to_string(),
            "runtime/background_wake".to_string(),
            payload,
        );
        match sessions
            .claim_background_session_wake(&event, &job.id, None)
            .await?
        {
            crate::memory::BackgroundSessionWakeClaim::Accepted { event } => {
                self.bus.dispatch_persisted(event).await?;
            }
            crate::memory::BackgroundSessionWakeClaim::Existing { event_id } => {
                tracing::debug!(
                    execution_job_id = %job.id,
                    event_id,
                    event_code = "tool.background_result.wake_replay",
                    "Background terminal-result Session wake was already committed; skipping redelivery"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::StaleCheckpoint => {
                tracing::debug!(
                    execution_job_id = %job.id,
                    event_code = "tool.background_result.stale_generation",
                    "Dropped a terminal-result Session wake whose durable generation no longer matches"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::ArchivedSession => {
                tracing::warn!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_code = "tool.background_result.session_archived",
                    "Terminal-result Session wake was suppressed for an archived Session and recorded atomically"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::MissingSession => {
                tracing::error!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_code = "tool.background_result.session_missing",
                    "Terminal-result Session wake found no owning Session; ExecutionJob Session foreign key integrity is broken"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::RouteConflict {
                registered_context_id,
            } => {
                tracing::error!(
                    execution_job_id = %job.id,
                    session_id = %job.session_id,
                    event_context_id = %job.context_id,
                    registered_context_id,
                    event_code = "tool.background_result.context_route_conflict",
                    "Terminal-result Session wake Context route conflicted with its Session registry and was closed with operator attention"
                );
            }
            crate::memory::BackgroundSessionWakeClaim::ForbiddenPrincipal { principal_id } => {
                tracing::warn!(
                    execution_job_id = %job.id,
                    principal_id,
                    event_code = "tool.background_result.principal_unbound",
                    "Dropped a terminal-result Session wake whose principal is no longer bound to the Session"
                );
            }
        }
        Ok(())
    }

    pub(in crate::tool) async fn maybe_escalate_terminal_background_result(
        &self,
        job: &ExecutionJobRecord,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let Some(sessions) = self.sessions.as_ref() else {
            return Ok(());
        };
        let owner = sessions.get_thread(&job.thread_id).await?;
        match resolve_wake_route(
            BackgroundWakeKind::TerminalResult,
            false,
            &job.session_id,
            owner.as_ref(),
        ) {
            WakeRoute::DirectThread { .. } => return Ok(()),
            WakeRoute::Suppress { reason } => {
                tracing::debug!(
                    execution_job_id = %job.id,
                    ?reason,
                    event_code = "tool.background_result.wake_suppressed",
                    "Skipped terminal-result Session escalation by typed wake routing"
                );
                return Ok(());
            }
            WakeRoute::SessionEscalation { .. } => {}
        }
        let Some(event_id) = job.result_event_id.as_deref() else {
            return Ok(());
        };
        let mut events = self
            .events
            .query(QueryFilter {
                event_id: Some(event_id.to_string()),
                ..Default::default()
            })
            .await?;
        if events.len() != 1 {
            return Ok(());
        }
        self.escalate_terminal_result_to_session(job, &events.remove(0))
            .await
    }
}

pub(in crate::tool) fn applied_background_job(
    receipt: JobReceipt,
    operation: &str,
) -> Result<ExecutionJobRecord, Box<dyn std::error::Error + Send + Sync>> {
    match receipt {
        JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
        JobReceipt::Conflict { current, .. } => Err(format!(
            "background ExecutionJob {} {} revision conflict (current r{})",
            current.id, operation, current.revision
        )
        .into()),
        JobReceipt::Rejected {
            current, reason, ..
        } => Err(format!(
            "background ExecutionJob {} {} was rejected: {}",
            current.id, operation, reason
        )
        .into()),
        JobReceipt::NotFound { .. } => {
            Err(format!("Background ExecutionJob does not exist during {operation}").into())
        }
    }
}

/// Why a background wake is being delivered. Shared owner-state resolution
/// never implies a shared fallback: TerminalResult and Checkpoint choose
/// independently among DirectThread, Session upgrade, and suppression.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::tool) enum BackgroundWakeKind {
    TerminalResult,
    Checkpoint,
}

/// Typed reason a wake must not be upgraded to a Session DialogueTurn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::tool) enum WakeSuppression {
    /// Stale BackgroundWake Timer whose Job already reached a terminal status.
    JobAlreadyTerminal,
    /// Attached child owned by a Thread/Evaluation supervisor. Session
    /// escalation would steal the result from that supervisor.
    SupervisorOwnedChild,
}

/// Authoritative delivery target for one background wake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::tool) enum WakeRoute {
    DirectThread { thread_id: String },
    SessionEscalation { session_id: String },
    Suppress { reason: WakeSuppression },
}

/// Convert a physical background-result/checkpoint payload into a fresh
/// Session DialogueTurn payload. The old physical route remains available as
/// explicit `source_*` provenance, but must not be interpreted as the parent
/// or root of the new Runtime Wake.
pub(in crate::tool) fn prepare_background_session_wake_payload(
    payload: &mut serde_json::Map<String, serde_json::Value>,
) {
    for key in [
        "wake_policy",
        "activation_id",
        "attempt_id",
        "thread_id",
        "root_turn_id",
        "parent_activation_id",
        "trigger_event_id",
        "trigger_sequence",
    ] {
        payload.remove(key);
    }
    payload.insert(
        "wake_policy".to_string(),
        serde_json::json!("session_fallback"),
    );
}

pub(in crate::tool) fn owner_accepts_direct_signal(owner: &ThreadRecord) -> bool {
    !owner.lifecycle.is_terminal()
}

pub(in crate::tool) fn supervisor_owned_child(owner: &ThreadRecord) -> bool {
    matches!(
        owner.supervision.supervisor_kind,
        ThreadSupervisorKind::Thread | ThreadSupervisorKind::Evaluation
    )
}

pub(in crate::tool) fn resolve_wake_route(
    kind: BackgroundWakeKind,
    job_is_terminal: bool,
    session_id: &str,
    owner: Option<&ThreadRecord>,
) -> WakeRoute {
    // Checkpoints of an already-terminal Job are stale Timers. Terminal-result
    // recovery still needs a Session upgrade even though the Job row is terminal,
    // so this guard is kind-specific.
    if job_is_terminal && kind == BackgroundWakeKind::Checkpoint {
        return WakeRoute::Suppress {
            reason: WakeSuppression::JobAlreadyTerminal,
        };
    }
    match owner {
        Some(thread) if owner_accepts_direct_signal(thread) => WakeRoute::DirectThread {
            thread_id: thread.id.clone(),
        },
        Some(thread) if supervisor_owned_child(thread) => WakeRoute::Suppress {
            reason: WakeSuppression::SupervisorOwnedChild,
        },
        Some(thread) => WakeRoute::SessionEscalation {
            session_id: if session_id.is_empty() {
                thread.session_id.clone()
            } else {
                session_id.to_string()
            },
        },
        None => WakeRoute::SessionEscalation {
            session_id: session_id.to_string(),
        },
    }
}

pub(in crate::tool) fn background_wake_timer_id(task_id: &str) -> String {
    format!("background-wake:{task_id}")
}
