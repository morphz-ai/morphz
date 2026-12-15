use super::*;
use crate::memory::{DelegationStatus, SessionMountKind};
use crate::tool::{
    CURRENT_CONTEXT_ID, CURRENT_FORK_CALL, CURRENT_PRINCIPAL_ID, CURRENT_SESSION_ID,
};
use serde_json::Value;
#[derive(Default)]
struct Probe {
    seen: std::sync::Mutex<Vec<Vec<Message>>>,
    paused: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl Client for Probe {
    async fn count_prompt_tokens_for_requested_model(
        &self,
        _scope: &str,
        _model: Option<&str>,
        messages: &[Message],
        _tools: &[ToolDefinition],
    ) -> Result<Option<crate::llm::PromptTokenCount>, RuntimeError> {
        if messages
            .get(2)
            .is_some_and(|m| m.content.contains("\"task\":\"hold_preflight\""))
        {
            self.paused.notify_one();
            std::future::pending::<()>().await;
        }
        if messages.get(2).is_some_and(|m| {
            m.content.contains("\"task\":\"restart\"") && m.content.contains("\"round\":2")
        }) && !self.seen.lock().unwrap().is_empty()
        {
            self.paused.notify_one();
            self.resume.notified().await;
        }
        Ok(None)
    }
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        if !messages
            .first()
            .is_some_and(|m| m.content.starts_with("Complete the task autonomously."))
        {
            return Ok(text_response("parent"));
        }
        assert_eq!(
            tools.iter().map(|t| &*t.name).collect::<Vec<_>>(),
            vec!["context_tx", "recall"]
        );
        self.seen.lock().unwrap().push(messages.clone());
        let state: Value = serde_json::from_str(&messages[2].content)?;
        let n = state["round"].as_u64().unwrap();
        let task = state["task"].as_str().unwrap();
        let call = |name: &str, arguments: Value| {
            Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("test-{n}"),
                    r#type: "function".into(),
                    func_name: name.into(),
                    arguments: arguments.to_string(),
                }],
            })
        };
        if task == "blocked" || task == "cancel" || task == "revoke" || task == "restart" {
            if n == 1 {
                if task != "restart" {
                    self.paused.notify_one();
                    self.resume.notified().await;
                }
                return call(
                    "context_tx",
                    json!({"transaction":"(context-tx (base-version 0) (reason private) (revise fact_a (fact private)))"}),
                );
            }
            if n == 2 && task != "restart" {
                return call("recall", json!({"query":"correction"}));
            }
        }
        if task == "denied" {
            return call("exec", json!({}));
        }
        Ok(text_response("sealed answer"))
    }
}

async fn send(rt: &MorphzRuntime, call: &str, args: Value) -> Result<String, RuntimeError> {
    let tool = rt.inner.registry.get("delegate").unwrap();
    let body = args.to_string();
    CURRENT_CONTEXT_ID
        .scope(
            rt.identity().context_id.clone(),
            CURRENT_SESSION_ID.scope(
                "fork-parent".into(),
                CURRENT_PRINCIPAL_ID.scope(
                    Some(rt.identity().principal_id.clone()),
                    CURRENT_FORK_CALL.scope(call.to_owned(), tool.execute(&body)),
                ),
            ),
        )
        .await
}

