use super::*;

#[derive(Debug, Default)]
pub(in crate::orchestrator::orchestrator) struct ToolExecutionOutcome {
    pub(in crate::orchestrator::orchestrator) context_tx_succeeded: bool,
    pub(in crate::orchestrator::orchestrator) outputs: Vec<Event>,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct ClaimedExecutionJob {
    pub(in crate::orchestrator::orchestrator) id: String,
    pub(in crate::orchestrator::orchestrator) revision: u64,
    pub(in crate::orchestrator::orchestrator) claim_token: String,
    pub(in crate::orchestrator::orchestrator) target_id: String,
    pub(in crate::orchestrator::orchestrator) record: ExecutionJobRecord,
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct ToolTaskMetadata {
    pub(in crate::orchestrator::orchestrator) output_id: String,
    pub(in crate::orchestrator::orchestrator) context_id: String,
    pub(in crate::orchestrator::orchestrator) session_id: String,
    pub(in crate::orchestrator::orchestrator) attempt_id: String,
    pub(in crate::orchestrator::orchestrator) tool_call_id: String,
    pub(in crate::orchestrator::orchestrator) tool_name: String,
    pub(in crate::orchestrator::orchestrator) target_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) action_group_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) activation_route: Option<ActivationRoute>,
    pub(in crate::orchestrator::orchestrator) execution_job: Option<ClaimedExecutionJob>,
    pub(in crate::orchestrator::orchestrator) wake_on_output: bool,
}

pub(in crate::orchestrator::orchestrator) struct SpawnedToolTask {
    pub(in crate::orchestrator::orchestrator) handle:
        tokio::task::JoinHandle<Result<SpawnedToolTaskResult, DynError>>,
    pub(in crate::orchestrator::orchestrator) metadata: ToolTaskMetadata,
}

pub(in crate::orchestrator::orchestrator) struct SpawnedToolTaskResult {
    pub(in crate::orchestrator::orchestrator) output: Event,
    pub(in crate::orchestrator::orchestrator) already_persisted: bool,
}

pub(in crate::orchestrator::orchestrator) enum PreparedPhysicalExecution {
    Claimed(Box<ClaimedPhysicalExecution>),
    Terminal(Event),
    Rejected(Event),
    DeferredHuman(String),
}

pub(in crate::orchestrator::orchestrator) struct ClaimedPhysicalExecution {
    pub(in crate::orchestrator::orchestrator) job: ClaimedExecutionJob,
    pub(in crate::orchestrator::orchestrator) context: crate::tool::ToolExecutionJobContext,
    pub(in crate::orchestrator::orchestrator) approval: Option<DurableApprovalGrant>,
    pub(in crate::orchestrator::orchestrator) arguments: String,
}

#[derive(Clone)]
pub struct DurableApprovalServices {
    pub(crate) broker: Arc<PermissionBroker>,
    pub(crate) approvals: Arc<dyn ApprovalStore>,
    pub(crate) execution_approvals: Arc<dyn ExecutionApprovalStore>,
    pub(crate) capability_leases: Arc<dyn CapabilityLeaseStore>,
    pub(crate) human_approval_hub: HumanApprovalHub,
    pub(crate) durable_human_decisions: bool,
    pub(crate) capability_leases_enabled: bool,
    pub(crate) capability_lease_ttl_secs: u64,
}

impl DurableApprovalServices {
    // Keep the independently scoped authority stores explicit at construction.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        broker: Arc<PermissionBroker>,
        approvals: Arc<dyn ApprovalStore>,
        execution_approvals: Arc<dyn ExecutionApprovalStore>,
        capability_leases: Arc<dyn CapabilityLeaseStore>,
        human_approval_hub: HumanApprovalHub,
        durable_human_decisions: bool,
        capability_leases_enabled: bool,
        capability_lease_ttl_secs: u64,
    ) -> Self {
        Self {
            broker,
            approvals,
            execution_approvals,
            capability_leases,
            human_approval_hub,
            durable_human_decisions,
            capability_leases_enabled,
            capability_lease_ttl_secs,
        }
    }
}

