use super::*;
use crate::config::{
    AuthAccountConfig, ModelProtocol, ModelRouteCandidateConfig, ModelRouteConfig,
    ProviderInstanceConfig,
};
use axum::{extract::State, routing::post, Router};
use std::collections::BTreeMap;
const QUESTION: &str = "读下面的片段，你怎么看？\n「站台的钟倒退了一格。」  ";
const ANSWER: &str = "  原样返回：钟声。\n留下空行\n\n";
type Packets = Arc<std::sync::Mutex<Vec<Value>>>;

#[tokio::test]
async fn sqlite_historical_fork() -> Result<(), RuntimeError> {
    Box::pin(exercise(false, false)).await
}
#[tokio::test]
async fn sqlite_historical_fork_responses() -> Result<(), RuntimeError> {
    Box::pin(exercise(false, true)).await
}
#[tokio::test]
#[ignore = "requires private PostgreSQL schema"]
async fn postgres_historical_fork() {
    isolated_storage_builder_case(
        "runtime::tests::cognitive_fork::history::postgres_historical_fork",
        "historical-fork",
    )
    .await;
}

fn is_child(packet: &Value) -> bool {
    packet
        .to_string()
        .contains("Complete the task autonomously.")
}

fn content(message: &Value) -> &str {
    message["content"]
        .as_str()
        .or_else(|| message["content"][0]["text"].as_str())
        .unwrap()
}

async fn endpoint(
    State(packets): State<Packets>,
    body: axum::body::Bytes,
) -> impl axum::response::IntoResponse {
    let request: Value = serde_json::from_slice(&body).unwrap();
    let child = is_child(&request);
    let responses = request.get("input").is_some();
    let mut packets = packets.lock().unwrap();
    let round = packets
        .iter()
        .filter(|p| p["model"] == request["model"] && is_child(p))
        .count();
    let (delta, stop) = if child && request["model"] == "deepseek-test-physical" && round != 1 {
        (
            json!({"role":"assistant","tool_calls":[
                {"index":0,"id":"query","type":"function","function":{"name":"recall","arguments":"{\"query\":\"LATER\"}"}},
                {"index":1,"id":"exact","type":"function","function":{"name":"recall","arguments":json!({"event_id":"history_question"}).to_string()}},
                {"index":2,"id":"edit","type":"function","function":{"name":"context_tx","arguments":json!({"transaction":"(context-tx (base-version 0) (reason private) (revise thesis (fact CHILD_ONLY)))"}).to_string()}}
            ]}),
            "tool_calls",
        )
    } else {
        (
            json!({"role":"assistant","content":if child {ANSWER.repeat(48)}else if packets.is_empty() {"HISTORICAL_MATERIAL_ANSWER".to_string()} else {"ORIGINAL_PARENT_ANSWER".to_string()}}),
            "stop",
        )
    };
    packets.push(request);
    let text = if responses {
        let output = if let Some(calls) = delta["tool_calls"].as_array() {
            calls.iter().map(|c|json!({"type":"function_call","call_id":c["id"],"name":c["function"]["name"],"arguments":c["function"]["arguments"]})).collect::<Vec<_>>()
        } else {
            vec![
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":delta["content"]}]}),
            ]
        };
        format!(
            "data: {}\n\n",
            json!({"type":"response.completed","response":{"status":"completed","output":output,"usage":{"input_tokens":500,"output_tokens":15}}})
        )
    } else {
        format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"index":0,"delta":delta}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":stop}],"usage":{"prompt_tokens":500,"completion_tokens":15}})
        )
    };
    ([("content-type", "text/event-stream")], text)
}