fn args(s: &str, e: bool, f: bool, task: &str) -> Value {
    json!({"task":task,"mode":"detached","initial_context":{"snapshot_id":s,
        "mind":if f{json!({"base":"all"})}else{json!({"base":"only","include":[]})},
        "inbox":if e{json!({"base":"all"})}else{json!({"base":"only","include":[]})}},
        "execution":{"profile":"sealed","timeout_secs":30}})
}
async fn wait(rt: &MorphzRuntime, id: &str, status: DelegationStatus) -> Result<(), RuntimeError> {
    let row = tokio::time::timeout(std::time::Duration::from_secs(12), async {
        loop {
            let r = rt.get_delegation(id).await.unwrap().unwrap();
            if !matches!(
                r.status,
                DelegationStatus::Queued | DelegationStatus::Running
            ) {
                break r;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    })
    .await?;
    assert_eq!(row.status, status, "{row:?}");
    Ok(())
}

pub(super) async fn exercise(pg: bool) -> Result<(), RuntimeError> {
    let tmp = tempfile::tempdir()?;
    let mut c = AppConfig::default();
    c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
    c.background_task.artifact_dir = tmp.path().join("artifacts").to_string_lossy().into_owned();
    c.storage.cognitive_versions = true;
    c.storage.sqlite.path = tmp.path().join("fork.db").to_string_lossy().into_owned();
    if pg {
        c.storage.backend = StorageBackend::Postgres;
        c.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
    let probe = Arc::new(Probe::default());
    let rt = MorphzRuntime::builder(c, probe.clone())
        .secret_store(Arc::new(SecretStore::new(
            tmp.path().join("test.json"),
            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                tmp.path().join("test.env"),
            )),
        )?))
        .build()
        .await?;
    rt.start().await?;
    let who = &rt.identity().principal_id;
    let ctx = &rt.identity().context_id;
    let a = rt
        .ensure_session(NewSession {
            id: "fork-parent".into(),
            agent_id: rt.identity().agent_id.clone(),
            context_id: ctx.clone(),
            title: "fork".into(),
            parent_session_id: None,
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    let old = a
        .send("experience_marker", "User", Some("old".into()))
        .await?;
    rt.apply_context_transaction(ctx,"fork-parent",&format!("(context-tx (base-version 0) (reason original) (derive fact_a (from {}) (fact original_marker)) (create b (fact other)))",old.event_id)).await?;
    let snap = a.capture_context().await?;
    let id = &snap.snapshot_id;
    assert_eq!(snap.mind_version, 1);
    let first = a
        .list_snapshot_as_principal(who, id, SnapshotCollection::Mind, None, 1)
        .await?;
    assert_eq!(first.items.len(), 1);
    let cursor = first.next_cursor.as_deref().unwrap();
    let last = a
        .list_snapshot_as_principal(who, id, SnapshotCollection::Mind, Some(cursor), 1)
        .await?;
    assert!(last.next_cursor.is_none());
    assert!(a
        .list_snapshot_as_principal("other", id, SnapshotCollection::Mind, None, 1)
        .await
        .is_err());
    assert!(a
        .list_snapshot_as_principal(who, id, SnapshotCollection::Inbox, Some(cursor), 1)
        .await
        .is_err());

    let mut invalid = args(id, true, false, "bad");
    invalid["context_scope"] = json!("current_session");
    assert!(send(&rt, "mixed", invalid).await.is_err());
    let mut invalid = args(id, true, false, "bad");
    invalid["initial_context"]["patch"] = json!([{"op":"add_frame","id":"good","body":"(fact ok)"},{"op":"remove_frame","id":"missing"}]);
    assert!(send(&rt, "failed", invalid).await.is_err());
    assert!(probe.seen.lock().unwrap().is_empty());
    let mut ids = std::collections::HashSet::new();
    for (i, (e, f)) in [(true, true), (true, false), (false, true), (false, false)]
        .into_iter()
        .enumerate()
    {
        let key = format!("unique-{i}");
        let a1 = args(id, e, f, "K-common");
        let receipt: Value = serde_json::from_str(&send(&rt, &key, a1.clone()).await?)?;
        let d = receipt["delegation_id"].as_str().unwrap();
        assert!(ids.insert(d.to_owned()));
        wait(&rt, d, DelegationStatus::Completed).await?;
        send(&rt, &key, a1).await?;
        let actual = serde_json::to_string(&probe.seen.lock().unwrap()[i])?;
        assert_eq!(actual.contains("experience_marker"), e);
        assert_eq!(actual.contains("original_marker"), f);
        assert!(!actual.contains(&old.event_id));
        assert!(!actual.contains("fork-parent"));
        assert!(!actual.contains("sealed answer"));
    }
    assert_eq!(probe.seen.lock().unwrap().len(), 4);

    {
        let preflight = send(&rt, "slow", args(id, false, false, "hold_preflight"));
        tokio::pin!(preflight);
        tokio::select! {
            r=tokio::time::timeout(std::time::Duration::from_secs(5),probe.paused.notified())=>{r?;},
            _=&mut preflight=>panic!("preflight should be pending")
        }
        // Both requests use the same capacity gate as a normal delegation.
        let mut patched = args(id, false, false, "patched");
        patched["initial_context"]["patch"] = json!([
            {"op":"add_frame","id":"alpha","body":"(fact PATCH_ALPHA)"},
            {"op":"add_frame","id":"beta","body":"(fact PATCH_BETA)"},
            {"op":"relate","from":"alpha","type":"via","to":"beta"},
            {"op":"append_observation","text":"PATCH_EXPERIENCE"}]);
        let d: Value = serde_json::from_str(
            &tokio::time::timeout(
                std::time::Duration::from_secs(5),
                send(&rt, "patch", patched),
            )
            .await??,
        )?;
        wait(
            &rt,
            d["delegation_id"].as_str().unwrap(),
            DelegationStatus::Completed,
        )
        .await?;
        let mut seen = probe.seen.lock().unwrap();
        let doc: Value = serde_json::from_str(&seen.pop().unwrap()[1].content)?;
        assert_eq!(doc["frames"][0]["body"], "(fact PATCH_ALPHA)");
        assert_eq!(doc["frames"][0]["constructed"], true);
        assert_eq!(doc["relations"][0]["type"], "via");
        assert_eq!(doc["observations"][0]["text"], "PATCH_EXPERIENCE");
        assert_eq!(doc["observations"][0]["constructed"], true);
    }
    let blocked: Value =
        serde_json::from_str(&send(&rt, "block", args(id, false, true, "blocked")).await?)?;
    tokio::time::timeout(std::time::Duration::from_secs(10), probe.paused.notified()).await?;
    rt.apply_context_transaction(ctx,"fork-parent",&format!("(context-tx (base-version 1) (reason later) (revise fact_a (fact correction)) (retire {}))",old.event_id)).await?;
    a.send("late_input", "User", Some("late".into())).await?;
    let after: Value = serde_json::from_str(
        &send(&rt, "same-frozen-point", args(id, true, true, "K-common")).await?,
    )?;
    wait(
        &rt,
        after["delegation_id"].as_str().unwrap(),
        DelegationStatus::Completed,
    )
    .await?;
    {
        let mut log = probe.seen.lock().unwrap();
        let again = log.pop().unwrap();
        assert_eq!(again[1].content, log[0][1].content);
        assert!(again[1].content.contains("original_marker"));
        assert!(again[1].content.contains("experience_marker"));
    }
    assert!(a.release_snapshot_as_principal(who, id).await?);
    assert!(!a.release_snapshot_as_principal(who, id).await?);
    assert!(send(&rt, "late", args(id, true, true, "K-common"))
        .await
        .is_err());
    probe.resume.notify_one();
    wait(
        &rt,
        blocked["delegation_id"].as_str().unwrap(),
        DelegationStatus::Completed,
    )
    .await?;
    {
        let log = probe.seen.lock().unwrap();
        assert_eq!(log.len(), 7);
        assert!(log[5][1].content.contains("(fact private)"));
        for m in &log[4..] {
            assert!(!m[1].content.contains("correction"));
            assert!(!m[1].content.contains("late_input"));
            assert!(!m[1].content.contains("experience_marker"));
        }
        assert!(log[6][2].content.contains("\"items\":[]"));
    }
    let snap = a.capture_context().await?;
    let id = &snap.snapshot_id;
    let denied: Value =
        serde_json::from_str(&send(&rt, "deny", args(id, false, false, "denied")).await?)?;
    wait(
        &rt,
        denied["delegation_id"].as_str().unwrap(),
        DelegationStatus::Failed,
    )
    .await?;
    let cancel: Value =
        serde_json::from_str(&send(&rt, "cancel", args(id, false, false, "cancel")).await?)?;
    tokio::time::timeout(std::time::Duration::from_secs(10), probe.paused.notified()).await?;
    let d = cancel["delegation_id"].as_str().unwrap();
    let premature = crate::event::Event::new(
        "forged".into(),
        "Test".into(),
        crate::event::TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        [
            ("context_id".into(), json!(ctx)),
            ("session_id".into(), json!("fork-parent")),
            ("delegation_id".into(), json!(d)),
            ("tool_status".into(), json!("success")),
            ("text".into(), json!("{}")),
        ]
        .into_iter()
        .collect(),
    );
    assert!(rt
        .inner
        .store
        .commit_delegation_result(d, &premature)
        .await
        .is_err());
    assert_eq!(
        rt.get_delegation(d).await?.unwrap().status,
        DelegationStatus::Running
    );
    rt.cancel_delegation_tree(d).await?;
    wait(&rt, d, DelegationStatus::Cancelled).await?;
    let revoke: Value =
        serde_json::from_str(&send(&rt, "revoke", args(id, false, true, "revoke")).await?)?;
    tokio::time::timeout(std::time::Duration::from_secs(8), probe.paused.notified()).await?;
    let calls = probe.seen.lock().unwrap().len();
    for status in [
        crate::memory::SessionStatus::Archived,
        crate::memory::SessionStatus::Active,
    ] {
        rt.update_session(
            "fork-parent",
            SessionUpdate {
                status: Some(status),
                ..Default::default()
            },
        )
        .await?;
    }
    probe.resume.notify_one();
    wait(
        &rt,
        revoke["delegation_id"].as_str().unwrap(),
        DelegationStatus::Failed,
    )
    .await?;
    assert_eq!(probe.seen.lock().unwrap().len(), calls);
    assert!(a
        .list_snapshot_as_principal(who, id, SnapshotCollection::Inbox, None, 1)
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn sqlite_cognitive_fork() -> Result<(), RuntimeError> {
    Box::pin(exercise(false)).await
}
#[tokio::test]
#[ignore = "requires private PostgreSQL schema"]
async fn postgres_cognitive_fork() {
    isolated_storage_builder_case(
        "runtime::tests::cognitive_fork::postgres_cognitive_fork",
        "fork",
    )
    .await
}

struct Wire(std::sync::atomic::AtomicUsize);

#[async_trait::async_trait]
impl Client for Wire {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        use std::sync::atomic::Ordering;
        let has = |n: &str| tools.iter().any(|t| t.name == n);
        let text = messages
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let call = |name: &str, arguments: Value| {
            Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("wire-{name}"),
                    r#type: "function".into(),
                    func_name: name.into(),
                    arguments: arguments.to_string(),
                }],
            })
        };
        if messages[0]
            .content
            .starts_with("Complete the task autonomously.")
        {
            assert!(!has("delegate") && !has("context_snapshot"));
            assert!(text.contains("WIRE_TASK"));
            assert!(!text.contains("PARENT_PRIVATE"));
            self.0.store(3, Ordering::SeqCst);
            return Ok(text_response("WIRE_SEALED_RESULT"));
        }
        if text.contains("WIRE_SEALED_RESULT") {
            self.0.store(4, Ordering::SeqCst);
            return Ok(text_response("PARENT_DONE"));
        }
        match self.0.load(Ordering::SeqCst) {
            0 if has("morph") && !has("delegate") => call(
                "morph",
                json!({"to":"work","reason":"Use isolated delegation"}),
            ),
            0 => {
                assert!(
                    has("context_snapshot") && has("delegate"),
                    "{:?}",
                    tools.iter().map(|t| &t.name).collect::<Vec<_>>()
                );
                self.0.store(1, Ordering::SeqCst);
                call("context_snapshot", json!({"op":"capture"}))
            }
            1 => {
                let last = messages.last().unwrap();
                let id = text
                    .split("snap_")
                    .skip(1)
                    .map(|v| {
                        v.chars()
                            .take_while(|c| c.is_ascii_hexdigit())
                            .collect::<String>()
                    })
                    .find(|id| id.len() == 64);
                let id = id.unwrap_or_else(|| {
                    panic!(
                        "no snapshot: {:?}",
                        last.content
                            .chars()
                            .rev()
                            .take(512)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect::<String>()
                    )
                });
                let mut a = args(&format!("snap_{id}"), false, false, "WIRE_TASK");
                a["mode"] = json!("attached");
                self.0.store(2, Ordering::SeqCst);
                call("delegate", a)
            }
            _ => Ok(text_response("PARENT_MISSED_RESULT")),
        }
    }
}

