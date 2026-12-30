use super::*;
use crate::memory::ExecutionJobMutation;
use crate::orchestrator::edit_barrier;

pub(in crate::orchestrator::orchestrator) struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Keeps the durable ExecutionJob lease fresh for long-running physical tools
/// (for example offline mobile compute or waiting Edge commands) without
/// adding any database write for short calls whose execution finishes before
/// the first interval elapses.
fn spawn_execution_job_lease_heartbeat(
    manager: Arc<ExecutionJobManager<dyn ExecutionJobStore>>,
    job_id: String,
    claim_token: String,
    lease_ttl_secs: u64,
) -> AbortOnDrop {
    let interval = std::time::Duration::from_secs((lease_ttl_secs / 3).clamp(5, 30));
    spawn_execution_job_lease_heartbeat_with_interval(
        manager,
        job_id,
        claim_token,
        lease_ttl_secs,
        interval,
    )
}

pub(in crate::orchestrator::orchestrator) fn spawn_execution_job_lease_heartbeat_with_interval(
    manager: Arc<ExecutionJobManager<dyn ExecutionJobStore>>,
    job_id: String,
    claim_token: String,
    lease_ttl_secs: u64,
    interval: std::time::Duration,
) -> AbortOnDrop {
    let lease_ttl = chrono::Duration::seconds(i64::try_from(lease_ttl_secs).unwrap_or(120));
    AbortOnDrop(tokio::spawn(async move {
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
        loop {
            ticker.tick().await;
            let current = match manager.store().get_execution_job(&job_id).await {
                Ok(Some(job)) => job,
                Ok(None) => break,
                Err(error) => {
                    tracing::debug!(
                        event_code = "orchestrator.execution_job.lease_heartbeat_read_failed",
                        job_id = %job_id,
                        %error,
                        "Failed to read Execution Job before lease heartbeat; retrying on next tick"
                    );
                    continue;
                }
            };
            match current.status {
                ExecutionJobStatus::Running => {
                    if current.claim_token.as_deref() != Some(claim_token.as_str()) {
                        break;
                    }
                    let receipt = manager
                        .heartbeat(
                            &current.id,
                            current.revision,
                            JobHeartbeat {
                                claim_token: &claim_token,
                                lease_expires_at: Utc::now() + lease_ttl,
                                side_effect_started_at: None,
                                progress_ref: None,
                            },
                        )
                        .await;
                    match receipt {
                        Ok(JobReceipt::Applied { .. } | JobReceipt::Existing { .. })
                        | Ok(JobReceipt::Conflict { .. }) => {}
                        Ok(JobReceipt::Rejected { current, .. })
                            if current.status == ExecutionJobStatus::WaitingApproval => {}
                        Ok(JobReceipt::Rejected { .. } | JobReceipt::NotFound { .. }) => break,
                        Err(error) => {
                            tracing::debug!(
                                event_code = "orchestrator.execution_job.lease_heartbeat_failed",
                                job_id = %job_id,
                                %error,
                                "Execution Job lease heartbeat failed; retrying on next tick"
                            );
                        }
                    }
                }
                ExecutionJobStatus::WaitingApproval => {
                    // Edge approval escalation temporarily parks the job; keep
                    // polling so heartbeats resume if our claim is restored.
                }
                ExecutionJobStatus::Queued
                | ExecutionJobStatus::Succeeded
                | ExecutionJobStatus::Failed
                | ExecutionJobStatus::Cancelled
                | ExecutionJobStatus::Lost => break,
            }
        }
    }))
}

impl Orchestrator {
    // An offline one-shot choice is persisted on the input, not bound to
    // the Thread yet. Inheriting it must not start a job or switch machines.
    pub(super) async fn deferred_thread_target(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<String>, DynError> {
        Ok(self
            .store
            .query(crate::memory::QueryFilter {
                event_id: Some(root_turn_id.to_owned()),
                session_id: Some(session_id.to_owned()),
                ..Default::default()
            })
            .await?
            .into_iter()
            .find(|event| event.id == root_turn_id)
            .and_then(|event| {
                event
                    .payload
                    .get("deferred_target_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(ToOwned::to_owned)
            }))
    }

    pub(super) async fn resolve_unbound_session_physical_target(
        &self,
        session_store: &Arc<dyn crate::memory::SessionStore>,
        dispatcher: &crate::execution_target::ExecutionTargetDispatcher,
        thread: &ThreadRecord,
        principal_id: Option<&str>,
        routing: crate::tool::ToolExecutionRouting,
    ) -> Result<String, DynError> {
        let deferred_target_id = self
            .deferred_thread_target(&thread.session_id, &thread.root_turn_id)
            .await?;
        let selected_id = match deferred_target_id {
            Some(id) => Some(id),
            None => session_store
                .get_session(&thread.session_id)
                .await?
                .and_then(|session| session.default_target_id)
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty()),
        };
        let Some(selected_id) = selected_id else {
            return Ok(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string());
        };
        let target = dispatcher
            .target_store()
            .get_execution_target(&selected_id)
            .await?;
        if target.as_ref().is_some_and(|t| t.status.accepts_jobs())
            || routing == crate::tool::ToolExecutionRouting::TargetInspection
        {
            return Ok(selected_id);
        }
        // The ordinary dispatcher authorizes before revealing target state.
        // Preserve that boundary when emitting an early unavailability receipt.
        if let Some(target) = target.as_ref() {
            dispatcher
                .ensure_target_authorized(
                    target,
                    principal_id,
                    &thread.agent_id,
                    &thread.context_id,
                    &thread.id,
                )
                .await?;
        }
        let target_name = target.as_ref().map(|t| t.name.clone());
        let status = target
            .map(|t| t.status.as_str().to_string())
            .unwrap_or_else(|| "missing".to_string());
        Err(Box::new(
            crate::execution_target::ExecutionTargetRequired::selected_unavailable(
                selected_id,
                target_name,
                status,
            ),
        ))
    }

    pub(in crate::orchestrator::orchestrator) async fn plan_execution_job(
        &self,
        plan: &PlanExecutionRecord,
        effect: &crate::sexpr_eval::PlanEffect,
        effect_tool_call_id: &str,
    ) -> PlanExecutionResult<NewExecutionJob> {
        let crate::sexpr_eval::PlanEffect::Call {
            tool: tool_name,
            arguments,
            ..
        } = effect
        else {
            return Err("Only a call effect can plan an Execution Job".into());
        };
        let tool = self
            .registry
            .get(tool_name)
            .ok_or_else(|| format!("Yao Plan called unregistered tool '{tool_name}'"))?;
        let raw_arguments = serde_json::to_string(arguments)?;
        if tool.execution_class_for_arguments(&raw_arguments)
            != crate::tool::ToolExecutionClass::PhysicalJob
        {
            return Err(format!(
                "Yao Plan (call {tool_name} ...) must enter a Physical Execution Job; a LogicalInline tool cannot bypass its control plane"
            )
            .into());
        }

        let invocation = crate::execution_target::split_target_argument(&raw_arguments)?;
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Yao Plan physical call requires a persistent ThreadStore")?;
        let thread = session_store
            .get_thread(&plan.thread_id)
            .await?
            .ok_or_else(|| format!("Yao Plan Thread '{}' does not exist", plan.thread_id))?;
        if thread.context_id != plan.context_id
            || thread.session_id != plan.session_id
            || thread.agent_id != plan.agent_id
            || thread.initiating_principal_id != plan.initiating_principal_id
        {
            return Err(
                "Yao Plan and execution Thread have inconsistent authoritative routes".into(),
            );
        }
        // Evaluation ownership and capability-lease scope are not the same
        // authority. A dialogue can create an Objective before its Plan runs,
        // without becoming an Objective-supervised Thread. Freeze exactly the
        // same durable supervision scope that physical preflight uses below.
        let objective_scope_id =
            active_objective_scope_id(self.plan_store.as_deref(), &thread).await?;
        let routing = tool.execution_routing_for_arguments(&invocation.tool_arguments)?;
        if routing == crate::tool::ToolExecutionRouting::ArtifactTransfer {
            let transfer = crate::artifact::transfer_request_from_tool_arguments(
                &raw_arguments,
                format!("transfer:{effect_tool_call_id}"),
            )?;
            let dispatcher = self
                .execution_targets
                .as_ref()
                .ok_or("Yao Plan Artifact Transfer is missing ExecutionTargetDispatcher")?;
            let (source, destination) = dispatcher
                .validate_artifact_transfer(
                    &transfer,
                    &raw_arguments,
                    plan.initiating_principal_id.as_deref(),
                    &plan.agent_id,
                    &plan.context_id,
                    &plan.thread_id,
                )
                .await?;
            let mut request = serde_json::from_str(&raw_arguments)?;
            crate::execution_target::attach_artifact_transfer_routes(
                &mut request,
                &crate::execution_target::ArtifactTransferRouteSnapshot {
                    source: crate::execution_target::ExecutionRouteSnapshot::freeze(&source),
                    destination: crate::execution_target::ExecutionRouteSnapshot::freeze(
                        &destination,
                    ),
                },
            )?;
            attach_execution_join_route(&mut request, None, false)?;
            if let Some(objective_id) = objective_scope_id.as_deref() {
                request
                    .as_object_mut()
                    .ok_or("Yao Plan Execution Job request must be a JSON object")?
                    .insert(
                        CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY.to_string(),
                        json!(objective_id),
                    );
            }
            let full_access = self.durable_approvals.as_ref().is_some_and(|services| {
                services
                    .broker
                    .profile_for_session(&plan.session_id)
                    .full_access()
            });
            let requirement = if full_access {
                None
            } else {
                let local = if source.kind == crate::memory::ExecutionTargetKind::InProcessLocal
                    || destination.kind == crate::memory::ExecutionTargetKind::InProcessLocal
                {
                    tool.approval_requirement(&raw_arguments)?
                } else {
                    None
                };
                let remote =
                    crate::execution_target::remote_artifact_transfer_approval_requirement(
                        &source,
                        &destination,
                        &transfer,
                    )?;
                merge_artifact_transfer_requirements(local, remote)
            };
            return ExecutionJobSpec {
                activation_id: plan.activation_id.clone(),
                thread_id: plan.thread_id.clone(),
                agent_id: plan.agent_id.clone(),
                context_id: plan.context_id.clone(),
                session_id: plan.session_id.clone(),
                initiating_principal_id: plan.initiating_principal_id.clone(),
                target_id: destination.id,
                tool_call_id: effect_tool_call_id.to_string(),
                tool_name: tool_name.clone(),
                request,
                retry_safety: tool.retry_safety_for_arguments(&raw_arguments),
                requires_approval: requirement.is_some(),
            }
            .into_new_job();
        }
        let dispatcher = self
            .execution_targets
            .as_ref()
            .ok_or("Yao Plan Physical Execution is missing ExecutionTargetDispatcher")?;
        let effective_target_id = if routing.uses_runtime_host() {
            if invocation.explicit_target && !routing.accepts_explicit_target(&invocation.target_id)
            {
                return Err(format!(
                    "Host tool '{}' executes only on '{}'; the Yao Plan cannot route it to '{}'",
                    tool.name(),
                    crate::execution_target::DEFAULT_EXECUTION_TARGET_ID,
                    invocation.target_id
                )
                .into());
            }
            crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()
        } else if routing == crate::tool::ToolExecutionRouting::SourceTarget {
            crate::tool::resource_read::source_target(&invocation)?
        } else if invocation.explicit_target {
            invocation.target_id.clone()
        } else if let Some(bound_target_id) = thread.target_id.clone() {
            bound_target_id
        } else {
            self.resolve_unbound_session_physical_target(
                &session_store,
                dispatcher,
                &thread,
                plan.initiating_principal_id.as_deref(),
                routing,
            )
            .await?
        };
        if routing == crate::tool::ToolExecutionRouting::ThreadTarget {
            if let Some(bound_target_id) = thread.target_id.as_deref() {
                if bound_target_id != effective_target_id {
                    return Err(format!(
                        "Thread '{}' is already bound to Execution Target '{}'; the Yao Plan cannot switch it to '{}'",
                        thread.id, bound_target_id, effective_target_id
                    )
                    .into());
                }
            }
        }
        let target = dispatcher
            .validate_for_tool_with_routing(
                &effective_target_id,
                tool.name(),
                routing,
                &invocation.tool_arguments,
                plan.initiating_principal_id.as_deref(),
                &plan.agent_id,
                &plan.context_id,
                &plan.thread_id,
            )
            .await?;
        if routing == crate::tool::ToolExecutionRouting::ThreadTarget && thread.target_id.is_none()
        {
            match session_store
                .bind_thread_target(&thread.id, thread.revision, &effective_target_id)
                .await?
            {
                ThreadMutation::Updated(_) => {}
                ThreadMutation::Conflict { current }
                    if current.target_id.as_deref() == Some(effective_target_id.as_str()) => {}
                ThreadMutation::Conflict { current } => {
                    return Err(format!(
                        "Thread '{}' has a concurrent Execution Target binding conflict: current='{}', requested='{}'",
                        current.id,
                        current.target_id.as_deref().unwrap_or("unbound"),
                        effective_target_id
                    )
                    .into())
                }
                ThreadMutation::NotFound => {
                    return Err(format!(
                        "Yao Plan Thread '{}' disappeared while binding its Target",
                        thread.id
                    )
                    .into())
                }
            }
        }
        let mut request = serde_json::from_str(&invocation.tool_arguments).unwrap_or_else(|_| {
            json!({
                "raw_arguments": invocation.tool_arguments,
            })
        });
        crate::execution_target::attach_route_snapshot(
            &mut request,
            &crate::execution_target::ExecutionRouteSnapshot::freeze(&target),
        )?;
        attach_execution_join_route(&mut request, None, false)?;
        if let Some(objective_id) = objective_scope_id.as_deref() {
            request
                .as_object_mut()
                .ok_or("Yao Plan Execution Job request must be a JSON object")?
                .insert(
                    CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY.to_string(),
                    json!(objective_id),
                );
        }
        let requirement = if target.kind == crate::memory::ExecutionTargetKind::InProcessLocal
            || crate::browser_edge::is_browser_program(&target.id, tool.name())
            || crate::browser_use::browser_edge_action(&target.id, tool.name())
        {
            let roots = dispatcher
                .live_write_roots(
                    &target,
                    tool.name(),
                    &thread.id,
                    &thread.agent_id,
                    &thread.session_id,
                    thread.initiating_principal_id.as_deref(),
                )
                .await?;
            crate::permission::write_roots::ACTIVE.sync_scope(roots, || {
                tool.approval_requirement(&invocation.tool_arguments)
            })?
        } else if self.durable_approvals.as_ref().is_some_and(|services| {
            services
                .broker
                .profile_for_session(&plan.session_id)
                .full_access()
        }) {
            None
        } else if target.kind == crate::memory::ExecutionTargetKind::EdgeNode {
            crate::execution_target::edge_node_preflight_approval_requirement(
                &target,
                tool.name(),
                &invocation.tool_arguments,
            )?
        } else {
            Some(crate::execution_target::remote_target_approval_requirement(
                &target,
                tool.name(),
                &invocation.tool_arguments,
            )?)
        };
        ExecutionJobSpec {
            activation_id: plan.activation_id.clone(),
            thread_id: plan.thread_id.clone(),
            agent_id: plan.agent_id.clone(),
            context_id: plan.context_id.clone(),
            session_id: plan.session_id.clone(),
            initiating_principal_id: plan.initiating_principal_id.clone(),
            target_id: effective_target_id,
            tool_call_id: effect_tool_call_id.to_string(),
            tool_name: tool_name.clone(),
            request,
            retry_safety: tool.retry_safety_for_arguments(&invocation.tool_arguments),
            requires_approval: requirement.is_some(),
        }
        .into_new_job()
    }

    #[cfg(any(feature = "remote-store", test))]
    pub(crate) fn active_plan_child_count(&self) -> usize {
        self.plan_child_runners.len()
    }

    #[cfg(test)]
    pub(crate) async fn waiting_plan_runner_count(&self) -> usize {
        let slots = self
            .activation_admission_slots
            .iter()
            .map(|entry| Arc::clone(entry.value()))
            .collect::<Vec<_>>();
        let mut count = 0;
        for slot in slots {
            count += slot.state.lock().await.waiting_plans;
        }
        count
    }

    pub(in crate::orchestrator::orchestrator) async fn suspend_activation_admission(
        &self,
        activation_id: &str,
    ) -> PlanExecutionResult<PlanAdmissionSuspension> {
        let slot = self
            .activation_admission_slots
            .get(activation_id)
            .map(|entry| Arc::clone(entry.value()))
            .ok_or("PlanExecution is missing its admission-permit holder while waiting for a child task")?;
        slot.suspend_for_plan().await?;
        Ok(PlanAdmissionSuspension {
            slot,
            released: false,
        })
    }

    pub(in crate::orchestrator::orchestrator) fn spawn_plan_children(
        &self,
        children: Vec<PlanExecutionRecord>,
    ) -> futures_util::future::BoxFuture<'_, PlanExecutionResult<()>> {
        // Erase the recursive parent -> child -> parent Future type while
        // retaining Send and structured registration before tokio::spawn.
        Box::pin(async move {
            let orchestrator = self
                .self_ref
                .get()
                .cloned()
                .ok_or("Orchestrator has not started and cannot schedule a Yao child Plan")?;
            for child in children {
                if child.status.is_terminal()
                    || self.plan_child_runners.contains(&child.id)
                    || !self
                        .activation_admission_slots
                        .contains_key(&child.activation_id)
                    || self.activation_route(&child.activation_id).is_none()
                    || self.deferred_plan_approval(&child).await?.is_some()
                {
                    continue;
                }
                let program: crate::sexpr_eval::Program =
                    serde_json::from_value(child.program_json.clone())?;
                let route = PlanExecutionRoute {
                    activation_id: child.activation_id.clone(),
                    thread_id: child.thread_id.clone(),
                    agent_id: child.agent_id.clone(),
                    context_id: child.context_id.clone(),
                    session_id: child.session_id.clone(),
                    initiating_principal_id: child.initiating_principal_id.clone(),
                    tool_call_id: child.tool_call_id.clone(),
                    objective_id: child.objective_id.clone(),
                    objective_evaluation_id: child.objective_evaluation_id.clone(),
                };
                let Some(registration) = self
                    .plan_child_runners
                    .register(&child.id, Arc::clone(&self.plan_reconcile_wakeup))
                else {
                    continue;
                };
                let weak = orchestrator.clone();
                tokio::spawn(async move {
                    let _registration = registration;
                    let Some(orchestrator) = weak.upgrade() else {
                        return;
                    };
                    let child_id = child.id;
                    if let Err(error) = orchestrator.execute_durable_plan(route, program).await {
                        if error.downcast_ref::<DeferredPlanApproval>().is_some() {
                            return;
                        }
                        tracing::error!(
                            plan_execution_id = %child_id,
                            %error,
                            event_code = "plan_execution.child_failed",
                            "A durable Yao child Plan ended with failure"
                        );
                    }
                });
            }
            Ok(())
        })
    }