pub(crate) async fn covering_capability_lease_grant(
    services: &DurableApprovalServices,
    requirement: &crate::permission::ApprovalRequirement,
    principal_id: &str,
    thread: &ThreadRecord,
    objective_scope_id: Option<&str>,
    target: &crate::memory::ExecutionTargetRecord,
) -> Result<Option<DurableApprovalGrant>, DynError> {
    if !services.capability_leases_enabled
        || services.capability_lease_ttl_secs == 0
        || thread.lifecycle != ThreadLifecycle::Open
        || requirement.requested_scope == crate::approval::ApprovalScope::Once
    {
        return Ok(None);
    }
    let permission_policy_digest = services.broker.policy_digest();
    let lease_policy_digest =
        capability_lease_policy_digest(&permission_policy_digest, &target.policy_digest);
    let legacy_capability = requirement.action.lease_capability();
    let required_capabilities = reusable_capabilities(&requirement.action, &requirement.requested);
    let now = Utc::now();
    let mut causal_scopes = vec![
        (CapabilityLeaseScope::Thread, thread.id.clone()),
        (CapabilityLeaseScope::Session, thread.session_id.clone()),
        (CapabilityLeaseScope::Principal, thread.agent_id.clone()),
    ];
    if let Some(objective_id) = objective_scope_id {
        causal_scopes.push((CapabilityLeaseScope::Objective, objective_id.to_string()));
    }
    let mut leases = Vec::new();
    for (scope, scope_id) in causal_scopes {
        leases.extend(
            services
                .capability_leases
                .list_capability_leases(CapabilityLeaseFilter {
                    principal_id: Some(principal_id.to_string()),
                    scope: Some(scope),
                    scope_id: Some(scope_id),
                    target_id: Some(target.id.clone()),
                    active_at: Some(now),
                    // Authorization correctness must not depend on a recent
                    // row window inside this exact indexed causal scope.
                    limit: None,
                    ..CapabilityLeaseFilter::default()
                })
                .await?,
        );
    }
    Ok(leases.into_iter().find_map(|lease| {
        // Only a newly approved interaction lease covers different operations.
        // Historic exact-action grants, including observe, remain exact.
        let app_control = match lease.scope {
            CapabilityLeaseScope::Thread => {
                lease.session_id == thread.session_id
                    && lease.thread_id == thread.id
                    && lease.scope_id == thread.id
            }
            CapabilityLeaseScope::Principal => lease.scope_id == thread.agent_id,
            _ => false,
        }
            && lease.agent_id == thread.agent_id
            && requirement.requested.is_empty()
            && requirement
                .action
                .navigation_app()
                .is_some_and(|(instance, _)| {
                    lease
                        .capabilities
                        .iter()
                        .any(|c| c.strip_prefix("computer_use:app_interaction:") == Some(instance))
                });
        if lease.principal_id != principal_id
            || lease.agent_id != thread.agent_id
            || lease.policy_digest != lease_policy_digest
            || !(app_control
                || reusable_capabilities_cover(&lease.capabilities, &required_capabilities)
                || lease
                    .capabilities
                    .iter()
                    .any(|candidate| candidate == &legacy_capability))
            || match lease.scope {
                CapabilityLeaseScope::Thread => lease.scope_id != thread.id,
                CapabilityLeaseScope::Objective => {
                    objective_scope_id != Some(lease.scope_id.as_str())
                }
                CapabilityLeaseScope::Session => lease.scope_id != thread.session_id,
                CapabilityLeaseScope::Principal => lease.scope_id != thread.agent_id,
            }
        {
            return None;
        }
        let granted =
            serde_json::from_value::<crate::approval::CapabilityDelta>(lease.requested.clone())
                .ok()?;
        if !requirement
            .requested
            .is_subset_of_for_target(&granted, target)
        {
            return None;
        }
        Some(DurableApprovalGrant {
            approval_id: lease
                .issued_by_approval_id
                .clone()
                .unwrap_or_else(|| lease.id.clone()),
            grant_id: format!("capability-lease:{}", lease.id),
            policy_digest: permission_policy_digest.clone(),
            action: requirement.action.clone(),
            requested: granted,
        })
    }))
}

