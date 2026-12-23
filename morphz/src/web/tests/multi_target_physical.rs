//! Same-machine, two logical Target acceptance. The HTTP handlers, Edge
//! workers, physical tools, Job store and Artifact relay are production code;
//! only the provider's deterministic choices are synthetic.

use super::*;
use crate::artifact::{
    ArtifactLocation, ArtifactOverwritePolicy, ArtifactTransferReceipt, ArtifactTransferRequest,
};
use crate::edge_node::{
    generate_device_identity, EdgeGatewayClient, EdgeNodeAdvertisement, EdgeNodeCredentials,
    EdgeNodeWorker, EdgeWorkerConfig,
};
use crate::llm::{ModelAttemptBinding, ToolCallRepr};
use crate::memory::{ExecutionJobFilter, ExecutionJobStatus, ExecutionTargetKind, RuntimeStore};
use crate::permission::PermissionMode;
use crate::runtime::SessionMessageOptions;
use crate::sdk::{CreateNodePairingCodeCommand, PairExecutionNodeCommand};
use futures_util::FutureExt;
use sha2::{Digest, Sha256};
use std::panic::AssertUnwindSafe;
use std::time::Duration;

struct PhysicalTargetClient {
    workspaces: BTreeMap<String, PathBuf>,
    calls: Mutex<BTreeMap<String, usize>>,
    ingress: tokio::sync::Barrier,
    release: PathBuf,
}

#[async_trait::async_trait]
impl Client for PhysicalTargetClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, crate::runtime::RuntimeError> {
        Err("this acceptance requires an actual session-bound provider request".into())
    }

    async fn create_completion_bound_stream(
        &self,
        binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _measurement: Option<PromptTokenCount>,
        _stream: ModelStreamSender,
    ) -> Result<Response, crate::runtime::RuntimeError> {
        let session_id = binding
            .request_session_id
            .as_deref()
            .ok_or("the provider request omitted its durable Session")?;
        let workspace = self
            .workspaces
            .get(session_id)
            .ok_or("an unexpected Session requested a model evaluation")?;
        let call = {
            let mut calls = self.calls.lock().unwrap();
            let next = calls.entry(session_id.to_string()).or_default();
            let call = *next;
            *next += 1;
            call
        };
        match call {
            0 => {
                assert!(tools.iter().any(|tool| tool.name == "eval"));
                self.ingress.wait().await;
                let marker = if session_id.ends_with("-a") { "a" } else { "b" };
                let release = self.release.to_string_lossy();
                let command = crate::tool::platform_test_shell_command(
                    format!(
                        "printf 'exec-{marker}' > exec.txt; touch started; \
                         while [ ! -f '{release}' ]; do sleep 0.02; done; \
                         printf 'multi-target-exec-{marker}'"
                    ),
                    format!(
                        "Set-Content -NoNewline exec.txt 'exec-{marker}'; \
                         New-Item -ItemType File started | Out-Null; \
                         while (!(Test-Path '{release}')) {{ Start-Sleep -Milliseconds 20 }}; \
                         [Console]::Write('multi-target-exec-{marker}')"
                    ),
                );
                let path = serde_json::to_string(&workspace.join("payload.txt"))?;
                let cwd = serde_json::to_string(workspace)?;
                let command = serde_json::to_string(&command)?;
                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![ToolCallRepr {
                        id: format!("mutate-{session_id}"),
                        r#type: "function".to_string(),
                        func_name: "eval".to_string(),
                        arguments: json!({
                            "program": format!(
                                "(eval (requires (tools write exec)) \
                                 (seq (bind created (call write (path {path}) \
                                 (content \"payload-{marker}\") (mode \"create\"))) \
                                 (call exec (command {command}) (cwd {cwd}) (wait_ms 20000))))"
                            )
                        })
                        .to_string(),
                    }],
                })
            }
            1 => {
                let marker = if session_id.ends_with("-a") { "a" } else { "b" };
                assert!(messages.iter().any(|message| {
                    message.role == "tool"
                        && message
                            .content
                            .contains(&format!("multi-target-exec-{marker}"))
                }));
                Ok(Response {
                    content: format!("physical-target-{marker}-complete"),
                    tool_calls: Vec::new(),
                })
            }
            _ => Err("a completed physical Target was evaluated again".into()),
        }
    }
}

struct AbortFixtureTasks(Vec<tokio::task::AbortHandle>);

