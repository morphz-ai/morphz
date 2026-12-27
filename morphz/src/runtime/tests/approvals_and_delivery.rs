use super::*;

async fn run_static_approval_case(
    decision: ApprovalDecision,
    delay: std::time::Duration,
    expected_rejected: bool,
) {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "durable-approval-fixture").unwrap();
    let observed_result = Arc::new(AtomicBool::new(false));
    let observed_tool_schemas = Arc::new(std::sync::Mutex::new(Vec::new()));
    let client = Arc::new(ApprovalReadClient {
        calls: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
        expected_rejected,
        observed_result: Arc::clone(&observed_result),
        observed_tool_schemas: Arc::clone(&observed_tool_schemas),
    });
    let provider = Arc::new(StaticApprovalProvider {
        decision,
        delay,
        calls: AtomicU64::new(0),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::AutoReview;
    config.permissions.read_only_outside_workspace = false;
    // The approval delay must be outside this physical tool timeout.
    config.orchestrator.tool_timeout_secs = 1;
    // White-box fixture asserts the full Work tool schema on Turn 1 before responding.
    // Exercise interactive approvals here. Coding evaluations omit user input.
    config.orchestrator.session_posture.enabled = false;
    let runtime = Box::pin(
        MorphzRuntime::builder(config, client.clone())
            .database_path(database.path().to_string_lossy())
            .tool_policy(RuntimeToolPolicy {
                context_only: false,
                coding_eval: false,
            })
            .approval_provider(provider.clone())
            .build(),
    )
    .await
    .unwrap();
    Box::pin(runtime.start()).await.unwrap();
    let session_id = if expected_rejected {
        "session-approval-deny"
    } else {
        "session-approval-allow"
    };
    let session = runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Durable approval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "read the exact fixture",
            "User-Test",
            Some(format!("client-{session_id}")),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "approval-work-complete");
    assert_eq!(reply.payload["thread_kind"], "execution");
    assert!(observed_result.load(Ordering::SeqCst));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    {
        let schemas = observed_tool_schemas.lock().unwrap();
        assert_eq!(schemas.len(), 2);
        assert_eq!(schemas[0], schemas[1]);
        assert!(schemas[0].iter().any(|name| name == "objective_amend"));
        assert!(schemas[0]
            .iter()
            .any(|name| name == crate::user_input::TOOL_NAME));
        assert_eq!(schemas[0].last().map(String::as_str), Some("no_reply"));
        assert!(schemas[0][..schemas[0].len() - 1]
            .windows(2)
            .all(|pair| pair[0] <= pair[1]));
    }

    let approvals = runtime
        .inner
        .store
        .list_approvals(crate::memory::ApprovalFilter::default())
        .await
        .unwrap();
    assert_eq!(approvals.len(), 1);
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session_id.to_string()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    if expected_rejected {
        assert_eq!(approvals[0].status, crate::memory::ApprovalStatus::Denied);
        assert!(approvals[0].grant_consumed_at.is_none());
        assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Cancelled);
    } else {
        assert_eq!(approvals[0].status, crate::memory::ApprovalStatus::Allowed);
        assert!(approvals[0].grant_consumed_at.is_some());
        assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
    }
}

