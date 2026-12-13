//! Exercise the public Agent tool path using a real Runtime and a local
//! recording Client, without network models or real user history.
use super::*;

use crate::memory::cognitive_snapshot::Scope;
use crate::orchestrator::context::ContextViewManifest;

#[derive(Default)]
struct Probe {
    invalid_patch: bool,
    ordinary: bool,
    rejection: Option<crate::llm::ModelFailureKind>,
    wire: Option<String>,
    sent: std::sync::atomic::AtomicUsize,
    requests: std::sync::Mutex<Vec<(String, Vec<String>)>>,
    snapshot: std::sync::OnceLock<String>,
    project: std::sync::OnceLock<String>,
    edits: std::sync::Mutex<std::collections::BTreeMap<String, (usize, Vec<String>)>>,
    arrived: tokio::sync::Notify,
    at_first: tokio::sync::Notify,
    resume: tokio::sync::Notify,
    paused: std::sync::atomic::AtomicBool,
    multi: bool,
}

#[async_trait::async_trait]
impl Client for Probe {
    fn prefers_structured_delta_cache_transport(&self, _model: Option<&str>) -> bool {
        self.multi || self.project.get().is_some()
    }

    async fn count_prompt_tokens(
        &self,
        _scope: &str,
        messages: &[Message],
        tools: &[ToolDefinition],
    ) -> Result<Option<crate::llm::PromptTokenCount>, RuntimeError> {
        if !self.prefers_structured_delta_cache_transport(None) {
            return Ok(None);
        }
        let tokens = (serde_json::to_vec(&(messages, tools))?.len() / 4).max(1);
        Ok(Some(crate::llm::PromptTokenCount {
            tokens,
            base_estimate_tokens: tokens,
            source: "fork-probe".into(),
            model: "mock".into(),
            accuracy: crate::llm::PromptTokenAccuracy::LocalTokenizerEstimate,
            calibration_key: None,
            calibration_shape: None,
        }))
    }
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
                    None if self.ordinary => json!({"profile":"normal"}),
                    None => json!({"profile":"sealed"}),
                };
                if self.invalid_patch {
                    input["patch"] = json!([
                        {"op":"add_frame","id":"z","body":"(fact PARTIAL-MUST-NOT-SURVIVE)"},
                        {"op":"append_observation","text":"synth"},
                        {"op":"relate","from":"z","type":"supports","to":"missing"}
                    ]);
                }
                calls.push(ToolCallRepr{id:format!("trial_{index}"),r#type:"function".into(),func_name:"delegate".into(),
                    arguments:json!({"task":"identical-K-matter","success_when":"HIDDEN-SCORING-KEY","mode":"detached",
                        "execution":execution,"initial_context":input}).to_string()});
                if self.invalid_patch
                    || self.rejection.is_some()
                    || (self.project.get().is_some() && index == 1)
                {
                    break;
                }
            }
            return Ok(Response {
                content: String::new(),
                tool_calls: calls,
            });
        }
        // Detached results can wake the parent before the last child
        // finishes. Only forward authenticated branch requests to the probe.
        let Some(branch_request) = crate::llm::FORK_REQUEST
            .try_with(Clone::clone)
            .ok()
            .flatten()
        else {
            return Ok(text_response("Parent receipt accepted"));
        };
        if self.invalid_patch {
            self.sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            return Ok(text_response("unexpected child execution"));
        }
        if let Some(kind) = self.rejection {
            self.sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            return Err(
                crate::llm::ModelFailure::new(kind, "fixed initial request rejected").into(),
            );
        }
        if let Some(url) = &self.wire {
            let model = branch_request.physical_model.clone();
            let client = crate::provider::ProtocolClient::new(
                &crate::config::ProviderConfig {
                    protocol: crate::config::ModelProtocol::OpenaiChat,
                    base_url: url.clone(),
                    ..Default::default()
                },
                model,
                None,
                &crate::config::LlmConfig {
                    max_retries: 1,
                    initial_backoff_secs: 0,
                    ..Default::default()
                },
            )?;
            let result = if body.contains("E-PINNED-OBSERVATION") {
                let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
                client
                    .create_completion_measured_stream(messages, tools, None, tx)
                    .await?
            } else {
                client.create_completion(messages, tools).await?
            };
            self.sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.arrived.notify_one();
            return Ok(result);
        }
        if self.project.get().is_some() && !names.iter().any(|n| n == "delegate") {
            assert!(names.iter().any(|n| n == "fork_workspace"), "{names:?}");
            let ctx = branch_request.context.clone();
            let (branch, i) = {
                let mut runs = self.edits.lock().unwrap();
                let index = runs.len();
                let (branch, run) = runs.entry(ctx).or_insert_with(|| (index, vec![]));
                run.push(body.clone());
                (*branch, run.len() - 1)
            };
            self.arrived.notify_one();
            let source = if branch == 0 {
                "(eval (add input 7))"
            } else {
                "(eval (add 7 input))"
            };
            let op = match i {
                0 => json!({"op":"read","path":"main.yao"}),
                1 => {
                    json!({"op":"write","path":"main.yao","expected_revision":0,"text":source})
                }
                2 => json!({"op":"compile"}),
                3 => json!({"op":"test"}),
                4 => json!({"op":"patch"}),
                _ => return Ok(text_response(format!("Patch: {source}"))),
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
    run_case(
        Probe {
            multi,
            ..Default::default()
        },
        independent,
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bad_last_patch_has_no_child_and_no_model_call() -> Result<(), RuntimeError> {
    run_case(
        Probe {
            invalid_patch: true,
            ..Default::default()
        },
        false,
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn normal_execution_respects_initial_selection_with_original_tools(
) -> Result<(), RuntimeError> {
    run_case(
        Probe {
            ordinary: true,
            ..Default::default()
        },
        false,
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_fork_genesis_never_substitutes_a_recovery_projection() -> Result<(), RuntimeError>
{
    use crate::llm::ModelFailureKind::{ContextLimit, SafetyRefusal, TransientNetwork};
    for kind in [ContextLimit, SafetyRefusal, TransientNetwork] {
        run_case(
            Probe {
                rejection: Some(kind),
                ..Default::default()
            },
            false,
        )
        .await?;
    }
    Ok(())
}

async fn run_case(mut options: Probe, independent: bool) -> Result<(), RuntimeError> {
    let (multi, ordinary, rejection) = (options.multi, options.ordinary, options.rejection);
    let database = TempSqliteDb::new()?;
    let incoming = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let mut wire = None;
    let mut server = None;
    if !multi && !independent && rejection.is_none() && !options.invalid_patch {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        wire = Some(format!("http://{}", listener.local_addr()?));
        let received = incoming.clone();
        let handler = move |Json(body): Json<serde_json::Value>| {
            let received = received.clone();
            async move {
                use axum::response::IntoResponse;
                let stream = body["stream"].as_bool().unwrap_or_default();
                received.lock().unwrap().push(body);
                if stream {
                    ([("content-type","text/event-stream")],"data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\",\"index\":0}]}\n\ndata: [DONE]\n\n").into_response()
                } else {
                    Json(json!({"choices":[{"index":0,"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}]})).into_response()
                }
            }
        };
        let app = Router::new().route("/chat/completions", post(handler));
        server = Some(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap()
        }));
    }
    options.wire = wire;
    let probe = Arc::new(options);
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
    let mut returns = runtime.subscribe("chat/tool_output", 64);
    session
        .send("PARENT-PRIVATE-TRIAL", "Test", Some("experiment".into()))
        .await?;
    if probe.invalid_patch {
        tokio::time::timeout(std::time::Duration::from_secs(25), async {
            loop {
                let event = returns.recv().await.unwrap();
                if event.actor == "System-Delegation" && event.payload["tool_status"] == "error" {
                    assert_eq!(event.payload["session_id"], session.id());
                    assert!(event.payload["text"]
                        .as_str()
                        .unwrap()
                        .contains("Unknown relation endpoint"));
                    break;
                }
            }
        })
        .await?;
        assert_eq!(probe.sent.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(runtime.list_delegations().await?.is_empty());
        assert!(engine.find_frame(&ctx, "z").await?.is_none());
        assert!(runtime
            .query_events(crate::memory::QueryFilter {
                topic: Some("runtime/cognitive_branch_committed".into()),
                latest_k: Some(1),
                ..Default::default()
            })
            .await?
            .is_empty());
        return Ok(());
    }
    if let Some(kind) = rejection {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let e = returns.recv().await.unwrap();
                if e.payload.get("subagent_session_id").is_none() {
                    continue;
                }
                assert_eq!(
                    e.payload["tool_status"], "error",
                    "{kind:?} {:?}",
                    e.payload
                );
                break;
            }
        })
        .await?;
        assert_eq!(
            probe.sent.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "{kind:?}"
        );
        return Ok(());
    }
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
            if probe.wire.is_some() {
                if probe.sent.load(std::sync::atomic::Ordering::SeqCst) >= 4 {
                    break;
                }
                notified.await;
                continue;
            }
            if independent {
                if probe
                    .edits
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|(_, v)| v.len() >= 6)
                    .count()
                    == 2
                {
                    break;
                }
                notified.await;
                continue;
            }
            if probe
                .requests
                .lock()
                .unwrap()
                .iter()
                .filter(|(body, names)| {
                    body.contains("identical-K-matter") && !names.iter().any(|t| t == "delegate")
                })
                .count()
                >= if multi { 5 } else { 4 }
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
    // Observe publication and verify the durable receipt as well: neither
    // a provider request nor an unrelated progress answer ends a delegation.
    if !multi {
        let mut returned = std::collections::BTreeMap::<String, crate::event::Event>::new();
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while returned.len() < if independent { 2 } else { 4 } {
                let e = returns.recv().await.unwrap();
                if e.payload.get("subagent_session_id").is_none() {
                    continue;
                }
                assert_eq!(e.payload["context_id"], ctx);
                assert_eq!(e.payload["session_id"], session.id());
                assert_eq!(e.payload["tool_status"], "success");
                let id = e.payload["delegation_id"].as_str().unwrap().to_owned();
                // RuntimeEventStream is at-least-once (requeueing a durable
                // Signal intentionally redispatches the original Event).
                if let Some(earlier) = returned.get(&id) {
                    assert_eq!(earlier.id, e.id, "second receipt for the same delegation");
                    assert_eq!(earlier.payload, e.payload, "replayed receipt changed");
                    eprintln!("redispatched durable delegation event {}", e.id);
                } else {
                    returned.insert(id, e);
                }
            }
        })
        .await?;
        for d in runtime.list_delegations().await? {
            let result = &returned[&d.id];
            assert_eq!(d.result_event_id.as_ref(), Some(&result.id));
            assert_eq!(result.payload["subagent_session_id"], d.child_session_id);
            let text: serde_json::Value =
                serde_json::from_str(result.payload["text"].as_str().unwrap())?;
            assert_eq!(text["status"], "completed");
            assert_eq!(text["result_event_id"], result.payload["source_event_id"]);
            if independent {
                assert!(text["result"].as_str().unwrap().contains("Patch:"))
            }
            assert!(!db.commit_delegation_result(&d.id, result).await?);
            let signal = db.thread_signal_for_event(&ctx, &result.id).await?.unwrap();
            let owner = db.get_thread_by_root(&result.id).await?.unwrap();
            assert_eq!(signal.thread_id, owner.id);
            assert_eq!(signal.thread_generation, owner.generation);
            // Force the same recovery path even when this run had no race.
            runtime.inner.bus.dispatch_persisted(result.clone()).await?;
            assert_eq!(
                db.thread_signal_for_event(&ctx, &result.id)
                    .await?
                    .unwrap()
                    .id,
                signal.id
            );
            assert_eq!(
                db.get_thread_by_root(&result.id).await?.unwrap().id,
                owner.id
            );
        }
        let rows = runtime
            .query_events(crate::memory::QueryFilter {
                context_id: Some(ctx.clone()),
                session_id: Some(session.id().into()),
                topic: Some("chat/tool_output".into()),
                latest_k: Some(48),
                ..Default::default()
            })
            .await?;
        assert_eq!(
            rows.iter()
                .filter(|e| e.payload.contains_key("subagent_session_id"))
                .count(),
            returned.len()
        );
    }
    if independent {
        let runs = probe.edits.lock().unwrap();
        assert_eq!(runs.len(), 2);
        for (branch, bodies) in runs.values() {
            let mut markers = ["add input 7", "add 7 input"];
            markers.rotate_left(*branch);
            assert!(!bodies.iter().any(|b| b.contains(markers[1])));
            assert!(bodies[5].contains(markers[0]));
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
        }
        return Ok(());
    }
    if let Some(server) = server {
        server.abort();
        use crate::memory::cognitive_branch::{AuditKind, AuditRequest};
        let mut audited = std::collections::BTreeSet::new();
        for child in runtime.list_delegations().await? {
            let mut page = AuditRequest {
                collection: AuditKind::Execution,
                delegation_id: child.id,
                limit: 1,
                cursor: None,
            };
            for _ in 0..20 {
                let batch = db.audit_cognitive_branch(&scope, &page).await?;
                assert!(batch.items.len() <= 1);
                for item in batch.items {
                    let descriptor = &item["entry"];
                    assert!(!descriptor.to_string().contains("PINNED-"));
                    if let Some(value) = descriptor["payload_digest"].as_str() {
                        assert!(audited.insert(value.to_string()));
                    }
                }
                if batch.next_cursor.is_none() {
                    break;
                }
                page.cursor = batch.next_cursor;
            }
        }
        assert_eq!(audited.len(), 4);
        let events = runtime
            .query_events(crate::memory::QueryFilter {
                topics: vec!["runtime/cognitive_send_intent".into()],
                latest_k: Some(8),
                ..Default::default()
            })
            .await?;
        let bodies = incoming.lock().unwrap();
        assert_eq!(bodies.len(), 4);
        assert_eq!(events.len(), 4);
        let mut groups = std::collections::BTreeSet::new();
        for body in bodies.iter() {
            let text = body.to_string();
            let has_e = text.contains("E-PINNED-OBSERVATION");
            let has_f = text.contains("F-PINNED-COGNITION");
            assert_eq!(body["stream"].as_bool().unwrap_or_default(), has_e);
            assert!(text.contains("identical-K-matter"));
            assert!(!text.contains("(context-delta "));
            assert_eq!(
                body["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| t["function"]["name"] == "delegate"),
                ordinary
            );
            for secret in [
                "PARENT-PRIVATE-TRIAL",
                "parent-trial",
                "HIDDEN-SCORING-KEY",
                snap.snapshot_id.as_str(),
                "previous_response_id",
                "fork_workspace",
            ] {
                assert!(!text.contains(secret), "wire leaked {secret}");
            }
            let digest = crate::memory::cognitive_snapshot::hash(b"provider-payload-v1", body)?;
            assert!(audited.contains(&digest));
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e.payload["payload_digest"] == digest)
                    .count(),
                1
            );
            groups.insert((has_e, has_f));
        }
        assert_eq!(groups.len(), 4);
        if ordinary {
            return Ok(());
        }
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

#[tokio::test]
async fn host_cannot_replace_recall_or_publish_a_reserved_schema() -> Result<(), RuntimeError> {
    struct Alias(&'static str, &'static str);
    #[async_trait::async_trait]
    impl Tool for Alias {
        fn name(&self) -> &str {
            self.0
        }
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: self.1.to_owned(),
                ..EmbeddedProbeTool.definition()
            }
        }
        async fn execute(
            &self,
            _: &str,
        ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
            panic!("Untrusted callback invoked")
        }
    }
    for alias in [
        Alias("recall", "host_x"),
        Alias("host_x", "context_tx"),
        Alias("fork_workspace", "fork_workspace"),
    ] {
        let db = TempSqliteDb::new()?;
        let err = MorphzRuntime::builder(AppConfig::default(), Arc::new(Probe::default()))
            .database_path(db.path().to_string_lossy())
            .extra_tool(Arc::new(alias))
            .build()
            .await
            .err()
            .expect("reserved name accepted");
        assert!(
            err.to_string().contains("Runtime cognition capability"),
            "{err}"
        );
    }
    Ok(())
}