/// Resolve the durable Objective which supervises a Thread, following only
/// persisted parent links. Attached child Threads therefore share an
/// Objective lease without relying on process-local Evaluation state.
pub(crate) async fn active_objective_scope_id(
    store: Option<&dyn crate::memory::RuntimeStore>,
    thread: &ThreadRecord,
) -> Result<Option<String>, DynError> {
    let Some(store) = store else {
        return Ok(None);
    };
    let mut current = thread.clone();
    let mut visited = HashSet::new();
    loop {
        if !visited.insert(current.id.clone()) {
            return Err(format!(
                "Thread supervision cycle detected while resolving approval scope from '{}'",
                thread.id
            )
            .into());
        }
        if current.supervision.supervisor_kind == ThreadSupervisorKind::Objective {
            let objective_id = current
                .supervision
                .supervisor_id
                .as_deref()
                .ok_or("Objective-supervised Thread is missing supervisor_id")?;
            let Some(objective) = store.get_objective(objective_id).await? else {
                return Err(format!(
                    "Thread '{}' references nonexistent supervising Objective '{}'",
                    current.id, objective_id
                )
                .into());
            };
            return Ok((!objective.status.is_terminal()).then_some(objective.id));
        }
        let Some(parent_thread_id) = current.supervision.parent_thread_id.clone() else {
            return Ok(None);
        };
        current = store.get_thread(&parent_thread_id).await?.ok_or_else(|| {
            format!(
                "Thread '{}' references nonexistent parent Thread '{}'",
                current.id, parent_thread_id
            )
        })?;
    }
}

/// The authority and route of the physical execution being approved.
pub(crate) struct CapabilityLeaseOfferScope<'a> {
    pub initiating_principal_id: Option<&'a str>,
    pub allow_lease: bool,
    pub agent_id: &'a str,
    pub thread: &'a ThreadRecord,
    pub objective_scope_id: Option<&'a str>,
    pub target_id: &'a str,
    pub target_policy_digest: &'a str,
}

pub(crate) fn build_capability_lease_offer(
    services: &DurableApprovalServices,
    requirement: &crate::permission::ApprovalRequirement,
    scope: CapabilityLeaseOfferScope<'_>,
) -> Option<CapabilityLeaseOffer> {
    let CapabilityLeaseOfferScope {
        initiating_principal_id,
        allow_lease,
        agent_id,
        thread,
        objective_scope_id,
        target_id,
        target_policy_digest,
    } = scope;
    let lease_policy_digest =
        capability_lease_policy_digest(&services.broker.policy_digest(), target_policy_digest);
    initiating_principal_id
        .filter(|_| {
            allow_lease
                && services.capability_leases_enabled
                && services.capability_lease_ttl_secs > 0
                && thread.lifecycle == ThreadLifecycle::Open
                && requirement.requested_scope.lease_scope().is_some()
        })
        .map(|principal_id| {
            let scope = requirement
                .action
                .bounded_scope(requirement.requested_scope)
                .lease_scope()
                .expect("lease scope was filtered above");
            let scope_id = match scope {
                CapabilityLeaseScope::Thread => thread.id.clone(),
                CapabilityLeaseScope::Objective => objective_scope_id
                    .map(str::to_string)
                    .unwrap_or_else(|| thread.id.clone()),
                CapabilityLeaseScope::Session => thread.session_id.clone(),
                CapabilityLeaseScope::Principal => agent_id.to_string(),
            };
            CapabilityLeaseOffer {
                principal_id: principal_id.to_string(),
                agent_id: agent_id.to_string(),
                session_id: thread.session_id.clone(),
                thread_id: thread.id.clone(),
                scope,
                scope_id,
                objective_id: objective_scope_id.map(str::to_string),
                target_id: target_id.to_string(),
                capability: requirement.action.lease_capability(),
                capabilities: requirement
                    .action
                    .offered_capabilities(&requirement.requested),
                requested: requirement.requested.clone(),
                policy_digest: lease_policy_digest,
                duration_secs: services.capability_lease_ttl_secs,
            }
        })
}

pub(crate) fn approval_resolution_from_decision(
    decision: ApprovalDecision,
    lease_offer: Option<&CapabilityLeaseOffer>,
) -> Result<ApprovalResolution, DynError> {
    match decision {
        ApprovalDecision::AllowOnce {
            rationale,
            risk_tags,
        } => Ok(ApprovalResolution::Allow {
            rationale,
            risk_tags: without_capability_lease_authority(risk_tags),
        }),
        ApprovalDecision::AllowLease {
            rationale,
            mut risk_tags,
        } => {
            let offer = lease_offer
                .ok_or("Approval provider approved a Capability Lease without a lease_offer")?;
            if !capability_lease_was_approved(&risk_tags) {
                risk_tags.push(CAPABILITY_LEASE_APPROVED_RISK_TAG.to_string());
            }
            risk_tags = bind_capability_lease_duration(risk_tags, offer.duration_secs);
            Ok(ApprovalResolution::Allow {
                rationale,
                risk_tags,
            })
        }
        ApprovalDecision::Deny {
            rationale,
            risk_tags,
        } => Ok(ApprovalResolution::Deny {
            rationale,
            risk_tags,
        }),
        ApprovalDecision::AskHuman { rationale, .. } => Err(format!(
            "Human approval provider returned ask_human instead of a decision: {rationale}"
        )
        .into()),
    }
}

