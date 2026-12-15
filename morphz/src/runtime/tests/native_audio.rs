use super::*;

#[tokio::test]
#[ignore = "requires local ffmpeg and ffprobe with isolated decoding"]
async fn native_audio_read_reaches_only_the_bound_responses_continuation() {
    check_audio_continuation(Some(crate::config::PromptCacheStrategy::Full)).await;
    check_audio_continuation(None).await;
}

async fn check_audio_continuation(strategy: Option<crate::config::PromptCacheStrategy>) {
    use crate::config::ModelProtocol;
    use axum::{routing::post, Json, Router};
    use base64::Engine as _;
    let (reference, bound) = tokio::sync::oneshot::channel::<String>();
    let uri = Arc::new(tokio::sync::Mutex::new(Some(bound)));
    let (out, mut requests) = tokio::sync::mpsc::channel(4);
    let app = Router::new().route("/responses",post(move |Json(body):Json<Value>| {
        let out=out.clone();
        let uri=uri.clone();
        async move {
            let stream=body["stream"]==true;
            out.send(body).await.unwrap();
            let output = if let Some(rx) = uri.lock().await.take() {
                let uri=rx.await.unwrap();
                json!({"type":"function_call","id":"fc_read","call_id":"call_read","name":"read",
                    "arguments":json!({"ref":{"source":"attachment","id":uri},"view":"clip","select":{"start_ms":25,"end_ms":75}}).to_string()})
            } else {
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"transport complete"}]})
            };
            let response=json!({"status":"completed","output":[output]});
            if stream {
                let event=json!({"type":"response.completed","response":response});
                ([("content-type","text/event-stream")],format!("data: {event}\n\n"))
            } else {
                ([("content-type","application/json")],response.to_string())
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let artifacts = tempfile::tempdir().unwrap();
    let database = TempSqliteDb::new().unwrap();
    let mut config = AppConfig::default();
    config.execution_targets.local_enabled = false;
    config.orchestrator.session_posture.enabled = false;
    config.background_task.artifact_dir = artifacts.path().to_string_lossy().into_owned();
    config.llm.model = "gpt-6.3-astra".into();
    let client = crate::provider::ProtocolClient::new(
        &ProviderConfig {
            base_url: format!("http://{address}"),
            protocol: ModelProtocol::OpenaiResponses,
            models: strategy
                .into_iter()
                .map(|prompt_cache_strategy| {
                    (
                        config.llm.model.clone(),
                        ProviderModelConfig {
                            prompt_cache_strategy,
                            ..Default::default()
                        },
                    )
                })
                .collect(),
            ..Default::default()
        },
        config.llm.model.clone(),
        None,
        &config.llm,
    )
    .unwrap();
    let runtime = MorphzRuntime::builder(config, Arc::new(client))
        .database_path(database.path().to_string_lossy())
        .tool_policy(RuntimeToolPolicy {
            context_only: false,
            coding_eval: true,
        })
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "native-audio".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Audio".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let mut wav=b"RIFF\x64\x06\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x40\x06\0\0".to_vec();
    wav.resize(44 + 1600, 0);
    let original = base64::engine::general_purpose::STANDARD.encode(&wav);
    let mut replies = runtime.subscribe("chat/reply", 4);
    let sent = session
        .send_as_principal_with_options(
            "Read the enclosed original",
            "User-Test",
            runtime.identity().principal_id.clone(),
            None,
            SessionMessageOptions {
                attachments: vec![MessageAttachmentInput {
                    name: "sample.wav".into(),
                    media_type: "audio/wav".into(),
                    data: wav,
                }],
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let event = runtime
        .query_events(QueryFilter {
            context_id: Some(runtime.identity().context_id.clone()),
            event_id: Some(sent.event_id.clone()),
            latest_k: Some(1),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let refs = crate::model_input::public_attachment_references(
        event.payload["attachments"].as_array().unwrap(),
        &event.id,
    );
    let uri = refs[0]["uri"].as_str().unwrap().to_owned();
    reference.send(uri).unwrap();
    let response = tokio::time::timeout(std::time::Duration::from_secs(20), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.payload["text"], "transport complete");
    let first = requests.try_recv().unwrap().to_string();
    assert!(!first.contains("input_audio") && !first.contains(&original));
    let next = requests.try_recv().unwrap();
    assert!(requests.try_recv().is_err());
    server.abort();
    let input = next["input"].as_array().unwrap();
    let audio_index = input
        .iter()
        .position(|item| item["content"][0]["type"] == "input_audio")
        .expect("the continuation must carry the selected audio");
    if strategy.is_none() {
        // Delta carries the tool receipt in the structured text before the media.
        assert!(input[..audio_index].iter().any(|item| {
            let text = item["content"].to_string();
            text.contains("(context-delta ")
                && text.contains("call_read")
                && text.contains("output_duration_ms")
        }));
    } else {
        let index = input
            .iter()
            .position(|item| {
                item["type"] == "function_call_output" && item["call_id"] == "call_read"
            })
            .unwrap();
        assert!(
            input[index]["output"]
                .to_string()
                .contains("output_duration_ms"),
            "{}",
            input[index]["output"]
        );
        assert_eq!(audio_index, index + 1);
    }
    assert_eq!(input[audio_index]["role"], "user");
    let audio = &input[audio_index]["content"][0];
    assert_eq!(audio["type"], "input_audio");
    let data = audio["audio_url"]
        .as_str()
        .unwrap()
        .strip_prefix("data:audio/wav;base64,")
        .unwrap();
    assert_ne!(data, original);
    let clip = base64::engine::general_purpose::STANDARD
        .decode(data)
        .unwrap();
    assert!(clip.starts_with(b"RIFF") && clip[8..12] == *b"WAVE");
    assert_eq!(u32::from_le_bytes(clip[24..28].try_into().unwrap()), 16000);
    let samples = clip.windows(4).position(|v| v == b"data").unwrap() + 8;
    assert_eq!(clip.len() - samples, 1600); // 50ms, mono, 16kHz, 16-bit
    assert_eq!(next.to_string().matches(data).count(), 1);
}