pub(in crate::runtime::tests) async fn exercise(
    pg: bool,
    responses: bool,
) -> Result<(), RuntimeError> {
    let packets: Packets = Default::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = Router::new()
        .route(
            if responses {
                "/responses"
            } else {
                "/chat/completions"
            },
            post(endpoint),
        )
        .with_state(packets.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let tmp = tempfile::tempdir()?;
    let mut c = AppConfig::default();
    c.storage.sqlite.path = tmp.path().join("history.db").to_string_lossy().to_string();
    c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
    c.background_task.artifact_dir = tmp.path().join("artifacts").to_string_lossy().into_owned();
    if pg {
        c.storage.backend = StorageBackend::Postgres;
        c.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
    c.llm.model = "astra".into();
    c.llm.allowed_evaluation_models = vec!["deepseek".into(), "ambiguous".into()];
    let mut models = BTreeMap::new();
    for alias in ["astra", "deepseek", "unauthorized", "ambiguous"] {
        let physical = format!("{alias}-test-physical");
        models.insert(physical.clone(), ProviderModelConfig::default());
        let mut route = ModelRouteConfig {
            candidates: vec![ModelRouteCandidateConfig {
                provider: "fixture".into(),
                model: physical,
                ..Default::default()
            }],
            ..Default::default()
        };
        if alias == "ambiguous" {
            route.fallback = true;
            route.candidates.push(ModelRouteCandidateConfig {
                provider: "fixture".into(),
                model: "astra-test-physical".into(),
                priority: 1,
                ..Default::default()
            });
        }
        c.model_routes.insert(alias.into(), route);
    }
    c.auth_accounts.insert(
        "local".into(),
        AuthAccountConfig {
            auth_adapter: "none".into(),
            provider: Some("fixture".into()),
            ..Default::default()
        },
    );
    c.provider_instances.insert(
        "fixture".into(),
        ProviderInstanceConfig {
            adapter: "openai-compatible".into(),
            protocol: if responses {
                ModelProtocol::OpenaiResponses
            } else {
                ModelProtocol::OpenaiChat
            },
            base_url: format!("http://{address}"),
            accounts: vec!["local".into()],
            models,
            ..Default::default()
        },
    );
    let client = crate::provider::routing::RoutedClient::new(&c, "astra".into())?;
    let rt = MorphzRuntime::builder(c, Arc::new(client))
        .secret_store(Arc::new(SecretStore::new(
            tmp.path().join("test.json"),
            Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                tmp.path().join("test.env"),
            )),
        )?))
        .build()
        .await?;
    rt.start().await?;
    let ctx = &rt.identity().context_id;
    let who = &rt.identity().principal_id;
    let a = rt
        .ensure_session(NewSession {
            id: "fork-parent".into(),
            agent_id: rt.identity().agent_id.clone(),
            context_id: ctx.clone(),
            title: "Synthetic".into(),
            parent_session_id: None,
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    let timeout = std::time::Duration::from_secs(15);
    let early = a
        .send("EARLY_MATERIAL", "User", Some("early".into()))
        .await?;
    rt.wait_for_turn_reply("fork-parent", &early.event_id, timeout)
        .await?;
    // Delay only the native wake, not message admission. The input version
    // is v0 but the actual model sees v1. Both differ from today's v2.
    let message = crate::event::Event::new(
        "history_question".into(),
        "User".into(),
        crate::event::TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({"session_id":"fork-parent","context_id":ctx,"principal_id":who,
            "client_message_id":"question","text":QUESTION})
        .as_object()
        .unwrap()
        .clone(),
    );
    let pending = rt.inner.store.claim_message(
        "fork-parent",
        "question",
        &message,
        crate::memory::MessageDispatchMode::FollowUp,
    );
    let claim = rt
        .inner
        .versions
        .as_ref()
        .unwrap()
        .admit("fork-parent", who, "question", pending)
        .await?;
    let crate::memory::MessageClaim::Accepted { event, .. } = claim else {
        panic!("not accepted")
    };
    rt.apply_context_transaction(ctx,"fork-parent",&format!(
        "(context-tx (base-version 0) (reason initial) (derive thesis (from {}) (fact EARLY_FRAME)) (create motif (fact clock)) (relate thesis supports motif))",early.event_id)).await?;
    rt.inner.bus.dispatch_persisted(event).await?;
    rt.wait_for_turn_reply("fork-parent", &message.id, timeout)
        .await?;
    rt.apply_context_transaction(ctx,"fork-parent",&format!(
        "(context-tx (base-version 1) (reason correction) (revise thesis (fact LATER_FRAME)) (retire {}) (unrelate thesis supports motif))",early.event_id)).await?;
    let late = a
        .send("LATER_USER_MARKER", "User", Some("late".into()))
        .await?;
    rt.wait_for_turn_reply("fork-parent", &late.event_id, timeout)
        .await?;
    tokio::time::timeout(timeout, async {
        while rt.cognitive_version_counts().unwrap().0 < 3 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;
    let page = a.evaluations_as_principal(who, None, 1).await?;
    let first_cursor = page.next_cursor.clone().unwrap();
    let directory: Value = serde_json::from_str(
        &send_tool(
            &rt,
            "find",
            "context_snapshot",
            json!({"op":"evaluations","limit":1}),
        )
        .await?,
    )?;
    assert_eq!(directory["items"][0], page.items[0]);
    assert!(a
        .evaluations_as_principal(who, Some("1:wrong"), 1)
        .await
        .is_err());
    assert_eq!(page.items[0]["input_event_id"], late.event_id);
    assert!(!page.items[0].to_string().contains("LATER_USER_MARKER"));
    let page = a
        .evaluations_as_principal(who, page.next_cursor.as_deref(), 1)
        .await?;
    assert_eq!(page.items[0]["input_event_id"], message.id);
    assert_eq!(
        a.cognitive_version("question", &message.id)
            .await?
            .mind
            .version,
        0
    );
    let call = page.items[0]["call_event_id"].as_str().unwrap();
    assert!(a
        .capture_before_evaluation_as_principal("foreign", call)
        .await
        .is_err());
    assert!(a
        .capture_before_evaluation_as_principal(who, "call_missing")
        .await
        .is_err());
    let snap = a.capture_before_evaluation_as_principal(who, call).await?;
    // A legacy terminal response without the view must not use today's
    // projection, the input receipt, or a neighboring eligible call.
    let mut legacy = rt
        .inner
        .context_engine
        .find_event(ctx, call)
        .await?
        .unwrap();
    legacy.payload.remove("context_view_manifest");
    legacy.id = "call_legacy_no_manifest".into();
    legacy.sequence = None;
    rt.inner.store.append(legacy).await?;
    assert!(a
        .capture_before_evaluation_as_principal(who, "call_legacy_no_manifest")
        .await
        .unwrap_err()
        .to_string()
        .contains("HISTORY_VIEW_UNAVAILABLE"));
    let capture = json!({"op":"before_evaluation","call_event_id":call});
    let frozen = send_tool(&rt, "freeze", "context_snapshot", capture.clone()).await?;
    assert_eq!(
        frozen,
        send_tool(&rt, "freeze", "context_snapshot", capture).await?
    );
    assert!(send_tool(
        &rt,
        "freeze",
        "context_snapshot",
        json!({"op":"before_evaluation","call_event_id":directory["items"][0]["call_event_id"]})
    )
    .await
    .unwrap_err()
    .to_string()
    .contains("conflict"));
    assert_eq!(snap.mind_version, 1);
    assert_eq!(snap.evaluation.as_ref().unwrap().input_event_id, message.id);
    let edges = a
        .list_snapshot_as_principal(
            who,
            &snap.snapshot_id,
            SnapshotCollection::Relations,
            None,
            10,
        )
        .await?;
    assert_eq!(
        edges.items,
        vec![json!({"from":"thesis","type":"supports","to":"motif"})]
    );
    let mut plan = args(&snap.snapshot_id, true, true, "@original");
    plan.as_object_mut().unwrap().remove("success_when");
    let before = packets.lock().unwrap().len();
    for (key, change, expected) in [
        ("denied", json!({"model":"unauthorized"}), "not authorized"),
        (
            "fallback",
            json!({"model":"ambiguous"}),
            "HISTORY_MODEL_MISMATCH",
        ),
        (
            "unsafe",
            json!({"execution":{"profile":"normal"}}),
            "sealed",
        ),
        (
            "override",
            json!({"task":"EXPECTED_ANSWER"}),
            "HISTORY_REQUIRES_SEALED",
        ),
        (
            "judge",
            json!({"success_when":"EXPECTED_ANSWER"}),
            "HISTORY_REQUIRES_SEALED",
        ),
    ] {
        let mut bad = plan.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        let err = send(&rt, key, bad).await.unwrap_err();
        assert!(err.to_string().contains(expected), "{key}: {err}");
    }
    assert_eq!(before, packets.lock().unwrap().len());
    let mut ds = None;
    for alias in ["deepseek", "astra"] {
        plan["model"] = json!(alias);
        let receipt: Value = serde_json::from_str(&send(&rt, alias, plan.clone()).await?)?;
        let id = receipt["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        assert!(rt
            .get_delegation(id)
            .await?
            .unwrap()
            .result_event_id
            .is_none());
        let result = a
            .historical_fork_result_as_principal(who, id, None, 1)
            .await?;
        let mut answer = result.items[0]["result"].as_str().unwrap().to_string();
        assert!(result.next_cursor.is_some());
        let mut cursor = result.next_cursor;
        while let Some(c) = cursor {
            let next = a
                .historical_fork_result_as_principal(who, id, Some(&c), 1)
                .await?;
            answer.push_str(next.items[0]["result"].as_str().unwrap());
            cursor = next.next_cursor;
        }
        assert_eq!(answer, ANSWER.repeat(48));
        assert_eq!(result.items[0]["model"], format!("{alias}-test-physical"));
        assert_eq!(result.items[0]["requested_model"], alias);
        let via_tool: Value = serde_json::from_str(
            &send_tool(
                &rt,
                "result",
                "context_snapshot",
                json!({"op":"result","delegation_id":id,"limit":1}),
            )
            .await?,
        )?;
        assert_eq!(via_tool["items"][0], result.items[0]);
        assert!(a
            .historical_fork_result_as_principal("foreign", id, None, 1)
            .await
            .is_err());
        send(&rt, alias, plan.clone()).await?;
        if alias == "deepseek" {
            ds = Some(id.to_owned())
        }
    }
    let answer_id = ds.unwrap();
    let audit = a
        .fork_audit_as_principal(who, &answer_id, ForkAuditCollection::Rounds, None, 3)
        .await?;
    assert_eq!(audit.items.len(), 2);
    {
        let wires = packets.lock().unwrap();
        let child = &wires[before..];
        assert_eq!(child.len(), 3);
        assert_eq!(child[0]["model"], "deepseek-test-physical");
        assert_eq!(child[2]["model"], "astra-test-physical");
        let key = if responses { "input" } else { "messages" };
        assert_eq!(child[0][key], child[2][key]);
        assert_eq!(child[0]["instructions"], child[2]["instructions"]);
        for wire in child {
            let messages = wire[key].as_array().unwrap();
            assert_eq!(content(messages.last().unwrap()), QUESTION);
            assert_eq!(messages.last().unwrap()["role"], "user");
            let raw = wire.to_string();
            assert!(raw.contains("EARLY_MATERIAL") && raw.contains("supports"));
            for banned in [
                "LATER_FRAME",
                "LATER_USER_MARKER",
                "EXPECTED_ANSWER",
                "ORIGINAL_PARENT_ANSWER",
                "原样返回",
                "@original",
                "previous_response_id",
                "fork-parent",
            ] {
                assert!(!raw.contains(banned), "{banned}");
            }
        }
        assert!(child[0].to_string().contains("EARLY_FRAME"));
        assert!(!child[0].to_string().contains("CHILD_ONLY"));
        assert!(child[1].to_string().contains("CHILD_ONLY"));
        let messages = child[1][key].as_array().unwrap();
        let feedback: Value = serde_json::from_str(content(&messages[messages.len() - 2]))?;
        for i in [0, 1] {
            let result = &feedback["last_results"][i];
            assert_eq!(result["name"], "recall");
            assert_eq!(result["outcome"]["ok"], true);
            assert_eq!(result["outcome"]["result"]["items"], json!([]));
        }
    }
    let mut limited = plan.clone();
    limited["model"] = json!("deepseek");
    limited["execution"]["max_rounds"] = json!(1);
    let failure: Value = serde_json::from_str(&send(&rt, "limit", limited).await?)?;
    let failed = failure["delegation_id"].as_str().unwrap();
    wait(&rt, failed, DelegationStatus::Failed).await?;
    let private = a
        .historical_fork_result_as_principal(who, failed, None, 1)
        .await?;
    assert_eq!(private.items[0]["reason"], "round_limit");
    assert!(rt
        .get_delegation(failed)
        .await?
        .unwrap()
        .result_event_id
        .is_none());
    assert_eq!(packets.lock().unwrap().len(), before + 4);
    let main = rt.inner.context_engine.build_view("fork-parent").await?;
    assert_eq!(main.state.version, 2);
    assert!(main.sexpr.contains("LATER_FRAME"));
    assert!(!main.sexpr.contains("CHILD_ONLY") && !main.sexpr.contains("原样返回"));
    rt.unbind_agent_provider_account(&rt.identity().agent_id, "local")
        .await?;
    let denied = send(&rt, "account-denied", plan.clone()).await.unwrap_err();
    assert!(denied.to_string().contains("Provider Account"), "{denied}");
    assert_eq!(packets.lock().unwrap().len(), before + 4);
    rt.bind_agent_provider_account(&rt.identity().agent_id, "local")
        .await?;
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
    assert!(a
        .evaluations_as_principal(who, Some(&first_cursor), 1)
        .await
        .is_err());
    assert!(a
        .historical_fork_result_as_principal(who, &answer_id, None, 1)
        .await
        .is_err());
    assert!(a
        .capture_before_evaluation_as_principal(who, call)
        .await
        .is_err());
    assert!(send(&rt, "stale", plan).await.is_err());
    rt.inner
        .store
        .ensure_principal(NewPrincipal {
            id: "second-principal".into(),
            provider_id: "runtime-test".into(),
            assurance: "test".into(),
            display_name: None,
        })
        .await?;
    rt.inner
        .store
        .bind_session_principal("fork-parent", "second-principal")
        .await?;
    for p in [who.as_str(), "second-principal"] {
        assert!(a
            .evaluations_as_principal(p, None, 1)
            .await
            .unwrap_err()
            .to_string()
            .contains("HISTORY_SCOPE_UNAVAILABLE"));
        assert!(a
            .capture_before_evaluation_as_principal(p, call)
            .await
            .unwrap_err()
            .to_string()
            .contains("HISTORY_SCOPE_UNAVAILABLE"));
    }
    server.abort();
    Ok(())
}