    pub(in crate::orchestrator::orchestrator) async fn execute_durable_plan(
        &self,
        route: PlanExecutionRoute,
        program: crate::sexpr_eval::Program,
    ) -> PlanExecutionResult<serde_json::Value> {
        // Plan runners may resume in a new task or after restart. Recover the
        // permission choice from the same accepted root as the Evaluation.
        let permissions = crate::permission::RequestPermissions::for_execution(
            &self.context_engine,
            &route.activation_id,
            &route.agent_id,
            &route.context_id,
            &route.session_id,
            route.initiating_principal_id.as_deref(),
        )
        .await?
        .unwrap_or_default();
        let session_id = route.session_id.clone();
        crate::permission::CURRENT_REQUEST_PERMISSION_MODE
            .scope(
                (session_id.clone(), permissions.mode),
                crate::permission::write_roots::REQUEST.scope(
                    permissions.roots,
                    crate::tool::CURRENT_SESSION_ID.scope(
                        session_id,
                        Box::pin(self.execute_durable_plan_in_scope(route, program)),
                    ),
                ),
            )
            .await
    }

    async fn execute_durable_plan_in_scope(
        &self,
        route: PlanExecutionRoute,
        program: crate::sexpr_eval::Program,
    ) -> PlanExecutionResult<serde_json::Value> {
        let store = self
            .plan_store
            .as_ref()
            .ok_or("Runtime has no PlanExecution Store configured")?;
        let mut coordinator =
            PlanExecutionCoordinator::new(Arc::clone(store), Arc::clone(&self.registry))
                .with_context_engine(Arc::clone(&self.context_engine));
        if let Some(supervisor) = self.objective_supervisor.as_ref() {
            coordinator = coordinator.with_objective_supervisor(Arc::clone(supervisor));
        }
        let planner = OrchestratorPlanCallPlanner {
            orchestrator: self
                .self_ref
                .get()
                .cloned()
                .ok_or("Orchestrator has not started and cannot execute a persistent Plan")?,
        };
        let ordinary_evaluation_id = if route.objective_evaluation_id.is_none() {
            self.context_engine
                .session_store()
                .ok_or("Yao Plan requires a persistent ThreadStore")?
                .get_thread_activation(&route.activation_id)
                .await?
                .map(|activation| activation.root_turn_id)
        } else {
            None
        };
        let direct_evaluation_id = route
            .objective_evaluation_id
            .as_deref()
            .or(ordinary_evaluation_id.as_deref())
            .unwrap_or(route.activation_id.as_str());
        let binding = load_evaluation_harness_binding(self.store.as_ref(), direct_evaluation_id)
            .await?
            .or(match route.objective_id.as_deref() {
                Some(objective_id) => {
                    load_objective_harness_binding(
                        self.store.as_ref(),
                        &route.context_id,
                        objective_id,
                    )
                    .await?
                }
                None => None,
            });
        let artifact_binding = if let Some(binding) = binding {
            let harness = recover_bound_harness(
                self.store.as_ref(),
                &self.harness_registry,
                &binding.harness_id,
                &binding.harness_version,
            )
            .await?;
            if harness.artifact_hash().as_deref() != Some(binding.artifact_hash.as_str()) {
                return Err("Plan Harness binding hash is inconsistent with the Registry".into());
            }
            PlanArtifactBinding {
                harness_id: Some(binding.harness_id),
                harness_version: Some(binding.harness_version),
                source_artifact_hash: Some(binding.artifact_hash),
            }
        } else {
            PlanArtifactBinding::default()
        };
        let mut plan = coordinator
            .ensure(route.clone(), &program, artifact_binding)
            .await?;
        let worker_id = format!("plan-runner-{}", self.runtime_claimant_id);
        let mut suspended_admission = None;

        loop {
            if plan.status == PlanExecutionStatus::Waiting {
                if suspended_admission.is_none() {
                    suspended_admission = Some(
                        self.suspend_activation_admission(&route.activation_id)
                            .await?,
                    );
                }
            } else if let Some(suspended) = suspended_admission.take() {
                suspended.release().await?;
            }
            match plan.status {
                PlanExecutionStatus::Succeeded => {
                    return Ok(plan.result_json.unwrap_or(serde_json::Value::Null));
                }
                PlanExecutionStatus::Failed | PlanExecutionStatus::Cancelled => {
                    return Err(plan
                        .error
                        .unwrap_or_else(|| {
                            format!(
                                "PlanExecution '{}' is already {}",
                                plan.id,
                                plan.status.as_str()
                            )
                        })
                        .into());
                }
                PlanExecutionStatus::Queued => {
                    let claim_token = format!(
                        "plan_claim_{}_{}_{}",
                        plan.id,
                        self.runtime_claimant_id,
                        Utc::now().timestamp_nanos_opt().unwrap_or(0)
                    );
                    let receipt = coordinator
                        .drive_once(
                            &plan.id,
                            plan.revision,
                            &worker_id,
                            &claim_token,
                            Utc::now() + chrono::Duration::seconds(60),
                            &planner,
                        )
                        .await?;
                    plan = match receipt {
                        PlanDriveReceipt::WaitingForEvaluation {
                            plan,
                            request_event,
                            ..
                        } => {
                            // The Store committed the infer Event, child Thread, and
                            // pending Signal atomically with this Plan suspension.
                            // Release the parent's physical Activation slot before
                            // waking the child, and bypass the EventBus permit held
                            // by this still-live parent handler. Both capacities can
                            // otherwise deadlock when their configured limit is one.
                            if suspended_admission.is_none() {
                                suspended_admission = Some(
                                    self.suspend_activation_admission(&route.activation_id)
                                        .await?,
                                );
                            }
                            // Wake the ordinary chat router with that already-durable
                            // Event so it can claim the Signal and materialize the
                            // child Activation. A restart remains the crash-window
                            // fallback through recover_pending_thread_signals().
                            self.bus
                                .dispatch_persisted_child_handoff(*request_event)
                                .await?;
                            plan
                        }
                        PlanDriveReceipt::WaitingForActionGroup { plan, .. }
                        | PlanDriveReceipt::WaitingForPlanExecution { plan, .. } => {
                            if suspended_admission.is_none() {
                                suspended_admission = Some(
                                    self.suspend_activation_admission(&route.activation_id)
                                        .await?,
                                );
                            }
                            plan
                        }
                        PlanDriveReceipt::WaitingForExecutionJob { plan, .. }
                        | PlanDriveReceipt::Succeeded { plan, .. }
                        | PlanDriveReceipt::Failed { plan, .. } => plan,
                        PlanDriveReceipt::Conflict {
                            current: Some(current),
                            ..
                        } => current,
                        PlanDriveReceipt::Conflict {
                            current: None,
                            reason,
                        } => return Err(reason.into()),
                    };
                }
                PlanExecutionStatus::Running => {
                    if plan
                        .lease_expires_at
                        .is_some_and(|expires_at| expires_at <= Utc::now())
                    {
                        // An expired deterministic step is safe to reclaim:
                        // no physical or model side effect happens before the
                        // atomic suspension boundary.
                        let claim_token = format!(
                            "plan_reclaim_{}_{}_{}",
                            plan.id,
                            self.runtime_claimant_id,
                            Utc::now().timestamp_nanos_opt().unwrap_or(0)
                        );
                        let receipt = coordinator
                            .drive_once(
                                &plan.id,
                                plan.revision,
                                &worker_id,
                                &claim_token,
                                Utc::now() + chrono::Duration::seconds(60),
                                &planner,
                            )
                            .await?;
                        plan = match receipt {
                            PlanDriveReceipt::WaitingForEvaluation {
                                plan,
                                request_event,
                                ..
                            } => {
                                // A reclaimed deterministic step can cross the
                                // same durable infer hand-off as an ordinary queued
                                // step, so it owns the identical dispatch boundary.
                                if suspended_admission.is_none() {
                                    suspended_admission = Some(
                                        self.suspend_activation_admission(&route.activation_id)
                                            .await?,
                                    );
                                }
                                self.bus
                                    .dispatch_persisted_child_handoff(*request_event)
                                    .await?;
                                plan
                            }
                            PlanDriveReceipt::WaitingForActionGroup { plan, .. }
                            | PlanDriveReceipt::WaitingForPlanExecution { plan, .. } => {
                                if suspended_admission.is_none() {
                                    suspended_admission = Some(
                                        self.suspend_activation_admission(&route.activation_id)
                                            .await?,
                                    );
                                }
                                plan
                            }
                            PlanDriveReceipt::WaitingForExecutionJob { plan, .. }
                            | PlanDriveReceipt::Succeeded { plan, .. }
                            | PlanDriveReceipt::Failed { plan, .. } => plan,
                            PlanDriveReceipt::Conflict {
                                current: Some(current),
                                ..
                            } => current,
                            PlanDriveReceipt::Conflict {
                                current: None,
                                reason,
                            } => return Err(reason.into()),
                        };
                    } else {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        plan = store
                            .get_plan_execution(&plan.id)
                            .await?
                            .ok_or("PlanExecution disappeared while running")?;
                    }
                }
                PlanExecutionStatus::Waiting => match plan.pending_kind {
                    Some(PlanExecutionWaitKind::ExecutionJob) => {
                        let job_id = plan
                            .pending_id
                            .clone()
                            .ok_or("waiting(execution_job) is missing pending_id")?;
                        let job = store
                            .get_execution_job(&job_id)
                            .await?
                            .ok_or_else(|| format!("Execution Job '{job_id}' does not exist"))?;
                        if job.status.is_terminal() {
                            plan = plan_from_resume(
                                coordinator
                                    .reconcile_execution_job(&plan.id, &job.id)
                                    .await?,
                            )?;
                            continue;
                        }
                        if matches!(
                            job.status,
                            ExecutionJobStatus::Queued | ExecutionJobStatus::WaitingApproval
                        ) {
                            if let Err(error) = self.execute_plan_call(&route, &plan).await {
                                if error.downcast_ref::<DeferredPlanApproval>().is_some() {
                                    if let Some(suspended) = suspended_admission.take() {
                                        suspended.release().await?;
                                    }
                                }
                                return Err(error);
                            }
                        } else {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                        plan = store
                            .get_plan_execution(&plan.id)
                            .await?
                            .ok_or("PlanExecution disappeared while waiting for a Job")?;
                    }
                    Some(PlanExecutionWaitKind::Evaluation) => {
                        if let Some(deferred) = self.deferred_plan_approval(&plan).await? {
                            if let Some(suspended) = suspended_admission.take() {
                                suspended.release().await?;
                            }
                            return Err(deferred.into());
                        }
                        let activation_id = plan
                            .pending_id
                            .clone()
                            .ok_or("waiting(evaluation) is missing pending_id")?;
                        match store.get_thread_activation(&activation_id).await? {
                            Some(activation)
                                if activation.status == ThreadActivationStatus::Succeeded =>
                            {
                                let child_thread =
                                    store.get_thread_by_root(&activation.root_turn_id).await?;
                                if child_thread.as_ref().is_some_and(|thread| {
                                    thread.lifecycle == ThreadLifecycle::Open
                                        && thread.result_event_id.is_none()
                                }) {
                                    // Tool-using infer evaluations cross one
                                    // Activation boundary per assistant/tool
                                    // step.  The initial Activation succeeding
                                    // is only a hand-off; wait for the Thread's
                                    // durable result Event.
                                    tokio::time::sleep(Duration::from_millis(100)).await;
                                    plan = store
                                        .get_plan_execution(&plan.id)
                                        .await?
                                        .ok_or("PlanExecution disappeared while waiting for the Evaluation Thread")?;
                                    continue;
                                }
                                plan = plan_from_resume(
                                    coordinator
                                        .reconcile_evaluation(&plan.id, &activation.id)
                                        .await?,
                                )?;
                            }
                            Some(activation) if activation.status.is_terminal() => {
                                plan = plan_from_resume(
                                    coordinator
                                        .reconcile_evaluation(&plan.id, &activation.id)
                                        .await?,
                                )?;
                            }
                            Some(_) => {
                                // The infer request, its Signal Outbox row and
                                // the Plan wait are one transaction.  The child
                                // Activation is deliberately materialized by
                                // the asynchronous Scheduler router afterwards,
                                // so a short-lived non-terminal row is expected.
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                plan = store.get_plan_execution(&plan.id).await?.ok_or(
                                    "PlanExecution disappeared while waiting for an Evaluation",
                                )?;
                            }
                            None => {
                                // The Event, child Thread and pending Signal
                                // were committed with the Plan wait. A missing
                                // child Activation means the live router has
                                // not completed that durable handoff. Re-read
                                // and redispatch the exact Event instead of
                                // polling the absent row forever.
                                if Utc::now().signed_duration_since(plan.updated_at)
                                    >= chrono::Duration::seconds(60)
                                {
                                    let reason = format!(
                                        "PlanExecution '{}' infer Signal did not materialize a child Activation within 60 seconds",
                                        plan.id
                                    );
                                    plan = match store
                                        .cancel_plan_execution(
                                            &plan.id,
                                            plan.revision,
                                            Some(&reason),
                                        )
                                        .await?
                                    {
                                        PlanExecutionMutation::Updated(current)
                                        | PlanExecutionMutation::Existing(current)
                                        | PlanExecutionMutation::Conflict { current }
                                        | PlanExecutionMutation::Rejected {
                                            current: Some(current),
                                            ..
                                        } => current,
                                        PlanExecutionMutation::Rejected {
                                            current: None,
                                            reason,
                                        } => return Err(reason.into()),
                                        PlanExecutionMutation::NotFound => {
                                            return Err(format!(
                                                "PlanExecution '{}' disappeared while closing a handoff timeout",
                                                plan.id
                                            )
                                            .into())
                                        }
                                    };
                                    continue;
                                }
                                let owner = store
                                    .get_thread(&plan.thread_id)
                                    .await?
                                    .ok_or("Pending infer is missing its actual owning Thread")?;
                                let expected =
                                    pending_infer_request_event(&plan, owner.response_annotations)?;
                                let request_event = store
                                    .query(QueryFilter {
                                        event_id: Some(expected.id.clone()),
                                        context_id: Some(plan.context_id.clone()),
                                        ..Default::default()
                                    })
                                    .await?
                                    .into_iter()
                                    .find(|candidate| candidate.id == expected.id)
                                    .ok_or_else(|| {
                                        format!(
                                            "PlanExecution '{}' references infer Event '{}', which does not exist",
                                            plan.id, expected.id
                                        )
                                    })?;
                                self.bus
                                    .dispatch_persisted_child_handoff(request_event)
                                    .await?;
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                plan = store
                                    .get_plan_execution(&plan.id)
                                    .await?
                                    .ok_or("PlanExecution disappeared while resuming the Evaluation handoff")?;
                            }
                        }
                    }
                    Some(PlanExecutionWaitKind::ActionGroup) => {
                        let group_id = plan
                            .pending_id
                            .clone()
                            .ok_or("waiting(action_group) is missing pending_id")?;
                        let children = coordinator
                            .ensure_parallel_children_for_waiting(&plan)
                            .await?;
                        self.spawn_plan_children(children.clone()).await?;
                        if children.iter().all(|child| child.status.is_terminal()) {
                            plan = plan_from_resume(
                                coordinator
                                    .reconcile_action_group(&plan.id, &group_id)
                                    .await?,
                            )?;
                        } else if let Some(deferred) = self.deferred_plan_approval(&plan).await? {
                            if let Some(suspended) = suspended_admission.take() {
                                suspended.release().await?;
                            }
                            return Err(deferred.into());
                        } else {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            plan = store.get_plan_execution(&plan.id).await?.ok_or(
                                "PlanExecution disappeared while waiting for an Action Group",
                            )?;
                        }
                    }
                    Some(PlanExecutionWaitKind::PlanExecution) => {
                        let child_id = plan
                            .pending_id
                            .clone()
                            .ok_or("waiting(plan_execution) is missing pending_id")?;
                        let child = coordinator.ensure_program_child_for_waiting(&plan).await?;
                        self.spawn_plan_children(vec![child.clone()]).await?;
                        if child.status.is_terminal() {
                            plan = plan_from_resume(
                                coordinator
                                    .reconcile_program_child(&plan.id, &child_id)
                                    .await?,
                            )?;
                        } else if let Some(deferred) = self.deferred_plan_approval(&plan).await? {
                            if let Some(suspended) = suspended_admission.take() {
                                suspended.release().await?;
                            }
                            return Err(deferred.into());
                        } else {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            plan = store.get_plan_execution(&plan.id).await?.ok_or(
                                "PlanExecution disappeared while waiting for a Program child",
                            )?;
                        }
                    }
                    None => {
                        return Err("PlanExecution waiting state is missing pending_kind".into())
                    }
                },
            }
        }
    }

    pub(in crate::orchestrator::orchestrator) async fn execute_plan_call(
        &self,
        route: &PlanExecutionRoute,
        plan: &PlanExecutionRecord,
    ) -> PlanExecutionResult<()> {
        let machine: crate::sexpr_eval::PlanMachine =
            serde_json::from_value(plan.state_json.clone())?;
        let effect = machine
            .pending_effect()
            .cloned()
            .ok_or("PlanExecution is waiting for a Job but the machine has no pending effect")?;
        let crate::sexpr_eval::PlanEffect::Call {
            sequence,
            tool,
            arguments,
        } = effect
        else {
            return Err(
                "PlanExecution is waiting for a Job but the pending effect is not call".into(),
            );
        };
        let call_id = crate::plan_execution::deterministic_plan_effect_id(&plan.id, sequence)?;
        let response = crate::llm::Response {
            content: String::new(),
            tool_calls: vec![crate::llm::ToolCallRepr {
                id: call_id,
                r#type: "function".to_string(),
                func_name: tool.clone(),
                arguments: serde_json::to_string(&arguments)?,
            }],
        };
        Box::pin(self.execute_tool_calls(
            &route.session_id,
            &route.activation_id,
            response,
            "plan-execution",
            ToolExecutionOptions {
                result_budget_chars: None,
                response_annotation_bundle: None,
                context_tx_allowed: false,
                context_tx_cooldown: false,
                wake_on_output: false,
                plan_execution_id: Some(plan.id.clone()),
                continuation_tool_calls: None,
                allowed_tool_names: HashSet::from([tool]),
                record_assistant_call: false,
                model_attempt_id: None,
                calling_model: None,
                provider_continuation: None,
                prompt_cache_transport_seed: None,
                prompt_cache_lineage_step: None,
                context_view_manifest: None,
                harness_functions: None,
                harness_types: None,
            },
        ))
        .await?;
        Ok(())
    }

    async fn cancel_superseded_approvals_for_job(
        &self,
        services: &DurableApprovalServices,
        job_id: &str,
        reason: &str,
    ) -> Result<(), DynError> {
        let approvals = services
            .approvals
            .list_approvals(ApprovalFilter {
                job_id: Some(job_id.to_string()),
                pending_only: false,
                limit: Some(4),
                ..Default::default()
            })
            .await?;
        for approval in approvals {
            let mut current = approval;
            for _ in 0..8 {
                let cancellable = current.status.is_pending()
                    || (current.status == ApprovalStatus::Allowed
                        && current.grant_consumed_at.is_none());
                if !cancellable {
                    break;
                }
                let commit = services
                    .approvals
                    .commit_approval_cancellation(&current.id, current.revision, reason)
                    .await?;
                match commit.mutation {
                    ApprovalMutation::Updated(cancelled)
                    | ApprovalMutation::Existing(cancelled) => {
                        let decision = ApprovalDecision::Deny {
                            rationale: cancelled
                                .cancel_reason
                                .clone()
                                .unwrap_or_else(|| reason.to_string()),
                            risk_tags: vec!["runtime-cancelled".to_string()],
                        };
                        let _ = services
                            .human_approval_hub
                            .notify_decision(&cancelled.id, decision);
                        if commit.event_created {
                            if let Some(event) = commit.event {
                                let _ = self.bus.dispatch_persisted(event).await;
                            }
                        }
                        break;
                    }
                    ApprovalMutation::Conflict {
                        current: changed, ..
                    }
                    | ApprovalMutation::Rejected {
                        current: changed, ..
                    } => {
                        current = changed;
                    }
                    ApprovalMutation::NotFound | ApprovalMutation::Created(_) => break,
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::orchestrator::orchestrator) async fn prepare_physical_execution(
        &self,
        tool: &Arc<dyn Tool>,
        route: &ActivationRoute,
        agent_id: &str,
        thread_id: &str,
        context_id: &str,
        session_id: &str,
        attempt_id: &str,
        call: &crate::llm::ToolCallRepr,
        output_id: &str,
        timeout_secs: u64,
        action_group_id: Option<&str>,
        standalone_signal: bool,
        defer_human: bool,
    ) -> Result<PreparedPhysicalExecution, DynError> {
        let manager = self
            .execution_jobs
            .as_ref()
            .ok_or("Physical Execution is missing ExecutionJobManager")?;
        let invocation = match crate::execution_target::split_target_argument(&call.arguments) {
            Ok(invocation) => invocation,
            Err(error) => {
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    error.as_ref(),
                );
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
        };
        let session_store = self
            .context_engine
            .session_store()
            .ok_or("Physical Execution requires a persistent ThreadStore")?;
        let thread = session_store
            .get_thread(thread_id)
            .await?
            .ok_or_else(|| format!("Physical Execution Thread '{thread_id}' does not exist"))?;
        let objective_scope_id =
            active_objective_scope_id(self.plan_store.as_deref(), &thread).await?;
        let deterministic_job_id =
            crate::execution::deterministic_job_id(&route.activation_id, &call.id)?;
        let routing = match tool.execution_routing_for_arguments(&invocation.tool_arguments) {
            Ok(routing) => routing,
            Err(error) => {
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    error.as_ref(),
                );
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
        };
        let artifact_transfer = if routing == crate::tool::ToolExecutionRouting::ArtifactTransfer {
            match crate::artifact::transfer_request_from_tool_arguments(
                &invocation.tool_arguments,
                format!("transfer:{deterministic_job_id}"),
            ) {
                Ok(request) => Some(request),
                Err(error) => {
                    let mut output = physical_execution_preflight_rejected_tool_output(
                        output_id,
                        context_id,
                        session_id,
                        attempt_id,
                        call,
                        route,
                        action_group_id,
                        error.as_ref(),
                    );
                    self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                    return Ok(PreparedPhysicalExecution::Rejected(output));
                }
            }
        } else {
            None
        };
        let dispatcher = self
            .execution_targets
            .as_ref()
            .ok_or("Physical Execution is missing ExecutionTargetDispatcher")?;
        let effective_target_id = if let Some(transfer) = artifact_transfer.as_ref() {
            transfer.destination.target_id.clone()
        } else if routing.uses_runtime_host() {
            if invocation.explicit_target && !routing.accepts_explicit_target(&invocation.target_id)
            {
                let rejection = std::io::Error::other(format!(
                    "Host tool '{}' executes only on '{}' and cannot target '{}'",
                    tool.name(),
                    crate::execution_target::DEFAULT_EXECUTION_TARGET_ID,
                    invocation.target_id
                ));
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    &rejection,
                );
                output
                    .payload
                    .insert("target_id".to_string(), json!(invocation.target_id));
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
            crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string()
        } else if routing == crate::tool::ToolExecutionRouting::SourceTarget {
            match crate::tool::resource_read::source_target(&invocation) {
                Ok(target) => target,
                Err(error) => {
                    let mut output = physical_execution_preflight_rejected_tool_output(
                        output_id,
                        context_id,
                        session_id,
                        attempt_id,
                        call,
                        route,
                        action_group_id,
                        error.as_ref(),
                    );
                    self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                    return Ok(PreparedPhysicalExecution::Rejected(output));
                }
            }
        } else if invocation.explicit_target {
            invocation.target_id.clone()
        } else if let Some(bound_target_id) = thread.target_id.clone() {
            bound_target_id
        } else {
            self.resolve_unbound_session_physical_target(
                &session_store,
                dispatcher,
                &thread,
                route.initiating_principal_id.as_deref(),
                routing,
            )
            .await?
        };
        if artifact_transfer.is_none() {
            if let Err(error) = crate::execution_target::reject_unmanaged_ssh_invocation(
                &effective_target_id,
                tool.name(),
                &invocation.tool_arguments,
            ) {
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    error.as_ref(),
                );
                output
                    .payload
                    .insert("target_id".to_string(), json!(effective_target_id));
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
            if routing == crate::tool::ToolExecutionRouting::ThreadTarget {
                if let Some(bound_target_id) = thread.target_id.as_deref() {
                    if bound_target_id != effective_target_id {
                        let reason = format!(
                            "Thread '{}' is already bound to Execution Target '{}' and cannot switch implicitly to '{}'; use schedule_tx.spawn to create an Execution Thread bound to the new Target",
                            thread.id, bound_target_id, effective_target_id
                        );
                        let rejection = std::io::Error::other(reason);
                        let mut output = physical_execution_preflight_rejected_tool_output(
                            output_id,
                            context_id,
                            session_id,
                            attempt_id,
                            call,
                            route,
                            action_group_id,
                            &rejection,
                        );
                        output
                            .payload
                            .insert("target_id".to_string(), json!(effective_target_id));
                        output
                            .payload
                            .insert("bound_target_id".to_string(), json!(bound_target_id));
                        self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                        return Ok(PreparedPhysicalExecution::Rejected(output));
                    }
                }
            }
        }
        if let Some(existing) = manager
            .store()
            .get_execution_job(&deterministic_job_id)
            .await?
        {
            if let Some(event) = self.terminal_execution_event(&existing).await? {
                return Ok(PreparedPhysicalExecution::Terminal(event));
            }
        }
        let validated_targets = if let Some(transfer) = artifact_transfer.as_ref() {
            dispatcher
                .validate_artifact_transfer(
                    transfer,
                    &invocation.tool_arguments,
                    route.initiating_principal_id.as_deref(),
                    agent_id,
                    context_id,
                    thread_id,
                )
                .await
                .map(|(source, destination)| (destination, Some(source)))
        } else {
            dispatcher
                .validate_for_tool_with_routing(
                    &effective_target_id,
                    tool.name(),
                    routing,
                    &invocation.tool_arguments,
                    route.initiating_principal_id.as_deref(),
                    agent_id,
                    context_id,
                    thread_id,
                )
                .await
                .map(|target| (target, None))
        };
        let (target, source_target) = match validated_targets {
            Ok(targets) => targets,
            Err(error) => {
                if error
                    .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
                    .is_some()
                {
                    if routing == crate::tool::ToolExecutionRouting::TargetInspection {
                        let reason = if invocation.explicit_target {
                            format!(
                                "Execution Target '{}' is disabled on the Runtime host; specify an online Edge/SSH Target ID (via list_targets) to inspect",
                                effective_target_id
                            )
                        } else {
                            "Runtime local Execution Target 'target-default' is disabled and this Thread/Session has no Execution Target selected; use list_targets or pass an explicit target ID".to_string()
                        };
                        let rejection = std::io::Error::other(reason);
                        let mut output = physical_execution_preflight_rejected_tool_output(
                            output_id,
                            context_id,
                            session_id,
                            attempt_id,
                            call,
                            route,
                            action_group_id,
                            &rejection,
                        );
                        output
                            .payload
                            .insert("target_id".to_string(), json!(effective_target_id));
                        self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                        return Ok(PreparedPhysicalExecution::Rejected(output));
                    }
                    // This is a deployment dependency, not model feedback.
                    // No Job or side effect exists yet. Bubble it to the
                    // Activation boundary so clients receive a typed,
                    // retryable terminal and can connect a Target first.
                    return Err(error);
                }
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    error.as_ref(),
                );
                output
                    .payload
                    .insert("target_id".to_string(), json!(effective_target_id));
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
        };
        if routing == crate::tool::ToolExecutionRouting::ThreadTarget && thread.target_id.is_none()
        {
            match session_store
                .bind_thread_target(&thread.id, thread.revision, &effective_target_id)
                .await?
            {
                ThreadMutation::Updated(_) => {}
                ThreadMutation::Conflict { current }
                    if current.target_id.as_deref() == Some(effective_target_id.as_str()) => {}
                ThreadMutation::Conflict { current } => {
                    let reason = format!(
                        "Thread '{}' has a concurrent Execution Target binding conflict: current='{}', requested='{}'. Reschedule using the latest Thread state",
                        current.id,
                        current.target_id.as_deref().unwrap_or("unbound"),
                        effective_target_id
                    );
                    let rejection = std::io::Error::other(reason);
                    let mut output = physical_execution_preflight_rejected_tool_output(
                        output_id,
                        context_id,
                        session_id,
                        attempt_id,
                        call,
                        route,
                        action_group_id,
                        &rejection,
                    );
                    output
                        .payload
                        .insert("target_id".to_string(), json!(effective_target_id));
                    output
                        .payload
                        .insert("bound_target_id".to_string(), json!(current.target_id));
                    self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                    return Ok(PreparedPhysicalExecution::Rejected(output));
                }
                ThreadMutation::NotFound => {
                    return Err(format!(
                        "Physical Execution Thread '{}' disappeared while binding its Target",
                        thread.id
                    )
                    .into());
                }
            }
        }
        let mut request = serde_json::from_str(&invocation.tool_arguments).unwrap_or_else(|_| {
            json!({
                "raw_arguments": invocation.tool_arguments,
            })
        });
        if let (Some(transfer), Some(source)) = (artifact_transfer.as_ref(), source_target.as_ref())
        {
            debug_assert_eq!(transfer.destination.target_id, target.id);
            crate::execution_target::attach_artifact_transfer_routes(
                &mut request,
                &crate::execution_target::ArtifactTransferRouteSnapshot {
                    source: crate::execution_target::ExecutionRouteSnapshot::freeze(source),
                    destination: crate::execution_target::ExecutionRouteSnapshot::freeze(&target),
                },
            )?;
        } else {
            crate::execution_target::attach_route_snapshot(
                &mut request,
                &crate::execution_target::ExecutionRouteSnapshot::freeze(&target),
            )?;
        }
        attach_execution_join_route(&mut request, action_group_id, standalone_signal)?;
        if let Some(objective_id) = objective_scope_id.as_deref() {
            request
                .as_object_mut()
                .ok_or("Execution Job request must be a JSON object")?
                .insert(
                    CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY.to_string(),
                    json!(objective_id),
                );
        }
        let full_access = self.durable_approvals.as_ref().is_some_and(|services| {
            services
                .broker
                .profile_for_session(session_id)
                .full_access()
        });
        let requirement_result = if crate::browser_edge::is_browser_program(&target.id, tool.name())
            || crate::browser_use::browser_edge_action(&target.id, tool.name())
            || tool.name() == crate::approval::REQUEST_SECRET_TOOL_NAME
        {
            tool.approval_requirement(&invocation.tool_arguments)
        } else if full_access {
            Ok(None)
        } else if let (Some(transfer), Some(source)) =
            (artifact_transfer.as_ref(), source_target.as_ref())
        {
            let local = if source.kind == crate::memory::ExecutionTargetKind::InProcessLocal
                || target.kind == crate::memory::ExecutionTargetKind::InProcessLocal
            {
                tool.approval_requirement(&invocation.tool_arguments)?
            } else {
                None
            };
            let remote = crate::execution_target::remote_artifact_transfer_approval_requirement(
                source, &target, transfer,
            )?;
            Ok(merge_artifact_transfer_requirements(local, remote))
        } else if target.kind == crate::memory::ExecutionTargetKind::InProcessLocal {
            let check = || tool.approval_requirement(&invocation.tool_arguments);
            if tool.name() == crate::computer_use::TOOL {
                crate::computer_use::describe_local_approval(&thread, &target.id, check)
            } else {
                match dispatcher
                    .live_write_roots(
                        &target,
                        tool.name(),
                        thread_id,
                        agent_id,
                        session_id,
                        route.initiating_principal_id.as_deref(),
                    )
                    .await
                {
                    Ok(roots) => crate::permission::write_roots::ACTIVE.sync_scope(roots, check),
                    Err(error) => Err(error),
                }
            }
        } else if target.kind == crate::memory::ExecutionTargetKind::EdgeNode {
            crate::execution_target::edge_node_preflight_approval_requirement(
                &target,
                tool.name(),
                &invocation.tool_arguments,
            )
        } else {
            crate::execution_target::remote_target_approval_requirement(
                &target,
                tool.name(),
                &invocation.tool_arguments,
            )
            .map(Some)
        };
        let mut requirement = match requirement_result {
            Ok(requirement) => requirement,
            Err(error) => {
                let mut output = physical_execution_preflight_rejected_tool_output(
                    output_id,
                    context_id,
                    session_id,
                    attempt_id,
                    call,
                    route,
                    action_group_id,
                    error.as_ref(),
                );
                output
                    .payload
                    .insert("target_id".to_string(), json!(effective_target_id));
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                return Ok(PreparedPhysicalExecution::Rejected(output));
            }
        };
        if requirement.as_ref().is_some_and(|requirement| {
            requirement.requested_scope == crate::approval::ApprovalScope::Objective
                && objective_scope_id.is_none()
        }) {
            let rejection = std::io::Error::other(
                "approval_scope=objective requires the current Thread to be supervised by a non-terminal Objective; use thread, session, or once for this request",
            );
            let mut output = physical_execution_preflight_rejected_tool_output(
                output_id,
                context_id,
                session_id,
                attempt_id,
                call,
                route,
                action_group_id,
                &rejection,
            );
            output
                .payload
                .insert("target_id".to_string(), json!(effective_target_id));
            self.stamp_objective_activation_route(attempt_id, &mut output.payload);
            return Ok(PreparedPhysicalExecution::Rejected(output));
        }
        let mut lease_grant = None;
        if artifact_transfer.is_none() && tool.name() != crate::approval::REQUEST_SECRET_TOOL_NAME {
            if let (Some(current_requirement), Some(services), Some(principal_id)) = (
                requirement.as_ref(),
                self.durable_approvals.as_ref(),
                route.initiating_principal_id.as_ref(),
            ) {
                lease_grant = covering_capability_lease_grant(
                    services,
                    current_requirement,
                    principal_id,
                    &thread,
                    objective_scope_id.as_deref(),
                    &target,
                )
                .await?;
            }
        }
        if lease_grant.is_some() {
            requirement = None;
        }
        let spec = ExecutionJobSpec {
            activation_id: route.activation_id.clone(),
            thread_id: thread_id.to_string(),
            agent_id: agent_id.to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: route.initiating_principal_id.clone(),
            target_id: effective_target_id,
            tool_call_id: call.id.clone(),
            tool_name: call.func_name.clone(),
            request,
            retry_safety: tool.retry_safety_for_arguments(&invocation.tool_arguments),
            requires_approval: requirement.is_some(),
        };
        let lease_expires_at = Utc::now()
            + chrono::Duration::seconds(
                i64::try_from(timeout_secs.saturating_add(60)).unwrap_or(i64::MAX),
            );
        let claim_token = format!(
            "claim_{}_{}_{}",
            crate::execution::deterministic_job_id(&route.activation_id, &call.id)?,
            self.runtime_claimant_id,
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );

        let (mut job, durable_grant) = match requirement {
            None => {
                // If this exact causal Job is already parked in WaitingApproval (e.g.
                // a sibling approval granted a covering CapabilityLease before replay),
                // `manager.ensure` with `requires_approval: false` would fail its
                // Queued-vs-WaitingApproval identity check. Point-read first and
                // verify immutable causal equality before superseding the pending approval.
                let job_id =
                    crate::execution::deterministic_job_id(&route.activation_id, &call.id)?;
                let existing = manager.store().get_execution_job(&job_id).await?;
                let job = if let Some(existing) = existing {
                    if existing.status == ExecutionJobStatus::WaitingApproval {
                        if existing.thread_id != spec.thread_id
                            || existing.agent_id != spec.agent_id
                            || existing.context_id != spec.context_id
                            || existing.session_id != spec.session_id
                            || existing.target_id != spec.target_id
                            || existing.tool_name != spec.tool_name
                            || existing.request != spec.request
                            || existing.retry_safety != spec.retry_safety
                        {
                            return Err(format!(
                                "Execution Job causal key ('{}', '{}') is already bound to a different request",
                                spec.activation_id, spec.tool_call_id
                            )
                            .into());
                        }
                        existing
                    } else {
                        manager.ensure(spec).await?
                    }
                } else {
                    manager.ensure(spec).await?
                };
                if let Some(event) = self.terminal_execution_event(&job).await? {
                    return Ok(PreparedPhysicalExecution::Terminal(event));
                }
                let job = if job.status == ExecutionJobStatus::WaitingApproval {
                    let services = self.durable_approvals.as_ref().ok_or(
                        "Execution Job is waiting for approval, but the Runtime has no persistent Approval authority configured",
                    )?;
                    let reason = if lease_grant.is_some() {
                        "superseded by covering capability lease"
                    } else {
                        "superseded by updated permission policy"
                    };
                    self.cancel_superseded_approvals_for_job(services, &job.id, reason)
                        .await?;
                    let latest_job = manager
                        .store()
                        .get_execution_job(&job.id)
                        .await?
                        .ok_or_else(|| {
                            format!(
                                "Execution Job '{}' disappeared while superseding pending approval",
                                job.id
                            )
                        })?;
                    if let Some(event) = self.terminal_execution_event(&latest_job).await? {
                        return Ok(PreparedPhysicalExecution::Terminal(event));
                    }
                    if latest_job.cancel_requested_at.is_some() {
                        return Err(format!(
                            "Execution Job '{}' was cancelled before replay could resume",
                            latest_job.id
                        )
                        .into());
                    }
                    if latest_job.status == ExecutionJobStatus::WaitingApproval {
                        match services
                            .execution_approvals
                            .restore_waiting_job_claim(
                                &latest_job.id,
                                latest_job.revision,
                                &self.runtime_claimant_id,
                                &claim_token,
                                lease_expires_at,
                            )
                            .await?
                        {
                            ExecutionJobMutation::Updated(updated)
                            | ExecutionJobMutation::Existing(updated) => updated,
                            ExecutionJobMutation::Conflict { current }
                            | ExecutionJobMutation::Rejected { current, .. } => {
                                return Err(format!(
                                    "Could not restore claim on Execution Job '{}' (r{} / {})",
                                    current.id,
                                    current.revision,
                                    current.status.as_str()
                                )
                                .into());
                            }
                            ExecutionJobMutation::NotFound => {
                                return Err(format!(
                                    "Execution Job '{}' disappeared while restoring claim",
                                    latest_job.id
                                )
                                .into());
                            }
                        }
                    } else if latest_job.status == ExecutionJobStatus::Queued {
                        applied_execution_job(
                            manager
                                .claim(
                                    &latest_job.id,
                                    latest_job.revision,
                                    JobClaim {
                                        worker_id: &self.runtime_claimant_id,
                                        claim_token: &claim_token,
                                        lease_expires_at,
                                        approval_ref: None,
                                    },
                                )
                                .await?,
                            "claim",
                        )?
                    } else {
                        return Err(format!(
                            "Execution Job '{}' is currently {}; physical execution cannot be started again",
                            latest_job.id,
                            latest_job.status.as_str()
                        )
                        .into());
                    }
                } else {
                    if job.status != ExecutionJobStatus::Queued {
                        return Err(format!(
                            "Execution Job '{}' is currently {}; physical execution cannot be started again",
                            job.id,
                            job.status.as_str()
                        )
                        .into());
                    }
                    applied_execution_job(
                        manager
                            .claim(
                                &job.id,
                                job.revision,
                                JobClaim {
                                    worker_id: &self.runtime_claimant_id,
                                    claim_token: &claim_token,
                                    lease_expires_at,
                                    approval_ref: None,
                                },
                            )
                            .await?,
                        "claim",
                    )?
                };
                (job, lease_grant)
            }
            Some(requirement) => {
                let services = self.durable_approvals.as_ref().ok_or(
                    "Physical Execution requires approval, but the Runtime has no persistent Approval authority configured",
                )?;
                let new_job = spec.into_new_job()?;
                let action = serde_json::to_value(&requirement.action)?;
                let requested = serde_json::to_value(&requirement.requested)?;
                let lease_offer = build_capability_lease_offer(
                    services,
                    &requirement,
                    CapabilityLeaseOfferScope {
                        initiating_principal_id: route.initiating_principal_id.as_deref(),
                        allow_lease: artifact_transfer.is_none()
                            && tool.name() != crate::approval::REQUEST_SECRET_TOOL_NAME,
                        agent_id,
                        thread: &thread,
                        objective_scope_id: objective_scope_id.as_deref(),
                        target_id: &new_job.target_id,
                        target_policy_digest: &target.policy_digest,
                    },
                );
                let identity = stable_approval_identity(
                    &new_job.id,
                    &action,
                    &requested,
                    &services.broker.policy_digest(),
                )?;
                let new_approval = NewApprovalRequest {
                    id: identity.approval_id.clone(),
                    job_id: new_job.id.clone(),
                    request_digest: identity.request_digest.clone(),
                    policy_digest: identity.policy_digest.clone(),
                    action: action.clone(),
                    requested: requested.clone(),
                    justification: requirement.justification.clone(),
                    pending_status: if tool.name() == crate::approval::REQUEST_SECRET_TOOL_NAME {
                        ApprovalStatus::PendingHuman
                    } else {
                        services.broker.pending_approval_status()
                    },
                };
                let request_event = restore_approval_request_event(
                    self.store.as_ref(),
                    approval_request_event(&new_job, &new_approval, attempt_id, route),
                )
                .await?;
                let (job, mut approval, created) = execution_approval_records(
                    services
                        .execution_approvals
                        .ensure_execution_job_with_approval(new_job, new_approval, &request_event)
                        .await?,
                    "create approval authority",
                )?;
                // A persisted request is an immutable fact, but UI delivery is
                // process-local. Re-dispatch an exact still-pending replay so
                // restart never leaves a human Approval invisible merely
                // because its Event was already persisted.
                if created || approval.status.is_pending() {
                    self.bus.dispatch_persisted(request_event).await?;
                    if !created && approval.status == ApprovalStatus::PendingHuman {
                        if let Some(escalation_event) = self
                            .store
                            .query(QueryFilter {
                                event_id: Some(format!(
                                    "approval_escalated_{}_pending_human",
                                    approval.id
                                )),
                                ..QueryFilter::default()
                            })
                            .await?
                            .into_iter()
                            .next()
                        {
                            self.bus.dispatch_persisted(escalation_event).await?;
                        }
                    }
                }
                if let Some(event) = self.terminal_execution_event(&job).await? {
                    return Ok(PreparedPhysicalExecution::Terminal(event));
                }

                if approval.status.is_pending() {
                    let secret_request =
                        crate::approval::secret_request_from_job(&requirement.action, &job.request);
                    let review_request = ApprovalRequest {
                        approval_id: approval.id.clone(),
                        context_id: context_id.to_string(),
                        session_id: session_id.to_string(),
                        attempt_id: attempt_id.to_string(),
                        thread_id: route.thread_id.clone(),
                        root_turn_id: route.root_turn_id.clone(),
                        trigger_event_id: route.trigger_event_id.clone(),
                        trigger_sequence: route.trigger_sequence,
                        model_alias: Some(route.model_alias.clone()),
                        action: requirement.action.clone(),
                        requested: requirement.requested.clone(),
                        justification: requirement.justification.clone(),
                        secret_request,
                        lease_offer: lease_offer.clone(),
                    };
                    let mut decision = None;
                    if approval.status == ApprovalStatus::PendingHuman {
                        if defer_human {
                            return Ok(PreparedPhysicalExecution::DeferredHuman(approval.id));
                        }
                        decision = Some(services.broker.review_human(&review_request).await?);
                    } else {
                        let escalation_reason =
                            match services.broker.review_automatic(&review_request).await {
                                Ok(ApprovalDecision::AskHuman { rationale, .. }) => Some(format!(
                                    "automatic reviewer requested human review: {rationale}"
                                )),
                                Ok(reviewed) => {
                                    decision = Some(reviewed);
                                    None
                                }
                                Err(error) => {
                                    Some(format!("automatic reviewer could not complete: {error}"))
                                }
                            };
                        if let Some(reason) = escalation_reason {
                            tracing::warn!(
                                approval_id = %approval.id,
                                model_alias = %route.model_alias,
                                reason,
                                event_code = "runtime.approval.auto_review_escalated",
                                "Automatic approval review could not complete; preserving the Activation while waiting for human review"
                            );
                            let commit = services
                                .approvals
                                .commit_approval_escalation_to_human(
                                    &approval.id,
                                    approval.revision,
                                    &reason,
                                )
                                .await?;
                            approval = match commit.mutation {
                                ApprovalMutation::Updated(record)
                                | ApprovalMutation::Existing(record) => record,
                                ApprovalMutation::Conflict { current, .. }
                                | ApprovalMutation::Rejected { current, .. } => current,
                                ApprovalMutation::NotFound => {
                                    return Err(format!(
                                        "Approval '{}' disappeared while escalating to human review",
                                        approval.id
                                    )
                                    .into());
                                }
                                ApprovalMutation::Created(_) => {
                                    return Err(
                                        "Approval escalation unexpectedly created a new authority"
                                            .into(),
                                    );
                                }
                            };
                            if commit.event_created {
                                let escalation_event = commit.event.ok_or(
                                    "Approval escalation Event was created atomically, but the Store returned no persisted projection",
                                )?;
                                self.bus.dispatch_persisted(escalation_event).await?;
                            }
                            if approval.status == ApprovalStatus::PendingHuman {
                                if defer_human {
                                    return Ok(PreparedPhysicalExecution::DeferredHuman(
                                        approval.id,
                                    ));
                                }
                                decision =
                                    Some(services.broker.review_human(&review_request).await?);
                            }
                        }
                    }
                    if decision.is_none() && approval.status.is_pending() {
                        // The hand-off must either yield a human decision or
                        // observe a concurrently committed terminal decision.
                        // Remaining pending here would strand the Activation.
                        return Err(format!(
                            "Approval '{}' remained in state {} after reviewer hand-off",
                            approval.id,
                            approval.status.as_str()
                        )
                        .into());
                    }
                    if let Some(decision) = decision {
                        let resolution =
                            approval_resolution_from_decision(decision, lease_offer.as_ref())?;
                        let commit = services
                            .approvals
                            .commit_approval_decision(&approval.id, approval.revision, resolution)
                            .await?;
                        let (updated, _changed) = approval_record_from_mutation(
                            commit.mutation,
                            "persist approval decision",
                        )?;
                        approval = updated;
                        if commit.event_created {
                            let decision_event = commit
                                .event
                                .ok_or("Approval audit Event was created atomically, but the Store returned no persisted projection")?;
                            self.bus.dispatch_persisted(decision_event).await?;
                        }
                    }
                }

                ensure_approved_capability_lease(
                    services,
                    &approval,
                    lease_offer.as_ref(),
                    objective_scope_id.as_deref(),
                )
                .await?;

                match approval.status {
                    ApprovalStatus::Denied | ApprovalStatus::Cancelled => {
                        let mut output = approval_denied_tool_output(
                            output_id, context_id, session_id, attempt_id, call, route, &approval,
                        );
                        output
                            .payload
                            .insert("target_id".to_string(), json!(job.target_id));
                        if let Some(group_id) = action_group_id {
                            output
                                .payload
                                .insert("action_group_id".to_string(), json!(group_id));
                        }
                        let reason = approval
                            .rationale
                            .clone()
                            .or(approval.cancel_reason.clone())
                            .unwrap_or_else(|| {
                                "Approval did not authorize this physical operation".to_string()
                            });
                        applied_execution_job(
                            manager
                                .finish_with_event(
                                    &job.id,
                                    job.revision,
                                    None,
                                    JobOutcome::Cancelled {
                                        result_event_id: Some(output.id.clone()),
                                        result_refs: Vec::new(),
                                        reason: Some(reason),
                                        exit_code: None,
                                    },
                                    &output,
                                    standalone_signal,
                                )
                                .await?,
                            "approval denial terminal commit",
                        )?;
                        return Ok(PreparedPhysicalExecution::Terminal(output));
                    }
                    ApprovalStatus::Allowed => {}
                    ApprovalStatus::PendingAuto | ApprovalStatus::PendingHuman => {
                        return Err(format!(
                            "Approval '{}' remained in state {} after its approval source returned",
                            approval.id,
                            approval.status.as_str()
                        )
                        .into());
                    }
                }

                let grant_id = approval
                    .grant_id
                    .clone()
                    .ok_or("Allowed Approval is missing persisted grant_id")?;
                let (job, consumed_approval, _) = execution_approval_records(
                    services
                        .execution_approvals
                        .claim_execution_job_with_grant(
                            &job.id,
                            job.revision,
                            &approval.id,
                            approval.revision,
                            &self.runtime_claimant_id,
                            &claim_token,
                            lease_expires_at,
                        )
                        .await?,
                    "consume approval grant and claim",
                )?;
                let grant = DurableApprovalGrant {
                    approval_id: consumed_approval.id,
                    grant_id,
                    policy_digest: consumed_approval.policy_digest,
                    action: serde_json::from_value(consumed_approval.action)?,
                    requested: serde_json::from_value(consumed_approval.requested)?,
                };
                (job, Some(grant))
            }
        };

        if let Some(supervisor) = &self.objective_supervisor {
            if !supervisor
                .activation_fence_is_current(&route.activation_id)
                .await?
            {
                let reason = format!(
                    "OBJECTIVE_EVALUATION_FENCED: the Objective Evaluation for Activation '{}' was revoked or superseded; Runtime did not start the physical Action",
                    route.activation_id
                );
                let _ = manager
                    .request_cancel(&job.id, job.revision, Some(&reason))
                    .await?;
                let mut payload = serde_json::Map::from_iter([
                    ("context_id".to_string(), json!(context_id)),
                    ("session_id".to_string(), json!(session_id)),
                    ("attempt_id".to_string(), json!(attempt_id)),
                    ("tool_call_id".to_string(), json!(call.id)),
                    ("caused_by".to_string(), json!(call.id)),
                    ("tool_name".to_string(), json!(call.func_name)),
                    ("tool_status".to_string(), json!("cancelled")),
                    (
                        "wake_policy".to_string(),
                        json!(if standalone_signal {
                            "immediate"
                        } else {
                            "none"
                        }),
                    ),
                    ("output_empty".to_string(), json!(false)),
                    ("text".to_string(), json!(reason)),
                ]);
                stamp_response_annotation_route(&mut payload, route);
                payload.insert("thread_id".to_string(), json!(route.thread_id));
                if let Some(principal_id) = &route.initiating_principal_id {
                    payload.insert("principal_id".to_string(), json!(principal_id));
                }
                payload.insert("activation_id".to_string(), json!(route.activation_id));
                payload.insert("root_turn_id".to_string(), json!(route.root_turn_id));
                payload.insert(
                    "trigger_event_id".to_string(),
                    json!(route.trigger_event_id),
                );
                payload.insert(
                    "trigger_sequence".to_string(),
                    json!(route.trigger_sequence),
                );
                if let Some(version) = route.context_snapshot_version {
                    payload.insert("context_snapshot_version".to_string(), json!(version));
                }
                if let Some(group_id) = action_group_id {
                    payload.insert("action_group_id".to_string(), json!(group_id));
                }
                stamp_execution_route_facts(
                    &mut payload,
                    &job.target_id,
                    &job.request,
                    job.claimed_by.as_deref(),
                );
                let mut output = Event::new(
                    output_id.to_string(),
                    "Runtime-ObjectiveFence".to_string(),
                    TYPE_TOOL_OUTPUT.to_string(),
                    "chat/tool_output".to_string(),
                    payload,
                );
                if let Some(active) = self
                    .objective_evaluations
                    .get_for_activation(&route.activation_id)
                {
                    active.stamp_route(&mut output.payload);
                }
                let claimed = ClaimedExecutionJob {
                    id: job.id.clone(),
                    revision: job.revision,
                    claim_token: claim_token.clone(),
                    target_id: job.target_id.clone(),
                    record: job.clone(),
                };
                finish_claimed_physical_job(
                    manager.as_ref(),
                    &claimed,
                    &mut output,
                    standalone_signal,
                )
                .await?;
                return Ok(PreparedPhysicalExecution::Terminal(output));
            }
        }

        job = applied_execution_job(
            manager
                .heartbeat(
                    &job.id,
                    job.revision,
                    JobHeartbeat {
                        claim_token: &claim_token,
                        lease_expires_at,
                        side_effect_started_at: Some(Utc::now()),
                        progress_ref: None,
                    },
                )
                .await?,
            "side-effect boundary",
        )?;
        Ok(PreparedPhysicalExecution::Claimed(Box::new(
            ClaimedPhysicalExecution {
                context: crate::tool::ToolExecutionJobContext {
                    parent_job_id: job.id.clone(),
                    activation_id: route.activation_id.clone(),
                    thread_id: thread_id.to_string(),
                    agent_id: agent_id.to_string(),
                    context_id: context_id.to_string(),
                    session_id: session_id.to_string(),
                    initiating_principal_id: route.initiating_principal_id.clone(),
                    target_id: job.target_id.clone(),
                    tool_call_id: call.id.clone(),
                },
                job: ClaimedExecutionJob {
                    id: job.id.clone(),
                    revision: job.revision,
                    claim_token,
                    target_id: job.target_id.clone(),
                    record: job,
                },
                approval: durable_grant,
                arguments: invocation.tool_arguments,
            },
        )))
    }

    pub(in crate::orchestrator::orchestrator) async fn terminal_execution_event(
        &self,
        job: &ExecutionJobRecord,
    ) -> Result<Option<Event>, DynError> {
        if !job.status.is_terminal() {
            return Ok(None);
        }
        let event_id = job.result_event_id.as_deref().ok_or_else(|| {
            format!(
                "Terminal Execution Job '{}' is missing result_event_id",
                job.id
            )
        })?;
        let event = self
            .context_engine
            .find_event(&job.context_id, event_id)
            .await?
            .ok_or_else(|| {
                format!(
                    "terminal Execution Job '{}' references result Event '{}', which does not exist",
                    job.id, event_id
                )
            })?;
        Ok(Some(event))
    }

    pub(in crate::orchestrator::orchestrator) async fn execute_objective_create_prelude(
        &self,
        context_id: &str,
        session_id: &str,
        attempt_id: &str,
        call: &crate::llm::ToolCallRepr,
    ) -> Result<(Event, bool), DynError> {
        let output_id = format!("output_{}_{}", attempt_id, call.id);
        if let Some(existing) = self
            .context_engine
            .find_event(context_id, &output_id)
            .await?
        {
            return Ok((existing, true));
        }
        let activation_route = self.activation_route(attempt_id);
        let active_principal_id = self
            .principal_for_activation_route(context_id, activation_route.as_ref())
            .await?;
        let causal_route = activation_route
            .as_ref()
            .map(|route| crate::tool::ToolCausalRoute {
                thread_id: route.thread_id.clone(),
                activation_id: route.activation_id.clone(),
                model_attempt_id: None,
                root_turn_id: route.root_turn_id.clone(),
                trigger_event_id: route.trigger_event_id.clone(),
                trigger_sequence: route.trigger_sequence,
            });
        let tool = self.registry.get(&call.func_name);
        let arguments = call.arguments.clone();
        let context = context_id.to_string();
        let session = session_id.to_string();
        let attempt = attempt_id.to_string();
        let result = crate::tool::CURRENT_PRINCIPAL_ID
            .scope(active_principal_id, async {
                crate::tool::CURRENT_CAUSAL_ROUTE
                    .scope(causal_route, async {
                        crate::tool::CURRENT_ATTEMPT_ID
                            .scope(attempt, async {
                                crate::tool::CURRENT_CONTEXT_ID
                                    .scope(context, async {
                                        crate::tool::CURRENT_SESSION_ID
                                            .scope(session, async {
                                                tokio::time::timeout(
                                                    tokio::time::Duration::from_secs(
                                                        self.orchestrator_config.tool_timeout_secs,
                                                    ),
                                                    async {
                                                        match tool {
                                                            Some(tool) => {
                                                                tool.execute(&arguments).await
                                                            }
                                                            None => Err(format!(
                                                                "unregistered tool: {}",
                                                                call.func_name
                                                            )
                                                            .into()),
                                                        }
                                                    },
                                                )
                                                .await
                                            })
                                            .await
                                    })
                                    .await
                            })
                            .await
                    })
                    .await
            })
            .await;
        let (text, status) = match result {
            Ok(Ok(text)) => {
                let status = infer_tool_status(&text);
                (text, status)
            }
            Ok(Err(error)) => (format!("Tool execution failed: {error}"), "error"),
            Err(_) => (
                format!(
                    "Tool execution timed out after {} seconds",
                    self.orchestrator_config.tool_timeout_secs
                ),
                "timeout",
            ),
        };
        let mut payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("tool_call_id".to_string(), json!(call.id)),
            ("caused_by".to_string(), json!(call.id)),
            ("tool_name".to_string(), json!(call.func_name)),
            ("tool_status".to_string(), json!(status)),
            ("wake_policy".to_string(), json!("immediate")),
            ("output_empty".to_string(), json!(text.trim().is_empty())),
            ("text".to_string(), json!(text)),
        ];
        self.append_activation_route(attempt_id, &mut payload);
        let mut output = Event::new(
            output_id,
            "System-ObjectiveControl".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            payload.into_iter().collect(),
        );
        // The prelude creates/adopts the Objective before any sibling Action
        // is admitted. Route enrichment therefore happens before the immutable
        // result Event crosses the persistence boundary.
        self.stamp_objective_activation_route(attempt_id, &mut output.payload);
        Ok((output, false))
    }

    pub(in crate::orchestrator::orchestrator) async fn execute_tool_calls(
        &self,
        session_id: &str,
        attempt_id: &str,
        response: crate::llm::Response,
        phase: &str,
        options: ToolExecutionOptions,
    ) -> Result<ToolExecutionOutcome, DynError> {
        let context_id = self.context_id_for_session(session_id)?;
        if options
            .context_view_manifest
            .as_ref()
            .is_some_and(|manifest| manifest.context_id != context_id)
        {
            return Err("tool Context View manifest belongs to another Cognitive Context".into());
        }
        let activation_route = self.activation_route(attempt_id);
        let internal_child_handoff = activation_route
            .as_ref()
            .is_some_and(|route| route.internal_child_handoff);
        let active_principal_id = self
            .principal_for_activation_route(&context_id, activation_route.as_ref())
            .await?;
        let provider_continuation = options.provider_continuation.clone();
        let requested_tool_calls = response.tool_calls;
        let result_budget = options.result_budget_chars.filter(|_| {
            requested_tool_calls
                .iter()
                .any(|call| matches!(call.func_name.as_str(), "read" | "exec"))
        });
        let per_result_chars = result_budget.map(|total| {
            crate::orchestrator::context::tool_budget::per_call(
                total,
                requested_tool_calls.len(),
                self.orchestrator_config.observation_preview_chars,
            )
        });
        // Invalid arguments cannot establish semantic equivalence for
        // context_tx/delegate coalescing. Keep every native call identity so
        // each rejection has its own durable result. Apply only the frozen
        // native carrier's existing limits, never new limits to historical
        // bindings or internal Plan calls.
        let native_binding = options
            .response_annotation_bundle
            .as_ref()
            .and_then(|bundle| bundle.native_response.as_ref())
            .map(|evidence| &evidence.binding);
        let invalid_tool_arguments = requested_tool_calls
            .iter()
            .filter(|call| {
                native_binding.is_some_and(|binding| {
                    matches!(call.func_name.as_str(), "deliver_message" | "no_reply")
                        || binding.metadata_tools.contains(&call.func_name)
                })
            })
            .filter_map(|call| {
                crate::session_io::native::parse_tool_arguments(&call.arguments)
                    .err()
                    .map(|error| (call.id.clone(), error))
            })
            .collect::<HashMap<_, _>>();
        let mapped_tool_calls = requested_tool_calls
            .iter()
            .map(|call| crate::llm::ToolCall {
                id: call.id.clone(),
                r#type: call.r#type.clone(),
                function: crate::llm::FunctionCall {
                    name: call.func_name.clone(),
                    arguments: call.arguments.clone(),
                },
            })
            .collect::<Vec<_>>();
        let mut selected_tool_calls = Vec::with_capacity(requested_tool_calls.len());
        let mut context_tx_calls = Vec::new();
        let mut unavailable_tool_calls = Vec::new();
        for call in requested_tool_calls {
            if invalid_tool_arguments.contains_key(&call.id) {
                // Syntax rejection cannot grant phase authority. It creates
                // only this call's receipt, even when its visible schema is
                // not currently executable; no tool/preflight is entered.
                selected_tool_calls.push(call);
            } else if call.func_name == "context_tx" {
                context_tx_calls.push(call);
            } else if !options.allowed_tool_names.contains(&call.func_name) {
                unavailable_tool_calls.push(call);
            } else {
                selected_tool_calls.push(call);
            }
        }
        let mut deduplicated_context_tx_ids = Vec::new();
        let mut deduplicated_delegate_ids = Vec::new();
        let mut rejected_context_tx_ids = Vec::new();
        let mut context_tx_batch_error = None;
        let mut context_tx_batch_status = None;
        if !options.context_tx_allowed && !context_tx_calls.is_empty() {
            rejected_context_tx_ids.extend(context_tx_calls.into_iter().map(|call| call.id));
            if options.context_tx_cooldown {
                context_tx_batch_status = Some("cooldown".to_string());
                context_tx_batch_error = Some("CONTEXT_TX_COOLDOWN: the previous maintenance committed. Reply now if ready or perform necessary work. No additional maintenance was applied.".to_string());
            } else {
                context_tx_batch_status = Some("budget-exhausted".to_string());
                context_tx_batch_error = Some(format!(
                "Tool execution rejected: CONTEXT_TX_BUDGET_EXHAUSTED: the current user turn has reached its limit of {} Context transactions. Physical tools, ordinary text, and no_reply remain available; continue necessary work with the existing Mind and avoid consecutive housekeeping transactions.",
                self.orchestrator_config.max_context_transactions_per_turn.max(1)
            ));
            }
        } else {
            match context_tx_calls.len() {
                0 => {}
                1 => selected_tool_calls.push(context_tx_calls.remove(0)),
                _ => {
                    let normalized = context_tx_calls
                        .iter()
                        .map(|call| normalize_context_tx_key(&context_id, &call.arguments))
                        .collect::<Vec<_>>();
                    let all_normalized_equal = normalized
                        .first()
                        .and_then(|first| first.as_ref().ok())
                        .is_some_and(|first| {
                            normalized
                                .iter()
                                .all(|key| key.as_ref().is_ok_and(|key| key == first))
                        });
                    let all_raw_equal = context_tx_calls
                        .windows(2)
                        .all(|pair| pair[0].arguments == pair[1].arguments);
                    if all_normalized_equal || all_raw_equal {
                        let first = context_tx_calls.remove(0);
                        deduplicated_context_tx_ids
                            .extend(context_tx_calls.into_iter().map(|call| call.id));
                        selected_tool_calls.push(first);
                    } else {
                        rejected_context_tx_ids
                            .extend(context_tx_calls.into_iter().map(|call| call.id));
                        context_tx_batch_status = Some("multiple-distinct".to_string());
                        context_tx_batch_error = Some(format!(
                        "Tool execution rejected: MULTIPLE_DISTINCT_CONTEXT_TX: one response requested {} context_tx calls with different contents. Runtime executed none of them; merge all create/derive/revise/retire/restore/protect/unprotect/place operations into one atomic (context-tx ...) and submit it again.",
                        rejected_context_tx_ids.len()
                    ));
                    }
                }
            }
        }
        if !deduplicated_context_tx_ids.is_empty() {
            tracing::warn!(
                session_id,
                attempt_id,
                deduplicated = deduplicated_context_tx_ids.len(),
                event_code = "orchestrator.assistant_response.duplicate_context_tx",
                "Assistant response contained duplicate context_tx calls; normalized by deduplication"
            );
        }
        let mut seen_delegations = HashSet::new();
        selected_tool_calls.retain(|call| {
            if call.func_name != "delegate" || invalid_tool_arguments.contains_key(&call.id) {
                return true;
            }
            // A separate explicit fork is a separate sample. Only the
            // durable tool identity, not task equality, deduplicates retries.
            if crate::orchestrator::context::cognitive_version::sealed::explicit(&call.arguments) {
                return true;
            }
            let key = normalized_delegate_key(&call.arguments)
                .unwrap_or_else(|| call.arguments.trim().to_string());
            if seen_delegations.insert(key) {
                true
            } else {
                deduplicated_delegate_ids.push(call.id.clone());
                false
            }
        });
        if !deduplicated_delegate_ids.is_empty() {
            tracing::warn!(
                session_id,
                attempt_id,
                deduplicated = deduplicated_delegate_ids.len(),
                event_code = "orchestrator.assistant_response.duplicate_delegate",
                "Assistant response contained semantically identical delegate calls; deduplicated to prevent duplicate spawning"
            );
        }
        if !rejected_context_tx_ids.is_empty() {
            match context_tx_batch_status.as_deref() {
                Some("cooldown") => tracing::info!(
                    session_id, attempt_id, event_code = "orchestrator.assistant_response.context_tx_cooldown",
                    "Rejected consecutive standalone housekeeping"
                ),
                Some("budget-exhausted") => tracing::warn!(
                    session_id,
                    attempt_id,
                    rejected = rejected_context_tx_ids.len(),
                        event_code = "orchestrator.assistant_response.context_tx_budget_exhausted",
                        "Context-transaction budget exhausted"
                ),
                _ => tracing::warn!(
                    session_id,
                    attempt_id,
                    rejected = rejected_context_tx_ids.len(),
                        event_code = "orchestrator.assistant_response.multiple_context_tx_rejected",
                        "Assistant response contained multiple distinct context_tx calls; all were rejected pending consolidation"
                ),
            }
        }
        if !unavailable_tool_calls.is_empty() {
            tracing::warn!(
                session_id,
                attempt_id,
                phase,
                rejected = unavailable_tool_calls.len(),
                event_code = "orchestrator.assistant_response.unavailable_tool_rejected",
                "Model called a tool not offered this turn; Runtime rejected execution"
            );
        }
        let continuation_ids = selected_tool_calls
            .iter()
            .chain(unavailable_tool_calls.iter())
            .map(|call| call.id.as_str())
            .collect::<HashSet<_>>();
        let mut continuation_tool_calls = options.continuation_tool_calls.unwrap_or_else(|| {
            selected_tool_calls
                .iter()
                .chain(unavailable_tool_calls.iter())
                .map(|call| crate::llm::ToolCall {
                    id: call.id.clone(),
                    r#type: call.r#type.clone(),
                    function: crate::llm::FunctionCall {
                        name: call.func_name.clone(),
                        arguments: call.arguments.clone(),
                    },
                })
                .collect::<Vec<_>>()
        });
        continuation_tool_calls.retain(|call| continuation_ids.contains(call.id.as_str()));
        drop(continuation_ids);
        if context_tx_batch_error.is_some()
            && !options
                .response_annotation_bundle
                .as_ref()
                .is_some_and(annotation_uses_value_effects)
        {
            continuation_tool_calls.push(crate::llm::ToolCall {
                id: "context_tx_batch_rejected".to_string(),
                r#type: "function".to_string(),
                function: crate::llm::FunctionCall {
                    name: "context_tx".to_string(),
                    arguments: json!({
                        "runtime_rejected_batch": true,
                        "status": context_tx_batch_status,
                    })
                    .to_string(),
                },
            });
        }
        let requested_count = mapped_tool_calls.len();
        let selected_call_previews = self
            .selected_tool_call_activity_previews(
                session_id,
                activation_route.as_ref(),
                &selected_tool_calls,
                &invalid_tool_arguments,
            )
            .await?;
        let deduplicated_count =
            deduplicated_context_tx_ids.len() + deduplicated_delegate_ids.len();
        let unavailable_call_ids = unavailable_tool_calls
            .iter()
            .map(|call| call.id.clone())
            .collect::<Vec<_>>();
        let unavailable_call_names = unavailable_tool_calls
            .iter()
            .map(|call| call.func_name.clone())
            .collect::<Vec<_>>();
        let invalid_argument_call_ids = selected_tool_calls
            .iter()
            .filter(|call| invalid_tool_arguments.contains_key(&call.id))
            .map(|call| call.id.clone())
            .collect::<Vec<_>>();
        let rejected_count = rejected_context_tx_ids.len()
            + unavailable_tool_calls.len()
            + invalid_argument_call_ids.len();
        let rejection_status = context_tx_batch_status
            .clone()
            .or_else(|| {
                (!unavailable_tool_calls.is_empty())
                    .then(|| "tool-not-available-in-current-phase".to_string())
            })
            .or_else(|| {
                (!invalid_argument_call_ids.is_empty())
                    .then(|| "invalid-tool-arguments".to_string())
            });
        let mut assistant_call_payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("phase".to_string(), json!(phase)),
            ("text".to_string(), json!(response.content)),
            ("tool_calls".to_string(), json!(mapped_tool_calls)),
            (
                "continuation_tool_calls".to_string(),
                json!(continuation_tool_calls),
            ),
            (
                "deduplicated_context_tx_ids".to_string(),
                json!(deduplicated_context_tx_ids),
            ),
            (
                "deduplicated_delegate_ids".to_string(),
                json!(deduplicated_delegate_ids),
            ),
            (
                "rejected_context_tx_ids".to_string(),
                json!(rejected_context_tx_ids),
            ),
            (
                "context_tx_rejection_status".to_string(),
                json!(context_tx_batch_status),
            ),
            (
                "unavailable_tool_call_ids".to_string(),
                json!(unavailable_call_ids),
            ),
            (
                "unavailable_tool_names".to_string(),
                json!(unavailable_call_names),
            ),
            (
                "invalid_argument_tool_call_ids".to_string(),
                json!(invalid_argument_call_ids),
            ),
        ];
        if let Some(bundle) = options.response_annotation_bundle.as_ref() {
            append_response_annotation_bundle(&mut assistant_call_payload, bundle, false);
        }
        if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
            assistant_call_payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
            if let Some(model) = options.calling_model.as_ref().filter(|_| {
                selected_tool_calls
                    .iter()
                    .any(|call| call.func_name == "delegate")
            }) {
                assistant_call_payload.push(("calling_model".into(), json!(model)));
            }
        }
        if let Some(seed) = options.prompt_cache_transport_seed.as_ref() {
            assistant_call_payload.push(("prompt_cache_transport_seed".to_string(), json!(seed)));
        }
        if let Some(step) = options.prompt_cache_lineage_step.as_ref() {
            assistant_call_payload.push(("prompt_cache_lineage_step".to_string(), json!(step)));
        }
        if let Some(budget) = result_budget {
            assistant_call_payload.push(("result_budget_chars".into(), json!(budget)));
        }
        if let Some(manifest) = options.context_view_manifest.as_ref() {
            assistant_call_payload.push(("context_view_manifest".to_string(), json!(manifest)));
        }
        if let Some(provider_continuation) = provider_continuation {
            assistant_call_payload.push((
                "provider_continuation".to_string(),
                json!(provider_continuation),
            ));
        }
        let durable_attempt_id = options.model_attempt_id.as_deref().unwrap_or(attempt_id);
        let assistant_call_event_id = format!("call_{durable_attempt_id}");
        if options.record_assistant_call {
            self.append_activation_route(attempt_id, &mut assistant_call_payload);
            self.publish_recovery_boundary(
                Event::new(
                    assistant_call_event_id.clone(),
                    "Agent-Morphz".to_string(),
                    TYPE_AGENT_CALL.to_string(),
                    "chat/assistant_call".to_string(),
                    assistant_call_payload.into_iter().collect(),
                ),
                None,
            )
            .await?;
        }
        let mut selected_payload = vec![
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("attempt_id".to_string(), json!(attempt_id)),
            ("requested_count".to_string(), json!(requested_count)),
            ("calls".to_string(), json!(selected_call_previews)),
            ("deduplicated_count".to_string(), json!(deduplicated_count)),
            ("rejected_count".to_string(), json!(rejected_count)),
            (
                "rejected_context_tx_ids".to_string(),
                json!(rejected_context_tx_ids),
            ),
            ("rejection_status".to_string(), json!(rejection_status)),
            (
                "invalid_argument_tool_call_ids".to_string(),
                json!(invalid_argument_call_ids),
            ),
            (
                "action_group_wake_policy".to_string(),
                json!(if options.wake_on_output {
                    "direct_signal"
                } else {
                    "none"
                }),
            ),
        ];
        if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
            selected_payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
        }
        let selected_event_id = format!("tool_calls_selected_{durable_attempt_id}");
        let record_selection = if options.record_assistant_call {
            true
        } else {
            self.context_engine
                .find_event(&context_id, &selected_event_id)
                .await?
                .is_none()
        };
        if record_selection {
            self.append_activation_route(attempt_id, &mut selected_payload);
            self.bus
                .publish(Event::new(
                    selected_event_id,
                    "Runtime-Orchestrator".to_string(),
                    "runtime_control".to_string(),
                    "runtime/tool_calls_selected".to_string(),
                    selected_payload.into_iter().collect(),
                ))
                .await?;
        }

        let (objective_create_calls, ordinary_selected_calls): (Vec<_>, Vec<_>) =
            selected_tool_calls.into_iter().partition(|call| {
                call.func_name == "objective_create"
                    && !invalid_tool_arguments.contains_key(&call.id)
            });
        selected_tool_calls = ordinary_selected_calls;
        let ordinary_action_count = selected_tool_calls.len()
            + unavailable_tool_calls.len()
            + usize::from(context_tx_batch_error.is_some());
        let mut completed_output_event_ids = Vec::new();

        // objective_create is a control-plane prelude rather than an ordinary
        // sibling Action. It must establish the Objective route before any
        // physical Action result becomes immutable.
        for (index, call) in objective_create_calls.iter().enumerate() {
            let (mut output, already_persisted) = self
                .execute_objective_create_prelude(&context_id, session_id, attempt_id, call)
                .await?;
            if !already_persisted {
                output.payload.insert(
                    "assistant_call_event_id".to_string(),
                    json!(&assistant_call_event_id),
                );
                if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
                    output
                        .payload
                        .insert("model_attempt_id".to_string(), json!(model_attempt_id));
                }
            }
            if !options.wake_on_output {
                output
                    .payload
                    .insert("wake_policy".to_string(), json!("none"));
            }
            let wake = options.wake_on_output
                && ordinary_action_count == 0
                && index + 1 == objective_create_calls.len();
            if wake {
                let thread_id = activation_route
                    .as_ref()
                    .map(|route| route.thread_id.as_str())
                    .ok_or("objective_create result is missing its owning Thread")?;
                self.store
                    .append_to_thread(output.clone(), thread_id)
                    .await?;
            } else if !already_persisted {
                self.store.append(output.clone()).await?;
            }
            completed_output_event_ids.push(output.id.clone());
            dispatch_persisted_tool_handoff(self.bus.as_ref(), output, internal_child_handoff)
                .await?;
        }
        if ordinary_action_count == 0 {
            return Ok(ToolExecutionOutcome::default());
        }

