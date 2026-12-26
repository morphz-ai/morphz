use super::*;
use crate::memory::{DelegationStatus, SessionMountKind};
use crate::tool::{
    CURRENT_CONTEXT_ID, CURRENT_FORK_CALL, CURRENT_PRINCIPAL_ID, CURRENT_SESSION_ID,
};
use serde_json::Value;
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum RestartTransport {
    #[default]
    Full,
    Delta,
    DeltaAtLimit,
}

#[derive(Default)]
struct Probe {
    transport: RestartTransport,
    before_restart: std::sync::Mutex<Option<Vec<Message>>>,
    normal_seen: std::sync::Mutex<Vec<String>>,
    seen: std::sync::Mutex<Vec<Vec<Message>>>,
    paused: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl Client for Probe {
    fn prefers_structured_delta_cache_transport(&self, _: Option<&str>) -> bool {
        self.transport != RestartTransport::Full
    }

    async fn create_completion_bound_stream_with_options(
        &self,
        _: &crate::llm::ModelAttemptBinding,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
        _: Option<crate::llm::PromptTokenCount>,
        stream: crate::llm::ModelStreamSender,
        _: crate::llm::ModelRequestOptions,
    ) -> Result<Response, RuntimeError> {
        if messages
            .first()
            .is_some_and(|m| m.content.starts_with("Complete the task autonomously."))
        {
            let _ = stream.send(crate::llm::ModelStreamEvent::Usage {
                usage: crate::llm::ModelUsage {
                    input_tokens: Some(800),
                    cached_input_tokens: Some(500),
                    uncached_input_tokens: Some(300),
                    output_tokens: Some(25),
                    ..Default::default()
                },
            });
        }
        self.create_completion(messages, tools).await
    }
    async fn count_prompt_tokens_for_requested_model(
        &self,
        _scope: &str,
        _model: Option<&str>,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<crate::llm::PromptTokenCount>, RuntimeError> {
        let normal_limit = messages.iter().any(|m| m.content.contains("budget_normal"));
        if normal_limit {
            assert!(tools.iter().any(|t| t.name == "delegate"));
            assert!(!messages[0]
                .content
                .starts_with("Complete the task autonomously."));
        }
        let delta_limit = self.transport == RestartTransport::DeltaAtLimit
            && messages
                .iter()
                .any(|m| m.content.contains("\"append_mind\""));
        if normal_limit || delta_limit {
            return Ok(Some(crate::llm::PromptTokenCount {
                tokens: usize::MAX,
                source: "counter".into(),
                model: "test".into(),
                accuracy: Default::default(),
                base_estimate_tokens: 0,
                calibration_key: None,
                calibration_shape: None,
            }));
        }
        if messages
            .get(2)
            .is_some_and(|m| m.content.contains("\"task\":\"hold_preflight\""))
        {
            self.paused.notify_one();
            std::future::pending::<()>().await;
        }
        if messages.last().is_some_and(|m| {
            m.content.contains("\"task\":\"restart\"") && m.content.contains("\"round\":2")
        }) && !self.seen.lock().unwrap().is_empty()
        {
            *self.before_restart.lock().unwrap() = Some(messages.to_vec());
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
            let wire = serde_json::to_string(&messages)?;
            if wire.contains("normal-work") {
                self.normal_seen.lock().unwrap().push(wire);
            }
            return Ok(text_response("parent"));
        }
        assert_eq!(
            tools.iter().map(|t| &*t.name).collect::<Vec<_>>(),
            vec!["context_tx", "recall"]
        );
        assert!(!serde_json::to_string(&messages)?.contains("SECRET_JUDGE"));
        self.seen.lock().unwrap().push(messages.clone());
        let state: Value = serde_json::from_str(&messages.last().unwrap().content)?;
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
                if self.transport != RestartTransport::Full && task == "restart" {
                    return call(
                        "context_tx",
                        json!({"transaction":"(context-tx (base-version 0) (reason private) (derive fact_b (from fact_a) (fact private)))"}),
                    );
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
    send_tool(rt, call, "delegate", args).await
}

async fn send_tool(
    rt: &MorphzRuntime,
    call: &str,
    name: &str,
    args: Value,
) -> Result<String, RuntimeError> {
    let tool = rt.inner.registry.get(name).unwrap();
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
    json!({"task":task,"success_when":"SECRET_JUDGE","mode":"detached","initial_context":{"snapshot_id":s,
        "mind":if f{json!({"base":"all"})}else{json!({"base":"only","include":[]})},
        "inbox":if e{json!({"base":"all"})}else{json!({"base":"only","include":[]})}},
        "execution":{"profile":"sealed","timeout_secs":30}})
}
async fn wait(rt: &MorphzRuntime, id: &str, status: DelegationStatus) -> Result<(), RuntimeError> {
    let row = tokio::time::timeout(std::time::Duration::from_secs(12), async {
        loop {
            let Some(r) = rt.get_delegation(id).await.unwrap() else {
                // Legacy detached requests return before the bus consumer
                // creates its durable delegation. The outer timeout remains.
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                continue;
            };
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release scaling benchmark; synthetic fixture"]
async fn sqlite_fork_scaling() -> Result<(), RuntimeError> {
    Box::pin(exercise_case(false, true)).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release scaling benchmark; private PostgreSQL schema"]
async fn postgres_fork_scaling() {
    isolated_storage_builder_case(
        "runtime::tests::cognitive_fork::postgres_fork_scaling",
        "fork-scaling",
    )
    .await
}
pub(super) async fn exercise(pg: bool) -> Result<(), RuntimeError> {
    Box::pin(exercise_case(pg, false)).await
}
pub(super) async fn exercise_case(pg: bool, bench: bool) -> Result<(), RuntimeError> {
    Box::pin(exercise_fixture(pg, bench, None)).await
}
async fn exercise_fixture(
    pg: bool,
    bench: bool,
    isolated: Option<&'static str>,
) -> Result<(), RuntimeError> {
    let tmp = tempfile::tempdir()?;
    let mut c = AppConfig::default();
    c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
    c.background_task.artifact_dir = tmp.path().join("artifacts").to_string_lossy().into_owned();
    c.storage.sqlite.path = tmp.path().join("fork.db").to_string_lossy().into_owned();
    if pg {
        c.storage.backend = StorageBackend::Postgres;
        c.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
    let probe = Arc::new(Probe::default());
    if bench {
        c.orchestrator.frame_retirement.cooling_ticks = 0;
    }
    {
        // Fresh databases do not opt in to the Session IO writer fence.
        // Install it explicitly in this isolated test database before the
        // version migration. Exercise its native per-engine manifest.
        let mut cold = c.clone();
        cold.storage.cognitive_versions = Some(false);
        // Drop the entire cold executor before reopening its DB. Otherwise
        // spawned work can survive the last public handle and skew timings.
        let cold_dir = tmp.path().to_path_buf();
        let cold_probe = probe.clone();
        tokio::task::spawn_blocking(move || -> Result<(), RuntimeError> {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()?
                .block_on(async move {
                    let raw = MorphzRuntime::builder(cold, cold_probe)
                        .secret_store(Arc::new(SecretStore::new(
                            cold_dir.join("cold.json"),
                            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                                cold_dir.join("cold.env"),
                            )),
                        )?))
                        .build()
                        .await?;
                    if bench {
                        assert!(raw.inner.versions.is_none());
                        raw.start().await?;
                        prepare_core(&raw).await?;
                        core_samples(&raw, pg, "warm_off", 0, 10).await?;
                        for round in 0..3 {
                            core_samples(&raw, pg, "disabled", round, 80).await?;
                        }
                    }
                    drop(raw);
                    Ok(())
                })
        })
        .await??;
        if !bench && pg {
            let url = std::env::var("MORPHZ_TEST_POSTGRES_URL")?;
            if !url.contains("search_path%3Dbuilder_") {
                return Err("expected isolated schema".into());
            }
            assert!(
                !crate::session_io::fence::postgres_status(&url)
                    .await?
                    .installed
            );
            crate::session_io::fence::install_postgres(&url).await?;
        } else if !bench {
            let path = tmp.path().join("fork.db");
            assert!(
                !crate::session_io::fence::sqlite_status(&path)
                    .await?
                    .installed
            );
            crate::session_io::fence::install_sqlite(&path).await?;
        }
    }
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
    if bench {
        core_samples(&rt, pg, "warm_on", 0, 10).await?;
        for round in 0..3 {
            core_samples(&rt, pg, "enabled", round, 80).await?;
        }
        if let Some(label) = isolated {
            return Box::pin(isolated_scaling(&rt, &a, label)).await;
        }
        Box::pin(scaling(&rt, &a, pg, tmp.path())).await?;
        return Ok(());
    }
    let old = a
        .send("experience_marker", "User", Some("old".into()))
        .await?;
    rt.apply_context_transaction(ctx,"fork-parent",&format!("(context-tx (base-version 0) (reason original) (derive fact_a (from {}) (fact original_marker)) (create b (fact other)))",old.event_id)).await?;
    let recorder = rt.inner.versions.as_ref().unwrap();
    let source = crate::orchestrator::context::cognitive_version::snapshot::Owner {
        session: "fork-parent".into(),
        context: ctx.clone(),
        principal: who.clone(),
    };
    let (left, right) = tokio::join!(
        recorder.capture_snapshot(&source, None, Some("same-call")),
        recorder.capture_snapshot(&source, None, Some("same-call"))
    );
    let snap = left?;
    let other = right?;
    assert_eq!(snap.snapshot_id, other.snapshot_id);
    assert_eq!(snap.manifest_digest, other.manifest_digest);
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
    let mut costs = rt.subscribe("runtime/model_usage", 32);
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
        let usage = tokio::time::timeout(std::time::Duration::from_secs(3), costs.recv())
            .await?
            .unwrap();
        assert_eq!(usage.payload["delegation_id"], d);
        let mut costs = crate::context_economics::TaskCosts::new(ctx, "fork-parent", d);
        costs.observe(&usage);
        let report = costs.report();
        assert_eq!(
            (
                report.attempts,
                report.input,
                report.cache_read,
                report.output
            ),
            (1, 800, 500, 25)
        );
        let summary = a
            .fork_audit_as_principal(who, d, ForkAuditCollection::Summary, None, 1)
            .await?;
        assert_eq!(summary.items[0]["status"], "completed");
        assert!(!json!(summary).to_string().contains("SECRET_JUDGE"));
        let page = a
            .fork_audit_as_principal(who, d, ForkAuditCollection::Mind, None, 1)
            .await?;
        assert_eq!(page.items.is_empty(), !f);
        if let Some(cursor) = page.next_cursor.as_deref() {
            assert!(a
                .fork_audit_as_principal(who, d, ForkAuditCollection::Inbox, Some(cursor), 1)
                .await
                .is_err());
            assert!(a
                .fork_audit_as_principal(who, d, ForkAuditCollection::Mind, Some(cursor), 1)
                .await?
                .next_cursor
                .is_none());
        }
        assert!(a
            .fork_audit_as_principal("other", d, ForkAuditCollection::Summary, None, 1)
            .await
            .is_err());
        let rounds = a
            .fork_audit_as_principal(who, d, ForkAuditCollection::Rounds, None, 5)
            .await?;
        assert_eq!(rounds.items[0]["usage"]["input_tokens"], 800);
        let versions = rt.inner.versions.as_ref().unwrap();
        let owner = crate::orchestrator::context::cognitive_version::snapshot::Owner {
            context: ctx.clone(),
            session: "fork-parent".to_owned(),
            principal: who.clone(),
        };
        let mut finished = versions.startup(&owner, d).await?.unwrap();
        finished.deadline = 0;
        // A committed result can outlive the inference deadline. Here the
        // native CAS already delivered, so it must not be redelivered.
        assert!(versions.committed_result(&finished).await.is_err());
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
    let retained = recorder
        .capture_snapshot(&source, None, Some("same-call"))
        .await?;
    assert_eq!(retained.manifest_digest, snap.manifest_digest);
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
    assert!(recorder
        .capture_snapshot(&source, None, Some("same-call"))
        .await
        .is_err());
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
    let mut oversized = args(id, false, true, "budget_normal");
    oversized["execution"] = json!({"profile":"normal"});
    let before = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
    let denied = send(&rt, "normal-retry", oversized).await.unwrap_err();
    assert!(denied.to_string().contains("INPUT_TOO_LARGE"), "{denied}");
    let after = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
    assert_eq!((before.0, before.1), (after.0, after.1));
    let mut plain = args(id, false, true, "normal-work");
    plain["execution"] = json!({"profile":"normal"});
    let normal: Value = serde_json::from_str(&send(&rt, "normal", plain.clone()).await?)?;
    let normal_id = normal["delegation_id"].as_str().unwrap();
    wait(&rt, normal_id, DelegationStatus::Completed).await?;
    assert!(
        send(&rt, "normal", args(id, false, true, "normal-work"))
            .await
            .is_err(),
        "same call changed profile"
    );
    let normal_child = rt.session(normal["child_session_id"].as_str().unwrap());
    let normal_view = normal_child.inspect_context_view().await?;
    assert!(normal_view.sexpr.contains("correction"));
    assert!(!normal_view.sexpr.contains("late_input"));
    assert_eq!(
        serde_json::from_str::<Value>(&send(&rt, "normal", plain).await?)?["delegation_id"],
        normal_id
    );
    {
        let log = probe.normal_seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert!(log[0].contains("correction"));
        assert!(!log[0].contains("late_input") && !log[0].contains("SECRET_JUDGE"));
    }
    // The same frozen state is independently writable. A checkpoint must
    // not bake its inherited bodies into either events or snapshot JSON.
    let mut other = args(id, false, true, "sibling");
    other["execution"] = json!({"profile":"normal"});
    let twin: Value = serde_json::from_str(&send(&rt, "twin", other).await?)?;
    wait(
        &rt,
        twin["delegation_id"].as_str().unwrap(),
        DelegationStatus::Completed,
    )
    .await?;
    let sibling = rt.session(twin["child_session_id"].as_str().unwrap());
    let sid = normal["child_session_id"].as_str().unwrap();
    let branch = rt.get_session(sid).await?.unwrap().context_id;
    assert!(rt.audit_mind_projection(&branch).await?.matches);
    rt.apply_context_transaction(&branch,sid,"(context-tx (base-version 0) (reason private) (revise fact_a (fact unique_local)) (checkpoint cp1))").await?;
    assert!(normal_child
        .inspect_context_view()
        .await?
        .sexpr
        .contains("unique_local"));
    assert_eq!(
        sibling.inspect_context_view().await?.state,
        normal_view.state
    );
    assert!(!a
        .inspect_context_view()
        .await?
        .state
        .frames
        .iter()
        .any(|f| f.body.contains("unique_local")));
    let audit = rt.audit_mind_projection(&branch).await?;
    assert!(audit.matches);
    assert_eq!(audit.incremental_matches, Some(true));
    rt.apply_context_transaction(
        &branch,
        sid,
        "(context-tx (base-version 1) (reason second) (revise fact_a (fact next_local)))",
    )
    .await?;
    let audit = rt.audit_mind_projection(&branch).await?;
    assert!(audit.matches);
    assert_eq!(audit.incremental_transactions_scanned, Some(1));
    assert_eq!(audit.incremental_matches, Some(true));
    let v = rt.inner.versions.as_ref().unwrap();
    let baseline = v.test_bytes().await?;
    for revision in 2..8 {
        rt.apply_context_transaction(&branch,sid,&format!("(context-tx (base-version {revision}) (reason gc) (revise fact_a (fact intermediate_{revision})))")).await?;
    }
    let after = v.test_bytes().await?;
    assert_eq!(after.1, baseline.1, "superseded intermediate pages leaked");
    let audit = rt.audit_mind_projection(&branch).await?;
    assert!(audit.matches);
    assert_eq!(audit.incremental_transactions_scanned, Some(7));
    assert_eq!(
        sibling.inspect_context_view().await?.state,
        normal_view.state
    );
    let mut with_inbox = args(id, true, false, "with-observation");
    with_inbox["execution"] = json!({"profile":"normal"});
    let observed: Value = serde_json::from_str(&send(&rt, "observed", with_inbox).await?)?;
    wait(
        &rt,
        observed["delegation_id"].as_str().unwrap(),
        DelegationStatus::Completed,
    )
    .await?;
    let local = observed["child_session_id"].as_str().unwrap();
    let own_ctx = rt.get_session(local).await?.unwrap().context_id;
    let view = rt.session(local).inspect_context_view().await?;
    assert!(view.sexpr.contains("late_input"));
    assert!(!view.sexpr.contains("!cow:") && !view.sexpr.contains("material_ref"));
    let projected = rt
        .inner
        .store
        .delegation_projection(&own_ctx, local)
        .await?;
    let inherited = projected
        .iter()
        .find(|e| {
            e.topic == "context/projected_observation"
                && e.payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| s.contains("late_input"))
        })
        .unwrap();
    let exact = rt
        .inner
        .context_engine
        .find_event(&own_ctx, &inherited.id)
        .await?
        .unwrap();
    assert_eq!(exact.payload["text"], inherited.payload["text"]);
    assert!(!exact.payload.contains_key("material_ref"));
    assert!(rt
        .inner
        .context_engine
        .find_event(&branch, &inherited.id)
        .await?
        .is_none());
    assert!(rt.audit_mind_projection(&own_ctx).await?.matches);
    let twin_ctx = rt
        .get_session(twin["child_session_id"].as_str().unwrap())
        .await?
        .unwrap()
        .context_id;
    let engine = &rt.inner.context_engine;
    for reindex in [false, true] {
        if reindex {
            assert_eq!(
                engine.rebuild_recall_index(&branch).await?.frame_documents,
                2
            );
            engine.rebuild_recall_index(&own_ctx).await?;
        }
        let matches = engine
            .search_recall_documents(&branch, "correction", 16)
            .await?;
        assert!(!matches.iter().any(|d| d.document_id == "fact_a"));
        assert!(engine
            .search_recall_documents(&branch, "intermediate_7", 16)
            .await?
            .iter()
            .any(|d| d.document_id == "fact_a"));
        assert!(engine
            .search_recall_documents(&twin_ctx, "correction", 16)
            .await?
            .iter()
            .any(|d| d.document_id == "fact_a"));
        assert!(engine
            .search_recall_documents(&own_ctx, "late_input", 16)
            .await?
            .iter()
            .any(|d| d.document_id == inherited.id));
        assert!(!engine
            .search_recall_documents(&twin_ctx, "late_input", 16)
            .await?
            .iter()
            .any(|d| d.document_id == inherited.id));
    }
    rt.apply_context_transaction(
        &own_ctx,
        local,
        &format!(
            "(context-tx (base-version 0) (reason consumed) (retire {}))",
            inherited.id
        ),
    )
    .await?;
    for rebuild in [false, true] {
        if rebuild {
            engine.rebuild_recall_index(&own_ctx).await?;
        }
        let hits = engine
            .search_recall_documents(&own_ctx, "late_input", 16)
            .await?;
        assert!(
            hits.iter()
                .any(|d| d.document_id == inherited.id && d.retired),
            "missing retired inherited observation"
        );
        assert!(!rt
            .session(local)
            .inspect_context_view()
            .await?
            .observations
            .iter()
            .any(|o| o.id == inherited.id));
    }
    // Competing writes must choose one head and one lexical projection.
    // Replaying the winner must not charge any additional pages.
    let twin_sid = twin["child_session_id"].as_str().unwrap();
    let left =
        "(context-tx (base-version 0) (reason concurrent) (revise fact_a (fact alphaexclusive)))";
    let right =
        "(context-tx (base-version 0) (reason concurrent) (revise fact_a (fact betaexclusive)))";
    let (x, y) = tokio::join!(
        rt.apply_context_transaction_strict_with_id(&twin_ctx, twin_sid, left, "fork-left"),
        rt.apply_context_transaction_strict_with_id(&twin_ctx, twin_sid, right, "fork-right")
    );
    let (body, tx_id, yes, no) = match (x, y) {
        (Ok(_), Err(_)) => (left, "fork-left", "alphaexclusive", "betaexclusive"),
        (Err(_), Ok(_)) => (right, "fork-right", "betaexclusive", "alphaexclusive"),
        result => panic!("expected exactly one accepted commit: {result:?}"),
    };
    let cost = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
    let replay = rt
        .apply_context_transaction_strict_with_id(&twin_ctx, twin_sid, body, tx_id)
        .await?;
    assert_eq!(replay.after_version, 1);
    let now = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
    assert_eq!((now.0, now.1), (cost.0, cost.1));
    assert!(rt.audit_mind_projection(&twin_ctx).await?.matches);
    for (needle, visible) in [(yes, true), (no, false)] {
        assert_eq!(
            engine
                .search_recall_documents(&twin_ctx, needle, 16)
                .await?
                .iter()
                .any(|r| r.document_id == "fact_a"),
            visible
        );
        assert!(!engine
            .search_recall_documents(&branch, needle, 16)
            .await?
            .iter()
            .any(|r| r.document_id == "fact_a"));
    }
    // group1/group2 have the same low four bits of SHA256's first byte.
    // They share a physical page; both ID and term must select the right slot.
    rt.apply_context_transaction_strict(
        &twin_ctx,twin_sid,
        "(context-tx (base-version 1) (reason batch) (create group1 (fact orchidone)) (create group2 (fact saffrontwo)))",
    ).await?;
    for (key, marker, other) in [
        ("group1", "orchidone", "saffrontwo"),
        ("group2", "saffrontwo", "orchidone"),
    ] {
        for term in [key, marker] {
            let results = engine.search_recall_documents(&twin_ctx, term, 8).await?;
            let hit = results
                .iter()
                .find(|hit| hit.document_id == key)
                .expect("grouped document");
            assert!(hit.preview.contains(marker) && !hit.preview.contains(other));
        }
    }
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
    assert!(a
        .fork_audit_as_principal(who, normal_id, ForkAuditCollection::Summary, None, 1)
        .await
        .is_err());
    rt.inner
        .versions
        .as_ref()
        .unwrap()
        .check_private_store()
        .await?;
    assert!(rt.audit_mind_projection(&branch).await?.matches);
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

#[path = "cognitive_fork_wire.rs"]
mod boundary;
#[path = "historical_fork.rs"]
pub(super) mod history;
#[tokio::test]
async fn sqlite_cognitive_fork_wire() -> Result<(), RuntimeError> {
    for responses in [false, true] {
        Box::pin(boundary::exercise_wire(false, responses)).await?;
    }
    Ok(())
}
#[tokio::test]
#[ignore = "requires private PostgreSQL schema"]
async fn postgres_cognitive_fork_wire() {
    const CASES: [&str; 2] = ["fork-wire-chat", "fork-wire-responses"];
    let child = std::env::var("MORPHZ_STORAGE_BUILDER_TEST_CHILD").as_deref()
        == Ok("runtime::tests::cognitive_fork::postgres_cognitive_fork_wire");
    for scenario in CASES {
        if child {
            let selected = std::env::var("MORPHZ_TEST_WIRE_CASE").unwrap();
            assert!(CASES.contains(&selected.as_str()));
            if selected != scenario {
                continue;
            }
        }
        isolated_storage_builder_case(
            "runtime::tests::cognitive_fork::postgres_cognitive_fork_wire",
            scenario,
        )
        .await;
    }
}
pub(super) async fn wire_case(responses: bool) -> Result<(), RuntimeError> {
    boundary::exercise_wire(true, responses).await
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
    c.storage.cognitive_versions = Some(true);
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
        restart_case(false, uncertain)?;
    }
    restart_with_transport(false, false, RestartTransport::Delta)?;
    Ok(())
}
#[test]
fn cognitive_fork_delta_budget_falls_back_before_dispatch() -> Result<(), RuntimeError> {
    restart_with_transport(false, false, RestartTransport::DeltaAtLimit)
}
#[tokio::test]
#[ignore = "requires private PostgreSQL schema"]
async fn postgres_cognitive_fork_restart() {
    const CASES: [&str; 2] = ["fork-restart-saved", "fork-restart-uncertain"];
    let child = std::env::var("MORPHZ_STORAGE_BUILDER_TEST_CHILD").as_deref()
        == Ok("runtime::tests::cognitive_fork::postgres_cognitive_fork_restart");
    for scenario in CASES {
        if child {
            let selected = std::env::var("MORPHZ_TEST_WIRE_CASE").unwrap();
            assert!(CASES.contains(&selected.as_str()));
            if selected != scenario {
                continue;
            }
        }
        isolated_storage_builder_case(
            "runtime::tests::cognitive_fork::postgres_cognitive_fork_restart",
            scenario,
        )
        .await;
    }
}
pub(super) fn restart_case(pg: bool, uncertain: bool) -> Result<(), RuntimeError> {
    restart_with_transport(pg, uncertain, RestartTransport::Full)
}

fn restart_with_transport(
    pg: bool,
    uncertain: bool,
    transport: RestartTransport,
) -> Result<(), RuntimeError> {
    {
        let tmp = tempfile::tempdir()?;
        let mut c = AppConfig::default();
        c.storage.cognitive_versions = Some(true);
        c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
        c.background_task.artifact_dir =
            tmp.path().join("artifacts").to_string_lossy().into_owned();
        c.storage.sqlite.path = tmp.path().join("restart.db").to_string_lossy().into_owned();
        if pg {
            c.storage.backend = StorageBackend::Postgres;
            c.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
        }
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
        let (command,writable,expected) = executor()?.block_on(async {
            let p = Arc::new(Probe { transport, ..Default::default() });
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
            let mut regular=arg.clone();
            regular["execution"]=json!({"profile":"normal"});
            regular["task"]=json!("ordinary restart");
            let w:Value=serde_json::from_str(&send(&rt,"restart-writable",regular).await?)?;
            wait(&rt,w["delegation_id"].as_str().unwrap(),DelegationStatus::Completed).await?;
            let wc=w["child_context_id"].as_str().unwrap();
            let ws=w["child_session_id"].as_str().unwrap();
            rt.apply_context_transaction_strict(wc,ws,"(context-tx (base-version 0) (reason recorded) (revise fact_a (fact durablefirst)) (checkpoint cp))").await?;
            let d: Value = serde_json::from_str(&send(&rt, "restart", arg).await?)?;
            tokio::time::timeout(std::time::Duration::from_secs(6), p.paused.notified()).await?;
            assert!(
                a.release_snapshot_as_principal(&rt.identity().principal_id, &snap.snapshot_id)
                    .await?
            );
            assert_eq!(p.seen.lock().unwrap().len(), 1);
            let expected = p.before_restart.lock().unwrap().take();
            Ok::<_, RuntimeError>((d["delegation_id"].as_str().unwrap().to_owned(),w,expected))
        })?;
        executor()?.block_on(async {
            let p = Arc::new(Probe { transport, ..Default::default() });
            let rt = build(p.clone()).await?;
            let row = rt.get_delegation(&command).await?.unwrap();
            assert_eq!(row.status, DelegationStatus::Running);
            rt.start().await?;
            let (a, b) = tokio::join!(
                rt.inner.orchestrator.drive_fork_for_test(row.clone()),
                rt.inner.orchestrator.drive_fork_for_test(row)
            );
            a?;
            b?;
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
            let terminal = rt.get_delegation(&command).await?.unwrap();
            let filter = crate::memory::QueryFilter {
                context_id: Some(rt.identity().context_id.clone()),
                event_id: terminal.result_event_id.clone(),
                top_k: Some(2),
                ..Default::default()
            };
            if !uncertain {
                assert!(filter.event_id.is_some());
                assert_eq!(rt.inner.store.query(filter).await?.len(), 1);
            }
            let wc=writable["child_context_id"].as_str().unwrap();
            let ws=writable["child_session_id"].as_str().unwrap();
            assert!(rt.session(ws).inspect_context_view().await?.sexpr.contains("durablefirst"));
            let engine=&rt.inner.context_engine;
            assert!(engine.search_recall_documents(wc,"durablefirst",4).await?.iter().any(|h|h.document_id=="fact_a"));
            rt.apply_context_transaction_strict(wc,ws,"(context-tx (base-version 1) (reason reopened) (revise fact_a (fact durablesecond)))").await?;
            let audit=rt.audit_mind_projection(wc).await?;
            assert!(audit.matches);
            assert_eq!(audit.incremental_matches,Some(true));
            assert!(engine.search_recall_documents(wc,"durablesecond",4).await?.iter().any(|h|h.document_id=="fact_a"));
            assert!(!engine.search_recall_documents(wc,"durablefirst",4).await?.iter().any(|h|h.document_id=="fact_a"));
            let log = p.seen.lock().unwrap();
            if uncertain {
                assert!(log.is_empty());
            } else {
                assert_eq!(log.len(), 1);
                assert_eq!(log[0], expected.unwrap());
                if transport == RestartTransport::Delta {
                    assert!(log[0][1].content.contains("(fact before)"));
                    assert!(log[0][2].content.contains("(fact private)"));
                    assert!(log[0][2].content.contains("append_mind"));
                } else {
                    assert_eq!(log[0].len(), 3);
                    assert!(log[0][1].name.is_none());
                    assert!(log[0][1].content.contains("(fact private)"));
                    assert_eq!(log[0][1].content.contains("(fact before)"),transport==RestartTransport::DeltaAtLimit);
                }
            }
            Ok::<_, RuntimeError>(())
        })?;
    }
    Ok(())
}

// Drop the entire executor between loads. Each case follows the same
// cold start, reopen, warm-up and measurement path as the mixed benchmark.
#[test]
#[ignore = "release benchmark; three isolated SQLite fixtures"]
fn sqlite_fork_isolated_scaling() -> Result<(), RuntimeError> {
    for label in ["control", "isolated_legacy", "isolated_fork"] {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()?
            .block_on(exercise_fixture(false, true, Some(label)))?;
    }
    Ok(())
}

async fn isolated_scaling(
    rt: &MorphzRuntime,
    a: &SessionHandle,
    label: &str,
) -> Result<(), RuntimeError> {
    prepare_dense_parent(rt, a).await?;
    let snapshot = if label == "isolated_fork" {
        Some(a.capture_context().await?)
    } else {
        None
    };
    core_samples(rt, false, label, 0, 80).await?;
    let initial = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
    let mut ids = std::collections::HashSet::new();
    for round in 1..=3 {
        let started = std::time::Instant::now();
        if label != "control" {
            for i in 0..16 {
                let task = format!("concurrent-{round}-{i}");
                let spec = if let Some(s) = &snapshot {
                    let mut spec = args(&s.snapshot_id, false, true, &task);
                    spec["execution"] = json!({"profile":"normal"});
                    spec
                } else {
                    json!({"task":task,"success_when":"SECRET_JUDGE","mode":"detached","context_scope":"mind_only"})
                };
                let result: Value =
                    serde_json::from_str(&send(rt, &format!("storage-{round}-{i}"), spec).await?)?;
                let id = result["delegation_id"].as_str().unwrap();
                assert!(ids.insert(id.to_owned()));
                wait(rt, id, DelegationStatus::Completed).await?;
            }
        }
        let elapsed = started.elapsed().as_micros();
        let bytes = rt.inner.versions.as_ref().unwrap().test_bytes().await?;
        if snapshot.is_none() {
            assert_eq!((bytes.0, bytes.1), (initial.0, initial.1));
        }
        eprintln!("isolated load={label} round={round} delegates={} elapsed_us={elapsed} private={} db_physical_delta={}",ids.len(),bytes.0-initial.0,bytes.2-initial.2);
        core_samples(rt, false, label, round, 80).await?;
    }
    Ok(())
}

// Run explicitly through the same two backend fixtures in release. No
// external providers; we measure Runtime work, not LLM latency.
async fn prepare_dense_parent(rt: &MorphzRuntime, a: &SessionHandle) -> Result<(), RuntimeError> {
    let parent = &rt.identity().context_id;
    for batch in 0..20 {
        let revision = batch;
        let mut tx = format!("(context-tx (base-version {revision}) (reason big)");
        for i in 0..8 {
            let key = format!("dense_{batch}_{i}");
            tx.push_str(&format!(
                " (create {key} (fact {})) (retire {key})",
                format_args!("{batch:02}_{i}_{}", "x".repeat(5995))
            ));
        }
        tx.push(')');
        rt.apply_context_transaction(parent, "fork-parent", &tx)
            .await?;
    }
    let view = a.inspect_context_view().await?;
    assert!(
        !view.sexpr.contains(&"x".repeat(512)),
        "baseline frames must be retired"
    );
    Ok(())
}

async fn scaling(
    rt: &MorphzRuntime,
    a: &SessionHandle,
    pg: bool,
    root: &std::path::Path,
) -> Result<(), RuntimeError> {
    use std::time::Instant;
    prepare_dense_parent(rt, a).await?;
    let dbsize = || {
        std::fs::read_dir(root)
            .unwrap()
            .flatten()
            .filter_map(|p| p.metadata().ok())
            .map(|m| m.len())
            .sum::<u64>()
    };
    let v = rt.inner.versions.as_ref().unwrap();
    let stats = |label: &str, mut times: Vec<u128>| {
        times.sort_unstable();
        eprintln!(
            "fork_scaling pg={pg} {label} samples={} p50={}us p95={}us",
            times.len(),
            times[times.len() / 2],
            times[(times.len() * 95).div_ceil(100) - 1]
        );
    };
    let mut captures = vec![];
    let mut capture_holds = vec![];
    let mut warmups = Vec::new();
    for _ in 0..5 {
        let t = Instant::now();
        use crate::orchestrator::context::cognitive_version::sealed::TEST_TIMING;
        let snap = TEST_TIMING
            .scope(Default::default(), async {
                let snap = a.capture_context().await?;
                capture_holds.push(TEST_TIMING.with(std::cell::Cell::get));
                Ok::<_, RuntimeError>(snap)
            })
            .await?;
        captures.push(t.elapsed().as_micros());
        warmups.push(snap);
    }
    stats("capture", captures);
    stats("capture_tx", capture_holds);
    let snap = a.capture_context().await?;
    let page = a
        .list_snapshot_as_principal(
            &rt.identity().principal_id,
            &snap.snapshot_id,
            SnapshotCollection::Mind,
            None,
            1,
        )
        .await?;
    assert_eq!(page.items[0]["retired"], true);
    let before = v.test_bytes().await?;
    let initial = dbsize();
    let mut latency = vec![];
    let mut cold = vec![];
    for n in 1..=100 {
        let mut spec = args(&snap.snapshot_id, false, true, "K");
        spec["initial_context"]["patch"] = json!([{"op":"replace_frame","id":"dense_0_0","expected_revision":1,"body":format!("(fact changed_{n})")}]);
        let t = Instant::now();
        let r: Value = serde_json::from_str(&send(rt, &format!("scaling-{n}"), spec).await?)?;
        latency.push(t.elapsed().as_micros());
        let id = r["delegation_id"].as_str().unwrap();
        wait(rt, id, DelegationStatus::Completed).await?;
        let t = Instant::now();
        let page = a
            .fork_audit_as_principal(
                &rt.identity().principal_id,
                id,
                ForkAuditCollection::Mind,
                None,
                16,
            )
            .await?;
        cold.push(t.elapsed().as_micros());
        assert_eq!(page.items.len(), 16);
        if matches!(n, 1 | 10 | 100) {
            let after = v.test_bytes().await?;
            eprintln!("fork_scaling pg={pg} n={n} private={} records={} db_physical_delta={} dir_delta={}",after.0-before.0,after.1-before.1,after.2-before.2,dbsize() as i64-initial as i64);
            assert!((1..=n * 32768).contains(&(after.0 - before.0)));
            assert_eq!(after.1 - before.1, n * 6);
        }
    }
    stats("admission", latency);
    stats("first_audit_page", cold);
    core_samples(rt, pg, "warm", 0, 10).await?;
    let before = v.test_bytes().await?;
    let initial = dbsize();
    let mut admissions = vec![];
    let mut holds = vec![];
    let mut reads = vec![];
    let mut writes = vec![];
    let mut restores = vec![];
    let mut previous: Option<(i64, i64)> = None;
    for n in 1_i64..=100 {
        let mut spec = args(&snap.snapshot_id, false, true, "normal-storage");
        spec["execution"] = json!({"profile":"normal"});
        if n > 1 {
            spec["initial_context"]["patch"] = json!([{"op":"replace_frame","id":"dense_0_0","expected_revision":1,"body":format!("(fact changed_{n})")}]);
        }
        let t = Instant::now();
        use crate::orchestrator::context::cognitive_version::sealed::TEST_TIMING;
        let result: Value = TEST_TIMING
            .scope(Default::default(), async {
                let result = send(rt, &format!("writable-{n}"), spec).await?;
                holds.push(TEST_TIMING.with(std::cell::Cell::get));
                Ok::<_, RuntimeError>(serde_json::from_str(&result)?)
            })
            .await?;
        admissions.push(t.elapsed().as_micros());
        let id = result["delegation_id"].as_str().unwrap();
        wait(rt, id, DelegationStatus::Completed).await?;
        let sid = result["child_session_id"].as_str().unwrap();
        let ctx = rt.get_session(sid).await?.unwrap().context_id;
        let t = Instant::now();
        let state = rt.inner.store.get_context_state(&ctx).await?.unwrap();
        reads.push(t.elapsed().as_micros());
        assert_eq!(state.state.frames.len(), 160);
        let t = Instant::now();
        rt.apply_context_transaction(&ctx,sid,&format!("(context-tx (base-version 0) (reason measurement) (create extra (fact local_{n})) (checkpoint private))")).await?;
        writes.push(t.elapsed().as_micros());
        let t = Instant::now();
        assert!(rt.audit_mind_projection(&ctx).await?.matches);
        restores.push(t.elapsed().as_micros());
        if matches!(n, 1 | 10 | 100) {
            let now = v.test_bytes().await?;
            eprintln!("fork_scaling pg={pg} writable={n} private={} records={} db_physical_delta={} dir_delta={}",now.0-before.0,now.1-before.1,now.2-before.2,dbsize() as i64-initial as i64);
            if let Some((prev, count)) = previous {
                assert!(
                    (now.0 - prev) < (n - count) * 480_000,
                    "unchanged bodies were copied"
                );
            }
            previous = Some((now.0, n));
        }
    }
    for (label, t) in [
        ("normal_admit", admissions),
        ("normal_tx", holds),
        ("normal_read", reads),
        ("normal_write_checkpoint", writes),
        ("normal_audit", restores),
    ] {
        stats(label, t)
    }
    for round in 0..3 {
        core_samples(rt, pg, "idle", round, 80).await?;
        // Keep both the open-loop stress case and an equal-work comparison.
        // Each gated batch overlaps exactly 20 core cycles and two delegates.
        // Compare ordinary delegate in the same database, with the same
        // model stub and count. Reverse order to expose warm-up effects.
        for label in if round % 2 == 0 {
            ["busy", "legacy", "paired_fork", "paired_legacy"]
        } else {
            ["legacy", "busy", "paired_legacy", "paired_fork"]
        } {
            let paired = label.starts_with("paired");
            let simultaneous = Arc::new(tokio::sync::Barrier::new(if paired { 3 } else { 2 }));
            let started = std::time::Instant::now();
            let task = |worker: usize| {
                let barrier = simultaneous.clone();
                let runtime = rt.clone();
                let snapshot_id = snap.snapshot_id.clone();
                tokio::spawn(async move {
                    let rt = &runtime;
                    if !paired {
                        barrier.wait().await;
                    }
                    let mut issued = std::collections::HashSet::new();
                    for i in 0..4 {
                        let mut spec = args(&snapshot_id, false, true, "concurrent");
                        spec["execution"] = json!({"profile":"normal"});
                        if paired {
                            barrier.wait().await;
                        }
                        if label.ends_with("legacy") {
                            spec = json!({"task":"concurrent","success_when":"SECRET_JUDGE","mode":"detached","context_scope":"mind_only"});
                        }
                        let result: Value = serde_json::from_str(
                            &send(rt, &format!("parallel-{label}-{round}-{worker}-{i}"), spec)
                                .await?,
                        )?;
                        assert!(
                            issued.insert(result["delegation_id"].as_str().unwrap().to_string())
                        );
                        wait(
                            rt,
                            result["delegation_id"].as_str().unwrap(),
                            DelegationStatus::Completed,
                        )
                        .await?;
                    }
                    Ok::<_, RuntimeError>(issued)
                })
            };
            let gate = paired.then_some(simultaneous.clone());
            let (core, first, second) =
                tokio::time::timeout(std::time::Duration::from_secs(45), async {
                    tokio::join!(
                        measure_core(rt, pg, label, round, 80, gate),
                        task(0),
                        task(1)
                    )
                })
                .await?;
            core?;
            let one = first??;
            let two = second??;
            assert!(one.is_disjoint(&two));
            eprintln!("fork_scaling pg={pg} finished={label} round={round} cycles=80 delegated=8 elapsed_us={}",started.elapsed().as_micros());
        }
        core_samples(rt, pg, "idle_after", round, 80).await?;
    }
    v.test_bytes().await?;
    for s in warmups {
        a.release_snapshot_as_principal(&rt.identity().principal_id, &s.snapshot_id)
            .await?;
    }
    Ok(())
}

async fn prepare_core(rt: &MorphzRuntime) -> Result<(), RuntimeError> {
    rt.create_context(crate::memory::NewCognitiveContext {
        id: "core-load".into(),
        agent_id: rt.identity().agent_id.clone(),
        title: "probe".into(),
    })
    .await?;
    rt.ensure_session(NewSession {
        id: "core-probe".into(),
        context_id: "core-load".into(),
        title: "probe".into(),
        agent_id: rt.identity().agent_id.clone(),
        parent_session_id: None,
        mount_kind: SessionMountKind::ExistingContext,
    })
    .await?;
    rt.apply_context_transaction(
        "core-load",
        "core-probe",
        "(context-tx (base-version 0) (reason probe) (create probe (fact initial)))",
    )
    .await?;
    Ok(())
}

// A native non-fork Context sharing only the Runtime and database. Each
// block repeats identical point reads and a one-frame native mutation.
async fn core_samples(
    rt: &MorphzRuntime,
    pg: bool,
    label: &str,
    round: usize,
    samples: usize,
) -> Result<(), RuntimeError> {
    measure_core(rt, pg, label, round, samples, None).await
}
async fn measure_core(
    rt: &MorphzRuntime,
    pg: bool,
    label: &str,
    round: usize,
    samples: usize,
    gate: Option<Arc<tokio::sync::Barrier>>,
) -> Result<(), RuntimeError> {
    let mut heads = Vec::new();
    let mut loads = Vec::new();
    let mut commits = Vec::new();
    let mut views = Vec::new();
    let mut revision = rt
        .inner
        .store
        .get_context_state_head("core-load")
        .await?
        .unwrap()
        .revision;
    let mut cycles = Vec::new();
    for i in 0..samples {
        if let Some(sync) = &gate {
            if i % 20 == 0 {
                sync.wait().await;
            }
        }
        let cycle = std::time::Instant::now();
        let t = std::time::Instant::now();
        let h = rt
            .inner
            .store
            .get_context_state_head("core-load")
            .await?
            .unwrap();
        heads.push(t.elapsed().as_micros());
        let t = std::time::Instant::now();
        let m = rt
            .inner
            .store
            .get_context_state("core-load")
            .await?
            .unwrap();
        loads.push(t.elapsed().as_micros());
        assert_eq!(h.state_hash, m.state_hash);
        let t = std::time::Instant::now();
        rt.session("core-probe").inspect_context_view().await?;
        views.push(t.elapsed().as_micros());
        let t = std::time::Instant::now();
        let done=rt.apply_context_transaction("core-load","core-probe",&format!("(context-tx (base-version {revision}) (reason probe) (revise probe (fact sample{revision})))")).await?;
        commits.push(t.elapsed().as_micros());
        cycles.push(cycle.elapsed().as_micros());
        revision += 1;
        assert_eq!(done.after_version, revision);
    }
    for (op, mut samples) in [
        ("head", heads),
        ("load", loads),
        ("view", views),
        ("commit", commits),
        ("cycle", cycles),
    ] {
        samples.sort_unstable();
        let n = samples.len();
        eprintln!(
            "fork_scaling pg={pg} core={label} round={round} op={op} n={n} p50={} p95={} p99={}",
            samples[n / 2],
            samples[(n * 95).div_ceil(100) - 1],
            samples[(n * 99).div_ceil(100) - 1]
        );
    }
    Ok(())
}
