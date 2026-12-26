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
const NS: &str = "44444444-5555-4aaa-8bbb-666666666666";
const OWNER: &str = "morphz:owner:a35b7985cbd5472d";
const SERVICE: &str = "morphz:service:a35b7985cbd5472d";
const OLD_USER: &str = "mw-763ca47c6d382dab059ace32b7f796293798186133014fd4e4fd0a0812202e1b";
const OLD_SERVICE: &str = "mw-6259578c731a266b5363251466cc0cdc75dfcb917b52045abffbc9cfd86f13f0";

async fn gateway(rt: &MorphzRuntime, who: &str) -> Result<(), RuntimeError> {
    rt.bind_session_principal(
        "fork-parent",
        crate::identity::PrincipalAssertion {
            principal_id: who.into(),
            provider_id: "morphz-host".into(),
            assurance: "trusted-gateway".into(),
            display_name: None,
        },
    )
    .await?;
    Ok(())
}

async fn owner_tool(
    rt: &MorphzRuntime,
    call: &str,
    name: &str,
    args: Value,
) -> Result<Value, RuntimeError> {
    let tool = rt.inner.registry.get(name).unwrap();
    let raw = CURRENT_CONTEXT_ID
        .scope(
            rt.identity().context_id.clone(),
            CURRENT_SESSION_ID.scope(
                "fork-parent".into(),
                CURRENT_PRINCIPAL_ID.scope(
                    Some(OWNER.into()),
                    CURRENT_FORK_CALL.scope(call.to_owned(), tool.execute(&args.to_string())),
                ),
            ),
        )
        .await?;
    Ok(serde_json::from_str(&raw)?)
}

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

