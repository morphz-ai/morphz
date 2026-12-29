use super::*;
use crate::approval::{
    ApprovalAction, ApprovalScope, CapabilityDelta, DenyAllApprovalProvider, HumanApprovalHub,
};
use crate::llm::ToolCallRepr;
use crate::memory::{
    ApprovalFilter, ApprovalStatus, ApprovalStore, CapabilityLeaseStore, ExecutionApprovalStore,
    ExecutionJobMutation, ExecutionJobStatus, ExecutionJobStore, ExecutionRetrySafety,
    ExecutionTargetStore, NewApprovalRequest, NewCapabilityLease, NewExecutionJob,
};
use crate::permission::{PermissionBroker, PermissionConfig, PermissionProfile};
use crate::tool::Tool;
use async_trait::async_trait;

struct StubReadFileTool {
    root: std::path::PathBuf,
}

#[async_trait]
impl Tool for StubReadFileTool {
    fn name(&self) -> &str {
        "read_file"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "read_file".to_string(),
            description: "Test read_file tool".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" }
                },
                "required": ["path"]
            }),
        }
    }

    fn retry_safety_for_arguments(&self, _args: &str) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn approval_requirement(
        &self,
        _arguments: &str,
    ) -> Result<
        Option<crate::permission::ApprovalRequirement>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        Ok(Some(crate::permission::ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "read_file".to_string(),
                operation: "read_file".to_string(),
                target: Some(self.root.join("sibling.txt")),
            },
            requested: CapabilityDelta {
                read_roots: vec![self.root.join("sibling.txt")],
                write_roots: Vec::new(),
                network: false,
                secret_env: Vec::new(),
            },
            justification: format!(
                "tool read_file requires read access to '{}'",
                self.root.join("sibling.txt").display()
            ),
            requested_scope: ApprovalScope::Session,
        }))
    }

    async fn execute(
        &self,
        _arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        Ok("ok".to_string())
    }
}

