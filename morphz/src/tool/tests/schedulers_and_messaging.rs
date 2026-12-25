use super::*;

#[cfg(unix)]
#[test]
fn denied_group_cleanup_requires_proven_absence_and_never_relaxes_live_or_unknown_groups() {
    let mut checks = 0;
    let mut delays = Vec::new();
    assert!(exited_group_is_proven_after_denial(
        || {
            checks += 1;
            Ok(checks < 3)
        },
        |delay| delays.push(delay),
    ));
    assert_eq!(checks, 3);
    assert_eq!(delays, vec![std::time::Duration::from_millis(5); 2]);
    checks = 0;
    delays.clear();
    assert!(!exited_group_is_proven_after_denial(
        || {
            checks += 1;
            Ok(true)
        },
        |delay| delays.push(delay),
    ));
    assert_eq!(
        checks, 3,
        "a live or inaccessible group never becomes a successful cleanup"
    );
    assert_eq!(delays.len(), 2, "bounded checks are not an unending retry");
    assert!(!exited_group_is_proven_after_denial(
        || Err("inspection unavailable".into()),
        |_| panic!("unknown inspection must fail closed immediately"),
    ));
    assert!(exited_group_is_proven_after_denial(
        || Ok(false),
        |_| panic!("proven absence needs no grace or signal retry"),
    ));
}

#[tokio::test]
async fn observed_background_exit_retries_terminal_commit_until_durable() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_for_commit = Arc::clone(&attempts);
    let committed = retry_background_terminal_commit(
        "job-terminal-retry",
        std::time::Duration::from_millis(1),
        move || {
            let attempts = Arc::clone(&attempts_for_commit);
            async move {
                if attempts.fetch_add(1, AtomicOrdering::SeqCst) == 0 {
                    return Err::<bool, Box<dyn std::error::Error + Send + Sync>>(
                        std::io::Error::other("transient Store failure").into(),
                    );
                }
                Ok(true)
            }
        },
    )
    .await;

    assert!(committed);
    assert_eq!(attempts.load(AtomicOrdering::SeqCst), 2);
}

#[test]
fn cancellation_request_stops_background_execution_heartbeat() {
    assert!(should_renew_background_execution(
        ExecutionJobStatus::Running,
        true,
        false,
    ));
    assert!(!should_renew_background_execution(
        ExecutionJobStatus::Running,
        true,
        true,
    ));
    assert!(!should_renew_background_execution(
        ExecutionJobStatus::Running,
        false,
        false,
    ));
    assert!(!should_renew_background_execution(
        ExecutionJobStatus::Cancelled,
        true,
        false,
    ));
}

#[cfg(unix)]
#[test]
fn noninteractive_child_probe() {
    if std::env::var_os("MORPHZ_NONINTERACTIVE_CHILD_PROBE").is_none() {
        return;
    }

    assert_eq!(
        unsafe { nix::libc::getsid(0) },
        unsafe { nix::libc::getpid() },
        "child must lead a detached session"
    );
    let mut byte = [0_u8; 1];
    assert_eq!(
        std::io::Read::read(&mut std::io::stdin(), &mut byte).unwrap(),
        0,
        "non-interactive stdin must immediately return EOF"
    );
    let tty = std::ffi::CString::new("/dev/tty").unwrap();
    assert_eq!(
        unsafe { nix::libc::open(tty.as_ptr(), nix::libc::O_RDONLY) },
        -1,
        "detached child must not be able to open a controlling terminal"
    );
    assert_eq!(std::env::var("SSH_ASKPASS_REQUIRE").as_deref(), Ok("never"));
}

#[cfg(unix)]
#[tokio::test]
async fn noninteractive_process_has_no_input_or_controlling_terminal() {
    let module = module_path!()
        .split_once("::")
        .map_or(module_path!(), |(_, rest)| rest);
    let probe_test = format!("{module}::noninteractive_child_probe");
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .arg("--exact")
        .arg(&probe_test)
        .arg("--nocapture")
        .env("MORPHZ_NONINTERACTIVE_CHILD_PROBE", "1")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    configure_noninteractive_process(&mut command, false);

    let output = tokio::time::timeout(std::time::Duration::from_secs(2), command.output())
        .await
        .expect("non-interactive child must not wait for terminal input")
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "stdout: {stdout}\nstderr: {stderr}"
    );
    assert!(
        stdout.contains(&format!("test {probe_test} ... ok"))
            && stdout.contains("test result: ok. 1 passed; 0 failed; 0 ignored;"),
        "child probe did not execute exactly 1 passing test ({probe_test}):\nstdout: {stdout}\nstderr: {stderr}"
    );
}

#[test]
fn skill_frontmatter_parser_supports_inline_and_folded_descriptions() {
    let inline = r#"---
name: compact-search
description: "Find information using the smallest relevant capability."
---
Body
"#;
    assert_eq!(
        parse_skill_frontmatter("fallback", inline),
        (
            "compact-search".to_string(),
            "Find information using the smallest relevant capability.".to_string()
        )
    );

    let folded = r#"---
name: capability-router
description: >
  Discover a relevant capability only when direct tools are insufficient.
  Read only the selected operational description.
---
Body
"#;
    assert_eq!(
        parse_skill_frontmatter("fallback", folded),
        (
            "capability-router".to_string(),
            "Discover a relevant capability only when direct tools are insufficient. Read only the selected operational description.".to_string()
        )
    );
}

#[tokio::test]
async fn skill_catalog_is_compact_structured_and_deterministic() {
    let tmp = TempDir::new().unwrap();
    for (directory, name, description) in [
        ("z-last", "zeta", "Last capability"),
        ("a-first", "alpha", "First capability"),
    ] {
        let skill_dir = tmp.path().join(directory);
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {description}\n---\n"),
        )
        .unwrap();
    }

    let (skills, scanned_roots) =
        discover_skills_in_roots(&[tmp.path().to_path_buf()], "edge-test", None)
            .await
            .unwrap();
    assert_eq!(scanned_roots.len(), 1);
    assert!(scanned_roots[0].exists);
    assert!(scanned_roots[0].readable);
    assert_eq!(
        skills
            .iter()
            .map(|skill| skill.name.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha", "zeta"]
    );
    let encoded = serde_json::to_value(&skills).unwrap();
    assert_eq!(encoded[0]["description"], "First capability");
    assert_eq!(encoded[0]["target_id"], "edge-test");
    assert!(std::path::Path::new(encoded[0]["path"].as_str().unwrap())
        .ends_with(std::path::Path::new("a-first").join("SKILL.md")));
}

#[tokio::test]
async fn list_skills_reports_target_id_scanned_roots_and_enforces_permission_boundaries() {
    let temp = TempDir::new().unwrap();
    let workspace = temp.path().join("workspace");
    let skills_root = temp.path().join("skills");
    let missing_root = temp.path().join("missing-skills");
    std::fs::create_dir_all(workspace.join(".morphz")).unwrap();
    std::fs::create_dir_all(skills_root.join("pdf")).unwrap();
    std::fs::write(
        skills_root.join("pdf").join("SKILL.md"),
        "---\nname: pdf\ndescription: Process PDFs\n---\n",
    )
    .unwrap();
    let secret_file = workspace.join(".env.local");
    std::fs::write(&secret_file, "SECRET=top-secret\n").unwrap();
    #[cfg(unix)]
    {
        std::fs::create_dir_all(skills_root.join("escape")).unwrap();
        std::os::unix::fs::symlink(&secret_file, skills_root.join("escape").join("SKILL.md"))
            .unwrap();
    }

    let config = PermissionConfig {
        mode: PermissionMode::AutoReview,
        workspace_root: workspace.to_string_lossy().into_owned(),
        read_only_outside_workspace: true,
        protected_paths: vec![".env.local".to_string()],
        ..Default::default()
    };
    let broker = broker_from_config(Arc::new(config));
    let tool = Arc::new(
        ListSkillsTool::new_with_permissions(Arc::clone(&broker))
            .with_roots_for_test(vec![skills_root.clone(), missing_root.clone()]),
    );

    assert_eq!(tool.execution_class(), ToolExecutionClass::PhysicalJob);
    assert_eq!(
        tool.execution_routing(),
        ToolExecutionRouting::TargetInspection
    );
    let registry = Registry::new();
    registry.register(tool.clone());
    assert!(registry
        .physical_tool_names()
        .iter()
        .any(|name| name == "list_skills"));
    let def = registry
        .definitions()
        .into_iter()
        .find(|entry| entry.name == "list_skills")
        .unwrap();
    assert!(def.parameters["properties"].get("target").is_some());

    let result = CURRENT_EXECUTION_TARGET_ID
        .scope(Some("edge-linux-1".to_string()), tool.execute("{}"))
        .await
        .unwrap();
    let payload: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(payload["target_id"], "edge-linux-1");
    assert_eq!(payload["skills"].as_array().unwrap().len(), 1);
    assert_eq!(payload["skills"][0]["name"], "pdf");
    assert_eq!(payload["skills"][0]["target_id"], "edge-linux-1");
    let roots = payload["scanned_roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0]["exists"], true);
    assert_eq!(roots[0]["readable"], true);
    assert_eq!(roots[1]["exists"], false);
    assert_eq!(roots[1]["readable"], false);
    #[cfg(unix)]
    {
        assert_eq!(payload["status"], "partial");
        assert!(roots[0]["error"]
            .as_str()
            .unwrap()
            .contains("protected_paths"));
    }

    let locked_config = PermissionConfig {
        mode: PermissionMode::Custom,
        workspace_root: workspace.to_string_lossy().into_owned(),
        read_only_outside_workspace: false,
        sandbox_mode: SandboxMode::WorkspaceWrite,
        ..Default::default()
    };
    let locked_broker = broker_from_config(Arc::new(locked_config));
    let locked_tool =
        ListSkillsTool::new_with_permissions(locked_broker).with_roots_for_test(vec![skills_root]);
    let locked_payload: serde_json::Value = serde_json::from_str(
        &CURRENT_EXECUTION_TARGET_ID
            .scope(Some("edge-locked".to_string()), locked_tool.execute("{}"))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(locked_payload["status"], "unreadable");
    assert_eq!(locked_payload["target_id"], "edge-locked");
    assert_eq!(locked_payload["scanned_roots"][0]["readable"], false);
    assert!(locked_payload["scanned_roots"][0]["error"]
        .as_str()
        .unwrap()
        .contains("read_roots"));
}

struct InMemorySecretBackendForTest {
    values: std::sync::Mutex<HashMap<String, String>>,
}

impl crate::secret_store::SecretValueBackend for InMemorySecretBackendForTest {
    fn backend_id(&self) -> &'static str {
        "in_memory_test"
    }

    fn storage_kind(&self) -> &'static str {
        "memory"
    }

    fn put(&self, locator: &str, value: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap()
            .insert(locator.to_string(), value.to_string());
        Ok(())
    }

    fn get(&self, locator: &str) -> Result<Option<String>, String> {
        Ok(self.values.lock().unwrap().get(locator).cloned())
    }

    fn delete(&self, locator: &str) -> Result<bool, String> {
        Ok(self.values.lock().unwrap().remove(locator).is_some())
    }
}

