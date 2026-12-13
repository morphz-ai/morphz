//! End-to-end approval ordering with only the model and native Mac driver replaced.
use super::*;
use base64::Engine as _;

#[derive(Default)]
struct Navigate {
    step: AtomicU64,
    first_screenshot: std::sync::OnceLock<String>,
}

fn fixture_jpeg() -> String {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(8, 8, image::Rgb([91, 91, 91])))
        .write_to(&mut bytes, image::ImageFormat::Jpeg)
        .unwrap();
    base64::engine::general_purpose::STANDARD.encode(bytes.into_inner())
}

#[async_trait::async_trait]
impl Client for Navigate {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let i = self.step.fetch_add(1, Ordering::SeqCst);
        let window = if i < 4 {
            "52-400-123-456"
        } else {
            "77-400-123-456"
        };
        let result = || -> Result<&str, RuntimeError> {
            Ok(messages
                .iter()
                .rev()
                .find(|m| m.role == "tool")
                .ok_or("no tool result")?
                .content
                .as_str())
        };
        let frame = || -> Result<String, RuntimeError> {
            let content = result()?;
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
            1 => {
                let uri = result()?
                    .split_once(crate::model_input::ATTACHMENT_URI_PREFIX)
                    .ok_or("missing screenshot URI")?
                    .1
                    .split(|c: char| !(c.is_ascii_alphanumeric() || "-_./".contains(c)))
                    .next()
                    .unwrap();
                self.first_screenshot
                    .set(format!(
                        "{}{uri}",
                        crate::model_input::ATTACHMENT_URI_PREFIX
                    ))
                    .unwrap();
                json!({"action":"focus","window":window,"frame":frame()?})
            }
            2 | 4 => json!({"action":"observe","window":window}),
            3 => json!({"action":"click","window":window,"frame":frame()?,"x":0.3,"y":0.5}),
            5 => json!({"action":"press","window":window,"frame":frame()?,"element":"0.1"}),
            6 => json!({"action":"release","window":"52-400-123-456"}),
            // A crop distinguishes the new read result from the old full-frame image.
            7 => {
                json!({"path":self.first_screenshot.get().unwrap(),"view":"image","select":{"crop":[1,1,3,2]}})
            }
            8 => {
                let image = messages
                    .iter()
                    .filter_map(crate::llm::model_attachments)
                    .flatten()
                    .find(|a| a.name == "image-preview.png")
                    .ok_or("re-reading the released window did not return pixels")?;
                let png = base64::engine::general_purpose::STANDARD.decode(image.data_base64)?;
                let crop = image::load_from_memory(&png)?.to_rgb8();
                assert_eq!(crop.dimensions(), (3, 2));
                assert_eq!(crop.get_pixel(1, 1).0, [91, 91, 91]);
                return Ok(text_response("navigation-complete"));
            }
            _ => return Err("extra model evaluation".into()),
        };
        Ok(Response {
            content: String::new(),
            tool_calls: vec![ToolCallRepr {
                id: format!("navigate-{i}"),
                r#type: "function".into(),
                func_name: if i == 7 { "read" } else { "computer_use" }.into(),
                arguments: args.to_string(),
            }],
        })
    }
}

#[tokio::test]
async fn computer_use_shares_one_auto_review_and_can_read_screenshot_after_release() {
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
        let artifacts = tempfile::tempdir().unwrap();
        config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
        config.permissions.mode = mode;
        config.orchestrator.session_posture.enabled = false;
        let runtime = MorphzRuntime::builder(config, Arc::new(Navigate::default()))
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
                json!({"source":{"window":args["window"],"app":"Fixture"},"local_revision":"1","jpeg":fixture_jpeg(),"elements":[{"element":"0.1","role":"AXButton"}]}),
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
        assert_eq!(jobs.len(), 8);
        assert_eq!(jobs.iter().filter(|job| job.tool_name == "read").count(), 1);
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