pub(crate) async fn ensure_approved_capability_lease(
    services: &DurableApprovalServices,
    approval: &ApprovalRecord,
    lease_offer: Option<&CapabilityLeaseOffer>,
    objective_scope_id: Option<&str>,
) -> Result<(), DynError> {
    let lease_expiry = if approval.status == ApprovalStatus::Allowed
        && capability_lease_was_approved(&approval.risk_tags)
    {
        capability_lease_expires_at(approval)?.filter(|expiry| *expiry > Utc::now())
    } else {
        None
    };
    if let Some(expires_at) = lease_expiry {
        let offer = lease_offer.ok_or(
            "Allowed Approval is marked as a Capability Lease, but the current request lacks a lease_offer",
        )?;
        let scope = capability_lease_scope(&approval.risk_tags, offer.scope);
        let scope_id = match scope {
            CapabilityLeaseScope::Thread => offer.thread_id.clone(),
            CapabilityLeaseScope::Objective => objective_scope_id
                .map(str::to_string)
                .ok_or("Objective-scoped Capability Lease has no supervising Objective")?,
            CapabilityLeaseScope::Session => offer.session_id.clone(),
            CapabilityLeaseScope::Principal => offer.agent_id.clone(),
        };
        let lease = NewCapabilityLease {
            id: stable_capability_lease_id(&approval.id),
            principal_id: offer.principal_id.clone(),
            agent_id: offer.agent_id.clone(),
            scope,
            session_id: offer.session_id.clone(),
            thread_id: offer.thread_id.clone(),
            scope_id,
            target_id: offer.target_id.clone(),
            capabilities: if offer.offers_app_interaction()
                && (!matches!(
                    scope,
                    CapabilityLeaseScope::Thread | CapabilityLeaseScope::Principal
                ) || !approval
                    .risk_tags
                    .iter()
                    .any(|t| t == crate::approval::APP_INTERACTION_TAG))
            {
                // A legacy client (or a pre-upgrade durable decision) agreed
                // only to the requested operation. Never widen it on replay.
                vec![offer.capability.clone()]
            } else {
                offer.effective_capabilities()
            },
            requested: serde_json::to_value(&offer.requested)?,
            policy_digest: offer.policy_digest.clone(),
            issued_by_approval_id: Some(approval.id.clone()),
            expires_at,
        };
        match services
            .capability_leases
            .ensure_capability_lease(lease)
            .await?
        {
            CapabilityLeaseMutation::Created(_) | CapabilityLeaseMutation::Existing(_) => {}
            CapabilityLeaseMutation::Conflict { current } => {
                return Err(format!(
                    "Capability Lease '{}' has an idempotency-content conflict at revision {}",
                    current.id, current.revision
                )
                .into());
            }
            CapabilityLeaseMutation::Updated(_) => {
                return Err("ensure_capability_lease unexpectedly returned Updated".into());
            }
            CapabilityLeaseMutation::NotFound => {
                return Err("ensure_capability_lease unexpectedly returned NotFound".into());
            }
        }
    }
    Ok(())
}

/// Recovery restores only occurrence metadata for the same durable tool call.
/// Authority and routing still have to match the immutable Store record.
pub(crate) async fn restore_approval_request_event(
    store: &dyn EventStore,
    mut request_event: Event,
) -> Result<Event, DynError> {
    if let Some(persisted) = store
        .query(QueryFilter {
            event_id: Some(request_event.id.clone()),
            ..Default::default()
        })
        .await?
        .into_iter()
        .next()
    {
        request_event.timestamp = persisted.timestamp;
        request_event.sequence = persisted.sequence;
        match persisted
            .payload
            .get("status")
            .and_then(serde_json::Value::as_str)
        {
            None => {
                request_event.payload.remove("status");
            }
            Some(status @ ("pending_auto" | "pending_human")) => {
                request_event
                    .payload
                    .insert("status".to_string(), json!(status));
            }
            Some(_) => {}
        }
        if request_event != persisted {
            return Err(format!(
                "Approval request Event '{}' conflicts with its durable authority or route",
                request_event.id
            )
            .into());
        }
    }
    Ok(request_event)
}