#[tokio::test]
async fn list_secrets_resolves_thread_session_and_authorized_explicit_target_scope() {
    use crate::memory::{
        ExecutionTargetAuthorizationScope, ExecutionTargetAuthorizationStore as _,
        ExecutionTargetKind, ExecutionTargetRegistration, ExecutionTargetStatus,
        ExecutionTargetStore as _, NewExecutionTargetAuthorization,
    };
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-secret".to_string(),
                title: "Secret Agent".to_string(),
                root_context_id: "context-secret".to_string(),
            },
            NewCognitiveContext {
                id: "context-secret".to_string(),
                agent_id: "agent-secret".to_string(),
                title: "Secret Context".to_string(),
            },
            NewSession {
                id: "session-secret".to_string(),
                agent_id: "agent-secret".to_string(),
                context_id: "context-secret".to_string(),
                parent_session_id: None,
                title: "Secret Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .update_session(
            "session-secret",
            crate::memory::SessionUpdate {
                default_target_id: Some(Some("edge-session".to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let bound_thread = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-bound".to_string(),
            agent_id: "agent-secret".to_string(),
            context_id: "context-secret".to_string(),
            session_id: "session-secret".to_string(),
            initiating_principal_id: Some("principal-a".to_string()),
            root_turn_id: "turn-bound".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "llm".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::runtime("test"),
        })
        .await
        .unwrap();
    store
        .bind_thread_target(&bound_thread.id, bound_thread.revision, "edge-thread")
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-unbound".to_string(),
            agent_id: "agent-secret".to_string(),
            context_id: "context-secret".to_string(),
            session_id: "session-secret".to_string(),
            initiating_principal_id: Some("principal-a".to_string()),
            root_turn_id: "turn-unbound".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "llm".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::runtime("test"),
        })
        .await
        .unwrap();
    for (target_id, owner) in [
        ("edge-session", "principal-a"),
        ("edge-thread", "principal-a"),
        ("edge-explicit", "principal-a"),
        ("edge-scoped", "principal-a"),
        ("edge-foreign", "principal-b"),
    ] {
        store
            .register_execution_target(ExecutionTargetRegistration {
                id: target_id.to_string(),
                owner_principal_id: Some(owner.to_string()),
                provider_node_id: Some(format!("node-{target_id}")),
                kind: ExecutionTargetKind::EdgeNode,
                name: target_id.to_string(),
                status: ExecutionTargetStatus::Online,
                platform: Some("linux-x86_64".to_string()),
                workspace_root: Some("/workspace".to_string()),
                capabilities: vec!["exec".to_string()],
                metadata: serde_json::json!({}),
                policy_digest: "digest".to_string(),
                last_seen_at: None,
            })
            .await
            .unwrap();
    }
    store
        .authorize_execution_target(NewExecutionTargetAuthorization {
            id: "auth-edge-scoped".to_string(),
            target_id: "edge-scoped".to_string(),
            owner_principal_id: "principal-a".to_string(),
            scope: ExecutionTargetAuthorizationScope::Context,
            scope_id: "other-context".to_string(),
        })
        .await
        .unwrap();

    let secret_dir = TempDir::new().unwrap();
    let secrets = Arc::new(
        crate::secret_store::SecretStore::new(
            secret_dir.path().join("secrets.json"),
            Arc::new(InMemorySecretBackendForTest {
                values: Default::default(),
            }),
        )
        .unwrap(),
    );
    secrets
        .put(
            "EDGE_SESSION_TOKEN",
            "v1",
            crate::secret_store::SecretScopeKind::ExecutionTarget,
            Some("edge-session".to_string()),
        )
        .unwrap();
    secrets
        .put(
            "EDGE_THREAD_TOKEN",
            "v2",
            crate::secret_store::SecretScopeKind::ExecutionTarget,
            Some("edge-thread".to_string()),
        )
        .unwrap();
    secrets
        .put(
            "EDGE_EXPLICIT_TOKEN",
            "v3",
            crate::secret_store::SecretScopeKind::ExecutionTarget,
            Some("edge-explicit".to_string()),
        )
        .unwrap();
    secrets
        .put(
            "EDGE_FOREIGN_TOKEN",
            "v4",
            crate::secret_store::SecretScopeKind::ExecutionTarget,
            Some("edge-foreign".to_string()),
        )
        .unwrap();

    let tool = ListSecretsTool::new(secrets).with_target_scope(
        store.clone() as Arc<dyn SessionStore>,
        store.clone() as Arc<dyn ThreadStore>,
        store.clone() as Arc<dyn ExecutionTargetStore>,
        store as Arc<dyn ExecutionTargetAuthorizationStore>,
    );

    async fn run_in_thread(
        tool: &ListSecretsTool,
        thread_id: &str,
        args: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let route = ToolCausalRoute {
            thread_id: thread_id.to_string(),
            activation_id: "act-1".to_string(),
            model_attempt_id: None,
            root_turn_id: "turn-1".to_string(),
            trigger_event_id: "evt-1".to_string(),
            trigger_sequence: 1,
        };
        CURRENT_SESSION_ID
            .scope(
                "session-secret".to_string(),
                CURRENT_CONTEXT_ID.scope(
                    "context-secret".to_string(),
                    CURRENT_PRINCIPAL_ID.scope(
                        Some("principal-a".to_string()),
                        CURRENT_CAUSAL_ROUTE.scope(
                            Some(route),
                            CURRENT_EXECUTION_JOB.scope(None, tool.execute(args)),
                        ),
                    ),
                ),
            )
            .await
    }

    let bound_payload: serde_json::Value =
        serde_json::from_str(&run_in_thread(&tool, "thread-bound", "{}").await.unwrap()).unwrap();
    assert_eq!(bound_payload["target_id"], "edge-thread");
    assert_eq!(bound_payload["secrets"][0]["name"], "EDGE_THREAD_TOKEN");

    let unbound_payload: serde_json::Value =
        serde_json::from_str(&run_in_thread(&tool, "thread-unbound", "{}").await.unwrap()).unwrap();
    assert_eq!(unbound_payload["target_id"], "edge-session");
    assert_eq!(unbound_payload["secrets"][0]["name"], "EDGE_SESSION_TOKEN");

    let explicit_payload: serde_json::Value = serde_json::from_str(
        &run_in_thread(&tool, "thread-unbound", r#"{"target":"edge-explicit"}"#)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(explicit_payload["target_id"], "edge-explicit");
    assert_eq!(
        explicit_payload["secrets"][0]["name"],
        "EDGE_EXPLICIT_TOKEN"
    );

    let foreign_err = run_in_thread(&tool, "thread-unbound", r#"{"target":"edge-foreign"}"#)
        .await
        .unwrap_err()
        .to_string();
    assert!(foreign_err.contains("not authorized"));

    let scoped_err = run_in_thread(&tool, "thread-unbound", r#"{"target":"edge-scoped"}"#)
        .await
        .unwrap_err()
        .to_string();
    assert!(scoped_err.contains("scoped authorization"));
}

#[tokio::test]
async fn principal_tool_uses_runtime_identity_and_returns_only_owned_sessions() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "verify-agent".to_string(),
                title: "Verify Agent".to_string(),
                root_context_id: "verify-context".to_string(),
            },
            NewCognitiveContext {
                id: "verify-context".to_string(),
                agent_id: "verify-agent".to_string(),
                title: "Verify Context".to_string(),
            },
            NewSession {
                id: "verify-session".to_string(),
                agent_id: "verify-agent".to_string(),
                context_id: "verify-context".to_string(),
                parent_session_id: None,
                title: "Verify Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .ensure_principal(NewPrincipal {
            id: "principal:a".to_string(),
            provider_id: "test".to_string(),
            assurance: "verified".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("verify-session", "principal:a")
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "owned-session".to_string(),
            agent_id: "verify-agent".to_string(),
            context_id: "verify-context".to_string(),
            parent_session_id: None,
            title: "Owned".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("owned-session", "principal:a")
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "foreign-session".to_string(),
            agent_id: "verify-agent".to_string(),
            context_id: "verify-context".to_string(),
            parent_session_id: None,
            title: "Foreign".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_principal(NewPrincipal {
            id: "principal:b".to_string(),
            provider_id: "test".to_string(),
            assurance: "verified".to_string(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("foreign-session", "principal:b")
        .await
        .unwrap();
    let tool = PrincipalTool::new(store as Arc<dyn SessionStore>);
    let schema = tool.definition().parameters;
    assert_eq!(schema["type"], "object");
    assert!(schema.get("oneOf").is_none());
    assert_eq!(schema["required"], serde_json::json!(["action"]));
    assert_eq!(schema["additionalProperties"], false);

    let execute = |claim: &'static str| {
        let tool = &tool;
        CURRENT_SESSION_ID.scope(
            "verify-session".to_string(),
            CURRENT_PRINCIPAL_ID.scope(Some("principal:a".to_string()), async move {
                tool.execute(
                    &serde_json::json!({
                        "action": "verify_identity",
                        "claimed_principal_id": claim
                    })
                    .to_string(),
                )
                .await
                .unwrap()
            }),
        )
    };
    let verified: serde_json::Value = serde_json::from_str(&execute("principal:a").await).unwrap();
    assert_eq!(verified["verified"], true);
    assert_eq!(verified["authority"], "runtime");
    let rejected: serde_json::Value = serde_json::from_str(&execute("principal:b").await).unwrap();
    assert_eq!(rejected["verified"], false);
    assert_eq!(rejected["active_principal_id"], "principal:a");

    let listed = CURRENT_SESSION_ID
        .scope(
            "verify-session".to_string(),
            CURRENT_PRINCIPAL_ID.scope(Some("principal:a".to_string()), async {
                tool.execute(r#"{"action":"list_sessions"}"#).await.unwrap()
            }),
        )
        .await;
    let listed: serde_json::Value = serde_json::from_str(&listed).unwrap();
    let session_ids = listed["session_ids"].as_array().unwrap();
    assert_eq!(session_ids.len(), 2);
    assert!(session_ids.iter().any(|id| id == "verify-session"));
    assert!(session_ids.iter().any(|id| id == "owned-session"));
    assert!(!session_ids.iter().any(|id| id == "foreign-session"));

    for (session_id, belongs) in [
        ("owned-session", true),
        ("foreign-session", false),
        ("missing-session", false),
    ] {
        let result = CURRENT_SESSION_ID
            .scope(
                "verify-session".to_string(),
                CURRENT_PRINCIPAL_ID.scope(Some("principal:a".to_string()), async {
                    tool.execute(
                        &serde_json::json!({
                            "action": "verify_session",
                            "session_id": session_id
                        })
                        .to_string(),
                    )
                    .await
                    .unwrap()
                }),
            )
            .await;
        let result: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result["belongs"], belongs);
    }
}

#[tokio::test]
async fn send_message_routes_to_another_session_without_ending_current_evaluation() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-a".to_string(),
            title: "Agent A".to_string(),
            root_context_id: "context-a".to_string(),
        })
        .await
        .unwrap();
    for context_id in ["context-a", "context-b"] {
        store
            .ensure_context(NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "agent-a".to_string(),
                title: context_id.to_string(),
            })
            .await
            .unwrap();
    }
    for (session_id, context_id) in [("session-a", "context-a"), ("session-b", "context-b")] {
        store
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: "agent-a".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    bus.subscribe(
        "chat/outbound_message".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let tool = SendMessageTool::new(
        Arc::clone(&bus),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    );
    let arguments = serde_json::json!({
        "session_id": "session-b",
        "content": "background task finished"
    })
    .to_string();
    let result = CURRENT_SESSION_ID
        .scope(
            "session-a".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-a".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-a".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(None, tool.execute(&arguments)),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(receipt["status"], "sent");
    assert!(receipt["guidance"]
        .as_str()
        .unwrap()
        .contains("current Evaluation has not ended"));

    let event = receiver.recv().await.unwrap();
    assert_eq!(event.payload["session_id"], "session-b");
    assert_eq!(event.payload["context_id"], "context-b");
    assert_eq!(event.payload["source_session_id"], "session-a");
    assert_eq!(event.payload["text"], "background task finished");
    assert!(store
        .list_context_thread_signals("context-b", None)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn send_message_enforces_principal_boundaries_and_allows_collaborator_to_owner_reports() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-p".to_string(),
            title: "Agent P".to_string(),
            root_context_id: "ctx-p".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "ctx-p".to_string(),
            agent_id: "agent-p".to_string(),
            title: "ctx-p".to_string(),
        })
        .await
        .unwrap();
    let service_same_ns = "morphz:service:0123456789abcdef";
    let service_other_ns = "morphz:service:fedcba9876543210";
    let owner = "morphz:owner:0123456789abcdef";
    let collab_a = "morphz:collab:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let collab_b = "morphz:collab:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let shared_a = "morphz:shared:cccccccccccccccccccccccccccccccc";
    let shared_b = "morphz:shared:dddddddddddddddddddddddddddddddd";
    let member_a = "morphz:member:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    let member_b = "morphz:member:ffffffffffffffffffffffffffffffff";
    for pid in [
        owner,
        service_same_ns,
        service_other_ns,
        collab_a,
        collab_b,
        shared_a,
        shared_b,
        member_a,
        member_b,
    ] {
        store
            .ensure_principal(NewPrincipal {
                id: pid.to_string(),
                provider_id: "test".to_string(),
                assurance: "verified".to_string(),
                display_name: None,
            })
            .await
            .unwrap();
    }
    for (sid, pid) in [
        ("sess-owner-desk", owner),
        ("sess-owner-wechat", owner),
        ("sess-collab-a", collab_a),
        ("sess-collab-b", collab_b),
        ("sess-shared-a", shared_a),
        ("sess-shared-b", shared_b),
        ("sess-member-a", member_a),
        ("sess-member-b", member_b),
    ] {
        store
            .create_session_for_principal(
                NewSession {
                    id: sid.to_string(),
                    agent_id: "agent-p".to_string(),
                    context_id: "ctx-p".to_string(),
                    parent_session_id: None,
                    title: sid.to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
                pid,
            )
            .await
            .unwrap();
    }

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(8);
    bus.subscribe(
        "chat/outbound_message".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let tool = SendMessageTool::new(
        Arc::clone(&bus),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    );
    let run = |source: &str, target: &str, principal: &str, attempt: &str, content: &str| {
        let args = serde_json::json!({ "session_id": target, "content": content }).to_string();
        let source = source.to_string();
        let principal = principal.to_string();
        let attempt = attempt.to_string();
        let tool = &tool;
        async move {
            CURRENT_SESSION_ID
                .scope(
                    source,
                    CURRENT_CONTEXT_ID.scope(
                        "ctx-p".to_string(),
                        CURRENT_ATTEMPT_ID.scope(
                            attempt,
                            CURRENT_PRINCIPAL_ID.scope(
                                Some(principal),
                                CURRENT_CAUSAL_ROUTE.scope(None, tool.execute(&args)),
                            ),
                        ),
                    ),
                )
                .await
        }
    };

    // Allowed: same owner across sessions
    assert!(run(
        "sess-owner-desk",
        "sess-owner-wechat",
        owner,
        "att-1",
        "hi wechat"
    )
    .await
    .is_ok());
    let ev_owner = receiver.recv().await.unwrap();
    assert_eq!(ev_owner.payload["session_id"], "sess-owner-wechat");

    // Allowed: collaborator reporting passively to owner twice in one attempt; distinct timeline entry_id
    assert!(run(
        "sess-collab-a",
        "sess-owner-wechat",
        collab_a,
        "att-c1",
        "report 1"
    )
    .await
    .is_ok());
    assert!(run(
        "sess-collab-a",
        "sess-owner-wechat",
        collab_a,
        "att-c1",
        "report 2"
    )
    .await
    .is_ok());
    let ev_c1 = receiver.recv().await.unwrap();
    let ev_c2 = receiver.recv().await.unwrap();
    let m1 = crate::memory::session_timeline::classify(&ev_c1, 1).expect("timeline entry 1");
    let m2 = crate::memory::session_timeline::classify(&ev_c2, 2).expect("timeline entry 2");
    assert_ne!(m1.entry_id, m2.entry_id);
    assert_eq!(m1.entry_id, ev_c1.id);
    assert_eq!(m2.entry_id, ev_c2.id);

    // Allowed: matching-namespace service delivering passive report to owner
    assert!(run(
        "sess-owner-desk",
        "sess-owner-wechat",
        service_same_ns,
        "att-s1",
        "service report"
    )
    .await
    .is_ok());
    let ev_srv = receiver.recv().await.unwrap();
    assert_eq!(ev_srv.payload["session_id"], "sess-owner-wechat");
    assert_eq!(ev_srv.payload["principal_id"], service_same_ns);

    // Denied: cross-namespace service to owner, and same-namespace service to shared session
    for (srv, target) in [
        (service_other_ns, "sess-owner-wechat"),
        (service_same_ns, "sess-shared-a"),
    ] {
        let err = run("sess-owner-desk", target, srv, "att-deny", "nope")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("may not deliver a message"),
            "unexpected err: {err}"
        );
    }

    // Denied: collaborator to shared/other collaborator/team member
    for target in ["sess-shared-a", "sess-collab-b", "sess-member-a"] {
        let err = run("sess-collab-a", target, collab_a, "att-deny", "nope")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("may not deliver a message"),
            "unexpected err: {err}"
        );
    }
    // Denied: shared member to owner or another shared member
    for target in ["sess-owner-wechat", "sess-shared-b"] {
        let err = run("sess-shared-a", target, shared_a, "att-deny", "nope")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("may not deliver a message"),
            "unexpected err: {err}"
        );
    }
    // Denied: team member A to team member B
    let err = run(
        "sess-member-a",
        "sess-member-b",
        member_a,
        "att-deny",
        "nope",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(
        err.contains("may not deliver a message"),
        "unexpected err: {err}"
    );
}

#[tokio::test]
async fn session_signal_commits_one_target_dialogue_turn_and_is_idempotent() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-session-signal".to_string(),
            title: "Session Signal Agent".to_string(),
            root_context_id: "context-session-signal-a".to_string(),
        })
        .await
        .unwrap();
    for context_id in ["context-session-signal-a", "context-session-signal-b"] {
        store
            .ensure_context(NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "agent-session-signal".to_string(),
                title: context_id.to_string(),
            })
            .await
            .unwrap();
    }
    for (session_id, context_id) in [
        ("session-session-signal-a", "context-session-signal-a"),
        ("session-session-signal-b", "context-session-signal-b"),
    ] {
        store
            .ensure_session(NewSession {
                id: session_id.to_string(),
                agent_id: "agent-session-signal".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
    }

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/session_signal".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let tool = SessionSignalTool::new(
        Arc::clone(&bus),
        Arc::clone(&store) as Arc<dyn EventStore>,
        Arc::clone(&store) as Arc<dyn SessionStore>,
    );
    let arguments = serde_json::json!({
        "session_id": "session-session-signal-b",
        "content": "Please review the launch plan"
    })
    .to_string();
    let route = Some(ToolCausalRoute {
        thread_id: "thread-session-signal-a".to_string(),
        activation_id: "activation-session-signal-a".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-session-signal-a".to_string(),
        trigger_event_id: "trigger-session-signal-a".to_string(),
        trigger_sequence: 7,
    });
    let execute = || {
        CURRENT_SESSION_ID.scope(
            "session-session-signal-a".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-session-signal-a".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-session-signal-a".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(route.clone(), tool.execute(&arguments)),
                ),
            ),
        )
    };

    let first: serde_json::Value = serde_json::from_str(&execute().await.unwrap()).unwrap();
    assert_eq!(first["status"], "signalled");
    assert_eq!(first["duplicate"], false);
    let event = receiver.recv().await.unwrap();
    assert_eq!(event.topic, "chat/session_signal");
    assert_eq!(event.payload["context_id"], "context-session-signal-b");
    assert_eq!(event.payload["session_id"], "session-session-signal-b");
    assert_eq!(
        event.payload["source_context_id"],
        "context-session-signal-a"
    );
    assert_eq!(
        event.payload["source_session_id"],
        "session-session-signal-a"
    );
    assert_eq!(event.payload["cross_context"], true);

    let second: serde_json::Value = serde_json::from_str(&execute().await.unwrap()).unwrap();
    assert_eq!(second["duplicate"], true);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), receiver.recv())
            .await
            .is_err()
    );
    let signals = store
        .list_context_thread_signals("context-session-signal-b", None)
        .await
        .unwrap();
    assert_eq!(
        signals
            .iter()
            .filter(|signal| signal.event_id == event.id)
            .count(),
        1
    );
    let target_thread = store.get_thread_by_root(&event.id).await.unwrap().unwrap();
    assert_eq!(target_thread.session_id, "session-session-signal-b");
    assert_eq!(target_thread.context_id, "context-session-signal-b");
    assert_eq!(target_thread.kind, ThreadKind::DialogueTurn);
}