#[tokio::test]
async fn local_replay_cancels_superseded_waiting_approval_and_claims_under_covering_lease() {
    let (dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let target_file = dir.path().join("sibling.txt");
    std::fs::write(&target_file, "hello").unwrap();

    let principal_id = "principal_owner_replay";
    store
        .ensure_principal(crate::memory::NewPrincipal {
            id: principal_id.to_string(),
            provider_id: "local".to_string(),
            assurance: "local".to_string(),
            display_name: Some("Owner".to_string()),
        })
        .await
        .unwrap();

    let broker = Arc::new(PermissionBroker::new(
        Arc::new(PermissionProfile::from_config(&PermissionConfig::default()).unwrap()),
        Arc::new(DenyAllApprovalProvider::new("test deny")),
    ));
    let services = DurableApprovalServices::new(
        broker.clone(),
        store.clone() as Arc<dyn ApprovalStore>,
        store.clone() as Arc<dyn ExecutionApprovalStore>,
        store.clone() as Arc<dyn CapabilityLeaseStore>,
        HumanApprovalHub::default(),
        true,
        true,
        3600,
    );

    let tool: Arc<dyn Tool> = Arc::new(StubReadFileTool {
        root: dir.path().to_path_buf(),
    });
    let call_id = "call_sibling_2";
    let args = json!({ "path": target_file.display().to_string() }).to_string();
    let call = ToolCallRepr {
        id: call_id.to_string(),
        r#type: "function".to_string(),
        func_name: "read_file".to_string(),
        arguments: args.clone(),
    };
    let target = store
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            owner_principal_id: None,
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::InProcessLocal,
            name: "Default local execution environment".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: None,
            workspace_root: Some(dir.path().display().to_string()),
            capabilities: vec!["read_file".to_string()],
            metadata: json!({}),
            policy_digest: broker.policy_digest(),
            last_seen_at: Some(Utc::now()),
        })
        .await
        .unwrap();
    let mut request: serde_json::Value =
        serde_json::from_value(json!({ "path": target_file.display().to_string() })).unwrap();
    crate::execution_target::attach_route_snapshot(
        &mut request,
        &crate::execution_target::ExecutionRouteSnapshot::freeze(&target),
    )
    .unwrap();
    attach_execution_join_route(&mut request, None, false).unwrap();
    let job_id = crate::execution::deterministic_job_id(&activation.id, call_id).unwrap();
    let action = serde_json::to_value(ApprovalAction::ToolOperation {
        tool: "read_file".to_string(),
        operation: "read_file".to_string(),
        target: Some(target_file.clone()),
    })
    .unwrap();
    let requested = serde_json::to_value(CapabilityDelta {
        read_roots: vec![target_file.clone()],
        write_roots: Vec::new(),
        network: false,
        secret_env: Vec::new(),
    })
    .unwrap();
    let identity =
        stable_approval_identity(&job_id, &action, &requested, &broker.policy_digest()).unwrap();

    // Seed a local ExecutionJob already parked in WaitingApproval with a pending human approval.
    let new_job = NewExecutionJob {
        id: job_id.clone(),
        activation_id: activation.id.clone(),
        thread_id: thread.id.clone(),
        agent_id: thread.agent_id.clone(),
        context_id: thread.context_id.clone(),
        session_id: thread.session_id.clone(),
        initiating_principal_id: Some(principal_id.to_string()),
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
        tool_call_id: call_id.to_string(),
        tool_name: "read_file".to_string(),
        request,
        retry_safety: ExecutionRetrySafety::Idempotent,
        requires_approval: true,
    };
    let new_approval = NewApprovalRequest {
        id: identity.approval_id.clone(),
        job_id: job_id.clone(),
        request_digest: identity.request_digest,
        policy_digest: identity.policy_digest,
        action,
        requested,
        justification: format!(
            "tool read_file requires read access to '{}'",
            target_file.display()
        ),
        pending_status: ApprovalStatus::PendingHuman,
    };
    let req_event = Event::new(
        format!("approval_req_{}", identity.approval_id),
        thread.agent_id.clone(),
        "approval_requested".into(),
        "runtime/approval_requested".into(),
        serde_json::from_value(json!({
            "approval_id": identity.approval_id,
            "job_id": job_id,
            "request_digest": new_approval.request_digest,
            "policy_digest": new_approval.policy_digest,
            "activation_id": activation.id,
            "tool_call_id": call_id,
            "action": new_approval.action,
            "requested": new_approval.requested,
            "justification": new_approval.justification,
            "status": "pending_human",
            "session_id": thread.session_id,
            "context_id": thread.context_id,
            "thread_id": thread.id,
        }))
        .unwrap(),
    );
    let (_job, seeded_approval, _) = execution_approval_records(
        store
            .ensure_execution_job_with_approval(new_job, new_approval, &req_event)
            .await
            .unwrap(),
        "seed waiting approval job",
    )
    .unwrap();
    assert_eq!(seeded_approval.status, ApprovalStatus::PendingHuman);

    // Seed a covering Session-scope CapabilityLease granted by approving sibling #1.
    let lease_policy_digest =
        capability_lease_policy_digest(&broker.policy_digest(), &target.policy_digest);
    let req_obj = tool.approval_requirement(&args).unwrap().unwrap();
    let caps = reusable_capabilities(&req_obj.action, &req_obj.requested);
    let now = Utc::now();
    store
        .ensure_capability_lease(NewCapabilityLease {
            id: "lease_sibling_1".to_string(),
            principal_id: principal_id.to_string(),
            agent_id: thread.agent_id.clone(),
            scope: crate::memory::CapabilityLeaseScope::Session,
            session_id: thread.session_id.clone(),
            thread_id: thread.id.clone(),
            scope_id: thread.session_id.clone(),
            target_id: target.id.clone(),
            capabilities: caps,
            requested: serde_json::to_value(&req_obj.requested).unwrap(),
            policy_digest: lease_policy_digest,
            issued_by_approval_id: None,
            expires_at: now + chrono::Duration::hours(1),
        })
        .await
        .unwrap();

    let engine = Arc::new(
        ContextEngine::new(store.clone(), OrchestratorConfig::default())
            .with_session_store(store.clone())
            .with_context_store(store.clone()),
    );
    let execution_targets = Arc::new(crate::execution_target::ExecutionTargetDispatcher::new(
        store.clone() as Arc<dyn ExecutionTargetStore>,
        store.clone() as Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>,
    ));
    execution_targets.register_backend(Arc::new(crate::execution_target::InProcessLocalBackend));
    let orchestrator = Orchestrator::assemble_with_scheduler_kernel(
        Arc::new(InMemoryEventBus::new()),
        store.clone(),
        Some(store.clone() as Arc<dyn crate::memory::RuntimeStore>),
        Some(Arc::new(crate::scheduler::SchedulerKernel::new(
            store.clone() as Arc<dyn crate::memory::RuntimeStore>,
        ))),
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        OrchestratorConfig::default(),
        crate::config::ModelInputConfig::default(),
        engine,
        Arc::new(ObjectiveEvaluationRegistry::default()),
        None,
        Arc::new(TimerEngine::new(store.clone())),
        None,
        Some(Arc::new(ExecutionJobManager::new(
            store.clone() as Arc<dyn ExecutionJobStore>
        ))),
        Some(execution_targets),
        Some(store.clone() as Arc<dyn ActionGroupStore>),
        None,
        Some(services.clone()),
        None,
        dir.path().join("att"),
    )
    .expect("assemble test orchestrator");

    let route = ActivationRoute {
        return_binding: crate::session_io::response::ReturnBinding {
            carrier: Some(crate::session_io::response::ReturnCarrier::NativeV3),
            delivery_id: "dlv_test".into(),
            format: crate::session_io::OutputFormat::chat(),
            caller: None,
            body_value_schema: None,
            annotations_enabled: false,
            annotation_observation_refs: Vec::new(),
            output: None,
            legacy_v2_transport: None,
        },
        native_calls_allowed: true,
        thread_id: thread.id.clone(),
        thread_generation: thread.generation,
        response_annotations: ResponseAnnotationProtocol::Off,
        activation_id: activation.id.clone(),
        root_turn_id: thread.root_turn_id.clone(),
        trigger_event_id: activation.trigger_event_id.clone(),
        trigger_sequence: activation.trigger_sequence,
        initiating_principal_id: Some(principal_id.to_string()),
        context_snapshot_version: None,
        model_alias: "test".to_string(),
        explicit_model_alias: None,
        explicit_reasoning_effort: None,
        reasoning_effort: "provider_default".to_string(),
        context_token_budget: None,
        thread_kind: "root",
        internal_child_handoff: false,
        returns_to_parent: false,
        inference_source: None,
        delivery_thread_ids: Vec::new(),
    };

    let outcome = orchestrator
        .prepare_physical_execution(
            &tool,
            &route,
            &thread.agent_id,
            &thread.id,
            &thread.context_id,
            &thread.session_id,
            &activation.id,
            &call,
            "out_sibling_2",
            30,
            None,
            false,
            true,
        )
        .await
        .expect("replay under covering capability lease must succeed");

    match outcome {
        PreparedPhysicalExecution::Claimed(claimed) => {
            assert_eq!(claimed.job.id, job_id);
            assert_eq!(claimed.job.record.status, ExecutionJobStatus::Running);
            assert!(claimed.approval.is_some());
        }
        other => panic!(
            "expected Claimed after lease replay, got {}",
            match other {
                PreparedPhysicalExecution::Terminal(ev) => format!("Terminal({:?})", ev.payload),
                PreparedPhysicalExecution::Rejected(ev) => format!("Rejected({:?})", ev.payload),
                PreparedPhysicalExecution::DeferredHuman(id) => format!("DeferredHuman({id})"),
                PreparedPhysicalExecution::Claimed(_) => "Claimed".to_string(),
            }
        ),
    }

    // Superseded pending approval must now be Cancelled.
    let approvals = store
        .list_approvals(ApprovalFilter {
            job_id: Some(job_id.clone()),
            pending_only: false,
            limit: Some(4),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, ApprovalStatus::Cancelled);
    assert_eq!(
        approvals[0].cancel_reason.as_deref(),
        Some("superseded by covering capability lease")
    );

    // Job itself is Running and claimed by Runtime.
    let stored_job = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert_eq!(stored_job.status, ExecutionJobStatus::Running);
}