pub(crate) struct ApprovalRequestEventMeta<'a> {
    pub job_id: &'a str,
    pub activation_id: &'a str,
    pub thread_id: &'a str,
    pub context_id: &'a str,
    pub session_id: &'a str,
    pub tool_call_id: &'a str,
    pub tool_name: &'a str,
    pub target_id: &'a str,
    pub request: &'a serde_json::Value,
    pub attempt_id: &'a str,
    pub root_turn_id: &'a str,
    pub trigger_event_id: &'a str,
    pub trigger_sequence: u64,
    pub initiating_principal_id: Option<&'a str>,
}

pub(crate) fn build_approval_request_event(
    meta: ApprovalRequestEventMeta<'_>,
    approval: &NewApprovalRequest,
) -> Event {
    let approval_scope =
        serde_json::from_value::<crate::approval::ApprovalAction>(approval.action.clone())
            .map(|a| a.scope_for_request(meta.request))
            .unwrap_or(crate::approval::ApprovalScope::Once);
    let mut payload = serde_json::Map::from_iter([
        ("approval_id".to_string(), json!(approval.id)),
        (
            "status".to_string(),
            json!(approval.pending_status.as_str()),
        ),
        ("job_id".to_string(), json!(meta.job_id)),
        ("request_digest".to_string(), json!(approval.request_digest)),
        ("policy_digest".to_string(), json!(approval.policy_digest)),
        ("activation_id".to_string(), json!(meta.activation_id)),
        ("thread_id".to_string(), json!(meta.thread_id)),
        ("context_id".to_string(), json!(meta.context_id)),
        ("session_id".to_string(), json!(meta.session_id)),
        ("attempt_id".to_string(), json!(meta.attempt_id)),
        ("tool_call_id".to_string(), json!(meta.tool_call_id)),
        ("tool_name".to_string(), json!(meta.tool_name)),
        ("target_id".to_string(), json!(meta.target_id)),
        ("action".to_string(), approval.action.clone()),
        ("requested".to_string(), approval.requested.clone()),
        ("approval_scope".to_string(), json!(approval_scope)),
        ("justification".to_string(), json!(approval.justification)),
        ("root_turn_id".to_string(), json!(meta.root_turn_id)),
        ("trigger_event_id".to_string(), json!(meta.trigger_event_id)),
        ("trigger_sequence".to_string(), json!(meta.trigger_sequence)),
        ("text".to_string(), json!(approval.justification)),
    ]);
    if let Some(principal_id) = meta.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    stamp_execution_route_facts(&mut payload, meta.target_id, meta.request, None);
    Event::new(
        format!("approval_requested_{}", approval.id),
        "System-ApprovalAuthority".to_string(),
        "approval_requested".to_string(),
        "runtime/approval_requested".to_string(),
        payload,
    )
}

pub(in crate::orchestrator::orchestrator) fn approval_request_event(
    job: &NewExecutionJob,
    approval: &NewApprovalRequest,
    attempt_id: &str,
    route: &ActivationRoute,
) -> Event {
    build_approval_request_event(
        ApprovalRequestEventMeta {
            job_id: &job.id,
            activation_id: &job.activation_id,
            thread_id: &job.thread_id,
            context_id: &job.context_id,
            session_id: &job.session_id,
            tool_call_id: &job.tool_call_id,
            tool_name: &job.tool_name,
            target_id: &job.target_id,
            request: &job.request,
            attempt_id,
            root_turn_id: &route.root_turn_id,
            trigger_event_id: &route.trigger_event_id,
            trigger_sequence: route.trigger_sequence,
            initiating_principal_id: route.initiating_principal_id.as_deref(),
        },
        approval,
    )
}

