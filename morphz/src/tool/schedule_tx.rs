use super::*;

pub struct ScheduleTxTool {
    pub(in crate::tool) scheduler: Arc<ThreadScheduler>,
    pub(in crate::tool) sessions: Arc<dyn SessionStore>,
    pub(in crate::tool) objectives: Option<Arc<dyn ObjectiveStore>>,
    pub(in crate::tool) kernel: Option<Arc<SchedulerKernel>>,
    pub(in crate::tool) allowed_evaluation_models: std::collections::HashSet<String>,
    pub(in crate::tool) evaluation_model_policy: Option<Arc<ContextEngine>>,
}

impl ScheduleTxTool {
    pub fn new(scheduler: Arc<ThreadScheduler>, sessions: Arc<dyn SessionStore>) -> Self {
        Self {
            scheduler,
            sessions,
            objectives: None,
            kernel: None,
            allowed_evaluation_models: std::collections::HashSet::new(),
            evaluation_model_policy: None,
        }
    }

    /// Grants the Agent authority to select these model routes for scheduled
    /// Evaluations. The primary model is supplied by the Runtime together with
    /// any explicit `llm.allowed_evaluation_models` entries. An omitted model
    /// remains an inheritance request rather than being rewritten here.
    pub fn with_allowed_evaluation_models(
        mut self,
        models: impl IntoIterator<Item = String>,
    ) -> Self {
        self.allowed_evaluation_models = models
            .into_iter()
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
            .collect();
        self
    }

    /// Bind model authorization to the Runtime's live Evaluation policy.
    /// Static allowlists remain available for narrow unit fixtures, while the
    /// production registry observes Dashboard/config edits immediately.
    pub fn with_evaluation_model_policy(mut self, context_engine: Arc<ContextEngine>) -> Self {
        self.evaluation_model_policy = Some(context_engine);
        self
    }

    pub(in crate::tool) fn allowed_evaluation_models(&self) -> std::collections::HashSet<String> {
        self.evaluation_model_policy
            .as_ref()
            .map(|context_engine| {
                context_engine
                    .agent_allowed_evaluation_models()
                    .into_iter()
                    .collect()
            })
            .unwrap_or_else(|| self.allowed_evaluation_models.clone())
    }

    pub fn with_objective_store(mut self, objectives: Arc<dyn ObjectiveStore>) -> Self {
        self.objectives = Some(objectives);
        self
    }

    pub fn with_scheduler_kernel(mut self, kernel: Arc<SchedulerKernel>) -> Self {
        self.kernel = Some(kernel);
        self
    }