#[tokio::test]
async fn session_signal_enforces_same_principal_rejects_missing_and_backfills_sequence() {
    use crate::memory::DeliveryIngressStore;
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-sig-p".to_string(),
            title: "Signal P Agent".to_string(),
            root_context_id: "ctx-sig-p".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "ctx-sig-p".to_string(),
            agent_id: "agent-sig-p".to_string(),
            title: "ctx-sig-p".to_string(),
        })
        .await
        .unwrap();
    let owner = "morphz:owner:0123456789abcdef";
    let shared = "morphz:shared:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let collab = "morphz:collab:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    for pid in [owner, shared, collab] {
        store
            .ensure_principal(NewPrincipal {
                id: pid.to_string(),
                provider_id: "test".to_string(),
                assurance: "verified".to_string(),
                display_name: None,
            })
            .await
            .unwrap();
    }
    for (sid, pid) in [
        ("sess-sig-owner-a", owner),
        ("sess-sig-owner-b", owner),
        ("sess-sig-shared", shared),
        ("sess-sig-collab", collab),
    ] {
        store
            .create_session_for_principal(
                NewSession {
                    id: sid.to_string(),
                    agent_id: "agent-sig-p".to_string(),
                    context_id: "ctx-sig-p".to_string(),
                    parent_session_id: None,
                    title: sid.to_string(),
                    mount_kind: SessionMountKind::ExistingContext,
                },
                pid,
            )
            .await
            .unwrap();
    }

    // 1. Same principal signal succeeds and backfills sequence
    let make_signal = |id: &str, source: &str, target: &str, principal: Option<&str>| {
        let mut payload = serde_json::Map::from_iter([
            ("agent_id".to_string(), serde_json::json!("agent-sig-p")),
            ("context_id".to_string(), serde_json::json!("ctx-sig-p")),
            ("session_id".to_string(), serde_json::json!(target)),
            (
                "source_context_id".to_string(),
                serde_json::json!("ctx-sig-p"),
            ),
            ("source_session_id".to_string(), serde_json::json!(source)),
            ("source_attempt_id".to_string(), serde_json::json!("att-1")),
            (
                "source_activation_id".to_string(),
                serde_json::json!("act-1"),
            ),
            (
                "source_root_turn_id".to_string(),
                serde_json::json!("root-1"),
            ),
            (
                "source_trigger_event_id".to_string(),
                serde_json::json!("trig-1"),
            ),
            ("correlation_id".to_string(), serde_json::json!(id)),
            ("dedupe_id".to_string(), serde_json::json!(id)),
            ("text".to_string(), serde_json::json!("sync ping")),
            ("cross_context".to_string(), serde_json::json!(false)),
        ]);
        if let Some(p) = principal {
            payload.insert("principal_id".to_string(), serde_json::json!(p));
        }
        Event::new(
            id.to_string(),
            "Agent-SessionSignal".to_string(),
            TYPE_SESSION_SIGNAL.to_string(),
            "chat/session_signal".to_string(),
            payload,
        )
    };
    match store
        .claim_session_signal(&make_signal(
            "sig-ok-1",
            "sess-sig-owner-a",
            "sess-sig-owner-b",
            Some(owner),
        ))
        .await
        .unwrap()
    {
        SessionSignalClaim::Accepted { event } => {
            assert!(
                event.sequence.is_some(),
                "accepted session_signal must backfill sequence"
            );
            assert_eq!(event.payload["principal_id"], owner);
        }
        other => panic!("expected Accepted, got {other:?}"),
    }

    // 2. Cross-principal signals are rejected
    for (id, source, target, p) in [
        ("sig-deny-1", "sess-sig-owner-a", "sess-sig-shared", owner),
        ("sig-deny-2", "sess-sig-collab", "sess-sig-owner-b", collab),
    ] {
        match store
            .claim_session_signal(&make_signal(id, source, target, Some(p)))
            .await
            .unwrap()
        {
            SessionSignalClaim::ForbiddenPrincipal { .. } => {}
            other => panic!("expected ForbiddenPrincipal for {id}, got {other:?}"),
        }
        assert!(store.get_thread_by_root(id).await.unwrap().is_none());
    }

    // 3. Missing principal_id targeting a principal-bound session is rejected
    match store
        .claim_session_signal(&make_signal(
            "sig-deny-missing",
            "sess-sig-owner-a",
            "sess-sig-owner-b",
            None,
        ))
        .await
        .unwrap()
    {
        SessionSignalClaim::ForbiddenPrincipal { principal_id } => {
            assert_eq!(principal_id, "<missing>");
        }
        other => panic!("expected ForbiddenPrincipal for missing principal, got {other:?}"),
    }
    assert!(store
        .get_thread_by_root("sig-deny-missing")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn schedule_tx_persists_and_dispatches_a_timed_spawn_once() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-scheduler".to_string(),
            title: "Scheduler Agent".to_string(),
            root_context_id: "context-scheduler".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-scheduler".to_string(),
            agent_id: "agent-scheduler".to_string(),
            title: "Scheduler Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-scheduler".to_string(),
            agent_id: "agent-scheduler".to_string(),
            context_id: "context-scheduler".to_string(),
            parent_session_id: None,
            title: "Scheduler Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-current".to_string(),
            agent_id: "agent-scheduler".to_string(),
            context_id: "context-scheduler".to_string(),
            session_id: "session-scheduler".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-current".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let sessions = Arc::clone(&store) as Arc<dyn SessionStore>;
    let scheduler = start_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let tool = ScheduleTxTool::new(Arc::clone(&scheduler), sessions);
    let due_at = (chrono::Utc::now() + chrono::Duration::milliseconds(40)).to_rfc3339();
    let arguments = serde_json::json!({
        "operations": [{
            "op": "spawn",
            "lifetime": "attached",
            "client_id": "reminder",
            "intent": "检查长期任务状态并根据真实结果继续",
            "not_before": due_at
        }]
    })
    .to_string();
    let route = Some(ToolCausalRoute {
        thread_id: "thread-current".to_string(),
        activation_id: "work-current".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-current".to_string(),
        trigger_event_id: "user-current".to_string(),
        trigger_sequence: 7,
    });
    let output = CURRENT_SESSION_ID
        .scope(
            "session-scheduler".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-scheduler".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(route, tool.execute(&arguments)),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&output).unwrap();
    assert_eq!(receipt["status"], "committed");
    assert_eq!(receipt["created_thread_ids"].as_array().unwrap().len(), 1);

    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.event_type, TYPE_TOOL_OUTPUT);
    assert_eq!(
        event.payload["intent"],
        "检查长期任务状态并根据真实结果继续"
    );
    assert_eq!(event.payload["session_id"], "session-scheduler");
    let records = store.list_schedules(None, None).await.unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].status, ScheduleStatus::Dispatched);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(80), receiver.recv())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn schedule_tx_atomically_creates_concurrent_tasks_with_independent_models() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-model-batch".to_string(),
            title: "Model Batch Agent".to_string(),
            root_context_id: "context-model-batch".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-model-batch".to_string(),
            agent_id: "agent-model-batch".to_string(),
            title: "Model Batch Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-model-batch".to_string(),
            agent_id: "agent-model-batch".to_string(),
            context_id: "context-model-batch".to_string(),
            parent_session_id: None,
            title: "Model Batch Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-model-batch-current".to_string(),
            agent_id: "agent-model-batch".to_string(),
            context_id: "context-model-batch".to_string(),
            session_id: "session-model-batch".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-model-batch-current".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let scheduler = start_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let tool = ScheduleTxTool::new(
        Arc::clone(&scheduler),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    )
    .with_allowed_evaluation_models(vec!["primary-route".to_string(), "fast-route".to_string()]);
    let arguments = serde_json::json!({
        "operations": [
            {
                "op": "spawn",
                "client_id": "research",
                "intent": "research independently",
                "lifetime": "attached",
                "delay_seconds": 3600,
                "model": "fast-route",
                "reasoning_effort": "low"
            },
            {
                "op": "spawn",
                "client_id": "review",
                "intent": "review independently",
                "lifetime": "attached",
                "delay_seconds": 3600,
                "model": "primary-route",
                "reasoning_effort": "high"
            }
        ],
        "group": {"policy": "all"}
    })
    .to_string();
    let route = Some(ToolCausalRoute {
        thread_id: "thread-model-batch-current".to_string(),
        activation_id: "activation-model-batch".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-model-batch-current".to_string(),
        trigger_event_id: "trigger-model-batch".to_string(),
        trigger_sequence: 1,
    });
    let output = CURRENT_SESSION_ID
        .scope(
            "session-model-batch".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-model-batch".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-model-batch".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(route.clone(), tool.execute(&arguments)),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&output).unwrap();
    assert_eq!(receipt["status"], "committed");
    assert_eq!(receipt["client_receipts"].as_array().unwrap().len(), 2);
    assert_eq!(receipt["thread_groups"].as_array().unwrap().len(), 1);
    let schedules = store.list_schedules(None, None).await.unwrap();
    assert_eq!(schedules.len(), 2);
    assert!(schedules
        .iter()
        .all(|schedule| schedule.dependency_thread_ids.is_empty()));
    assert!(schedules
        .iter()
        .any(|schedule| schedule.model_alias.as_deref() == Some("fast-route")));
    assert!(schedules
        .iter()
        .any(|schedule| schedule.model_alias.as_deref() == Some("primary-route")));
    let reopened = SqliteStore::new(database.path().to_string_lossy().as_ref())
        .await
        .unwrap();
    for schedule in &schedules {
        let expected_effort = if schedule.model_alias.as_deref() == Some("fast-route") {
            "low"
        } else {
            "high"
        };
        assert_eq!(schedule.reasoning_effort.as_deref(), Some(expected_effort));
        assert_eq!(
            reopened.get_schedule(&schedule.id).await.unwrap().as_ref(),
            Some(schedule)
        );
        let thread = reopened
            .get_thread(&schedule.thread_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(thread.model_alias, schedule.model_alias);
        assert_eq!(thread.reasoning_effort, schedule.reasoning_effort);
    }
    let initial = &schedules[0];
    let changed = scheduler
        .reschedule_with_model_selection(
            &initial.id,
            initial.revision,
            initial.not_before,
            None,
            crate::model_selection::ModelSelection {
                model: Some("primary-route".into()),
                reasoning_effort: Some("max".into()),
            },
        )
        .await
        .unwrap();
    let ScheduleMutation::Updated(changed) = changed else {
        panic!("reschedule failed")
    };
    assert_eq!(changed.model_alias.as_deref(), Some("primary-route"));
    assert_eq!(changed.reasoning_effort.as_deref(), Some("max"));
    assert!(matches!(
        scheduler
            .reschedule_with_model_selection(
                &initial.id,
                initial.revision,
                initial.not_before,
                None,
                crate::model_selection::ModelSelection {
                    model: Some("fast-route".into()),
                    reasoning_effort: Some("none".into()),
                }
            )
            .await
            .unwrap(),
        ScheduleMutation::Conflict { .. }
    ));
    assert_eq!(
        reopened.get_schedule(&initial.id).await.unwrap().unwrap(),
        changed
    );
    assert!(tool.execute(&serde_json::json!({"operations": [
        {"op":"spawn", "intent":"valid sibling", "lifetime":"attached", "model":"fast-route"},
        {"op":"spawn", "intent":"invalid sibling", "lifetime":"attached", "reasoning_effort":"typo"}
    ]}).to_string()).await.unwrap_err().to_string().contains("reasoning_effort"));
    assert_eq!(store.list_schedules(None, None).await.unwrap().len(), 2);

    let unauthorized = serde_json::json!({
        "operations": [{
            "op": "spawn",
            "client_id": "forbidden",
            "intent": "must roll back",
            "lifetime": "attached",
            "delay_seconds": 3600,
            "model": "not-authorized"
        }]
    })
    .to_string();
    let error = CURRENT_SESSION_ID
        .scope(
            "session-model-batch".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-model-batch".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-model-batch-forbidden".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(route, tool.execute(&unauthorized)),
                ),
            ),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("allowed_evaluation_models"));
    assert_eq!(store.list_schedules(None, None).await.unwrap().len(), 2);
}

