//! Exercise the public Agent tool path using a real Runtime and a local
//! recording Client, without network models or real user history.
use super::*;

use crate::memory::cognitive_snapshot::Scope;
use crate::orchestrator::context::ContextViewManifest;

#[derive(Default)]
struct Probe {
    requests: std::sync::Mutex<Vec<(String, Vec<String>)>>,
    snapshot: std::sync::OnceLock<String>,
    arrived: tokio::sync::Notify,
}

#[async_trait::async_trait]
impl Client for Probe {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        tools: Vec<ToolDefinition>,
    ) -> Result<Response, RuntimeError> {
        let body = serde_json::to_string(&messages)?;
        let names = tools.iter().map(|t| t.name.clone()).collect::<Vec<_>>();
        let mut requests = self.requests.lock().unwrap();
        let parent = requests.is_empty();
        requests.push((body.clone(), names.clone()));
        self.arrived.notify_one();
        if parent {
            assert!(names.iter().any(|n| n == "delegate"), "{names:?}");
            let mut calls = Vec::new();
            for (index, (e, f)) in [(true, true), (true, false), (false, true), (false, false)]
                .into_iter()
                .enumerate()
            {
                let input = json!({"snapshot_id":self.snapshot.get().unwrap(),
                    "mind":{"base":"only","include":if f{vec!["f"]}else{vec![]}},
                    "inbox":{"base":"only","include":if e{vec!["experience"]}else{vec![]}}});
                calls.push(ToolCallRepr{id:format!("trial_{index}"),r#type:"function".into(),func_name:"delegate".into(),
                    arguments:json!({"task":"identical-K-matter","success_when":"HIDDEN-SCORING-KEY","mode":"detached",
                        "execution":{"profile":"sealed"},"initial_context":input}).to_string()});
            }
            return Ok(Response {
                content: String::new(),
                tool_calls: calls,
            });
        }
        Ok(text_response("done"))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cognitive_fork_actual_first_requests_show_exactly_abcd() -> Result<(), RuntimeError> {
    let database = TempSqliteDb::new()?;
    let probe = Arc::new(Probe::default());
    let mut config = AppConfig::default();
    config.orchestrator.session_posture.enabled = false;
    config.orchestrator.max_active_delegations_per_agent = 8;
    config.permissions.mode = PermissionMode::Custom;
    config.permissions.reviewer = ReviewerKind::Deny;
    let runtime = MorphzRuntime::builder(config, probe.clone())
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: false,
        })
        .build()
        .await?;
    runtime.start().await?;
    let ctx = runtime.identity().context_id.clone();
    let session = runtime
        .ensure_session(NewSession {
            id: "parent-trial".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: ctx.clone(),
            parent_session_id: None,
            title: "Hidden trial group".into(),
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await?;

    runtime.bind_default_principal(session.id()).await?;
    let scope = Scope {
        context_id: ctx.clone(),
        session_id: session.id().into(),
        principal_id: runtime.identity().principal_id.clone(),
    };
    let db = &runtime.inner.store;
    db.append(crate::event::Event::new(
        "experience".into(),
        "Test".into(),
        crate::event::TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({"session_id":session.id(),"context_id":ctx,"text":"E-PINNED-OBSERVATION"})
            .as_object()
            .unwrap()
            .clone(),
    ))
    .await?;
    let engine = &runtime.inner.context_engine;
    engine
        .apply_context_transaction(
            &ctx,
            session.id(),
            "(context-tx (base-version 0) (derive f (from experience) (fact F-PINNED-COGNITION)))",
        )
        .await?;
    let view = ContextViewManifest::context_wide(
        &ctx,
        1,
        db.event_tail_checkpoint().await?.sequence,
        [],
        [],
    );
    let snap = engine
        .capture_cognitive_snapshot(&scope, &view, "abcd")
        .await?;
    probe.snapshot.set(snap.snapshot_id.clone()).unwrap();
    session
        .send("PARENT-PRIVATE-TRIAL", "Test", Some("experiment".into()))
        .await?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(25), async {
        loop {
            let notified = probe.arrived.notified();
            if probe
                .requests
                .lock()
                .unwrap()
                .iter()
                .filter(|(body, names)| {
                    body.contains("identical-K-matter") && !names.iter().any(|t| t == "delegate")
                })
                .count()
                >= 4
            {
                break;
            }
            notified.await;
        }
    })
    .await;
    if result.is_err() {
        let history = runtime
            .query_events(crate::memory::QueryFilter {
                latest_k: Some(48),
                ..Default::default()
            })
            .await?;
        for e in history {
            eprintln!(
                "{} {} {:?}",
                e.topic,
                e.actor,
                e.payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(|v| v.chars().take(240).collect::<String>())
            );
        }
        panic!(
            "Expected four child requests, captured {} requests",
            probe.requests.lock().unwrap().len()
        );
    }
    let mut counts = std::collections::BTreeMap::new();
    for (body, names) in probe.requests.lock().unwrap().iter() {
        if names.iter().any(|t| t == "delegate") || !body.contains("identical-K-matter") {
            continue;
        }
        for secret in [
            "PARENT-PRIVATE-TRIAL",
            "HIDDEN-SCORING-KEY",
            "parent-trial",
            &snap.snapshot_id,
        ] {
            assert!(!body.contains(secret), "leaked {secret}");
        }
        assert!(
            names
                .iter()
                .all(|n| matches!(n.as_str(), "context_tx" | "recall" | "no_reply")),
            "{names:?}"
        );
        *counts
            .entry((
                body.contains("E-PINNED-OBSERVATION"),
                body.contains("F-PINNED-COGNITION"),
            ))
            .or_insert(0) += 1;
    }
    assert_eq!(counts.len(), 4, "{counts:?}");
    Ok(())
}