    pub(in crate::tool) async fn inspect_schedule_in_context(
        &self,
        schedule_id: &str,
        context_id: &str,
    ) -> Result<Option<ScheduleRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if schedule_id.trim().is_empty() {
            return Err("schedule_id must not be empty".into());
        }
        let inspected = self.scheduler.inspect(schedule_id).await?;
        if let Some(intent) = &inspected {
            let target = self
                .sessions
                .get_thread(&intent.thread_id)
                .await?
                .ok_or_else(|| {
                    format!("Target Thread for Schedule '{}' does not exist", intent.id)
                })?;
            if target.context_id != context_id {
                return Err(
                    "A Schedule from another Context cannot be inspected or modified".into(),
                );
            }
        }
        Ok(inspected)
    }

    pub(in crate::tool) async fn execute_inspects(
        &self,
        operations: Vec<ScheduleOperation>,
        context_id: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let mut results = Vec::with_capacity(operations.len());
        let mut found = 0usize;
        for operation in operations {
            let ScheduleOperation::Inspect { schedule_id } = operation else {
                return Err(
                    "Internal error: a non-inspect operation entered the batch reader".into(),
                );
            };
            let schedule = self
                .inspect_schedule_in_context(&schedule_id, context_id)
                .await?;
            if schedule.is_some() {
                found += 1;
            }
            results.push(serde_json::json!({
                "schedule_id": schedule_id,
                "status": if schedule.is_some() { "ok" } else { "not_found" },
                "thread": match schedule.as_ref() {
                    Some(schedule) => self.sessions.get_thread(&schedule.thread_id).await?,
                    None => None,
                },
                "schedule": schedule,
            }));
        }
        let status = if found == results.len() {
            "ok"
        } else if found == 0 {
            "not_found"
        } else {
            "partial"
        };
        Ok(crate::local_time::localized_runtime_json(serde_json::json!({
            "status": status,
            "operation": "inspect",
            "results": results,
            "guidance": "Each result is read-only current state. Subsequent mutations must be submitted separately with the current revision returned for that Schedule; the Runtime rejects stale revisions."
        }))
        .to_string())
    }

    pub(in crate::tool) async fn execute_control(
        &self,
        operation: ScheduleOperation,
        context_id: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let schedule_id = match &operation {
            ScheduleOperation::Inspect { schedule_id }
            | ScheduleOperation::Pause { schedule_id, .. }
            | ScheduleOperation::Resume { schedule_id, .. }
            | ScheduleOperation::Reschedule { schedule_id, .. }
            | ScheduleOperation::Cancel { schedule_id, .. } => schedule_id,
            ScheduleOperation::Enqueue { .. }
            | ScheduleOperation::Spawn { .. }
            | ScheduleOperation::Promote { .. } => {
                return Err(
                    "Internal error: create operations cannot enter the Schedule control plane"
                        .into(),
                );
            }
        };
        let inspected = self
            .inspect_schedule_in_context(schedule_id, context_id)
            .await?;

        if let (
            Some(policy),
            Some(schedule),
            ScheduleOperation::Reschedule {
                model,
                reasoning_effort,
                ..
            },
        ) = (&self.evaluation_model_policy, &inspected, &operation)
        {
            let thread = self.sessions.get_thread(&schedule.thread_id).await?;
            let session = match thread.as_ref() {
                Some(thread) => self.sessions.get_session(&thread.session_id).await?,
                None => None,
            };
            policy.validate_task_reasoning(
                model
                    .as_deref()
                    .or(schedule.model_alias.as_deref())
                    .or_else(|| {
                        thread
                            .as_ref()
                            .and_then(|thread| thread.model_alias.as_deref())
                    })
                    .or_else(|| {
                        session
                            .as_ref()
                            .and_then(|session| session.model_alias.as_deref())
                    }),
                reasoning_effort
                    .as_deref()
                    .or(schedule.reasoning_effort.as_deref())
                    .or_else(|| {
                        thread
                            .as_ref()
                            .and_then(|thread| thread.reasoning_effort.as_deref())
                    })
                    .or_else(|| {
                        session
                            .as_ref()
                            .and_then(|session| session.reasoning_effort.as_deref())
                    }),
            )?;
        }

        let (operation_name, mutation) = match operation {
            ScheduleOperation::Inspect { .. } => {
                return Ok(crate::local_time::localized_runtime_json(serde_json::json!({
                    "status": if inspected.is_some() { "ok" } else { "not_found" },
                    "operation": "inspect",
                    "thread": match inspected.as_ref() {
                        Some(schedule) => self.sessions.get_thread(&schedule.thread_id).await?,
                        None => None,
                    },
                    "schedule": inspected,
                    "guidance": "Subsequent mutations must submit the current revision returned here; the Runtime rejects stale revisions."
                }))
                .to_string());
            }
            ScheduleOperation::Pause {
                schedule_id,
                expected_revision,
            } => (
                "pause",
                self.scheduler
                    .pause(&schedule_id, expected_revision)
                    .await?,
            ),
            ScheduleOperation::Resume {
                schedule_id,
                expected_revision,
            } => (
                "resume",
                self.scheduler
                    .resume(&schedule_id, expected_revision)
                    .await?,
            ),
            ScheduleOperation::Reschedule {
                schedule_id,
                expected_revision,
                not_before,
                delay_seconds,
                every_seconds,
                model,
                reasoning_effort,
            } => {
                if not_before.is_some() && delay_seconds.is_some() {
                    return Err("Provide only one of not_before and delay_seconds".into());
                }
                let due_at = schedule_due_at(not_before.as_deref(), delay_seconds)?;
                (
                    "reschedule",
                    self.scheduler
                        .reschedule_with_model_selection(
                            &schedule_id,
                            expected_revision,
                            due_at,
                            every_seconds,
                            crate::model_selection::ModelSelection {
                                model,
                                reasoning_effort,
                            },
                        )
                        .await?,
                )
            }
            ScheduleOperation::Cancel {
                schedule_id,
                expected_revision,
            } => (
                "cancel",
                self.scheduler
                    .cancel(&schedule_id, expected_revision)
                    .await?,
            ),
            ScheduleOperation::Enqueue { .. }
            | ScheduleOperation::Spawn { .. }
            | ScheduleOperation::Promote { .. } => unreachable!(),
        };
        let mut receipt = schedule_mutation_receipt(operation_name, mutation);
        if let Some(schedule) = &inspected {
            receipt["thread"] =
                serde_json::to_value(self.sessions.get_thread(&schedule.thread_id).await?)?;
        }
        Ok(receipt.to_string())
    }

    pub(in crate::tool) async fn execute_promotion(
        &self,
        thread_id: String,
        expected_revision: u64,
        objective_binding: ScheduleObjectiveBinding,
        attempt_id: &str,
        route: &ToolCausalRoute,
        parent_thread: &ThreadRecord,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        if parent_thread.id != route.thread_id || parent_thread.lifecycle != ThreadLifecycle::Open {
            return Err("The current parent Thread route is stale, so the attached Thread cannot be promoted".into());
        }
        let context_id = parent_thread.context_id.as_str();
        let session_id = parent_thread.session_id.as_str();
        let target =
            self.sessions.get_thread(&thread_id).await?.ok_or_else(|| {
                format!("Thread '{thread_id}' selected for promotion does not exist")
            })?;
        if target.context_id != context_id || target.session_id != session_id {
            return Err(
                "Only an attached Thread in the current Context/Session can be promoted".into(),
            );
        }
        if target.lifecycle != ThreadLifecycle::Open
            || target.supervision.lifetime != ThreadLifetime::Attached
        {
            return Err("Only an attached Thread that is still open can be promoted".into());
        }
        let owned_by_parent_thread = target.supervision.supervisor_kind
            == ThreadSupervisorKind::Thread
            && target.supervision.supervisor_id.as_deref() == Some(route.thread_id.as_str())
            && target.supervision.parent_thread_id.as_deref() == Some(route.thread_id.as_str())
            && target.supervision.generation == parent_thread.generation;
        let owned_by_legacy_activation = target.supervision.supervisor_kind
            == ThreadSupervisorKind::Evaluation
            && target.supervision.supervisor_id.as_deref() == Some(route.activation_id.as_str())
            && target.supervision.origin_evaluation_id.as_deref()
                == Some(route.activation_id.as_str());
        if !owned_by_parent_thread && !owned_by_legacy_activation {
            return Err(
                "An attached Thread owned by another parent Thread generation cannot be promoted"
                    .into(),
            );
        }
        let source_group_id = target
            .supervision
            .thread_group_id
            .clone()
            .ok_or("Attached Thread has no source Thread Group, so supervision cannot be transferred safely")?;
        let objectives = self.objectives.as_ref().ok_or(
            "Current Runtime has no Objective Store configured and cannot promote a durable Thread",
        )?;

        let (
            objective_id,
            expected_objective_revision,
            target_generation,
            new_objective_spec,
            completion_criteria,
        ) = match objective_binding {
            ScheduleObjectiveBinding::Current => {
                let objective_id = CURRENT_OBJECTIVE_ID
                        .try_with(Clone::clone)
                        .ok()
                        .flatten()
                        .ok_or(
                        "the current Evaluation is not bound to an Objective, so objective.mode=current cannot be used",
                    )?;
                let objective = objectives
                    .get_objective(&objective_id)
                    .await?
                    .ok_or_else(|| format!("Objective '{objective_id}' does not exist"))?;
                validate_promotion_objective(&objective, &target)?;
                (
                    objective_id,
                    Some(objective.revision),
                    objective.generation,
                    None,
                    objective.stated_objective,
                )
            }
            ScheduleObjectiveBinding::Existing { objective_id } => {
                let objective_id = objective_id.trim().to_string();
                if objective_id.is_empty() {
                    return Err("objective_id must not be empty".into());
                }
                let objective = objectives
                    .get_objective(&objective_id)
                    .await?
                    .ok_or_else(|| format!("Objective '{objective_id}' does not exist"))?;
                validate_promotion_objective(&objective, &target)?;
                (
                    objective_id,
                    Some(objective.revision),
                    objective.generation,
                    None,
                    objective.stated_objective,
                )
            }
            ScheduleObjectiveBinding::Create {
                stated_objective,
                completion_criteria,
                token_budget,
                model_selection,
            } => {
                let stated_objective = stated_objective.trim().to_string();
                let completion_criteria = completion_criteria.trim().to_string();
                if stated_objective.is_empty() || completion_criteria.is_empty() {
                    return Err("objective.mode=create requires a non-empty objective and completion criteria".into());
                }
                let digest = sha256_hex(
                    format!(
                        "{attempt_id}\0thread-promote\0{thread_id}\0{stated_objective}\0{completion_criteria}\0{token_budget:?}"
                    )
                    .as_bytes(),
                );
                let objective_id = format!("objective-auto-{}", &digest[..24]);
                (
                    objective_id,
                    None,
                    1,
                    Some((
                        stated_objective,
                        completion_criteria.clone(),
                        token_budget,
                        model_selection,
                    )),
                    completion_criteria,
                )
            }
        };

        // The supervisor identity changes; its generation belongs to the new
        // Objective, not the old parent. Thread revision CAS and source-group
        // membership fence the transfer without inventing an Objective epoch.
        let group_digest = sha256_hex(
            format!(
                "{attempt_id}\0thread-promotion-group\0{thread_id}\0{objective_id}\0{target_generation}"
            )
            .as_bytes(),
        );
        let target_group_id = format!("thread_group_{}", &group_digest[..24]);
        let target_group = NewThreadGroupPlan {
            group: NewThreadGroup {
                id: target_group_id.clone(),
                context_id: context_id.to_string(),
                session_id: session_id.to_string(),
                supervisor_kind: ThreadSupervisorKind::Objective,
                supervisor_id: objective_id.clone(),
                generation: target_generation,
                policy: ThreadGroupPolicy::All,
                completion_contract: target.supervision.completion_contract.clone(),
            },
            members: vec![NewThreadGroupMember {
                thread_id: thread_id.clone(),
                ordinal: 0,
                required: true,
            }],
        };
        let new_objective = new_objective_spec.map(
            |(stated_objective, new_completion_criteria, token_budget, model_selection)| {
                let source_event_id = format!("objective_promoted_{objective_id}");
                let initial_wait_condition = ObjectiveWaitCondition::ThreadGroup {
                    group_id: target_group_id.clone(),
                };
                NewScheduledObjective {
                    objective: NewObjective {
                        model_alias: model_selection.model,
                        reasoning_effort: model_selection.reasoning_effort,
                        id: objective_id.clone(),
                        agent_id: target.agent_id.clone(),
                        context_id: target.context_id.clone(),
                        coordinator_session_id: target.session_id.clone(),
                        delivery_session_id: target.session_id.clone(),
                        parent_objective_id: None,
                        source_event_id: source_event_id.clone(),
                        initiating_principal_id: target.initiating_principal_id.clone(),
                        stated_objective: stated_objective.clone(),
                        token_budget,
                    },
                    initial_wait_condition: initial_wait_condition.clone(),
                    status_reason: format!(
                        "adopt an already running attached Thread; completion criteria: {new_completion_criteria}"
                    ),
                    created_event: Event::new(
                        source_event_id,
                        "Agent-Morphz".to_string(),
                        TYPE_OBJECTIVE_CONTROL.to_string(),
                        "objective/promoted_created".to_string(),
                        serde_json::json!({
                            "objective_id": objective_id,
                            "agent_id": target.agent_id,
                            "context_id": target.context_id,
                            "session_id": target.session_id,
                            "source_evaluation_id": attempt_id,
                            "source_thread_id": route.thread_id,
                            "promoted_thread_id": thread_id,
                            "stated_objective": stated_objective,
                            "completion_criteria": new_completion_criteria,
                            "token_budget": token_budget,
                            "initial_wait_condition": initial_wait_condition,
                        })
                        .as_object()
                        .expect("promotion objective event payload")
                        .clone(),
                    ),
                }
            },
        );
        let promotion_digest = sha256_hex(
            format!(
                "{attempt_id}\0thread-promote-event\0{thread_id}\0{objective_id}\0{expected_revision}"
            )
            .as_bytes(),
        );
        let promoted_event = Event::new(
            format!("thread_promoted_{}", &promotion_digest[..24]),
            "Agent-Morphz".to_string(),
            TYPE_OBJECTIVE_CONTROL.to_string(),
            "runtime/thread_promoted".to_string(),
            serde_json::json!({
                "agent_id": target.agent_id,
                "context_id": context_id,
                "session_id": session_id,
                "thread_id": thread_id,
                "root_turn_id": target.root_turn_id,
                "activation_id": route.activation_id,
                "source_evaluation_id": attempt_id,
                "source_group_id": source_group_id,
                "objective_id": objective_id,
                "target_group_id": target_group_id,
                "target_generation": target_generation,
                "completion_criteria": completion_criteria,
                "text": format!(
                    "Thread '{}' was atomically transferred from the current parent Thread to Objective '{}'",
                    thread_id, objective_id
                ),
            })
            .as_object()
            .expect("thread promotion event payload")
            .clone(),
        );
        let request = ThreadPromotionRequest {
            thread_id,
            expected_thread_revision: expected_revision,
            source_group_id,
            objective_id,
            expected_objective_revision,
            new_objective,
            target_group,
            promoted_event,
        };
        let mutation = if let Some(kernel) = &self.kernel {
            let command_id = format!("kernel_command_{}", request.promoted_event.id);
            match kernel
                .execute(KernelCommand {
                    header: KernelCommandHeader::new(
                        command_id,
                        route.trigger_event_id.clone(),
                        route.root_turn_id.clone(),
                        "Agent-Morphz",
                    )
                    .with_fence(expected_revision, Some(target_generation)),
                    payload: KernelCommandPayload::PromoteThread(PromoteThreadCommand { request }),
                })
                .await?
            {
                KernelResult::ThreadPromoted(mutation) => mutation,
                _ => {
                    return Err(
                        "Scheduler Kernel returned an invalid Thread-promotion result".into(),
                    )
                }
            }
        } else {
            // Constructor compatibility for narrow unit fixtures. Runtime
            // assembly always injects the Kernel and therefore cannot use this
            // direct Store bridge.
            self.sessions.promote_attached_thread(request).await?
        };
        Ok(
            crate::local_time::localized_runtime_json(thread_promotion_receipt(mutation))
                .to_string(),
        )
    }
}