#[tokio::test]
async fn schedule_tx_atomically_creates_objective_singleton_group_and_durable_thread() {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-objective-schedule".to_string(),
            title: "Objective Scheduler Agent".to_string(),
            root_context_id: "context-objective-schedule".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-objective-schedule".to_string(),
            agent_id: "agent-objective-schedule".to_string(),
            title: "Objective Scheduler Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-objective-schedule".to_string(),
            agent_id: "agent-objective-schedule".to_string(),
            context_id: "context-objective-schedule".to_string(),
            parent_session_id: None,
            title: "Objective Scheduler Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-objective-schedule-current".to_string(),
            agent_id: "agent-objective-schedule".to_string(),
            context_id: "context-objective-schedule".to_string(),
            session_id: "session-objective-schedule".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-objective-schedule-current".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let sessions = Arc::clone(&store) as Arc<dyn SessionStore>;
    let scheduler = start_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let tool = ScheduleTxTool::new(Arc::clone(&scheduler), sessions)
        .with_objective_store(Arc::clone(&store) as Arc<dyn ObjectiveStore>)
        .with_allowed_evaluation_models(vec!["goal-model".into()]);
    let arguments = serde_json::json!({
        "operations": [{
            "op": "spawn",
            "lifetime": "durable",
            "objective": {
                "mode": "create",
                "stated_objective": "持续验证并发布独立基准",
                "completion_criteria": "基准可重复运行且报告包含稳定性结论",
                "token_budget": 12000,
                "model": "goal-model",
                "reasoning_effort": "high"
            },
            "client_id": "initial-benchmark",
            "intent": "建立第一轮基准方案",
            "delay_seconds": 3600
        }]
    })
    .to_string();
    let route = Some(ToolCausalRoute {
        thread_id: "thread-objective-schedule-current".to_string(),
        activation_id: "evaluation-objective-schedule".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-objective-schedule-current".to_string(),
        trigger_event_id: "user-objective-schedule".to_string(),
        trigger_sequence: 9,
    });
    let output = CURRENT_SESSION_ID
        .scope(
            "session-objective-schedule".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-objective-schedule".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-objective-schedule".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(route, tool.execute(&arguments)),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&output).unwrap();
    let objective_id = receipt["created_objective_ids"][0]
        .as_str()
        .expect("created objective id");
    let thread_id = receipt["created_thread_ids"][0]
        .as_str()
        .expect("created thread id");
    let group_id = receipt["thread_groups"][0]["group_id"]
        .as_str()
        .expect("created group id");

    let objective = store
        .get_objective(objective_id)
        .await
        .unwrap()
        .expect("objective");
    assert_eq!(objective.status, ObjectiveStatus::Active);
    assert_eq!(objective.token_budget, Some(12000));
    assert_eq!(objective.model_alias.as_deref(), Some("goal-model"));
    assert_eq!(objective.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        objective.wait_condition,
        Some(ObjectiveWaitCondition::ThreadGroup {
            group_id: group_id.to_string()
        })
    );
    let thread = store
        .get_thread(thread_id)
        .await
        .unwrap()
        .expect("durable thread");
    assert_eq!(thread.supervision.lifetime, ThreadLifetime::Durable);
    assert_eq!(thread.model_alias, objective.model_alias);
    assert_eq!(thread.reasoning_effort, objective.reasoning_effort);
    assert_eq!(
        thread.supervision.supervisor_id.as_deref(),
        Some(objective_id)
    );
    assert_eq!(
        thread.supervision.thread_group_id.as_deref(),
        Some(group_id)
    );
    let group = store
        .get_thread_group(group_id)
        .await
        .unwrap()
        .expect("singleton group");
    assert_eq!(group.required_count, 1);
    assert_eq!(group.supervisor_id, objective_id);
    assert_eq!(
        store
            .list_thread_group_members(group_id)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(
        store
            .query(QueryFilter {
                event_id: Some(objective.source_event_id),
                ..QueryFilter::default()
            })
            .await
            .unwrap()
            .len()
            == 1
    );
}

#[tokio::test]
async fn schedule_tx_atomically_binds_existing_objective_to_required_durable_group() {
    assert_existing_objective_dispatches_four_threads("existing").await;
}

#[tokio::test]
async fn schedule_tx_current_objective_dispatches_four_threads_after_revision_change() {
    assert_existing_objective_dispatches_four_threads("current").await;
}

async fn assert_existing_objective_dispatches_four_threads(binding_mode: &str) {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-existing-objective".to_string(),
            title: "Existing Objective Agent".to_string(),
            root_context_id: "context-existing-objective".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-existing-objective".to_string(),
            agent_id: "agent-existing-objective".to_string(),
            title: "Existing Objective Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-existing-objective".to_string(),
            agent_id: "agent-existing-objective".to_string(),
            context_id: "context-existing-objective".to_string(),
            parent_session_id: None,
            title: "Existing Objective Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-existing-objective-current".to_string(),
            agent_id: "agent-existing-objective".to_string(),
            context_id: "context-existing-objective".to_string(),
            session_id: "session-existing-objective".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-existing-objective-current".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-existing".to_string(),
            agent_id: "agent-existing-objective".to_string(),
            context_id: "context-existing-objective".to_string(),
            coordinator_session_id: "session-existing-objective".to_string(),
            delivery_session_id: "session-existing-objective".to_string(),
            parent_objective_id: None,
            source_event_id: "source-objective-existing".to_string(),
            initiating_principal_id: None,
            stated_objective: "持续完成已有目标".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();

    // Editing/claiming an Objective changes its CAS revision, not its
    // executable lifetime. Reproduce the production revision != generation.
    let crate::memory::ObjectiveMutation::Updated(objective) = store
        .edit_objective(
            &objective.id,
            objective.revision,
            "Implement four independent districts",
        )
        .await
        .unwrap()
    else {
        panic!("objective edit must succeed");
    };
    assert_ne!(objective.revision, objective.generation);

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(8);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    // Explicitly drive the clock; no random sleeps or background test race.
    let (scheduler, timers) = build_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let tool = ScheduleTxTool::new(
        Arc::clone(&scheduler),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    )
    .with_objective_store(Arc::clone(&store) as Arc<dyn ObjectiveStore>);
    let binding = if binding_mode == "current" {
        serde_json::json!({"mode": "current"})
    } else {
        serde_json::json!({"mode": "existing", "objective_id": objective.id})
    };
    let arguments = serde_json::json!({
        "operations": (0..4).map(|index| serde_json::json!({
            "op": "spawn",
            "lifetime": "durable",
            "objective": binding,
            "client_id": format!("required-work-{index}"),
            "intent": format!("Implement independent district {index}")
        })).collect::<Vec<_>>()
    })
    .to_string();
    let route = Some(ToolCausalRoute {
        thread_id: "thread-existing-objective-current".to_string(),
        activation_id: "evaluation-existing-objective".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-existing-objective-current".to_string(),
        trigger_event_id: "user-existing-objective".to_string(),
        trigger_sequence: 11,
    });
    let output = CURRENT_SESSION_ID
        .scope(
            "session-existing-objective".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-existing-objective".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-existing-objective".to_string(),
                    CURRENT_OBJECTIVE_ID.scope(
                        Some(objective.id.clone()),
                        CURRENT_CAUSAL_ROUTE.scope(route, tool.execute(&arguments)),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value = serde_json::from_str(&output).unwrap();
    let group_id = receipt["thread_groups"][0]["group_id"]
        .as_str()
        .expect("required durable work must create a group");
    let updated = store
        .get_objective("objective-existing")
        .await
        .unwrap()
        .expect("existing objective");
    assert_eq!(updated.revision, objective.revision + 1);
    assert_eq!(
        updated.wait_condition,
        Some(ObjectiveWaitCondition::ThreadGroup {
            group_id: group_id.to_string(),
        })
    );
    let group = store
        .get_thread_group(group_id)
        .await
        .unwrap()
        .expect("required durable group");
    assert_eq!(group.supervisor_kind, ThreadSupervisorKind::Objective);
    assert_eq!(group.supervisor_id, objective.id);
    assert_eq!(group.required_count, 4);
    assert_eq!(group.generation, objective.generation);
    let bound_events = store
        .query(QueryFilter {
            context_id: Some("context-existing-objective".to_string()),
            topic: Some("objective/thread_group_bound".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(bound_events.len(), 1);
    assert_eq!(bound_events[0].payload["thread_group_id"], group_id);

    // Restart the process-local scheduler before any child is dispatched:
    // all four queued intents must be recovered from durable state.
    drop(tool);
    drop(scheduler);
    drop(timers);
    let (scheduler, timers) = build_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    scheduler.recover().await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 4);
    let mut roots = BTreeSet::new();
    for _ in 0..4 {
        let event = receiver
            .try_recv()
            .expect("each child must actually be dispatched");
        roots.insert(event.payload["root_turn_id"].as_str().unwrap().to_string());
    }
    assert_eq!(roots.len(), 4);
    let schedules = store.list_schedules(None, None).await.unwrap();
    assert_eq!(schedules.len(), 4);
    for schedule in &schedules {
        assert_eq!(schedule.status, ScheduleStatus::Dispatched);
        let thread = store
            .get_thread(&schedule.thread_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(thread.supervision.generation, objective.generation);
        assert!(roots.contains(&thread.root_turn_id));
    }
    assert_eq!(
        store
            .list_context_thread_signals("context-existing-objective", None)
            .await
            .unwrap()
            .len(),
        4
    );
    // Recovery must not re-deliver any already dispatched occurrence.
    scheduler.recover().await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);
    assert!(receiver.try_recv().is_err());
}

#[tokio::test]
async fn schedule_tx_promotes_the_same_attached_thread_to_a_durable_objective() {
    assert_promoted_thread_dispatches("create").await;
}

#[tokio::test]
async fn schedule_tx_promotes_into_edited_existing_objective_and_dispatches() {
    assert_promoted_thread_dispatches("existing").await;
}

async fn assert_promoted_thread_dispatches(binding_mode: &str) {
    let database = TempSqliteDb::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-thread-promotion".to_string(),
            title: "Thread Promotion Agent".to_string(),
            root_context_id: "context-thread-promotion".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-thread-promotion".to_string(),
            agent_id: "agent-thread-promotion".to_string(),
            title: "Thread Promotion Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-thread-promotion".to_string(),
            agent_id: "agent-thread-promotion".to_string(),
            context_id: "context-thread-promotion".to_string(),
            parent_session_id: None,
            title: "Thread Promotion Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-thread-promotion-parent".to_string(),
            agent_id: "agent-thread-promotion".to_string(),
            context_id: "context-thread-promotion".to_string(),
            session_id: "session-thread-promotion".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-thread-promotion".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let sessions = Arc::clone(&store) as Arc<dyn SessionStore>;
    let (scheduler, timers) = build_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let tool = ScheduleTxTool::new(Arc::clone(&scheduler), sessions)
        .with_objective_store(Arc::clone(&store) as Arc<dyn ObjectiveStore>);
    let spawn_route = ToolCausalRoute {
        thread_id: "thread-thread-promotion-parent".to_string(),
        activation_id: "evaluation-thread-promotion".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-thread-promotion".to_string(),
        trigger_event_id: "user-thread-promotion".to_string(),
        trigger_sequence: 3,
    };
    let spawn = serde_json::json!({
        "operations": [{
            "op": "spawn",
            "lifetime": "attached",
            "client_id": "candidate",
            "intent": "先检查范围，再继续长期处理",
            "delay_seconds": 3600
        }]
    })
    .to_string();
    let spawn_output = CURRENT_SESSION_ID
        .scope(
            "session-thread-promotion".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-thread-promotion".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-thread-promotion".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(Some(spawn_route.clone()), tool.execute(&spawn)),
                ),
            ),
        )
        .await
        .unwrap();
    let spawn_receipt: serde_json::Value =
        serde_json::from_str(&spawn_output).expect("spawn receipt");
    let thread_id = spawn_receipt["created_thread_ids"][0]
        .as_str()
        .expect("attached thread id")
        .to_string();
    let source_group_id = spawn_receipt["thread_groups"][0]["group_id"]
        .as_str()
        .expect("source group id")
        .to_string();
    let attached = store
        .get_thread(&thread_id)
        .await
        .unwrap()
        .expect("attached thread");
    assert_eq!(
        attached.supervision.supervisor_kind,
        ThreadSupervisorKind::Thread
    );
    assert_eq!(
        attached.supervision.supervisor_id.as_deref(),
        Some("thread-thread-promotion-parent")
    );
    assert_eq!(
        attached.supervision.origin_evaluation_id.as_deref(),
        Some("evaluation-thread-promotion")
    );
    let revision = attached.revision;

    let binding = if binding_mode == "existing" {
        let objective = store
            .create_objective(NewObjective {
                model_alias: None,
                reasoning_effort: None,
                id: "objective-promotion-existing".to_string(),
                agent_id: "agent-thread-promotion".to_string(),
                context_id: "context-thread-promotion".to_string(),
                coordinator_session_id: "session-thread-promotion".to_string(),
                delivery_session_id: "session-thread-promotion".to_string(),
                parent_objective_id: None,
                source_event_id: "promotion-existing-created".to_string(),
                initiating_principal_id: None,
                stated_objective: "Adopt a child".to_string(),
                token_budget: None,
            })
            .await
            .unwrap();
        let crate::memory::ObjectiveMutation::Updated(objective) = store
            .edit_objective(
                &objective.id,
                objective.revision,
                "Adopt and execute a child",
            )
            .await
            .unwrap()
        else {
            panic!("objective edit must succeed");
        };
        assert_ne!(objective.revision, objective.generation);
        serde_json::json!({"mode": "existing", "objective_id": objective.id})
    } else {
        serde_json::json!({
            "mode": "create",
            "stated_objective": "持续完成已经开始的长期处理",
            "completion_criteria": "产生经过检查的最终结果",
            "token_budget": 9000
        })
    };
    let promote = serde_json::json!({
        "operations": [{
            "op": "promote",
            "thread_id": thread_id,
            "expected_revision": revision,
            "objective": binding
        }]
    })
    .to_string();
    let mut promote_route = spawn_route;
    promote_route.activation_id = "evaluation-thread-promotion-successor".to_string();
    promote_route.trigger_event_id = "tool-output-thread-promotion".to_string();
    promote_route.trigger_sequence += 1;
    let promote_output = CURRENT_SESSION_ID
        .scope(
            "session-thread-promotion".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-thread-promotion".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-thread-promotion".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(Some(promote_route), tool.execute(&promote)),
                ),
            ),
        )
        .await
        .unwrap();
    let receipt: serde_json::Value =
        serde_json::from_str(&promote_output).expect("promotion receipt");
    assert_eq!(receipt["status"], "updated");
    assert_eq!(receipt["thread"]["id"], thread_id);
    assert_eq!(receipt["thread"]["lifecycle"], "open");
    assert_eq!(receipt["thread"]["supervision"]["lifetime"], "durable");
    assert_eq!(
        receipt["thread"]["supervision"]["supervisor_kind"],
        "objective"
    );
    let objective_id = receipt["objective"]["id"].as_str().expect("objective id");
    let target_group_id = receipt["target_group"]["id"]
        .as_str()
        .expect("target group id");
    assert_eq!(receipt["source_group"]["id"], source_group_id);
    assert_eq!(receipt["source_group"]["status"], "satisfied");
    assert_eq!(
        store
            .get_thread(&thread_id)
            .await
            .unwrap()
            .expect("promoted thread")
            .supervision
            .supervisor_id
            .as_deref(),
        Some(objective_id)
    );
    assert_eq!(
        store
            .get_objective(objective_id)
            .await
            .unwrap()
            .expect("created objective")
            .wait_condition,
        Some(ObjectiveWaitCondition::ThreadGroup {
            group_id: target_group_id.to_string(),
        })
    );
    let historical = store
        .list_thread_group_members(&source_group_id)
        .await
        .unwrap();
    assert_eq!(historical.len(), 1);
    assert!(!historical[0].required);
    assert_eq!(
        historical[0].status,
        crate::memory::ThreadGroupMemberStatus::Cancelled
    );
    let current = store
        .list_thread_group_members(target_group_id)
        .await
        .unwrap();
    assert_eq!(current.len(), 1);
    assert!(current[0].required);
    assert_eq!(
        current[0].status,
        crate::memory::ThreadGroupMemberStatus::Pending
    );
    let objective = store.get_objective(objective_id).await.unwrap().unwrap();
    let thread = store.get_thread(&thread_id).await.unwrap().unwrap();
    assert_eq!(thread.supervision.generation, objective.generation);
    assert_eq!(receipt["target_group"]["generation"], objective.generation);
    let schedule = store
        .list_schedules(Some(&thread_id), None)
        .await
        .unwrap()
        .remove(0);
    scheduler
        .reschedule(&schedule.id, schedule.revision, None, None)
        .await
        .unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    assert_eq!(
        store
            .get_schedule(&schedule.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Dispatched
    );
    assert_eq!(
        store
            .list_context_thread_signals("context-thread-promotion", None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.thread_id == thread_id)
            .count(),
        1
    );
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);
}

async fn scheduler_store_with_threads(
    database: &TempSqliteDb,
    thread_ids: &[(&str, &str)],
) -> Arc<SqliteStore> {
    let store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    store
        .ensure_agent(NewAgent {
            id: "agent-scheduler-test".to_string(),
            title: "Scheduler Test Agent".to_string(),
            root_context_id: "context-scheduler-test".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_context(NewCognitiveContext {
            id: "context-scheduler-test".to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            title: "Scheduler Test Context".to_string(),
        })
        .await
        .unwrap();
    store
        .ensure_session(NewSession {
            id: "session-scheduler-test".to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            parent_session_id: None,
            title: "Scheduler Test Session".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    for (thread_id, root_turn_id) in thread_ids {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: (*thread_id).to_string(),
                agent_id: "agent-scheduler-test".to_string(),
                context_id: "context-scheduler-test".to_string(),
                session_id: "session-scheduler-test".to_string(),
                initiating_principal_id: None,
                root_turn_id: (*root_turn_id).to_string(),
                kind: ThreadKind::Execution,
                executor_kind: "self".to_string(),
                executor_id: None,
                target_id: None,
                supervision: crate::memory::ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }
    store
}

#[tokio::test]
async fn schedule_tx_detached_first_timer_failure_rolls_back_the_whole_batch() {
    let db = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(&db, &[("parent", "root-parent")]).await;
    // Reject only the second timer. This would leave two queued threads and
    // a live first timer if scheduling and arming were separate transactions.
    sqlx::query(
        "CREATE TRIGGER reject_second_wake BEFORE INSERT ON runtime_timers
        WHEN EXISTS(SELECT 1 FROM runtime_timers LIMIT 1)
        BEGIN SELECT RAISE(ABORT, 'second wake failed'); END",
    )
    .execute(store.pool())
    .await
    .unwrap();
    let (scheduler, _timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), store.clone());
    let tool = ScheduleTxTool::new(scheduler, store.clone());
    let args = serde_json::json!({"operations":[
        {"op":"spawn","lifetime":"detached","client_id":"a","intent":"first"},
        {"op":"spawn","lifetime":"detached","client_id":"b","intent":"second","after":["$a"]}
    ]})
    .to_string();
    let route = ToolCausalRoute {
        thread_id: "parent".into(),
        root_turn_id: "root-parent".into(),
        activation_id: "timer-fault".into(),
        model_attempt_id: Some("call".into()),
        trigger_event_id: "input".into(),
        trigger_sequence: 1,
    };
    let error = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".into(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".into(),
                CURRENT_ATTEMPT_ID.scope(
                    "timer-fault".into(),
                    CURRENT_CAUSAL_ROUTE.scope(Some(route), tool.execute(&args)),
                ),
            ),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("second wake failed"), "{error}");
    for table in [
        "runtime_timers",
        "schedules",
        "schedule_dependencies",
        "objectives",
        "thread_groups",
    ] {
        let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(count, 0, "partial {table} commit");
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM threads")
            .fetch_one(store.pool())
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn scheduler_terminal_one_shot_retains_intent_and_diagnostic_without_retry_or_revival() {
    for lifecycle in [
        ThreadLifecycle::Completed,
        ThreadLifecycle::Failed,
        ThreadLifecycle::Cancelled,
    ] {
        let database = TempSqliteDb::new().unwrap();
        let store = scheduler_store_with_threads(
            &database,
            &[("thread-terminal-one-shot", "root-terminal-one-shot")],
        )
        .await;
        let owner = store
            .get_thread("thread-terminal-one-shot")
            .await
            .unwrap()
            .unwrap();
        store
            .update_thread(
                &owner.id,
                owner.revision,
                None,
                Some(lifecycle),
                Some("Original terminal result"),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let terminal_owner = store.get_thread(&owner.id).await.unwrap().unwrap();
        // Reproduce the legacy persisted row: an already terminal owner is
        // referenced by a queued one-shot. Updating must not execute it.
        let intent = seed_test_schedule(
            &store,
            "schedule-terminal-one-shot",
            &owner.id,
            chrono::Utc::now() - chrono::Duration::seconds(1),
        )
        .await;
        let (scheduler, timers) =
            build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
        scheduler.arm(intent.clone()).await.unwrap();
        let timer_id = ScheduleRecord::timer_id(&intent.id);
        let mut exception_before_retry = None;
        if lifecycle == ThreadLifecycle::Failed {
            let now = chrono::Utc::now();
            let claim = store
                .claim_due_runtime_timers(
                    now,
                    "interrupted-rejection",
                    now + chrono::Duration::seconds(30),
                    1,
                )
                .await
                .unwrap();
            assert_eq!(claim.len(), 1);
            assert_eq!(
                scheduler
                    .clone()
                    .dispatch_timer(claim[0].clone())
                    .await
                    .unwrap(),
                TimerDisposition::Complete
            );
            // Inject the real persistence boundary: the exception committed,
            // but the worker did not persist physical Timer completion.
            exception_before_retry = Some(
                store
                    .query(QueryFilter {
                        event_id: Some(format!(
                            "schedule_rejected_{}_r{}",
                            intent.id, intent.revision
                        )),
                        top_k: Some(1),
                        ..Default::default()
                    })
                    .await
                    .unwrap()
                    .remove(0),
            );
            assert!(store
                .retry_runtime_timer(
                    &timer_id,
                    intent.revision,
                    "interrupted-rejection",
                    now - chrono::Duration::seconds(1),
                    Some("interrupted before Timer completion"),
                )
                .await
                .unwrap());
        }
        assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
        let timer = store.get_runtime_timer(&timer_id).await.unwrap().unwrap();
        assert_eq!(
            timer.status,
            crate::memory::RuntimeTimerStatus::Fired,
            "A permanent owner boundary must not become a one-second retry"
        );
        assert_eq!(store.get_schedule(&intent.id).await.unwrap().unwrap(), intent,
            "An undelivered intent remains inspectable, without a fabricated completion or cancellation");
        assert_eq!(
            store.get_thread(&owner.id).await.unwrap().unwrap(),
            terminal_owner
        );
        let diagnostic_id = format!("schedule_rejected_{}_r{}", intent.id, intent.revision);
        let diagnostics = store
            .query(QueryFilter {
                event_id: Some(diagnostic_id.clone()),
                top_k: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].event_type, crate::event::TYPE_EXCEPTION);
        assert_eq!(diagnostics[0].topic, "runtime/schedule_rejected");
        assert_eq!(diagnostics[0].payload["reason"], "target_thread_terminal");
        assert_eq!(
            diagnostics[0].payload["thread_lifecycle"],
            lifecycle.as_str()
        );
        assert_eq!(diagnostics[0].payload["schedule_revision"], intent.revision);
        let exception = diagnostics[0].clone();
        if let Some(before_retry) = exception_before_retry {
            assert_eq!(
                exception, before_retry,
                "Retry must reuse the original immutable exception, including its timestamp"
            );
        }
        assert!(store
            .query(QueryFilter {
                event_id: Some(format!("schedule_due_{}_r{}", intent.id, intent.revision)),
                top_k: Some(1),
                ..Default::default()
            })
            .await
            .unwrap()
            .is_empty());
        assert!(store
            .list_context_thread_signals("context-scheduler-test", None)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);
        drop(scheduler);
        drop(timers);
        // A real scheduler restart must not re-arm this settled generation
        // or erase its failure evidence while the source intent is retained.
        let (recovered, recovered_timers) =
            build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
        recovered.recover().await.unwrap();
        assert_eq!(recovered_timers.dispatch_due_once().await.unwrap(), 0);
        assert_eq!(
            store.get_runtime_timer(&timer_id).await.unwrap().unwrap(),
            timer
        );
        assert_eq!(
            store
                .query(QueryFilter {
                    event_id: Some(diagnostic_id),
                    top_k: Some(1),
                    ..Default::default()
                })
                .await
                .unwrap(),
            vec![exception]
        );
    }
}

#[tokio::test]
async fn scheduler_terminal_recurring_template_still_creates_a_fresh_occurrence() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[("thread-terminal-template", "root-terminal-template")],
    )
    .await;
    let owner = store
        .get_thread("thread-terminal-template")
        .await
        .unwrap()
        .unwrap();
    store
        .update_thread(
            &owner.id,
            owner.revision,
            None,
            Some(ThreadLifecycle::Completed),
            Some("Original occurrence completed"),
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let terminal_owner = store.get_thread(&owner.id).await.unwrap().unwrap();
    let intent = store
        .ensure_schedule(NewSchedule {
            id: "schedule-terminal-template".to_string(),
            thread_id: owner.id.clone(),
            source_turn_id: owner.root_turn_id.clone(),
            intent: "Run only the new periodic occurrence".to_string(),
            model_alias: None,
            reasoning_effort: None,
            not_before: Some(chrono::Utc::now() - chrono::Duration::seconds(1)),
            interval_seconds: Some(3600),
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    let (scheduler, timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    scheduler.arm(intent.clone()).await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    assert_eq!(
        store.get_thread(&owner.id).await.unwrap().unwrap(),
        terminal_owner
    );
    let occurrence_root = scheduled_occurrence_root(&intent.id, intent.revision);
    let occurrence = store
        .get_thread_by_root(&occurrence_root)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(occurrence.id, owner.id);
    assert_eq!(occurrence.lifecycle, ThreadLifecycle::Open);
    let signals = store
        .list_context_thread_signals("context-scheduler-test", None)
        .await
        .unwrap();
    assert_eq!(signals.len(), 1);
    assert_eq!(signals[0].thread_id, occurrence.id);
    let current = store.get_schedule(&intent.id).await.unwrap().unwrap();
    assert_eq!(current.status, ScheduleStatus::Queued);
    assert_eq!(current.revision, intent.revision + 1);
    assert!(store
        .query(QueryFilter {
            event_id: Some(format!(
                "schedule_rejected_{}_r{}",
                intent.id, intent.revision
            )),
            top_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
}

async fn seed_test_schedule(
    store: &SqliteStore,
    id: &str,
    thread_id: &str,
    due_at: chrono::DateTime<chrono::Utc>,
) -> ScheduleRecord {
    store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: id.to_string(),
            thread_id: thread_id.to_string(),
            source_turn_id: format!("source-{id}"),
            intent: format!("intent-{id}"),
            model_alias: None,
            not_before: Some(due_at),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn peer_runtime_can_claim_and_dispatch_a_durable_schedule_timer() {
    let database = TempSqliteDb::new().unwrap();
    let owner_store =
        scheduler_store_with_threads(&database, &[("thread-peer-schedule", "root-peer-schedule")])
            .await;
    let peer_store = Arc::new(
        SqliteStore::new(database.path().to_string_lossy().as_ref())
            .await
            .unwrap(),
    );
    let owner_bus = Arc::new(InMemoryEventBus::new());
    let (owner, _owner_timers) = build_test_scheduler(owner_bus, Arc::clone(&owner_store));
    let peer_bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    peer_bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (_peer, peer_timers) = build_test_scheduler(peer_bus, Arc::clone(&peer_store));
    let intent = seed_test_schedule(
        &owner_store,
        "schedule-peer-runtime",
        "thread-peer-schedule",
        chrono::Utc::now() - chrono::Duration::seconds(1),
    )
    .await;
    owner.arm(intent).await.unwrap();

    assert_eq!(peer_timers.dispatch_due_once().await.unwrap(), 1);
    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["schedule_id"], "schedule-peer-runtime");
    assert_eq!(
        peer_store
            .list_context_thread_signals(
                "context-scheduler-test",
                Some(ThreadSignalStatus::Pending),
            )
            .await
            .unwrap()
            .len(),
        1,
        "peer dispatch must persist the target Thread Signal"
    );
}

#[tokio::test]
async fn one_shot_schedule_to_objective_primary_thread_marks_interrupt_route() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(&database, &[]).await;
    let objective_id = "objective-scheduled-interrupt";
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: objective_id.to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            coordinator_session_id: "session-scheduler-test".to_string(),
            delivery_session_id: "session-scheduler-test".to_string(),
            parent_objective_id: None,
            source_event_id: "source-objective-scheduled-interrupt".to_string(),
            initiating_principal_id: None,
            stated_objective: "Dispatch one supervised interrupt".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let generation = objective.generation;
    let root = crate::memory::objective_primary_execution_root_id(objective_id, generation);
    let thread_id = stable_thread_id(&root);
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.clone(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            session_id: "session-scheduler-test".to_string(),
            initiating_principal_id: None,
            root_turn_id: root,
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::objective_primary_execution(objective_id, generation),
        })
        .await
        .unwrap();
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (scheduler, timers) = build_test_scheduler(bus, Arc::clone(&store));
    let intent = seed_test_schedule(
        &store,
        "schedule-objective-interrupt",
        &thread_id,
        chrono::Utc::now() - chrono::Duration::seconds(1),
    )
    .await;
    scheduler.arm(intent).await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    let event = receiver.recv().await.unwrap();
    assert_eq!(event.payload["objective_interrupt"], true);
    assert_eq!(event.payload["objective_phase"], "interrupt");
    assert_eq!(event.payload["wake_source"], "schedule-enqueue");
    assert_eq!(event.payload["objective_id"], objective_id);
    assert_eq!(event.payload["objective_generation"], generation);
}

#[tokio::test]
async fn stale_objective_generation_cannot_dispatch_a_schedule_or_signal() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(&database, &[]).await;
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-stale-child".to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            coordinator_session_id: "session-scheduler-test".to_string(),
            delivery_session_id: "session-scheduler-test".to_string(),
            parent_objective_id: None,
            source_event_id: "objective-stale-created".to_string(),
            initiating_principal_id: None,
            stated_objective: "Reject stale work".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let child = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread-stale-child".to_string(),
            agent_id: objective.agent_id.clone(),
            context_id: objective.context_id.clone(),
            session_id: objective.coordinator_session_id.clone(),
            initiating_principal_id: None,
            root_turn_id: "root-stale-child".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::objective(
                &objective.id,
                "evaluation-stale-child",
                objective.generation,
                None,
            ),
        })
        .await
        .unwrap();
    let crate::memory::ObjectiveMutation::Updated(paused) = store
        .update_objective_state(
            &objective.id,
            objective.revision,
            ObjectiveStatus::Paused,
            None,
            Some("pause fixture"),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("pause must succeed");
    };
    let crate::memory::ObjectiveMutation::Updated(resumed) = store
        .update_objective_state(
            &paused.id,
            paused.revision,
            ObjectiveStatus::Active,
            None,
            Some("new lifetime"),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("resume must succeed");
    };
    assert!(resumed.generation > child.supervision.generation);
    // Seed stale persisted work as if a pre-fix writer had produced it.
    let schedule = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-stale-child".to_string(),
            thread_id: child.id,
            source_turn_id: child.root_turn_id,
            intent: "must never execute under a new Objective lifetime".to_string(),
            model_alias: None,
            not_before: None,
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    assert!(store
        .claim_schedule(&schedule.id, schedule.revision, None)
        .await
        .unwrap()
        .is_none());
    let (scheduler, timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    scheduler.arm(schedule.clone()).await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    assert_eq!(
        store
            .get_schedule(&schedule.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Queued
    );
    assert!(store
        .list_context_thread_signals("context-scheduler-test", None)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .query(QueryFilter {
            topic: Some("chat/schedule_due".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());

    // A pre-fix malformed queued record remains inspectable and can be
    // closed through the ordinary operator control path; upgrading must
    // not silently rebind its lifetime and execute it.
    let crate::memory::ThreadMutation::Updated(cancelled) = store
        .control_thread(
            &schedule.thread_id,
            1,
            crate::memory::ThreadControlAction::Cancel,
            Some("replace never-started invalid owner fixture"),
            Some("Runtime-Test"),
        )
        .await
        .unwrap()
    else {
        panic!("operator cancellation must close the stale child");
    };
    assert_eq!(
        cancelled.lifecycle,
        crate::memory::ThreadLifecycle::Cancelled
    );
    assert_eq!(
        store
            .get_schedule(&schedule.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Cancelled
    );
    drop(scheduler);
    drop(timers);
    let (scheduler, timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    scheduler.recover().await.unwrap();
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);
}

#[tokio::test]
async fn paused_objective_atomically_fences_its_queued_schedules() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(&database, &[]).await;
    let objective = store
        .create_objective(NewObjective {
            model_alias: None,
            reasoning_effort: None,
            id: "objective-paused-schedule".to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            coordinator_session_id: "session-scheduler-test".to_string(),
            delivery_session_id: "session-scheduler-test".to_string(),
            parent_objective_id: None,
            source_event_id: "source-objective-paused-schedule".to_string(),
            initiating_principal_id: None,
            stated_objective: "Run a recurring supervised schedule".to_string(),
            token_budget: None,
        })
        .await
        .unwrap();
    let thread_id = "thread-objective-paused-schedule";
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.to_string(),
            agent_id: "agent-scheduler-test".to_string(),
            context_id: "context-scheduler-test".to_string(),
            session_id: "session-scheduler-test".to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-objective-paused-schedule".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::objective_primary_execution(
                &objective.id,
                objective.generation,
            ),
        })
        .await
        .unwrap();
    let schedule = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-paused-objective".to_string(),
            thread_id: thread_id.to_string(),
            source_turn_id: "source-schedule-paused-objective".to_string(),
            intent: "tick only while the Objective is active".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() - chrono::Duration::seconds(1)),
            interval_seconds: Some(2),
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (scheduler, timers) = build_test_scheduler(bus, Arc::clone(&store));
    scheduler.arm(schedule.clone()).await.unwrap();

    let paused = store
        .update_objective_state(
            &objective.id,
            objective.revision,
            ObjectiveStatus::Paused,
            None,
            Some("operator pause"),
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        paused,
        crate::memory::ObjectiveMutation::Updated(_)
    ));

    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    assert!(receiver.try_recv().is_err());
    assert!(store
        .query(QueryFilter {
            topic: Some("chat/schedule_due".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty());
    let fenced = store.get_schedule(&schedule.id).await.unwrap().unwrap();
    assert_eq!(fenced.status, ScheduleStatus::Cancelled);
    assert_eq!(fenced.revision, schedule.revision + 1);

    let immediate = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-paused-objective-immediate".to_string(),
            thread_id: thread_id.to_string(),
            source_turn_id: "source-schedule-paused-objective-immediate".to_string(),
            intent: "immediate work must share the same Objective fence".to_string(),
            model_alias: None,
            not_before: None,
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    assert!(store
        .claim_schedule(&immediate.id, immediate.revision, None)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn scheduler_pause_cancels_timer_and_resume_rearms_current_generation() {
    let database = TempSqliteDb::new().unwrap();
    let store =
        scheduler_store_with_threads(&database, &[("thread-control-pause", "root-control-pause")])
            .await;
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (scheduler, timers) = build_test_scheduler(bus, Arc::clone(&store));
    let created = seed_test_schedule(
        &store,
        "schedule-control-pause",
        "thread-control-pause",
        chrono::Utc::now() - chrono::Duration::seconds(1),
    )
    .await;
    scheduler.arm(created.clone()).await.unwrap();

    let paused = match scheduler
        .pause(&created.id, created.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(intent) => intent,
        other => panic!("unexpected pause result: {other:?}"),
    };
    assert_eq!(paused.status, ScheduleStatus::Paused);
    assert_eq!(
        store
            .get_runtime_timer("schedule:schedule-control-pause")
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::RuntimeTimerStatus::Cancelled
    );
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);
    assert!(receiver.try_recv().is_err());

    let resumed = match scheduler
        .pause(&created.id, created.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Conflict { current } => {
            assert_eq!(current, paused);
            match scheduler
                .resume(&current.id, current.revision)
                .await
                .unwrap()
            {
                ScheduleMutation::Updated(intent) => intent,
                other => panic!("unexpected resume result: {other:?}"),
            }
        }
        other => panic!("stale pause must conflict: {other:?}"),
    };
    let timer = store
        .get_runtime_timer("schedule:schedule-control-pause")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.generation, resumed.revision);
    assert_eq!(timer.status, crate::memory::RuntimeTimerStatus::Pending);
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    let event = receiver.recv().await.unwrap();
    assert_eq!(event.payload["occurrence_revision"], resumed.revision);
    assert_eq!(
        store
            .get_schedule(&created.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Dispatched
    );
}

#[tokio::test]
async fn schedule_tx_batches_read_only_inspects_but_not_mutations() {
    let database = TempSqliteDb::new().unwrap();
    let store =
        scheduler_store_with_threads(&database, &[("thread-inspect-batch", "root-inspect-batch")])
            .await;
    let (scheduler, _timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    let first = seed_test_schedule(
        &store,
        "schedule-inspect-first",
        "thread-inspect-batch",
        chrono::Utc::now() + chrono::Duration::hours(1),
    )
    .await;
    let second = seed_test_schedule(
        &store,
        "schedule-inspect-second",
        "thread-inspect-batch",
        chrono::Utc::now() + chrono::Duration::hours(2),
    )
    .await;
    let tool = ScheduleTxTool::new(
        Arc::clone(&scheduler),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    );
    let route = Some(ToolCausalRoute {
        thread_id: "thread-inspect-batch".to_string(),
        activation_id: "activation-inspect-batch".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-inspect-batch".to_string(),
        trigger_event_id: "event-inspect-batch".to_string(),
        trigger_sequence: 1,
    });

    let inspected = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-inspect-batch".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        route.clone(),
                        tool.execute(
                            &serde_json::json!({
                                "operations": [
                                    {"op": "inspect", "schedule_id": first.id},
                                    {"op": "inspect", "schedule_id": second.id}
                                ]
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let inspected: serde_json::Value = serde_json::from_str(&inspected).unwrap();
    assert_eq!(inspected["status"], "ok");
    assert_eq!(inspected["operation"], "inspect");
    assert_eq!(inspected["results"].as_array().map(Vec::len), Some(2));
    assert_eq!(
        inspected["results"][0]["schedule_id"],
        "schedule-inspect-first"
    );
    assert_eq!(inspected["results"][0]["schedule"]["revision"], 1);
    assert_eq!(
        inspected["results"][1]["schedule_id"],
        "schedule-inspect-second"
    );
    assert_eq!(inspected["results"][1]["schedule"]["revision"], 1);

    let mixed = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-inspect-mutation-mixed".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        route,
                        tool.execute(
                            &serde_json::json!({
                                "operations": [
                                    {"op": "inspect", "schedule_id": "schedule-inspect-first"},
                                    {
                                        "op": "pause",
                                        "schedule_id": "schedule-inspect-second",
                                        "expected_revision": 1
                                    }
                                ]
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap_err();
    assert!(mixed.to_string().contains("must be submitted alone"));
    assert_eq!(
        store
            .get_schedule("schedule-inspect-second")
            .await
            .unwrap()
            .unwrap()
            .status,
        ScheduleStatus::Queued,
        "a rejected mixed batch must not partially mutate any Schedule"
    );
}

#[tokio::test]
async fn schedule_tx_exposes_revision_fenced_control_receipts() {
    let database = TempSqliteDb::new().unwrap();
    let store =
        scheduler_store_with_threads(&database, &[("thread-control-tool", "root-control-tool")])
            .await;
    let (scheduler, _timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    let created = seed_test_schedule(
        &store,
        "schedule-control-tool",
        "thread-control-tool",
        chrono::Utc::now() + chrono::Duration::hours(1),
    )
    .await;
    scheduler.arm(created.clone()).await.unwrap();
    let tool = ScheduleTxTool::new(
        Arc::clone(&scheduler),
        Arc::clone(&store) as Arc<dyn SessionStore>,
    );
    let route = Some(ToolCausalRoute {
        thread_id: "thread-control-tool".to_string(),
        activation_id: "activation-control-tool".to_string(),
        model_attempt_id: None,
        root_turn_id: "root-control-tool".to_string(),
        trigger_event_id: "event-control-tool".to_string(),
        trigger_sequence: 1,
    });

    let inspect = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-control-tool-inspect".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        route.clone(),
                        tool.execute(
                            &serde_json::json!({
                                "operations": [{
                                    "op": "inspect",
                                    "schedule_id": created.id
                                }]
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let inspect: serde_json::Value = serde_json::from_str(&inspect).unwrap();
    assert_eq!(inspect["status"], "ok");
    assert_eq!(inspect["schedule"]["revision"], 1);
    let displayed_due_at = inspect["schedule"]["not_before"].as_str().unwrap();
    assert!(chrono::DateTime::parse_from_rfc3339(displayed_due_at).is_ok());
    assert!(
        !displayed_due_at.ends_with('Z'),
        "model-facing time: {displayed_due_at}"
    );

    let pause = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-control-tool-pause".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        route.clone(),
                        tool.execute(
                            &serde_json::json!({
                                "operations": [{
                                    "op": "pause",
                                    "schedule_id": "schedule-control-tool",
                                    "expected_revision": 1
                                }]
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let pause: serde_json::Value = serde_json::from_str(&pause).unwrap();
    assert_eq!(pause["status"], "updated");
    assert_eq!(pause["schedule"]["status"], "paused");

    let stale_resume = CURRENT_SESSION_ID
        .scope(
            "session-scheduler-test".to_string(),
            CURRENT_CONTEXT_ID.scope(
                "context-scheduler-test".to_string(),
                CURRENT_ATTEMPT_ID.scope(
                    "attempt-control-tool-stale".to_string(),
                    CURRENT_CAUSAL_ROUTE.scope(
                        route,
                        tool.execute(
                            &serde_json::json!({
                                "operations": [{
                                    "op": "resume",
                                    "schedule_id": "schedule-control-tool",
                                    "expected_revision": 1
                                }]
                            })
                            .to_string(),
                        ),
                    ),
                ),
            ),
        )
        .await
        .unwrap();
    let stale_resume: serde_json::Value = serde_json::from_str(&stale_resume).unwrap();
    assert_eq!(stale_resume["status"], "conflict");
    assert_eq!(stale_resume["schedule"]["revision"], 2);
}

#[tokio::test]
async fn scheduler_reschedule_moves_timer_both_later_and_earlier_and_fences_stale_timer() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[("thread-control-reschedule", "root-control-reschedule")],
    )
    .await;
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (scheduler, timers) = build_test_scheduler(bus, Arc::clone(&store));
    let created = seed_test_schedule(
        &store,
        "schedule-control-reschedule",
        "thread-control-reschedule",
        chrono::Utc::now() + chrono::Duration::minutes(10),
    )
    .await;
    let stale_timer = scheduler.arm(created.clone()).await.unwrap();

    let later_due = chrono::Utc::now() + chrono::Duration::minutes(20);
    let later = match scheduler
        .reschedule(&created.id, created.revision, Some(later_due), None)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(intent) => intent,
        other => panic!("unexpected later reschedule: {other:?}"),
    };
    let later_timer = store
        .get_runtime_timer("schedule:schedule-control-reschedule")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(later_timer.generation, later.revision);
    assert_eq!(later_timer.due_at, later_due);
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 0);

    // A worker may already hold the old generation when reschedule wins.
    // Feeding that stale record to the handler must neither emit a due
    // Event nor overwrite the new timer generation.
    assert_eq!(
        Arc::clone(&scheduler)
            .dispatch_timer(stale_timer)
            .await
            .unwrap(),
        TimerDisposition::Complete
    );
    assert!(receiver.try_recv().is_err());
    assert_eq!(
        store
            .get_runtime_timer("schedule:schedule-control-reschedule")
            .await
            .unwrap()
            .unwrap()
            .generation,
        later.revision
    );

    let earlier_due = chrono::Utc::now() - chrono::Duration::seconds(1);
    let earlier = match scheduler
        .reschedule(&created.id, later.revision, Some(earlier_due), None)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(intent) => intent,
        other => panic!("unexpected earlier reschedule: {other:?}"),
    };
    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    let event = receiver.recv().await.unwrap();
    assert_eq!(event.payload["occurrence_revision"], earlier.revision);
    assert!(receiver.try_recv().is_err());
}

#[tokio::test]
async fn scheduler_restart_recovers_pause_and_resume_crash_windows_without_duplicate_signal() {
    let database = TempSqliteDb::new().unwrap();
    let path = database.path().to_string_lossy().to_string();
    let store = scheduler_store_with_threads(
        &database,
        &[("thread-control-restart", "root-control-restart")],
    )
    .await;
    let (scheduler, timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&store));
    let created = seed_test_schedule(
        &store,
        "schedule-control-restart",
        "thread-control-restart",
        chrono::Utc::now() - chrono::Duration::seconds(1),
    )
    .await;
    scheduler.arm(created.clone()).await.unwrap();
    let paused = match store
        .pause_schedule(&created.id, created.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(intent) => intent,
        other => panic!("unexpected direct pause: {other:?}"),
    };
    // Crash after owner CAS but before timer cancellation.
    drop(scheduler);
    drop(timers);
    drop(store);

    let paused_store = Arc::new(SqliteStore::new(&path).await.unwrap());
    let (paused_recovery, paused_timers) =
        build_test_scheduler(Arc::new(InMemoryEventBus::new()), Arc::clone(&paused_store));
    paused_recovery.recover().await.unwrap();
    assert_eq!(
        paused_store
            .get_runtime_timer("schedule:schedule-control-restart")
            .await
            .unwrap()
            .unwrap()
            .status,
        crate::memory::RuntimeTimerStatus::Cancelled
    );
    assert_eq!(paused_timers.dispatch_due_once().await.unwrap(), 0);

    let resumed = match paused_store
        .resume_schedule(&paused.id, paused.revision)
        .await
        .unwrap()
    {
        ScheduleMutation::Updated(intent) => intent,
        other => panic!("unexpected direct resume: {other:?}"),
    };
    // Crash after resume CAS but before the new generation is armed.
    drop(paused_recovery);
    drop(paused_timers);
    drop(paused_store);

    let recovered_store = Arc::new(SqliteStore::new(&path).await.unwrap());
    let recovered_bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    recovered_bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (recovered, recovered_timers) =
        build_test_scheduler(recovered_bus, Arc::clone(&recovered_store));
    recovered.recover().await.unwrap();
    let timer = recovered_store
        .get_runtime_timer("schedule:schedule-control-restart")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.generation, resumed.revision);
    assert_eq!(timer.status, crate::memory::RuntimeTimerStatus::Pending);
    assert_eq!(recovered_timers.dispatch_due_once().await.unwrap(), 1);
    receiver.recv().await.unwrap();

    // Replaying recovery may re-broadcast the immutable Event, but Event +
    // Outbox identities remain unique, so it cannot create a second
    // persistent Thread Signal.
    recovered.recover().await.unwrap();
    let due_events = recovered_store
        .query(QueryFilter {
            topic: Some("chat/schedule_due".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(due_events.len(), 1);
    assert_eq!(
        recovered_store
            .list_context_thread_signals("context-scheduler-test", None)
            .await
            .unwrap()
            .iter()
            .filter(|signal| signal.event_id == due_events[0].id)
            .count(),
        1
    );
}

#[tokio::test]
async fn scheduler_waits_for_dependency_terminal_state_before_dispatch() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[
            ("thread-dependency", "root-dependency"),
            ("thread-dependent", "root-dependent"),
        ],
    )
    .await;
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    let intent = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-dependent".to_string(),
            thread_id: "thread-dependent".to_string(),
            source_turn_id: "root-dependent".to_string(),
            intent: "依赖结束后再执行".to_string(),
            model_alias: None,
            not_before: None,
            interval_seconds: None,
            dependency_thread_ids: vec!["thread-dependency".to_string()],
        })
        .await
        .unwrap();
    scheduler.arm(intent).await.unwrap();

    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "依赖未结束时不应投递"
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if store
                .get_runtime_timer("schedule:schedule-dependent")
                .await
                .unwrap()
                .is_some_and(|timer| timer.status == crate::memory::RuntimeTimerStatus::Fired)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let dependency = store
        .get_thread("thread-dependency")
        .await
        .unwrap()
        .unwrap();
    store
        .update_thread(
            &dependency.id,
            dependency.revision,
            None,
            Some(ThreadLifecycle::Completed),
            Some("依赖结果"),
            Some("dependency-result"),
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        scheduler
            .dependency_completed("thread-dependency")
            .await
            .unwrap(),
        1
    );

    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["intent"], "依赖结束后再执行");
    assert_eq!(
        event.payload["dependency_states"]["thread-dependency"],
        "completed"
    );
}

#[tokio::test]
async fn scheduler_recovery_replays_terminal_dependency_after_notification_crash_window() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[
            ("thread-recovery-dependency", "root-recovery-dependency"),
            ("thread-recovery-dependent", "root-recovery-dependent"),
        ],
    )
    .await;
    let first_bus = Arc::new(InMemoryEventBus::new());
    let first_scheduler = start_test_scheduler(first_bus, Arc::clone(&store));
    let intent = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-recovery-dependent".to_string(),
            thread_id: "thread-recovery-dependent".to_string(),
            source_turn_id: "root-recovery-dependent".to_string(),
            intent: "恢复后由依赖终态唤醒".to_string(),
            model_alias: None,
            not_before: None,
            interval_seconds: None,
            dependency_thread_ids: vec!["thread-recovery-dependency".to_string()],
        })
        .await
        .unwrap();
    first_scheduler.arm(intent).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if store
                .get_runtime_timer("schedule:schedule-recovery-dependent")
                .await
                .unwrap()
                .is_some_and(|timer| timer.status == crate::memory::RuntimeTimerStatus::Fired)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let dependency = store
        .get_thread("thread-recovery-dependency")
        .await
        .unwrap()
        .unwrap();
    store
        .update_thread(
            &dependency.id,
            dependency.revision,
            None,
            Some(ThreadLifecycle::Completed),
            Some("dependency completed before crash"),
            Some("dependency-recovery-result"),
            None,
            None,
        )
        .await
        .unwrap();
    // Simulate a crash before dependency_completed can run.
    drop(first_scheduler);

    let recovered_bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    recovered_bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let recovered = start_test_scheduler(recovered_bus, Arc::clone(&store));
    recovered.recover().await.unwrap();
    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["intent"], "恢复后由依赖终态唤醒");
    assert_eq!(
        event.payload["dependency_states"]["thread-recovery-dependency"],
        "completed"
    );
}

#[tokio::test]
async fn concurrent_dependency_notifications_deliver_one_schedule_occurrence() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[
            ("thread-fenced-dependency", "root-fenced-dependency"),
            ("thread-fenced-dependent", "root-fenced-dependent"),
        ],
    )
    .await;
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let scheduler = start_test_scheduler(bus, Arc::clone(&store));
    let intent = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-fenced-dependent".to_string(),
            thread_id: "thread-fenced-dependent".to_string(),
            source_turn_id: "root-fenced-dependent".to_string(),
            intent: "并发通知只投递一次".to_string(),
            model_alias: None,
            not_before: None,
            interval_seconds: None,
            dependency_thread_ids: vec!["thread-fenced-dependency".to_string()],
        })
        .await
        .unwrap();
    scheduler.arm(intent).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    let dependency = store
        .get_thread("thread-fenced-dependency")
        .await
        .unwrap()
        .unwrap();
    store
        .update_thread(
            &dependency.id,
            dependency.revision,
            None,
            Some(ThreadLifecycle::Completed),
            Some("done"),
            Some("fenced-dependency-result"),
            None,
            None,
        )
        .await
        .unwrap();

    let first = Arc::clone(&scheduler);
    let second = Arc::clone(&scheduler);
    let (first_result, second_result) = tokio::join!(
        async move { first.dependency_completed("thread-fenced-dependency").await },
        async move {
            second
                .dependency_completed("thread-fenced-dependency")
                .await
        }
    );
    first_result.unwrap();
    second_result.unwrap();
    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["intent"], "并发通知只投递一次");
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), receiver.recv())
            .await
            .is_err(),
        "同一个 schedule occurrence 不应被并发依赖通知重复投递"
    );
}

#[tokio::test]
async fn scheduler_recover_rearms_queued_intent_after_restart() {
    let database = TempSqliteDb::new().unwrap();
    let store =
        scheduler_store_with_threads(&database, &[("thread-after-restart", "root-after-restart")])
            .await;
    store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-after-restart".to_string(),
            thread_id: "thread-after-restart".to_string(),
            source_turn_id: "root-after-restart".to_string(),
            intent: "重启后继续执行".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() + chrono::Duration::milliseconds(40)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let restarted_scheduler = start_test_scheduler(Arc::clone(&bus), Arc::clone(&store));
    restarted_scheduler.recover().await.unwrap();

    let event = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["schedule_id"], "schedule-after-restart");
    assert_eq!(event.payload["intent"], "重启后继续执行");
    let recovered = store
        .get_schedule("schedule-after-restart")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, ScheduleStatus::Dispatched);
}

