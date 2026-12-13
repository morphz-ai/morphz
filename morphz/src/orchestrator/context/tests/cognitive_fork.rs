use super::*;

pub(super) async fn fixture() -> (TempDir, Arc<SqliteStore>, ContextEngine) {
    let dir = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(dir.path().join("fork.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent".into(),
                title: "agent".into(),
                root_context_id: "parent".into(),
            },
            NewCognitiveContext {
                id: "parent".into(),
                agent_id: "agent".into(),
                title: "parent".into(),
            },
            NewSession {
                id: "origin".into(),
                context_id: "parent".into(),
                agent_id: "agent".into(),
                parent_session_id: None,
                title: "origin".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let engine = engine_for(&store);
    (dir, store, engine)
}

fn engine_for(store: &Arc<SqliteStore>) -> ContextEngine {
    ContextEngine::new(store.clone(), OrchestratorConfig::default())
        .with_context_store(store.clone())
        .with_session_store(store.clone())
        .with_session_projection_store(store.clone())
        .with_recall_projection_store(store.clone())
}

#[tokio::test]
async fn pinned_mind_seek_replays_from_genesis_or_the_preceding_checkpoint() {
    let (dir, store, engine) = fixture().await;
    let mut captures = Vec::new();
    for (version, op) in [
        "(create f (fact v1))",
        "(checkpoint first)",
        "(revise f (fact v3))",
        "(revise f (fact v4)) (checkpoint later)",
    ]
    .iter()
    .enumerate()
    {
        engine
            .apply_context_transaction(
                "parent",
                "origin",
                &format!("(context-tx (base-version {version}) {op})"),
            )
            .await
            .unwrap();
        let head = store
            .get_context_state_head("parent")
            .await
            .unwrap()
            .unwrap();
        let seq = store.event_tail_checkpoint().await.unwrap().sequence;
        captures.push((head, seq));
    }
    drop(engine);
    store.pool().close().await;
    let reopened = Arc::new(
        SqliteStore::new(dir.path().join("fork.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = engine_for(&reopened);
    let (captured, seq) = &captures[2];
    assert_eq!(
        reopened
            .get_latest_context_snapshot("parent")
            .await
            .unwrap()
            .unwrap()
            .revision,
        4
    );
    assert_eq!(
        reopened
            .get_context_snapshot_at_or_before("parent", 3)
            .await
            .unwrap()
            .unwrap()
            .revision,
        2
    );
    for (i, expected) in [
        (0, "(fact v1)"),
        (1, "(fact v1)"),
        (2, "(fact v3)"),
        (3, "(fact v4)"),
    ] {
        let state = engine
            .resolve_captured_mind(&captures[i].0, captures[i].1)
            .await
            .unwrap();
        assert_eq!(state.frames[0].body, expected);
        assert_eq!(state.version, i as u64 + 1);
    }
    assert!(engine
        .resolve_captured_mind(captured, seq - 1)
        .await
        .is_err());
    let mut corrupt = captured.clone();
    corrupt.state_hash.push('x');
    assert!(engine.resolve_captured_mind(&corrupt, *seq).await.is_err());
    corrupt = captured.clone();
    corrupt.head_event_id = captures[3].0.head_event_id.clone();
    assert!(engine.resolve_captured_mind(&corrupt, *seq).await.is_err());
}
