//! End-to-end approval ordering with only the model and native Mac driver replaced.
use super::*;

struct Navigate(AtomicU64);

#[async_trait::async_trait]
impl Client for Navigate {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let i = self.0.fetch_add(1, Ordering::SeqCst);
        let window = if i < 4 {
            "52-400-123-456"
        } else {
            "77-400-123-456"
        };
        let frame = || -> Result<String, RuntimeError> {
            let content = messages
                .iter()
                .rev()
                .find(|m| m.role == "tool")
                .ok_or("no tool result")?
                .content
                .as_str();
            let value = content
                .split_once("frame")
                .ok_or_else(|| format!("missing test frame: {content}"))?
                .1;
            value
                .split(|c: char| !c.is_ascii_hexdigit())
                .find(|s| s.len() == 32)
                .map(str::to_string)
                .ok_or_else(|| format!("invalid test frame: {content}").into())
        };
        let args = match i {
            0 => {
                json!({"action":"observe","window":window,"access":"control","justification":"Browse this test application"})
            }
            1 => json!({"action":"focus","window":window,"frame":frame()?}),
            2 | 4 => json!({"action":"observe","window":window}),
            3 => json!({"action":"click","window":window,"frame":frame()?,"x":0.3,"y":0.5}),
            5 => json!({"action":"press","window":window,"frame":frame()?,"element":"0.1"}),
            6 => return Ok(text_response("navigation-complete")),
            _ => return Err("extra model evaluation".into()),
        };
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("navigate-{i}"),
                r#type: "function".into(),
                func_name: "computer_use".into(),
                arguments: args.to_string(),
            }],
        })
    }
}

#[tokio::test]
async fn computer_use_six_jobs_share_one_auto_review_or_none_with_full_access() {
    for (mode, count) in [
        (PermissionMode::AutoReview, 1),
        (PermissionMode::FullAccess, 0),
    ] {
        let db = TempSqliteDb::new().unwrap();
        let reviewer = Arc::new(StaticApprovalProvider {
            decision: ApprovalDecision::AllowLease {
                rationale: "Navigation in this application".into(),
                risk_tags: vec![],
            },
            delay: std::time::Duration::ZERO,
            calls: AtomicU64::new(0),
        });
        let mut config = AppConfig::default();
        config.permissions.mode = mode;
        config.orchestrator.session_posture.enabled = false;
        let runtime = MorphzRuntime::builder(config, Arc::new(Navigate(AtomicU64::new(0))))
            .database_path(db.path().to_string_lossy())
            .tool_policy(RuntimeToolPolicy {
                context_only: false,
                coding_eval: true,
            })
            .approval_provider(reviewer.clone())
            .build()
            .await
            .unwrap();
        let driver = crate::computer_use::Computer::testing(|args| match args["action"].as_str() {
            Some("observe") => Ok(
                json!({"source":{"window":args["window"],"app":"Fixture"},"local_revision":"1","jpeg":"YWJj","elements":[{"element":"0.1","role":"AXButton"}]}),
            ),
            Some("focus" | "click" | "press") => Ok(json!({"delivered":true})),
            _ => Err("unexpected fixture operation".into()),
        });
        runtime
            .inner
            .registry
            .register(Arc::new(crate::computer_use::ComputerTool {
                manager: Arc::new(driver),
                permissions: runtime.inner.permissions.clone(),
            }));
        runtime.start().await.unwrap();
        let store = &runtime.inner.store;
        let mut target = store
            .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
            .await
            .unwrap()
            .unwrap();
        if !target
            .capabilities
            .iter()
            .any(|name| name == "computer_use")
        {
            target.capabilities.push("computer_use".to_owned());
            store
                .register_execution_target(crate::memory::ExecutionTargetRegistration {
                    id: target.id,
                    owner_principal_id: target.owner_principal_id,
                    provider_node_id: target.provider_node_id,
                    kind: target.kind,
                    name: target.name,
                    status: target.status,
                    platform: target.platform,
                    workspace_root: target.workspace_root,
                    capabilities: target.capabilities,
                    metadata: target.metadata,
                    policy_digest: target.policy_digest,
                    last_seen_at: target.last_seen_at,
                })
                .await
                .unwrap();
        }
        let session = runtime
            .ensure_session(NewSession {
                id: "session-mac-navigation".into(),
                agent_id: runtime.identity().agent_id.clone(),
                context_id: runtime.identity().context_id.clone(),
                parent_session_id: None,
                title: "Test application navigation".into(),
                mount_kind: crate::memory::SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let mut replies = runtime.subscribe("chat/reply", 4);
        session
            .send(
                "Navigate both windows of the test application",
                "User-Test",
                Some("navigation".into()),
            )
            .await
            .unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(15), replies.recv())
            .await
            .unwrap()
            .unwrap();
        let jobs = store
            .list_execution_jobs(crate::memory::ExecutionJobFilter {
                session_id: Some(session.id().to_owned()),
                include_terminal: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(reply.payload["text"], "navigation-complete", "{jobs:?}");
        assert_eq!(jobs.len(), 6);
        assert!(
            jobs.iter()
                .all(|job| job.status == crate::memory::ExecutionJobStatus::Succeeded),
            "{jobs:?}"
        );
        assert_eq!(reviewer.calls.load(Ordering::SeqCst), count);
        let approvals = store
            .list_approvals(crate::memory::ApprovalFilter::default())
            .await
            .unwrap();
        assert_eq!(approvals.len(), count as usize);
        assert!(approvals
            .iter()
            .all(|a| a.status == crate::memory::ApprovalStatus::Allowed));
    }
}