#[tokio::test]
async fn recurring_schedule_routes_each_due_event_to_its_occurrence_thread() {
    let database = TempSqliteDb::new().unwrap();
    let store = scheduler_store_with_threads(
        &database,
        &[("thread-recurring-template", "root-recurring-template")],
    )
    .await;
    let bus = Arc::new(InMemoryEventBus::new());
    let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
    bus.subscribe(
        "chat/schedule_due".to_string(),
        Arc::new(move |event| {
            let sender = sender.clone();
            Box::pin(async move { sender.send(event).await.map_err(|error| error.into()) })
        }),
    );
    let (scheduler, timers) = build_test_scheduler(bus, Arc::clone(&store));
    let intent = store
        .ensure_schedule(NewSchedule {
            reasoning_effort: None,
            id: "schedule-recurring-route".to_string(),
            thread_id: "thread-recurring-template".to_string(),
            source_turn_id: "root-recurring-template".to_string(),
            intent: "run one independent recurring occurrence".to_string(),
            model_alias: None,
            not_before: Some(chrono::Utc::now() - chrono::Duration::seconds(1)),
            interval_seconds: Some(60),
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    scheduler.arm(intent).await.unwrap();

    assert_eq!(timers.dispatch_due_once().await.unwrap(), 1);
    let event = receiver.recv().await.unwrap();
    let occurrence_root = event.payload["root_turn_id"].as_str().unwrap();
    let occurrence = store
        .get_thread_by_root(occurrence_root)
        .await
        .unwrap()
        .expect("recurring due commit must atomically materialize its occurrence Thread");
    let signal = store
        .list_context_thread_signals(
            "context-scheduler-test",
            Some(crate::memory::ThreadSignalStatus::Pending),
        )
        .await
        .unwrap()
        .into_iter()
        .find(|signal| signal.event_id == event.id)
        .expect("recurring due commit must append one pending Signal");
    assert_eq!(signal.thread_id, occurrence.id);
    assert_ne!(occurrence.id, "thread-recurring-template");
}

#[tokio::test]
async fn request_secret_validates_args_and_reports_metadata_without_values() {
    struct MockBackend(std::sync::Mutex<std::collections::HashMap<String, String>>);
    impl crate::secret_store::SecretValueBackend for MockBackend {
        fn backend_id(&self) -> &'static str {
            "mock_keychain"
        }
        fn storage_kind(&self) -> &'static str {
            "mock"
        }
        fn put(&self, locator: &str, value: &str) -> Result<(), String> {
            self.0
                .lock()
                .unwrap()
                .insert(locator.to_string(), value.to_string());
            Ok(())
        }
        fn get(&self, _locator: &str) -> Result<Option<String>, String> {
            panic!("request_secret must never read plaintext values");
        }
        fn delete(&self, locator: &str) -> Result<bool, String> {
            Ok(self.0.lock().unwrap().remove(locator).is_some())
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let secrets = Arc::new(
        crate::secret_store::SecretStore::new(
            dir.path().join("managed-secrets.json"),
            Arc::new(MockBackend(Default::default())),
        )
        .unwrap(),
    );
    let tool = RequestSecretTool::new(Arc::clone(&secrets));
    assert_eq!(tool.execution_class(), ToolExecutionClass::PhysicalJob);
    assert_eq!(tool.execution_routing(), ToolExecutionRouting::RuntimeHost);
    assert_eq!(tool.retry_safety(), ExecutionRetrySafety::Idempotent);

    assert!(tool
        .approval_requirement(r#"{"name":"bad-name","reason":"need key"}"#)
        .is_err());
    assert!(tool
        .approval_requirement(r#"{"name":"OPENAI_API_KEY","reason":"   "}"#)
        .is_err());
    assert!(tool
        .approval_requirement(r#"{"name":"OPENAI_API_KEY","reason":"need","kind":"invalid"}"#)
        .is_err());

    let req = tool
        .approval_requirement(
            r#"{"name":"OPENAI_API_KEY","reason":"Call OpenAI API","label":"OpenAI Key","kind":"api_key","suggested_scope":"session"}"#,
        )
        .unwrap()
        .expect("request_secret must always require approval");
    assert!(crate::approval::is_request_secret_action(&req.action));
    assert_eq!(req.requested_scope, crate::approval::ApprovalScope::Once);
    assert_eq!(req.justification, "Call OpenAI API");

    async fn exec_in_session(
        tool: &RequestSecretTool,
        session_id: &str,
        args: &str,
    ) -> serde_json::Value {
        let out = CURRENT_SESSION_ID
            .scope(
                session_id.to_string(),
                CURRENT_CONTEXT_ID.scope("ctx-1".to_string(), tool.execute(args)),
            )
            .await
            .unwrap();
        assert!(!out.contains("sk-plaintext-never-exposed"));
        serde_json::from_str(&out).unwrap()
    }

    let missing = exec_in_session(
        &tool,
        "sess-1",
        r#"{"name":"OPENAI_API_KEY","reason":"Need API key"}"#,
    )
    .await;
    assert_eq!(missing["status"], "missing");

    secrets
        .put(
            "OPENAI_API_KEY",
            "sk-plaintext-never-exposed",
            crate::secret_store::SecretScopeKind::Session,
            Some("sess-1".to_string()),
        )
        .unwrap();

    let mismatch = exec_in_session(
        &tool,
        "sess-2",
        r#"{"name":"OPENAI_API_KEY","reason":"Need API key"}"#,
    )
    .await;
    assert_eq!(mismatch["status"], "scope_mismatch");
    assert_eq!(mismatch["existing_scope_kind"], "session");

    let provided = exec_in_session(
        &tool,
        "sess-1",
        r#"{"name":"OPENAI_API_KEY","reason":"Need API key"}"#,
    )
    .await;
    assert_eq!(provided["status"], "provided");
    assert_eq!(provided["name"], "OPENAI_API_KEY");
    assert_eq!(provided["secret_ref"], "secret://runtime/OPENAI_API_KEY");
}