async fn wechat(
    rt: &MorphzRuntime,
    a: &SessionHandle,
    packets: &Packets,
    root: &std::path::Path,
) -> Result<(), RuntimeError> {
    let local = rt.get_execution_target("target-default").await?.unwrap();
    assert_eq!(local.owner_principal_id.as_deref(), Some(OWNER));
    assert!(local.provider_node_id.is_none());
    let mut forged =
        crate::execution_target::local_default_registration(None, vec![], "not-a-bootstrap".into());
    forged.owner_principal_id = Some(SERVICE.into());
    assert!(rt.register_execution_target(forged).await.is_err());
    assert_eq!(
        rt.get_execution_target("target-default")
            .await?
            .unwrap()
            .revision,
        local.revision
    );
    let sdk = crate::sdk::MorphzSdk::new(rt.clone());
    let policy = root.join("models.toml");
    assert!(rt.inner.client.model_is_agent_allowed("deepseek"));
    assert!(!rt.inner.client.model_is_agent_allowed("unauthorized"));
    sdk.put_evaluation_model_policy(&policy, "astra", vec!["ambiguous".into()])
        .await?;
    assert!(!rt.inner.client.model_is_agent_allowed("deepseek"));
    let saved = crate::config::parse_managed_catalog(&std::fs::read_to_string(&policy)?)?;
    assert!(saved.llm.excluded_evaluation_models.contains("deepseek"));
    sdk.put_evaluation_model_policy(
        &policy,
        "astra",
        vec!["deepseek".into(), "ambiguous".into()],
    )
    .await?;
    assert!(rt.inner.client.model_is_agent_allowed("deepseek"));
    for id in [OLD_USER, OLD_SERVICE, SERVICE, OWNER] {
        gateway(rt, id).await?;
    }
    // A retired tool observation still supplies provenance to Mind replay.
    // Neither the old host identity nor a large tool body should be copied
    // into the new input, or prevent its authorized owner from forking it.
    for (id, kind, topic) in [
        (
            "old_call",
            crate::event::TYPE_AGENT_CALL,
            "chat/assistant_call",
        ),
        (
            "old_result",
            crate::event::TYPE_TOOL_OUTPUT,
            "chat/tool_output",
        ),
    ] {
        let mut payload = json!({"session_id":"fork-parent","context_id":rt.identity().context_id,
            "principal_id":OLD_USER,"tool_name":"read","text":"RETIRED_PRIVATE".repeat(12000)});
        if id == "old_call" {
            payload["tool_calls"] = json!([{"id":"prior","name":"read","arguments":"{}"}]);
        }
        rt.inner
            .store
            .append(crate::event::Event::new(
                id.into(),
                "Agent-Morphz".into(),
                kind.into(),
                topic.into(),
                payload.as_object().unwrap().clone(),
            ))
            .await?;
    }
    rt.apply_context_transaction(&rt.identity().context_id, "fork-parent",
        "(context-tx (base-version 0) (reason initial) (derive thesis (from old_call old_result) (fact EARLY_FRAME)) (retire old_call old_result))").await?;
    let msg = crate::session_io::Request::parse(json!({
        "io_version":"1","client_message_id":"wechat",
        "message":{"format":{"id":"morphz.application.input","version":"17"},
            "content":{"encoding":"json","value":{"text":QUESTION,"input_id":"in-a","workspace_id":"desk",
                "author_actant_id":"human","channel_origin":{"channel":"wechat","account_id":"PRIVATE_ACCOUNT"}}}}
    }).to_string().as_bytes(), &Default::default())?;
    let input = a.send_io_as_principal(msg, OWNER).await?;
    rt.wait_for_turn_reply("fork-parent", &input.id, std::time::Duration::from_secs(15))
        .await?;
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        while rt.cognitive_version_counts().unwrap().0 == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;
    a.cognitive_version_as_principal(OWNER, "wechat", &input.id)
        .await?;
    let current = a.capture_context_as_principal(OWNER).await?;
    for id in [SERVICE, OLD_USER, OLD_SERVICE, "principal-default"] {
        assert!(
            a.evaluations_as_principal(id, None, 1).await.is_err(),
            "{id}"
        );
        assert!(a.capture_context_as_principal(id).await.is_err(), "{id}");
    }
    let history = owner_tool(rt, "list", "context_snapshot", json!({"op":"evaluations"})).await?;
    let call = &history["items"][0]["call_event_id"];
    assert_eq!(history["items"][0]["input_event_id"], input.id);
    let snap = owner_tool(
        rt,
        "freeze",
        "context_snapshot",
        json!({"op":"before_evaluation","call_event_id":call}),
    )
    .await?;
    let mut plan = args(
        snap["snapshot_id"].as_str().unwrap(),
        true,
        true,
        "@original",
    );
    plan.as_object_mut().unwrap().remove("success_when");
    plan["model"] = json!("unauthorized");
    let before = packets.lock().unwrap().len();
    assert!(owner_tool(rt, "denied", "delegate", plan.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("not authorized"));
    assert_eq!(packets.lock().unwrap().len(), before);
    plan["model"] = json!("deepseek");
    let receipt = owner_tool(rt, "ds", "delegate", plan).await?;
    let d = receipt["delegation_id"].as_str().unwrap();
    wait(rt, d, DelegationStatus::Completed).await?;
    let answer = a
        .historical_fork_result_as_principal(OWNER, d, None, 16)
        .await?;
    assert_eq!(answer.items[0]["model"], "deepseek-test-physical");
    assert_eq!(answer.items[0]["result"], ANSWER.repeat(48));
    {
        let sent = packets.lock().unwrap();
        assert_eq!(sent.len(), before + 2);
        assert!(sent[before].to_string().contains("EARLY_FRAME"));
        assert!(sent[before + 1].to_string().contains("CHILD_ONLY"));
        for packet in &sent[before..] {
            assert_eq!(packet["model"], "deepseek-test-physical");
            assert_eq!(
                content(
                    packet["messages"]
                        .as_array()
                        .or_else(|| packet["input"].as_array())
                        .unwrap()
                        .last()
                        .unwrap()
                ),
                QUESTION
            );
            assert!(!packet.to_string().contains("PRIVATE_ACCOUNT"));
            assert!(!packet.to_string().contains("RETIRED_PRIVATE"));
        }
    }
    // No task locals or direct registry calls here. A new WeChat input must
    // be able to drive Work tools and receive its own attached result.
    let before = packets.lock().unwrap().len();
    let request = crate::session_io::Request::parse(json!({
        "io_version":"1","client_message_id":"wechat-direct",
        "message":{"format":{"id":"morphz.application.input","version":"17"},
            "content":{"encoding":"json","value":{"text":"WX_FORK_REQUEST：用 DeepSeek 做一次认知分叉",
                "input_id":"in-b","workspace_id":"desk","author_actant_id":"human",
                "channel_origin":{"channel":"wechat","account_id":"PRIVATE_ACCOUNT"}}}}
    }).to_string().as_bytes(), &Default::default())?;
    let turn = a.send_io_as_principal(request, OWNER).await?;
    let reply = rt
        .wait_for_turn_reply("fork-parent", &turn.id, std::time::Duration::from_secs(20))
        .await?;
    assert_eq!(reply.payload["text"], "WX_PARENT_DONE");
    {
        let sent = packets.lock().unwrap();
        let mut children = sent[before..].iter().filter(|p| is_child(p));
        let only = children.next().unwrap();
        assert_eq!(only["model"], "deepseek-test-physical");
        assert!(only.to_string().contains("EARLY_FRAME"));
        assert!(!only.to_string().contains("PRIVATE_ACCOUNT"));
        assert!(children.next().is_none());
    }
    // A real attached Work invocation, not a registry-only call. The parent
    // must resume without an alarm and without receiving the private answer.
    for (path, text) in paper_files() {
        std::fs::write(root.join(path), text)?;
    }
    std::fs::write(root.join("other.md"), "NOT_AUTHORIZED_PAPER")?;
    let test_input = format!(
        "WX_FORK_REQUEST_WHATIF {}",
        snap["snapshot_id"].as_str().unwrap()
    );
    let request = crate::session_io::Request::parse(
        json!({
            "io_version":"1","client_message_id":"wechat-whatif",
            "message":{"format":{"id":"morphz.application.input","version":"17"},
                "content":{"encoding":"json","value":{"text":test_input,
                    "input_id":"in-c","workspace_id":"desk","author_actant_id":"human",
                    "channel_origin":{"channel":"wechat","account_id":"PRIVATE_ACCOUNT"}}}}
        })
        .to_string()
        .as_bytes(),
        &Default::default(),
    )?;
    let before = packets.lock().unwrap().len();
    let turn = a.send_io_as_principal(request, OWNER).await?;
    let reply = rt
        .wait_for_turn_reply("fork-parent", &turn.id, std::time::Duration::from_secs(20))
        .await?;
    assert_eq!(reply.payload["text"], "WX_WOKE_UP");
    let key = {
        let sent = packets.lock().unwrap();
        let branch = sent[before..]
            .iter()
            .filter(|p| is_child(p))
            .collect::<Vec<_>>();
        assert_eq!(branch.len(), 3);
        assert!(branch[1].to_string().contains("PINNED_PAPER"));
        let last = branch[2].to_string();
        assert!(last.contains("PAGE_TWO_MARKER") && last.contains("PINNED_PAPER"));
        for i in 1..7 {
            assert!(last.contains(&format!("MATERIAL_MARKER_{i}")));
        }
        for p in &sent[before..] {
            assert!(!p.to_string().contains("NOT_AUTHORIZED_PAPER"));
            assert!(!p.to_string().contains("PRIVATE_BRANCH_ANSWER"));
        }
        let last = sent.last().unwrap().to_string();
        assert!(last.contains("result_op"));
        let suffix = last
            .split("result_op")
            .next()
            .unwrap()
            .split("delegation_sealed_")
            .skip(1)
            .map(|s| {
                s.chars()
                    .take_while(char::is_ascii_hexdigit)
                    .collect::<String>()
            })
            .filter(|s| s.len() == 64)
            .last()
            .unwrap();
        format!("delegation_sealed_{suffix}")
    };
    let answer = a
        .historical_fork_result_as_principal(OWNER, &key, None, 16)
        .await?;
    assert_eq!(answer.items[0]["result"], "PRIVATE_BRANCH_ANSWER");
    let record = rt.get_delegation(&key).await?.unwrap();
    let trace = rt.inspect_sealed_fork(&record, true).await?;
    assert_eq!(trace.rounds[0].round, 3);
    assert_eq!(
        trace.rounds[1].actions[0].file.as_deref(),
        Some("review.md")
    );
    assert_eq!(trace.rounds[1].actions[0].offset, Some(8000));
    assert_eq!(trace.rounds[2].action_count, 9);
    assert_eq!(trace.rounds[2].actions[7].ok, Some(false));
    assert!(!serde_json::to_string(&trace)?.contains("other.md"));
    gateway(rt, "morphz:owner:ffffffffffffffff").await?;
    assert!(a.evaluations_as_principal(OWNER, None, 1).await.is_err());
    assert!(a
        .historical_fork_result_as_principal(OWNER, d, None, 16)
        .await
        .is_err());
    assert!(a
        .list_snapshot_as_principal(
            OWNER,
            &current.snapshot_id,
            SnapshotCollection::Mind,
            None,
            1
        )
        .await
        .is_err());
    Ok(())
}

fn content(message: &Value) -> &str {
    message["content"]
        .as_str()
        .or_else(|| message["content"][0]["text"].as_str())
        .unwrap()
}

fn paper_files() -> Vec<(String, String)> {
    let mut papers = vec![(
        "review.md".into(),
        format!("PINNED_PAPER{}PAGE_TWO_MARKER", "x".repeat(8100)),
    )];
    papers.extend((1..7).map(|i| (format!("part{i}.md"), format!("MATERIAL_MARKER_{i}"))));
    papers
}
fn wechat_turn(request: &Value) -> (Value, &'static str) {
    let raw = request.to_string();
    let tools = request["tools"].as_array().unwrap();
    let find = |name: &str| {
        tools
            .iter()
            .map(|t| t.get("function").unwrap_or(t))
            .find(|t| t["name"] == name)
    };
    let call = |name: &str, args: Value| {
        (
            json!({"role":"assistant","tool_calls":[
                {"index":0,"id":format!("wx_{name}"),"type":"function","function":{"name":name,"arguments":args.to_string()}}
            ]}),
            "tool_calls",
        )
    };
    if raw.contains("WX_FORK_REQUEST_WHATIF") && raw.contains("result_op") {
        return (json!({"role":"assistant","content":"WX_WOKE_UP"}), "stop");
    }
    if raw.contains("WX_CHILD_FINISHED") && !raw.contains("WX_FORK_REQUEST_WHATIF") {
        return (
            json!({"role":"assistant","content":"WX_PARENT_DONE"}),
            "stop",
        );
    }
    if find("delegate").is_none() && find("morph").is_some() {
        return call(
            "morph",
            json!({"to":"work","reason":"Use isolated delegation"}),
        );
    }
    let delegate = find("delegate").unwrap();
    let models = delegate["parameters"]["properties"]["model"]["enum"]
        .as_array()
        .unwrap();
    assert!(models.iter().any(|m| m == "deepseek"));
    assert!(!models.iter().any(|m| m == "unauthorized"));
    assert!(find("context_snapshot").is_some());
    let snapshot = raw
        .split_once("WX_FORK_REQUEST_WHATIF ")
        .map_or(raw.as_str(), |(_, tail)| tail)
        .split("snap_")
        .skip(1)
        .map(|s| {
            s.chars()
                .take_while(char::is_ascii_hexdigit)
                .collect::<String>()
        })
        .find(|id| id.len() == 64);
    match snapshot {
        None => call("context_snapshot", json!({"op":"capture"})),
        Some(id) => {
            let mut branch = args(&format!("snap_{id}"), false, true, "WX_CHILD_TASK");
            if raw.contains("WX_FORK_REQUEST_WHATIF") {
                use sha2::Digest;
                branch["task"] = json!("WX_HISTORICAL_CHILD");
                branch["execution"]["files"] = json!(paper_files().into_iter().map(|(path,text)|json!({"path":path,"sha256":format!("{:x}",sha2::Sha256::digest(text.as_bytes()))})).collect::<Vec<_>>());
            }
            branch["mode"] = json!("attached");
            branch["model"] = json!("deepseek");
            call("delegate", branch)
        }
    }
}

// Reproduce physical retry identity and a continuation from immutable synthetic
// receipts. Never edit an accepted message or ask a real provider to retry.
async fn retry_boundary(
    rt: &MorphzRuntime,
    a: &SessionHandle,
    mut call: crate::event::Event,
) -> Result<(), RuntimeError> {
    let who = &rt.identity().principal_id;
    let attempt = call.payload["activation_id"].as_str().unwrap().to_string();
    let original = call.payload["root_turn_id"].clone();
    let ctx = &rt.identity().context_id;
    let mut trigger = call.payload["trigger_event_id"].clone();
    let mut seq = call.payload["trigger_sequence"].clone();
    let mut manifest = call.payload["context_view_manifest"].clone();
    // A long execution is not a missing request. Previous physical attempts
    // share the same activation but must not consume the target's lookup.
    for index in 0..70 {
        let data = json!({"context_id":ctx,"session_id":"fork-parent","activation_id":attempt,
            "root_turn_id":original,"state":"queued","attempt_id":format!("earlier_{index}")});
        rt.inner
            .store
            .append(crate::event::Event::new(
                format!("earlier_state_{index}"),
                "Runtime-Orchestrator".into(),
                "runtime_control".into(),
                "runtime/model_attempt_state".into(),
                data.as_object().unwrap().clone(),
            ))
            .await?;
    }
    for step in 0..3 {
        let physical = format!("{attempt}_response_retry_claim_13_{step}");
        if step == 1 {
            let receipt = "history_synthetic_receipt";
            let data = json!({"context_id":ctx, "session_id":"fork-parent","principal_id":who,
                "tool_name":"context_tx","tool_status":"success","text":"NOT_AN_OBSERVATION",
                "root_turn_id":original, "thread_id":call.payload["thread_id"]});
            rt.inner
                .store
                .append(crate::event::Event::new(
                    receipt.into(),
                    "Runtime-Tool".into(),
                    crate::event::TYPE_TOOL_OUTPUT.into(),
                    "chat/tool_output".into(),
                    data.as_object().unwrap().clone(),
                ))
                .await?;
            trigger = json!(receipt);
            seq = json!(rt
                .inner
                .context_engine
                .find_event(ctx, receipt)
                .await?
                .unwrap()
                .sequence
                .unwrap());
            manifest["event_sequence_upper_bound"] = seq.clone();
            if let Some(visibility) = rt
                .inner
                .context_engine
                .build_view("fork-parent")
                .await?
                .event_visibility_snapshot
            {
                manifest["event_visibility_snapshot"] = json!(visibility);
            }
        }
        let count = manifest["resident_event_ids"].as_array().unwrap().len();
        let payload = json!({"state":"queued","activation_id":attempt,"attempt_id":physical,
            "session_id":"fork-parent","context_id":ctx,"principal_id":who,
            "trigger_event_id":trigger, "trigger_sequence":seq,"root_turn_id":original,
            "thread_id":call.payload["thread_id"],"context_snapshot_version":call.payload["context_snapshot_version"],
            "request_shape":{"observation_count":count + usize::from(step == 2),"input_signal_count":1}});
        rt.inner
            .store
            .append(crate::event::Event::new(
                format!("state_{physical}"),
                "Runtime-Orchestrator".into(),
                "runtime_control".into(),
                "runtime/model_attempt_state".into(),
                payload.as_object().unwrap().clone(),
            ))
            .await?;
        call.id = format!("call_{physical}");
        call.sequence = None;
        call.payload
            .insert("model_attempt_id".into(), json!(physical));
        call.payload
            .insert("trigger_event_id".into(), trigger.clone());
        call.payload.insert("trigger_sequence".into(), seq.clone());
        call.payload
            .insert("context_view_manifest".into(), manifest.clone());
        call.payload.insert(
            "prompt_cache_transport_seed".into(),
            json!("HIDDEN_CACHE".repeat(100_000)),
        );
        rt.inner.store.append(call.clone()).await?;
        let result = a
            .capture_before_evaluation_as_principal(who, &call.id)
            .await;
        if step == 2 {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("HISTORY_VIEW_INCOMPLETE"));
        } else {
            let snap = result?;
            let at = snap.evaluation.unwrap();
            assert_eq!(at.model_attempt_id, physical);
            assert_eq!(at.input_event_id, original);
            assert_eq!(at.trigger_event_id, trigger);
            assert_eq!(at.input_sequence < at.trigger_sequence, step == 1);
            assert_eq!(snap.mind_version, 1);
        }
    }
    Ok(())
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
    let raw = request.to_string();
    let (delta, stop) = if !child
        && raw.contains("Complete this delegated task in the shared workspace")
    {
        if raw.contains("NATIVE_WHAT_IF")
            && !raw.contains("native_doc")
            && !raw.contains("NATIVE_FILE_MARKER")
        {
            (
                json!({"role":"assistant","tool_calls":[
                    {"index":0,"id":"native_doc","type":"function","function":{"name":"read","arguments":json!({"path":"native-proof.md"}).to_string()}}
                ]}),
                "tool_calls",
            )
        } else {
            (
                json!({"role":"assistant","content":"NATIVE_DELIVERED"}),
                "stop",
            )
        }
    } else if child && raw.contains("LONG_FORK_AUDIT") {
        let n = packets
            .iter()
            .filter(|p| is_child(p) && p.to_string().contains("LONG_FORK_AUDIT"))
            .count();
        if n < 65 {
            (
                json!({"role":"assistant","tool_calls":[{"index":0,"id":format!("call_{n}"),"type":"function","function":{"name":"recall","arguments":"{\"query\":\"needle\"}"}}]}),
                "tool_calls",
            )
        } else {
            (
                json!({"role":"assistant","content":"FINISHED_LONG_FORK"}),
                "stop",
            )
        }
    } else if child && raw.contains("WX_HISTORICAL_CHILD") {
        if raw.contains("PAGE_TWO_MARKER") {
            (
                json!({"role":"assistant","content":"PRIVATE_BRANCH_ANSWER"}),
                "stop",
            )
        } else if raw.contains("outcome") {
            (
                json!({"role":"assistant","tool_calls":[{"index":0,"id":"next","type":"function","function":{"name":"read","arguments":json!({"path":"review.md","view":"text","select":{"offset":8000}}).to_string()}}]}),
                "tool_calls",
            )
        } else {
            let calls = paper_files().into_iter().map(|(p,_)|p).chain(["other.md".to_owned(),"review.md".to_owned()]).enumerate().map(|(i,p)|
                json!({"index":i,"id":format!("read_{i}"),"type":"function","function":{"name":"read","arguments":json!({"path":p,"view":"text","select":{"limit":8000}}).to_string()}})).collect::<Vec<_>>();
            (json!({"role":"assistant","tool_calls":calls}), "tool_calls")
        }
    } else if child && request.to_string().contains("WX_CHILD_TASK") {
        (
            json!({"role":"assistant","content":"WX_CHILD_FINISHED"}),
            "stop",
        )
    } else if !child && request.to_string().contains("WX_FORK_REQUEST") {
        wechat_turn(&request)
    } else if child
        && request["model"] == "astra-test-physical"
        && round < 4
        && request.to_string().contains("VISIBLE_PREFIX")
    {
        // Four additive private transactions followed by an answer. Exercise
        // the real encoder, route, request journal and streaming HTTP client.
        let edit = if round == 0 {
            "(create added0 (fact only0))".to_owned()
        } else {
            format!(
                "(derive added{round} (from added{}) (fact only{round}))",
                round - 1
            )
        };
        let tx = format!("(context-tx (base-version {round}) (reason test) {edit} (relate added{round} supports thesis))");
        (
            json!({"role":"assistant","tool_calls":[
                {"index":0,"id":format!("add-{round}"),"type":"function","function":{"name":"context_tx","arguments":json!({"transaction":tx}).to_string()}}
            ]}),
            "tool_calls",
        )
    } else if child && request["model"] == "deepseek-test-physical" && round != 1 {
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
    run_case(pg, responses, false).await
}

#[tokio::test]
async fn sqlite_wechat_personal_fork() -> Result<(), RuntimeError> {
    Box::pin(run_case(false, false, true)).await
}

#[tokio::test]
async fn personal_local_target_bootstrap_is_one_time_and_not_a_public_claim(
) -> Result<(), RuntimeError> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("local.db");
    let store = SqliteStore::new(path.to_str().unwrap()).await?;
    let local = crate::execution_target::local_default_registration(None, vec![], "old".into());
    let old = store.register_execution_target(local.clone()).await?;
    let mut proposed = local.clone();
    proposed.owner_principal_id = Some(OWNER.into());
    assert!(store
        .register_execution_target(proposed.clone())
        .await
        .is_err());
    assert!(store
        .register_target_descriptor(proposed.clone(), Some(SERVICE))
        .await
        .is_err());
    assert_eq!(store.get_execution_target(&old.id).await?.unwrap(), old);
    let adopted = store
        .register_target_descriptor(proposed.clone(), Some(OWNER))
        .await?;
    assert_eq!(adopted.revision, old.revision + 1);
    assert_eq!(adopted.owner_principal_id.as_deref(), Some(OWNER));
    assert!(store.register_execution_target(local).await.is_err());
    drop(store);
    let store = SqliteStore::new(path.to_str().unwrap()).await?;
    let again = store
        .register_target_descriptor(proposed.clone(), Some(OWNER))
        .await?;
    assert_eq!(again.revision, adopted.revision);
    proposed.owner_principal_id = Some(SERVICE.into());
    assert!(store
        .register_target_descriptor(proposed, Some(SERVICE))
        .await
        .is_err());
    assert_eq!(
        store
            .get_execution_target(&old.id)
            .await?
            .unwrap()
            .owner_principal_id
            .as_deref(),
        Some(OWNER)
    );
    Ok(())
}