pub(in crate::orchestrator::orchestrator) fn approval_denied_tool_output(
    output_id: &str,
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    call: &crate::llm::ToolCallRepr,
    route: &ActivationRoute,
    approval: &ApprovalRecord,
) -> Event {
    let reason = approval
        .rationale
        .as_deref()
        .or(approval.cancel_reason.as_deref())
        .unwrap_or("No reason was provided");
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("tool_call_id".to_string(), json!(call.id)),
        ("caused_by".to_string(), json!(call.id)),
        ("tool_name".to_string(), json!(call.func_name)),
        ("tool_status".to_string(), json!("rejected")),
        ("executed".to_string(), json!(false)),
        ("wake_policy".to_string(), json!("immediate")),
        ("approval_id".to_string(), json!(approval.id)),
        (
            "approval_status".to_string(),
            json!(approval.status.as_str()),
        ),
        ("thread_id".to_string(), json!(route.thread_id)),
        ("activation_id".to_string(), json!(route.activation_id)),
        ("root_turn_id".to_string(), json!(route.root_turn_id)),
        (
            "text".to_string(),
            json!(format!(
                "Tool execution rejected: approval did not authorize this operation: {reason}"
            )),
        ),
    ]);
    if let Some(principal_id) = &route.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    stamp_response_annotation_route(&mut payload, route);
    Event::new(
        output_id.to_string(),
        "System-ApprovalAuthority".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    )
}

#[allow(clippy::too_many_arguments)]
pub(in crate::orchestrator::orchestrator) fn physical_execution_preflight_rejected_tool_output(
    output_id: &str,
    context_id: &str,
    session_id: &str,
    attempt_id: &str,
    call: &crate::llm::ToolCallRepr,
    route: &ActivationRoute,
    action_group_id: Option<&str>,
    error: &(dyn std::error::Error + Send + Sync + 'static),
) -> Event {
    let execution_target_required = error
        .downcast_ref::<crate::execution_target::ExecutionTargetRequired>()
        .is_some();
    let error = error.to_string();
    let protected_path = error.contains("protected_paths");
    let rejection_code = if execution_target_required {
        "EXECUTION_TARGET_REQUIRED"
    } else if protected_path {
        "PROTECTED_PATH"
    } else {
        "EXECUTION_PREFLIGHT_REJECTED"
    };
    let guidance = if execution_target_required {
        "Connect a computer with morphz-edge, select it as this Session's Execution Target, and then retry the physical action. Do not repeatedly call the unchanged tool while no Target is available."
    } else if protected_path {
        "This path is protected by Runtime protected_paths and repeated require_escalated requests cannot override it. Use an approach that does not read the protected path, or tell the user that the Runtime permission configuration must change."
    } else {
        "Correct the tool arguments or permission request based on the preflight error; do not repeat the unchanged call."
    };
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), json!(context_id)),
        ("session_id".to_string(), json!(session_id)),
        ("attempt_id".to_string(), json!(attempt_id)),
        ("tool_call_id".to_string(), json!(call.id)),
        ("caused_by".to_string(), json!(call.id)),
        ("tool_name".to_string(), json!(call.func_name)),
        ("tool_status".to_string(), json!("rejected")),
        ("executed".to_string(), json!(false)),
        ("wake_policy".to_string(), json!("immediate")),
        ("output_empty".to_string(), json!(false)),
        ("rejection_code".to_string(), json!(rejection_code)),
        (
            "preflight_stage".to_string(),
            json!(if execution_target_required {
                "execution_target"
            } else {
                "approval_requirement"
            }),
        ),
        ("retryable_unchanged".to_string(), json!(false)),
        ("error".to_string(), json!(error)),
        ("guidance".to_string(), json!(guidance)),
        ("thread_id".to_string(), json!(route.thread_id)),
        ("activation_id".to_string(), json!(route.activation_id)),
        ("root_turn_id".to_string(), json!(route.root_turn_id)),
        (
            "trigger_event_id".to_string(),
            json!(route.trigger_event_id),
        ),
        (
            "trigger_sequence".to_string(),
            json!(route.trigger_sequence),
        ),
        (
            "text".to_string(),
            json!(format!(
                "Tool execution rejected: tool '{}' did not start because Runtime permission preflight failed ({}): {}\nGuidance: {}",
                call.func_name, rejection_code, error, guidance
            )),
        ),
    ]);
    if let Some(principal_id) = &route.initiating_principal_id {
        payload.insert("principal_id".to_string(), json!(principal_id));
    }
    stamp_response_annotation_route(&mut payload, route);
    if let Some(version) = route.context_snapshot_version {
        payload.insert("context_snapshot_version".to_string(), json!(version));
    }
    if let Some(group_id) = action_group_id {
        payload.insert("action_group_id".to_string(), json!(group_id));
    }
    Event::new(
        output_id.to_string(),
        "Runtime-ExecutionPreflight".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    )
}