        let durable_execution_identity = match (
            self.execution_jobs.is_some() || ordinary_action_count >= 2,
            &activation_route,
        ) {
            (true, Some(route)) => {
                let session_store = self
                    .context_engine
                    .session_store()
                    .ok_or("Action execution requires a persistent SessionStore")?;
                let thread = session_store
                    .get_thread(&route.thread_id)
                    .await?
                    .ok_or_else(|| format!("Action Thread '{}' does not exist", route.thread_id))?;
                if thread.context_id != context_id || thread.session_id != session_id {
                    return Err(
                        "Action Thread route is inconsistent with the current Evaluation".into(),
                    );
                }
                Some((thread.agent_id, thread.id))
            }
            _ => None,
        };
        let action_group_id = if ordinary_action_count >= 2 {
            let route = activation_route
                .as_ref()
                .ok_or("Action Group requires a persistent Activation route")?;
            let (agent_id, thread_id) = durable_execution_identity
                .as_ref()
                .ok_or("Action Group requires a persistent Thread identity")?;
            let group_id = format!("action_group_{attempt_id}");
            let mut members = selected_tool_calls
                .iter()
                .chain(unavailable_tool_calls.iter())
                .enumerate()
                .map(|(ordinal, call)| NewActionGroupMember {
                    ordinal: ordinal as u64,
                    tool_call_id: call.id.clone(),
                    tool_name: call.func_name.clone(),
                    // The Job is created only after the Group barrier exists,
                    // so a foreign-keyed member cannot point at it yet. The
                    // immutable Job request carries the exact Group route;
                    // this optional field remains reserved for import paths
                    // that create both records in one Store transaction.
                    execution_job_id: None,
                })
                .collect::<Vec<_>>();
            if context_tx_batch_error.is_some() {
                members.push(NewActionGroupMember {
                    ordinal: members.len() as u64,
                    tool_call_id: "context_tx_batch_rejected".to_string(),
                    tool_name: "context_tx".to_string(),
                    execution_job_id: None,
                });
            }
            let objective = self.objective_evaluations.get_for_activation(attempt_id);
            self.action_groups
                .as_ref()
                .ok_or("Action Group Store is not configured")?
                .create_action_group(
                    NewActionGroup {
                        id: group_id.clone(),
                        activation_id: route.activation_id.clone(),
                        thread_id: thread_id.clone(),
                        agent_id: agent_id.clone(),
                        context_id: context_id.clone(),
                        session_id: session_id.to_string(),
                        assistant_call_event_id: assistant_call_event_id.clone(),
                        objective_id: objective.as_ref().map(|value| value.objective_id.clone()),
                        objective_evaluation_id: objective
                            .as_ref()
                            .map(|value| value.evaluation_id.clone()),
                        objective_revision: objective.as_ref().map(|value| value.revision),
                    },
                    members,
                )
                .await?;
            Some(group_id)
        } else {
            None
        };
        let action_group_settled = action_group_id
            .as_deref()
            .map(|group_id| {
                let route = activation_route
                    .as_ref()
                    .ok_or("Action Group settled Event is missing its Activation route")?;
                let objective = self.objective_evaluations.get_for_activation(attempt_id);
                Ok::<_, DynError>(action_group_settled_event(
                    group_id,
                    &context_id,
                    session_id,
                    attempt_id,
                    ordinary_action_count,
                    route,
                    objective.as_ref(),
                    options.wake_on_output,
                ))
            })
            .transpose()?;