pub(in crate::tool) fn schedule_mutation_receipt(
    operation: &str,
    mutation: ScheduleMutation,
) -> serde_json::Value {
    crate::local_time::localized_runtime_json(match mutation {
        ScheduleMutation::Updated(schedule) => serde_json::json!({
            "status": "updated",
            "operation": operation,
            "schedule": schedule,
            "scope": "schedule",
            "guidance": if operation == "cancel" {
                "Only this Schedule wake source was cancelled. The Thread and its group are NOT cancelled. To abandon the work, use thread_control(action=cancel) with the returned Thread ID and revision; do not report the task cancelled until that terminal transition succeeds."
            } else {
                "Only the Schedule wake source was changed. Thread lifecycle is unchanged."
            }
        }),
        ScheduleMutation::Conflict { current } => serde_json::json!({
            "status": "conflict",
            "operation": operation,
            "schedule": current,
            "guidance": "The submitted expected_revision is stale. Re-decide from the returned current state instead of blindly retrying the old request."
        }),
        ScheduleMutation::Rejected { current, reason } => serde_json::json!({
            "status": "rejected",
            "operation": operation,
            "schedule": current,
            "reason": reason
        }),
        ScheduleMutation::NotFound => serde_json::json!({
            "status": "not_found",
            "operation": operation
        }),
    })
}

pub(in crate::tool) fn validate_promotion_objective(
    objective: &crate::memory::ObjectiveRecord,
    thread: &crate::memory::ThreadRecord,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if objective.agent_id != thread.agent_id
        || objective.context_id != thread.context_id
        || objective.coordinator_session_id != thread.session_id
        || objective.status != ObjectiveStatus::Active
    {
        return Err(format!(
            "Objective '{}' is not an active Objective in the current Agent/Context/Session",
            objective.id
        )
        .into());
    }
    if objective.wait_condition.is_some() {
        return Err(format!(
            "Objective '{}' already has a wait condition and cannot adopt another independent Thread Group",
            objective.id
        )
        .into());
    }
    Ok(())
}

