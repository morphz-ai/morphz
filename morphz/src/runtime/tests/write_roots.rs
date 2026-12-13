use super::*;

// Exercise the real preflight, Job claim, tool task, sandbox and approval path.
// The client is scripted; no vendor receives any user file.
#[tokio::test]
async fn write_roots_two_directories_recheck_revocation_between_physical_jobs() {
    struct Writer {
        calls: AtomicU64,
        first: String,
        second: String,
        at_gate: tokio::sync::Notify,
        resume: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl Client for Writer {
        async fn create_completion(
            &self,
            _: Vec<Message>,
            _: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            let index = self.calls.fetch_add(1, Ordering::SeqCst);
            let (tool, args) = match index {
                0 => (
                    "write",
                    json!({"path":format!("{}/first.txt",self.first),"mode":"create","content":"first"}),
                ),
                1 => (
                    "write",
                    json!({"path":format!("{}/second.txt",self.second),"mode":"create","content":"second"}),
                ),
                #[cfg(target_os = "macos")]
                2 => (
                    "exec",
                    json!({"command":"cp second.txt built.txt","cwd":self.second}),
                ),
                _ => {
                    self.at_gate.notify_one();
                    self.resume.notified().await;
                    (
                        "write",
                        json!({"path":format!("{}/blocked.txt",self.first),"mode":"create","content":"blocked"}),
                    )
                }
            };
            Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("write-roots-{index}"),
                    r#type: "function".into(),
                    func_name: tool.into(),
                    arguments: args.to_string(),
                }],
            })
        }
    }
    let db = TempSqliteDb::new().unwrap();
    let root = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let client = Arc::new(Writer {
        calls: AtomicU64::new(0),
        first: first
            .path()
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
            .into(),
        second: second
            .path()
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
            .into(),
        at_gate: Default::default(),
        resume: Default::default(),
    });
    let mut config = AppConfig::default();
    config.background_task.artifact_dir = root.path().display().to_string();
    config.permissions.workspace_root = work.path().display().to_string();
    config.permissions.mode = PermissionMode::RequestApproval;
    config.permissions.read_only_outside_workspace = false;
    config.orchestrator.session_posture.enabled = false;
    let runtime = MorphzRuntime::builder(config, client.clone())
        .database_path(db.path().to_string_lossy())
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
            id: "workspace-writes".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Scope".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut requests = runtime.subscribe("runtime/approval_requested", 4);
    let principal = runtime.identity().principal_id.clone();
    let options = SessionMessageOptions {
        write_roots: vec![client.first.clone(), client.second.clone()],
        ..Default::default()
    };
    let send = || {
        session.send_as_principal_with_options(
            "build",
            "User-Test",
            principal.clone(),
            Some("two-roots".into()),
            options.clone(),
        )
    };
    let receipt = send().await.unwrap();
    let lease = receipt.write_lease.unwrap();
    tokio::select! {
        _=client.at_gate.notified()=>{},
        msg=requests.recv()=>panic!("unexpected prompt for admitted workspace: {msg:?}"),
        _=tokio::time::sleep(std::time::Duration::from_secs(20))=>panic!("stuck before revoke, calls={}",client.calls.load(Ordering::SeqCst)),
    }
    assert_eq!(
        std::fs::read_to_string(first.path().join("first.txt")).unwrap(),
        "first"
    );
    assert_eq!(
        std::fs::read_to_string(second.path().join("second.txt")).unwrap(),
        "second"
    );
    #[cfg(target_os = "macos")]
    assert_eq!(
        std::fs::read_to_string(second.path().join("built.txt")).unwrap(),
        "second"
    );
    assert!(!runtime
        .inner
        .permissions
        .profile_for_session(session.id())
        .write_roots
        .contains(&std::path::PathBuf::from(&client.first)));
    crate::sdk::MorphzSdk::new(runtime.clone())
        .revoke_capability_lease(&principal, &lease.id, lease.revision, "test")
        .await
        .unwrap();
    let replay = send().await.unwrap();
    assert!(replay.duplicate);
    assert_eq!(replay.write_lease.unwrap(), lease);
    client.resume.notify_one();
    let approval = tokio::time::timeout(std::time::Duration::from_secs(15), requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(approval.payload["session_id"], session.id());
    assert!(!first.path().join("blocked.txt").exists());
}
