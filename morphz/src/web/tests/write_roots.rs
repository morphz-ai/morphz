use super::*;

async fn submit(
    state: &Arc<AppState>,
    typed: bool,
    operator: bool,
    id: &str,
    roots: Option<Value>,
) -> (StatusCode, Value) {
    let mut headers = gateway_headers(Some("principal-web-test"));
    if operator {
        headers.insert(
            "x-morphz-operator-token",
            "dashboard-secret".parse().unwrap(),
        );
    }
    let session = Path("roots-http".to_string());
    let response = if typed {
        let mut body = json!({"io_version":"1","client_message_id":id,
            "message":{"format":{"id":"morphz.chat","version":"1"},"content":{"encoding":"utf8","value":"test"}}});
        if let Some(paths) = roots {
            body["activation"] = json!({"write_roots":paths});
        }
        session_io_http::send(
            State(state.clone()),
            session,
            headers,
            axum::body::Body::from(body.to_string()),
        )
        .await
    } else {
        let mut body = json!({"client_message_id":id,"text":"test","dispatch_mode":"parallel"});
        if let Some(paths) = roots {
            body["write_roots"] = paths;
        }
        handle_send_message(
            State(state.clone()),
            session,
            headers,
            Query(AuthQuery::default()),
            Json(serde_json::from_value(body).unwrap()),
        )
        .await
        .into_response()
    };
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 65536)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

#[tokio::test]
async fn write_roots_http_is_optional_operator_only_bounded_and_idempotent() {
    let db = TempSqliteDb::new().unwrap();
    let (mut state, runtime) = test_state_at_with_workers(db.path(), true).await;
    let session = runtime
        .ensure_session(crate::memory::NewSession {
            id: "roots-http".into(),
            agent_id: runtime.identity().agent_id.clone(),
            context_id: runtime.identity().context_id.clone(),
            title: "Roots".into(),
            parent_session_id: None,
            mount_kind: crate::memory::SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let host = Arc::get_mut(&mut state).unwrap();
    host.gateway_token = Some("gateway-secret".into());
    host.auth_token = Some("dashboard-secret".into());
    host.identity.mode = ServerIdentityMode::TrustedGateway;
    let dir = tempfile::tempdir().unwrap();
    let paths = json!([dir.path()]);
    for typed in [false, true] {
        let plain = format!("plain-{typed}");
        let (status, old) = submit(&state, typed, false, &plain, None).await;
        assert!(status.is_success(), "{old}");
        assert!(old.get("write_lease").is_none());
        let (status, empty) = submit(&state, typed, false, &plain, Some(json!([]))).await;
        assert!(status.is_success(), "{empty}");
        assert_eq!(old["event_id"], empty["event_id"]);
        let id = format!("scoped-{typed}");
        assert_eq!(
            submit(&state, typed, false, &id, Some(paths.clone()))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        for invalid in [
            json!(["."]),
            json!([dir.path(), dir.path()]),
            json!([db.path()]),
            json!([dir.path().join("missing")]),
        ] {
            let (status, body) = submit(&state, typed, true, &id, Some(invalid)).await;
            assert!(status.is_client_error(), "{body}");
        }
        let (status, new) = submit(&state, typed, true, &id, Some(paths.clone())).await;
        assert!(status.is_success(), "{new}");
        assert_eq!(new["write_lease"]["revision"], 1);
        let lease_id = new["write_lease"]["id"].as_str().unwrap();
        let lease = runtime
            .get_owned_capability_lease(lease_id, "principal-web-test")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(lease.session_id, session.id());
        let recovered = handle_get_session_message_by_client_id(
            State(state.clone()),
            Path((session.id().to_owned(), id.clone())),
            gateway_headers(Some("principal-web-test")),
            Query(SessionMessageRead {
                include_write_lease: true,
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(recovered.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(recovered.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["write_lease"]["id"], lease.id);
        assert_eq!(body["write_lease"]["requested"], lease.requested);
        assert_eq!(
            lease.thread_id,
            crate::memory::stable_thread_id(new["event_id"].as_str().unwrap())
        );
        assert_eq!(
            lease.requested["write_roots"],
            json!([dir.path().canonicalize().unwrap()])
        );
        let moved = dir.path().with_extension("moved");
        std::fs::rename(dir.path(), &moved).unwrap();
        let (status, replay) = submit(&state, typed, true, &id, Some(paths.clone())).await;
        std::fs::rename(&moved, dir.path()).unwrap();
        assert!(status.is_success(), "{replay}");
        assert_eq!(new["write_lease"], replay["write_lease"]);
        let (status, conflict) = submit(&state, typed, true, &id, None).await;
        assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    }
}