#[tokio::test]
async fn cognitive_fork_native_attached_return() -> Result<(), RuntimeError> {
    let dir = tempfile::tempdir()?;
    let mut c = AppConfig::default();
    c.storage.cognitive_versions = true;
    c.permissions.workspace_root = dir.path().to_string_lossy().into_owned();
    c.background_task.artifact_dir = dir.path().join("artifacts").to_string_lossy().into_owned();
    c.storage.sqlite.path = dir.path().join("wire.db").to_string_lossy().into_owned();
    let client = Arc::new(Wire(Default::default()));
    let rt = MorphzRuntime::builder(c, client.clone())
        .secret_store(Arc::new(SecretStore::new(
            dir.path().join("test.json"),
            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                dir.path().join("test.env"),
            )),
        )?))
        .build()
        .await?;
    rt.start().await?;
    let a = rt
        .ensure_session(NewSession {
            id: "wire".into(),
            agent_id: rt.identity().agent_id.clone(),
            context_id: rt.identity().context_id.clone(),
            title: "wire".into(),
            parent_session_id: None,
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    let mut replies = rt.subscribe("chat/reply", 8);
    a.send("PARENT_PRIVATE", "User", Some("wire".into()))
        .await?;
    let r = tokio::time::timeout(std::time::Duration::from_secs(10), replies.recv()).await;
    assert_eq!(
        client.0.load(std::sync::atomic::Ordering::SeqCst),
        4,
        "{r:?}"
    );
    assert_eq!(r.unwrap().unwrap().payload["text"], "PARENT_DONE");
    Ok(())
}

// Drop the entire executor, not just a handle to a live worker. This loses
// every in-memory task at the selected dispatch boundary.
#[test]
fn cognitive_fork_restart_retains_step_but_never_repeats_uncertain_dispatch(
) -> Result<(), RuntimeError> {
    for uncertain in [false, true] {
        let tmp = tempfile::tempdir()?;
        let mut c = AppConfig::default();
        c.storage.cognitive_versions = true;
        c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
        c.background_task.artifact_dir =
            tmp.path().join("artifacts").to_string_lossy().into_owned();
        c.storage.sqlite.path = tmp.path().join("restart.db").to_string_lossy().into_owned();
        let build = |probe: Arc<Probe>| {
            let secret = SecretStore::new(
                tmp.path().join("test.json"),
                Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                    tmp.path().join("test.env"),
                )),
            )
            .unwrap();
            MorphzRuntime::builder(c.clone(), probe)
                .secret_store(Arc::new(secret))
                .build()
        };
        let executor = || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
        };
        let command = executor()?.block_on(async {
            let p = Arc::new(Probe::default());
            let rt = build(p.clone()).await?;
            rt.start().await?;
            let a = rt
                .ensure_session(NewSession {
                    id: "fork-parent".into(),
                    agent_id: rt.identity().agent_id.clone(),
                    context_id: rt.identity().context_id.clone(),
                    title: "restart".into(),
                    parent_session_id: None,
                    mount_kind: SessionMountKind::ExistingContext,
                })
                .await?;
            let snap = a.capture_context().await?;
            let mut arg = args(
                &snap.snapshot_id,
                false,
                false,
                if uncertain { "blocked" } else { "restart" },
            );
            arg["initial_context"]["patch"] =
                json!([{"op":"add_frame","id":"fact_a","body":"(fact before)"}]);
            let d: Value = serde_json::from_str(&send(&rt, "restart", arg).await?)?;
            tokio::time::timeout(std::time::Duration::from_secs(6), p.paused.notified()).await?;
            assert!(
                a.release_snapshot_as_principal(&rt.identity().principal_id, &snap.snapshot_id)
                    .await?
            );
            assert_eq!(p.seen.lock().unwrap().len(), 1);
            Ok::<_, RuntimeError>(d["delegation_id"].as_str().unwrap().to_owned())
        })?;
        executor()?.block_on(async {
            let p = Arc::new(Probe::default());
            let rt = build(p.clone()).await?;
            rt.start().await?;
            wait(
                &rt,
                &command,
                if uncertain {
                    DelegationStatus::Failed
                } else {
                    DelegationStatus::Completed
                },
            )
            .await?;
            let log = p.seen.lock().unwrap();
            if uncertain {
                assert!(log.is_empty());
            } else {
                assert_eq!(log.len(), 1);
                assert!(log[0][1].content.contains("(fact private)"));
                assert!(!log[0][1].content.contains("(fact before)"));
            }
            Ok::<_, RuntimeError>(())
        })?;
    }
    Ok(())
}