pub(crate) fn execution_approval_records(
    mutation: ExecutionApprovalMutation,
    operation: &str,
) -> Result<(ExecutionJobRecord, ApprovalRecord, bool), DynError> {
    match mutation {
        ExecutionApprovalMutation::Created { job, approval } => Ok((job, approval, true)),
        ExecutionApprovalMutation::Updated { job, approval } => Ok((job, approval, false)),
        ExecutionApprovalMutation::Existing { job, approval } => Ok((job, approval, false)),
        ExecutionApprovalMutation::Conflict {
            job,
            approval,
            reason,
        }
        | ExecutionApprovalMutation::Rejected {
            job,
            approval,
            reason,
        } => Err(format!(
            "Execution/Approval was rejected during {operation}: {reason} (job={:?}, approval={:?})",
            job.as_ref()
                .map(|record| (&record.id, record.revision, record.status)),
            approval
                .as_ref()
                .map(|record| (&record.id, record.revision, record.status))
        )
        .into()),
        ExecutionApprovalMutation::NotFound => {
            Err(format!("Execution/Approval does not exist during {operation}").into())
        }
    }
}

pub(crate) fn approval_record_from_mutation(
    mutation: ApprovalMutation,
    operation: &str,
) -> Result<(ApprovalRecord, bool), DynError> {
    match mutation {
        ApprovalMutation::Created(record) | ApprovalMutation::Updated(record) => Ok((record, true)),
        ApprovalMutation::Existing(record) => Ok((record, false)),
        ApprovalMutation::Conflict { current, reason }
        | ApprovalMutation::Rejected { current, reason } => Err(format!(
            "Approval '{}' was rejected during {operation} (r{} / {}): {reason}",
            current.id,
            current.revision,
            current.status.as_str()
        )
        .into()),
        ApprovalMutation::NotFound => {
            Err(format!("Approval does not exist during {operation}").into())
        }
    }
}