pub(in crate::tool) fn thread_promotion_receipt(
    mutation: ThreadPromotionMutation,
) -> serde_json::Value {
    match mutation {
        ThreadPromotionMutation::Updated(record) => serde_json::json!({
            "status": "updated",
            "operation": "promote",
            "thread": record.thread,
            "objective": record.objective,
            "source_group": record.source_group,
            "target_group": record.target_group,
            "guidance": "The same Thread is now durable. The original Evaluation barrier is released and the Objective Group verifies its eventual terminal state. Do not create a duplicate Thread for the same work."
        }),
        ThreadPromotionMutation::Conflict {
            current_thread,
            current_objective,
        } => serde_json::json!({
            "status": "conflict",
            "operation": "promote",
            "thread": current_thread,
            "objective": current_objective,
            "guidance": "The Thread or Objective revision changed. Re-decide from current state instead of blindly retrying the stale promotion request."
        }),
        ThreadPromotionMutation::Rejected {
            current_thread,
            reason,
        } => serde_json::json!({
            "status": "rejected",
            "operation": "promote",
            "thread": current_thread,
            "reason": reason
        }),
        ThreadPromotionMutation::NotFound => serde_json::json!({
            "status": "not_found",
            "operation": "promote"
        }),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ScheduleTxArgs {
    pub(in crate::tool) operations: Vec<ScheduleOperation>,
    #[serde(default)]
    pub(in crate::tool) group: Option<ScheduleGroupArgs>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ScheduleGroupArgs {
    #[serde(default = "default_thread_group_policy")]
    pub(in crate::tool) policy: ThreadGroupPolicy,
    #[serde(default)]
    pub(in crate::tool) completion_contract: serde_json::Value,
}

pub(in crate::tool) fn default_thread_group_policy() -> ThreadGroupPolicy {
    ThreadGroupPolicy::All
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::tool) enum ScheduleObjectiveBinding {
    Current,
    Existing {
        objective_id: String,
    },
    Create {
        stated_objective: String,
        completion_criteria: String,
        #[serde(default)]
        token_budget: Option<u64>,
        #[serde(flatten)]
        model_selection: crate::model_selection::ModelSelection,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::tool) struct ScheduleCompletionArgs {
    #[serde(default = "default_required_thread")]
    pub(in crate::tool) required: bool,
    #[serde(default)]
    pub(in crate::tool) contract: serde_json::Value,
}

pub(in crate::tool) fn default_required_thread() -> bool {
    true
}

impl Default for ScheduleCompletionArgs {
    fn default() -> Self {
        Self {
            required: true,
            contract: serde_json::Value::Object(Default::default()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::tool) enum ScheduleOperation {
    Enqueue {
        #[serde(default)]
        thread_id: Option<String>,
        intent: String,
        #[serde(default)]
        not_before: Option<String>,
        #[serde(default)]
        delay_seconds: Option<u64>,
        #[serde(default)]
        after: Vec<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
    },
    Spawn {
        #[serde(default)]
        client_id: Option<String>,
        intent: String,
        #[serde(default)]
        not_before: Option<String>,
        #[serde(default)]
        delay_seconds: Option<u64>,
        #[serde(default)]
        every_seconds: Option<u64>,
        #[serde(default)]
        after: Vec<String>,
        #[serde(default)]
        target: Option<String>,
        lifetime: ThreadLifetime,
        #[serde(default)]
        objective: Option<ScheduleObjectiveBinding>,
        #[serde(default)]
        completion: ScheduleCompletionArgs,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
    },
    /// Transfer an already-running attached Thread from the current
    /// Evaluation to a durable Objective without starting duplicate work.
    Promote {
        thread_id: String,
        expected_revision: u64,
        objective: ScheduleObjectiveBinding,
    },
    Inspect {
        schedule_id: String,
    },
    Pause {
        schedule_id: String,
        expected_revision: u64,
    },
    Resume {
        schedule_id: String,
        expected_revision: u64,
    },
    Reschedule {
        schedule_id: String,
        expected_revision: u64,
        #[serde(default)]
        not_before: Option<String>,
        #[serde(default)]
        delay_seconds: Option<u64>,
        #[serde(default)]
        every_seconds: Option<u64>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
    },
    Cancel {
        schedule_id: String,
        expected_revision: u64,
    },
}

impl ScheduleOperation {
    pub(in crate::tool) fn is_inspect(&self) -> bool {
        matches!(self, Self::Inspect { .. })
    }

    pub(in crate::tool) fn is_mutating_control(&self) -> bool {
        matches!(
            self,
            Self::Pause { .. }
                | Self::Resume { .. }
                | Self::Reschedule { .. }
                | Self::Cancel { .. }
        )
    }

    pub(in crate::tool) fn is_promotion(&self) -> bool {
        matches!(self, Self::Promote { .. })
    }
}

pub(in crate::tool) fn schedule_objective_binding_schema() -> serde_json::Value {
    serde_json::json!({
        "oneOf": [
            {
                "type": "object",
                "properties": {"mode": {"const": "current"}},
                "required": ["mode"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "properties": {
                    "mode": {"const": "existing"},
                    "objective_id": {"type": "string"}
                },
                "required": ["mode", "objective_id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "properties": {
                    "mode": {"const": "create"},
                    "stated_objective": {"type": "string", "description": "New objective with an independent pause, resume, cancellation, and acceptance lifecycle"},
                    "completion_criteria": {"type": "string", "description": "Explicit completion criteria for the new Objective"},
                    "token_budget": {"type": "integer", "minimum": 1},
                    "model": {"type": "string", "description": "Agent-authorized default model route for the new Objective"},
                    "reasoning_effort": crate::model_selection::reasoning_effort_schema()
                },
                "required": ["mode", "stated_objective", "completion_criteria"],
                "additionalProperties": false
            }
        ]
    })
}

pub(in crate::tool) fn schedule_promote_operation_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "properties": {
            "op": {"const": "promote"},
            "thread_id": {"type": "string", "description": "Open attached Thread owned by the current parent Thread generation"},
            "expected_revision": {"type": "integer", "minimum": 1, "description": "Revision returned when the Thread was created or inspected; a stale value returns conflict"},
            "objective": schedule_objective_binding_schema()
        },
        "required": ["op", "thread_id", "expected_revision", "objective"],
        "additionalProperties": false
    })
}

#[async_trait::async_trait]
impl Tool for ScheduleTxTool {
    fn name(&self) -> &str {
        "schedule_tx"
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> ToolDefinition {
        let objective_binding_schema = schedule_objective_binding_schema();
        let promote_operation_schema = schedule_promote_operation_schema();
        let allowed_evaluation_models = self.allowed_evaluation_models();
        let mut allowed_models = allowed_evaluation_models
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        allowed_models.sort();
        let model_schema = serde_json::json!({
            "type": "string",
            "enum": allowed_models,
            "description": "Agent-authorized logical model route for this Evaluation; omit to inherit the Session or Runtime primary model"
        });
        ToolDefinition {
            name: self.name().to_string(),
            description: "Create or control supervised Thread schedules. One call may atomically create multiple sibling tasks: operations without `after` are independent and may run concurrently; array order does not serialize them. For two or more spawns, every spawn must provide a unique client_id so receipts and dependencies remain stable. spawn requires a lifetime: attached keeps the current parent request open until the child terminates and is wrong for delayed monitoring when the user expects an immediate scheduling receipt; durable must bind a current, existing, or newly created Objective; disposable is best effort with no recovery or delivery guarantee. Multiple siblings may form one authoritative group(all|any) barrier. enqueue/spawn/reschedule accept model and reasoning_effort. Explicit controls override durable Thread/Objective defaults, then Session/Runtime defaults; omission preserves inheritance. reschedule preserves omitted controls. provider_default explicitly requests the Provider default thinking policy. Model choices must be Agent-authorized. Explicit invalid or unauthorized models fail the whole transaction without fallback. promote atomically transfers an already started attached Thread from the current parent to a current/existing/create Objective without restarting work or duplicating its Schedule. objective.mode=create atomically commits an independent Objective, initial wait, Thread, Group, and Schedule. Multiple inspect operations may be batched together. promote and pause/resume/reschedule/cancel must be submitted alone; mutations use expected_revision to prevent stale writes. inspect cannot be mixed with create or mutating operations. not_before or delay_seconds sets timing, every_seconds sets recurrence, and after declares Thread dependencies. Cancelling a Schedule stops only that wake source; to cancel the actual work use thread_control(action=cancel), which closes the Thread and settles its group. schedule_tx must be the only tool call in the response.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "operations": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_SCHEDULE_OPERATIONS,
                        "description": "Schedule operations committed atomically. Array order is used only for deterministic receipts; operations run concurrently unless `after` declares a dependency.",
                        "items": {
                            "oneOf": [
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "enqueue"},
                                        "thread_id": {"type": "string", "description": "Target Thread ID; omit for the current Thread"},
                                        "intent": {"type": "string", "description": "Natural-language intent to execute when the Thread wakes"},
                                        "not_before": {"type": "string", "description": "RFC3339 absolute time expressed in evaluation-environment.local-time with an explicit offset; prefer delay_seconds for a relative wait"},
                                        "delay_seconds": {"type": "integer", "minimum": 0},
                                        "after": {"type": "array", "items": {"type": "string"}, "description": "Dependency Thread IDs or $client_id references to spawns in this transaction"},
                                        "model": model_schema.clone(),
                                        "reasoning_effort": crate::model_selection::reasoning_effort_schema()
                                    },
                                    "required": ["op", "intent"],
                                    "additionalProperties": false
                                },
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "spawn"},
                                        "client_id": {"type": "string", "description": "Transaction-local name referenced by later after entries as $client_id"},
                                        "intent": {"type": "string"},
                                        "not_before": {"type": "string", "description": "RFC3339 absolute time expressed in evaluation-environment.local-time with an explicit offset; prefer delay_seconds for a relative wait"},
                                        "delay_seconds": {"type": "integer", "minimum": 0},
                                        "every_seconds": {"type": "integer", "minimum": 1, "description": "Fixed recurrence interval; each due time creates an independent occurrence Thread"},
                                        "after": {"type": "array", "items": {"type": "string"}},
                                        "target": {"type": "string", "description": "Stable Execution Target ID for the new Execution Thread; omit to remain unbound until its first physical action"},
                                        "lifetime": {
                                            "type": "string",
                                            "enum": ["attached", "durable", "disposable"],
                                            "description": "attached keeps the parent request open until this child terminates; for long delayed monitoring with an immediate scheduling receipt use durable plus an Objective; disposable cannot be a required dependency"
                                        },
                                        "objective": {
                                            "oneOf": objective_binding_schema["oneOf"].clone(),
                                            "description": "Used only with lifetime=durable. current names the bound Objective; create is only for a genuinely independent durable lifecycle"
                                        },
                                        "completion": {
                                            "type": "object",
                                            "properties": {
                                                "required": {"type": "boolean", "default": true},
                                                "contract": {"type": "object", "description": "Bounded completion contract verifiable by the Runtime or Harness"}
                                            },
                                            "additionalProperties": false
                                        },
                                        "model": model_schema.clone(),
                                        "reasoning_effort": crate::model_selection::reasoning_effort_schema()
                                    },
                                    "required": ["op", "intent", "lifetime"],
                                    "additionalProperties": false
                                },
                                promote_operation_schema,
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "inspect"},
                                        "schedule_id": {"type": "string"}
                                    },
                                    "required": ["op", "schedule_id"],
                                    "additionalProperties": false
                                },
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "pause"},
                                        "schedule_id": {"type": "string"},
                                        "expected_revision": {"type": "integer", "minimum": 1, "description": "Current revision returned by inspect; a stale value returns conflict"}
                                    },
                                    "required": ["op", "schedule_id", "expected_revision"],
                                    "additionalProperties": false
                                },
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "resume"},
                                        "schedule_id": {"type": "string"},
                                        "expected_revision": {"type": "integer", "minimum": 1}
                                    },
                                    "required": ["op", "schedule_id", "expected_revision"],
                                    "additionalProperties": false
                                },
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "reschedule"},
                                        "schedule_id": {"type": "string"},
                                        "expected_revision": {"type": "integer", "minimum": 1},
                                        "not_before": {"type": "string", "description": "New local RFC3339 absolute time with an explicit offset; mutually exclusive with delay_seconds"},
                                        "delay_seconds": {"type": "integer", "minimum": 0},
                                        "every_seconds": {"type": "integer", "minimum": 1, "description": "New recurrence interval; omit to make the schedule one-shot"},
                                        "model": model_schema.clone(),
                                        "reasoning_effort": crate::model_selection::reasoning_effort_schema()
                                    },
                                    "required": ["op", "schedule_id", "expected_revision"],
                                    "additionalProperties": false
                                },
                                {
                                    "type": "object",
                                    "properties": {
                                        "op": {"const": "cancel"},
                                        "schedule_id": {"type": "string"},
                                        "expected_revision": {"type": "integer", "minimum": 1}
                                    },
                                    "required": ["op", "schedule_id", "expected_revision"],
                                    "additionalProperties": false
                                }
                            ]
                        }
                    },
                    "group": {
                        "type": "object",
                        "properties": {
                            "policy": {"type": "string", "enum": ["all", "any"], "default": "all"},
                            "completion_contract": {"type": "object"}
                        },
                        "additionalProperties": false,
                        "description": "Create a durable join barrier for sibling Threads in this transaction; attached spawns automatically create an all Group"
                    }
                },
                "required": ["operations"],
                "additionalProperties": false
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let mut args: ScheduleTxArgs = serde_json::from_str(arguments)?;
        let allowed = self
            .allowed_evaluation_models()
            .into_iter()
            .collect::<Vec<_>>();
        for operation in &mut args.operations {
            match operation {
                ScheduleOperation::Enqueue {
                    model,
                    reasoning_effort,
                    ..
                }
                | ScheduleOperation::Spawn {
                    model,
                    reasoning_effort,
                    ..
                }
                | ScheduleOperation::Reschedule {
                    model,
                    reasoning_effort,
                    ..
                } => {
                    let mut selection = crate::model_selection::ModelSelection {
                        model: model.take(),
                        reasoning_effort: reasoning_effort.take(),
                    };
                    selection.authorize(&allowed)?;
                    *model = selection.model;
                    *reasoning_effort = selection.reasoning_effort;
                }
                _ => {}
            }
            let objective = match operation {
                ScheduleOperation::Spawn { objective, .. } => objective.as_mut(),
                ScheduleOperation::Promote { objective, .. } => Some(objective),
                _ => None,
            };
            if let Some(ScheduleObjectiveBinding::Create {
                model_selection, ..
            }) = objective
            {
                model_selection.authorize(&allowed)?;
            }
        }
        if args.operations.is_empty() || args.operations.len() > MAX_SCHEDULE_OPERATIONS {
            return Err(format!(
                "schedule_tx.operations count must be within 1..={MAX_SCHEDULE_OPERATIONS}"
            )
            .into());
        }
        let spawn_count = args
            .operations
            .iter()
            .filter(|operation| matches!(operation, ScheduleOperation::Spawn { .. }))
            .count();
        if spawn_count > 1 {
            let mut client_ids = std::collections::HashSet::new();
            for operation in &args.operations {
                let ScheduleOperation::Spawn { client_id, .. } = operation else {
                    continue;
                };
                let client_id = client_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|client_id| !client_id.is_empty())
                    .ok_or("Each spawn must provide a non-empty client_id when several spawns are created concurrently")?;
                if !client_ids.insert(client_id) {
                    return Err("client_id values must be unique when several spawns are created concurrently".into());
                }
            }
        }
        let session_id = CURRENT_SESSION_ID
            .try_with(Clone::clone)
            .map_err(|_| "schedule_tx is missing the current Session route")?;
        let context_id = CURRENT_CONTEXT_ID
            .try_with(Clone::clone)
            .map_err(|_| "schedule_tx is missing the current Context route")?;
        let attempt_id = CURRENT_ATTEMPT_ID
            .try_with(Clone::clone)
            .map_err(|_| "schedule_tx is missing the current Evaluation route")?;
        let route = CURRENT_CAUSAL_ROUTE
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .ok_or("schedule_tx is missing the current Thread route")?;
        let session = self
            .sessions
            .get_session(&session_id)
            .await?
            .ok_or("Current schedule_tx Session does not exist")?;
        if session.context_id != context_id {
            return Err("schedule_tx Session and Context routes are inconsistent".into());
        }
        for operation in &args.operations {
            let objective = match operation {
                ScheduleOperation::Spawn { objective, .. } => objective.as_ref(),
                ScheduleOperation::Promote { objective, .. } => Some(objective),
                _ => None,
            };
            if let (
                Some(policy),
                Some(ScheduleObjectiveBinding::Create {
                    model_selection, ..
                }),
            ) = (&self.evaluation_model_policy, objective)
            {
                policy.validate_task_reasoning(
                    model_selection
                        .model
                        .as_deref()
                        .or(session.model_alias.as_deref()),
                    model_selection.reasoning_effort.as_deref(),
                )?;
            }
        }
        let inspect_count = args
            .operations
            .iter()
            .filter(|operation| operation.is_inspect())
            .count();
        let mutating_control_count = args
            .operations
            .iter()
            .filter(|operation| operation.is_mutating_control())
            .count();
        if inspect_count > 0 || mutating_control_count > 0 {
            if args.group.is_some() {
                return Err(
                    "Schedule inspect and control operations cannot include a group".into(),
                );
            }
            if mutating_control_count > 0 {
                if mutating_control_count != 1 || args.operations.len() != 1 {
                    return Err(
                        "A mutating Schedule control operation must be submitted alone and cannot be mixed with inspect, create, or another control operation".into(),
                    );
                }
                return self
                    .execute_control(
                        args.operations
                            .into_iter()
                            .next()
                            .expect("validated one mutating control operation"),
                        &context_id,
                    )
                    .await;
            }
            if inspect_count != args.operations.len() {
                return Err(
                    "Schedule inspect operations may be batched only with other inspect operations"
                        .into(),
                );
            }
            if inspect_count == 1 {
                return self
                    .execute_control(
                        args.operations
                            .into_iter()
                            .next()
                            .expect("validated one inspect operation"),
                        &context_id,
                    )
                    .await;
            }
            return self.execute_inspects(args.operations, &context_id).await;
        }
        let current_thread = self
            .sessions
            .get_thread(&route.thread_id)
            .await?
            .ok_or("Current schedule_tx Thread does not exist")?;
        let promotion_count = args
            .operations
            .iter()
            .filter(|operation| operation.is_promotion())
            .count();
        if promotion_count > 0 {
            if args.group.is_some() {
                return Err("Thread promotion atomically creates a new Objective Group and cannot also include group".into());
            }
            if promotion_count != 1 || args.operations.len() != 1 {
                return Err("promote must be submitted alone and cannot be mixed with create, control, or other promotion operations".into());
            }
            let ScheduleOperation::Promote {
                thread_id,
                expected_revision,
                objective,
            } = args
                .operations
                .into_iter()
                .next()
                .expect("validated one promotion operation")
            else {
                unreachable!("validated promotion operation")
            };
            return self
                .execute_promotion(
                    thread_id,
                    expected_revision,
                    objective,
                    &attempt_id,
                    &route,
                    &current_thread,
                )
                .await;
        }

        let mut create_spec: Option<(
            String,
            String,
            Option<u64>,
            crate::model_selection::ModelSelection,
        )> = None;
        for operation in &args.operations {
            let ScheduleOperation::Spawn {
                lifetime,
                objective:
                    Some(ScheduleObjectiveBinding::Create {
                        stated_objective,
                        completion_criteria,
                        token_budget,
                        model_selection,
                    }),
                ..
            } = operation
            else {
                continue;
            };
            if *lifetime != ThreadLifetime::Durable {
                return Err("objective.mode=create can be used only with lifetime=durable".into());
            }
            let stated_objective = stated_objective.trim();
            let completion_criteria = completion_criteria.trim();
            if stated_objective.is_empty() || completion_criteria.is_empty() {
                return Err(
                    "objective.mode=create requires a non-empty objective and completion criteria"
                        .into(),
                );
            }
            let candidate = (
                stated_objective.to_string(),
                completion_criteria.to_string(),
                *token_budget,
                model_selection.clone(),
            );
            if let Some(existing) = &create_spec {
                if existing != &candidate {
                    return Err(
                        "one schedule_tx can atomically create only one Objective; multiple spawn operations must reuse an identical create declaration"
                            .into(),
                    );
                }
            } else {
                create_spec = Some(candidate);
            }
        }
        let created_objective_id = create_spec.as_ref().map(
            |(stated_objective, completion_criteria, token_budget, model_selection)| {
                let mut seed = format!("{attempt_id}\0objective-create\0{stated_objective}\0{completion_criteria}\0{token_budget:?}");
                // Preserve pre-upgrade retry identity when no controls were supplied.
                if model_selection != &Default::default() {
                    seed.push_str(&format!("\0{model_selection:?}"));
                }
                let digest = sha256_hex(seed.as_bytes());
                format!("objective-auto-{}", &digest[..24])
            },
        );

        let mut threads = Vec::new();
        let mut prepared = Vec::new();
        let mut prepared_supervisions = Vec::<Option<ThreadSupervision>>::new();
        let mut prepared_required = Vec::<bool>::new();
        let mut local_refs = HashMap::<String, String>::new();
        // Keep revision (transaction CAS) separate from generation (lifetime
        // fencing). Normal Objective edits/leases must not stale its children.
        let mut existing_objectives = HashMap::<String, crate::memory::ObjectiveRecord>::new();
        for (index, operation) in args.operations.iter().enumerate() {
            if let ScheduleOperation::Spawn {
                client_id,
                target,
                lifetime,
                objective,
                completion,
                model,
                reasoning_effort,
                ..
            } = operation
            {
                let seed = format!(
                    "{attempt_id}\0{index}\0{}",
                    client_id.as_deref().unwrap_or("")
                );
                let digest = sha256_hex(seed.as_bytes());
                let thread_id = format!("thread_{}", &digest[..24]);
                let root_turn_id = format!("scheduled_root_{}", &digest[..24]);
                if let Some(client_id) = client_id {
                    if client_id.trim().is_empty() || local_refs.contains_key(client_id) {
                        return Err("schedule_tx.spawn.client_id must be non-empty and unique within the transaction".into());
                    }
                    local_refs.insert(client_id.clone(), thread_id.clone());
                }
                let mut supervision = match lifetime {
                    ThreadLifetime::Attached => {
                        if objective.is_some() {
                            return Err(
                                "lifetime=attached is supervised by the current parent Thread generation and cannot carry an objective"
                                    .into(),
                            );
                        }
                        ThreadSupervision::attached(
                            route.thread_id.clone(),
                            current_thread.generation,
                            route.activation_id.clone(),
                        )
                    }
                    ThreadLifetime::Durable => {
                        let binding = objective.as_ref().ok_or(
                            "lifetime=durable must explicitly bind objective=current or objective=existing",
                        )?;
                        let objective_id = match binding {
                            ScheduleObjectiveBinding::Current => {
                                CURRENT_OBJECTIVE_ID
                                    .try_with(Clone::clone)
                                    .ok()
                                    .flatten()
                                    .ok_or("Current Evaluation is not bound to an Objective, so objective.mode=current cannot be used")?
                            }
                            ScheduleObjectiveBinding::Existing { objective_id } => {
                                objective_id.trim().to_string()
                            }
                            ScheduleObjectiveBinding::Create { .. } => created_objective_id
                                .clone()
                                .ok_or("objective.mode=create is missing its prepared Objective")?,
                        };
                        if objective_id.is_empty() {
                            return Err("objective_id must not be empty".into());
                        }
                        let objective_generation = if created_objective_id.as_deref()
                            == Some(objective_id.as_str())
                        {
                            1
                        } else if let Some(objective) = existing_objectives.get(&objective_id) {
                            objective.generation
                        } else {
                            let objectives = self.objectives.as_ref().ok_or(
                                "the current Runtime has no Objective Store configured and cannot create a durable Thread",
                            )?;
                            let objective =
                                objectives.get_objective(&objective_id).await?.ok_or_else(
                                    || format!("Objective '{}' does not exist", objective_id),
                                )?;
                            if objective.agent_id != session.agent_id
                                || objective.context_id != context_id
                                || objective.coordinator_session_id != session_id
                                || objective.status != ObjectiveStatus::Active
                            {
                                return Err(format!(
                                    "Objective '{}' is not an active Objective in the current Agent/Context/Session",
                                    objective_id
                                )
                                .into());
                            }
                            if objective.wait_condition.is_some() {
                                return Err(format!(
                                    "Objective '{}' already has a wait condition and cannot bind a new required Thread Group",
                                    objective_id
                                )
                                .into());
                            }
                            let generation = objective.generation;
                            existing_objectives.insert(objective_id.clone(), objective);
                            generation
                        };
                        ThreadSupervision::objective(
                            objective_id,
                            route.activation_id.clone(),
                            objective_generation,
                            Some(route.thread_id.clone()),
                        )
                    }
                    ThreadLifetime::Disposable => {
                        if objective.is_some() {
                            return Err(
                                "lifetime=disposable is not supervised by an Objective and cannot carry an objective"
                                    .into(),
                            );
                        }
                        if completion.required {
                            return Err(
                                "a disposable Thread does not guarantee recovery or delivery, so completion.required must be false"
                                    .into(),
                            );
                        }
                        ThreadSupervision::disposable(route.activation_id.clone())
                    }
                };
                supervision.completion_contract = completion.contract.clone();
                let objective_defaults = supervision
                    .supervisor_id
                    .as_ref()
                    .and_then(|id| existing_objectives.get(id));
                let new_defaults =
                    matches!(objective, Some(ScheduleObjectiveBinding::Create { .. }))
                        .then(|| create_spec.as_ref().map(|spec| &spec.3))
                        .flatten();
                let model_alias = model
                    .clone()
                    .or_else(|| {
                        objective_defaults.and_then(|objective| objective.model_alias.clone())
                    })
                    .or_else(|| new_defaults.and_then(|selection| selection.model.clone()))
                    .or_else(|| current_thread.model_alias.clone());
                let reasoning_effort = reasoning_effort
                    .clone()
                    .or_else(|| {
                        objective_defaults.and_then(|objective| objective.reasoning_effort.clone())
                    })
                    .or_else(|| {
                        new_defaults.and_then(|selection| selection.reasoning_effort.clone())
                    })
                    .or_else(|| current_thread.reasoning_effort.clone());
                prepared_supervisions.push(Some(supervision));
                prepared_required.push(completion.required);
                threads.push(NewThread {
                    response_annotations: current_thread.response_annotations,
                    model_alias,
                    reasoning_effort,
                    id: thread_id.clone(),
                    agent_id: session.agent_id.clone(),
                    context_id: context_id.clone(),
                    session_id: session_id.clone(),
                    initiating_principal_id: current_thread.initiating_principal_id.clone(),
                    root_turn_id,
                    kind: ThreadKind::Execution,
                    executor_kind: "self".to_string(),
                    executor_id: None,
                    target_id: target.clone(),
                    // Group identity is installed below after all siblings have
                    // been validated against one common supervisor.
                    supervision: prepared_supervisions
                        .last()
                        .and_then(Clone::clone)
                        .expect("spawn supervision prepared"),
                });
                prepared.push(thread_id);
            } else {
                prepared_supervisions.push(None);
                prepared_required.push(false);
                prepared.push(String::new());
            }
        }

        let spawn_indices = prepared_supervisions
            .iter()
            .enumerate()
            .filter_map(|(index, supervision)| supervision.as_ref().map(|_| index))
            .collect::<Vec<_>>();
        let attached_spawned = spawn_indices.iter().any(|index| {
            prepared_supervisions[*index]
                .as_ref()
                .is_some_and(|supervision| supervision.lifetime == ThreadLifetime::Attached)
        });
        let required_durable_spawned = spawn_indices.iter().any(|index| {
            prepared_required[*index]
                && prepared_supervisions[*index]
                    .as_ref()
                    .is_some_and(|supervision| supervision.lifetime == ThreadLifetime::Durable)
        });
        let create_group = args.group.is_some()
            || attached_spawned
            // Required durable work is not fire-and-forget. Existing and
            // current Objectives need the same barrier authority as a newly
            // created Objective, otherwise the Evaluation can finish and the
            // supervisor immediately starts a duplicate continuation.
            || required_durable_spawned
            // A newly-created Objective must start with one durable wait
            // authority. A singleton Group may look redundant, but it keeps
            // creation, terminal wake, restart recovery and later fan-out on
            // the same barrier protocol instead of inventing a weaker
            // one-Thread special case.
            || (created_objective_id.is_some() && !spawn_indices.is_empty());
        let mut group_plans = Vec::new();
        if create_group {
            if spawn_indices.is_empty() {
                return Err("group requires at least one spawned Thread".into());
            }
            let first = prepared_supervisions[spawn_indices[0]]
                .as_ref()
                .expect("spawn supervision")
                .clone();
            if first.lifetime == ThreadLifetime::Disposable {
                return Err("A disposable Thread cannot join a supervised Thread Group".into());
            }
            for index in &spawn_indices {
                let supervision = prepared_supervisions[*index]
                    .as_ref()
                    .expect("spawn supervision");
                if supervision.supervisor_kind != first.supervisor_kind
                    || supervision.supervisor_id != first.supervisor_id
                    || supervision.generation != first.generation
                {
                    return Err(
                        "members of the same Thread Group must have identical lifetime, supervisor, and generation; split them into multiple schedule_tx calls"
                            .into(),
                    );
                }
            }
            let digest = sha256_hex(format!("{attempt_id}\0thread-group").as_bytes());
            let group_id = format!("thread_group_{}", &digest[..24]);
            for index in &spawn_indices {
                prepared_supervisions[*index]
                    .as_mut()
                    .expect("spawn supervision")
                    .thread_group_id = Some(group_id.clone());
                let thread_id = &prepared[*index];
                threads
                    .iter_mut()
                    .find(|thread| thread.id == *thread_id)
                    .expect("prepared spawn Thread")
                    .supervision
                    .thread_group_id = Some(group_id.clone());
            }
            let group_args = args.group.as_ref();
            group_plans.push(NewThreadGroupPlan {
                group: NewThreadGroup {
                    id: group_id,
                    context_id: context_id.clone(),
                    session_id: session_id.clone(),
                    supervisor_kind: first.supervisor_kind,
                    supervisor_id: first
                        .supervisor_id
                        .clone()
                        .ok_or("Supervised Thread Group is missing supervisor_id")?,
                    generation: first.generation,
                    policy: group_args
                        .map(|group| group.policy)
                        .unwrap_or(ThreadGroupPolicy::All),
                    completion_contract: group_args
                        .map(|group| group.completion_contract.clone())
                        .unwrap_or_default(),
                },
                members: spawn_indices
                    .iter()
                    .enumerate()
                    .map(|(ordinal, index)| NewThreadGroupMember {
                        thread_id: prepared[*index].clone(),
                        ordinal: ordinal as u64,
                        required: prepared_required[*index],
                    })
                    .collect(),
            });
        }

        let mut objective_waits = Vec::new();
        for plan in &group_plans {
            if plan.group.supervisor_kind != ThreadSupervisorKind::Objective
                || created_objective_id.as_deref() == Some(plan.group.supervisor_id.as_str())
            {
                continue;
            }
            let expected_revision = existing_objectives
                .get(&plan.group.supervisor_id)
                .map(|objective| objective.revision)
                .ok_or_else(|| {
                    format!(
                        "Objective Group '{}' is missing the revision fence for existing Objective '{}'",
                        plan.group.id, plan.group.supervisor_id
                    )
                })?;
            let wait_condition = ObjectiveWaitCondition::ThreadGroup {
                group_id: plan.group.id.clone(),
            };
            let event_digest = sha256_hex(
                format!(
                    "{attempt_id}\0objective-thread-group-bound\0{}\0{}\0{expected_revision}",
                    plan.group.supervisor_id, plan.group.id
                )
                .as_bytes(),
            );
            let bound_event = Event::new(
                format!("objective_thread_group_bound_{}", &event_digest[..24]),
                "Agent-Morphz".to_string(),
                TYPE_OBJECTIVE_CONTROL.to_string(),
                "objective/thread_group_bound".to_string(),
                serde_json::json!({
                    "objective_id": plan.group.supervisor_id,
                    "agent_id": session.agent_id,
                    "context_id": context_id,
                    "session_id": session_id,
                    "source_evaluation_id": attempt_id,
                    "source_thread_id": route.thread_id,
                    "thread_group_id": plan.group.id,
                    "expected_objective_revision": expected_revision,
                    "wait_condition": wait_condition,
                    "member_thread_ids": plan.members.iter()
                        .map(|member| &member.thread_id)
                        .collect::<Vec<_>>(),
                })
                .as_object()
                .expect("objective group binding event payload")
                .clone(),
            );
            objective_waits.push(ScheduledObjectiveWaitBinding {
                objective_id: plan.group.supervisor_id.clone(),
                expected_revision,
                wait_condition,
                status_reason: "waiting for the supervised execution Thread Group to complete"
                    .to_string(),
                bound_event,
            });
        }

        let mut scheduled_objectives = Vec::new();
        if let (
            Some(objective_id),
            Some((stated_objective, completion_criteria, token_budget, model_selection)),
        ) = (created_objective_id.as_ref(), create_spec.as_ref())
        {
            let member_thread_ids = threads
                .iter()
                .filter(|thread| {
                    thread.supervision.supervisor_id.as_deref() == Some(objective_id.as_str())
                })
                .map(|thread| thread.id.clone())
                .collect::<Vec<_>>();
            if member_thread_ids.is_empty() {
                return Err(
                    "objective.mode=create has no corresponding initial durable Thread".into(),
                );
            }
            let initial_wait_condition = if let Some(group) = group_plans.iter().find(|plan| {
                plan.group.supervisor_id == *objective_id
                    && plan.group.supervisor_kind == crate::memory::ThreadSupervisorKind::Objective
            }) {
                ObjectiveWaitCondition::ThreadGroup {
                    group_id: group.group.id.clone(),
                }
            } else {
                return Err("The initial Thread for a new Objective must belong to the same supervised Thread Group".into());
            };
            let source_event_id = format!("objective_scheduled_{objective_id}");
            let created_event = Event::new(
                source_event_id.clone(),
                "Agent-Morphz".to_string(),
                TYPE_OBJECTIVE_CONTROL.to_string(),
                "objective/scheduled_created".to_string(),
                serde_json::json!({
                    "objective_id": objective_id,
                    "agent_id": session.agent_id,
                    "context_id": context_id,
                    "session_id": session_id,
                    "source_evaluation_id": attempt_id,
                    "source_thread_id": route.thread_id,
                    "stated_objective": stated_objective,
                    "completion_criteria": completion_criteria,
                    "token_budget": token_budget,
                    "initial_thread_ids": member_thread_ids,
                    "initial_wait_condition": initial_wait_condition
                })
                .as_object()
                .expect("objective scheduled event payload")
                .clone(),
            );
            scheduled_objectives.push(NewScheduledObjective {
                objective: NewObjective {
                    model_alias: model_selection.model.clone(),
                    reasoning_effort: model_selection.reasoning_effort.clone(),
                    id: objective_id.clone(),
                    agent_id: session.agent_id.clone(),
                    context_id: context_id.clone(),
                    coordinator_session_id: session_id.clone(),
                    delivery_session_id: session_id.clone(),
                    parent_objective_id: None,
                    source_event_id,
                    initiating_principal_id: current_thread.initiating_principal_id.clone(),
                    stated_objective: stated_objective.clone(),
                    token_budget: *token_budget,
                },
                initial_wait_condition,
                status_reason: format!("waiting for the first supervised executions to complete; completion criteria: {completion_criteria}"),
                created_event,
            });
        }

        let mut intents = Vec::with_capacity(args.operations.len());
        for (index, operation) in args.operations.into_iter().enumerate() {
            let (
                target_thread_id,
                intent,
                model_alias,
                reasoning_effort,
                not_before,
                delay_seconds,
                interval_seconds,
                after,
            ) = match operation {
                ScheduleOperation::Enqueue {
                    thread_id,
                    intent,
                    model,
                    reasoning_effort,
                    not_before,
                    delay_seconds,
                    after,
                } => (
                    thread_id.unwrap_or_else(|| route.thread_id.clone()),
                    intent,
                    model,
                    reasoning_effort,
                    not_before,
                    delay_seconds,
                    None,
                    after,
                ),
                ScheduleOperation::Spawn {
                    intent,
                    model,
                    reasoning_effort,
                    not_before,
                    delay_seconds,
                    every_seconds,
                    after,
                    ..
                } => (
                    prepared[index].clone(),
                    intent,
                    model,
                    reasoning_effort,
                    not_before,
                    delay_seconds,
                    every_seconds,
                    after,
                ),
                ScheduleOperation::Inspect { .. }
                | ScheduleOperation::Pause { .. }
                | ScheduleOperation::Resume { .. }
                | ScheduleOperation::Reschedule { .. }
                | ScheduleOperation::Promote { .. }
                | ScheduleOperation::Cancel { .. } => {
                    unreachable!("control operations returned before create transaction")
                }
            };
            validate_schedule_intent(&intent)?;
            if not_before.is_some() && delay_seconds.is_some() {
                return Err("Provide only one of not_before and delay_seconds".into());
            }
            let waits_for_future = not_before.is_some()
                || delay_seconds.is_some_and(|seconds| seconds > 0)
                || !after.is_empty();
            if target_thread_id == route.thread_id
                && current_thread.kind == ThreadKind::DialogueTurn
                && waits_for_future
            {
                return Err("A DialogueTurn Thread cannot suspend while waiting for a future time or dependency; use spawn to create an independent Execution Thread, then report the scheduling result to the current Session".into());
            }
            let not_before = schedule_due_at(not_before.as_deref(), delay_seconds)?;
            let mut dependencies = Vec::with_capacity(after.len());
            for dependency in after {
                let resolved = dependency
                    .strip_prefix('$')
                    .and_then(|name| local_refs.get(name))
                    .cloned()
                    .unwrap_or(dependency);
                if resolved == target_thread_id {
                    return Err("A Thread cannot depend on itself".into());
                }
                dependencies.push(resolved);
            }
            let digest = sha256_hex(
                format!("{attempt_id}\0{index}\0{target_thread_id}\0{intent}").as_bytes(),
            );
            if let Some(policy) = &self.evaluation_model_policy {
                let target = match threads.iter().find(|thread| thread.id == target_thread_id) {
                    Some(thread) => (thread.model_alias.clone(), thread.reasoning_effort.clone()),
                    None => self
                        .sessions
                        .get_thread(&target_thread_id)
                        .await?
                        .map(|thread| (thread.model_alias, thread.reasoning_effort))
                        .unwrap_or_default(),
                };
                policy.validate_task_reasoning(
                    model_alias
                        .as_deref()
                        .or(target.0.as_deref())
                        .or(session.model_alias.as_deref()),
                    reasoning_effort.as_deref().or(target.1.as_deref()),
                )?;
            }
            intents.push(NewSchedule {
                reasoning_effort,
                id: format!("schedule_{}", &digest[..24]),
                thread_id: target_thread_id,
                source_turn_id: route.root_turn_id.clone(),
                intent,
                model_alias: model_alias.map(|model| model.trim().to_string()),
                not_before,
                interval_seconds,
                dependency_thread_ids: dependencies,
            });
        }
        for intent in &intents {
            for dependency_id in &intent.dependency_thread_ids {
                let newly_created = threads.iter().any(|thread| thread.id == *dependency_id);
                if !newly_created && self.sessions.get_thread(dependency_id).await?.is_none() {
                    return Err(
                        format!("Dependency Thread '{dependency_id}' does not exist").into(),
                    );
                }
            }
        }
        let mut records = if let Some(kernel) = &self.kernel {
            match kernel
                .execute(crate::controllers::PlanController::spawn_supervised_group(
                    SpawnSupervisedGroupCommand {
                        objectives: scheduled_objectives.clone(),
                        objective_waits: objective_waits.clone(),
                        threads: threads.clone(),
                        schedules: intents.clone(),
                        groups: group_plans.clone(),
                    },
                    &route.trigger_event_id,
                    &route.root_turn_id,
                    "Agent-Morphz",
                ))
                .await?
            {
                KernelResult::SupervisedGroupSpawned { schedules } => schedules,
                _ => {
                    return Err(
                        "Scheduler Kernel returned an invalid schedule-transaction result".into(),
                    )
                }
            }
        } else {
            // Narrow unit fixtures may still construct ScheduleTxTool around a
            // SessionStore. Production Runtime never takes this bridge.
            self.sessions
                .commit_schedule_transaction(
                    &scheduled_objectives,
                    &objective_waits,
                    &threads,
                    &intents,
                    &group_plans,
                )
                .await?
        };
        for record in &mut records {
            let continues_current_thread = record.thread_id == route.thread_id
                && record.not_before.is_none()
                && record.interval_seconds.is_none()
                && record.dependency_thread_ids.is_empty();
            if continues_current_thread {
                if let Some(dispatched) = self
                    .sessions
                    .claim_schedule(&record.id, record.revision, None)
                    .await?
                {
                    *record = dispatched;
                }
            } else {
                self.scheduler.arm(record.clone()).await?;
            }
        }
        let mut client_receipts = local_refs
            .iter()
            .map(|(client_id, thread_id)| {
                let schedule_id = records
                    .iter()
                    .find(|record| record.thread_id == *thread_id)
                    .map(|record| record.id.clone());
                serde_json::json!({
                    "client_id": client_id,
                    "thread_id": thread_id,
                    "schedule_id": schedule_id,
                })
            })
            .collect::<Vec<_>>();
        client_receipts
            .sort_by(|left, right| left["client_id"].as_str().cmp(&right["client_id"].as_str()));
        Ok(crate::local_time::localized_runtime_json(serde_json::json!({
            "status": "committed",
            "operations": records,
            "client_receipts": client_receipts,
            "created_thread_ids": threads.iter().map(|thread| &thread.id).collect::<Vec<_>>(),
            "created_objective_ids": scheduled_objectives.iter().map(|objective| &objective.objective.id).collect::<Vec<_>>(),
            "thread_groups": group_plans.iter().map(|plan| serde_json::json!({
                "group_id": plan.group.id,
                "policy": plan.group.policy,
                "supervisor_kind": plan.group.supervisor_kind,
                "supervisor_id": plan.group.supervisor_id,
                "member_thread_ids": plan.members.iter().map(|member| &member.thread_id).collect::<Vec<_>>()
            })).collect::<Vec<_>>(),
            "guidance": if group_plans.is_empty() {
                "The scheduling plan was persisted atomically. A durable Thread's terminal state will wake its bound Objective; a disposable Thread does not guarantee recovery or delivery."
            } else {
                "The scheduling plan and Thread Group were persisted atomically. The Group emits one barrier when its all/any condition is reached; attached wakes the parent Thread and durable wakes its bound Objective."
            }
        }))
        .to_string())
    }
}

