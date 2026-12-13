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

use crate::memory::cognitive_snapshot::{Collection, Directory, Scope};

async fn authorized_origin(store: &SqliteStore) -> Scope {
    store
        .ensure_principal(NewPrincipal {
            id: "owner".into(),
            provider_id: "test".into(),
            assurance: "test".into(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("origin", "owner")
        .await
        .unwrap();
    Scope {
        context_id: "parent".into(),
        session_id: "origin".into(),
        principal_id: "owner".into(),
    }
}

async fn message(store: &SqliteStore, id: &str) {
    store.append(Event::new(id.into(),"User".into(),TYPE_USER_MESSAGE.into(),"chat/user_message".into(),
        json!({"context_id":"parent","session_id":"origin","principal_id":"owner","text":format!("SECRET-{id}")}).as_object().unwrap().clone()
    )).await.unwrap();
}

#[tokio::test]
async fn snapshot_directory_is_stable_reusable_and_revocable() {
    let (dir, store, engine) = fixture().await;
    let scope = authorized_origin(&store).await;
    message(&store, "one").await;
    message(&store, "two").await;
    engine.apply_context_transaction("parent","origin","(context-tx (base-version 0) (derive f (from one) (fact secret-frame)) (create g (fact another)) (relate f supports g))").await.unwrap();
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await.unwrap().sequence,
        [],
        [],
    );
    let first = engine
        .capture_cognitive_snapshot(&scope, &view, "first")
        .await
        .unwrap();
    let second = engine
        .capture_cognitive_snapshot(&scope, &view, "second")
        .await
        .unwrap();
    assert_ne!(first.snapshot_id, second.snapshot_id);
    assert_eq!(first.manifest_digest, second.manifest_digest);
    let id = &first.snapshot_id;
    let mut page = Directory {
        snapshot_id: id.clone(),
        collection: Collection::Inbox,
        limit: 1,
        cursor: None,
    };
    let p1 = store.list_cognitive_snapshot(&scope, &page).await.unwrap();
    assert_eq!(p1.items.len(), 1);
    let raw = serde_json::to_string(&p1).unwrap();
    assert!(raw.contains("one"));
    assert!(!raw.contains("SECRET"));
    page.cursor = Some(p1.next_cursor.unwrap());
    message(&store, "late").await;
    assert!(engine
        .capture_cognitive_snapshot(&scope, &view, "third")
        .await
        .unwrap_err()
        .to_string()
        .contains("VIEW_CHANGED"));
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 1) (reason update) (retire one) (revise f (fact changed)))",
        )
        .await
        .unwrap();
    assert_eq!(
        engine
            .capture_cognitive_snapshot(&scope, &view, "first")
            .await
            .unwrap(),
        first
    );
    store.pool().close().await;
    let db = SqliteStore::new(dir.path().join("fork.db").to_str().unwrap())
        .await
        .unwrap();
    let p2 = db.list_cognitive_snapshot(&scope, &page).await.unwrap();
    assert_eq!(p2.next_cursor, None);
    assert!(serde_json::to_string(&p2).unwrap().contains("two"));
    page.collection = Collection::Mind;
    assert!(db.list_cognitive_snapshot(&scope, &page).await.is_err());
    page.cursor = None;
    let m = db.list_cognitive_snapshot(&scope, &page).await.unwrap();
    assert!(
        matches!(&m.items[0],crate::memory::cognitive_snapshot::Member::Frame{id,revision:1,..} if id=="f")
    );
    assert!(!serde_json::to_string(&m).unwrap().contains("secret-frame"));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM cognitive_manifest_members")
            .fetch_one(db.pool())
            .await
            .unwrap(),
        5
    );
    let other = Scope {
        principal_id: "other".into(),
        ..scope.clone()
    };
    assert!(db.read_cognitive_snapshot(&other, id).await.is_err());
    db.release_cognitive_snapshot(&scope, id).await.unwrap();
    db.release_cognitive_snapshot(&scope, id).await.unwrap();
    assert!(db.read_cognitive_snapshot(&scope, id).await.is_err());
    page.snapshot_id = second.snapshot_id.clone();
    assert!(db.list_cognitive_snapshot(&scope, &page).await.is_ok());
    sqlx::query(
        "UPDATE session_principal_bindings SET unbound_at=bound_at WHERE principal_id='owner'",
    )
    .execute(db.pool())
    .await
    .unwrap();
    assert!(db.list_cognitive_snapshot(&scope, &page).await.is_err());
    assert!(db
        .read_cognitive_snapshot(&scope, &second.snapshot_id)
        .await
        .is_err());
    db.bind_session_principal("origin", "owner").await.unwrap();
    assert!(db
        .read_cognitive_snapshot(&scope, &second.snapshot_id)
        .await
        .is_err());
}

#[tokio::test]
async fn tool_snapshot_requires_trusted_scope_and_is_idempotent_per_call() {
    use crate::tool::*;
    let (_dir, store, engine) = fixture().await;
    authorized_origin(&store).await;
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 0) (create f (fact foo)))",
        )
        .await
        .unwrap();
    let tool = crate::context_tools::ContextSnapshotTool(Arc::new(engine));
    let capture = r#"{"op":"capture","scope":"current_session"}"#;
    assert!(tool.execute(capture).await.is_err());
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await.unwrap().sequence,
        [],
        [],
    );
    let route = ToolCausalRoute {
        activation_id: "a".into(),
        thread_id: "t".into(),
        root_turn_id: "r".into(),
        trigger_event_id: "e".into(),
        trigger_sequence: 1,
        model_attempt_id: Some("m".into()),
    };
    store.append(Event::new("call_m".into(),"Agent-Morphz".into(),crate::event::TYPE_AGENT_CALL.into(),"chat/assistant_call".into(),
        json!({"context_id":"parent","session_id":"origin","tool_calls":[{"id":"1","name":"context_snapshot"}]}).as_object().unwrap().clone()
    )).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM session_projections WHERE event_id='call_m'"
        )
        .fetch_one(store.pool())
        .await
        .unwrap(),
        1
    );
    let exec = |call: &str, args: &'static str| {
        CURRENT_LOGICAL_CALL_ID.scope(call.to_string(), tool.execute(args))
    };
    let run = async {
        assert!(exec(
            "1",
            r#"{"op":"capture","scope":"current_session","context_id":"other"}"#
        )
        .await
        .is_err());
        let receipt = exec("1", capture).await.unwrap();
        assert_eq!(receipt, exec("1", capture).await.unwrap());
        assert_ne!(receipt, exec("2", capture).await.unwrap());
        message(&store, "concurrent").await;
        assert!(exec("3", capture)
            .await
            .unwrap_err()
            .to_string()
            .contains("VIEW_CHANGED"));
    };
    CURRENT_SESSION_ID
        .scope(
            "origin".into(),
            CURRENT_CONTEXT_ID.scope(
                "parent".into(),
                CURRENT_PRINCIPAL_ID.scope(
                    Some("owner".into()),
                    CURRENT_CAUSAL_ROUTE.scope(
                        Some(route),
                        CURRENT_CONTEXT_VIEW_MANIFEST.scope(Some(Arc::new(view)), run),
                    ),
                ),
            ),
        )
        .await;
}
