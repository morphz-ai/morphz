use super::*;
use crate::config::{LlmConfig, ModelProtocol};
use axum::{extract::State, routing::post, Router};
use sha2::{Digest, Sha256};
type Packets = Arc<std::sync::Mutex<Vec<Vec<u8>>>>;
async fn endpoint(
    State(packets): State<Packets>,
    body: axum::body::Bytes,
) -> impl axum::response::IntoResponse {
    let request: Value = serde_json::from_slice(&body).unwrap();
    let responses = request.get("input").is_some();
    let is_child = request.to_string().contains("BOUNDARY_K");
    if is_child {
        packets.lock().unwrap().push(body.to_vec());
    }
    let frames = if responses {
        vec![
            json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"ANSWER"}),
            json!({"type":"response.output_text.done","output_index":0,"content_index":0,"text":"ANSWER"}),
            json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":600,"output_tokens":3},
                "output":[{"type":"message","content":[{"type":"output_text","text":"ANSWER"}]}]}}),
        ]
    } else {
        vec![
            json!({"choices":[{"index":0,"delta":{"role":"assistant","content":"ANSWER"}}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":600,"completion_tokens":3}}),
        ]
    };
    let mut raw = frames
        .into_iter()
        .map(|f| format!("data: {f}\n\n"))
        .collect::<String>();
    if !responses {
        raw.push_str("data: [DONE]\n\n");
    }
    ([("content-type", "text/event-stream")], raw)
}
pub(super) async fn exercise_wire(pg: bool, responses: bool) -> Result<(), RuntimeError> {
    let packets: Packets = Default::default();
    let path = if responses {
        "/responses"
    } else {
        "/chat/completions"
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = Router::new()
        .route(path, post(endpoint))
        .with_state(packets.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = crate::provider::ProtocolClient::new_with_adapter(
        &ProviderConfig {
            protocol: if responses {
                ModelProtocol::OpenaiResponses
            } else {
                ModelProtocol::OpenaiChat
            },
            base_url: format!("http://{address}"),
            ..Default::default()
        },
        "openai-compatible",
        "TEST-wire".into(),
        None,
        &LlmConfig::default(),
    )?;

    let tmp = tempfile::tempdir()?;
    let mut c = AppConfig::default();
    c.storage.cognitive_versions = Some(true);
    c.permissions.workspace_root = tmp.path().to_string_lossy().into_owned();
    c.background_task.artifact_dir = tmp.path().join("artifacts").to_string_lossy().into_owned();
    c.storage.sqlite.path = tmp.path().join("wire.db").to_string_lossy().into_owned();
    if pg {
        c.storage.backend = StorageBackend::Postgres;
        c.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
    }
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
    let a = rt
        .ensure_session(NewSession {
            id: "fork-parent".into(),
            agent_id: rt.identity().agent_id.clone(),
            context_id: ctx.clone(),
            title: "Parent".into(),
            parent_session_id: None,
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await?;
    let msg = a.send("BOUNDARY_E", "User", Some("E".into())).await?;
    rt.apply_context_transaction(ctx,"fork-parent",&format!("(context-tx (base-version 0) (reason original) (derive f (from {}) (fact BOUNDARY_F)))",msg.event_id)).await?;
    let snap = a.capture_context().await?;
    let sid = &snap.snapshot_id;
    let mut bad = args(sid, true, true, "BOUNDARY_K");
    bad["initial_context"]["patch"] = json!([{"op":"remove_frame","id":"absent"}]);
    assert!(send(&rt, "bad-wire", bad).await.is_err());
    for (i, (e, f)) in [(true, true), (true, false), (false, true), (false, false)]
        .into_iter()
        .enumerate()
    {
        let key = format!("wire-{i}");
        let input = args(sid, e, f, "BOUNDARY_K");
        let d: Value = serde_json::from_str(&send(&rt, &key, input.clone()).await?)?;
        let id = d["delegation_id"].as_str().unwrap();
        wait(&rt, id, DelegationStatus::Completed).await?;
        send(&rt, &key, input).await?;

        let audit = a
            .fork_audit_as_principal(
                &rt.identity().principal_id,
                id,
                ForkAuditCollection::Rounds,
                None,
                1,
            )
            .await?;
        {
            let p = packets.lock().unwrap();
            assert_eq!(p.len(), i + 1);
            let raw = std::str::from_utf8(&p[i])?;
            assert_eq!(raw.contains("BOUNDARY_E"), e);
            assert_eq!(raw.contains("BOUNDARY_F"), f);
            for forbidden in [
                "SECRET_JUDGE",
                "fork-parent",
                "!cow:",
                "material_ref",
                "BOUNDARY_LATE",
                sid,
                msg.event_id.as_str(),
            ] {
                assert!(!raw.contains(forbidden), "{forbidden}");
            }
            let body: Value = serde_json::from_slice(&p[i])?;
            assert_eq!(body["stream"], true);
            let names = body["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| {
                    if responses {
                        t["name"].as_str().unwrap()
                    } else {
                        t["function"]["name"].as_str().unwrap()
                    }
                })
                .collect::<Vec<_>>();
            assert_eq!(names, ["context_tx", "recall"]);
            let digest = format!("{:x}", Sha256::digest(&p[i]));
            assert_eq!(audit.items[0]["wire"]["first"], digest);
            assert_eq!(audit.items[0]["wire"]["last"], digest);
            assert_eq!(audit.items[0]["wire"]["count"], 1);
            assert!(!audit.items[0].to_string().contains("BOUNDARY"));
        }
        if i == 0 {
            rt.apply_context_transaction(
                ctx,
                "fork-parent",
                "(context-tx (base-version 1) (reason correction) (revise f (fact BOUNDARY_LATE)))",
            )
            .await?;
            a.send("BOUNDARY_LATE", "User", Some("later".into()))
                .await?;
        }
    }
    server.abort();
    Ok(())
}