#[tokio::test]
async fn sqlite_wechat_personal_fork_responses() -> Result<(), RuntimeError> {
    Box::pin(run_case(false, true, true)).await
}

#[tokio::test]
#[ignore = "requires private PostgreSQL schema"]
async fn postgres_wechat_personal_fork() {
    isolated_storage_builder_case(
        "runtime::tests::cognitive_fork::history::postgres_wechat_personal_fork",
        "wechat-personal-fork",
    )
    .await;
}

pub(in crate::runtime::tests) async fn run_case(
    pg: bool,
    responses: bool,
    personal: bool,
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
    if personal {
        c.server.identity.mode = crate::config::ServerIdentityMode::TrustedGateway;
        c.server.identity.provider_id = "morphz-host".into();
        c.llm.allowed_evaluation_models.clear();
        c.llm
            .excluded_evaluation_models
            .insert("unauthorized".into());
        let mut resolved = crate::config::ResolvedConfig {
            config: c,
            layers: vec![],
            sources: Default::default(),
            source_history: Default::default(),
            warnings: vec![],
        };
        resolved.enable_personal_workspace(NS)?;
        c = resolved.config;
        c.session_io.formats.push(crate::session_io::Descriptor {
            id: "morphz.application.input".into(),
            version: "17".into(),
            publisher: "Morphz application".into(),
            encodings: vec!["json".into()],
            contract: None,
            schema: Some(json!({"type":"object"})),
            required_visible_paths: vec![],
            resource_paths: vec!["/attachments".into()],
        });
    }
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
    if personal {
        let result = Box::pin(wechat(&rt, &a, &packets, tmp.path())).await;
        server.abort();
        return result;
    }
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
            "client_message_id":"question","text":QUESTION,
            "concurrent_assistant_reply":{"root_turn_id":early.event_id,
                "output_id":"prefix-1","text":"VISIBLE_PREFIX"}})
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
    // The middle of a long tool result is never resident. A successful
    // historical fork must neither reject the whole view nor disclose it.
    for (id, tool, text) in [
        (
            "exec_preview",
            "exec",
            format!(
                "HEAD_MARKER{}LATER_HIDDEN_MIDDLE{}TAIL_MARKER",
                "a".repeat(18000),
                "b".repeat(18000)
            ),
        ),
        (
            "recall_typed",
            "recall",
            json!({"context_delivery":"full-event-chunk",
            "typed_message":crate::session_io::Message::chat("TYPED_MARKER".into()),
            "text":"UNRENDERED_FIELD","format_binding":null})
            .to_string(),
        ),
    ] {
        let payload = json!({"session_id":"fork-parent","context_id":ctx,"principal_id":who,
            "root_turn_id":message.id,"tool_name":tool,"tool_status":"success","text":text});
        rt.inner
            .store
            .append(crate::event::Event::new(
                id.into(),
                "System-Executor".into(),
                crate::event::TYPE_TOOL_OUTPUT.into(),
                "chat/tool_output".into(),
                payload.as_object().unwrap().clone(),
            ))
            .await?;
    }
    rt.apply_context_transaction(ctx,"fork-parent",&format!(
        "(context-tx (base-version 0) (reason initial) (derive thesis (from {}) (fact EARLY_FRAME)) (create motif (fact clock)) (relate thesis supports motif))",early.event_id)).await?;
    rt.inner.bus.dispatch_persisted(event).await?;
    rt.wait_for_turn_reply("fork-parent", &message.id, timeout)
        .await?;
    {
        let parent = packets.lock().unwrap().last().unwrap().to_string();
        for marker in [
            "HEAD_MARKER",
            "TAIL_MARKER",
            "TYPED_MARKER",
            "VISIBLE_PREFIX",
        ] {
            assert!(parent.contains(marker), "not in original request: {marker}");
        }
        assert!(!parent.contains("LATER_HIDDEN_MIDDLE"));
    }
    rt.apply_context_transaction(ctx,"fork-parent",&format!(
        "(context-tx (base-version 1) (reason correction) (revise thesis (fact LATER_FRAME)) (retire {}) (unrelate thesis supports motif))",early.event_id)).await?;
    let local = crate::execution_target::DEFAULT_EXECUTION_TARGET_ID;
    let late = a
        .send_as_principal_with_options(
            "LATER_USER_MARKER",
            "User",
            who.clone(),
            Some("late".into()),
            SessionMessageOptions {
                target_id: Some(local.into()),
                ..Default::default()
            },
        )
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
    if !responses {
        Box::pin(retry_boundary(&rt, &a, legacy.clone())).await?;
    }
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
            "normal-denied",
            json!({"model":"unauthorized","execution":{"profile":"normal"}}),
            "not authorized",
        ),
        ("empty-override", json!({"task":"   "}), "empty"),
        (
            "normal-ambiguous",
            json!({"model":"ambiguous","task":"EXPECTED_ANSWER","execution":{"profile":"normal"}}),
            "HISTORY_MODEL_MISMATCH",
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
        } else {
            let rounds = a
                .fork_audit_as_principal(who, id, ForkAuditCollection::Rounds, None, 5)
                .await?;
            assert_eq!(rounds.items.len(), 5);
            let first = &rounds.items[0]["cache_wire"];
            for (i, item) in rounds.items.iter().enumerate() {
                assert_eq!(item["delta_messages"], i);
                assert!(!item.to_string().contains("EARLY_FRAME"));
                if responses {
                    let current = &item["cache_wire"];
                    assert!(current["key"].is_string());
                    assert_eq!(current["key"], first["key"]);
                    assert_eq!(current["properties"], first["properties"]);
                    assert_eq!(current["prefixes"][1], first["prefixes"][1]);
                }
            }
        }
    }
    let answer_id = ds.unwrap();
    let audit = a
        .fork_audit_as_principal(who, &answer_id, ForkAuditCollection::Rounds, None, 3)
        .await?;
    assert_eq!(audit.items.len(), 2);
    let ds_record = rt.get_delegation(&answer_id).await?.unwrap();
    let ds_summary = rt.sealed_fork_summary(&ds_record).await?.unwrap();
    assert_eq!(ds_summary.model.as_deref(), Some("deepseek-test-physical"));
    assert_eq!(ds_summary.requested_model.as_deref(), Some("deepseek"));
    assert_eq!(ds_summary.completed_rounds, 2);
    assert_eq!(ds_summary.active_round, None);
    assert!(ds_summary.historical);
    let ds_detail = rt.inspect_sealed_fork(&ds_record, true).await?;
    assert!(ds_detail.available);
    assert!(ds_detail.historical);
    assert_eq!(ds_detail.rounds.len(), 2);
    assert_eq!(ds_detail.completed_rounds, 2);
    assert!(ds_detail.result_preview.as_ref().is_some());
    assert!(!ds_detail.result_truncated);
    assert_eq!(ds_detail.result_preview, Some(ANSWER.repeat(48)));
    assert!(
        ds_detail.result_preview.as_ref().unwrap().len()
            <= crate::orchestrator::context::cognitive_version::SEALED_RESULT_PREVIEW_MAX_BYTES
    );
    assert_eq!(
        ds_detail.result_chars,
        Some(ANSWER.repeat(48).chars().count())
    );
    {
        let wires = packets.lock().unwrap();
        let child = &wires[before..];
        assert_eq!(child.len(), 7);
        assert_eq!(child[0]["model"], "deepseek-test-physical");
        assert_eq!(child[2]["model"], "astra-test-physical");
        let key = if responses { "input" } else { "messages" };
        assert_eq!(child[0][key], child[2][key]);
        assert_eq!(child[0]["instructions"], child[2]["instructions"]);
        assert!(!child[1].to_string().contains("EARLY_FRAME"));
        for (i, pair) in child[2..].windows(2).enumerate() {
            let previous = pair[0][key].as_array().unwrap();
            let current = pair[1][key].as_array().unwrap();
            // Only the feedback and exact original user input are outside
            // the immutable prefix. No previously closed item grows.
            let cut = previous.len() - 2;
            assert_eq!(&current[..cut], &previous[..cut]);
            assert_eq!(current.len(), previous.len() + 1);
            let patch: Value = serde_json::from_str(content(&current[cut]))?;
            let delta = &patch["append_mind"];
            assert_eq!(delta["from_version"], i);
            assert_eq!(delta["to_version"], i + 1);
            assert_eq!(delta["frames"][0]["id"], format!("added{i}"));
            assert_eq!(delta["frames"][0]["revision"], 1);
            assert_eq!(delta["relations"][0]["to"], "thesis");
            assert!(!patch.to_string().contains("EARLY_FRAME"));
            assert_eq!(pair[0]["tools"], pair[1]["tools"]);
            assert_eq!(pair[0]["prompt_cache_key"], pair[1]["prompt_cache_key"]);
        }
        for wire in child {
            let messages = wire[key].as_array().unwrap();
            assert_eq!(content(messages.last().unwrap()), QUESTION);
            assert_eq!(messages.last().unwrap()["role"], "user");
            let raw = wire.to_string();
            assert!(raw.contains("EARLY_MATERIAL") && raw.contains("supports"));
            assert!(raw.contains("HEAD_MARKER") && raw.contains("TAIL_MARKER"));
            assert!(raw.contains("TYPED_MARKER"));
            assert_eq!(raw.matches("VISIBLE_PREFIX").count(), 1);
            for banned in [
                "LATER_HIDDEN_MIDDLE",
                "UNRENDERED_FIELD",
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
    let failed_record = rt.get_delegation(failed).await?.unwrap();
    let failed_detail = rt.inspect_sealed_fork(&failed_record, true).await?;
    assert!(failed_detail.available);
    assert_eq!(failed_detail.failure_reason.as_deref(), Some("round_limit"));
    assert_eq!(failed_detail.result_preview, None);
    assert!(rt
        .get_delegation(failed)
        .await?
        .unwrap()
        .result_event_id
        .is_none());
    assert_eq!(packets.lock().unwrap().len(), before + 8);
    let main = rt.inner.context_engine.build_view("fork-parent").await?;
    assert_eq!(main.state.version, 2);
    assert!(main.sexpr.contains("LATER_FRAME"));
    assert!(!main.sexpr.contains("CHILD_ONLY") && !main.sexpr.contains("原样返回"));
    rt.unbind_agent_provider_account(&rt.identity().agent_id, "local")
        .await?;
    let denied = send(&rt, "account-denied", plan.clone()).await.unwrap_err();
    assert!(denied.to_string().contains("Provider Account"), "{denied}");
    assert_eq!(packets.lock().unwrap().len(), before + 8);
    rt.bind_agent_provider_account(&rt.identity().agent_id, "local")
        .await?;
    // The same input has a different pre-admission and pre-evaluation
    // projection. Replaying either must not touch the other or today's Mind.
    let input_page: Value = serde_json::from_str(
        &send_tool(
            &rt,
            "inputs",
            "context_snapshot",
            json!({"op":"inputs","limit":1}),
        )
        .await?,
    )?;
    assert_eq!(input_page["items"][0]["input_event_id"], late.event_id);
    assert!(!input_page.to_string().contains("LATER_USER_MARKER"));
    let earlier: Value = serde_json::from_str(
        &send_tool(
            &rt,
            "inputs2",
            "context_snapshot",
            json!({"op":"inputs","limit":1,"cursor":input_page["next_cursor"]}),
        )
        .await?,
    )?;
    assert_eq!(earlier["items"][0]["input_event_id"], message.id);
    assert!(send_tool(
        &rt,
        "bad-input-page",
        "context_snapshot",
        json!({"op":"inputs","cursor":first_cursor})
    )
    .await
    .is_err());
    let request = json!({"op":"before_input","input_event_id":message.id});
    let captured = send_tool(&rt, "pre", "context_snapshot", request.clone()).await?;
    assert_eq!(
        send_tool(&rt, "pre", "context_snapshot", request).await?,
        captured
    );
    let prior: CognitiveSnapshotRef = serde_json::from_str(&captured)?;
    let boundary = prior.evaluation.as_ref().unwrap();
    assert_eq!(prior.mind_version, 0);
    assert_eq!(boundary.projection, "before_input_text_v1");
    assert_eq!(prior.event_watermark + 1, boundary.input_sequence);
    assert!(boundary.call_event_id.is_empty());
    assert!(a
        .capture_before_input_as_principal("foreign", &message.id)
        .await
        .is_err());
    assert!(a
        .capture_before_input_as_principal(who, call)
        .await
        .is_err());
    assert!(send_tool(
        &rt,
        "pre",
        "context_snapshot",
        json!({"op":"before_evaluation","call_event_id":call})
    )
    .await
    .is_err());
    let mut replay = args(&prior.snapshot_id, true, true, "@original");
    replay.as_object_mut().unwrap().remove("success_when");
    replay["model"] = json!("astra");
    for (command, variant) in [("replay", false), ("variant", true)] {
        if variant {
            replay["initial_context"]["inbox"] = json!({"base":"only","include":[]});
            replay["initial_context"]["patch"] =
                json!([{"op":"add_frame","id":"counterfactual","body":"(fact VARIANT_ONLY)"}]);
        }
        let receipt: Value = serde_json::from_str(&send(&rt, command, replay.clone()).await?)?;
        let id = receipt["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        let result = a
            .historical_fork_result_as_principal(who, id, None, 16)
            .await?;
        assert_eq!(result.items[0]["result"], ANSWER.repeat(48));
        let packet = packets.lock().unwrap().last().unwrap().clone();
        let messages = packet[if responses { "input" } else { "messages" }]
            .as_array()
            .unwrap();
        assert_eq!(content(messages.last().unwrap()), QUESTION);
        let raw = packet.to_string();
        assert_eq!(raw.matches("站台的钟").count(), 1);
        assert_eq!(raw.matches("VISIBLE_PREFIX").count(), 1);
        assert!(!raw.contains("HEAD_MARKER") && !raw.contains("TYPED_MARKER"));
        assert_eq!(raw.contains("EARLY_MATERIAL"), !variant);
        assert_eq!(raw.contains("VARIANT_ONLY"), variant);
        for marker in [
            "EARLY_FRAME",
            "LATER_FRAME",
            "LATER_USER_MARKER",
            "CHILD_ONLY",
            "previous_response_id",
            "ORIGINAL_PARENT_ANSWER",
        ] {
            assert!(!raw.contains(marker), "{marker}");
        }
    }
    assert_eq!(packets.lock().unwrap().len(), before + 10);
    for (key, point) in [("custom-input", &prior), ("custom-eval", &snap)] {
        let custom = "  新问题\n\n[七份文件](file:BP.md)\n  ";
        let mut branch = args(&point.snapshot_id, true, true, custom);
        branch["model"] = json!("astra");
        let r: Value = serde_json::from_str(&send(&rt, key, branch.clone()).await?)?;
        let id = r["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        assert!(rt
            .get_delegation(id)
            .await?
            .unwrap()
            .result_event_id
            .is_none());
        let result = a
            .historical_fork_result_as_principal(who, id, None, 16)
            .await?;
        assert_eq!(result.items[0]["result"], ANSWER.repeat(48));
        let audit = a
            .fork_audit_as_principal(who, id, ForkAuditCollection::Summary, None, 1)
            .await?;
        assert_eq!(audit.items[0]["input_mode"], "custom");
        assert_ne!(
            audit.items[0]["task_digest"],
            point.evaluation.as_ref().unwrap().input_digest
        );
        let packet = packets.lock().unwrap().last().unwrap().clone();
        let messages = packet[if responses { "input" } else { "messages" }]
            .as_array()
            .unwrap();
        assert_eq!(content(messages.last().unwrap()), custom);
        let raw = packet.to_string();
        assert_eq!(raw.matches("新问题").count(), 1);
        assert!(raw.contains("EARLY_MATERIAL"));
        assert_eq!(raw.contains("EARLY_FRAME"), key == "custom-eval");
        for banned in [
            "站台的钟",
            "VISIBLE_PREFIX",
            "SECRET_JUDGE",
            "LATER_FRAME",
            "LATER_USER_MARKER",
            "previous_response_id",
        ] {
            assert!(!raw.contains(banned), "{banned}");
        }
        assert_eq!(
            serde_json::from_str::<Value>(&send(&rt, key, branch).await?)?["delegation_id"],
            id
        );
    }
    assert_eq!(packets.lock().unwrap().len(), before + 12);
    std::fs::write(tmp.path().join("native-proof.md"), "NATIVE_FILE_MARKER")?;
    let caps: Value = serde_json::from_str(
        &send_tool(&rt, "cap", "context_snapshot", json!({"op":"capabilities"})).await?,
    )?;
    assert_eq!(caps["historical"]["profiles"], json!(["normal", "sealed"]));
    // The actual caller selected the Mac even though the Session still has
    // an offline phone as its default. Historical material is NOT routing.
    let phone = "offline-phone";
    rt.register_execution_target(crate::memory::ExecutionTargetRegistration {
        id: phone.into(),
        owner_principal_id: Some(who.clone()),
        provider_node_id: Some("node-offline-phone".into()),
        kind: crate::memory::ExecutionTargetKind::EdgeNode,
        name: "iPhone".into(),
        status: crate::memory::ExecutionTargetStatus::Offline,
        platform: Some("ios".into()),
        workspace_root: Some("/workspace".into()),
        capabilities: vec!["read".into()],
        metadata: json!({}),
        policy_digest: "policy-offline-phone".into(),
        last_seen_at: None,
    })
    .await?;
    rt.update_session(
        "fork-parent",
        SessionUpdate {
            default_target_id: Some(Some(phone.into())),
            ..Default::default()
        },
    )
    .await?;
    let parent = rt
        .inner
        .store
        .get_thread_by_root(&late.event_id)
        .await?
        .unwrap();
    assert_eq!(parent.target_id.as_deref(), Some(local));
    let activation = rt
        .inner
        .store
        .get_thread_activation(&crate::memory::stable_thread_activation_id(&late.event_id))
        .await?
        .unwrap();
    let route = crate::tool::ToolCausalRoute {
        thread_id: parent.id,
        root_turn_id: parent.root_turn_id,
        activation_id: activation.id,
        model_attempt_id: None,
        trigger_event_id: activation.trigger_event_id,
        trigger_sequence: activation.trigger_sequence,
    };
    for (key, point, original) in [
        ("native-input", &prior, true),
        ("native-eval", &snap, true),
        ("native-change", &snap, false),
        ("native-replace", &prior, false),
    ] {
        let mut spec = args(
            &point.snapshot_id,
            true,
            true,
            if original {
                "@original"
            } else {
                "NATIVE_WHAT_IF"
            },
        );
        spec["execution"] = json!({"profile":"normal"});
        spec["model"] = json!("deepseek");
        let offset = packets.lock().unwrap().len();
        let receipt: Value = serde_json::from_str(
            &crate::tool::CURRENT_CAUSAL_ROUTE
                .scope(Some(route.clone()), send(&rt, key, spec.clone()))
                .await?,
        )?;
        assert!(receipt.get("result").is_none());
        let id = receipt["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        let record = rt.get_delegation(id).await?.unwrap();
        assert!(record.result_event_id.is_some());
        assert_eq!(record.context_scope, "cognitive_normal");
        let child = rt.get_session(&record.child_session_id).await?.unwrap();
        assert_eq!(child.default_target_id.as_deref(), Some(local));
        let root = format!("fork_work_{}", id.strip_prefix("delegation_").unwrap());
        let thread = rt.inner.store.get_thread_by_root(&root).await?.unwrap();
        assert_eq!(thread.target_id.as_deref(), Some(local));
        if !original {
            let jobs = rt
                .inner
                .store
                .list_execution_jobs(crate::memory::ExecutionJobFilter {
                    thread_id: Some(thread.id),
                    tool_name: Some("read".into()),
                    include_terminal: true,
                    limit: Some(2),
                    ..Default::default()
                })
                .await?;
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].target_id, local);
        }
        assert_eq!(
            serde_json::from_str::<Value>(
                &crate::tool::CURRENT_CAUSAL_ROUTE
                    .scope(Some(route.clone()), send(&rt, key, spec))
                    .await?
            )?["delegation_id"],
            id
        );
        let sent = packets.lock().unwrap();
        let native = sent[offset..]
            .iter()
            .filter(|p| {
                p.to_string()
                    .contains("Complete this delegated task in the shared workspace")
            })
            .collect::<Vec<_>>();
        assert!(!native.is_empty());
        let raw = native[0].to_string();
        assert_eq!(native[0]["model"], "deepseek-test-physical");
        assert!(raw.contains("EARLY_MATERIAL"));
        assert_eq!(
            raw.contains("EARLY_FRAME"),
            key == "native-eval" || key == "native-change"
        );
        assert_eq!(raw.matches("站台的钟").count(), usize::from(original));
        assert_eq!(raw.matches("VISIBLE_PREFIX").count(), usize::from(original));
        assert_eq!(raw.contains("NATIVE_WHAT_IF"), !original);
        for banned in [
            "LATER_FRAME",
            "LATER_USER_MARKER",
            "LATER_HIDDEN_MIDDLE",
            "SECRET_JUDGE",
            "previous_response_id",
            "@original",
        ] {
            assert!(!raw.contains(banned), "{key}: {banned}");
        }
        if !original {
            assert!(
                native
                    .iter()
                    .skip(1)
                    .any(|p| p.to_string().contains("NATIVE_FILE_MARKER")),
                "{key}: native read not observed"
            );
        }
    }
    assert_eq!(
        a.record().await?.unwrap().default_target_id.as_deref(),
        Some(phone)
    );
    if !pg && !responses {
        let mut spec = args(&prior.snapshot_id, false, false, "LONG_FORK_AUDIT");
        spec["model"] = json!("astra");
        spec["execution"] = json!({"profile":"sealed"});
        let receipt: Value = serde_json::from_str(&send(&rt, "long-fork", spec).await?)?;
        let id = receipt["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        let row = rt.get_delegation(id).await?.unwrap();
        let summary = rt.sealed_fork_summary(&row).await?.unwrap();
        assert_eq!((summary.completed_rounds, summary.max_rounds), (66, 0));
        let detail = rt.inspect_sealed_fork(&row, true).await?;
        assert_eq!(detail.rounds.len(), 64);
        assert_eq!((detail.rounds[0].round, detail.rounds[63].round), (66, 3));
        assert!(detail.rounds[1].repeated);
        assert_eq!(detail.result_preview.as_deref(), Some("FINISHED_LONG_FORK"));
    }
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
    assert!(a
        .capture_before_input_as_principal(who, &message.id)
        .await
        .is_err());
    assert!(send(&rt, "stale-input", replay).await.is_err());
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