async fn seed_test_orchestrator_with_approvals(
    dir: &tempfile::TempDir,
    store: Arc<SqliteStore>,
) -> (
    Arc<Orchestrator>,
    Arc<ExecutionJobManager<dyn ExecutionJobStore>>,
    DurableApprovalServices,
    String,
) {
    let broker = Arc::new(PermissionBroker::new(
        Arc::new(PermissionProfile::from_config(&PermissionConfig::default()).unwrap()),
        Arc::new(DenyAllApprovalProvider::new("test deny")),
    ));
    let services = DurableApprovalServices::new(
        broker.clone(),
        store.clone() as Arc<dyn ApprovalStore>,
        store.clone() as Arc<dyn ExecutionApprovalStore>,
        store.clone() as Arc<dyn CapabilityLeaseStore>,
        HumanApprovalHub::default(),
        true,
        true,
        3600,
    );
    let manager = Arc::new(
        ExecutionJobManager::new(store.clone() as Arc<dyn ExecutionJobStore>)
            .with_scheduler_kernel(Arc::new(crate::scheduler::SchedulerKernel::new(
                store.clone() as Arc<dyn crate::memory::RuntimeStore>,
            ))),
    );
    let engine = Arc::new(
        ContextEngine::new(store.clone(), OrchestratorConfig::default())
            .with_session_store(store.clone())
            .with_context_store(store.clone()),
    );
    let execution_targets = Arc::new(crate::execution_target::ExecutionTargetDispatcher::new(
        store.clone() as Arc<dyn ExecutionTargetStore>,
        store.clone() as Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>,
    ));
    execution_targets.register_backend(Arc::new(crate::execution_target::InProcessLocalBackend));
    let orchestrator = Orchestrator::assemble_with_scheduler_kernel(
        Arc::new(InMemoryEventBus::new()),
        store.clone(),
        Some(store.clone() as Arc<dyn crate::memory::RuntimeStore>),
        Some(Arc::new(crate::scheduler::SchedulerKernel::new(
            store.clone() as Arc<dyn crate::memory::RuntimeStore>,
        ))),
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        OrchestratorConfig::default(),
        crate::config::ModelInputConfig::default(),
        engine,
        Arc::new(ObjectiveEvaluationRegistry::default()),
        None,
        Arc::new(TimerEngine::new(store.clone())),
        None,
        Some(manager.clone()),
        Some(execution_targets),
        Some(store.clone() as Arc<dyn ActionGroupStore>),
        None,
        Some(services.clone()),
        None,
        dir.path().join("att"),
    )
    .expect("assemble test orchestrator");
    (orchestrator, manager, services, broker.policy_digest())
}

