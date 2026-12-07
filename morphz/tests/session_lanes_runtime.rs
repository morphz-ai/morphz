//! Isolated real Runtime/Session IO/scheduler contract. Model replies are
//! scripted; no business task or external Provider is used.
use morphz::{
    config::AppConfig,
    lane::TimelineScope,
    llm::{Client, Message, Response, ToolDefinition},
    memory::{NewSession, QueryFilter, SessionMountKind},
    runtime::MorphzRuntime,
    session_io::{Limits, Request},
};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

struct Model {
    inputs: Mutex<Vec<Vec<Message>>>,
    started: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
}
impl Default for Model {
    fn default() -> Self {
        Self {
            inputs: Mutex::new(Vec::new()),
            started: tokio::sync::Semaphore::new(0),
            release: tokio::sync::Semaphore::new(0),
        }
    }
}
#[async_trait::async_trait]
impl Client for Model {
    async fn create_completion(
        &self,
        messages: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        self.inputs.lock().unwrap().push(messages);
        self.started.add_permits(1);
        self.release.acquire().await.unwrap().forget();
        Ok(Response {
            content: "TEST lane result".into(),
            tool_calls: vec![],
        })
    }
}
fn request(id: &str, lane: Option<(&str, bool)>, parallel: bool) -> Request {
    let mut value = json!({"io_version":"1","client_message_id":id,
        "message":{"format":{"id":"morphz.chat","version":"1"},"content":{"encoding":"utf8","value":"TEST question about the selected phrase"}},
        "activation":{"dispatch_mode":if parallel {"parallel"} else {"interrupt"}}});
    if let Some((lane, first)) = lane {
        value["lane"] = if first {
            json!({"id":lane,"source":{"key":"source:runtime-fixture","title":"TEST source","text":"Original selected phrase","locator":{"kind":"test-snapshot"}},"publish_to_session":false})
        } else {
            json!({"id":lane})
        };
    }
    Request::parse(value.to_string().as_bytes(), &Limits::default()).unwrap()
}
async fn arrived(model: &Model, count: u32) {
    tokio::time::timeout(Duration::from_secs(20), model.started.acquire_many(count))
        .await
        .expect("parallel inputs must reach independent Evaluations")
        .unwrap()
        .forget();
}
async fn reply(runtime: &MorphzRuntime, root: &str) {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if !runtime
                .query_events(QueryFilter {
                    root_turn_id: Some(root.into()),
                    topic: Some("chat/reply".into()),
                    latest_k: Some(1),
                    ..Default::default()
                })
                .await
                .unwrap()
                .is_empty()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("scripted Evaluation for {root} did not publish its reply"));
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_lanes_keep_native_context_and_main_interrupt_ownership() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.permissions.workspace_root = directory.path().to_string_lossy().into_owned();
    config.background_task.artifact_dir = directory
        .path()
        .join("artifacts")
        .to_string_lossy()
        .into_owned();
    let model = Arc::new(Model::default());
    let runtime = MorphzRuntime::builder(config, model.clone())
        .database_path(directory.path().join("runtime.sqlite").to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "lane-runtime".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "TEST lanes".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let principal = &runtime.identity().principal_id;
    let a = request("lane-a", Some(("lane-a", true)), true);
    let b = request("lane-b", Some(("lane-b", true)), true);
    let (a, b) = tokio::join!(
        session.send_io_as_principal(a.clone(), principal),
        session.send_io_as_principal(b, principal)
    );
    let a = a.unwrap();
    let b = b.unwrap();
    arrived(&model, 2).await;
    let prompts = model
        .inputs
        .lock()
        .unwrap()
        .iter()
        .flatten()
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        prompts.contains("lane-id") && prompts.contains("lane-a") && prompts.contains("lane-b")
    );
    model.release.add_permits(2);
    tokio::join!(reply(&runtime, &a.id), reply(&runtime, &b.id));
    for (id, root) in [("lane-a", &a.id), ("lane-b", &b.id)] {
        let page = runtime
            .query_scoped_session_timeline(
                session.id(),
                Some(principal),
                &TimelineScope::Lane { id: id.into() },
                None,
                20,
                true,
            )
            .await
            .unwrap();
        assert_eq!(page.len(), 2);
        assert!(page.iter().all(|item| &item.root_turn_id == root));
    }
    assert_eq!(
        session
            .send_io_as_principal(request("lane-a", Some(("lane-a", true)), true), principal)
            .await
            .unwrap()
            .id,
        a.id,
        "retry must retain the native receipt"
    );
    let next = session
        .send_io_as_principal(
            request("lane-a-next", Some(("lane-a", false)), true),
            principal,
        )
        .await
        .unwrap();
    arrived(&model, 1).await;
    let main = session
        .send_io_as_principal(request("main-input", None, false), principal)
        .await
        .unwrap();
    arrived(&model, 1).await;
    let active = runtime
        .session_thread_by_root(session.id(), &next.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        active.lifecycle.as_str(),
        "open",
        "a main interrupt must not cancel an independent lane"
    );
    model.release.add_permits(2);
    tokio::join!(reply(&runtime, &next.id), reply(&runtime, &main.id));
    let main_page = runtime
        .query_scoped_session_timeline(
            session.id(),
            Some(principal),
            &TimelineScope::Main,
            None,
            20,
            true,
        )
        .await
        .unwrap();
    assert_eq!(main_page.len(), 2);
    assert!(main_page.iter().all(|item| item.root_turn_id == main.id));
    let a_page = runtime
        .query_scoped_session_timeline(
            session.id(),
            Some(principal),
            &TimelineScope::Lane {
                id: "lane-a".into(),
            },
            None,
            20,
            true,
        )
        .await
        .unwrap();
    assert_eq!(a_page.len(), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lane_http_history_live_stream_and_reconnect_keep_bodies_in_their_native_scope() {
    use morphz::web::{Server, ServerDefaults};
    let directory = tempfile::tempdir().unwrap();
    let mut config = AppConfig::default();
    config.permissions.workspace_root = directory.path().to_string_lossy().into_owned();
    config.background_task.artifact_dir = directory
        .path()
        .join("artifacts")
        .to_string_lossy()
        .into_owned();
    let model = Arc::new(Model::default());
    let runtime = MorphzRuntime::builder(config, model.clone())
        .database_path(directory.path().join("runtime.sqlite").to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "lane-http".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "TEST lane transport".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let principal = &runtime.identity().principal_id;
    let server = Server::new(
        runtime.clone(),
        ServerDefaults {
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
        },
    );
    let reservation = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reservation.local_addr().unwrap().to_string();
    drop(reservation);
    let url = format!("http://{address}");
    let handle = tokio::spawn(async move {
        server
            .start_with_dashboard_token(&address, Some("lane-test-token".into()))
            .await
            .unwrap()
    });
    let client = reqwest::Client::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if client
                .get(format!("{url}/api/session-io/capabilities"))
                .bearer_auth("lane-test-token")
                .send()
                .await
                .is_ok()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let a = session
        .send_io_as_principal(request("lane-a", Some(("lane-a", true)), true), principal)
        .await
        .unwrap();
    let b = session
        .send_io_as_principal(request("lane-b", Some(("lane-b", true)), true), principal)
        .await
        .unwrap();
    arrived(&model, 2).await;
    let base = format!("{url}/api/sessions/{}", session.id());
    async fn json(client: &reqwest::Client, url: String) -> serde_json::Value {
        client
            .get(url)
            .bearer_auth("lane-test-token")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    let listed_all = json(&client, format!("{base}/lanes?limit=20")).await;
    assert_eq!(listed_all["items"].as_array().unwrap().len(), 2);
    let detail_a = json(&client, format!("{base}/lanes/lane-a")).await;
    assert_eq!(detail_a["lane"]["id"], "lane-a");
    assert_eq!(detail_a["source"]["key"], "source:runtime-fixture");

    let main = json(
        &client,
        format!("{base}/events?lane=main&conversation_only=true&limit=20"),
    )
    .await;
    assert_eq!(
        main["events"],
        json!([]),
        "main conversation must not read hidden lane bodies"
    );
    let page = json(
        &client,
        format!("{base}/timeline?lane=lane-a&text_only=true&limit=20"),
    )
    .await;
    assert_eq!(page["entries"].as_array().unwrap().len(), 1);
    assert_eq!(page["entries"][0]["root_turn_id"], a.id);
    let raw = json(&client, format!("{base}/events?lane=lane-a&limit=50")).await;
    assert!(!raw.to_string().contains(&b.id));
    let head = json(&client, format!("{base}/events?head_only=true")).await;
    assert!(
        head.get("events")
            .is_none_or(|events| events.as_array().unwrap().is_empty()),
        "metadata head must not materialize Event bodies"
    );
    let io = json(&client, format!("{base}/io/events?lane=lane-a")).await;
    assert!(io.to_string().contains(&a.id));
    assert!(!io.to_string().contains(&b.id));
    let missing = client
        .get(format!("{base}/timeline?lane=unavailable"))
        .bearer_auth("lane-test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);
    async fn until(response: &mut reqwest::Response, needle: &str) -> String {
        let mut body = String::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while !body.contains(needle) {
                let bytes = response.chunk().await.unwrap().expect("stream ended early");
                body.push_str(&String::from_utf8_lossy(&bytes));
                assert!(body.len() <= 64 * 1024, "bounded fixture SSE body");
            }
        })
        .await
        .unwrap_or_else(|_| panic!("scoped SSE missing {needle}; received: {body}"));
        body
    }
    let mut stream = client
        .get(format!("{base}/io/stream?lane=lane-a"))
        .bearer_auth("lane-test-token")
        .send()
        .await
        .unwrap();
    let opened = until(&mut stream, "stream.opened").await;
    assert!(opened.contains("\"inputId\":\"lane-a\""));
    assert!(opened.contains("\"phase\":\"model\""));
    assert!(!opened.contains(&b.id));
    runtime
        .publish(morphz::event::Event::new(
            "fixture-reasoning-before-text".into(),
            "TEST".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            serde_json::from_value(json!({
                "context_id":runtime.identity().context_id,
                "session_id":session.id(),
                "root_turn_id":a.id,
                "state":"reasoning",
                "terminal":false,
                "detail":"PRIVATE_DIAGNOSTIC_SENTINEL",
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
    let thinking = until(&mut stream, "\"phase\":\"reasoning\"").await;
    assert!(!thinking.contains("PRIVATE_DIAGNOSTIC_SENTINEL"));
    assert!(!thinking.contains(&b.id));
    let draft = |root: &str, attempt: &str, kind: &str, text: &str| {
        morphz::event::Event::new(format!("fixture-{attempt}-{kind}"),"TEST".into(),"agent_call".into(),"runtime/model_stream".into(),serde_json::from_value(json!({"context_id":runtime.identity().context_id,"session_id":session.id(),"root_turn_id":root,"model_attempt_id":attempt,"stream":{"kind":kind,"text":text}})).unwrap())
    };
    for (root, attempt, text) in [
        (&a.id, "a-transport", "LANE_A_ONLY"),
        (&b.id, "b-transport", "LANE_B_ONLY"),
    ] {
        runtime
            .publish(draft(root, attempt, "started", ""))
            .await
            .unwrap();
        runtime
            .publish(draft(root, attempt, "text_delta", text))
            .await
            .unwrap();
    }
    let delivered = until(&mut stream, "LANE_A_ONLY").await;
    assert!(!delivered.contains("LANE_B_ONLY"));
    drop(stream);
    let mut resumed = client
        .get(format!("{base}/io/stream?lane=lane-a"))
        .bearer_auth("lane-test-token")
        .send()
        .await
        .unwrap();
    let snapshot = until(&mut resumed, "LANE_A_ONLY").await;
    assert!(snapshot.contains("\"snapshot\":true"));
    assert!(snapshot.contains("\"phase\":\"reasoning\""));
    assert!(!snapshot.contains("LANE_B_ONLY"));
    let mut main_stream = client
        .get(format!("{base}/io/stream?lane=main"))
        .bearer_auth("lane-test-token")
        .send()
        .await
        .unwrap();
    let main_snapshot = until(&mut main_stream, "stream.opened").await;
    assert!(
        !main_snapshot.contains("LANE_A_ONLY")
            && !main_snapshot.contains("LANE_B_ONLY")
            && !main_snapshot.contains("laneActivity")
    );
    drop(main_stream);
    model.release.add_permits(2);
    let settled = until(&mut resumed, "\"phase\":\"settled\"").await;
    assert!(!settled.contains(&b.id));
    drop(resumed);
    handle.abort();
}

#[test]
fn legacy_discussion_db_upgrades_with_io_history_idempotent_replay_and_reply_delivery() {
    let dir = tempfile::tempdir().unwrap();
    // A cloned Runtime or scheduler can still own live tasks after the outer
    // handle is dropped. End the whole old executor before rewriting its DB.
    let (principal, session_id, original_event_id) = {
        let old = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap();
        old.block_on(accept_legacy_fixture_input(dir.path()))
    };
    let upgraded = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    upgraded.block_on(check_legacy_discussion_upgrade(
        dir.path(),
        principal,
        session_id,
        original_event_id,
    ));
}

async fn accept_legacy_fixture_input(dir: &std::path::Path) -> (String, String, String) {
    let db_path = dir.join("legacy-discussion-upgrade.sqlite");
    let model = Arc::new(Model::default());
    let mut config = AppConfig::default();
    config.permissions.workspace_root = dir.to_string_lossy().into_owned();
    config.background_task.artifact_dir = dir.join("artifacts").to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, model.clone())
        .database_path(db_path.to_string_lossy())
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    let session = runtime
        .ensure_session(NewSession {
            id: "sess-upgrade".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            parent_session_id: None,
            title: "Upgrade".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let principal = runtime.identity().principal_id.clone();
    let accepted = session
        .send_io_as_principal(
            request("lane-upgrade", Some(("lane-upgrade", true)), true),
            &principal,
        )
        .await
        .unwrap();
    arrived(&model, 1).await;
    (principal, session.id().to_string(), accepted.id)
}

async fn check_legacy_discussion_upgrade(
    dir: &std::path::Path,
    principal: String,
    session_id: String,
    original_event_id: String,
) {
    use morphz::web::{Server, ServerDefaults};

    let db_path = dir.join("legacy-discussion-upgrade.sqlite");
    let db_str = db_path.to_str().unwrap().to_string();
    let raw_request_body = json!({
        "io_version": "1",
        "client_message_id": "lane-upgrade",
        "message": {
            "format": { "id": "morphz.chat", "version": "1" },
            "content": { "encoding": "utf8", "value": "TEST question about the selected phrase" }
        },
        "lane": {
            "id": "lane-upgrade",
            "source": {
                "key": "source:runtime-fixture",
                "title": "TEST source",
                "text": "Original selected phrase",
                "locator": { "kind": "test-snapshot" }
            },
            "publish_to_session": false
        },
        "activation": { "dispatch_mode": "parallel" }
    });

    // Phase 2: Rewrite the persisted SQLite DB into the exact legacy pre-Lane format
    // (session_discussions, discussion_id, events.payload.session_io.request.discussion,
    // legacy request_fingerprint, and an unfinished pending signal for reply recovery).
    {
        let pool = sqlx::SqlitePool::connect(&format!("sqlite://{db_str}"))
            .await
            .unwrap();
        let raw_payload: String = sqlx::query_scalar("SELECT payload FROM events WHERE id = ?")
            .bind(&original_event_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        let mut payload: serde_json::Value = serde_json::from_str(&raw_payload).unwrap();
        let obj = payload.as_object_mut().unwrap();
        if let Some(lane_val) = obj.remove("lane") {
            obj.insert("discussion".into(), lane_val);
        }
        let io = obj.get_mut("session_io").unwrap().as_object_mut().unwrap();
        let req_obj = io.get_mut("request").unwrap().as_object_mut().unwrap();
        let req_lane = req_obj.remove("lane").unwrap();
        req_obj.insert("discussion".into(), req_lane);
        io.insert(
            "request_fingerprint".into(),
            json!("legacy-discussion-fingerprint"),
        );
        sqlx::query("UPDATE events SET payload = ? WHERE id = ?")
            .bind(serde_json::to_string(&payload).unwrap())
            .bind(&original_event_id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE session_message_requests SET request_fingerprint = 'legacy-discussion-fingerprint' WHERE event_id = ?",
        )
        .bind(&original_event_id)
        .execute(&pool)
        .await
        .unwrap();
        // Ensure the turn is unfinished (no chat/reply, pending signal ready for post-upgrade delivery).
        sqlx::query("DELETE FROM events WHERE topic = 'chat/reply'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE thread_signals SET status = 'pending', claimed_at = NULL, acknowledged_at = NULL WHERE event_id = ?",
        )
        .bind(&original_event_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("DELETE FROM thread_activations WHERE root_turn_id = ?")
            .bind(&original_event_id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE threads SET status = 'open', updated_at = '2026-11-04T01:00:00Z' WHERE root_turn_id = ?",
        )
        .bind(&original_event_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "DELETE FROM schema_migrations WHERE version = '20261205_02_session_lane_payloads'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("DROP TRIGGER IF EXISTS project_thread_lane")
            .execute(&pool)
            .await
            .unwrap();
        for idx in [
            "idx_session_main_message_requests",
            "idx_lane_source_page",
            "idx_lane_operator_source_page",
            "idx_lane_session_page",
            "idx_lane_operator_session_page",
            "idx_lane_roots_scope",
            "idx_lane_timeline_page",
            "idx_lane_timeline_text_page",
            "idx_events_lane_page",
        ] {
            sqlx::query(&format!("DROP INDEX IF EXISTS {idx}"))
                .execute(&pool)
                .await
                .unwrap();
        }
        sqlx::query("ALTER TABLE session_lane_roots RENAME COLUMN lane_id TO discussion_id")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_lane_roots RENAME TO session_discussion_roots")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_lanes RENAME TO session_discussions")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_message_timeline RENAME COLUMN lane_id TO discussion_id")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_message_requests RENAME COLUMN lane_id TO discussion_id")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE events RENAME COLUMN lane_id TO discussion_id")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }

    // Phase 3: Boot the upgraded Runtime + HTTP Server against the legacy DB.
    let model = Arc::new(Model::default());
    model.release.add_permits(4);
    let mut config = AppConfig::default();
    config.permissions.workspace_root = dir.to_string_lossy().into_owned();
    config.background_task.artifact_dir = dir.join("artifacts").to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, model.clone())
        .database_path(&db_str)
        .build()
        .await
        .unwrap();
    runtime.start().await.unwrap();
    // Wait for the unfinished pre-upgrade discussion turn to deliver its reply after upgrade.
    reply(&runtime, &original_event_id).await;

    let server = Server::new(
        runtime.clone(),
        ServerDefaults {
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
        },
    );
    let reservation = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reservation.local_addr().unwrap().to_string();
    drop(reservation);
    let url = format!("http://{address}");
    let handle = tokio::spawn(async move {
        server
            .start_with_dashboard_token(&address, Some("upgrade-token".into()))
            .await
            .unwrap()
    });
    let client = reqwest::Client::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if client
                .get(format!("{url}/ready"))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    let base = format!("{url}/api/sessions/{session_id}");
    // 1. Lane detail opens cleanly.
    let detail: serde_json::Value = client
        .get(format!("{base}/lanes/lane-upgrade"))
        .bearer_auth("upgrade-token")
        .header("x-morphz-principal", &principal)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["lane"]["id"], "lane-upgrade");

    // 2. Session IO history (/io/events) contains BOTH the migrated original input message AND the delivered reply.
    let io_history: serde_json::Value = client
        .get(format!("{base}/io/events?lane=lane-upgrade"))
        .bearer_auth("upgrade-token")
        .header("x-morphz-principal", &principal)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let events = io_history["events"].as_array().unwrap();
    assert!(
        events
            .iter()
            .any(|e| e["event_id"] == original_event_id && e["type"] == "input.accepted"),
        "Session IO history must include the migrated legacy discussion input, got: {io_history}"
    );
    assert!(
        events.iter().any(|e| {
            e["type"] == "output.committed" && e.to_string().contains("TEST lane result")
        }),
        "Unfinished legacy discussion must deliver its reply after upgrade, got: {io_history}"
    );

    // 3. Replaying the exact same accepted command returns 200 duplicate receipt (NOT 409).
    let replay_resp = client
        .post(format!("{base}/io/messages"))
        .bearer_auth("upgrade-token")
        .header("x-morphz-principal", &principal)
        .json(&raw_request_body)
        .send()
        .await
        .unwrap();
    let replay_status = replay_resp.status();
    let replay_json: serde_json::Value = replay_resp.json().await.unwrap();
    assert_eq!(
        replay_status,
        reqwest::StatusCode::OK,
        "Replaying migrated request must return 200 duplicate, got {replay_status}: {replay_json}"
    );
    assert_eq!(replay_json["accepted"], true);
    assert_eq!(replay_json["event_id"], original_event_id);
    assert_eq!(replay_json["message_id"], original_event_id);

    // 4. Main lane stays isolated from the hidden lane's inputs and replies.
    let main_conversation: serde_json::Value = client
        .get(format!(
            "{base}/events?lane=main&conversation_only=true&limit=20"
        ))
        .bearer_auth("upgrade-token")
        .header("x-morphz-principal", &principal)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(main_conversation["events"], json!([]));
    let main_io: serde_json::Value = client
        .get(format!("{base}/io/events?lane=main"))
        .bearer_auth("upgrade-token")
        .header("x-morphz-principal", &principal)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(main_io["events"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["type"] != "input.accepted" && e["type"] != "output.committed"));

    handle.abort();
}