pub(in crate::tool) fn validate_schedule_intent(
    intent: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if intent.trim().is_empty() {
        return Err("schedule_tx intent must not be empty".into());
    }
    if intent.chars().count() > MAX_SCHEDULE_INTENT_CHARS {
        return Err(
            format!("schedule_tx intent exceeds {MAX_SCHEDULE_INTENT_CHARS} characters").into(),
        );
    }
    Ok(())
}

pub(in crate::tool) fn schedule_due_at(
    not_before: Option<&str>,
    delay_seconds: Option<u64>,
) -> Result<Option<chrono::DateTime<chrono::Utc>>, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(value) = not_before {
        return Ok(Some(
            chrono::DateTime::parse_from_rfc3339(value)
                .map_err(|error| format!("not_before is not a valid RFC 3339 timestamp: {error}"))?
                .with_timezone(&chrono::Utc),
        ));
    }
    Ok(delay_seconds.map(|seconds| {
        chrono::Utc::now() + chrono::Duration::seconds(i64::try_from(seconds).unwrap_or(i64::MAX))
    }))
}

pub(crate) fn scheduled_occurrence_root(intent_id: &str, revision: u64) -> String {
    let digest = sha256_hex(format!("{intent_id}\0{revision}").as_bytes());
    format!("scheduled_occurrence_{}", &digest[..24])
}