#[tokio::test]
async fn requeued_idempotent_job_with_side_effect_cancels_cleanly_on_activation_failure() {
    let (dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let (orchestrator, manager, _services, _digest) =
        seed_test_orchestrator_with_approvals(&dir, store.clone()).await;

    let call_id = "call_requeued_side_effect";
    let job_id = crate::execution::deterministic_job_id(&activation.id, call_id).unwrap();
    let job = store
        .create_execution_job(NewExecutionJob {
            id: job_id.clone(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: thread.agent_id.clone(),
            context_id: thread.context_id.clone(),
            session_id: thread.session_id.clone(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: call_id.to_string(),
            tool_name: "mobile_compute".to_string(),
            request: json!({ "action": "speech_transcribe" }),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    let now = Utc::now();
    let claimed = match store
        .claim_execution_job(
            &job.id,
            job.revision,
            "runtime:test:1",
            "claim_requeue_1",
            now + chrono::Duration::seconds(60),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("unexpected claim mutation: {other:?}"),
    };
    let hb = match store
        .heartbeat_execution_job(
            &claimed.id,
            claimed.revision,
            "claim_requeue_1",
            now + chrono::Duration::seconds(60),
            Some(now),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("unexpected heartbeat mutation: {other:?}"),
    };
    let requeued = match store
        .requeue_execution_job(&hb.id, hb.revision)
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("unexpected requeue mutation: {other:?}"),
    };
    assert_eq!(requeued.status, ExecutionJobStatus::Queued);
    assert!(requeued.side_effect_started_at.is_some());

    let requested = orchestrator
        .request_cancel_execution_jobs_for_activation(&activation.id, "activation failed")
        .await
        .unwrap();
    assert_eq!(requested, 1);

    let closed = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert_eq!(closed.status, ExecutionJobStatus::Cancelled);
    assert!(closed.finished_at.is_some());
    let event_id = closed.result_event_id.unwrap();
    assert_eq!(event_id, format!("output_cancelled_{job_id}"));

    let events = store
        .query(crate::memory::QueryFilter {
            event_id: Some(event_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].payload["tool_status"], "cancelled");
    assert_eq!(events[0].payload["wake_policy"], "none");
    assert!(!events[0].payload.contains_key("executed"));
    assert!(events[0]
        .payload
        .contains_key("prior_side_effect_started_at"));

    // No orphan live job remains on the activation.
    let active = store
        .list_execution_jobs(ExecutionJobFilter {
            activation_id: Some(activation.id.clone()),
            include_terminal: false,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(active.is_empty());

    // Calling startup reconcile again is a no-op.
    let recovery = manager
        .reconcile_startup(
            crate::memory::WorkerCoordinationMode::SharedHostLeases,
            store.as_ref(),
            Some(store.as_ref()),
        )
        .await
        .unwrap();
    assert!(recovery.recovered_receipts.is_empty());
}

#[tokio::test]
async fn startup_and_abandoned_reconciliation_close_cancelled_queued_jobs_and_survive_cas_race() {
    let (dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let (_orchestrator, manager, _services, _digest) =
        seed_test_orchestrator_with_approvals(&dir, store.clone()).await;

    let call_id = "call_zombie_queued";
    let job_id = crate::execution::deterministic_job_id(&activation.id, call_id).unwrap();
    let job = store
        .create_execution_job(NewExecutionJob {
            id: job_id.clone(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: thread.agent_id.clone(),
            context_id: thread.context_id.clone(),
            session_id: thread.session_id.clone(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: call_id.to_string(),
            tool_name: "mobile_compute".to_string(),
            request: json!({ "action": "speech_transcribe" }),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    let now = Utc::now();
    let claimed = match store
        .claim_execution_job(
            &job.id,
            job.revision,
            "runtime:test:1",
            "claim_zombie_1",
            now + chrono::Duration::seconds(60),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };
    let hb = match store
        .heartbeat_execution_job(
            &claimed.id,
            claimed.revision,
            "claim_zombie_1",
            now + chrono::Duration::seconds(60),
            Some(now),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };
    let requeued = match store
        .requeue_execution_job(&hb.id, hb.revision)
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };
    let cancelled_req = match store
        .request_cancel_execution_job(&requeued.id, requeued.revision, Some("owner failed"))
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };
    assert_eq!(cancelled_req.status, ExecutionJobStatus::Queued);
    assert!(cancelled_req.cancel_requested_at.is_some());

    // Inside the 5-second grace window, abandoned-owner recovery leaves it alone.
    let early = manager
        .reconcile_abandoned_runtime_jobs(
            crate::memory::WorkerCoordinationMode::SharedLeases,
            store.as_ref(),
            Some(store.as_ref()),
            now,
        )
        .await
        .unwrap();
    assert!(early.recovered_receipts.is_empty());

    // After the grace window, two concurrent reconcilers race via CAS; exactly one wins.
    let after_grace = now + chrono::Duration::seconds(10);
    let (r1, r2) = tokio::join!(
        manager.reconcile_abandoned_runtime_jobs(
            crate::memory::WorkerCoordinationMode::SharedLeases,
            store.as_ref(),
            Some(store.as_ref()),
            after_grace,
        ),
        manager.reconcile_startup(
            crate::memory::WorkerCoordinationMode::SharedHostLeases,
            store.as_ref(),
            Some(store.as_ref()),
        ),
    );
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    let total_recovered = r1.recovered_receipts.len() + r2.recovered_receipts.len();
    assert_eq!(total_recovered, 1);
    let winning = r1
        .recovered_receipts
        .iter()
        .chain(r2.recovered_receipts.iter())
        .next()
        .unwrap();
    assert!(matches!(
        winning,
        crate::execution::JobReceipt::Applied { .. }
    ));
    assert!(
        r1.preserved_job_ids.contains(&job_id) || r2.preserved_job_ids.contains(&job_id),
        "losing concurrent reconciler must preserve without error"
    );

    let closed = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert_eq!(closed.status, ExecutionJobStatus::Cancelled);
    let events = store
        .query(crate::memory::QueryFilter {
            event_id: Some(format!("output_cancelled_{job_id}")),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 1);
    assert!(!events[0].payload.contains_key("executed"));
    assert_eq!(events[0].payload["wake_policy"], "none");

    // Cross-entrypoint race: a lagging System-Executor cancel with a different actor
    // and payload receives Conflict instead of an Event-ID collision error.
    let lagging_event = requeued_cancelled_tool_output(&requeued, Some(&thread), "owner failed");
    let lagging = manager
        .finish_with_event(
            &job_id,
            cancelled_req.revision,
            None,
            JobOutcome::Cancelled {
                result_event_id: Some(lagging_event.id.clone()),
                result_refs: Vec::new(),
                reason: Some("owner failed".to_string()),
                exit_code: None,
            },
            &lagging_event,
            false,
        )
        .await
        .unwrap();
    assert!(
        matches!(lagging, crate::execution::JobReceipt::Conflict { .. }),
        "expected Conflict for lagging cross-entrypoint cancel, got {lagging:?}"
    );
    let after_lagging = store
        .query(crate::memory::QueryFilter {
            event_id: Some(format!("output_cancelled_{job_id}")),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(after_lagging.len(), 1);
    assert_eq!(after_lagging[0].actor, events[0].actor);
}

#[tokio::test]
async fn startup_reconcile_cancelled_waiting_approval_protects_edge_escalations() {
    let (dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let (orchestrator, _manager, _services, policy_digest) =
        seed_test_orchestrator_with_approvals(&dir, store.clone()).await;

    let seed_waiting = |call_id: &'static str, with_side_effect: bool| {
        let store = store.clone();
        let thread = thread.clone();
        let activation = activation.clone();
        let policy_digest = policy_digest.clone();
        async move {
            let job_id = crate::execution::deterministic_job_id(&activation.id, call_id).unwrap();
            let action = json!({ "tool": "read_file", "operation": "read_file" });
            let requested = json!({ "read_roots": ["/tmp/a"] });
            let identity =
                stable_approval_identity(&job_id, &action, &requested, &policy_digest).unwrap();
            let new_job = NewExecutionJob {
                id: job_id.clone(),
                activation_id: activation.id.clone(),
                thread_id: thread.id.clone(),
                agent_id: thread.agent_id.clone(),
                context_id: thread.context_id.clone(),
                session_id: thread.session_id.clone(),
                initiating_principal_id: None,
                target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
                tool_call_id: call_id.to_string(),
                tool_name: "read_file".to_string(),
                request: json!({ "path": "/tmp/a" }),
                retry_safety: ExecutionRetrySafety::Idempotent,
                requires_approval: true,
            };
            let new_approval = NewApprovalRequest {
                id: identity.approval_id.clone(),
                job_id: job_id.clone(),
                request_digest: identity.request_digest,
                policy_digest,
                action,
                requested,
                justification: "test".to_string(),
                pending_status: ApprovalStatus::PendingHuman,
            };
            let req_event = Event::new(
                format!("approval_req_{}", identity.approval_id),
                thread.agent_id.clone(),
                "approval_requested".into(),
                "runtime/approval_requested".into(),
                serde_json::from_value(json!({
                    "approval_id": identity.approval_id,
                    "job_id": job_id,
                    "request_digest": new_approval.request_digest,
                    "policy_digest": new_approval.policy_digest,
                    "activation_id": activation.id,
                    "tool_call_id": call_id,
                    "action": new_approval.action,
                    "requested": new_approval.requested,
                    "justification": new_approval.justification,
                    "status": "pending_human",
                    "session_id": thread.session_id,
                    "context_id": thread.context_id,
                    "thread_id": thread.id,
                }))
                .unwrap(),
            );
            let (mut job, approval, _) = execution_approval_records(
                store
                    .ensure_execution_job_with_approval(new_job, new_approval, &req_event)
                    .await
                    .unwrap(),
                "seed waiting",
            )
            .unwrap();
            if with_side_effect {
                // Simulate an Edge escalation parked after side_effect_started_at was set.
                let now_text = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                sqlx::query("UPDATE execution_jobs SET side_effect_started_at = ? WHERE id = ?")
                    .bind(&now_text)
                    .bind(&job.id)
                    .execute(store.pool())
                    .await
                    .unwrap();
                job = store.get_execution_job(&job.id).await.unwrap().unwrap();
            }
            let cancelled = match store
                .request_cancel_execution_job(&job.id, job.revision, Some("crash during cancel"))
                .await
                .unwrap()
            {
                ExecutionJobMutation::Updated(j) => j,
                other => panic!("{other:?}"),
            };
            assert_eq!(cancelled.status, ExecutionJobStatus::WaitingApproval);
            (job_id, approval.id)
        }
    };

    let (unstarted_job_id, unstarted_approval_id) =
        seed_waiting("call_wait_unstarted", false).await;
    let (edge_job_id, edge_approval_id) = seed_waiting("call_wait_edge", true).await;

    let recovered = orchestrator
        .reconcile_cancelled_waiting_approval_jobs()
        .await
        .unwrap();
    assert_eq!(recovered, 1);

    let unstarted_job = store
        .get_execution_job(&unstarted_job_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unstarted_job.status, ExecutionJobStatus::Cancelled);
    let unstarted_approval = store
        .get_approval(&unstarted_approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unstarted_approval.status, ApprovalStatus::Cancelled);

    let edge_job = store
        .get_execution_job(&edge_job_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(edge_job.status, ExecutionJobStatus::WaitingApproval);
    let edge_approval = store
        .get_approval(&edge_approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(edge_approval.status, ApprovalStatus::PendingHuman);
}

#[tokio::test]
async fn lease_heartbeat_renews_active_job_and_respects_takeover_and_waiting_approval() {
    let (dir, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::Off).await;
    let (_orchestrator, manager, _services, _digest) =
        seed_test_orchestrator_with_approvals(&dir, store.clone()).await;

    let call_id = "call_long_running_hb";
    let job_id = crate::execution::deterministic_job_id(&activation.id, call_id).unwrap();
    let job = store
        .create_execution_job(NewExecutionJob {
            id: job_id.clone(),
            activation_id: activation.id.clone(),
            thread_id: thread.id.clone(),
            agent_id: thread.agent_id.clone(),
            context_id: thread.context_id.clone(),
            session_id: thread.session_id.clone(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: call_id.to_string(),
            tool_name: "mobile_compute".to_string(),
            request: json!({ "action": "speech_transcribe" }),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: false,
        })
        .await
        .unwrap();
    let initial_expiry = Utc::now() + chrono::Duration::seconds(10);
    let claimed = match store
        .claim_execution_job(
            &job.id,
            job.revision,
            "runtime:test:1",
            "claim_token_a",
            initial_expiry,
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };

    let guard = crate::orchestrator::orchestrator::plan_and_tools::spawn_execution_job_lease_heartbeat_with_interval(
        manager.clone(),
        job_id.clone(),
        "claim_token_a".to_string(),
        120,
        std::time::Duration::from_millis(25),
    );
    tokio::time::sleep(std::time::Duration::from_millis(90)).await;
    let renewed = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert!(renewed.revision > claimed.revision);
    assert!(renewed.lease_expires_at.unwrap() > initial_expiry + chrono::Duration::seconds(60));

    // Park in WaitingApproval: heartbeat must stay alive without writing, then resume when restored.
    sqlx::query("UPDATE execution_jobs SET status = 'waiting_approval', claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL WHERE id = ?")
        .bind(&job_id)
        .execute(store.pool())
        .await
        .unwrap();
    let parked_rev = store
        .get_execution_job(&job_id)
        .await
        .unwrap()
        .unwrap()
        .revision;
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(
        store
            .get_execution_job(&job_id)
            .await
            .unwrap()
            .unwrap()
            .revision,
        parked_rev
    );
    let restored = match store
        .restore_waiting_job_claim(
            &job_id,
            parked_rev,
            "runtime:test:1",
            "claim_token_a",
            Utc::now() + chrono::Duration::seconds(15),
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) => j,
        other => panic!("{other:?}"),
    };
    tokio::time::sleep(std::time::Duration::from_millis(90)).await;
    let resumed = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert!(resumed.revision > restored.revision);

    // Takeover by a different claim_token must stop renewal without touching the new owner.
    sqlx::query("UPDATE execution_jobs SET claim_token = 'claim_token_b', claimed_by = 'runtime:other:2' WHERE id = ?")
        .bind(&job_id)
        .execute(store.pool())
        .await
        .unwrap();
    let takeover_rev = store
        .get_execution_job(&job_id)
        .await
        .unwrap()
        .unwrap()
        .revision;
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let after_takeover = store.get_execution_job(&job_id).await.unwrap().unwrap();
    assert_eq!(after_takeover.revision, takeover_rev);
    assert_eq!(after_takeover.claim_token.as_deref(), Some("claim_token_b"));

    drop(guard);
}