impl Drop for AbortFixtureTasks {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

async fn exercise_two_physical_targets(store: Arc<dyn RuntimeStore>, root: &std::path::Path) {
    let workspaces = BTreeMap::from([
        ("session-physical-a".to_string(), root.join("node-a")),
        ("session-physical-b".to_string(), root.join("node-b")),
    ]);
    for workspace in workspaces.values() {
        tokio::fs::create_dir(workspace).await.unwrap();
    }
    let client = Arc::new(PhysicalTargetClient {
        workspaces: workspaces.clone(),
        calls: Mutex::new(BTreeMap::new()),
        ingress: tokio::sync::Barrier::new(2),
        release: root.join("release-both-execs"),
    });
    let mut config = AppConfig::default();
    if store.storage_backend_name() == "postgres" {
        config.storage.backend = crate::config::StorageBackend::Postgres;
    }
    config.permissions.mode = PermissionMode::FullAccess;
    // White-box fixture asserts eval is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    config.permissions.workspace_root = root.to_string_lossy().into_owned();
    config.execution_targets.local_enabled = false;
    config.edge_execution.reconcile_interval = crate::config::HumanDuration::from_secs(1);
    config.edge_execution.node_stale_after = crate::config::HumanDuration::from_secs(3);
    config.background_task.artifact_dir = root.join("relay").to_string_lossy().into_owned();
    let secrets = Arc::new(
        SecretStore::new(
            root.join("central-secrets.json"),
            Arc::new(WebTestSecretBackend::default()),
        )
        .unwrap(),
    );
    let runtime = MorphzRuntime::builder(config, client.clone())
        .store("isolated-physical-contract", Arc::clone(&store))
        .secret_store(secrets)
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let sdk = MorphzSdk::new(runtime.clone());
    let gateway_token = api_id("physical-gateway");
    let (broadcast_tx, _) = broadcast::channel(16);
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: sdk.clone(),
        broadcast_tx,
        auth_token: Some(api_id("physical-operator")),
        gateway_token: Some(gateway_token.clone()),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "physical-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    // Mount existing authenticated production handlers, not fake Edge ACKs.
    let router = Router::new()
        .route("/api/edge/nodes", get(handle_list_execution_nodes))
        .route("/api/execution-targets", get(handle_list_execution_targets))
        .route(
            "/api/execution-targets/:target_id",
            get(handle_inspect_execution_target),
        )
        .route("/api/sessions", post(handle_create_session))
        .route(
            "/api/sessions/:session_id/messages",
            post(handle_send_message),
        )
        .route("/api/edge/pair", post(handle_pair_execution_node))
        .route(
            "/api/edge/nodes/:node_id/challenge",
            post(handle_create_execution_node_challenge),
        )
        .route(
            "/api/edge/nodes/:node_id/connect",
            post(handle_connect_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/heartbeat",
            post(handle_heartbeat_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/claim",
            post(handle_claim_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
            post(handle_heartbeat_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/output",
            post(handle_append_edge_command_output),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/finish",
            post(handle_finish_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/escalate-approval",
            post(handle_escalate_edge_command_approval),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/artifact/download",
            get(handle_download_edge_artifact),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/artifact/upload",
            get(handle_inspect_edge_artifact_upload).put(handle_upload_edge_artifact),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mut tasks = AbortFixtureTasks(vec![server.abort_handle()]);
    let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut sessions = Vec::new();
    let mut workers = Vec::new();
    for (session_id, workspace) in &workspaces {
        let marker = if session_id.ends_with("-a") { "a" } else { "b" };
        let target_id = format!("target-physical-{marker}");
        let device = generate_device_identity().unwrap();
        let gateway = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
        let code = sdk
            .create_node_pairing_code(
                &principal_id,
                CreateNodePairingCodeCommand {
                    expires_in_seconds: 60,
                },
            )
            .await
            .unwrap();
        let node = gateway
            .pair(PairExecutionNodeCommand {
                code: code.code,
                node_id: None,
                name: format!("Isolated physical node {marker}"),
                device_key_fingerprint: device.fingerprint.clone(),
                device_public_key: device.public_key.clone(),
                protocol_version: 1,
                platform: Some("same-machine-test".into()),
                capabilities: vec!["write".into(), "exec".into(), "transfer".into()],
                metadata: json!({"test": "two-physical-targets"}),
            })
            .await
            .unwrap()
            .node;
        let credentials = EdgeNodeCredentials {
            server_url: format!("http://{address}"),
            node_id: node.id.clone(),
            device_key_fingerprint: device.fingerprint,
            device_public_key: device.public_key,
            device_private_key_pkcs8: device.private_key_pkcs8,
        };
        credentials
            .save(&workspace.join("edge-credential.json"))
            .unwrap();
        let mut config = AppConfig::default();
        config.permissions.mode = PermissionMode::FullAccess;
        config.permissions.workspace_root = workspace.to_string_lossy().into_owned();
        config.background_task.artifact_dir =
            workspace.join("artifacts").to_string_lossy().into_owned();
        let node_runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient::default()))
            .database_path(workspace.join("edge.sqlite").to_string_lossy())
            .secret_store(Arc::new(
                SecretStore::new(
                    workspace.join("secrets.json"),
                    Arc::new(WebTestSecretBackend::default()),
                )
                .unwrap(),
            ))
            .build()
            .await
            .unwrap();
        let advertisement = EdgeNodeAdvertisement {
            platform: Some("same-machine-test".into()),
            capabilities: vec!["write".into(), "exec".into(), "transfer".into()],
            metadata: json!({"test": "two-physical-targets"}),
            targets: vec![ExecutionTargetRegistration {
                id: target_id.clone(),
                owner_principal_id: Some(principal_id.clone()),
                provider_node_id: Some(node.id.clone()),
                kind: ExecutionTargetKind::EdgeNode,
                name: format!("Physical Target {marker}"),
                status: ExecutionTargetStatus::Online,
                platform: Some("same-machine-test".into()),
                workspace_root: Some(workspace.to_string_lossy().into_owned()),
                capabilities: vec!["write".into(), "exec".into(), "transfer".into()],
                metadata: json!({"test": "two-physical-targets"}),
                policy_digest: node_runtime.execution_policy_digest(),
                last_seen_at: Some(Utc::now()),
            }],
        };
        let worker = EdgeNodeWorker::new(
            gateway,
            credentials,
            advertisement,
            node_runtime,
            EdgeWorkerConfig {
                worker_id: format!("physical-worker-{marker}"),
                lease_seconds: 30,
                claim_wait_seconds: 1,
                heartbeat_interval: Duration::from_millis(50),
                lock_workspace: false,
            },
        );
        worker.advertise().await.unwrap();
        let worker_shutdown = shutdown_rx.clone();
        let worker =
            tokio::spawn(async move { worker.run_until_shutdown(worker_shutdown).await.unwrap() });
        tasks.0.push(worker.abort_handle());
        workers.push(worker.abort_handle());
        let session = runtime
            .ensure_session(NewSession {
                id: session_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: format!("Physical work {marker}"),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        sessions.push((session, target_id, node.id));
    }
    let (a, b) = (&sessions[0], &sessions[1]);
    let base = format!("http://{address}");
    let human_client = |principal: &str| {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {gateway_token}").parse().unwrap(),
        );
        headers.insert("x-morphz-principal", principal.parse().unwrap());
        reqwest::Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    };
    let owner = human_client(&principal_id);
    let nodes: Value = owner
        .get(format!("{base}/api/edge/nodes"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nodes["nodes"].as_array().unwrap().len(), 2);
    for (_, _, node_id) in &sessions {
        assert!(nodes["nodes"].as_array().unwrap().iter().any(|node| {
            node["id"] == *node_id
                && node["owner_principal_id"] == principal_id
                && node["status"] == "online"
        }));
    }
    let targets: Value = owner
        .get(format!("{base}/api/execution-targets"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    for (_, target_id, node_id) in &sessions {
        assert!(targets["targets"].as_array().unwrap().iter().any(|target| {
            target["id"] == *target_id
                && target["provider_node_id"] == *node_id
                && target["owner_principal_id"] == principal_id
                && target["status"] == "online"
        }));
    }
    assert_eq!(
        reqwest::get(format!("{base}/api/edge/nodes"))
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    let foreign = human_client("physical-foreign-human");
    for (path, collection) in [
        ("/api/edge/nodes", "nodes"),
        ("/api/execution-targets", "targets"),
    ] {
        let body: Value = foreign
            .get(format!("{base}{path}"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let entries = body[collection].as_array().unwrap();
        if collection == "nodes" {
            assert!(entries.is_empty());
        } else {
            // Runtime-global Targets are deliberately public directory entries;
            // this identity must not see either private paired Target.
            assert!(entries.iter().all(|entry| {
                entry["owner_principal_id"].is_null() && entry["id"] != a.1 && entry["id"] != b.1
            }));
        }
    }
    for (_, target_id, _) in &sessions {
        assert_eq!(
            foreign
                .get(format!("{base}/api/execution-targets/{target_id}"))
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::FORBIDDEN
        );
    }
    let foreign_session = foreign
        .post(format!("{base}/api/sessions"))
        .json(&json!({
            "id": "session-physical-foreign",
            "mount": {"type": "new_blank_context", "context_id": "context-physical-foreign"}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_session.status(), reqwest::StatusCode::CREATED);
    let rejected = foreign
        .post(format!(
            "{base}/api/sessions/session-physical-foreign/messages"
        ))
        .json(&json!({
            "text": "mutate the foreign target", "target_id": a.1,
            "client_message_id": "physical-forbidden-input"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(runtime
        .list_execution_jobs(ExecutionJobFilter {
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    assert!(client.calls.lock().unwrap().is_empty());
    let (receipt_a, receipt_b) = tokio::join!(
        a.0.send_as_principal_with_options(
            "mutate Target a",
            "Test-Human",
            principal_id.clone(),
            Some("physical-input-a".into()),
            SessionMessageOptions {
                target_id: Some(a.1.clone()),
                ..Default::default()
            }
        ),
        b.0.send_as_principal_with_options(
            "mutate Target b",
            "Test-Human",
            principal_id.clone(),
            Some("physical-input-b".into()),
            SessionMessageOptions {
                target_id: Some(b.1.clone()),
                ..Default::default()
            }
        ),
    );
    let receipts = [receipt_a.unwrap(), receipt_b.unwrap()];
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let jobs = runtime
                .list_execution_jobs(ExecutionJobFilter {
                    include_terminal: true,
                    ..Default::default()
                })
                .await
                .unwrap();
            let running = jobs
                .iter()
                .filter(|job| job.tool_name == "exec" && job.status == ExecutionJobStatus::Running)
                .count();
            if running == 2
                && workspaces
                    .values()
                    .all(|workspace| workspace.join("started").is_file())
            {
                assert!(jobs
                    .iter()
                    .filter(|job| job.tool_name == "exec")
                    .all(|job| job.side_effect_started_at.is_some()));
                break;
            }
            assert!(
                jobs.iter().all(|job| !matches!(
                    job.status,
                    ExecutionJobStatus::Failed | ExecutionJobStatus::Lost
                )),
                "physical Jobs failed: {jobs:#?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("both real exec Jobs must overlap before release");
    tokio::fs::write(&client.release, "release").await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let jobs = runtime
                .list_execution_jobs(ExecutionJobFilter {
                    include_terminal: true,
                    ..Default::default()
                })
                .await
                .unwrap();
            if jobs.len() == 4
                && jobs.iter().all(|job| {
                    job.status == ExecutionJobStatus::Succeeded && job.result_event_id.is_some()
                })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("write and exec must produce four actual durable successful Jobs");
    for (index, (session, target, node)) in sessions.iter().enumerate() {
        let thread = store
            .get_thread_by_root(&receipts[index].event_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(thread.target_id.as_deref(), Some(target.as_str()));
        let jobs = runtime
            .list_execution_jobs(ExecutionJobFilter {
                session_id: Some(session.id().into()),
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(jobs.len(), 2);
        for job in &jobs {
            assert_eq!(job.target_id, *target);
            assert_eq!(job.thread_id, thread.id);
            assert_eq!(
                job.initiating_principal_id.as_deref(),
                Some(principal_id.as_str())
            );
            let command = store.get_edge_command(&job.id).await.unwrap().unwrap();
            assert_eq!(command.provider_node_id, *node);
            assert_eq!(command.target_id, *target);
            assert_eq!(command.status, crate::memory::EdgeCommandStatus::Succeeded);
        }
        let workspace = &workspaces[session.id()];
        let marker = if index == 0 { "a" } else { "b" };
        assert_eq!(
            tokio::fs::read_to_string(workspace.join("payload.txt"))
                .await
                .unwrap(),
            format!("payload-{marker}")
        );
        assert_eq!(
            tokio::fs::read_to_string(workspace.join("exec.txt"))
                .await
                .unwrap(),
            format!("exec-{marker}")
        );
    }
    let source = workspaces["session-physical-a"].join("payload.txt");
    let destination = workspaces["session-physical-b"].join("from-a.txt");
    let digest = format!("sha256:{:x}", Sha256::digest(b"payload-a"));
    let request = ArtifactTransferRequest {
        transfer_id: "physical-target-explicit-transfer".into(),
        source: ArtifactLocation {
            target_id: a.1.clone(),
            workspace_identity: None,
            path: source.to_string_lossy().into_owned(),
        },
        destination: ArtifactLocation {
            target_id: b.1.clone(),
            workspace_identity: None,
            path: destination.to_string_lossy().into_owned(),
        },
        overwrite: ArtifactOverwritePolicy::Deny,
        expected_source_digest: Some(digest.clone()),
        media_type: Some("text/plain".into()),
        origin: None,
    };
    let transfer = runtime
        .submit_artifact_transfer(&principal_id, a.0.id(), request.clone())
        .await
        .unwrap();
    let terminal = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let job = runtime
                .get_execution_job(&transfer.job.id)
                .await
                .unwrap()
                .unwrap();
            if job.status.is_terminal() {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        terminal.status,
        ExecutionJobStatus::Succeeded,
        "real Edge relay failed: {terminal:#?}"
    );
    let bytes = tokio::fs::read(&destination).await.unwrap();
    assert_eq!(bytes, b"payload-a");
    assert_eq!(format!("sha256:{:x}", Sha256::digest(&bytes)), digest);
    let outputs = store
        .query(QueryFilter {
            event_id: terminal.result_event_id.clone(),
            top_k: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(outputs.len(), 1);
    let output = &outputs[0];
    assert_eq!(output.payload["tool_status"], "success");
    let persisted_receipt: ArtifactTransferReceipt =
        serde_json::from_str(output.payload["text"].as_str().unwrap()).unwrap();
    persisted_receipt.validate_against(&request).unwrap();
    assert_eq!(persisted_receipt.source.location, request.source);
    assert_eq!(persisted_receipt.destination.location, request.destination);
    assert_eq!(persisted_receipt.transport, "edge_relay_channel");
    assert_eq!(persisted_receipt.bytes_transferred, bytes.len() as u64);
    assert_eq!(
        persisted_receipt.source.content_digest.as_deref(),
        Some(digest.as_str())
    );
    assert_eq!(
        persisted_receipt.destination.content_digest.as_deref(),
        Some(digest.as_str())
    );
    let routes = crate::execution_target::artifact_transfer_routes_from_job(&terminal).unwrap();
    assert_eq!(routes.source.target_id, a.1);
    assert_eq!(
        routes.source.provider_node_id.as_deref(),
        Some(a.2.as_str())
    );
    assert_eq!(routes.destination.target_id, b.1);
    assert_eq!(
        routes.destination.provider_node_id.as_deref(),
        Some(b.2.as_str())
    );
    let before = tokio::fs::metadata(&destination)
        .await
        .unwrap()
        .modified()
        .unwrap();
    let before_jobs = runtime
        .list_execution_jobs(ExecutionJobFilter {
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    // Exercise a real registry revision change deterministically, rather than
    // relying on a stale/online heartbeat race to expose retry rebinding.
    for (target_id, route) in [(&a.1, &routes.source), (&b.1, &routes.destination)] {
        let mut target = runtime
            .get_execution_target(target_id)
            .await
            .unwrap()
            .unwrap();
        let updated = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match runtime
                    .set_execution_target_status(
                        target_id,
                        target.revision,
                        crate::memory::ExecutionTargetStatus::Online,
                    )
                    .await
                    .unwrap()
                {
                    crate::memory::ExecutionTargetMutation::Updated(updated) => break updated,
                    crate::memory::ExecutionTargetMutation::Conflict { current } => {
                        target = current
                    }
                    crate::memory::ExecutionTargetMutation::NotFound => {
                        panic!("the admitted Target disappeared")
                    }
                }
            }
        })
        .await
        .expect("the isolated Target revision update must commit");
        assert!(updated.revision > route.target_revision);
    }
    let replay = runtime
        .submit_artifact_transfer(&principal_id, a.0.id(), request)
        .await
        .unwrap();
    assert_eq!(replay.job.id, transfer.job.id);
    assert_eq!(replay.thread.id, transfer.thread.id);
    assert_eq!(replay.activation.id, transfer.activation.id);
    assert_eq!(replay.job.request, transfer.job.request);
    assert_eq!(
        crate::execution_target::artifact_transfer_routes_from_job(&replay.job).unwrap(),
        routes
    );
    assert_eq!(
        replay.request_event_sequence,
        transfer.request_event_sequence
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        tokio::fs::metadata(&destination)
            .await
            .unwrap()
            .modified()
            .unwrap(),
        before
    );
    assert_eq!(
        runtime
            .list_execution_jobs(ExecutionJobFilter {
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap()
            .len(),
        before_jobs.len()
    );
    assert_eq!(tokio::fs::read(&destination).await.unwrap(), bytes);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if client.calls.lock().unwrap().values().sum::<usize>() == 4 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(client
        .calls
        .lock()
        .unwrap()
        .values()
        .all(|count| *count == 2));
    // Stop only A's actual Worker. The existing configured reconciler must
    // expire its heartbeat without SQL status mutation; B remains connected.
    workers[0].abort();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let nodes: Value = owner
                .get(format!("{base}/api/edge/nodes"))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let targets: Value = owner
                .get(format!("{base}/api/execution-targets"))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let node_status = |id: &str, status: &str| {
                nodes["nodes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|node| node["id"] == id && node["status"] == status)
            };
            let target_status = |id: &str, status: &str| {
                targets["targets"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|target| target["id"] == id && target["status"] == status)
            };
            if node_status(&a.2, "offline")
                && node_status(&b.2, "online")
                && target_status(&a.1, "offline")
                && target_status(&b.1, "online")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("stopped Node A did not become offline while live Node B stayed online");
    eprintln!("PASS: authenticated Human HTTP discovery fences foreign reads/execution; stopping only Worker A expires its real heartbeat and exposes A offline, B online.");
    shutdown.send(true).unwrap();
    eprintln!("PASS: same-machine two real Target write/exec Jobs overlap; immutable target/node authority and files stay separate; explicit Edge relay digest/receipt and replay preserve the destination. Synthetic provider only.");
}

#[tokio::test]
async fn sqlite_two_targets_execute_physical_jobs_and_transfer_actual_bytes() {
    let root = tempfile::tempdir().unwrap();
    let store = Arc::new(
        SqliteStore::new(root.path().join("central.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    exercise_two_physical_targets(store, root.path()).await;
}

#[tokio::test]
async fn postgres_two_targets_execute_physical_jobs_and_transfer_actual_bytes_when_configured() {
    let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let schema = format!(
        "morphz_physical_targets_{}_{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap()
    );
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    // Assertions may panic after DDL or physical execution. Keep the cleanup
    // outside that unwind boundary, and never address another fixture's schema.
    let outcome = AssertUnwindSafe(async {
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let separator = if url.contains('?') { '&' } else { '?' };
        let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
        let store = Arc::new(
            crate::memory::postgres::PostgresStore::new(&scoped, 8)
                .await
                .unwrap(),
        );
        let exercise = AssertUnwindSafe(exercise_two_physical_targets(store.clone(), root.path()))
            .catch_unwind()
            .await;
        tokio::time::timeout(Duration::from_secs(10), store.pool().close())
            .await
            .expect("physical Target fixture pool did not close");
        if let Err(panic) = exercise {
            std::panic::resume_unwind(panic);
        }
    })
    .catch_unwind()
    .await;
    let cleanup = tokio::time::timeout(
        Duration::from_secs(10),
        sqlx::query(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE")).execute(&admin),
    )
    .await;
    let remaining = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1)",
    )
    .bind(&schema)
    .fetch_one(&admin)
    .await;
    admin.close().await;
    cleanup
        .expect("physical Target fixture schema cleanup timed out")
        .expect("physical Target fixture schema cleanup failed");
    assert!(!remaining.expect("could not verify physical Target fixture schema cleanup"));
    eprintln!("CLEANUP: removed only this fixture schema {schema}; both PostgreSQL pools closed.");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

struct BuiltinToolRoutingClient {
    turn: Mutex<usize>,
}

#[async_trait::async_trait]
impl Client for BuiltinToolRoutingClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, crate::runtime::RuntimeError> {
        Err("builtin tool target routing test requires session-bound completions".into())
    }

    async fn create_completion_bound_stream(
        &self,
        _binding: &ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _measurement: Option<PromptTokenCount>,
        _stream: ModelStreamSender,
    ) -> Result<Response, crate::runtime::RuntimeError> {
        let recall_tool = tools
            .iter()
            .find(|tool| tool.name == "recall")
            .expect("recall must be advertised when coding_eval is false");
        assert!(
            recall_tool.parameters["properties"].get("target").is_none(),
            "LogicalInline recall must not advertise physical target param"
        );
        let steer_tool = tools
            .iter()
            .find(|tool| tool.name == "steer")
            .expect("steer must be advertised");
        assert!(
            steer_tool.parameters["properties"].get("target").is_none(),
            "LogicalInline steer must not advertise physical target param"
        );
        let list_skills_tool = tools
            .iter()
            .find(|tool| tool.name == "list_skills")
            .expect("list_skills must be advertised when coding_eval is false");
        assert!(
            list_skills_tool.parameters["properties"]
                .get("target")
                .is_some(),
            "Physical TargetInspection list_skills must advertise target param"
        );

        let tool_envelope = |call_id: &str| -> Value {
            let message = messages
                .iter()
                .rev()
                .find(|message| {
                    message.role == "tool" && message.tool_call_id.as_deref() == Some(call_id)
                })
                .unwrap_or_else(|| panic!("missing tool receipt for {call_id}"));
            serde_json::from_str::<Value>(&message.content).unwrap_or_else(|error| {
                panic!(
                    "tool receipt for {call_id} was not valid JSON ({error}): {}",
                    message.content
                )
            })
        };

        let step = {
            let mut guard = self.turn.lock().unwrap();
            let current = *guard;
            *guard += 1;
            current
        };
        match step {
            0 => Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "call-list-default-edge".into(),
                    r#type: "function".into(),
                    func_name: "list_skills".into(),
                    arguments: "{}".into(),
                }],
            }),
            1 => {
                let envelope = tool_envelope("call-list-default-edge");
                assert_eq!(envelope["status"], "success", "envelope={envelope:?}");
                let parsed: Value =
                    serde_json::from_str(envelope["result"].as_str().unwrap()).unwrap();
                assert_eq!(parsed["status"], "ok");
                assert_eq!(parsed["target_id"], "edge-skill-1");
                assert_eq!(parsed["skills"][0]["name"], "pdf");
                assert_eq!(parsed["skills"][0]["target_id"], "edge-skill-1");
                assert!(parsed["scanned_roots"]
                    .as_array()
                    .is_some_and(|r| !r.is_empty()));

                Ok(Response {
                    content: String::new(),
                    tool_calls: vec![
                        ToolCallRepr {
                            id: "call-list-other-edge".into(),
                            r#type: "function".into(),
                            func_name: "list_skills".into(),
                            arguments: json!({"target": "edge-skill-2"}).to_string(),
                        },
                        ToolCallRepr {
                            id: "call-list-cloud-local".into(),
                            r#type: "function".into(),
                            func_name: "list_skills".into(),
                            arguments: json!({"target": "target-default"}).to_string(),
                        },
                        ToolCallRepr {
                            id: "call-inline-recall".into(),
                            r#type: "function".into(),
                            func_name: "recall".into(),
                            arguments: json!({"event_id": "evt-edge-recall-seed"}).to_string(),
                        },
                    ],
                })
            }
            2 => {
                let other_env = tool_envelope("call-list-other-edge");
                assert_eq!(other_env["status"], "success", "other_env={other_env:?}");
                let other_edge_out: Value =
                    serde_json::from_str(other_env["result"].as_str().unwrap()).unwrap();
                assert_eq!(other_edge_out["target_id"], "edge-skill-2");
                assert_eq!(other_edge_out["status"], "ok");
                assert_eq!(other_edge_out["skills"][0]["name"], "ocr");
                assert_eq!(other_edge_out["skills"][0]["target_id"], "edge-skill-2");

                let local_env = tool_envelope("call-list-cloud-local");
                assert_ne!(local_env["status"], "success", "local_env={local_env:?}");
                let local_result = local_env["result"].as_str().unwrap();
                assert!(
                    local_result.contains("target-default") && local_result.contains("disabled"),
                    "explicit target-default inspection while Cloud local is disabled must return explicit rejection, got: {local_env:?}"
                );

                let recall_env = tool_envelope("call-inline-recall");
                assert_eq!(recall_env["status"], "success", "recall_env={recall_env:?}");
                assert!(
                    recall_env["result"]
                        .as_str()
                        .unwrap()
                        .contains("EDGE_MEMORY_NEEDLE"),
                    "inline recall on an Edge-bound Session must find EDGE_MEMORY_NEEDLE with Runtime Context View manifest, got: {recall_env:?}"
                );
                Ok(Response {
                    content: "turn-1-verified".into(),
                    tool_calls: Vec::new(),
                })
            }
            3 => Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: "call-list-offline-edge".into(),
                    r#type: "function".into(),
                    func_name: "list_skills".into(),
                    arguments: json!({"target": "edge-skill-2"}).to_string(),
                }],
            }),
            4 => {
                let offline_env = tool_envelope("call-list-offline-edge");
                assert_ne!(
                    offline_env["status"], "success",
                    "offline_env={offline_env:?}"
                );
                assert!(
                    offline_env["result"].as_str().unwrap().contains("offline"),
                    "offline Edge list_skills must reject immediately, got: {offline_env:?}"
                );
                Ok(Response {
                    content: "turn-2-offline-verified".into(),
                    tool_calls: Vec::new(),
                })
            }
            _ => Err(format!("unexpected completion step {step}").into()),
        }
    }
}

#[tokio::test]
async fn edge_session_routes_list_skills_by_target_and_keeps_recall_inline() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let cloud_empty_skills = root.join("cloud-empty-skills");
    let edge1_workspace = root.join("edge1");
    let edge1_skills = root.join("edge1-skills");
    let edge2_workspace = root.join("edge2");
    let edge2_skills = root.join("edge2-skills");
    tokio::fs::create_dir_all(&cloud_empty_skills)
        .await
        .unwrap();
    tokio::fs::create_dir_all(edge1_skills.join("pdf"))
        .await
        .unwrap();
    tokio::fs::create_dir_all(edge2_skills.join("ocr"))
        .await
        .unwrap();
    tokio::fs::create_dir_all(&edge1_workspace).await.unwrap();
    tokio::fs::create_dir_all(&edge2_workspace).await.unwrap();
    tokio::fs::write(
        edge1_skills.join("pdf").join("SKILL.md"),
        "---\nname: pdf\ndescription: PDF Skill on Edge 1\n---\n",
    )
    .await
    .unwrap();
    tokio::fs::write(
        edge2_skills.join("ocr").join("SKILL.md"),
        "---\nname: ocr\ndescription: OCR Skill on Edge 2\n---\n",
    )
    .await
    .unwrap();

    let store = Arc::new(
        SqliteStore::new(root.join("central.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    let client = Arc::new(BuiltinToolRoutingClient {
        turn: Mutex::new(0),
    });
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.workspace_root = root.to_string_lossy().into_owned();
    // White-box fixture asserts steer is offered on Turn 1.
    config.orchestrator.session_posture.enabled = false;
    config.execution_targets.local_enabled = false;
    config.edge_execution.reconcile_interval = crate::config::HumanDuration::from_secs(1);
    config.edge_execution.node_stale_after = crate::config::HumanDuration::from_secs(2);
    config.background_task.artifact_dir = root.join("relay").to_string_lossy().into_owned();

    let runtime = MorphzRuntime::builder(config, client)
        .store(
            "builtin-routing-e2e",
            Arc::clone(&store) as Arc<dyn RuntimeStore>,
        )
        .secret_store(Arc::new(
            SecretStore::new(
                root.join("central-secrets.json"),
                Arc::new(WebTestSecretBackend::default()),
            )
            .unwrap(),
        ))
        .extra_tool(Arc::new(
            crate::tool::ListSkillsTool::new().with_roots_for_test(vec![cloud_empty_skills]),
        ))
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let sdk = MorphzSdk::new(runtime.clone());
    let (broadcast_tx, _) = broadcast::channel(16);
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: sdk.clone(),
        broadcast_tx,
        auth_token: Some(api_id("routing-operator")),
        gateway_token: Some(api_id("routing-gateway")),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "routing-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let router = Router::new()
        .route("/api/edge/pair", post(handle_pair_execution_node))
        .route(
            "/api/edge/nodes/:node_id/challenge",
            post(handle_create_execution_node_challenge),
        )
        .route(
            "/api/edge/nodes/:node_id/connect",
            post(handle_connect_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/heartbeat",
            post(handle_heartbeat_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/claim",
            post(handle_claim_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
            post(handle_heartbeat_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/output",
            post(handle_append_edge_command_output),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/finish",
            post(handle_finish_edge_command),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mut tasks = AbortFixtureTasks(vec![server.abort_handle()]);

    let mut _worker1_shutdown = None;
    let mut worker2_shutdown = None;
    for (idx, workspace, skills_root) in [
        (1usize, &edge1_workspace, edge1_skills),
        (2usize, &edge2_workspace, edge2_skills),
    ] {
        let target_id = format!("edge-skill-{idx}");
        let device = generate_device_identity().unwrap();
        let gateway = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
        let code = sdk
            .create_node_pairing_code(
                &principal_id,
                CreateNodePairingCodeCommand {
                    expires_in_seconds: 60,
                },
            )
            .await
            .unwrap();
        let node = gateway
            .pair(PairExecutionNodeCommand {
                code: code.code,
                node_id: None,
                name: format!("Skill Edge {idx}"),
                device_key_fingerprint: device.fingerprint.clone(),
                device_public_key: device.public_key.clone(),
                protocol_version: 1,
                platform: Some("linux-x86_64".into()),
                capabilities: vec!["list_skills".into(), "read".into(), "exec".into()],
                metadata: json!({"test": "list-skills-routing"}),
            })
            .await
            .unwrap()
            .node;
        let credentials = EdgeNodeCredentials {
            server_url: format!("http://{address}"),
            node_id: node.id.clone(),
            device_key_fingerprint: device.fingerprint,
            device_public_key: device.public_key,
            device_private_key_pkcs8: device.private_key_pkcs8,
        };
        let mut node_config = AppConfig::default();
        node_config.permissions.mode = PermissionMode::FullAccess;
        node_config.permissions.workspace_root = workspace.to_string_lossy().into_owned();
        node_config.background_task.artifact_dir =
            workspace.join("artifacts").to_string_lossy().into_owned();
        let node_runtime = MorphzRuntime::builder(node_config, Arc::new(ReplyClient::default()))
            .database_path(workspace.join("edge.sqlite").to_string_lossy())
            .secret_store(Arc::new(
                SecretStore::new(
                    workspace.join("secrets.json"),
                    Arc::new(WebTestSecretBackend::default()),
                )
                .unwrap(),
            ))
            .extra_tool(Arc::new(
                crate::tool::ListSkillsTool::new().with_roots_for_test(vec![skills_root]),
            ))
            .build()
            .await
            .unwrap();
        let advertisement = EdgeNodeAdvertisement {
            platform: Some("linux-x86_64".into()),
            capabilities: node_runtime.physical_tool_names(),
            metadata: json!({"test": "list-skills-routing"}),
            targets: vec![ExecutionTargetRegistration {
                id: target_id.clone(),
                owner_principal_id: Some(principal_id.clone()),
                provider_node_id: Some(node.id.clone()),
                kind: ExecutionTargetKind::EdgeNode,
                name: format!("Edge Target {idx}"),
                status: ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".into()),
                workspace_root: Some(workspace.to_string_lossy().into_owned()),
                capabilities: node_runtime.physical_tool_names(),
                metadata: json!({"test": "list-skills-routing"}),
                policy_digest: node_runtime.execution_policy_digest(),
                last_seen_at: Some(Utc::now()),
            }],
        };
        let (tx, rx) = tokio::sync::watch::channel(false);
        let worker = EdgeNodeWorker::new(
            gateway,
            credentials,
            advertisement,
            node_runtime,
            EdgeWorkerConfig {
                worker_id: format!("skill-worker-{idx}"),
                lease_seconds: 30,
                claim_wait_seconds: 1,
                heartbeat_interval: Duration::from_millis(50),
                lock_workspace: false,
            },
        );
        worker.advertise().await.unwrap();
        let handle = tokio::spawn(async move { worker.run_until_shutdown(rx).await.unwrap() });
        tasks.0.push(handle.abort_handle());
        if idx == 2 {
            worker2_shutdown = Some(tx);
        } else {
            _worker1_shutdown = Some(tx);
        }
    }

    let session = runtime
        .ensure_session(NewSession {
            id: "session-skill-routing".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Skill Routing Session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    use crate::memory::EventStore as _;
    // Seed an earlier Event so inline recall can find it under an Edge-bound Session.
    store
        .append(Event::new(
            "evt-edge-recall-seed".into(),
            "Human".into(),
            crate::event::TYPE_USER_MESSAGE.into(),
            "chat/input".into(),
            serde_json::from_value(json!({
                "context_id": runtime.identity().context_id,
                "session_id": "session-skill-routing",
                "text": "Historical note containing EDGE_MEMORY_NEEDLE."
            }))
            .unwrap(),
        ))
        .await
        .unwrap();

    let receipt1 = session
        .send_as_principal_with_options(
            "Check skills and recall note",
            "Test-Human",
            principal_id.clone(),
            Some("skill-msg-1".into()),
            SessionMessageOptions {
                target_id: Some("edge-skill-1".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let events = runtime.query_events(QueryFilter::default()).await.unwrap();
            if events.iter().any(|event| {
                event.topic == "chat/reply"
                    && event.payload.get("text").and_then(Value::as_str) == Some("turn-1-verified")
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("turn 1 did not complete in time");

    let bound_thread = store
        .get_thread_by_root(&receipt1.event_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        bound_thread.target_id.as_deref(),
        Some("edge-skill-1"),
        "inspecting edge-skill-2 must never rebind Thread away from edge-skill-1"
    );

    let all_jobs = runtime
        .list_execution_jobs(ExecutionJobFilter {
            include_terminal: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        all_jobs.iter().all(|job| job.tool_name != "recall"),
        "recall must execute as LogicalInline, never as an ExecutionJob"
    );
    assert!(
        all_jobs
            .iter()
            .any(|job| job.tool_name == "list_skills" && job.target_id == "edge-skill-1")
            && all_jobs
                .iter()
                .any(|job| job.tool_name == "list_skills" && job.target_id == "edge-skill-2"),
        "expected list_skills ExecutionJobs routed to edge-skill-1 and edge-skill-2"
    );

    let events = runtime.query_events(QueryFilter::default()).await.unwrap();
    let selected_calls = events
        .iter()
        .filter(|event| event.topic == "runtime/tool_calls_selected")
        .flat_map(|event| {
            event
                .payload
                .get("calls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .collect::<Vec<_>>();
    let default_edge_selected = selected_calls
        .iter()
        .find(|call| call.get("id").and_then(Value::as_str) == Some("call-list-default-edge"))
        .expect("runtime/tool_calls_selected must include call-list-default-edge");
    assert_eq!(
        default_edge_selected
            .get("target_id")
            .and_then(Value::as_str),
        Some("edge-skill-1"),
        "running preview for implicit physical tool call must project resolved thread target"
    );
    let inline_recall_selected = selected_calls
        .iter()
        .find(|call| call.get("id").and_then(Value::as_str) == Some("call-inline-recall"))
        .expect("runtime/tool_calls_selected must include call-inline-recall");
    assert!(
        inline_recall_selected.get("target_id").is_none(),
        "LogicalInline recall must not carry a physical target_id in runtime/tool_calls_selected"
    );
    let default_edge_output = events
        .iter()
        .find(|event| {
            event.topic == "chat/tool_output"
                && event.payload.get("tool_call_id").and_then(Value::as_str)
                    == Some("call-list-default-edge")
        })
        .expect("chat/tool_output must exist for call-list-default-edge");
    assert_eq!(
        default_edge_output
            .payload
            .get("target_id")
            .and_then(Value::as_str),
        Some("edge-skill-1"),
        "chat/tool_output for implicit physical tool call must persist resolved target_id"
    );

    // Stop Worker 2 and wait until edge-skill-2 transitions to offline.
    worker2_shutdown.unwrap().send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let target = runtime
                .get_execution_target("edge-skill-2")
                .await
                .unwrap()
                .unwrap();
            if target.status == ExecutionTargetStatus::Offline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("stopped edge-skill-2 did not become offline");

    session
        .send_as_principal_with_options(
            "Inspect offline edge",
            "Test-Human",
            principal_id,
            Some("skill-msg-2".into()),
            SessionMessageOptions {
                target_id: Some("edge-skill-1".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let events = runtime.query_events(QueryFilter::default()).await.unwrap();
            if events.iter().any(|event| {
                event.topic == "chat/reply"
                    && event.payload.get("text").and_then(Value::as_str)
                        == Some("turn-2-offline-verified")
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("turn 2 offline inspection did not fail fast");
}

#[tokio::test]
async fn handle_read_session_target_file_returns_binary_and_encoded_headers() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let payload = b"# Report\nhello";
    std::fs::write(ws.join("工作报告 2026.md"), payload).unwrap();

    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.permissions.workspace_root = ws.to_string_lossy().into_owned();
    config.permissions.mode = PermissionMode::AutoReview;
    config.execution_targets.local_enabled = true;
    config.background_task.artifact_dir = dir.path().join("stages").to_string_lossy().into_owned();

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient::default()))
        .database_path(dir.path().join("db.sqlite").to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-http-file-read".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "HTTP Target File".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let (broadcast_tx, _) = broadcast::channel(16);
    let gateway_token = api_id("target-file-gateway");
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx,
        auth_token: Some(api_id("target-file-operator")),
        gateway_token: Some(gateway_token.clone()),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "target-file-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let router = Router::new()
        .route(
            "/api/sessions/:session_id/target-file/read",
            post(handle_read_session_target_file),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let _guard = AbortFixtureTasks(vec![server.abort_handle()]);

    // An opt-in on the originating machine only needs metadata, even if
    // the content is far larger than the normal byte-transfer budget.
    std::fs::File::create(ws.join("movie.mp4"))
        .unwrap()
        .set_len(110_358_389)
        .unwrap();
    let native = reqwest::Client::new()
        .post(format!(
            "http://{address}/api/sessions/{}/target-file/read",
            session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .header("x-morphz-local-open-target", "target-default")
        .json(&json!({ "path": "movie.mp4", "max_bytes": 1 }))
        .send()
        .await
        .unwrap();
    assert_eq!(native.status(), StatusCode::OK);
    assert_eq!(native.headers()["cache-control"], "private, no-store");
    assert!(native.headers().get("x-morphz-file-sha256").is_none());
    let receipt: serde_json::Value = native.json().await.unwrap();
    assert_eq!(receipt["kind"], "local-path");
    assert_eq!(receipt["targetId"], "target-default");
    assert_eq!(receipt["sizeBytes"], "110358389");
    assert!(receipt["resolvedPath"]
        .as_str()
        .unwrap()
        .ends_with("movie.mp4"));
    assert!(receipt.get("bytes").is_none());

    let download = || {
        reqwest::Client::new()
            .post(format!(
                "http://{address}/api/sessions/{}/target-file/read",
                session.id()
            ))
            .bearer_auth(&gateway_token)
            .header("x-morphz-principal", &principal_id)
            .header("x-morphz-file-delivery", "stream")
    };
    let limited = download()
        .json(&json!({"path":"movie.mp4", "max_bytes": 1024}))
        .send()
        .await
        .unwrap();
    assert!(!limited.status().is_success());
    let mut stream = download()
        .json(&json!({"path":"movie.mp4"}))
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    assert_eq!(stream.content_length(), Some(110_358_389));
    let mut size = 0;
    let mut hash = Sha256::new();
    while let Some(chunk) = stream.chunk().await.unwrap() {
        size += chunk.len();
        hash.update(&chunk);
    }
    assert_eq!(size, 110_358_389);
    assert_eq!(
        stream.headers()["x-morphz-file-sha256"],
        format!("{:x}", hash.finalize())
    );

    let resp = reqwest::Client::new()
        .post(format!(
            "http://{address}/api/sessions/{}/target-file/read",
            session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .json(&json!({ "path": "工作报告 2026.md" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let headers = resp.headers().clone();
    let bytes = resp.bytes().await.unwrap();
    assert_eq!(bytes.as_ref(), payload);
    assert_eq!(
        headers.get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(
        headers.get("content-security-policy").unwrap(),
        "default-src 'none'"
    );
    assert_eq!(headers.get("cache-control").unwrap(), "private, no-store");
    let disposition = headers
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(
        disposition.contains("filename*=UTF-8''%E5%B7%A5%E4%BD%9C%E6%8A%A5%E5%91%8A%202026.md"),
        "unexpected content-disposition: {disposition}"
    );
    assert_eq!(
        headers.get("x-morphz-file-name").unwrap().to_str().unwrap(),
        "%E5%B7%A5%E4%BD%9C%E6%8A%A5%E5%91%8A%202026.md"
    );
    assert_eq!(
        headers.get("x-morphz-file-size").unwrap().to_str().unwrap(),
        payload.len().to_string()
    );
    let expected_sha = format!("{:x}", Sha256::digest(payload));
    assert_eq!(
        headers
            .get("x-morphz-file-sha256")
            .unwrap()
            .to_str()
            .unwrap(),
        expected_sha
    );
    assert_eq!(
        headers
            .get("x-morphz-file-target-id")
            .unwrap()
            .to_str()
            .unwrap(),
        "target-default"
    );
    assert_eq!(
        headers
            .get("x-morphz-file-media-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "text%2Fmarkdown%3B%20charset%3Dutf-8"
    );
}

#[tokio::test]
async fn handle_read_session_target_file_serves_authorized_session_attachments() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("workspace");
    let stages = dir.path().join("stages");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&stages).unwrap();

    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.permissions.workspace_root = ws.to_string_lossy().into_owned();
    config.permissions.mode = PermissionMode::AutoReview;
    config.execution_targets.local_enabled = true;
    config.background_task.artifact_dir = stages.to_string_lossy().into_owned();

    let store = Arc::new(
        SqliteStore::new(dir.path().join("db.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient::default()))
        .store(
            "attachment-file-test",
            Arc::clone(&store) as Arc<dyn crate::memory::RuntimeStore>,
        )
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "session-http-attachment-read".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "HTTP Session Attachment".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let other_session = runtime
        .ensure_session(NewSession {
            id: "session-http-attachment-other".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Other Session".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    // Persist a tool_output model_attachment inside artifact_dir.
    let tool_bytes = b"\x89PNG\r\n\x1a\nfake-tool-image";
    let tool_sha = format!("{:x}", Sha256::digest(tool_bytes));
    let tool_dir = stages.join("tool-inputs").join("ctx");
    std::fs::create_dir_all(&tool_dir).unwrap();
    let tool_path = tool_dir.join(&tool_sha);
    std::fs::write(&tool_path, tool_bytes).unwrap();
    let tool_event_id = "output_tool_att_test";
    let tool_att_id = format!("attachment_{tool_sha}");
    let tool_uri = format!("morphz://attachment/{tool_event_id}/{tool_att_id}");
    use crate::memory::EventStore as _;
    use crate::memory::SessionDirectoryStore as _;
    store
        .append(Event::new(
            tool_event_id.into(),
            "System-Executor".into(),
            crate::event::TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            serde_json::from_value(json!({
                "context_id": runtime.identity().context_id,
                "session_id": session.id(),
                "principal_id": principal_id,
                "tool_status": "success",
                "model_attachments": [{
                    "id": tool_att_id,
                    "name": "标志 预览.png",
                    "media_type": "image/png",
                    "sha256": tool_sha,
                    "size_bytes": tool_bytes.len(),
                    "storage_path": tool_path.to_string_lossy(),
                }],
            }))
            .unwrap(),
        ))
        .await
        .unwrap();

    // Persist a user message attachment inside artifact_dir.
    let user_bytes = b"user-attachment-bytes";
    let user_sha = format!("{:x}", Sha256::digest(user_bytes));
    let user_path = tool_dir.join(&user_sha);
    std::fs::write(&user_path, user_bytes).unwrap();
    let user_event_id = "msg_user_att_test";
    let user_att_id = format!("attachment_{user_sha}");
    let user_uri = format!("morphz://attachment/{user_event_id}/{user_att_id}");
    store
        .append(Event::new(
            user_event_id.into(),
            "Session-Client".into(),
            "session_message".into(),
            "chat/user_message".into(),
            serde_json::from_value(json!({
                "context_id": runtime.identity().context_id,
                "session_id": session.id(),
                "principal_id": principal_id,
                "attachments": [{
                    "id": user_att_id,
                    "name": "notes.txt",
                    "media_type": "text/plain",
                    "sha256": user_sha,
                    "size_bytes": user_bytes.len(),
                    "storage_path": user_path.to_string_lossy(),
                }],
            }))
            .unwrap(),
        ))
        .await
        .unwrap();

    let (broadcast_tx, _) = broadcast::channel(16);
    let gateway_token = api_id("att-file-gateway");
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: MorphzSdk::new(runtime.clone()),
        broadcast_tx,
        auth_token: Some(api_id("att-file-operator")),
        gateway_token: Some(gateway_token.clone()),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "att-file-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let router = Router::new()
        .route(
            "/api/sessions/:session_id/target-file/read",
            post(handle_read_session_target_file),
        )
        .route(
            "/api/sessions/:session_id/events/:event_id/attachments/:attachment_id",
            axum::routing::get(handle_get_session_event_attachment),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let _guard = AbortFixtureTasks(vec![server.abort_handle()]);
    let client = reqwest::Client::new();
    let url = format!(
        "http://{address}/api/sessions/{}/target-file/read",
        session.id()
    );

    // Buffered read of tool_output model_attachments.
    let resp = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .json(&json!({ "path": tool_uri }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()["x-morphz-file-target-id"],
        "runtime-attachment"
    );
    assert_eq!(resp.headers()["x-morphz-file-media-type"], "image%2Fpng");
    assert_eq!(resp.headers()["x-morphz-file-sha256"], tool_sha);
    assert_eq!(
        resp.headers()["x-morphz-file-name"],
        "%E6%A0%87%E5%BF%97%20%E9%A2%84%E8%A7%88.png"
    );
    assert_eq!(resp.bytes().await.unwrap().as_ref(), tool_bytes);

    // Stream read of user message attachment.
    let stream = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .header("x-morphz-file-delivery", "stream")
        .json(&json!({ "path": user_uri }))
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    assert_eq!(
        stream.headers()["x-morphz-file-target-id"],
        "runtime-attachment"
    );
    assert_eq!(stream.headers()["x-morphz-file-sha256"], user_sha);
    assert_eq!(stream.bytes().await.unwrap().as_ref(), user_bytes);

    // LocationOnly rejected with 409 Conflict.
    let loc = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .header("x-morphz-file-delivery", "location")
        .json(&json!({ "path": tool_uri }))
        .send()
        .await
        .unwrap();
    assert_eq!(loc.status(), StatusCode::CONFLICT);

    // Explicit target_id rejected with 400.
    let bad_target = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .json(&json!({ "path": tool_uri, "target_id": "target-default" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_target.status(), StatusCode::BAD_REQUEST);

    // Malformed URI with traversal rejected with 400.
    let bad_uri = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .json(&json!({ "path": "morphz://attachment/../secret" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_uri.status(), StatusCode::BAD_REQUEST);

    // Cross-session read rejected with 404.
    let cross_session = client
        .post(format!(
            "http://{address}/api/sessions/{}/target-file/read",
            other_session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .json(&json!({ "path": tool_uri }))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_session.status(), StatusCode::NOT_FOUND);

    // Cross-principal read rejected with 403.
    let other_principal = "morphz:other:1111111111111111";
    runtime
        .ensure_principal(crate::identity::PrincipalAssertion {
            principal_id: other_principal.into(),
            provider_id: "att-file-fixture".into(),
            assurance: "gateway".into(),
            display_name: Some("Other".into()),
        })
        .await
        .unwrap();
    store
        .bind_session_principal(session.id(), other_principal)
        .await
        .unwrap();
    let cross_principal = client
        .post(&url)
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", other_principal)
        .json(&json!({ "path": tool_uri }))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_principal.status(), StatusCode::FORBIDDEN);

    // Event attachment endpoint also serves authorized tool_output model_attachments
    // and enforces principal + session isolation.
    let att_ok = client
        .get(format!(
            "http://{address}/api/sessions/{}/events/{tool_event_id}/attachments/{tool_att_id}",
            session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .send()
        .await
        .unwrap();
    assert_eq!(att_ok.status(), StatusCode::OK);
    assert_eq!(att_ok.headers()["content-type"], "image/png");
    assert_eq!(att_ok.bytes().await.unwrap().as_ref(), tool_bytes);

    let att_forbidden = client
        .get(format!(
            "http://{address}/api/sessions/{}/events/{tool_event_id}/attachments/{tool_att_id}",
            session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", other_principal)
        .send()
        .await
        .unwrap();
    assert_eq!(att_forbidden.status(), StatusCode::FORBIDDEN);

    let att_cross_session = client
        .get(format!(
            "http://{address}/api/sessions/{}/events/{tool_event_id}/attachments/{tool_att_id}",
            other_session.id()
        ))
        .header("authorization", format!("Bearer {gateway_token}"))
        .header("x-morphz-principal", &principal_id)
        .send()
        .await
        .unwrap();
    assert_eq!(att_cross_session.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn upload_edge_artifact_rejects_payload_exceeding_channel_max_size_bytes() {
    use crate::artifact::{
        execution_arguments_from_transfer_request, ArtifactOrigin, ArtifactOriginKind,
        ARTIFACT_TRANSFER_TOOL_NAME,
    };
    use crate::event::Event;
    use crate::execution::ExecutionJobSpec;
    use crate::execution_target::{
        attach_artifact_transfer_routes, attach_edge_artifact_data_channel,
        edge_artifact_transfer_route_from_job, ArtifactTransferRouteSnapshot,
        EdgeArtifactDataChannel, EdgeArtifactDataDirection, EdgeArtifactPayloadKind,
        ExecutionRouteSnapshot,
    };
    use crate::memory::{
        EdgeExecutionStore as _, ExecutionJobMutation, ExecutionJobStore as _,
        ExecutionRetrySafety, ExecutionTargetRegistration, ExecutionTargetStatus,
        ExecutionTargetStore as _, NewArtifactTransferExecution, NewEdgeCommand, NewThread,
        NewThreadActivation, ThreadKind, ThreadSupervision,
    };
    const TRANSFER_EXECUTOR_KIND: &str = "artifact_transfer";
    const TRANSFER_REQUEST_TOPIC: &str = "runtime/artifact_transfer_requested";

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(
        SqliteStore::new(dir.path().join("db.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.permissions.workspace_root = dir.path().to_string_lossy().into_owned();
    config.background_task.artifact_dir = dir.path().join("stages").to_string_lossy().into_owned();

    let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient::default()))
        .store(
            "upload-cap-test",
            Arc::clone(&store) as Arc<dyn RuntimeStore>,
        )
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let sdk = MorphzSdk::new(runtime.clone());
    let session = runtime
        .ensure_session(NewSession {
            id: "session-upload-cap".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Upload Cap".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let (broadcast_tx, _) = broadcast::channel(16);
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: sdk.clone(),
        broadcast_tx,
        auth_token: Some(api_id("cap-operator")),
        gateway_token: Some(api_id("cap-gateway")),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "cap-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let router = Router::new()
        .route("/api/edge/pair", post(handle_pair_execution_node))
        .route(
            "/api/edge/nodes/:node_id/challenge",
            post(handle_create_execution_node_challenge),
        )
        .route(
            "/api/edge/nodes/:node_id/connect",
            post(handle_connect_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/claim",
            post(handle_claim_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/artifact/upload",
            get(handle_inspect_edge_artifact_upload).put(handle_upload_edge_artifact),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let _guard = AbortFixtureTasks(vec![server.abort_handle()]);

    let device = generate_device_identity().unwrap();
    let gateway = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
    let code = sdk
        .create_node_pairing_code(
            &principal_id,
            CreateNodePairingCodeCommand {
                expires_in_seconds: 60,
            },
        )
        .await
        .unwrap();
    let node = gateway
        .pair(PairExecutionNodeCommand {
            code: code.code,
            node_id: None,
            name: "Cap Node".into(),
            device_key_fingerprint: device.fingerprint.clone(),
            device_public_key: device.public_key.clone(),
            protocol_version: 1,
            platform: Some("linux-x86_64".into()),
            capabilities: vec!["transfer_artifact".into()],
            metadata: json!({}),
        })
        .await
        .unwrap()
        .node;
    let credentials = EdgeNodeCredentials {
        server_url: format!("http://{address}"),
        node_id: node.id.clone(),
        device_key_fingerprint: device.fingerprint,
        device_public_key: device.public_key,
        device_private_key_pkcs8: device.private_key_pkcs8,
    };
    let target_id = format!("edge-cap-{}", node.id);
    store
        .register_execution_target(ExecutionTargetRegistration {
            id: target_id.clone(),
            kind: ExecutionTargetKind::EdgeNode,
            name: "Cap Target".into(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some(node.id.clone()),
            status: ExecutionTargetStatus::Online,
            platform: Some("linux-x86_64".into()),
            workspace_root: Some("/remote/ws".into()),
            capabilities: vec!["transfer_artifact".into()],
            metadata: json!({}),
            policy_digest: "p1".into(),
            last_seen_at: Some(chrono::Utc::now()),
        })
        .await
        .unwrap();

    let source_target = store
        .get_execution_target(&target_id)
        .await
        .unwrap()
        .unwrap();
    let dest_target = store
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap();
    let transfer_id = "xfer-cap-1".to_string();
    let transfer_req = ArtifactTransferRequest {
        transfer_id: transfer_id.clone(),
        source: ArtifactLocation {
            target_id: target_id.clone(),
            workspace_identity: None,
            path: "oversized.bin".into(),
        },
        destination: ArtifactLocation {
            target_id: dest_target.id.clone(),
            workspace_identity: None,
            path: "file-proxy-stage".into(),
        },
        overwrite: ArtifactOverwritePolicy::Replace,
        expected_source_digest: None,
        media_type: None,
        origin: Some(ArtifactOrigin {
            kind: ArtifactOriginKind::User,
            principal_id: Some(principal_id.clone()),
            session_id: Some(session.id().to_string()),
            producer: Some("test".into()),
        }),
    };
    let arguments = execution_arguments_from_transfer_request(&transfer_req).unwrap();
    let routes = ArtifactTransferRouteSnapshot {
        source: ExecutionRouteSnapshot::freeze(&source_target),
        destination: ExecutionRouteSnapshot::freeze(&dest_target),
    };
    let mut job_request: serde_json::Value = serde_json::from_str(&arguments).unwrap();
    job_request.as_object_mut().unwrap().insert(
        "request".into(),
        serde_json::to_value(&transfer_req).unwrap(),
    );
    attach_artifact_transfer_routes(&mut job_request, &routes).unwrap();

    let event_id = "evt-upload-cap-1".to_string();
    let thread_id = "thread-upload-cap-1".to_string();
    let activation_id = "act-upload-cap-1".to_string();
    let call_id = "call-upload-cap-1".to_string();
    let request_event = Event::new(
        event_id.clone(),
        "Runtime-ArtifactTransfer".into(),
        "runtime_control".into(),
        TRANSFER_REQUEST_TOPIC.into(),
        serde_json::Map::from_iter([
            ("context_id".into(), json!(runtime.identity().context_id)),
            ("session_id".into(), json!(session.id())),
            ("principal_id".into(), json!(principal_id)),
            ("thread_id".into(), json!(thread_id)),
            ("activation_id".into(), json!(activation_id)),
            ("tool_call_id".into(), json!(call_id)),
            ("tool_name".into(), json!(ARTIFACT_TRANSFER_TOOL_NAME)),
            ("transfer_id".into(), json!(transfer_id)),
        ]),
    );
    let job = ExecutionJobSpec {
        activation_id: activation_id.clone(),
        thread_id: thread_id.clone(),
        agent_id: runtime.identity().agent_id.clone(),
        context_id: runtime.identity().context_id.clone(),
        session_id: session.id().to_string(),
        initiating_principal_id: Some(principal_id.clone()),
        target_id: target_id.clone(),
        tool_call_id: call_id,
        tool_name: ARTIFACT_TRANSFER_TOOL_NAME.into(),
        request: job_request,
        retry_safety: ExecutionRetrySafety::ReconcileRequired,
        requires_approval: false,
    }
    .into_new_job()
    .unwrap();
    let ensured = store
        .ensure_artifact_transfer_execution(NewArtifactTransferExecution {
            request_event,
            thread: NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: thread_id.clone(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: session.id().to_string(),
                initiating_principal_id: Some(principal_id.clone()),
                root_turn_id: event_id.clone(),
                kind: ThreadKind::Execution,
                executor_kind: TRANSFER_EXECUTOR_KIND.into(),
                executor_id: None,
                target_id: Some(target_id.clone()),
                supervision: ThreadSupervision::runtime("upload-cap-test"),
            },
            activation: NewThreadActivation {
                id: activation_id,
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                session_id: session.id().to_string(),
                initiating_principal_id: Some(principal_id),
                trigger_event_id: event_id.clone(),
                trigger_sequence: 0,
                trigger_kind: TRANSFER_REQUEST_TOPIC.into(),
                parent_activation_id: None,
                root_turn_id: event_id,
            },
            job,
        })
        .await
        .unwrap();
    let claimed_job = match store
        .claim_execution_job(
            &ensured.job.id,
            ensured.job.revision,
            "runtime-cap",
            "claim-cap-1",
            chrono::Utc::now() + chrono::Duration::minutes(2),
            None,
        )
        .await
        .unwrap()
    {
        ExecutionJobMutation::Updated(j) | ExecutionJobMutation::Existing(j) => j,
        other => panic!("unexpected claim outcome: {other:?}"),
    };
    let server_channel = EdgeArtifactDataChannel {
        direction: EdgeArtifactDataDirection::EdgeToRuntime,
        payload_kind: EdgeArtifactPayloadKind::Detect,
        expected_digest: None,
        size_bytes: None,
        max_size_bytes: Some(4),
    };
    let mut cmd_route = edge_artifact_transfer_route_from_job(&claimed_job, &routes).unwrap();
    attach_edge_artifact_data_channel(&mut cmd_route, &server_channel).unwrap();
    store
        .create_edge_command(NewEdgeCommand {
            job_id: claimed_job.id.clone(),
            target_id,
            provider_node_id: node.id.clone(),
            tool_name: ARTIFACT_TRANSFER_TOOL_NAME.into(),
            arguments,
            route: cmd_route,
        })
        .await
        .unwrap();
    let claimed_cmd = store
        .claim_edge_command(
            &node.id,
            "worker-cap",
            "cmd-claim-cap-1",
            chrono::Utc::now() + chrono::Duration::seconds(30),
            1,
        )
        .await
        .unwrap()
        .expect("expected claimed edge command");

    let oversized_path = dir.path().join("oversized.bin");
    std::fs::write(&oversized_path, b"0123456789").unwrap();
    let unupgraded_client_channel = EdgeArtifactDataChannel {
        direction: EdgeArtifactDataDirection::EdgeToRuntime,
        payload_kind: EdgeArtifactPayloadKind::Detect,
        expected_digest: None,
        size_bytes: None,
        max_size_bytes: None,
    };
    let err = gateway
        .upload_artifact(
            &credentials,
            &claimed_cmd,
            &oversized_path,
            &unupgraded_client_channel,
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("413"),
        "expected HTTP 413 Payload Too Large when exceeding channel.max_size_bytes, got: {err}"
    );
}

#[tokio::test]
async fn runtime_edge_transfer_resolves_attachment_uri_and_edge_approval_escalation() {
    use crate::artifact::{ArtifactLocation, ArtifactOverwritePolicy, ArtifactTransferRequest};
    use crate::edge_node::{
        generate_device_identity, EdgeGatewayClient, EdgeNodeAdvertisement, EdgeNodeCredentials,
        EdgeNodeWorker, EdgeWorkerConfig,
    };
    use crate::event::Event;
    use crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
    use crate::memory::{
        EdgeExecutionStore as _, EventStore as _, ExecutionJobStatus, ExecutionTargetKind,
        ExecutionTargetRegistration, ExecutionTargetStatus,
    };
    use crate::model_input::{prepare_message_input_attachments, public_attachment_references};
    use crate::permission::PermissionMode;
    use crate::sdk::{MessageAttachmentInput, PairExecutionNodeCommand};

    let dir = tempfile::tempdir().unwrap();
    let rt_workspace = dir.path().join("rt-workspace");
    let edge_workspace = dir.path().join("edge-workspace");
    let outside_dir = dir.path().join("outside-edge-ws");
    std::fs::create_dir_all(&rt_workspace).unwrap();
    std::fs::create_dir_all(&edge_workspace).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let store = Arc::new(
        SqliteStore::new(dir.path().join("db.sqlite").to_str().unwrap())
            .await
            .unwrap(),
    );
    let mut config = AppConfig::default();
    config.llm.provider = Some("fixture-provider".to_string());
    config.llm.model = "fixture-model".to_string();
    config.llm.models.push("fixture-model".to_string());
    config.permissions.mode = PermissionMode::FullAccess;
    config.permissions.workspace_root = rt_workspace.to_string_lossy().into_owned();
    config.background_task.artifact_dir = dir.path().join("stages").to_string_lossy().into_owned();

    let runtime = MorphzRuntime::builder(config.clone(), Arc::new(ReplyClient::default()))
        .store(
            "attach-xfer-test",
            Arc::clone(&store) as Arc<dyn RuntimeStore>,
        )
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let principal_id = runtime.identity().principal_id.clone();
    let sdk = MorphzSdk::new(runtime.clone());
    let session = runtime
        .ensure_session(NewSession {
            id: "session-attach-xfer".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Attachment Transfer".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();

    let png_bytes = b"\x89PNG\r\n\x1a\nedge-transfer-attachment-bytes".to_vec();
    let source_event_id = "evt-attach-xfer-1".to_string();
    let prepared = prepare_message_input_attachments(
        &config.background_task.artifact_dir,
        session.id(),
        &source_event_id,
        vec![MessageAttachmentInput {
            name: "shot.png".into(),
            media_type: "image/png".into(),
            data: png_bytes.clone(),
        }],
        config.model_input.import_limits(),
    )
    .await
    .unwrap();
    let metadata = prepared.metadata().to_vec();
    prepared.commit().await.unwrap();
    let uri = public_attachment_references(&metadata, &source_event_id)[0]["uri"]
        .as_str()
        .expect("attachment uri")
        .to_string();
    let user_event = Event::new(
        source_event_id.clone(),
        "user".into(),
        "chat".into(),
        "user_message".into(),
        serde_json::Map::from_iter([
            ("context_id".into(), json!(runtime.identity().context_id)),
            ("session_id".into(), json!(session.id())),
            ("attachments".into(), json!(metadata)),
        ]),
    );
    store.append(user_event).await.unwrap();

    let (broadcast_tx, _) = broadcast::channel(16);
    let state = Arc::new(AppState {
        runtime: runtime.clone(),
        sdk: sdk.clone(),
        broadcast_tx,
        auth_token: Some(api_id("xfer-operator")),
        gateway_token: Some(api_id("xfer-gateway")),
        default_agent_id: runtime.identity().agent_id.clone(),
        default_context_id: runtime.identity().context_id.clone(),
        identity: ServerIdentityConfig {
            mode: ServerIdentityMode::TrustedGateway,
            provider_id: "xfer-fixture".into(),
            service_token_env: "MORPHZ_API_TOKEN".into(),
        },
        core_config_path: None,
        managed_config_path: None,
        auth_tickets: Arc::new(AuthTicketStore::default()),
        shutting_down: Arc::new(AtomicBool::new(false)),
    });
    let router = Router::new()
        .route("/api/edge/pair", post(handle_pair_execution_node))
        .route(
            "/api/edge/nodes/:node_id/challenge",
            post(handle_create_execution_node_challenge),
        )
        .route(
            "/api/edge/nodes/:node_id/connect",
            post(handle_connect_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/heartbeat",
            post(handle_heartbeat_execution_node),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/claim",
            post(handle_claim_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/heartbeat",
            post(handle_heartbeat_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/output",
            post(handle_append_edge_command_output),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/finish",
            post(handle_finish_edge_command),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/escalate-approval",
            post(handle_escalate_edge_command_approval),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/artifact/download",
            get(handle_download_edge_artifact),
        )
        .route(
            "/api/edge/nodes/:node_id/jobs/:job_id/artifact/upload",
            get(handle_inspect_edge_artifact_upload).put(handle_upload_edge_artifact),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mut tasks = AbortFixtureTasks(vec![server.abort_handle()]);
    let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);

    let target_id = "edge-attach-xfer".to_string();
    let device = generate_device_identity().unwrap();
    let gateway = EdgeGatewayClient::new(format!("http://{address}")).unwrap();
    let code = sdk
        .create_node_pairing_code(
            &principal_id,
            CreateNodePairingCodeCommand {
                expires_in_seconds: 60,
            },
        )
        .await
        .unwrap();
    let node = gateway
        .pair(PairExecutionNodeCommand {
            code: code.code,
            node_id: None,
            name: "Edge Xfer Node".into(),
            device_key_fingerprint: device.fingerprint.clone(),
            device_public_key: device.public_key.clone(),
            protocol_version: 1,
            platform: Some("same-machine-test".into()),
            capabilities: vec!["write".into(), "transfer".into()],
            metadata: json!({}),
        })
        .await
        .unwrap()
        .node;
    let credentials = EdgeNodeCredentials {
        server_url: format!("http://{address}"),
        node_id: node.id.clone(),
        device_key_fingerprint: device.fingerprint,
        device_public_key: device.public_key,
        device_private_key_pkcs8: device.private_key_pkcs8,
    };

    // Edge node uses PermissionMode::RequestApproval so writing outside edge_workspace triggers approval escalation.
    let mut edge_config = AppConfig::default();
    edge_config.permissions.mode = PermissionMode::RequestApproval;
    edge_config.permissions.workspace_root = edge_workspace.to_string_lossy().into_owned();
    edge_config.background_task.artifact_dir = edge_workspace
        .join("artifacts")
        .to_string_lossy()
        .into_owned();
    let node_runtime = MorphzRuntime::builder(edge_config, Arc::new(ReplyClient::default()))
        .database_path(edge_workspace.join("edge.sqlite").to_string_lossy())
        .secret_store(Arc::new(
            SecretStore::new(
                edge_workspace.join("secrets.json"),
                Arc::new(WebTestSecretBackend::default()),
            )
            .unwrap(),
        ))
        .build()
        .await
        .unwrap();
    let advertisement = EdgeNodeAdvertisement {
        platform: Some("same-machine-test".into()),
        capabilities: vec!["write".into(), "transfer".into()],
        metadata: json!({}),
        targets: vec![ExecutionTargetRegistration {
            id: target_id.clone(),
            owner_principal_id: Some(principal_id.clone()),
            provider_node_id: Some(node.id.clone()),
            kind: ExecutionTargetKind::EdgeNode,
            name: "Edge Xfer Target".into(),
            status: ExecutionTargetStatus::Online,
            platform: Some("same-machine-test".into()),
            workspace_root: Some(edge_workspace.to_string_lossy().into_owned()),
            capabilities: vec!["write".into(), "transfer".into()],
            metadata: json!({}),
            policy_digest: node_runtime.execution_policy_digest(),
            last_seen_at: Some(Utc::now()),
        }],
    };
    let worker = EdgeNodeWorker::new(
        gateway,
        credentials,
        advertisement,
        node_runtime,
        EdgeWorkerConfig {
            worker_id: "edge-attach-worker".into(),
            lease_seconds: 30,
            claim_wait_seconds: 1,
            heartbeat_interval: Duration::from_millis(50),
            lock_workspace: false,
        },
    );
    worker.advertise().await.unwrap();
    let worker_handle =
        tokio::spawn(async move { worker.run_until_shutdown(shutdown_rx).await.unwrap() });
    tasks.0.push(worker_handle.abort_handle());

    let destination_path = outside_dir.join("delivered.png");
    let transfer = runtime
        .submit_artifact_transfer(
            &principal_id,
            session.id(),
            ArtifactTransferRequest {
                transfer_id: "attach-uri-to-edge-outside-ws".into(),
                source: ArtifactLocation {
                    target_id: DEFAULT_EXECUTION_TARGET_ID.into(),
                    workspace_identity: None,
                    path: uri,
                },
                destination: ArtifactLocation {
                    target_id: target_id.clone(),
                    workspace_identity: None,
                    path: destination_path.to_string_lossy().into_owned(),
                },
                overwrite: ArtifactOverwritePolicy::Replace,
                expected_source_digest: None,
                media_type: Some("image/png".into()),
                origin: None,
            },
        )
        .await
        .unwrap();

    let terminal = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let job = runtime
                .get_execution_job(&transfer.job.id)
                .await
                .unwrap()
                .unwrap();
            if job.status.is_terminal() {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        terminal.status,
        ExecutionJobStatus::Succeeded,
        "attachment URI transfer across Edge approval escalation should succeed, got: {terminal:#?}"
    );
    assert_eq!(tokio::fs::read(&destination_path).await.unwrap(), png_bytes);
    let edge_cmd = store
        .get_edge_command(&transfer.job.id)
        .await
        .unwrap()
        .expect("edge command record");
    assert_eq!(edge_cmd.status, crate::memory::EdgeCommandStatus::Succeeded);

    let _ = shutdown.send(true);
}