async fn run_managed_ssh_target_approval_case(
    permission_mode: PermissionMode,
    suffix: &str,
    expected_approvals: usize,
    expected_leases: usize,
    expected_reviews: u64,
) {
    let database = TempSqliteDb::new().unwrap();
    let target_id = format!("target-managed-ssh-{suffix}");
    let session_id = format!("session-managed-ssh-{suffix}");
    let client = Arc::new(TwoManagedSshExecClient {
        calls: AtomicU64::new(0),
        target_id: target_id.clone(),
    });
    let backend = Arc::new(RecordingManagedSshBackend {
        calls: AtomicU64::new(0),
    });
    let provider = Arc::new(StaticApprovalProvider {
        decision: ApprovalDecision::AllowLease {
            rationale: "approve this Thread's Managed SSH target".to_string(),
            risk_tags: vec!["test-managed-ssh-target".to_string()],
        },
        delay: std::time::Duration::ZERO,
        calls: AtomicU64::new(0),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = permission_mode;
    // White-box fixture asserts Managed SSH exec tools are advertised on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .approval_provider(provider.clone())
        .execution_target_backend(backend.clone())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    runtime
        .inner
        .store
        .register_execution_target(crate::memory::ExecutionTargetRegistration {
            id: target_id.clone(),
            owner_principal_id: Some(runtime.identity().principal_id.clone()),
            provider_node_id: None,
            kind: crate::memory::ExecutionTargetKind::ManagedSsh,
            name: "Managed SSH test target".to_string(),
            status: crate::memory::ExecutionTargetStatus::Online,
            platform: Some("linux-x86_64".to_string()),
            workspace_root: None,
            capabilities: vec!["exec".to_string()],
            metadata: json!({
                "backend": "managed_ssh",
                "execution_location": "runtime",
                "endpoint_ref": "test"
            }),
            policy_digest: "target-policy-managed-ssh-test".to_string(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: session_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Managed SSH target approval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "run two commands on the managed SSH target",
            "User-Test",
            Some(format!("client-managed-ssh-{suffix}")),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "managed-ssh-complete");
    assert_eq!(client.calls.load(Ordering::SeqCst), 3);
    assert_eq!(backend.calls.load(Ordering::SeqCst), 2);
    assert_eq!(provider.calls.load(Ordering::SeqCst), expected_reviews);

    let approvals = runtime
        .inner
        .store
        .list_approvals(crate::memory::ApprovalFilter::default())
        .await
        .unwrap();
    assert_eq!(approvals.len(), expected_approvals);
    let leases = runtime
        .inner
        .store
        .list_capability_leases(CapabilityLeaseFilter {
            target_id: Some(target_id),
            ..CapabilityLeaseFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), expected_leases);
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session_id),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 2);
    assert!(jobs
        .iter()
        .all(|job| job.status == crate::memory::ExecutionJobStatus::Succeeded));
    assert_eq!(
        jobs.iter().filter(|job| job.approval_ref.is_some()).count(),
        expected_approvals
    );
}

#[tokio::test]
async fn managed_ssh_spawn_uses_full_access_session_with_restricted_startup() {
    check_ssh_spawn_permissions("attached", PermissionMode::FullAccess, None).await;
}

#[tokio::test]
async fn managed_ssh_spawn_keeps_request_full_access_in_restricted_session() {
    for lifetime in ["attached", "detached"] {
        check_ssh_spawn_permissions(
            lifetime,
            PermissionMode::RequestApproval,
            Some(PermissionMode::FullAccess),
        )
        .await;
    }
}

#[tokio::test]
async fn managed_ssh_spawn_respects_request_review_in_full_access_session() {
    for mode in [PermissionMode::RequestApproval, PermissionMode::AutoReview] {
        check_ssh_spawn_permissions("attached", PermissionMode::FullAccess, Some(mode)).await;
    }
}

async fn check_ssh_spawn_permissions(
    lifetime: &'static str,
    session_mode: PermissionMode,
    permission_mode: Option<PermissionMode>,
) {
    use crate::execution_target::{ManagedSshAuthMode, ManagedSshBackend, ManagedSshEndpoint};
    const TARGET: &str = "managed-ssh-on-demand";
    const STOP: &str = "UNBOUND_SSH_FIXTURE_KEY";
    let effective_mode = permission_mode.unwrap_or(session_mode);
    // Keep the production human approval queue. Inject only the model
    // behind the automatic reviewer, never a provider for both routes.
    let reviewer = Arc::new(ReviewerDecisionClient {
        calls: AtomicU64::new(0),
        requested_models: Default::default(),
    });
    struct SpawnAndInspect {
        lifetime: &'static str,
        spawned: AtomicBool,
        inspected: AtomicBool,
    }
    #[async_trait::async_trait]
    impl Client for SpawnAndInspect {
        async fn create_completion(
            &self,
            messages: Vec<Message>,
            _: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            let call = |name: &str, args: serde_json::Value| ToolCallRepr {
                id: format!("ssh-{name}"),
                r#type: "function".into(),
                func_name: name.into(),
                arguments: args.to_string(),
            };
            let text = messages
                .iter()
                .map(crate::llm::model_visible_message_text)
                .collect::<Vec<_>>()
                .join("\n");
            let current = text.rsplit("(evaluate ").next().unwrap();
            let tool_calls = if !self.spawned.swap(true, Ordering::SeqCst) {
                vec![call(
                    "schedule_tx",
                    json!({"operations":[{"op":"spawn","intent":"SSH_CHILD_FIXTURE","target":TARGET,"lifetime":self.lifetime}]}),
                )]
            // The parent also becomes an execution thread after schedule_tx
            // and sees the child intent in its receipt. Only the scheduled
            // child's evaluation may issue the SSH probes.
            } else if current.contains("(root-kind chat/schedule_due)")
                && current.contains("SSH_CHILD_FIXTURE")
                && !self.inspected.swap(true, Ordering::SeqCst)
            {
                vec![
                    call("exec", json!({"command":"printf test"})),
                    call("list_skills", json!({})),
                ]
            } else {
                return Ok(text_response("done"));
            };
            Ok(Response {
                content: String::new(),
                tool_calls,
            })
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::RequestApproval;
    config.permissions.workspace_root = temp.path().display().to_string();
    config.background_task.artifact_dir = temp.path().join("artifacts").display().to_string();
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(
        config,
        Arc::new(SpawnAndInspect {
            lifetime,
            spawned: AtomicBool::new(false),
            inspected: AtomicBool::new(false),
        }),
    )
    .database_path(temp.path().join("jobs.sqlite").display().to_string())
    .reviewer_client(reviewer.clone())
    .tool_policy(RuntimeToolPolicy {
        context_only: false,
        coding_eval: false,
    })
    .build()
    .await
    .unwrap();
    let inner = &runtime.inner;
    // Use the production backend and broker, but never dial. The first
    // credential lookup after authorization must hit the absent test alias.
    let endpoint = ManagedSshEndpoint {
        destination: None,
        host: "127.0.0.1".into(),
        user: None,
        port: 22,
        known_hosts_file: temp.path().join("hosts"),
        approved: true,
        config_digest: None,
        auth_mode: ManagedSshAuthMode::KeyOnly,
        private_key_secret: Some(STOP.into()),
        private_key_passphrase_secret: None,
        password_secret: None,
    };
    inner
        .execution_targets
        .register_backend(Arc::new(ManagedSshBackend::new(
            inner.store.clone(),
            Arc::new(std::sync::RwLock::new(std::collections::HashMap::from([(
                "fixture".into(),
                endpoint,
            )]))),
            inner.artifact_transfer_stages.clone(),
            inner.permissions.clone(),
            inner.secret_store.clone(),
        )));
    runtime.start().await.unwrap();
    inner.store.register_execution_target(crate::memory::ExecutionTargetRegistration{
        id:TARGET.into(),owner_principal_id:Some(runtime.identity().principal_id.clone()),provider_node_id:None,
        kind:crate::memory::ExecutionTargetKind::ManagedSsh,name:TARGET.into(),status:crate::memory::ExecutionTargetStatus::Online,
        platform:None,workspace_root:None,capabilities:vec!["exec".into(),"list_skills".into()],
        metadata:json!({"backend":"managed_ssh","execution_location":"runtime","endpoint_ref":"fixture","private_key_secret":STOP}),
        policy_digest:"fixture".into(),last_seen_at:Some(chrono::Utc::now()),
    }).await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-ssh-scoped".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "scoped SSH".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    runtime
        .update_session(
            session.id(),
            SessionUpdate {
                permission_mode: Some(Some(session_mode)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut requests = runtime.subscribe("runtime/approval_requested", 4);
    session
        .send_as_principal_with_options(
            "Inspect the SSH target",
            "Test",
            runtime.identity().principal_id.clone(),
            Some("ssh-spawn".into()),
            SessionMessageOptions {
                permission_mode,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    if effective_mode == PermissionMode::RequestApproval {
        let request = tokio::time::timeout(std::time::Duration::from_secs(10), requests.recv())
            .await
            .expect("a restrictive request must override the full access session")
            .unwrap();
        let pending = inner
            .store
            .get_approval(request.payload["approval_id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pending.status, crate::memory::ApprovalStatus::PendingHuman);
        let job = inner
            .store
            .get_execution_job(&pending.job_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(job.target_id, TARGET);
        assert_eq!(
            job.status,
            crate::memory::ExecutionJobStatus::WaitingApproval
        );
        assert_eq!(reviewer.calls.load(Ordering::SeqCst), 0);
        return;
    }
    // Check both durable outcomes independently of live tool-output delivery.
    let jobs = tokio::time::timeout(std::time::Duration::from_secs(25), async {
        loop {
            let jobs = inner
                .store
                .list_execution_jobs(crate::memory::ExecutionJobFilter {
                    session_id: Some(session.id().into()),
                    target_id: Some(TARGET.into()),
                    include_terminal: true,
                    limit: Some(3),
                    ..Default::default()
                })
                .await
                .unwrap();
            if jobs.len() == 2 && jobs.iter().all(|job| job.status.is_terminal()) {
                break jobs;
            }
            tokio::select! {
                request = requests.recv(), if effective_mode == PermissionMode::FullAccess =>
                    panic!("unexpected approval for {lifetime}: {request:?}"),
                _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
            }
        }
    })
    .await
    .expect("both SSH jobs should reach credential lookup");
    assert_eq!(jobs[0].thread_id, jobs[1].thread_id);
    assert_eq!(
        inner.permissions.session_permission_mode(session.id()),
        Some(session_mode)
    );
    let auto = effective_mode == PermissionMode::AutoReview;
    assert_eq!(reviewer.calls.load(Ordering::SeqCst) > 0, auto);
    assert!(runtime.pending_approvals().await.is_empty());
    for name in ["exec", "list_skills"] {
        let job = jobs.iter().find(|j| j.tool_name == name).unwrap();
        assert_eq!(job.approval_ref.is_some(), auto);
        assert!(
            job.error
                .as_deref()
                .is_some_and(|error| error.contains(STOP)),
            "{:?}",
            job.error
        );
    }

    // Recover the persisted decision outside of the original task-local scope.
    let job = &jobs[0];
    let recovered = crate::permission::RequestPermissions::for_execution(
        &inner.context_engine,
        &job.activation_id,
        &job.agent_id,
        &job.context_id,
        &job.session_id,
        job.initiating_principal_id.as_deref(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(recovered.mode, permission_mode);
    assert!(recovered.roots.is_none());
    assert!(crate::permission::RequestPermissions::for_execution(
        &inner.context_engine,
        &job.activation_id,
        &job.agent_id,
        &job.context_id,
        &job.session_id,
        Some("unrelated-principal"),
    )
    .await
    .is_err());
    // A caller cannot point a different Session at this spawned root.
    let mut foreign = inner
        .store
        .get_thread_activation(&job.activation_id)
        .await
        .unwrap()
        .unwrap();
    foreign.session_id = "unrelated-session".to_string();
    assert!(
        crate::permission::RequestPermissions::resolve(&inner.context_engine, &foreign)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn full_access_managed_ssh_skips_runtime_approval() {
    run_managed_ssh_target_approval_case(PermissionMode::FullAccess, "full-access", 0, 0, 0).await;
}

#[tokio::test]
async fn managed_ssh_target_lease_avoids_per_command_approval() {
    run_managed_ssh_target_approval_case(PermissionMode::AutoReview, "target-lease", 1, 1, 1).await;
}

#[tokio::test]
async fn durable_auto_approval_waits_before_claim_without_consuming_tool_timeout() {
    Box::pin(run_static_approval_case(
        ApprovalDecision::AllowOnce {
            rationale: "fixture read is narrowly scoped".to_string(),
            risk_tags: vec!["test-allow".to_string()],
        },
        std::time::Duration::from_millis(1_250),
        false,
    ))
    .await;
}

#[tokio::test]
async fn durable_denial_becomes_explicit_batch_tool_result_without_execution() {
    Box::pin(run_static_approval_case(
        ApprovalDecision::Deny {
            rationale: "test denial".to_string(),
            risk_tags: vec!["test-deny".to_string()],
        },
        std::time::Duration::ZERO,
        true,
    ))
    .await;
}

#[tokio::test]
async fn protected_path_preflight_rejection_returns_to_the_same_thread() {
    let database = TempSqliteDb::new().unwrap();
    let protected = tempfile::tempdir().unwrap();
    let protected_path = protected.path().to_string_lossy().into_owned();
    let observed_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(PreflightRejectedExecClient {
        calls: AtomicU64::new(0),
        protected_path: protected_path.clone(),
        observed_result: Arc::clone(&observed_result),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.permissions.protected_paths.push(protected_path);
    // White-box fixture asserts exec tools are advertised on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-preflight-rejected".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Preflight rejection".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "try the protected path",
            "User-Test",
            Some("client-preflight-rejected".to_string()),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "preflight-rejection-observed");
    assert!(observed_result.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);

    let tool_outputs = runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id.clone()),
            topic: Some("chat/tool_output".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(tool_outputs.len(), 1);
    assert_eq!(tool_outputs[0].payload["tool_status"], "rejected");
    assert_eq!(tool_outputs[0].payload["rejection_code"], "PROTECTED_PATH");
    assert_eq!(tool_outputs[0].payload["executed"], false);
    assert_eq!(tool_outputs[0].payload["wake_policy"], "immediate");

    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(jobs.is_empty(), "preflight rejection must not create a Job");
    let activations = runtime
        .inner
        .store
        .list_context_thread_activations(&runtime.identity().context_id, true)
        .await
        .unwrap();
    assert!(activations
        .iter()
        .all(|activation| { activation.status != crate::memory::ThreadActivationStatus::Failed }));
}

#[tokio::test]
async fn human_approval_can_outlive_model_deadline_and_executes_job_once() {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "durable-approval-fixture").unwrap();
    let observed_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(ApprovalReadClient {
        calls: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
        expected_rejected: false,
        observed_result: Arc::clone(&observed_result),
        observed_tool_schemas: Arc::new(std::sync::Mutex::new(Vec::new())),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::User;
    config.permissions.read_only_outside_workspace = false;
    // The former whole-Attempt watchdog fired after
    // `model_timeout * (protocol_retries + 1) + 1`, i.e. four seconds for
    // this fixture.  Human authority must not inherit that model deadline.
    config.orchestrator.model_attempt_hard_timeout_secs = Some(1);
    let runtime = MorphzRuntime::builder(config, Arc::clone(&client) as Arc<dyn Client>)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-human-approval".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Human durable approval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut requests = runtime.subscribe("runtime/approval_requested", 4);
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "read the human fixture",
            "User-Test",
            Some("client-human-approval".to_string()),
        )
        .await
        .unwrap();
    let request = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    let approval_id = request.payload["approval_id"].as_str().unwrap().to_string();
    assert!(runtime
        .pending_approvals()
        .await
        .iter()
        .any(|entry| entry.request.approval_id == approval_id));

    tokio::time::sleep(std::time::Duration::from_millis(4_250)).await;
    let waiting_jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(waiting_jobs.len(), 1);
    assert_eq!(
        waiting_jobs[0].status,
        crate::memory::ExecutionJobStatus::WaitingApproval
    );
    let waiting_activations = runtime
        .inner
        .store
        .list_context_thread_activations(&runtime.identity().context_id, true)
        .await
        .unwrap();
    assert!(waiting_activations.iter().any(|activation| {
        activation.status == crate::memory::ThreadActivationStatus::Queued
            && activation.claimed_by.is_none()
            && activation.lease_expires_at.is_none()
    }));
    assert!(runtime.inner.human_approval_hub.pending().is_empty());
    let checkpoint = runtime
        .inner
        .store
        .get_thread_activation_approval_wait(&waiting_jobs[0].activation_id)
        .await
        .unwrap()
        .expect("the real execution stack must commit its checkpoint");
    assert_eq!(checkpoint.approval_ids, vec![approval_id.clone()]);
    assert!(runtime
        .inner
        .orchestrator
        .activation_admission_snapshot()
        .in_flight_activation_ids
        .is_empty());
    assert!(waiting_activations
        .iter()
        .all(|activation| activation.status != crate::memory::ThreadActivationStatus::Failed));
    assert!(runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id.clone()),
            topic: Some("chat/runtime_error".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    runtime
        .decide_approval(
            &approval_id,
            ApprovalDecision::AllowOnce {
                rationale: "human approved exact fixture".to_string(),
                risk_tags: vec!["human-approved".to_string()],
            },
        )
        .await
        .unwrap();
    let persisted = runtime
        .inner
        .store
        .get_approval(&approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.status, crate::memory::ApprovalStatus::Allowed);
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "approval-work-complete");
    assert_eq!(reply.payload["thread_kind"], "execution");
    assert!(observed_result.load(Ordering::SeqCst));
    let consumed = runtime
        .inner
        .store
        .get_approval(&approval_id)
        .await
        .unwrap()
        .unwrap();
    assert!(consumed.grant_consumed_at.is_some());
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1, "one tool call must map to one physical Job");
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn unavailable_automatic_reviewer_hands_the_same_job_to_human_review() {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "durable-approval-fixture").unwrap();
    let observed_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(ApprovalReadClient {
        calls: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
        expected_rejected: false,
        observed_result: Arc::clone(&observed_result),
        observed_tool_schemas: Arc::new(std::sync::Mutex::new(Vec::new())),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::AutoReview;
    config.permissions.read_only_outside_workspace = false;
    let runtime = MorphzRuntime::builder(config, Arc::clone(&client) as Arc<dyn Client>)
        .reviewer_client(Arc::new(FailingReviewClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-auto-review-fallback".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Automatic reviewer fallback".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut escalations = runtime.subscribe("runtime/approval_escalated", 4);
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "read the fixture even if the reviewer is unavailable",
            "User-Test",
            Some("client-auto-review-fallback".to_string()),
        )
        .await
        .unwrap();

    let escalation = tokio::time::timeout(std::time::Duration::from_secs(4), escalations.recv())
        .await
        .expect("automatic-review failure did not produce a human hand-off")
        .expect("approval escalation stream closed");
    let approval_id = escalation.payload["approval_id"]
        .as_str()
        .unwrap()
        .to_string();
    let pending = runtime
        .inner
        .store
        .get_approval(&approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.status, crate::memory::ApprovalStatus::PendingHuman);
    assert!(pending
        .last_error
        .as_deref()
        .is_some_and(|error| error.contains("reviewer account is rate limited")));
    let job = runtime
        .inner
        .store
        .get_execution_job(&pending.job_id)
        .await
        .unwrap()
        .unwrap();
    // Escalation is emitted before the batch commits its durable wait.
    // The Activation may be Running or already Queued at that boundary.
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(4), async {
        loop {
            if let Some(checkpoint) = runtime
                .inner
                .store
                .get_thread_activation_approval_wait(&job.activation_id)
                .await
                .unwrap()
            {
                break checkpoint;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("automatic-review fallback did not checkpoint the human approval wait");
    assert_eq!(checkpoint.approval_ids, vec![approval_id.clone()]);
    let activation = runtime
        .inner
        .store
        .get_thread_activation(&job.activation_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        activation.status,
        crate::memory::ThreadActivationStatus::Queued
    );
    assert!(activation.claimed_by.is_none());
    assert!(activation.lease_expires_at.is_none());
    assert!(runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some(session.id.clone()),
            topic: Some("chat/runtime_error".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    runtime
        .decide_approval(
            &approval_id,
            ApprovalDecision::AllowOnce {
                rationale: "human approved after reviewer outage".to_string(),
                risk_tags: vec!["human-approved".to_string()],
            },
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "approval-work-complete");
    assert!(observed_result.load(Ordering::SeqCst));
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn session_approval_creates_a_restricted_rule_without_enabling_full_access() {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "durable-approval-fixture").unwrap();
    let observed_result = Arc::new(AtomicBool::new(false));
    let client = Arc::new(ApprovalReadClient {
        calls: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
        expected_rejected: false,
        observed_result: Arc::clone(&observed_result),
        observed_tool_schemas: Arc::new(std::sync::Mutex::new(Vec::new())),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.read_only_outside_workspace = false;
    let runtime = MorphzRuntime::builder(config, Arc::clone(&client) as Arc<dyn Client>)
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-full-access-to-human-approval".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Session permission switch durable approval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let updated = runtime
        .update_session(
            &session.id,
            SessionUpdate {
                permission_mode: Some(Some(PermissionMode::RequestApproval)),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        updated.permission_mode,
        Some(PermissionMode::RequestApproval)
    );

    let mut requests = runtime.subscribe("runtime/approval_requested", 4);
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "read the fixture after the Session switched to human approval",
            "User-Test",
            Some("client-session-human-approval".to_string()),
        )
        .await
        .unwrap();

    let request = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
        .await
        .expect("the Session override must create a visible durable approval")
        .unwrap();
    let approval_id = request.payload["approval_id"].as_str().unwrap().to_string();
    assert_eq!(request.payload["session_id"], json!(session.id));
    let approval = runtime
        .inner
        .store
        .get_approval(&approval_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(approval.status, crate::memory::ApprovalStatus::PendingHuman);
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].id, approval.job_id);
    assert_eq!(
        jobs[0].status,
        crate::memory::ExecutionJobStatus::WaitingApproval
    );
    assert!(jobs[0].started_at.is_none());
    assert!(!observed_result.load(Ordering::SeqCst));

    let sdk = crate::sdk::MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let page = sdk
        .session_pending_approvals(&principal.principal_id, &session.id)
        .await
        .unwrap();
    assert_eq!(page.approvals.len(), 1);
    assert!(page.approvals[0]
        .available_scopes
        .contains(&ApprovalScope::Session));
    sdk.decide_session_approval(
        &principal,
        &session.id,
        &approval_id,
        SessionApprovalCommand {
            expected_revision: page.approvals[0].revision,
            decision: SessionApprovalChoice::AllowSession,
            app_interaction: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        runtime
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .permission_mode,
        Some(PermissionMode::RequestApproval)
    );
    let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "approval-work-complete");
    assert!(observed_result.load(Ordering::SeqCst));
    let jobs = runtime
        .inner
        .store
        .list_execution_jobs(crate::memory::ExecutionJobFilter {
            session_id: Some(session.id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].status, crate::memory::ExecutionJobStatus::Succeeded);
    let leases = runtime
        .list_capability_leases(crate::memory::CapabilityLeaseFilter {
            session_id: Some(session.id.clone()),
            active_at: Some(chrono::Utc::now()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
    assert_eq!(
        leases[0].scope,
        crate::memory::CapabilityLeaseScope::Session
    );
    assert_eq!(leases[0].scope_id, session.id());
    let granted: crate::approval::CapabilityDelta =
        serde_json::from_value(leases[0].requested.clone()).unwrap();
    assert_eq!(
        granted.read_roots,
        vec![std::fs::canonicalize(fixture.path()).unwrap()]
    );
    assert!(!granted.network);
    assert!(granted.write_roots.is_empty());
    assert!(granted.secret_env.is_empty());
    let shortened_expiry = chrono::Utc::now() + chrono::Duration::minutes(30);
    let restricted = runtime
        .restrict_capability_lease(
            &leases[0].id,
            leases[0].revision,
            crate::memory::CapabilityLeaseRestriction {
                requested: leases[0].requested.clone(),
                expires_at: shortened_expiry,
            },
        )
        .await
        .unwrap();
    let restricted = match restricted {
        crate::memory::CapabilityLeaseMutation::Updated(lease) => lease,
        other => panic!("expected a narrowed rule update, got {other:?}"),
    };
    assert_eq!(restricted.expires_at, shortened_expiry);
    let mut expansion = granted.clone();
    expansion.network = true;
    let expansion_error = runtime
        .restrict_capability_lease(
            &restricted.id,
            restricted.revision,
            crate::memory::CapabilityLeaseRestriction {
                requested: serde_json::to_value(expansion).unwrap(),
                expires_at: restricted.expires_at,
            },
        )
        .await
        .expect_err("an adjustment must never expand a persisted permission boundary");
    assert!(expansion_error
        .to_string()
        .contains("cannot expand its permission boundary"));
    assert_eq!(client.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn session_capability_rule_covers_new_threads_only_in_its_owning_session() {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "durable-session-rule-fixture").unwrap();
    let client = Arc::new(RepeatedApprovalReadClient {
        calls: AtomicU64::new(0),
        completed_turns: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.read_only_outside_workspace = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let create_session = |id: &str, title: &str| NewSession {
        id: id.to_string(),
        agent_id: runtime.identity().agent_id.clone(),
        context_id: runtime.identity().context_id.clone(),
        parent_session_id: None,
        title: title.to_string(),
        mount_kind: crate::memory::SessionMountKind::ExistingContext,
    };
    let session = runtime
        .ensure_session(create_session(
            "session-restricted-rule-owner",
            "Restricted rule owner",
        ))
        .await
        .unwrap();
    runtime
        .update_session(
            session.id(),
            SessionUpdate {
                permission_mode: Some(Some(PermissionMode::RequestApproval)),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    let mut requests = runtime.subscribe("runtime/approval_requested", 8);
    let mut replies = runtime.subscribe("chat/reply", 8);

    session
        .send(
            "approve the exact fixture read for this Session",
            "User-Test",
            Some("client-session-rule-first".to_string()),
        )
        .await
        .unwrap();
    let first_request = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    let first_approval_id = first_request.payload["approval_id"]
        .as_str()
        .unwrap()
        .to_string();
    runtime
        .allow_approval_session_capability(
            &first_approval_id,
            "approve only this exact boundary in the owning Session".to_string(),
        )
        .await
        .unwrap();
    let first_reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first_reply.payload["text"], "session-rule-work-complete-1");

    session
        .send(
            "read the same fixture from a new Thread",
            "User-Test",
            Some("client-session-rule-second".to_string()),
        )
        .await
        .unwrap();
    let second_reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .expect("the exact Session rule should avoid a second approval wait")
        .unwrap();
    assert_eq!(second_reply.payload["text"], "session-rule-work-complete-2");
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(250), requests.recv())
            .await
            .is_err()
    );

    let other_session = runtime
        .ensure_session(create_session(
            "session-restricted-rule-isolated",
            "Restricted rule isolation",
        ))
        .await
        .unwrap();
    runtime
        .update_session(
            other_session.id(),
            SessionUpdate {
                permission_mode: Some(Some(PermissionMode::RequestApproval)),
                ..SessionUpdate::default()
            },
        )
        .await
        .unwrap();
    other_session
        .send(
            "the same path in another Session still requires approval",
            "User-Test",
            Some("client-session-rule-isolated".to_string()),
        )
        .await
        .unwrap();
    let isolated_request = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
        .await
        .expect("a Session rule must not authorize a different Session")
        .unwrap();
    assert_eq!(
        isolated_request.payload["session_id"],
        json!(other_session.id())
    );
    runtime
        .decide_approval(
            isolated_request.payload["approval_id"].as_str().unwrap(),
            ApprovalDecision::AllowOnce {
                rationale: "finish the isolation test without creating a rule".to_string(),
                risk_tags: vec!["human-approved".to_string()],
            },
        )
        .await
        .unwrap();
    let isolated_reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        isolated_reply.payload["text"],
        "session-rule-work-complete-3"
    );
    assert_eq!(client.completed_turns.load(Ordering::SeqCst), 3);
    let leases = runtime
        .list_capability_leases(crate::memory::CapabilityLeaseFilter {
            active_at: Some(chrono::Utc::now()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
    assert_eq!(leases[0].session_id, session.id());
    assert_eq!(
        leases[0].scope,
        crate::memory::CapabilityLeaseScope::Session
    );
}

#[tokio::test]
async fn edge_heartbeat_observes_job_cancellation_after_runtime_recovery() {
    use crate::memory::{NewEdgeCommand, NewExecutionJob, NewNodePairingCode, PairExecutionNode};

    for cancel_before_command in [None, Some(true), Some(false)] {
        let database = TempSqliteDb::new().unwrap();
        let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
            .database_path(database.path().to_string_lossy())
            .build()
            .await
            .unwrap();
        let store = &runtime.inner.store;
        runtime
            .ensure_agent(NewAgent {
                id: runtime.identity().agent_id.clone(),
                title: "Synthetic cancel gate".to_string(),
                root_context_id: runtime.identity().context_id.clone(),
            })
            .await
            .unwrap();
        runtime
            .ensure_context(NewCognitiveContext {
                id: runtime.identity().context_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                title: "Synthetic cancel gate".to_string(),
            })
            .await
            .unwrap();
        runtime
            .ensure_session(NewSession {
                id: "cancel-gate-session".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Synthetic cancellation".to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: "cancel-gate-thread".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "cancel-gate-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                root_turn_id: "cancel-gate-root".to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: "cancel-gate-activation".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "cancel-gate-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                trigger_event_id: "cancel-gate-trigger".to_string(),
                trigger_sequence: 1,
                trigger_kind: "synthetic".to_string(),
                parent_activation_id: None,
                root_turn_id: "cancel-gate-root".to_string(),
            })
            .await
            .unwrap();
        store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: "cancel-gate-pairing".to_string(),
                owner_principal_id: runtime.identity().principal_id.clone(),
                expires_at: chrono::Utc::now() + chrono::Duration::minutes(5),
            })
            .await
            .unwrap();
        store
            .pair_execution_node(PairExecutionNode {
                code_hash: "cancel-gate-pairing".to_string(),
                node_id: "cancel-gate-node".to_string(),
                name: "Synthetic cancel gate".to_string(),
                device_key_fingerprint: "synthetic-fingerprint".to_string(),
                device_public_key: "00112233".to_string(),
                protocol_version: 1,
                platform: Some("linux-x86_64".to_string()),
                capabilities: vec!["exec".to_string()],
                metadata: json!({}),
            })
            .await
            .unwrap();
        runtime
            .register_execution_target(crate::memory::ExecutionTargetRegistration {
                id: "cancel-gate-target".to_string(),
                owner_principal_id: Some(runtime.identity().principal_id.clone()),
                provider_node_id: Some("cancel-gate-node".to_string()),
                kind: crate::memory::ExecutionTargetKind::EdgeNode,
                name: "Synthetic cancel gate".to_string(),
                status: crate::memory::ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".to_string()),
                workspace_root: None,
                capabilities: vec!["exec".to_string()],
                metadata: json!({}),
                policy_digest: "synthetic-policy".to_string(),
                last_seen_at: Some(chrono::Utc::now()),
            })
            .await
            .unwrap();
        let job = store
            .create_execution_job(NewExecutionJob {
                id: "cancel-gate-job".to_string(),
                activation_id: "cancel-gate-activation".to_string(),
                thread_id: "cancel-gate-thread".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "cancel-gate-session".to_string(),
                initiating_principal_id: Some(runtime.identity().principal_id.clone()),
                target_id: "cancel-gate-target".to_string(),
                tool_call_id: "cancel-gate-call".to_string(),
                tool_name: "exec".to_string(),
                request: json!({"command": "synthetic-never-executed"}),
                retry_safety: crate::memory::ExecutionRetrySafety::AtMostOnce,
                requires_approval: false,
            })
            .await
            .unwrap();
        if cancel_before_command == Some(true) {
            store
                .request_cancel_execution_job(
                    &job.id,
                    job.revision,
                    Some("cancel before Edge publication"),
                )
                .await
                .unwrap();
        }
        store
            .create_edge_command(NewEdgeCommand {
                job_id: job.id.clone(),
                target_id: job.target_id.clone(),
                provider_node_id: "cancel-gate-node".to_string(),
                tool_name: "exec".to_string(),
                arguments: job.request.to_string(),
                route: json!({}),
            })
            .await
            .unwrap();
        let lease = chrono::Utc::now() + chrono::Duration::seconds(90);
        let command = runtime
            .claim_edge_command("cancel-gate-node", "worker", "claim", lease, 1)
            .await
            .unwrap()
            .unwrap();
        if cancel_before_command == Some(false) {
            store
                .request_cancel_execution_job(
                    &job.id,
                    job.revision,
                    Some("cancel during execution"),
                )
                .await
                .unwrap();
        }
        assert_eq!(
            store
                .get_edge_command(&job.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            EdgeCommandStatus::Claimed
        );
        drop(runtime);
        // No process-local cancellation signal or original tool future.
        let recovered = MorphzRuntime::builder(AppConfig::default(), Arc::new(ReplyClient))
            .database_path(database.path().to_string_lossy())
            .build()
            .await
            .unwrap();
        let wrong_owner = recovered
            .heartbeat_edge_command(&job.id, command.revision, "wrong-claim", lease, false, None)
            .await
            .unwrap();
        assert!(
            matches!(wrong_owner, EdgeCommandMutation::Conflict { current } if current.status == EdgeCommandStatus::Claimed)
        );
        let result = recovered
            .heartbeat_edge_command(&job.id, command.revision, "claim", lease, false, None)
            .await
            .unwrap();
        if cancel_before_command.is_some() {
            let EdgeCommandMutation::Conflict { current } = result else {
                panic!("expected durable cancellation")
            };
            assert_eq!(current.status, EdgeCommandStatus::CancelRequested);
            assert_eq!(current.claim_token.as_deref(), Some("claim"));
            assert!(
                current.finished_at.is_none(),
                "intent must not pretend physical exit"
            );
            assert!(
                matches!(recovered.finish_edge_command(&job.id, current.revision, "claim", EdgeCommandStatus::Cancelled, None, None)
                .await.unwrap(), EdgeCommandMutation::Updated(terminal) if terminal.status == EdgeCommandStatus::Cancelled)
            );
        } else {
            assert!(
                matches!(result, EdgeCommandMutation::Updated(current) if current.status == EdgeCommandStatus::Claimed)
            );
        }
    }
}

#[tokio::test]
async fn session_cancellation_uses_exact_session_pages_and_excludes_unrelated_corrupt_history() {
    use crate::memory::ThreadLifecycle;
    let file = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        crate::memory::sqlite::SqliteStore::new(file.path().to_str().unwrap())
            .await
            .unwrap(),
    );
    let artifacts = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(file.path().to_string_lossy())
        .store("TEST isolated cancellation", store.clone())
        .build()
        .await
        .unwrap();
    let pool = sqlx::SqlitePool::connect(&format!("sqlite:{}", file.path().display()))
        .await
        .unwrap();
    crate::memory::product_page::tests::fixture!(sqlx::Sqlite, store.as_ref(), &pool);
    sqlx::query("UPDATE threads SET completion_contract_json='TEST-invalid-unrelated-json' WHERE id='page-noise-1'").execute(&pool).await.unwrap();
    let single = crate::sdk::MorphzSdk::new(runtime.clone())
        .cancel_session_thread("page-human", "page-session", "page-root-0000", 1)
        .await
        .unwrap();
    assert!(
        matches!(single,ThreadMutation::Updated(ref thread) if thread.lifecycle==ThreadLifecycle::Cancelled)
    );
    let cutoff = chrono::DateTime::parse_from_rfc3339("2026-11-02T00:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    assert_eq!(
        runtime
            .cancel_session_threads_before("page-session", "TEST session cancellation", cutoff)
            .await
            .unwrap(),
        74
    );
    let open: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM threads WHERE status='open'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(open, 10001);
    let future = runtime
        .inner
        .store
        .get_thread("page-future")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(future.lifecycle, ThreadLifecycle::Open);
    assert!(runtime
        .active_activation_page("page-context", Some("page-session"), None, 100)
        .await
        .unwrap()
        .items
        .is_empty());
    pool.close().await;
}

#[tokio::test]
async fn session_cancellation_closes_unstarted_pending_human_job_and_waiter() {
    let database = TempSqliteDb::new().unwrap();
    let fixture = NamedTempFile::new().unwrap();
    std::fs::write(fixture.path(), "must-not-be-read-after-cancel").unwrap();
    let client = Arc::new(ApprovalReadClient {
        calls: AtomicU64::new(0),
        path: fixture.path().to_string_lossy().into_owned(),
        expected_rejected: false,
        observed_result: Arc::new(AtomicBool::new(false)),
        observed_tool_schemas: Arc::new(std::sync::Mutex::new(Vec::new())),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::User;
    config.permissions.read_only_outside_workspace = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-cancel-pending-human".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Cancel pending human approval".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut requests = runtime.subscribe("runtime/approval_requested", 4);
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "read the fixture but wait for my approval",
            "User-Test",
            Some("client-cancel-pending-human".to_string()),
        )
        .await
        .unwrap();
    let request = tokio::time::timeout(std::time::Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    let approval_id = request.payload["approval_id"].as_str().unwrap().to_string();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let job_id = request.payload["job_id"].as_str().unwrap();
            let job = runtime
                .inner
                .store
                .get_execution_job(job_id)
                .await
                .unwrap()
                .unwrap();
            if runtime
                .inner
                .store
                .get_thread_activation_approval_wait(&job.activation_id)
                .await
                .unwrap()
                .is_some()
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("durable human wait should checkpoint before cancellation");

    assert!(session.cancel());
    let terminal = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let approval = runtime
                .inner
                .store
                .get_approval(&approval_id)
                .await
                .unwrap()
                .unwrap();
            let jobs = runtime
                .inner
                .store
                .list_execution_jobs(crate::memory::ExecutionJobFilter {
                    session_id: Some(session.id().to_string()),
                    include_terminal: true,
                    ..Default::default()
                })
                .await
                .unwrap();
            if approval.status == crate::memory::ApprovalStatus::Cancelled
                && jobs
                    .first()
                    .is_some_and(|job| job.status == crate::memory::ExecutionJobStatus::Cancelled)
            {
                break (approval, jobs.into_iter().next().unwrap());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await;
    let (approval, job) = match terminal {
        Ok(value) => value,
        Err(_) => {
            let approval = runtime
                .inner
                .store
                .get_approval(&approval_id)
                .await
                .unwrap()
                .unwrap();
            let jobs = runtime
                .inner
                .store
                .list_execution_jobs(crate::memory::ExecutionJobFilter {
                    session_id: Some(session.id().to_string()),
                    include_terminal: true,
                    ..Default::default()
                })
                .await
                .unwrap();
            panic!(
                "Session cancel did not close authority: approval={:?}, jobs={:?}, hub_pending={}",
                approval.status,
                jobs.iter()
                    .map(|job| (job.status, job.cancel_requested_at, job.error.as_deref()))
                    .collect::<Vec<_>>(),
                runtime.inner.human_approval_hub.pending().len()
            );
        }
    };
    assert_eq!(approval.job_id, job.id);
    assert!(job.approval_ref.is_none());
    assert!(job.cancel_requested_at.is_some());
    assert!(job.side_effect_started_at.is_none());
    let result_event_id = job.result_event_id.as_deref().unwrap();
    let result = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(result_event_id.to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].payload["tool_status"], "cancelled");
    assert_eq!(result[0].payload["executed"], false);
    assert!(runtime.inner.human_approval_hub.pending().is_empty());
    assert!(runtime.pending_approvals().await.is_empty());
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(250), replies.recv())
            .await
            .is_err(),
        "cancelled pending action must not produce a user reply"
    );
}

async fn seed_pending_delivery_results(runtime: &MorphzRuntime, session_id: &str, texts: &[&str]) {
    runtime
        .ensure_agent(NewAgent {
            id: runtime.identity().agent_id.clone(),
            title: "Delivery router agent".to_string(),
            root_context_id: runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: runtime.identity().context_id.clone(),
            agent_id: runtime.identity().agent_id.clone(),
            title: "Delivery router context".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_session(NewSession {
            id: session_id.to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Delivery router".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (index, text) in texts.iter().enumerate() {
        let thread = runtime
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-{session_id}-{index}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: session_id.to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{session_id}-{index}"),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        runtime
            .inner
            .store
            .update_thread(
                &thread.id,
                thread.revision,
                None,
                Some(crate::memory::ThreadLifecycle::Completed),
                Some(text),
                Some(&format!("result-{session_id}-{index}")),
                Some(crate::memory::DeliveryStatus::Pending),
                None,
            )
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn restart_passthrough_delivers_singleton_without_model_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };
    let seed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    seed_pending_delivery_results(
        &seed,
        "session-delivery-singleton",
        &["singleton result is already user-facing"],
    )
    .await;
    drop(seed);

    let client = Arc::new(NoDeliveryModelClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(4), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload["text"],
        "singleton result is already user-facing"
    );
    assert_eq!(reply.payload["delivery_strategy"], "passthrough");
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        runtime
            .inner
            .store
            .get_thread("thread-session-delivery-singleton-0")
            .await
            .unwrap()
            .unwrap()
            .delivery_status,
        crate::memory::DeliveryStatus::Delivered
    );
    assert!(runtime
        .inner
        .store
        .query(QueryFilter {
            session_id: Some("session-delivery-singleton".to_string()),
            topic: Some("chat/thread_completion_ready".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn concurrent_background_replies_stay_bound_to_their_inputs() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let client = Arc::new(NoDeliveryModelClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    let session = "session-delivery-independent";
    seed_pending_delivery_results(&runtime, session, &["one", "two"]).await;
    for i in 0..2 {
        runtime
            .inner
            .store
            .append(Event::new(
                format!("root-{session}-{i}"),
                "User".into(),
                crate::event::TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                serde_json::json!({
                    "context_id":runtime.identity().context_id, "session_id":session,
                    "text":format!("question-{i}")
                })
                .as_object()
                .unwrap()
                .clone(),
            ))
            .await
            .unwrap();
    }
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let mut answers = std::collections::HashSet::new();
    for _ in 0..2 {
        let reply = tokio::time::timeout(std::time::Duration::from_secs(8), replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply.payload["covers"].as_array().unwrap().len(), 1);
        let source = runtime
            .session_event_input(session, &reply)
            .await
            .unwrap()
            .unwrap();
        let text = reply.payload["text"].as_str().unwrap();
        assert_eq!(
            source.id,
            format!("root-{session}-{}", if text == "one" { 0 } else { 1 })
        );
        answers.insert(text.to_owned());
    }
    assert!(answers.contains("one") && answers.contains("two"));
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn restart_deterministically_batches_small_execution_results_without_model() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };
    let seed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    seed_pending_delivery_results(
        &seed,
        "session-delivery-deterministic",
        &["first concise result", "second concise result"],
    )
    .await;
    drop(seed);

    let client = Arc::new(NoDeliveryModelClient {
        calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(4), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["delivery_strategy"], "deterministic_batch");
    assert_eq!(
        reply.payload["text"],
        "The following 2 work items are complete:\n\n1. first concise result\n\n2. second concise result"
    );
    assert_eq!(reply.payload["covers"].as_array().unwrap().len(), 2);
    assert_eq!(client.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn semantic_delivery_hint_routes_a_small_batch_to_the_composer() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };
    let seed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    seed_pending_delivery_results(
        &seed,
        "session-delivery-semantic",
        &["recovered-result-one", "recovered-result-two"],
    )
    .await;
    seed.inner
        .store
        .append(Event::new(
            "result-session-delivery-semantic-0".to_string(),
            "Runtime-Test".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "runtime/test_delivery_result".to_string(),
            [
                ("context_id".to_string(), json!(seed.identity().context_id)),
                ("session_id".to_string(), json!("session-delivery-semantic")),
                ("delivery_requires_composition".to_string(), json!(true)),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();
    drop(seed);

    let observed_both_results = Arc::new(AtomicBool::new(false));
    let client = Arc::new(RecoveryMergeDeliveryClient {
        calls: AtomicU64::new(0),
        observed_both_results: Arc::clone(&observed_both_results),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(4), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "merged-recovered-delivery");
    assert!(observed_both_results.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn restart_merges_two_pending_results_into_one_delivery_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.orchestrator.scheduler.delivery_merge_window =
        crate::config::HumanDuration::from_secs(1);
    config.orchestrator.scheduler.delivery_max_wait = crate::config::HumanDuration::from_secs(3);
    config
        .orchestrator
        .scheduler
        .delivery_deterministic_batch_max_chars = 1;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };

    // Process A persisted two completed Threads but crashed before a
    // Delivery Timer could be armed or fired.
    let crashed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    crashed
        .ensure_agent(NewAgent {
            id: crashed.identity().agent_id.clone(),
            title: "Delivery recovery agent".to_string(),
            root_context_id: crashed.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed
        .ensure_context(NewCognitiveContext {
            id: crashed.identity().context_id.clone(),
            agent_id: crashed.identity().agent_id.clone(),
            title: "Delivery recovery context".to_string(),
        })
        .await
        .unwrap();
    crashed
        .ensure_session(NewSession {
            id: "session-delivery-recovery".to_string(),
            agent_id: crashed.identity().agent_id.clone(),
            context_id: crashed.identity().context_id.clone(),
            parent_session_id: None,
            title: "Delivery recovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (index, text) in ["recovered-result-one", "recovered-result-two"]
        .into_iter()
        .enumerate()
    {
        let thread = crashed
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-delivery-recovery-{index}"),
                agent_id: crashed.identity().agent_id.clone(),
                context_id: crashed.identity().context_id.clone(),
                session_id: "session-delivery-recovery".to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-delivery-recovery-{index}"),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        assert!(matches!(
            crashed
                .inner
                .store
                .update_thread(
                    &thread.id,
                    thread.revision,
                    None,
                    Some(crate::memory::ThreadLifecycle::Completed),
                    Some(text),
                    Some(&format!("result-delivery-recovery-{index}")),
                    Some(crate::memory::DeliveryStatus::Pending),
                    None,
                )
                .await
                .unwrap(),
            crate::memory::ThreadMutation::Updated(_)
        ));
    }
    drop(crashed);

    let observed_both_results = Arc::new(AtomicBool::new(false));
    let client = Arc::new(RecoveryMergeDeliveryClient {
        calls: AtomicU64::new(0),
        observed_both_results: Arc::clone(&observed_both_results),
    });
    let recovered = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered.subscribe("chat/reply", 4);
    recovered.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(4), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "merged-recovered-delivery");
    assert!(observed_both_results.load(Ordering::SeqCst));
    assert_eq!(client.calls.load(Ordering::SeqCst), 1);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(300), replies.recv())
            .await
            .is_err()
    );
    let ready_events = recovered
        .inner
        .store
        .query(QueryFilter {
            session_id: Some("session-delivery-recovery".to_string()),
            topic: Some("chat/thread_completion_ready".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(ready_events.len(), 1);
}

#[tokio::test]
async fn delivery_reply_covers_only_the_trigger_snapshot() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    config.orchestrator.scheduler.delivery_merge_window =
        crate::config::HumanDuration::from_secs(1);
    config.orchestrator.scheduler.delivery_max_wait = crate::config::HumanDuration::from_secs(3);
    config
        .orchestrator
        .scheduler
        .delivery_deterministic_batch_max_items = 1;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };

    let seed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    seed.ensure_agent(NewAgent {
        id: seed.identity().agent_id.clone(),
        title: "Delivery snapshot agent".to_string(),
        root_context_id: seed.identity().context_id.clone(),
    })
    .await
    .unwrap();
    seed.ensure_context(NewCognitiveContext {
        id: seed.identity().context_id.clone(),
        agent_id: seed.identity().agent_id.clone(),
        title: "Delivery snapshot context".to_string(),
    })
    .await
    .unwrap();
    seed.ensure_session(NewSession {
        id: "session-delivery-snapshot".to_string(),
        agent_id: seed.identity().agent_id.clone(),
        context_id: seed.identity().context_id.clone(),
        parent_session_id: None,
        title: "Delivery snapshot".to_string(),
        mount_kind: crate::memory::SessionMountKind::ExistingContext,
    })
    .await
    .unwrap();
    for (index, text) in ["snapshot-result-one", "snapshot-result-two"]
        .into_iter()
        .enumerate()
    {
        let thread = seed
            .inner
            .store
            .ensure_thread(crate::memory::NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: format!("thread-delivery-snapshot-{index}"),
                agent_id: seed.identity().agent_id.clone(),
                context_id: seed.identity().context_id.clone(),
                session_id: "session-delivery-snapshot".to_string(),
                initiating_principal_id: None,
                root_turn_id: format!("root-delivery-snapshot-{index}"),
                kind: crate::memory::ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        seed.inner
            .store
            .update_thread(
                &thread.id,
                thread.revision,
                None,
                Some(crate::memory::ThreadLifecycle::Completed),
                Some(text),
                Some(&format!("result-delivery-snapshot-{index}")),
                Some(crate::memory::DeliveryStatus::Pending),
                None,
            )
            .await
            .unwrap();
    }
    drop(seed);

    let client = Arc::new(DeliverySnapshotRaceClient {
        calls: AtomicU64::new(0),
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime.start().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(4), client.entered.notified())
        .await
        .expect("Delivery model request should start");

    let late = runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-delivery-snapshot-late".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-delivery-snapshot".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-delivery-snapshot-late".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    runtime
        .inner
        .store
        .update_thread(
            &late.id,
            late.revision,
            None,
            Some(crate::memory::ThreadLifecycle::Completed),
            Some("late-result-must-remain-pending"),
            Some("result-delivery-snapshot-late"),
            Some(crate::memory::DeliveryStatus::Pending),
            None,
        )
        .await
        .unwrap();
    client.release.notify_one();

    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "snapshot-delivery");
    assert_eq!(
        runtime
            .inner
            .store
            .get_thread("thread-delivery-snapshot-late")
            .await
            .unwrap()
            .unwrap()
            .delivery_status,
        crate::memory::DeliveryStatus::Pending,
        "a completion that arrived after the trigger snapshot must remain deliverable"
    );
    for index in 0..2 {
        assert_eq!(
            runtime
                .inner
                .store
                .get_thread(&format!("thread-delivery-snapshot-{index}"))
                .await
                .unwrap()
                .unwrap()
                .delivery_status,
            crate::memory::DeliveryStatus::Delivered
        );
    }
}

#[tokio::test]
async fn activation_claim_uses_persistent_lease_timer_and_terminal_commit_cancels_it() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let runtime = MorphzRuntime::builder(
        config,
        Arc::new(BlockingReplyClient {
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
        }),
    )
    .database_path(database.path().to_string_lossy())
    .tool_policy(RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    })
    .build()
    .await
    .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-activation-lease".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Activation lease".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "hold activation",
            "User-Test",
            Some("client-activation-lease".to_string()),
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), entered.notified())
        .await
        .unwrap();
    let activation = runtime
        .inner
        .store
        .list_context_thread_activations(runtime.identity().context_id.as_str(), false)
        .await
        .unwrap()
        .into_iter()
        .find(|activation| activation.session_id == "session-activation-lease")
        .expect("running activation must exist");
    assert_eq!(
        activation.status,
        crate::memory::ThreadActivationStatus::Running
    );
    let timer_id = format!("activation-lease:{}", activation.id);
    let timer = runtime
        .inner
        .store
        .get_runtime_timer(&timer_id)
        .await
        .unwrap()
        .expect("claim must persist activation lease timer");
    assert_eq!(timer.kind, crate::memory::RuntimeTimerKind::ActivationLease);
    assert_eq!(timer.generation, activation.revision);
    assert_eq!(timer.status, crate::memory::RuntimeTimerStatus::Pending);

    release.notify_one();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(2), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "lease-complete");
    let timer = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let timer = runtime
                .inner
                .store
                .get_runtime_timer(&timer_id)
                .await
                .unwrap()
                .unwrap();
            if timer.status == crate::memory::RuntimeTimerStatus::Cancelled {
                break timer;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(timer.status, crate::memory::RuntimeTimerStatus::Cancelled);
}

#[tokio::test]
async fn expired_activation_lease_renews_while_same_local_execution_is_in_flight() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let runtime = MorphzRuntime::builder(
        config,
        Arc::new(BlockingReplyClient {
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
        }),
    )
    .database_path(database.path().to_string_lossy())
    .tool_policy(RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    })
    .build()
    .await
    .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-local-lease-renewal".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Local lease renewal".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut replies = runtime.subscribe("chat/reply", 4);
    session
        .send(
            "hold activation through lease expiry",
            "User-Test",
            Some("client-local-lease-renewal".to_string()),
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), entered.notified())
        .await
        .expect("model execution must hold the local admission permit");

    let running = runtime
        .inner
        .store
        .list_context_thread_activations(runtime.identity().context_id.as_str(), false)
        .await
        .unwrap()
        .into_iter()
        .find(|activation| activation.session_id == "session-local-lease-renewal")
        .expect("running activation must exist");
    let expired = match runtime
        .inner
        .store
        .update_thread_activation(
            &running.id,
            running.revision,
            crate::memory::ThreadActivationStatus::Running,
            running.claimed_by.as_deref(),
            Some(chrono::Utc::now() - chrono::Duration::seconds(1)),
            running.context_snapshot_version,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(expired) => expired,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    let timer_id = format!("activation-lease:{}", expired.id);
    runtime
        .inner
        .timer_engine
        .schedule(crate::memory::NewRuntimeTimer {
            id: timer_id.clone(),
            generation: expired.revision,
            kind: crate::memory::RuntimeTimerKind::ActivationLease,
            owner_id: expired.id.clone(),
            due_at: expired.lease_expires_at.unwrap(),
            payload: json!({
                "activation_id": expired.id,
                "revision": expired.revision,
                "claimed_by": expired.claimed_by,
                "trigger_event_id": expired.trigger_event_id,
            }),
        })
        .await
        .unwrap();

    let renewed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let activation = runtime
                .inner
                .store
                .get_thread_activation(&expired.id)
                .await
                .unwrap()
                .unwrap();
            let timer = runtime
                .inner
                .store
                .get_runtime_timer(&timer_id)
                .await
                .unwrap()
                .unwrap();
            if activation.revision > expired.revision
                && activation
                    .lease_expires_at
                    .is_some_and(|expires_at| expires_at > chrono::Utc::now())
                && timer.generation == activation.revision
                && timer.status == crate::memory::RuntimeTimerStatus::Pending
            {
                break activation;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("expired local Activation must advance to a pending recovery generation");
    assert_eq!(
        renewed.status,
        crate::memory::ThreadActivationStatus::Running
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), replies.recv())
            .await
            .is_err(),
        "lease renewal must not create a duplicate reply while the original execution runs"
    );

    release.notify_one();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(2), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.payload["text"], "lease-complete");
    let timer = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let timer = runtime
                .inner
                .store
                .get_runtime_timer(&timer_id)
                .await
                .unwrap()
                .unwrap();
            if timer.status == crate::memory::RuntimeTimerStatus::Cancelled {
                break timer;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(timer.generation, renewed.revision);
}

#[tokio::test]
async fn expired_activation_is_recovered_without_restarting_the_runtime() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    runtime
        .ensure_session(NewSession {
            id: "session-live-activation-recovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Live Activation recovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let trigger = Event::new(
        "event-live-activation-recovery".to_string(),
        "System-Test".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            (
                "context_id".to_string(),
                json!(runtime.identity().context_id),
            ),
            (
                "session_id".to_string(),
                json!("session-live-activation-recovery"),
            ),
            ("tool_name".to_string(), json!("recovery_fixture")),
            ("text".to_string(), json!("recover without restart")),
            (
                "root_turn_id".to_string(),
                json!("root-live-activation-recovery"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    runtime.inner.store.append(trigger.clone()).await.unwrap();
    let trigger_sequence = runtime
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(trigger.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-live-activation-recovery".to_string(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            session_id: "session-live-activation-recovery".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-live-activation-recovery".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let queued = runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-live-activation-recovery".to_string(),
                thread_id: "thread-live-activation-recovery".to_string(),
                thread_generation: 1,
                event_id: trigger.id.clone(),
                principal_id: None,
                sequence: trigger_sequence,
                kind: trigger.topic.clone(),
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-live-recovery".to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: "session-live-activation-recovery".to_string(),
                initiating_principal_id: None,
                trigger_event_id: trigger.id.clone(),
                trigger_sequence,
                trigger_kind: trigger.topic.clone(),
                parent_activation_id: None,
                root_turn_id: "root-live-activation-recovery".to_string(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let expired = match runtime
        .inner
        .store
        .update_thread_activation(
            &queued.id,
            queued.revision,
            crate::memory::ThreadActivationStatus::Running,
            Some("runtime:dead-owner"),
            Some(chrono::Utc::now() - chrono::Duration::milliseconds(1)),
            None,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(expired) => expired,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    let mut replies = runtime.subscribe("chat/reply", 4);
    runtime
        .inner
        .timer_engine
        .schedule(crate::memory::NewRuntimeTimer {
            id: format!("activation-lease:{}", expired.id),
            generation: expired.revision,
            kind: crate::memory::RuntimeTimerKind::ActivationLease,
            owner_id: expired.id.clone(),
            due_at: expired.lease_expires_at.unwrap(),
            payload: json!({
                "activation_id": expired.id,
                "revision": expired.revision,
                "trigger_event_id": expired.trigger_event_id,
            }),
        })
        .await
        .unwrap();

    let reply = tokio::time::timeout(std::time::Duration::from_secs(3), replies.recv())
        .await
        .expect("the live timer must recover an expired Activation")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    let recovered = runtime
        .inner
        .store
        .get_thread_activation("activation-live-recovery")
        .await
        .unwrap()
        .unwrap();
    assert!(recovered.status.is_terminal());
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), replies.recv())
            .await
            .is_err(),
        "one expired physical Activation must yield only one recovery reply",
    );
}

#[tokio::test]
async fn stale_same_host_activation_recovers_before_lease_expiry_after_restart() {
    assert_restart_recovery(None).await;
}

#[tokio::test]
async fn reclaimed_model_request_is_a_recovery_even_at_index_zero() {
    // A blank Context was frozen before the previous worker stopped.
    assert_restart_recovery(Some(0)).await;
}

async fn assert_restart_recovery(previous_snapshot: Option<u64>) {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };
    let crashed = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    crashed
        .ensure_agent(NewAgent {
            id: crashed.identity().agent_id.clone(),
            title: "Activation recovery agent".to_string(),
            root_context_id: crashed.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed
        .ensure_context(NewCognitiveContext {
            id: crashed.identity().context_id.clone(),
            agent_id: crashed.identity().agent_id.clone(),
            title: "Activation recovery context".to_string(),
        })
        .await
        .unwrap();
    crashed
        .ensure_session(NewSession {
            id: "session-activation-recovery".to_string(),
            agent_id: crashed.identity().agent_id.clone(),
            context_id: crashed.identity().context_id.clone(),
            parent_session_id: None,
            title: "Activation recovery".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let trigger = Event::new(
        "event-activation-recovery".to_string(),
        "System-Test".to_string(),
        crate::event::TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [
            (
                "context_id".to_string(),
                json!(crashed.identity().context_id),
            ),
            (
                "session_id".to_string(),
                json!("session-activation-recovery"),
            ),
            ("tool_name".to_string(), json!("recovery_fixture")),
            ("text".to_string(), json!("resume persisted work")),
            (
                "root_turn_id".to_string(),
                json!("root-activation-recovery"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    crashed.inner.store.append(trigger.clone()).await.unwrap();
    let trigger_sequence = crashed
        .inner
        .store
        .query(QueryFilter {
            event_id: Some(trigger.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    crashed
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-activation-recovery".to_string(),
            agent_id: crashed.identity().agent_id.clone(),
            context_id: crashed.identity().context_id.clone(),
            session_id: "session-activation-recovery".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-activation-recovery".to_string(),
            kind: crate::memory::ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation = crashed
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: "signal-activation-recovery".to_string(),
                thread_id: "thread-activation-recovery".to_string(),
                thread_generation: 1,
                event_id: trigger.id.clone(),
                principal_id: None,
                sequence: trigger_sequence,
                kind: trigger.topic.clone(),
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: "activation-recovery".to_string(),
                agent_id: crashed.identity().agent_id.clone(),
                context_id: crashed.identity().context_id.clone(),
                session_id: "session-activation-recovery".to_string(),
                initiating_principal_id: None,
                trigger_event_id: trigger.id.clone(),
                trigger_sequence,
                trigger_kind: trigger.topic.clone(),
                parent_activation_id: None,
                root_turn_id: "root-activation-recovery".to_string(),
            },
            32,
        )
        .await
        .unwrap()
        .unwrap();
    let running = match crashed
        .inner
        .store
        .update_thread_activation(
            &activation.id,
            activation.revision,
            crate::memory::ThreadActivationStatus::Running,
            // A different nonce under this test process's own PID may be
            // another live embedded Runtime. Use an impossible local PID
            // to model a host process that the OS can prove has exited.
            Some("runtime:2147483647:previous-process-instance"),
            Some(chrono::Utc::now() + chrono::Duration::minutes(10)),
            previous_snapshot,
        )
        .await
        .unwrap()
    {
        crate::memory::ThreadActivationMutation::Updated(running) => running,
        other => panic!("unexpected activation mutation: {other:?}"),
    };
    crashed
        .inner
        .timer_engine
        .schedule(crate::memory::NewRuntimeTimer {
            id: format!("activation-lease:{}", running.id),
            generation: running.revision,
            kind: crate::memory::RuntimeTimerKind::ActivationLease,
            owner_id: running.id.clone(),
            due_at: running.lease_expires_at.unwrap(),
            payload: json!({
                "activation_id": running.id,
                "revision": running.revision,
                "trigger_event_id": running.trigger_event_id,
            }),
        })
        .await
        .unwrap();
    drop(crashed);

    let recovered = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered.subscribe("chat/reply", 4);
    recovered.start().await.unwrap();
    // Recovery is event-driven; this timeout reports a hang rather than
    // defining its semantics. Keep enough headroom for the fully parallel
    // lib suite: the invariant under test is takeover before the persisted
    // ten-minute lease expires, not completion within three wall seconds.
    let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
        .await
        .expect("a provably exited same-host owner must recover before lease expiry")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");
    let activation = recovered
        .inner
        .store
        .get_thread_activation("activation-recovery")
        .await
        .unwrap()
        .unwrap();
    assert!(activation.status.is_terminal());
    let states = recovered
        .query_events(QueryFilter {
            session_id: Some(activation.session_id.clone()),
            activation_id: Some(activation.id.clone()),
            topic: Some("runtime/model_attempt_state".into()),
            latest_k: Some(12),
            ..Default::default()
        })
        .await
        .unwrap();
    let mut starts = states
        .iter()
        .filter(|event| event.payload.get("state").and_then(Value::as_str) == Some("streaming"));
    let start = starts.next().expect("one resumed request");
    assert!(starts.next().is_none());
    assert_eq!(
        start.payload["context_shadow"]["view"]["retry"],
        previous_snapshot.is_some()
    );
    let lease_timer_id = format!("activation-lease:{}", activation.id);
    let lease_timer = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            let timer = recovered
                .inner
                .store
                .get_runtime_timer(&lease_timer_id)
                .await
                .unwrap()
                .unwrap();
            if matches!(
                timer.status,
                crate::memory::RuntimeTimerStatus::Fired
                    | crate::memory::RuntimeTimerStatus::Cancelled
            ) {
                break timer;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(matches!(
        lease_timer.status,
        crate::memory::RuntimeTimerStatus::Fired | crate::memory::RuntimeTimerStatus::Cancelled
    ));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), replies.recv())
            .await
            .is_err(),
        "已死亡 Runtime 的未过期 Activation lease 在重启恢复后只能产生一次终态回复"
    );
}

#[tokio::test]
async fn runtime_restart_dispatches_a_committed_but_unpublished_message() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let tool_policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };

    // Simulate process A: atomically commit the physical user input and its direct Thread
    // Signal, then crash before scheduler admission. The Runtime is deliberately never
    // started here.
    let crashed_runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    crashed_runtime
        .ensure_agent(NewAgent {
            id: crashed_runtime.identity().agent_id.clone(),
            title: "Outbox recovery agent".to_string(),
            root_context_id: crashed_runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_context(NewCognitiveContext {
            id: crashed_runtime.identity().context_id.clone(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            title: "Outbox recovery context".to_string(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_session(NewSession {
            id: "session-runtime-outbox-recovery".to_string(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            context_id: crashed_runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Outbox recovery session".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    crashed_runtime
        .inner
        .store
        .ensure_principal(NewPrincipal {
            id: "principal-runtime-outbox-recovery".to_string(),
            provider_id: "runtime-test".to_string(),
            assurance: "test".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    crashed_runtime
        .inner
        .store
        .bind_session_principal(
            "session-runtime-outbox-recovery",
            "principal-runtime-outbox-recovery",
        )
        .await
        .unwrap();
    let event = Event::new(
        "event-runtime-outbox-recovery".to_string(),
        "User-Test".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        [
            (
                "context_id".to_string(),
                json!(crashed_runtime.identity().context_id),
            ),
            (
                "session_id".to_string(),
                json!("session-runtime-outbox-recovery"),
            ),
            (
                "client_message_id".to_string(),
                json!("client-runtime-outbox-recovery"),
            ),
            (
                "principal_id".to_string(),
                json!("principal-runtime-outbox-recovery"),
            ),
            ("text".to_string(), json!("recover this message")),
        ]
        .into_iter()
        .collect(),
    );
    assert!(matches!(
        crashed_runtime
            .inner
            .store
            .claim_message(
                "session-runtime-outbox-recovery",
                "client-runtime-outbox-recovery",
                &event,
                MessageDispatchMode::FollowUp,
            )
            .await
            .unwrap(),
        MessageClaim::Accepted { .. }
    ));
    assert_eq!(
        crashed_runtime
            .inner
            .store
            .list_context_thread_signals(&crashed_runtime.identity().context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == event.id)
            .count(),
        1
    );
    drop(crashed_runtime);

    // Simulate process B: startup admission must consume the already-durable Signal into one
    // Activation and complete the ordinary reply path without another user input.
    let recovered_runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered_runtime.subscribe("chat/reply", 8);
    recovered_runtime.start().await.unwrap();
    // Startup recovery admits the durable Signal before the reply can be emitted. Preserve a
    // finite failure bound while leaving
    // headroom for SQLite contention in the full parallel test suite.
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload.get("text").and_then(|value| value.as_str()),
        Some("runtime-ok")
    );
}

#[tokio::test]
async fn runtime_restart_materializes_a_pre_routed_consecutive_message_batch() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let tool_policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };

    // Commit two consecutive messages without starting the Runtime. The
    // second Signal is atomically routed onto the first message's pending
    // DialogueTurn, before EventBus has materialized any Activation.
    let crashed_runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    crashed_runtime
        .ensure_agent(NewAgent {
            id: crashed_runtime.identity().agent_id.clone(),
            title: "Pre-routed batch recovery agent".to_string(),
            root_context_id: crashed_runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_context(NewCognitiveContext {
            id: crashed_runtime.identity().context_id.clone(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            title: "Pre-routed batch recovery context".to_string(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_session(NewSession {
            id: "session-pre-routed-batch-recovery".to_string(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            context_id: crashed_runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Pre-routed batch recovery session".to_string(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    crashed_runtime
        .inner
        .store
        .ensure_principal(NewPrincipal {
            id: "principal-pre-routed-batch-recovery".to_string(),
            provider_id: "runtime-test".to_string(),
            assurance: "test".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    crashed_runtime
        .inner
        .store
        .bind_session_principal(
            "session-pre-routed-batch-recovery",
            "principal-pre-routed-batch-recovery",
        )
        .await
        .unwrap();

    let message = |suffix: &str| {
        Event::new(
            format!("event-pre-routed-batch-{suffix}"),
            "User-Test".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            [
                (
                    "context_id".to_string(),
                    json!(crashed_runtime.identity().context_id),
                ),
                (
                    "session_id".to_string(),
                    json!("session-pre-routed-batch-recovery"),
                ),
                (
                    "client_message_id".to_string(),
                    json!(format!("client-pre-routed-batch-{suffix}")),
                ),
                (
                    "principal_id".to_string(),
                    json!("principal-pre-routed-batch-recovery"),
                ),
                ("text".to_string(), json!(format!("message {suffix}"))),
            ]
            .into_iter()
            .collect(),
        )
    };
    let first = message("first");
    let second = message("second");
    for (client_message_id, event) in [
        ("client-pre-routed-batch-first", &first),
        ("client-pre-routed-batch-second", &second),
    ] {
        assert!(matches!(
            crashed_runtime
                .inner
                .store
                .claim_message(
                    "session-pre-routed-batch-recovery",
                    client_message_id,
                    event,
                    MessageDispatchMode::Interrupt,
                )
                .await
                .unwrap(),
            MessageClaim::Accepted { .. }
        ));
    }
    let signals = crashed_runtime
        .inner
        .store
        .list_context_thread_signals(&crashed_runtime.identity().context_id, None)
        .await
        .unwrap();
    let first_signal = signals
        .iter()
        .find(|signal| signal.event_id == first.id)
        .unwrap();
    let second_signal = signals
        .iter()
        .find(|signal| signal.event_id == second.id)
        .unwrap();
    assert_eq!(first_signal.thread_id, second_signal.thread_id);
    assert!(signals
        .iter()
        .all(|signal| signal.status == crate::memory::ThreadSignalStatus::Pending));
    let durable_thread_id = first_signal.thread_id.clone();
    let candidate = crashed_runtime
        .inner
        .store
        .ensure_thread(crate::memory::NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: crate::memory::stable_thread_id(&second.id),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            context_id: crashed_runtime.identity().context_id.clone(),
            session_id: "session-pre-routed-batch-recovery".to_string(),
            initiating_principal_id: Some("principal-pre-routed-batch-recovery".to_string()),
            root_turn_id: second.id.clone(),
            kind: crate::memory::ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::runtime("dialogue-router"),
        })
        .await
        .unwrap();
    let materialized = crashed_runtime
        .inner
        .store
        .claim_thread_signal_batch(
            crate::memory::NewThreadSignal {
                id: crate::memory::stable_thread_signal_id(&second.id),
                thread_id: candidate.id,
                thread_generation: candidate.generation,
                event_id: second.id.clone(),
                principal_id: Some("principal-pre-routed-batch-recovery".to_string()),
                sequence: second_signal.sequence,
                kind: second.topic.clone(),
                parent_activation_id: None,
            },
            crate::memory::NewThreadActivation {
                id: crate::memory::stable_thread_activation_id(&second.id),
                agent_id: crashed_runtime.identity().agent_id.clone(),
                context_id: crashed_runtime.identity().context_id.clone(),
                session_id: "session-pre-routed-batch-recovery".to_string(),
                initiating_principal_id: Some("principal-pre-routed-batch-recovery".to_string()),
                trigger_event_id: second.id.clone(),
                trigger_sequence: second_signal.sequence,
                trigger_kind: second.topic.clone(),
                parent_activation_id: None,
                root_turn_id: second.id.clone(),
            },
            crate::memory::DEFAULT_THREAD_SIGNAL_BATCH_LIMIT,
        )
        .await
        .expect("a pre-routed Signal must adopt its durable Thread route")
        .expect("the durable pending batch must materialize one Activation");
    assert_eq!(materialized.root_turn_id, first.id);
    assert_eq!(materialized.trigger_event_id, second.id);
    assert!(crashed_runtime
        .inner
        .store
        .get_thread_by_root(&second.id)
        .await
        .unwrap()
        .is_none());
    drop(crashed_runtime);

    let recovered_runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered_runtime.subscribe("chat/reply", 4);
    recovered_runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .expect("the durable consecutive batch must materialize without a route mismatch")
        .unwrap();
    assert_eq!(reply.payload["text"], "runtime-ok");

    let activations = recovered_runtime
        .inner
        .store
        .list_context_thread_activations(&recovered_runtime.identity().context_id, true)
        .await
        .unwrap();
    let activation = activations
        .iter()
        .find(|activation| activation.trigger_event_id == second.id)
        .expect("the newest Event remains the unique Activation trigger");
    let claimed = recovered_runtime
        .inner
        .store
        .list_activation_signals(&activation.id)
        .await
        .unwrap();
    assert_eq!(
        claimed
            .iter()
            .map(|signal| signal.event_id.as_str())
            .collect::<Vec<_>>(),
        vec![first.id.as_str(), second.id.as_str()]
    );
    assert_eq!(
        activation.root_turn_id,
        recovered_runtime
            .inner
            .store
            .get_thread(&durable_thread_id)
            .await
            .unwrap()
            .unwrap()
            .root_turn_id
    );
    assert!(
        recovered_runtime
            .inner
            .store
            .get_thread_by_root(&second.id)
            .await
            .unwrap()
            .is_none(),
        "the discarded Event-derived candidate Thread must not remain as an orphan"
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), replies.recv())
            .await
            .is_err(),
        "one durable Signal batch must produce exactly one reply"
    );
}

#[tokio::test]
async fn runtime_restart_dispatches_a_committed_session_signal_once() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let tool_policy = RuntimeToolPolicy {
        context_only: true,
        coding_eval: true,
    };

    let crashed_runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    crashed_runtime
        .ensure_agent(NewAgent {
            id: crashed_runtime.identity().agent_id.clone(),
            title: "Session Signal recovery agent".to_string(),
            root_context_id: crashed_runtime.identity().context_id.clone(),
        })
        .await
        .unwrap();
    crashed_runtime
        .ensure_context(NewCognitiveContext {
            id: crashed_runtime.identity().context_id.clone(),
            agent_id: crashed_runtime.identity().agent_id.clone(),
            title: "Session Signal recovery context".to_string(),
        })
        .await
        .unwrap();
    for session_id in [
        "session-signal-recovery-source",
        "session-signal-recovery-target",
    ] {
        crashed_runtime
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: crashed_runtime.identity().agent_id.clone(),
                context_id: crashed_runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    let event = Event::new(
        "event-session-signal-recovery".to_string(),
        "Agent-SessionSignal".to_string(),
        crate::event::TYPE_SESSION_SIGNAL.to_string(),
        "chat/session_signal".to_string(),
        json!({
            "agent_id": crashed_runtime.identity().agent_id,
            "context_id": crashed_runtime.identity().context_id,
            "session_id": "session-signal-recovery-target",
            "principal_id": crashed_runtime.identity().principal_id,
            "source_context_id": crashed_runtime.identity().context_id,
            "source_session_id": "session-signal-recovery-source",
            "source_thread_id": "thread-session-signal-recovery-source",
            "source_activation_id": "activation-session-signal-recovery-source",
            "source_attempt_id": "attempt-session-signal-recovery-source",
            "source_root_turn_id": "root-session-signal-recovery-source",
            "source_trigger_event_id": "trigger-session-signal-recovery-source",
            "correlation_id": "event-session-signal-recovery",
            "dedupe_id": "event-session-signal-recovery",
            "text": "recover this internal coordination message",
            "cross_context": false
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    assert!(matches!(
        crashed_runtime
            .inner
            .store
            .claim_session_signal(&event)
            .await
            .unwrap(),
        crate::memory::SessionSignalClaim::Accepted { .. }
    ));
    drop(crashed_runtime);

    let recovered_runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
        .database_path(database.path().to_string_lossy())
        .tool_policy(tool_policy)
        .build()
        .await
        .unwrap();
    let mut replies = recovered_runtime.subscribe("chat/reply", 4);
    recovered_runtime.start().await.unwrap();
    let reply = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.payload["session_id"],
        "session-signal-recovery-target"
    );
    assert_eq!(reply.payload["text"], "runtime-ok");
    assert_eq!(
        recovered_runtime
            .inner
            .store
            .list_context_thread_signals(&recovered_runtime.identity().context_id, None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == event.id)
            .count(),
        1
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), replies.recv())
            .await
            .is_err(),
        "one durable Session Signal must produce exactly one target Activation reply"
    );
}

#[tokio::test]
async fn live_session_signal_is_symmetric_and_runs_target_concurrently() {
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    // White-box fixture asserts session_signal is advertised on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    let client = Arc::new(SessionSignalCoordinationClient {
        target_started: tokio::sync::Notify::new(),
        observed_concurrent_target: AtomicBool::new(false),
        source_initial_calls: AtomicU64::new(0),
        source_continuation_calls: AtomicU64::new(0),
        source_reply_calls: AtomicU64::new(0),
        target_initial_calls: AtomicU64::new(0),
        target_continuation_calls: AtomicU64::new(0),
    });
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: true,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    for session_id in ["session-signal-live-a", "session-signal-live-b"] {
        runtime
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }
    let source = runtime.session("session-signal-live-a");
    let mut replies = runtime.subscribe("chat/reply", 8);
    source
        .send(
            "start-session-coordination",
            "User-Test",
            Some("client-session-signal-live".to_string()),
        )
        .await
        .unwrap();

    let mut received = std::collections::HashSet::new();
    let completed = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while received.len() < 3 {
            let reply = replies.recv().await.unwrap();
            let session_id = reply.payload["session_id"].as_str().unwrap();
            let text = reply.payload["text"].as_str().unwrap();
            received.insert((session_id.to_string(), text.to_string()));
        }
    })
    .await;
    assert!(
        completed.is_ok(),
        "Session Signal live flow timed out: received={received:?}, source_initial={}, source_continuation={}, source_reply={}, target_initial={}, target_continuation={}",
        client.source_initial_calls.load(Ordering::SeqCst),
        client.source_continuation_calls.load(Ordering::SeqCst),
        client.source_reply_calls.load(Ordering::SeqCst),
        client.target_initial_calls.load(Ordering::SeqCst),
        client.target_continuation_calls.load(Ordering::SeqCst),
    );
    assert!(received.contains(&(
        "session-signal-live-a".to_string(),
        "source-finished".to_string()
    )));
    assert!(received.contains(&(
        "session-signal-live-b".to_string(),
        "target-finished".to_string()
    )));
    assert!(received.contains(&(
        "session-signal-live-a".to_string(),
        "source-received-result".to_string()
    )));
    assert!(client.observed_concurrent_target.load(Ordering::SeqCst));
    assert_eq!(client.source_initial_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.source_continuation_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.source_reply_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.target_initial_calls.load(Ordering::SeqCst), 1);
    assert_eq!(client.target_continuation_calls.load(Ordering::SeqCst), 1);

    let signals = runtime
        .query_events(QueryFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            topic: Some("chat/session_signal".to_string()),
            top_k: Some(8),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(signals.len(), 2);
    let a_to_b = signals
        .iter()
        .find(|event| {
            event.payload["source_session_id"] == "session-signal-live-a"
                && event.payload["session_id"] == "session-signal-live-b"
        })
        .unwrap();
    let b_to_a = signals
        .iter()
        .find(|event| {
            event.payload["source_session_id"] == "session-signal-live-b"
                && event.payload["session_id"] == "session-signal-live-a"
        })
        .unwrap();
    assert_eq!(b_to_a.payload["reply_to_event_id"], a_to_b.id);
    assert_eq!(
        b_to_a.payload["correlation_id"],
        a_to_b.payload["correlation_id"]
    );
}

struct RequestSecretLlmClient {
    calls: AtomicU64,
    tool_result: Arc<std::sync::Mutex<Option<String>>>,
}

#[async_trait::async_trait]
impl Client for RequestSecretLlmClient {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        if call == 0 {
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "call-request-secret-1".to_string(),
                    r#type: "function".to_string(),
                    func_name: crate::approval::REQUEST_SECRET_TOOL_NAME.to_string(),
                    arguments: serde_json::json!({
                        "name": "DEMO_SERVICE_KEY",
                        "reason": "Need Demo API key to continue",
                        "label": "Demo Service Key",
                        "kind": "api_key",
                        "suggested_scope": "session",
                        "replace_existing": false
                    })
                    .to_string(),
                }],
            });
        }
        if let Some(tool_msg) = messages.iter().rev().find(|m| m.role == "tool") {
            *self.tool_result.lock().unwrap() = Some(tool_msg.content.clone());
        }
        Ok(Response {
            content: "done".to_string(),
            tool_calls: Vec::new(),
        })
    }
}

#[tokio::test]
async fn request_secret_always_pends_human_without_lease_even_in_full_access_and_auto_review() {
    for (label, local_enabled, save_secret, approve) in [
        ("full_access_auto_review_provided", true, true, true),
        ("cloud_runtime_host_only_missing", false, false, true),
        ("denied", true, false, false),
    ] {
        let database = TempSqliteDb::new().unwrap();
        let secret_dir = tempfile::tempdir().unwrap();
        let secret_store = Arc::new(
            crate::secret_store::SecretStore::new(
                secret_dir.path().join("managed-secrets.json"),
                Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                    secret_dir.path().join(".env"),
                )),
            )
            .unwrap(),
        );
        let tool_result = Arc::new(std::sync::Mutex::new(None));
        let client = Arc::new(RequestSecretLlmClient {
            calls: AtomicU64::new(0),
            tool_result: Arc::clone(&tool_result),
        });
        let mut config = AppConfig::default();
        config.permissions.mode = PermissionMode::FullAccess;
        config.permissions.reviewer = ReviewerKind::AutoReview;
        config.edge_execution.capability_leases_enabled = true;
        config.execution_targets.local_enabled = local_enabled;
        let runtime = MorphzRuntime::builder(config, client)
            .database_path(database.path().to_string_lossy())
            .secret_store(secret_store)
            .tool_policy(RuntimeToolPolicy {
                context_only: false,
                coding_eval: true,
            })
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: format!("session-request-secret-{label}"),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: format!("Request secret {label}"),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut requests = runtime.subscribe("runtime/approval_requested", 4);
        let mut replies = runtime.subscribe("chat/reply", 4);
        session
            .send(
                "Please call the demo service",
                "User-Test",
                Some(format!("client-{label}")),
            )
            .await
            .unwrap();
        let request = tokio::time::timeout(std::time::Duration::from_secs(4), requests.recv())
            .await
            .expect("request_secret must always emit approval_requested even under full_access")
            .unwrap();
        let approval_id = request.payload["approval_id"].as_str().unwrap().to_string();
        let pending = runtime
            .get_pending_approval(&approval_id)
            .await
            .unwrap()
            .expect("approval must be pending");
        assert_eq!(pending.status, crate::memory::ApprovalStatus::PendingHuman);
        assert!(pending.request.lease_offer.is_none());
        let meta = pending
            .request
            .secret_request
            .as_ref()
            .expect("secret_request metadata must be projected from job request");
        assert_eq!(meta.name, "DEMO_SERVICE_KEY");
        assert_eq!(meta.label.as_deref(), Some("Demo Service Key"));
        assert_eq!(meta.kind.as_deref(), Some("api_key"));
        assert_eq!(
            meta.suggested_scope,
            Some(crate::secret_store::SecretScopeKind::Session)
        );
        assert!(!meta.replace_existing);

        if save_secret {
            runtime
                .inner
                .secret_store
                .put(
                    "DEMO_SERVICE_KEY",
                    "plaintext-secret-canary-42",
                    crate::secret_store::SecretScopeKind::Session,
                    Some(session.id().to_string()),
                )
                .unwrap();
        }

        let decision = if approve {
            ApprovalDecision::AllowOnce {
                rationale: "human supplied secret".to_string(),
                risk_tags: vec!["human-approved".to_string()],
            }
        } else {
            ApprovalDecision::Deny {
                rationale: "human denied secret".to_string(),
                risk_tags: vec!["human-denied".to_string()],
            }
        };
        runtime
            .decide_approval(&approval_id, decision)
            .await
            .unwrap();

        let _reply = tokio::time::timeout(std::time::Duration::from_secs(5), replies.recv())
            .await
            .expect("Turn must resume and reply after approval decision")
            .unwrap();
        let observed = tool_result.lock().unwrap().clone().unwrap_or_default();
        assert!(
            !observed.contains("plaintext-secret-canary-42"),
            "tool result must never contain plaintext secret"
        );
        if save_secret && approve {
            let parsed: serde_json::Value = serde_json::from_str(&observed).unwrap();
            let inner: serde_json::Value =
                serde_json::from_str(parsed["result"].as_str().expect("result JSON string"))
                    .unwrap();
            assert_eq!(inner["status"], "provided", "raw tool message: {observed}");
            assert_eq!(inner["name"], "DEMO_SERVICE_KEY");
        } else if approve {
            let parsed: serde_json::Value = serde_json::from_str(&observed).unwrap();
            let inner: serde_json::Value =
                serde_json::from_str(parsed["result"].as_str().expect("result JSON string"))
                    .unwrap();
            assert_eq!(inner["status"], "missing", "raw tool message: {observed}");
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn after_edits_waits_for_the_writer_and_resumes_the_original_batch() {
    struct WriteAndVerify {
        path: String,
        calls: AtomicU64,
    }
    #[async_trait::async_trait]
    impl Client for WriteAndVerify {
        async fn create_completion(
            &self,
            _: Vec<Message>,
            _: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            if self.calls.fetch_add(1, Ordering::SeqCst) > 0 {
                return Ok(text_response("batch-settled"));
            }
            Ok(Response {
                content: String::new(),
                tool_calls: vec![
                    ToolCallRepr {
                        id: "check".into(),
                        r#type: "function".into(),
                        func_name: "exec".into(),
                        arguments: json!({"command":"printf checked","after_edits":true})
                            .to_string(),
                    },
                    ToolCallRepr {
                        id: "writer".into(),
                        r#type: "function".into(),
                        func_name: "write".into(),
                        arguments: json!({"path":self.path,"mode":"create","content":"created"})
                            .to_string(),
                    },
                ],
            })
        }
    }

    for allow in [false, true] {
        let database = TempSqliteDb::new().unwrap();
        let work = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = outside.path().canonicalize().unwrap().join("new.txt");
        let client = Arc::new(WriteAndVerify {
            path: path.display().to_string(),
            calls: AtomicU64::new(0),
        });
        let mut config = AppConfig::default();
        config.permissions.workspace_root = work.path().display().to_string();
        config.permissions.mode = PermissionMode::Custom;
        config.permissions.reviewer = ReviewerKind::User;
        config.permissions.read_only_outside_workspace = false;
        config.orchestrator.session_posture.enabled = false;
        let runtime = MorphzRuntime::builder(config, client.clone())
            .database_path(database.path().to_string_lossy())
            .tool_policy(RuntimeToolPolicy {
                context_only: false,
                coding_eval: true,
            })
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let session = runtime
            .ensure_session(NewSession {
                id: "ordered-approval".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Edit approval".into(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut approvals = runtime.subscribe("runtime/approval_requested", 4);
        let mut replies = runtime.subscribe("chat/reply", 4);
        session
            .send("write and check", "User-Test", Some("ordered".into()))
            .await
            .unwrap();
        let timeout = std::time::Duration::from_secs(8);
        let request = tokio::time::timeout(timeout, approvals.recv())
            .await
            .unwrap()
            .unwrap();
        let approval = request.payload["approval_id"].as_str().unwrap();
        let jobs = || {
            runtime
                .inner
                .store
                .list_execution_jobs(crate::memory::ExecutionJobFilter {
                    session_id: Some(session.id.clone()),
                    include_terminal: true,
                    ..Default::default()
                })
        };
        tokio::time::timeout(timeout, async {
            loop {
                let pending = jobs().await.unwrap();
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0].tool_name, "write");
                if runtime
                    .inner
                    .store
                    .get_thread_activation_approval_wait(&pending[0].activation_id)
                    .await
                    .unwrap()
                    .is_some()
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the original batch must suspend without creating the check Job");
        assert!(!path.exists());
        assert_eq!(client.calls.load(Ordering::SeqCst), 1);
        let decision = if allow {
            ApprovalDecision::AllowOnce {
                rationale: "approved fixture".into(),
                risk_tags: vec![],
            }
        } else {
            ApprovalDecision::Deny {
                rationale: "denied fixture".into(),
                risk_tags: vec![],
            }
        };
        runtime.decide_approval(approval, decision).await.unwrap();
        let reply = tokio::time::timeout(timeout, replies.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply.payload["text"], "batch-settled");
        let completed = jobs().await.unwrap();
        assert_eq!(completed.len(), if allow { 2 } else { 1 });
        assert_eq!(path.exists(), allow);
        if allow {
            assert!(completed
                .iter()
                .all(|job| job.status == crate::memory::ExecutionJobStatus::Succeeded));
        }
        assert_eq!(client.calls.load(Ordering::SeqCst), 2);
    }
}