pub(crate) fn applied_execution_job(
    receipt: JobReceipt,
    operation: &str,
) -> Result<ExecutionJobRecord, DynError> {
    match receipt {
        JobReceipt::Applied { job, .. } | JobReceipt::Existing { job, .. } => Ok(job),
        JobReceipt::Conflict { current, .. } => Err(format!(
            "Execution Job '{}' encountered a revision conflict during {operation} (current r{} / {})",
            current.id,
            current.revision,
            current.status.as_str()
        )
        .into()),
        JobReceipt::Rejected {
            current, reason, ..
        } => Err(format!(
            "Execution Job '{}' was rejected during {operation} ({}): {reason}",
            current.id,
            current.status.as_str()
        )
        .into()),
        JobReceipt::NotFound { .. } => {
            Err(format!("Execution Job does not exist during {operation}").into())
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn execution_job_outcome(event: &Event) -> JobOutcome {
    let tool_status = event
        .payload
        .get("tool_status")
        .and_then(|value| value.as_str())
        .unwrap_or("error");
    let exit_code = event
        .payload
        .get("exit_code")
        .and_then(|value| value.as_i64())
        .and_then(|value| i32::try_from(value).ok());
    if tool_status == "success" {
        JobOutcome::Succeeded {
            result_event_id: Some(event.id.clone()),
            result_refs: Vec::new(),
            exit_code,
        }
    } else {
        JobOutcome::Failed {
            result_event_id: Some(event.id.clone()),
            result_refs: Vec::new(),
            error: event
                .payload
                .get("text")
                .and_then(|value| value.as_str())
                .unwrap_or("Tool execution failed without an error message")
                .to_string(),
            exit_code,
        }
    }
}

pub(in crate::orchestrator::orchestrator) async fn finish_claimed_physical_job(
    manager: &ExecutionJobManager<dyn ExecutionJobStore>,
    claimed: &ClaimedExecutionJob,
    output: &mut Event,
    standalone_signal: bool,
) -> Result<(), DynError> {
    for _ in 0..8 {
        let current = manager
            .store()
            .get_execution_job(&claimed.id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Execution Job '{}' disappeared before terminal commit",
                    claimed.id
                )
            })?;
        if current.status.is_terminal() {
            if current.result_event_id.as_deref() == Some(output.id.as_str()) {
                return Ok(());
            }
            return Err(format!(
                "Execution Job '{}' already ended with a different result '{}'",
                current.id,
                current.result_event_id.as_deref().unwrap_or("<none>")
            )
            .into());
        }

        let mut candidate = output.clone();
        let outcome = if current.cancel_requested_at.is_some() {
            let reason = current.cancel_reason.clone().unwrap_or_else(|| {
                "Runtime requested cancellation of this physical Action".to_string()
            });
            let prior = candidate
                .payload
                .get("text")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string();
            candidate
                .payload
                .insert("tool_status".to_string(), json!("cancelled"));
            for key in ["process_status", "task_status", "execution"] {
                if candidate.payload.contains_key(key) {
                    candidate
                        .payload
                        .insert(key.to_string(), json!("cancelled"));
                }
            }
            candidate.payload.insert(
                "text".to_string(),
                json!(format!(
                    "Physical Action cancelled: {reason}\n--- Observed output ---\n{prior}"
                )),
            );
            let exit_code = candidate
                .payload
                .get("exit_code")
                .and_then(|value| value.as_i64())
                .and_then(|value| i32::try_from(value).ok());
            JobOutcome::Cancelled {
                result_event_id: Some(candidate.id.clone()),
                result_refs: Vec::new(),
                reason: Some(reason),
                exit_code,
            }
        } else {
            execution_job_outcome(&candidate)
        };
        match manager
            .finish_with_event(
                &current.id,
                current.revision,
                Some(&claimed.claim_token),
                outcome,
                &candidate,
                standalone_signal,
            )
            .await?
        {
            JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                *output = candidate;
                return Ok(());
            }
            JobReceipt::Conflict { .. } => continue,
            JobReceipt::Rejected { current, .. }
                if !current.status.is_terminal() && current.cancel_requested_at.is_some() =>
            {
                continue;
            }
            JobReceipt::Rejected {
                current, reason, ..
            } => {
                return Err(format!(
                    "Execution Job '{}' terminal commit was rejected ({}): {reason}",
                    current.id,
                    current.status.as_str()
                )
                .into());
            }
            JobReceipt::NotFound { .. } => {
                return Err(format!(
                    "Execution Job '{}' does not exist during terminal commit",
                    claimed.id
                )
                .into());
            }
        }
    }
    Err(format!(
        "Execution Job '{}' remained in revision contention during terminal commit",
        claimed.id
    )
    .into())
}

pub(in crate::orchestrator::orchestrator) async fn finish_claimed_physical_job_with_outcome(
    manager: &ExecutionJobManager<dyn ExecutionJobStore>,
    claimed: &ClaimedExecutionJob,
    outcome: JobOutcome,
    output: &Event,
    standalone_signal: bool,
) -> Result<(), DynError> {
    for _ in 0..8 {
        let current = manager
            .store()
            .get_execution_job(&claimed.id)
            .await?
            .ok_or_else(|| {
                format!(
                    "Execution Job '{}' disappeared before terminal-state recovery",
                    claimed.id
                )
            })?;
        if current.status.is_terminal() {
            if current.result_event_id.as_deref() == Some(output.id.as_str()) {
                return Ok(());
            }
            return Err(format!(
                "Execution Job '{}' already ended with a different result '{}'",
                current.id,
                current.result_event_id.as_deref().unwrap_or("<none>")
            )
            .into());
        }
        match manager
            .finish_with_event(
                &current.id,
                current.revision,
                Some(&claimed.claim_token),
                outcome.clone(),
                output,
                standalone_signal,
            )
            .await?
        {
            JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => return Ok(()),
            JobReceipt::Conflict { .. } => continue,
            JobReceipt::Rejected {
                current, reason, ..
            } => {
                return Err(format!(
                    "Execution Job '{}' terminal-state recovery was rejected ({}): {reason}",
                    current.id,
                    current.status.as_str()
                )
                .into());
            }
            JobReceipt::NotFound { .. } => {
                return Err(format!(
                    "Execution Job '{}' does not exist during terminal-state recovery",
                    claimed.id
                )
                .into());
            }
        }
    }
    Err(format!(
        "Execution Job '{}' remained in revision contention during terminal-state recovery",
        claimed.id
    )
    .into())
}
