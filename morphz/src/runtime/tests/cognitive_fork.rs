//! Exercise the public Agent tool path using a real Runtime and a local
//! recording Client, without network models or real user history.
use super::*;

use crate::memory::cognitive_snapshot::Scope;
use crate::orchestrator::context::ContextViewManifest;

#[derive(Default)]
struct Probe {
    requests: std::sync::Mutex<Vec<(String, Vec<String>)>>,
    snapshot: std::sync::OnceLock<String>,
    project: std::sync::OnceLock<String>,
    edit: std::sync::atomic::AtomicUsize,
    arrived: tokio::sync::Notify,
    at_first: tokio::sync::Notify,
    resume: tokio::sync::Notify,
    paused: std::sync::atomic::AtomicBool,
    multi: bool,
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
        let parent = {
            let mut requests = self.requests.lock().unwrap();
            let parent = requests.is_empty();
            requests.push((body.clone(), names.clone()));
            parent
        };
        self.arrived.notify_one();
        if parent {
            assert!(names.iter().any(|n| n == "delegate"), "{names:?}");
            assert!(!names.iter().any(|n| n == "fork_workspace"));
            let mut calls = Vec::new();
            for (index, (e, f)) in [(true, true), (true, false), (false, true), (false, false)]
                .into_iter()
                .enumerate()
            {
                let mut input = json!({"snapshot_id":self.snapshot.get().unwrap(),
                    "mind":{"base":"only","include":if f{vec!["f"]}else{vec![]}},
                    "inbox":{"base":"only","include":if e{vec!["experience"]}else{vec![]}}});
                let execution = match self.project.get() {
                    Some(id) => {
                        input["mind"] = json!({"base":"only","include":[]});
                        input["inbox"] = json!({"base":"only","include":[]});
                        input["patch"] = json!([
                            {"op":"add_frame","id":"p1","body":"(fact handmade-one)"},
                            {"op":"add_frame","id":"p2","body":"(fact handmade-two)"},
                            {"op":"relate","from":"p1","type":"supports","to":"p2"},
                            {"op":"append_observation","text":"project-input-constructed"}
                        ]);
                        json!({"profile":"independent","workspace_ref":id})
                    }
                    None => json!({"profile":"sealed"}),
                };
                calls.push(ToolCallRepr{id:format!("trial_{index}"),r#type:"function".into(),func_name:"delegate".into(),
                    arguments:json!({"task":"identical-K-matter","success_when":"HIDDEN-SCORING-KEY","mode":"detached",
                        "execution":execution,"initial_context":input}).to_string()});
                if self.project.get().is_some() {
                    break;
                }
            }
            return Ok(Response {
                content: String::new(),
                tool_calls: calls,
            });
        }
        if self.project.get().is_some() && !names.iter().any(|n| n == "delegate") {
            assert!(names.iter().any(|n| n == "fork_workspace"), "{names:?}");
            let i = self.edit.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let op = match i {
                0 => json!({"op":"read","path":"main.yao"}),
                1 => {
                    json!({"op":"write","path":"main.yao","expected_revision":0,"text":"(eval (add input 7))"})
                }
                2 => json!({"op":"compile"}),
                3 => json!({"op":"test"}),
                4 => json!({"op":"patch"}),
                _ => return Ok(text_response("done")),
            };
            return Ok(Response {
                content: String::new(),
                tool_calls: vec![ToolCallRepr {
                    id: format!("private-{i}"),
                    r#type: "function".into(),
                    func_name: "fork_workspace".into(),
                    arguments: op.to_string(),
                }],
            });
        }
        if self.multi
            && names.iter().any(|n| n == "context_tx")
            && !names.iter().any(|n| n == "delegate")
            && body.contains("E-PINNED-OBSERVATION")
            && body.contains("F-PINNED-COGNITION")
            && !self.paused.swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            self.at_first.notify_one();
            self.resume.notified().await;
            return Ok(Response{content:String::new(),tool_calls:vec![ToolCallRepr{
                id:"own-write".into(),r#type:"function".into(),func_name:"context_tx".into(),
                arguments:json!({"transaction":"(context-tx (base-version 0) (revise f (fact CHILD-A-ONLY)))"}).to_string()
            }]});
        }
        Ok(text_response("done"))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cognitive_fork_actual_first_requests_show_exactly_abcd() -> Result<(), RuntimeError> {
    run_branches(false, false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cognitive_fork_second_request_is_branch_local() -> Result<(), RuntimeError> {
    run_branches(true, false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn independent_node_via_delegate_and_model_tools() -> Result<(), RuntimeError> {
    run_branches(false, true).await
}

async fn run_branches(multi: bool, independent: bool) -> Result<(), RuntimeError> {
    let database = TempSqliteDb::new()?;
    let probe = Arc::new(Probe {
        multi,
        ..Default::default()
    });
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
    if independent {
        let handle = runtime
            .pin_yao_project(
                session.id(),
                &crate::memory::fork_workspace::YaoProject {
                    revision: "pinned-base".into(),
                    dependency_lock: "offline".into(),
                    source: "(eval (add input 3))".into(),
                    tests: vec![(1, 8), (2, 9)],
                },
            )
            .await?;
        probe.project.set(handle).unwrap();
    }
    session
        .send("PARENT-PRIVATE-TRIAL", "Test", Some("experiment".into()))
        .await?;
    if multi {
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            probe.at_first.notified(),
        )
        .await?;
        let subjects = runtime.list_delegations().await?;
        let child = &subjects[0];
        let id = &child.child_session_id;
        let cid = &child.child_context_id;
        assert!(runtime
            .session(id.clone())
            .send("OUTSIDE-INJECTION", "Test", None)
            .await
            .is_err());
        assert!(runtime
            .publish(crate::event::Event::new(
                "forged".into(),
                "Test".into(),
                crate::event::TYPE_USER_MESSAGE.into(),
                "chat/user_message".into(),
                json!({"context_id":cid,"session_id":id,"text":"OUTSIDE-INJECTION"})
                    .as_object()
                    .unwrap()
                    .clone()
            ))
            .await
            .is_err());
        assert!(runtime
            .update_session(
                id,
                crate::memory::SessionUpdate {
                    model_alias: Some(Some("other".into())),
                    ..Default::default()
                }
            )
            .await
            .is_err());
        assert!(runtime
            .apply_context_transaction(
                cid,
                id,
                "(context-tx (base-version 0) (create outside (fact injection)))"
            )
            .await
            .is_err());
        assert!(engine.find_event(cid, "forged").await?.is_none());
        db.append(crate::event::Event::new(
            "author".into(),
            "Test".into(),
            crate::event::TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            json!({"session_id":session.id(),"context_id":ctx,"text":"PARENT-LATE-OBS"})
                .as_object()
                .unwrap()
                .clone(),
        ))
        .await?;
        engine
            .apply_context_transaction(
                &ctx,
                session.id(),
                "(context-tx (base-version 1) (revise f (fact PARENT-CORRECTION)))",
            )
            .await?;
        probe.resume.notify_one();
    }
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
                >= if independent {
                    6
                } else if multi {
                    5
                } else {
                    4
                }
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
    if independent {
        let calls = probe.requests.lock().unwrap();
        let bodies = calls
            .iter()
            .filter(|(_, names)| names.iter().any(|n| n == "fork_workspace"))
            .map(|(body, _)| body.as_str())
            .collect::<Vec<_>>();
        assert_eq!(bodies.len(), 6);
        for marker in [
            "handmade-one",
            "handmade-two",
            "supports",
            "project-input-constructed",
            "parent-constructed",
        ] {
            assert!(bodies[0].contains(marker), "missing {marker}");
        }
        for secret in [
            "E-PINNED-OBSERVATION",
            "F-PINNED-COGNITION",
            "HIDDEN-SCORING-KEY",
            "add_frame",
            "append_observation",
        ] {
            assert!(!bodies[0].contains(secret), "leaked {secret}");
        }
        for (i, marker) in [
            (1, "add input 3"),
            (2, "revision"),
            (3, "compiled"),
            (4, "failed"),
            (5, "replace_with"),
        ] {
            assert!(
                bodies[i].contains(marker),
                "missing {marker} at {i}: {:?}",
                bodies[i]
                    .chars()
                    .rev()
                    .take(750)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect::<String>()
            );
        }
        return Ok(());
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
            "PARENT-CORRECTION",
            "PARENT-LATE-OBS",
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
        if multi && body.contains("CHILD-A-ONLY") {
            continue;
        }
        *counts
            .entry((
                body.contains("E-PINNED-OBSERVATION"),
                body.contains("F-PINNED-COGNITION"),
            ))
            .or_insert(0) += 1;
    }
    assert_eq!(counts.len(), 4, "{counts:?}");
    if multi {
        let children = runtime.list_delegations().await?;
        assert_eq!(children.len(), 4);
        let mut local = 0;
        for child in children {
            let id = &child.child_context_id;
            let f = engine.find_frame(id, "f").await?;
            local += usize::from(f.as_ref().is_some_and(|f| f.body == "(fact CHILD-A-ONLY)"));
            assert!(engine.find_event(id, "author").await?.is_none());
            assert!(db
                .search_recall_documents(id, "correction", 5)
                .await?
                .is_empty());
        }
        assert_eq!(local, 1);
        assert_eq!(
            engine.find_frame(&ctx, "f").await?.unwrap().body,
            "(fact PARENT-CORRECTION)"
        );
    }
    Ok(())
}