        // A physical Plan leaf propagates its wait to the enclosing immutable
        // batch. An infer child's own batch uses the same checkpoint and its
        // existing dedicated tool-output handoff on resume. This does not
        // release the parent waiting for the infer result. The last native
        // Objective owner hands off its shared lease in the checkpoint commit.
        let mut defer_human = (options.plan_execution_id.is_some() || options.wake_on_output)
            && activation_route.is_some()
            && self
                .durable_approvals
                .as_ref()
                .is_some_and(|services| services.durable_human_decisions);
        if defer_human {
            if let Some(plan_id) = options.plan_execution_id.as_deref() {
                defer_human = Box::pin(self.can_defer_persisted_plan_approval(plan_id)).await?;
            }
        }
        let mut pending_approval_ids = Vec::new();
        let mut pending_infer_activation_ids = Vec::new();
        let mut tasks: Vec<SpawnedToolTask> = Vec::new();
        let mut outputs = Vec::<(Event, bool)>::new();
        // The immutable batch (including provider order and arguments) is
        // already recorded. Only reorder dispatch, never its continuation.
        let edits = selected_tool_calls
            .iter()
            .chain(&unavailable_tool_calls)
            .filter(|c| edit_barrier::is_edit(&c.func_name))
            .map(|c| (c.id.clone(), c.func_name.clone()))
            .collect::<Vec<_>>();
        let mut edit_approval_pending = false;
        let (checks, independent): (Vec<_>, Vec<_>) = selected_tool_calls
            .into_iter()
            .map(|mut call| {
                // The flag is only a same-response dependency. No writers
                // means ordinary scheduling. Rejected writers still count.
                let wait = edit_barrier::take_flag(&mut call).map(|wait| wait && !edits.is_empty());
                (call, wait)
            })
            .partition(|(_, wait)| *wait == Ok(true));
        // A successful preview has no committed effects to verify.
        let mut edit_result = (!checks.is_empty()
            && independent
                .iter()
                .any(|(call, _)| edit_barrier::is_preview(call)))
        .then_some(Err(
            "An edit was a dry run. No check ran against the preview.",
        ));
        let mut allowed_tool_names = options
            .allowed_tool_names
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        allowed_tool_names.sort();
        for call in unavailable_tool_calls {
            let output_id = format!("output_{}_{}", attempt_id, call.id);
            if let Some(existing) = self
                .context_engine
                .find_event(&context_id, &output_id)
                .await?
            {
                outputs.push((existing, true));
                continue;
            }
            let guidance = if phase == "critical-maintenance" {
                "The current Context is in critical-maintenance. Do not repeat this physical tool call; first use context_tx to compact and preserve the latest state required to continue, then wait for the Runtime to provide physical tools again."
            } else {
                "This tool's stable Function Calling schema is visible for prompt-cache continuity, but the tool is not executable in the current phase. Reassess using the current phase and allowed_tools."
            };
            let output = json!({
                "status": "rejected",
                "executed": false,
                "reason": "TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE",
                "phase": phase,
                "tool": call.func_name,
                "allowed_tools": allowed_tool_names,
                "guidance": guidance,
            })
            .to_string();
            let mut payload = vec![
                ("context_id".to_string(), json!(context_id)),
                ("session_id".to_string(), json!(session_id)),
                ("attempt_id".to_string(), json!(attempt_id)),
                ("tool_call_id".to_string(), json!(call.id)),
                ("caused_by".to_string(), json!(call.id)),
                ("tool_name".to_string(), json!(call.func_name)),
                ("tool_status".to_string(), json!("rejected")),
                ("executed".to_string(), json!(false)),
                (
                    "rejection_code".to_string(),
                    json!("TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE"),
                ),
                ("phase".to_string(), json!(phase)),
                ("text".to_string(), json!(output)),
                (
                    "assistant_call_event_id".to_string(),
                    json!(&assistant_call_event_id),
                ),
            ];
            if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
                payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
            }
            self.append_activation_route(attempt_id, &mut payload);
            if let Some(group_id) = &action_group_id {
                payload.push(("action_group_id".to_string(), json!(group_id)));
            }
            outputs.push((
                Event::new(
                    output_id,
                    "System-ToolPolicy".to_string(),
                    TYPE_TOOL_OUTPUT.to_string(),
                    "chat/tool_output".to_string(),
                    payload.into_iter().collect(),
                ),
                false,
            ));
        }
        for (call, wait) in independent.into_iter().chain(checks) {
            let output_id = format!("output_{}_{}", attempt_id, call.id);
            if let Some(existing) = self
                .context_engine
                .find_event(&context_id, &output_id)
                .await?
            {
                outputs.push((existing, true));
                continue;
            }
            if let Some(error) = invalid_tool_arguments.get(&call.id) {
                // This is a failed native invocation, not a failed model
                // response. Reject before tool code, approval, Job creation,
                // or control-plane mutation, then use the existing durable
                // tool-output/Action Group continuation.
                let mut payload = vec![
                    ("context_id".to_string(), json!(context_id)),
                    ("session_id".to_string(), json!(session_id)),
                    ("attempt_id".to_string(), json!(attempt_id)),
                    ("tool_call_id".to_string(), json!(call.id)),
                    ("caused_by".to_string(), json!(call.id)),
                    ("tool_name".to_string(), json!(call.func_name)),
                    ("tool_status".to_string(), json!("error")),
                    ("executed".to_string(), json!(false)),
                    (
                        "rejection_code".to_string(),
                        json!("INVALID_TOOL_ARGUMENTS"),
                    ),
                    ("error_code".to_string(), json!(error.code)),
                    ("error".to_string(), json!(error.message)),
                    ("retryable_unchanged".to_string(), json!(false)),
                    (
                        "text".to_string(),
                        json!(format!(
                            "Tool execution rejected: INVALID_TOOL_ARGUMENTS: {error}. \
                         This call was not executed. Correct its arguments to a valid JSON object \
                         matching the tool definition before calling it again. \
                         Other calls have their own receipts; do not repeat successful work."
                        )),
                    ),
                    (
                        "assistant_call_event_id".to_string(),
                        json!(&assistant_call_event_id),
                    ),
                ];
                if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
                    payload.push(("model_attempt_id".to_string(), json!(model_attempt_id)));
                }
                self.append_activation_route(attempt_id, &mut payload);
                let mut payload = payload.into_iter().collect();
                self.stamp_objective_activation_route(attempt_id, &mut payload);
                if let Some(group_id) = &action_group_id {
                    payload.insert("action_group_id".to_string(), json!(group_id));
                }
                outputs.push((
                    Event::new(
                        output_id,
                        "System-ToolArguments".to_string(),
                        TYPE_TOOL_OUTPUT.to_string(),
                        "chat/tool_output".to_string(),
                        payload,
                    ),
                    false,
                ));
                continue;
            }
            if wait == Ok(true) && edit_approval_pending {
                // No physical exec Job or approval until the original batch
                // resumes. Committed edits replay by their existing IDs.
                continue;
            }
            if wait == Ok(true) && edit_result.is_none() {
                let (writers, others) = std::mem::take(&mut tasks)
                    .into_iter()
                    .partition(|task| edit_barrier::is_edit(&task.metadata.tool_name));
                tasks = others;
                self.collect_tool_tasks(
                    writers,
                    &mut outputs,
                    &mut pending_approval_ids,
                    &mut pending_infer_activation_ids,
                )
                .await?;
                edit_result = Some(edit_barrier::ready(
                    &edits,
                    &outputs,
                    action_group_id.as_deref(),
                    attempt_id,
                ));
            }
            let dependency = match wait {
                Ok(false) => Ok(()),
                Ok(true) => edit_result.unwrap_or(Err("Missing edit receipts")),
                Err(reason) => Err(reason),
            };
            if let Err(reason) = dependency {
                let mut payload = vec![
                    ("context_id".into(), json!(context_id)),
                    ("session_id".into(), json!(session_id)),
                    ("attempt_id".into(), json!(attempt_id)),
                    (
                        "assistant_call_event_id".into(),
                        json!(assistant_call_event_id),
                    ),
                    ("tool_call_id".into(), json!(call.id)),
                    ("caused_by".into(), json!(call.id)),
                    ("tool_name".into(), json!("exec")),
                    ("tool_status".into(), json!("skipped")),
                    ("executed".into(), json!(false)),
                    (
                        "rejection_code".into(),
                        json!("EDIT_DEPENDENCY_UNSATISFIED"),
                    ),
                    ("text".into(), json!(format!("exec not run: {reason}"))),
                ];
                if let Some(model_attempt_id) = &options.model_attempt_id {
                    payload.push(("model_attempt_id".into(), json!(model_attempt_id)));
                }
                if let Some(group_id) = &action_group_id {
                    payload.push(("action_group_id".into(), json!(group_id)));
                }
                self.append_activation_route(attempt_id, &mut payload);
                let mut output = Event::new(
                    output_id,
                    "System-ToolPolicy".into(),
                    TYPE_TOOL_OUTPUT.into(),
                    "chat/tool_output".into(),
                    payload.into_iter().collect(),
                );
                self.stamp_objective_activation_route(attempt_id, &mut output.payload);
                outputs.push((output, false));
                continue;
            }
            let result_chars =
                per_result_chars.filter(|_| matches!(call.func_name.as_str(), "read" | "exec"));
            let tool = self.registry.get(&call.func_name).or_else(|| {
                if call.func_name == crate::orchestrator::platform_tools::LOOKUP
                    && options.model_attempt_id.is_some()
                {
                    crate::orchestrator::platform_tools::lookup(
                        &self.tool_definitions,
                        &options.allowed_tool_names,
                    )
                } else {
                    None
                }
            });
            let timeout_secs = self.orchestrator_config.tool_timeout_secs;
            let mut direct_runtime_attachment_read: Option<(
                crate::tool::ReadFileArgs,
                bool,
                usize,
            )> = None;
            if call.func_name == "read" {
                if let Some(tool_ref) = tool.as_ref() {
                    if let Ok(invocation) =
                        crate::execution_target::split_target_argument(&call.arguments)
                    {
                        if let Some(mut args) =
                            crate::tool::parse_file_read_args(&invocation.tool_arguments)
                        {
                            args.request.result_chars = result_chars;
                            let is_uri =
                                crate::model_input::parse_attachment_uri(&args.path).is_some();
                            if !is_uri
                                || self.execution_jobs.is_none()
                                || activation_route.is_none()
                                || durable_execution_identity.is_none()
                            {
                                let is_legacy_workspace_path = !is_uri
                                    && !args.request.reference().source.starts_with("workspace:")
                                    && crate::model_input::parse_runtime_attachment_workspace_path(
                                        &args.path, session_id,
                                    )
                                    .is_some();
                                let intercept_legacy = if is_legacy_workspace_path {
                                    if let Some(dispatcher) = self.execution_targets.as_ref() {
                                        let session_store = self.context_engine.session_store();
                                        let thread_target_id =
                                            match (&activation_route, &session_store) {
                                                (Some(route), Some(store)) => store
                                                    .get_thread(&route.thread_id)
                                                    .await?
                                                    .and_then(|t| t.target_id),
                                                _ => None,
                                            };
                                        let session_default_target = match &session_store {
                                            Some(store) => store
                                                .get_session(session_id)
                                                .await?
                                                .and_then(|s| s.default_target_id),
                                            None => None,
                                        };
                                        let effective_target_id = if invocation.explicit_target {
                                            invocation.target_id.clone()
                                        } else if let Some(tid) = thread_target_id {
                                            tid
                                        } else if let Some(tid) = session_default_target {
                                            tid
                                        } else {
                                            crate::execution_target::DEFAULT_EXECUTION_TARGET_ID
                                                .to_string()
                                        };
                                        match dispatcher
                                        .target_store()
                                        .get_execution_target(&effective_target_id)
                                        .await?
                                    {
                                        Some(target) => target.kind
                                            != crate::memory::ExecutionTargetKind::InProcessLocal
                                            || target.status
                                                != crate::memory::ExecutionTargetStatus::Online
                                            || !target.capabilities.iter().any(|c| c == "read"),
                                        None => true,
                                    }
                                    } else {
                                        false
                                    }
                                } else {
                                    false
                                };
                                if is_uri || intercept_legacy {
                                    let max_bytes = tool_ref
                                        .max_model_input_attachment_bytes()
                                        .unwrap_or(self.model_input_config.max_artifact_bytes);
                                    direct_runtime_attachment_read =
                                        Some((args, is_uri, max_bytes));
                                }
                            }
                        }
                    }
                }
            }
            let mut claimed_execution_job = None;
            let mut tool_execution_job_context = None;
            let mut durable_approval_grant = None;
            let mut execution_arguments = call.arguments.clone();
            if direct_runtime_attachment_read.is_none() {
                if let (Some(tool), Some(route), Some((agent_id, thread_id))) = (
                    tool.as_ref().filter(|tool| {
                        self.execution_jobs.is_some()
                            && tool.execution_class_for_arguments(&call.arguments)
                                == crate::tool::ToolExecutionClass::PhysicalJob
                    }),
                    activation_route.as_ref(),
                    durable_execution_identity.as_ref(),
                ) {
                    // Physical preflight and physical execution must observe the
                    // same causal Session permission preset. The execution task
                    // below rebuilds this scope after spawning, but preflight runs
                    // before that task exists. Without this scope a Runtime started
                    // in Full Access could skip the durable approval record after
                    // the Session switched to Request Approval, then block later in
                    // the process-local reviewer with nothing for the Dashboard to
                    // display.
                    let prepared = crate::tool::CURRENT_SESSION_ID
                        .scope(
                            session_id.to_string(),
                            // This is a large state machine. Keep preflight on
                            // the heap, including during default-stack restart.
                            Box::pin(self.prepare_physical_execution(
                                tool,
                                route,
                                agent_id,
                                thread_id,
                                &context_id,
                                session_id,
                                attempt_id,
                                &call,
                                &output_id,
                                timeout_secs,
                                action_group_id.as_deref(),
                                options.wake_on_output && action_group_id.is_none(),
                                defer_human,
                            )),
                        )
                        .await;
                    match prepared? {
                        PreparedPhysicalExecution::Claimed(claimed) => {
                            execution_arguments = claimed.arguments;
                            claimed_execution_job = Some(claimed.job);
                            tool_execution_job_context = Some(claimed.context);
                            durable_approval_grant = claimed.approval;
                        }
                        PreparedPhysicalExecution::Terminal(event) => {
                            outputs.push((event, true));
                            continue;
                        }
                        PreparedPhysicalExecution::Rejected(mut event) => {
                            event.payload.insert(
                                "assistant_call_event_id".to_string(),
                                json!(&assistant_call_event_id),
                            );
                            if let Some(model_attempt_id) = options.model_attempt_id.as_deref() {
                                event.payload.insert(
                                    "model_attempt_id".to_string(),
                                    json!(model_attempt_id),
                                );
                            }
                            outputs.push((event, false));
                            continue;
                        }
                        PreparedPhysicalExecution::DeferredHuman(approval_id) => {
                            edit_approval_pending |= edit_barrier::is_edit(&call.func_name);
                            pending_approval_ids.push(approval_id);
                            continue;
                        }
                    }
                }
            }
            let session_id = session_id.to_string();
            let context_id = context_id.clone();
            let attempt_id = attempt_id.to_string();
            let task_action_group_id = action_group_id.clone();
            let task_assistant_call_event_id = assistant_call_event_id.clone();
            let task_model_attempt_id = options.model_attempt_id.clone();
            let calling_model = options.calling_model.clone();
            let task_principal_id = active_principal_id.clone();
            let output_principal_id = task_principal_id.clone();
            let activation_route = activation_route.clone();
            let tool_causal_route =
                activation_route
                    .as_ref()
                    .map(|route| crate::tool::ToolCausalRoute {
                        thread_id: route.thread_id.clone(),
                        activation_id: route.activation_id.clone(),
                        model_attempt_id: options.model_attempt_id.clone(),
                        root_turn_id: route.root_turn_id.clone(),
                        trigger_event_id: route.trigger_event_id.clone(),
                        trigger_sequence: route.trigger_sequence,
                    });
            let metadata = ToolTaskMetadata {
                output_id: output_id.clone(),
                context_id: context_id.clone(),
                session_id: session_id.clone(),
                attempt_id: attempt_id.clone(),
                tool_call_id: call.id.clone(),
                tool_name: call.func_name.clone(),
                target_id: claimed_execution_job
                    .as_ref()
                    .map(|job| job.target_id.clone()),
                action_group_id: task_action_group_id.clone(),
                activation_route: activation_route.clone(),
                execution_job: claimed_execution_job.clone(),
                wake_on_output: options.wake_on_output,
            };
            let execution_jobs = self.execution_jobs.clone();
            let execution_targets = self.execution_targets.clone();
            let action_groups = self.action_groups.clone();
            let settled_event = action_group_settled.clone();
            let event_bus = Arc::clone(&self.bus);
            let task_internal_child_handoff = internal_child_handoff;
            let objective_supervisor = self.objective_supervisor.clone();
            let model_input_root = self.message_attachment_root.clone();
            let attachment_event_store = self.context_engine.event_store();
            let model_input_import_limits = self.model_input_config.import_limits();
            let model_input_event_id = output_id.clone();
            let objective_evaluation = self.objective_evaluations.get_for_activation(&attempt_id);
            let task_objective_id = objective_evaluation
                .as_ref()
                .map(|evaluation| evaluation.objective_id.clone());
            let task_wake_on_output = options.wake_on_output;
            let task_context_view_manifest = options.context_view_manifest.clone().map(Arc::new);
            let task_harness_functions = options.harness_functions.clone();
            let task_harness_types = options.harness_types.clone();
            let host_delegation_store = if matches!(
                call.func_name.as_str(),
                crate::host_tools::MORPHZ_HOST_TOOL | "read" | "search"
            ) {
                self.context_engine
                    .session_store()
                    .map(|store| (store, self.orchestrator_config.max_delegation_depth))
            } else {
                None
            };
            let task_harness_entry_source = if phase == "harness-entry" && call.func_name == "eval"
            {
                serde_json::from_str::<serde_json::Value>(&call.arguments)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("program")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    })
            } else {
                None
            };
            // Established before the spawn, because task-locals do not cross
            // into a new task: the chain below rebuilds every one of them.
            let inference_channel: Option<Arc<dyn crate::sexpr_eval::RuntimeInference>> =
                self.self_ref.get().cloned().map(|orchestrator| {
                    Arc::new(OrchestratorInference {
                        orchestrator,
                        session_id: session_id.clone(),
                        attempt_id: attempt_id.clone(),
                    }) as Arc<dyn crate::sexpr_eval::RuntimeInference>
                });
            let plan_executor: Option<Arc<dyn crate::sexpr_eval::RuntimePlanExecutor>> =
                if call.func_name == "eval" && self.plan_store.is_some() {
                    match (
                        self.self_ref.get().cloned(),
                        activation_route.as_ref(),
                        durable_execution_identity.as_ref(),
                    ) {
                        (Some(orchestrator), Some(activation), Some((agent_id, thread_id))) => {
                            Some(Arc::new(OrchestratorPlanExecutor {
                                orchestrator,
                                route: PlanExecutionRoute {
                                    activation_id: activation.activation_id.clone(),
                                    thread_id: thread_id.clone(),
                                    agent_id: agent_id.clone(),
                                    context_id: context_id.clone(),
                                    session_id: session_id.clone(),
                                    initiating_principal_id: activation
                                        .initiating_principal_id
                                        .clone(),
                                    tool_call_id: call.id.clone(),
                                    objective_id: objective_evaluation
                                        .as_ref()
                                        .map(|value| value.objective_id.clone()),
                                    objective_evaluation_id: objective_evaluation
                                        .as_ref()
                                        .map(|value| value.evaluation_id.clone()),
                                },
                            })
                                as Arc<dyn crate::sexpr_eval::RuntimePlanExecutor>)
                        }
                        _ => None,
                    }
                } else {
                    None
                };
            let request_permission = crate::permission::CURRENT_REQUEST_PERMISSION_MODE
                .try_with(|(scope, mode)| mode.filter(|_| scope == &session_id))
                .ok()
                .flatten();
            let permission_scope = (session_id.clone(), request_permission);
            let task = crate::sexpr_eval::CURRENT_HARNESS_ENTRY_SOURCE.scope(task_harness_entry_source, async move {
                crate::sexpr_eval::CURRENT_HARNESS_TYPES
                    .scope(task_harness_types, async move {
                        crate::sexpr_eval::CURRENT_HARNESS_FUNCTIONS
                            .scope(task_harness_functions, async move {
                // HNS added two more task-local scopes to this already deep
                // execution chain. Keep the remaining concrete Future behind
                // a heap boundary so ordinary tool calls fit the default Rust
                // test-worker stack on every supported platform.
                Box::pin(crate::sexpr_eval::CURRENT_PLAN_EXECUTOR
                    .scope(plan_executor, async move {
                crate::sexpr_eval::CURRENT_INFERENCE
                    .scope(inference_channel, async move {
                crate::tool::CURRENT_PRINCIPAL_ID
                    .scope(task_principal_id, async move {
                crate::tool::CURRENT_CONTEXT_VIEW_MANIFEST
                    .scope(task_context_view_manifest, async move {
                crate::permission::CURRENT_DURABLE_APPROVAL
                        .scope(durable_approval_grant, async move {
                            crate::tool::CURRENT_EXECUTION_JOB
                                .scope(tool_execution_job_context, async move {
                                    crate::tool::CURRENT_OBJECTIVE_ID
                                        .scope(task_objective_id, async move {
                                    crate::tool::CURRENT_CAUSAL_ROUTE
                                        .scope(tool_causal_route, async move {
                                            crate::tool::CURRENT_ATTEMPT_ID
                                                .scope(attempt_id.clone(), async move {
                                                    crate::tool::CURRENT_CONTEXT_ID
                                                        .scope(context_id.clone(), async move {
                                                            crate::tool::CURRENT_SESSION_ID
                                                    // Keep the tool body behind its own heap boundary:
                                                    // every surrounding task-local wrapper otherwise
                                                    // carries this large concrete state machine.
                                                    .scope(session_id.clone(), Box::pin(async move {
                                                        let fence_current = match (
                                                            objective_supervisor.as_ref(),
                                                            activation_route.as_ref(),
                                                        ) {
                                                            (Some(supervisor), Some(route)) => {
                                                                supervisor
                                                                    .activation_fence_is_current(
                                                                        &route.activation_id,
                                                                    )
                                                                    .await?
                                                            }
                                                            _ => true,
                                                        };
                                                        let (output, tool_status) = if fence_current {
                                                            let execution = Box::pin(crate::host_tools::CURRENT_HOST_DELEGATION_STORE.scope(host_delegation_store, async {
                                                                if let Some((args, is_uri, max_bytes)) = direct_runtime_attachment_read {
                                                                    if is_uri {
                                                                        let metadata = crate::model_input::context_attachment_metadata(
                                                                            attachment_event_store.as_ref(),
                                                                            &context_id,
                                                                            Some(&session_id),
                                                                            output_principal_id.as_deref(),
                                                                            &args.path,
                                                                        )
                                                                        .await?;
                                                                        let loaded=crate::model_input::read_stored_attachment_with_budget(
                                                                            &model_input_root,&metadata,crate::tool::resource_read::INPUT_BUDGET
                                                                        ).await?;
                                                                        crate::tool::format_read_bytes_result(
                                                                            &args,
                                                                            &loaded.name,
                                                                            loaded.data,
                                                                            max_bytes,
                                                                            Some(&args.path),
                                                                            Default::default(),
                                                                        ).await
                                                                    } else {
                                                                        match crate::model_input::try_load_context_attachment_by_workspace_path(
                                                                            attachment_event_store.as_ref(),
                                                                            &model_input_root,
                                                                            &context_id,
                                                                            &session_id,
                                                                            &args.path,
                                                                        )
                                                                        .await?
                                                                        {
                                                                            Some((_meta, loaded)) => crate::tool::format_read_bytes_result(
                                                                                &args,
                                                                                &loaded.name,
                                                                                loaded.data,
                                                                                max_bytes,
                                                                                None,
                                                                                Default::default(),
                                                                            ).await,
                                                                            None => Ok(crate::tool::ToolExecutionResult::text(format!(
                                                                                "System error: read failed because file path '{}' does not exist; verify the path.",
                                                                                args.path
                                                                            ))),
                                                                        }
                                                                    }
                                                                } else {
                                                                    match tool {
                                                                        Some(tool) => match claimed_execution_job.as_ref() {
                                                                            Some(job) => execution_targets
                                                                                .as_ref()
                                                                                .ok_or("Physical Execution is missing ExecutionTargetDispatcher")?
                                                                                .execute(
                                                                                    &job.record,
                                                                                    Arc::clone(&tool),
                                                                                    &execution_arguments,
                                                                                )
                                                                                .await,
                                                                            None if call.func_name=="context_snapshot" || (call.func_name=="delegate" && crate::orchestrator::context::cognitive_version::sealed::explicit(&execution_arguments)) => {
                                                                                let key=serde_json::to_string(&(&attempt_id,&task_model_attempt_id,&call.id))?;
                                                                                crate::tool::CURRENT_FORK_CALL.scope(key,crate::tool::CURRENT_CALLING_MODEL.scope(calling_model,tool.execute_result(&execution_arguments))).await
                                                                            }
                                                                            None => crate::tool::CURRENT_CALLING_MODEL
                                                                                .scope(calling_model, tool.execute_result(&execution_arguments))
                                                                                .await,
                                                                        },
                                                                        None => Err(format!(
                                                                            "unregistered tool: {}",
                                                                            call.func_name
                                                                        )
                                                                        .into()),
                                                                    }
                                                                }
                                                            }));
                                                            // Physical backends own their deadline/lease semantics.
                                                            // In particular, an offline Edge Target is a durable wait,
                                                            // not a local wall-clock timeout. Logical inline tools keep
                                                            // the Runtime safety timeout.
                                                            let result = if claimed_execution_job.is_some()
                                                                || call.func_name == "eval"
                                                            {
                                                                let _lease_heartbeat = match (
                                                                    execution_jobs.as_ref(),
                                                                    claimed_execution_job.as_ref(),
                                                                ) {
                                                                    (Some(manager), Some(job)) => {
                                                                        Some(spawn_execution_job_lease_heartbeat(
                                                                            Arc::clone(manager),
                                                                            job.id.clone(),
                                                                            job.claim_token.clone(),
                                                                            timeout_secs.saturating_add(60).max(30),
                                                                        ))
                                                                    }
                                                                    _ => None,
                                                                };
                                                                let out = execution.await;
                                                                drop(_lease_heartbeat);
                                                                Ok(out)
                                                            } else {
                                                                tokio::time::timeout(
                                                                    tokio::time::Duration::from_secs(timeout_secs),
                                                                    execution,
                                                                )
                                                                .await
                                                            };
                                                            match result {
                                                                Ok(Ok(output)) => {
                                                                    let status = infer_tool_status(
                                                                        &output.text,
                                                                    );
                                                                    (output, status)
                                                                }
                                                                Ok(Err(error)) if error.downcast_ref::<DeferredPlanApproval>().is_some() => {
                                                                    return Err(error);
                                                                }
                                                                Ok(Err(error)) => (
                                                                    crate::tool::ToolExecutionResult::text(
                                                                        format!("Tool execution failed: {}", error),
                                                                    ),
                                                                    "error",
                                                                ),
                                                                Err(_) => (
                                                                    crate::tool::ToolExecutionResult::text(
                                                                        format!(
                                                                            "Tool execution timed out after {} seconds",
                                                                            timeout_secs
                                                                        ),
                                                                    ),
                                                                    "timeout",
                                                                ),
                                                            }
                                                        } else {
                                                            let reason = format!(
                                                                "OBJECTIVE_EVALUATION_FENCED: the Objective Evaluation for Activation '{}' was revoked or superseded; Runtime did not execute tool '{}'",
                                                                activation_route
                                                                    .as_ref()
                                                                    .map(|route| route.activation_id.as_str())
                                                                    .unwrap_or(attempt_id.as_str()),
                                                                call.func_name
                                                            );
                                                            if let (Some(manager), Some(job)) = (
                                                                execution_jobs.as_ref(),
                                                                claimed_execution_job.as_ref(),
                                                            ) {
                                                                let _ = manager
                                                                    .request_cancel(
                                                                        &job.id,
                                                                        job.revision,
                                                                        Some(&reason),
                                                                    )
                                                                    .await?;
                                                            }
                                                            (
                                                                crate::tool::ToolExecutionResult::text(reason),
                                                                "cancelled",
                                                            )
                                                        };
                                                        let wake_policy = if !task_wake_on_output {
                                                            "none"
                                                        } else if call.func_name
                                                            == "delegate"
                                                            && tool_status == "success"
                                                            && delegation_mode_from_arguments(
                                                                &call.arguments,
                                                            ) != "detached"
                                                        {
                                                            "delegation_result"
                                                        } else {
                                                            "immediate"
                                                        };
                                                        let raw_attachments = output
                                                            .model_attachments
                                                            .into_iter()
                                                            .map(|attachment| {
                                                                let data = base64::engine::general_purpose::STANDARD
                                                                    .decode(&attachment.data_base64)
                                                                    .map_err(|error| {
                                                                        format!(
                                                                            "tool '{}' returned model attachment '{}', which is not valid Base64: {error}",
                                                                            call.func_name,
                                                                            attachment.name
                                                                        )
                                                                    })?;
                                                                Ok::<_, DynError>(
                                                                    crate::sdk::MessageAttachmentInput {
                                                                        name: attachment.name,
                                                                        media_type: attachment.media_type,
                                                                        data,
                                                                    },
                                                                )
                                                            })
                                                            .collect::<Result<Vec<_>, _>>()?;
                                                        let model_attachments =
                                                            crate::model_input::persist_model_input_attachments(
                                                                &model_input_root,
                                                                "tool-inputs",
                                                                &context_id,
                                                                &model_input_event_id,
                                                                raw_attachments,
                                                                model_input_import_limits,
                                                            )
                                                            .await?;
                                                        let mut output_text = output.text;
                                                        if !model_attachments.is_empty() {
                                                            let references = crate::model_input::public_attachment_references(
                                                                &model_attachments,
                                                                &model_input_event_id,
                                                            );
                                                            let mut value = serde_json::from_str::<serde_json::Value>(&output_text)
                                                                .unwrap_or_else(|_| json!({
                                                                    "status": "loaded",
                                                                    "message": output_text.clone(),
                                                                }));
                                                            if let Some(object) = value.as_object_mut() {
                                                                object.insert(
                                                                    "model_attachments".to_string(),
                                                                    serde_json::Value::Array(references),
                                                                );
                                                            }
                                                            output_text = value.to_string();
                                                        }
                                                        let output_empty = output_text.trim().is_empty();
                                                        let mut payload = vec![
                                                            (
                                                                "context_id".to_string(),
                                                                json!(context_id),
                                                            ),
                                                            (
                                                                "session_id".to_string(),
                                                                json!(session_id),
                                                            ),
                                                            (
                                                                "attempt_id".to_string(),
                                                                json!(attempt_id),
                                                            ),
                                                            (
                                                                "tool_call_id".to_string(),
                                                                json!(call.id),
                                                            ),
                                                            (
                                                                "caused_by".to_string(),
                                                                json!(call.id),
                                                            ),
                                                            (
                                                                "tool_name".to_string(),
                                                                json!(call.func_name),
                                                            ),
                                                            (
                                                                "tool_status".to_string(),
                                                                json!(tool_status),
                                                            ),
                                                            (
                                                                "wake_policy".to_string(),
                                                                json!(wake_policy),
                                                            ),
                                                            (
                                                                "output_empty".to_string(),
                                                                json!(output_empty),
                                                            ),
                                                            ("text".to_string(), json!(output_text)),
                                                        ]
                                                        .into_iter()
                                                        .collect::<serde_json::Map<_, _>>();
                                                        if let Some(origin) = output.file_commit.filter(|link| {
                                                            tool_status == "success"
                                                                && claimed_execution_job.as_ref().is_some_and(|job| job.id == link.job)
                                                                && link.attempt == attempt_id && link.call == call.id
                                                                && link.body.identity().0 == call.func_name
                                                        }) {
                                                            payload.insert("file_commit_v1".into(), json!(origin));
                                                        }
                                                        if call.func_name == "recall" && tool_status == "success" {
                                                            if let Some(span) = crate::context_tools::recall_page_span(&output_text) {
                                                                payload.insert("recall_page".into(), span);
                                                            }
                                                        }
                                                        if !model_attachments.is_empty() {
                                                            payload.insert(
                                                                "model_attachments".to_string(),
                                                                serde_json::Value::Array(model_attachments),
                                                            );
                                                        }
                                                        if let Some(principal_id) =
                                                            output_principal_id
                                                        {
                                                            payload.insert(
                                                                "principal_id".to_string(),
                                                                json!(principal_id),
                                                            );
                                                        }
                                                        if let Some(job) =
                                                            claimed_execution_job.as_ref()
                                                        {
                                                            payload.insert(
                                                                "execution_job_id".to_string(),
                                                                json!(job.id),
                                                            );
                                                            stamp_execution_route_facts(
                                                                &mut payload,
                                                                &job.target_id,
                                                                &job.record.request,
                                                                job.record.claimed_by.as_deref(),
                                                            );
                                                        }
                                                       if let Some(route) = activation_route {
                                                            stamp_response_annotation_route(&mut payload, &route);
                                                            payload.insert(
                                                                "thread_id".to_string(),
                                                                json!(route.thread_id),
                                                            );
                                                            payload.insert(
                                                                "activation_id".to_string(),
                                                                json!(route.activation_id),
                                                            );
                                                            payload.insert(
                                                                "root_turn_id".to_string(),
                                                                json!(route.root_turn_id),
                                                            );
                                                            payload.insert(
                                                                "trigger_event_id".to_string(),
                                                                json!(route.trigger_event_id),
                                                            );
                                                            payload.insert(
                                                                "trigger_sequence".to_string(),
                                                                json!(route.trigger_sequence),
                                                            );
                                                            if let Some(version) =
                                                                route.context_snapshot_version
                                                            {
                                                                payload.insert(
                                                                    "context_snapshot_version"
                                                                        .to_string(),
                                                                    json!(version),
                                                                );
                                                            }
                                                        }
                                                        if let Some(group_id) =
                                                            &task_action_group_id
                                                        {
                                                            payload.insert(
                                                                "action_group_id".to_string(),
                                                                json!(group_id),
                                                            );
                                                        }
                                                        payload.insert(
                                                            "assistant_call_event_id".to_string(),
                                                            json!(task_assistant_call_event_id),
                                                        );
                                                        if let Some(model_attempt_id) =
                                                            &task_model_attempt_id
                                                        {
                                                            payload.insert(
                                                                "model_attempt_id".to_string(),
                                                                json!(model_attempt_id),
                                                            );
                                                        }
                                                        if let Some(limit) = result_chars.filter(|&limit| {
                                                            // A small grant cannot erase an error or split
                                                            // a structured non-text reader's continuation.
                                                            tool_status == "success" && limit > 0 &&
                                                            (call.func_name == "exec" || output_text.chars().count() <= limit)
                                                        }) {
                                                            payload.insert("result_preview_chars".into(), json!(limit));
                                                        }
                                                        if call.func_name == "exec" {
                                                            if let Some(tokens) = crate::orchestrator::context::tool_budget::exec_tokens(&call.arguments) {
                                                                payload.insert("exec_preview_tokens".into(), json!(tokens));
                                                            }
                                                            extend_exec_output_facts(
                                                                &mut payload,
                                                                &output_text,
                                                            );
                                                        }
                                                        let mut output = Event::new(
                                                            format!(
                                                                "output_{}_{}",
                                                                attempt_id, call.id
                                                            ),
                                                            "System-Executor".to_string(),
                                                            TYPE_TOOL_OUTPUT.to_string(),
                                                            "chat/tool_output".to_string(),
                                                            payload,
                                                        );
                                                        if let Some(active) = objective_evaluation {
                                                            active.stamp_route(&mut output.payload);
                                                        }
                                                        let already_persisted = match (
                                                            execution_jobs,
                                                            claimed_execution_job,
                                                        ) {
                                                            (Some(manager), Some(job)) => {
                                                                finish_claimed_physical_job(
                                                                    manager.as_ref(),
                                                                    &job,
                                                                    &mut output,
                                                                    task_wake_on_output
                                                                        && task_action_group_id.is_none()
                                                                        && wake_policy
                                                                            != "delegation_result",
                                                                )
                                                                .await?;
                                                                true
                                                            }
                                                            (None, None) | (Some(_), None) => false,
                                                            (None, Some(_)) => {
                                                                return Err(
                                                                    "tool task does not match the Execution Job Manager boundary"
                                                                        .into(),
                                                                );
                                                            }
                                                        };
                                                        let group_committed = match (
                                                            action_groups,
                                                            task_action_group_id.as_deref(),
                                                            settled_event.as_ref(),
                                                        ) {
                                                            (Some(groups), Some(group_id), Some(settled)) => {
                                                                let commit = groups
                                                                    .commit_action_group_member_result(
                                                                        group_id,
                                                                        &call.id,
                                                                        action_group_member_status(&output),
                                                                        &output,
                                                                        settled,
                                                                    )
                                                                    .await?;
                                                                if !commit.existing {
                                                                    dispatch_persisted_tool_handoff(
                                                                        event_bus.as_ref(),
                                                                        output.clone(),
                                                                        task_internal_child_handoff,
                                                                    )
                                                                    .await?;
                                                                }
                                                                if commit.settled_now {
                                                                    dispatch_persisted_tool_handoff(
                                                                        event_bus.as_ref(),
                                                                        settled.clone(),
                                                                        task_internal_child_handoff,
                                                                    )
                                                                    .await?;
                                                                }
                                                                true
                                                            }
                                                            (None, None, None)
                                                            | (Some(_), None, None) => false,
                                                            _ => {
                                                                return Err("Action Group execution boundaries are inconsistent".into());
                                                            }
                                                        };
                                                        Ok(SpawnedToolTaskResult {
                                                            output,
                                                            already_persisted: already_persisted
                                                                || group_committed,
                                                        })
                                                    }))
                                                    .await
                                                        })
                                                        .await
                                                })
                                                .await
                                        })
                                        .await
                                    })
                                    .await
                                })
                                .await
                        })
                        .await
                    })
                    .await
                    })
                    .await
                    })
                    .await
                    }))
                    .await
                    })
                    .await
                    })
                    .await
            });
            let task = crate::tool::CURRENT_RESULT_CHARS.scope(result_chars, task);
            let handle = tokio::spawn(
                crate::permission::CURRENT_REQUEST_PERMISSION_MODE.scope(
                    permission_scope,
                    crate::permission::write_roots::REQUEST
                        .scope(crate::permission::write_roots::current(), Box::pin(task)),
                ),
            );
            tasks.push(SpawnedToolTask { handle, metadata });
        }

        if let Some(error) = context_tx_batch_error {
            let output_id = format!("output_{}_context_tx_batch_rejected", attempt_id);
            if let Some(existing) = self
                .context_engine
                .find_event(&context_id, &output_id)
                .await?
            {
                outputs.push((existing, true));
            } else {
                let mut payload = vec![
                    ("context_id".to_string(), json!(context_id)),
                    ("session_id".to_string(), json!(session_id)),
                    ("attempt_id".to_string(), json!(attempt_id)),
                    (
                        "tool_call_id".to_string(),
                        json!("context_tx_batch_rejected"),
                    ),
                    ("caused_by".to_string(), json!("context_tx_batch_rejected")),
                    // Keep the synthetic batch identity for Provider continuation
                    // and Action-group wakeups, but retain the original requests
                    // so consumers can terminate their visible call lifecycles.
                    (
                        "rejected_context_tx_ids".to_string(),
                        json!(rejected_context_tx_ids),
                    ),
                    ("tool_name".to_string(), json!("context_tx")),
                    ("tool_status".to_string(), json!("rejected")),
                    (
                        "context_tx_status".to_string(),
                        json!(context_tx_batch_status.as_deref().unwrap_or("rejected")),
                    ),
                    ("text".to_string(), json!(error)),
                ];
                self.append_activation_route(attempt_id, &mut payload);
                if let Some(group_id) = &action_group_id {
                    payload.push(("action_group_id".to_string(), json!(group_id)));
                }
                outputs.push((
                    Event::new(
                        output_id,
                        "System-ContextGuard".to_string(),
                        TYPE_TOOL_OUTPUT.to_string(),
                        "chat/tool_output".to_string(),
                        payload.into_iter().collect(),
                    ),
                    false,
                ));
            }
        }
        self.collect_tool_tasks(
            tasks,
            &mut outputs,
            &mut pending_approval_ids,
            &mut pending_infer_activation_ids,
        )
        .await?;
        if outputs.is_empty()
            && pending_approval_ids.is_empty()
            && pending_infer_activation_ids.is_empty()
        {
            return Err("All tool tasks terminated unexpectedly before producing results".into());
        }
        if let Some(plan_execution_id) = options.plan_execution_id.as_deref() {
            for (output, _) in &mut outputs {
                output
                    .payload
                    .insert("plan_execution_id".to_string(), json!(plan_execution_id));
                // Keep the routing boundary self-describing even if a future
                // producer accidentally regresses the option propagation.
                output
                    .payload
                    .insert("wake_policy".to_string(), json!("none"));
            }
        }
        let mut outcome = ToolExecutionOutcome::default();
        for (output, _) in &outputs {
            completed_output_event_ids.push(output.id.clone());
            if output
                .payload
                .get("tool_name")
                .and_then(|value| value.as_str())
                == Some("context_tx")
            {
                outcome.context_tx_succeeded = context_tx_output_succeeded(output);
            }
            outcome.outputs.push(output.clone());
        }
        if options.response_annotation_bundle.is_some() {
            if let Some(source) = self
                .store
                .query(QueryFilter {
                    event_id: Some(assistant_call_event_id.clone()),
                    ..Default::default()
                })
                .await?
                .into_iter()
                .next()
            {
                let event_ids: Vec<_> =
                    crate::session_io::response::evaluation_publications(&source)
                        .into_iter()
                        .map(|event| event.id)
                        .collect();
                if !event_ids.is_empty() {
                    outcome.outputs.extend(
                        self.store
                            .query(QueryFilter {
                                event_ids,
                                session_id: Some(session_id.to_owned()),
                                ..Default::default()
                            })
                            .await?,
                    );
                }
            }
        }
        if let Some(group_id) = action_group_id {
            let settled_event = action_group_settled
                .as_ref()
                .ok_or("Action Group settled Event was not constructed")?;
            let groups = self
                .action_groups
                .as_ref()
                .ok_or("Action Group Store is not configured")?;
            for (output, _) in outputs {
                let tool_call_id = output
                    .payload
                    .get("tool_call_id")
                    .and_then(|value| value.as_str())
                    .ok_or("Action Group result is missing tool_call_id")?;
                let commit = groups
                    .commit_action_group_member_result(
                        &group_id,
                        tool_call_id,
                        action_group_member_status(&output),
                        &output,
                        settled_event,
                    )
                    .await?;
                if !commit.existing {
                    dispatch_persisted_tool_handoff(
                        self.bus.as_ref(),
                        output,
                        internal_child_handoff,
                    )
                    .await?;
                }
                if commit.settled_now {
                    dispatch_persisted_tool_handoff(
                        self.bus.as_ref(),
                        settled_event.clone(),
                        internal_child_handoff,
                    )
                    .await?;
                }
            }
        } else {
            // One eval may contain multiple physical approval dependencies.
            debug_assert!(
                outputs.len() <= 1
                    && (outputs.is_empty()
                        != (pending_approval_ids.is_empty()
                            && pending_infer_activation_ids.is_empty()))
            );
            for (mut output, already_persisted) in outputs {
                if !options.wake_on_output {
                    output
                        .payload
                        .insert("wake_policy".to_string(), json!("none"));
                }
                let is_delegation_receipt = output
                    .payload
                    .get("wake_policy")
                    .and_then(|value| value.as_str())
                    == Some("delegation_result");
                if options.wake_on_output && !is_delegation_receipt && !already_persisted {
                    let thread_id = activation_route
                        .as_ref()
                        .map(|route| route.thread_id.as_str())
                        .ok_or("Tool result is missing its owning Thread")?;
                    self.store
                        .append_to_thread(output.clone(), thread_id)
                        .await?;
                } else if !already_persisted {
                    self.store.append(output.clone()).await?;
                }
                dispatch_persisted_tool_handoff(self.bus.as_ref(), output, internal_child_handoff)
                    .await?;
            }
        }
        if !pending_approval_ids.is_empty() || !pending_infer_activation_ids.is_empty() {
            pending_approval_ids.sort();
            pending_approval_ids.dedup();
            pending_infer_activation_ids.sort();
            pending_infer_activation_ids.dedup();
            if options.plan_execution_id.is_some() {
                return Err(DeferredPlanApproval {
                    approval_ids: pending_approval_ids,
                    infer_activation_ids: pending_infer_activation_ids,
                }
                .into());
            }
            return Err(ReadyToSuspendApprovalBatch {
                assistant_call_event_id,
                pending_approval_ids,
                pending_infer_activation_ids,
                completed_output_event_ids,
            }
            .into());
        }
        Ok(outcome)
    }

    async fn collect_tool_tasks(
        &self,
        tasks: Vec<SpawnedToolTask>,
        outputs: &mut Vec<(Event, bool)>,
        pending_approval_ids: &mut Vec<String>,
        pending_infer_activation_ids: &mut Vec<String>,
    ) -> Result<(), DynError> {
        for task in tasks {
            let metadata = task.metadata;
            let (mut output, already_persisted, job_outcome) = match task.handle.await {
                Ok(Ok(result)) => (result.output, result.already_persisted, None),
                Ok(Err(error)) if error.downcast_ref::<DeferredPlanApproval>().is_some() => {
                    let deferred = error
                        .downcast::<DeferredPlanApproval>()
                        .expect("checked control outcome");
                    pending_approval_ids.extend(deferred.approval_ids);
                    pending_infer_activation_ids.extend(deferred.infer_activation_ids);
                    continue;
                }
                Ok(Err(error)) => {
                    let reason = format!(
                        "execution task for tool '{}' failed while converging on a terminal state: {error}",
                        metadata.tool_name
                    );
                    tracing::error!(
                        tool = %metadata.tool_name,
                        tool_call_id = %metadata.tool_call_id,
                        %error,
                        event_code = "orchestrator.tool_task.terminal_convergence_failed",
                        "Tool task failed while converging its terminal state; recovering from the durable Job result when one exists"
                    );
                    self.recover_failed_tool_task(&metadata, &reason).await?
                }
                Err(error) => {
                    let reason = format!(
                        "execution task for tool '{}' terminated unexpectedly; the external result is unknown: {error}",
                        metadata.tool_name
                    );
                    tracing::error!(
                        tool = %metadata.tool_name,
                        tool_call_id = %metadata.tool_call_id,
                        ?error,
                    event_code = "orchestrator.tool_task.join_failed",
                    "Tool task join failed; generating an explicit lost result"
                    );
                    self.recover_failed_tool_task(&metadata, &reason).await?
                }
            };
            if !metadata.wake_on_output {
                output
                    .payload
                    .insert("wake_policy".to_string(), json!("none"));
            }
            let already_persisted = match (metadata.execution_job, job_outcome) {
                (Some(job), Some(outcome)) => {
                    let manager = self
                        .execution_jobs
                        .as_ref()
                        .ok_or("Execution Job Manager is unavailable during completion")?;
                    finish_claimed_physical_job_with_outcome(
                        manager.as_ref(),
                        &job,
                        outcome,
                        &output,
                        metadata.wake_on_output && metadata.action_group_id.is_none(),
                    )
                    .await?;
                    true
                }
                (_, None) => already_persisted,
                _ => {
                    return Err(
                        "Tool task and Execution Job result boundaries are inconsistent".into(),
                    )
                }
            };
            outputs.push((output, already_persisted));
        }
        Ok(())
    }

    pub(in crate::orchestrator::orchestrator) async fn recover_failed_tool_task(
        &self,
        metadata: &ToolTaskMetadata,
        reason: &str,
    ) -> Result<(Event, bool, Option<JobOutcome>), DynError> {
        if let Some(claimed) = metadata.execution_job.as_ref() {
            let manager = self
                .execution_jobs
                .as_ref()
                .ok_or("Execution Job Manager is unavailable during recovery")?;
            let current = manager
                .store()
                .get_execution_job(&claimed.id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Execution Job '{}' does not exist during task recovery",
                        claimed.id
                    )
                })?;
            if current.status.is_terminal() {
                let result_event_id = current.result_event_id.as_deref().ok_or_else(|| {
                    format!(
                        "Terminal Execution Job '{}' is missing result_event_id",
                        current.id
                    )
                })?;
                let output = self
                    .context_engine
                    .find_event(&metadata.context_id, result_event_id)
                    .await?
                    .ok_or_else(|| {
                        format!(
                            "terminal Execution Job '{}' references result Event '{}', which does not exist",
                            current.id, result_event_id
                        )
                    })?;
                if output.id != metadata.output_id {
                    return Err(format!(
                        "Execution Job '{}' result Event '{}' does not match deterministic call output '{}'",
                        current.id, output.id, metadata.output_id
                    )
                    .into());
                }
                return Ok((output, true, None));
            }
        }
        let mut output = lost_tool_output(metadata, reason);
        self.stamp_objective_activation_route(&metadata.attempt_id, &mut output.payload);
        let outcome = metadata.execution_job.as_ref().map(|_| JobOutcome::Lost {
            result_event_id: Some(output.id.clone()),
            reason: reason.to_string(),
        });
        Ok((output, false, outcome))
    }

    pub(in crate::orchestrator::orchestrator) async fn context_tx_receipt(
        &self,
        context: &ContextView,
    ) -> Result<ContextTxReceipt, DynError> {
        if context.wake.tool_name.as_deref() != Some("context_tx") {
            return Ok(ContextTxReceipt::None);
        }
        let Some(event_id) = context.wake.event_id.as_deref() else {
            return Ok(ContextTxReceipt::None);
        };
        Ok(self
            .context_engine
            .find_event(&context.context_id, event_id)
            .await?
            .as_ref()
            .map(context_tx_receipt_for_event)
            .unwrap_or(ContextTxReceipt::None))
    }
}
