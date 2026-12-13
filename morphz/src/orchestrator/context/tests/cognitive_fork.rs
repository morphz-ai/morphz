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

pub(super) fn parent_fence() -> crate::memory::cognitive_branch::ParentFence {
    crate::memory::cognitive_branch::ParentFence {
        thread: "caller".into(),
        root: "caller-root".into(),
        activation: "caller-act".into(),
    }
}
pub(super) const PARENT_THREAD:&str="INSERT INTO threads(id,agent_id,context_id,session_id,initiating_principal_id,root_turn_id,kind,status,executor_kind,created_at,updated_at)
            VALUES('caller','agent',$1,$2,'owner','caller-root','dialogue_turn','open','agent','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')";
pub(super) const PARENT_ACT:&str="INSERT INTO thread_activations(id,agent_id,context_id,session_id,initiating_principal_id,trigger_event_id,trigger_sequence,trigger_kind,root_turn_id,status,created_at,updated_at)
            VALUES('caller-act','agent',$1,$2,'owner','caller-trigger',1,'user_message','caller-root','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')";

pub(super) async fn authorized_origin(store: &SqliteStore) -> Scope {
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
    for sql in [PARENT_THREAD, PARENT_ACT] {
        sqlx::query(sql)
            .bind("parent")
            .bind("origin")
            .execute(store.pool())
            .await
            .unwrap();
    }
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
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM cognitive_manifest_members WHERE collection IN (0,1,2)"
        )
        .fetch_one(db.pool())
        .await
        .unwrap(),
        5
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM cognitive_manifest_members WHERE collection=3"
        )
        .fetch_one(db.pool())
        .await
        .unwrap(),
        1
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
        let help: serde_json::Value =
            serde_json::from_str(&exec("help", r#"{"op":"help"}"#).await.unwrap()).unwrap();
        let caps: serde_json::Value =
            serde_json::from_str(&exec("caps", r#"{"op":"capabilities"}"#).await.unwrap()).unwrap();
        assert_eq!(caps["protocol"], "cognitive_fork/v1");
        assert_eq!(
            caps["profiles"]["independent"]["network"],
            json!(["off", "pinned"])
        );
        assert!(caps.get("delegate").is_none());
        assert!(
            crate::orchestrator::context::cognitive_fork::Fork::parse(&help["delegate"])
                .unwrap()
                .is_some()
        );
        assert!(
            exec("bad", r#"{"op":"capabilities","scope":"current_session"}"#)
                .await
                .is_err()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_snapshots")
                .fetch_one(store.pool())
                .await
                .unwrap(),
            0
        );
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

use crate::orchestrator::context::cognitive_fork::{Execution, InitialContext, Patch, Selection};

#[tokio::test]
async fn frozen_projection_is_independent_of_later_membership_and_sources() {
    let (_dir, store, engine) = fixture().await;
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
    let receipt = engine
        .capture_cognitive_snapshot(&scope, &view, "freeze")
        .await
        .unwrap();
    let mut plan = InitialContext {
        snapshot_id: receipt.snapshot_id.clone(),
        mind: Selection::All { exclude: vec![] },
        inbox: Selection::Only {
            include: vec!["two".into(), "one".into()],
        },
        patch: Vec::new(),
    };
    let (_, a) = engine.project_snapshot(&scope, &plan).await.unwrap();
    assert_eq!(a.inbox[0].id, "one");
    assert_eq!(a.mind.frames[0].sources, ["fork_obs_1"]);
    message(&store, "later").await;
    engine.apply_context_transaction("parent","origin","(context-tx (base-version 1) (reason update) (retire one) (revise f (fact changed)) (relate g related f))").await.unwrap();
    for (has_e, has_f) in [(true, true), (true, false), (false, true), (false, false)] {
        plan.mind = Selection::All {
            exclude: if has_f { vec![] } else { vec!["f".into()] },
        };
        plan.inbox = Selection::Only {
            include: if has_e { vec!["one".into()] } else { vec![] },
        };
        let (_, group) = engine.project_snapshot(&scope, &plan).await.unwrap();
        assert_eq!(group.inbox.len(), usize::from(has_e));
        assert_eq!(group.mind.frames.len(), 1 + usize::from(has_f));
        assert_eq!(group.mind.relations.len(), usize::from(has_f));
        assert_eq!(group.pruned_edges.len(), usize::from(!has_f));
        if has_f {
            assert_eq!(group.mind.frames[0].body, "(fact secret-frame)");
            assert_eq!(group.mind.frames[0].sources.len(), usize::from(has_e));
        }
        let text = serde_json::to_string(&group.mind).unwrap();
        for secret in ["one", "later", "changed", "origin", "owner"] {
            assert!(!text.contains(secret), "{text}");
        }
    }
    for invalid in [
        vec!["later".into()],
        vec!["f".into()],
        vec!["one".into(), "one".into()],
    ] {
        plan.inbox = Selection::Only { include: invalid };
        assert!(engine.project_snapshot(&scope, &plan).await.is_err());
    }
    plan.inbox = Selection::All { exclude: vec![] };
    sqlx::query(
        "DELETE FROM cognitive_manifest_members WHERE digest=$1 AND collection=2 AND ordinal=0",
    )
    .bind(&receipt.manifest_digest)
    .execute(store.pool())
    .await
    .unwrap();
    assert!(engine.project_snapshot(&scope, &plan).await.is_err());
}

#[test]
fn branch_patch_is_ordered_typed_and_all_or_nothing() {
    use crate::orchestrator::context::cognitive_fork::Projection;
    let parent = MindState::default();
    let mut plan: InitialContext = serde_json::from_value(json!({
    "snapshot_id":"snap","mind":{"base":"only","include":[]},"inbox":{"base":"all"},
    "patch":[
        {"op":"add_frame","id":"a","body":"(fact first)"},
        {"op":"add_frame","id":"b","body":"(fact second)"},
        {"op":"relate","from":"a","type":"supports","to":"b"},
        {"op":"replace_frame","id":"a","expected_revision":1,"body":"(fact third)"},
        {"op":"append_observation","text":"hello"}
    ]}))
    .unwrap();
    let project = |p: &InitialContext| Projection::compile(&parent, &[], p);
    let valid = project(&plan).unwrap();
    assert_eq!(valid.mind.frames[0].revision, 2);
    assert_eq!(valid.mind.frames[0].body, "(fact third)");
    assert_eq!(valid.mind.relations.len(), 1);
    assert_eq!(valid.simulated, ["hello"]);
    assert_eq!(valid.constructed.len(), 2);
    for illegal in [
        plan.patch[0].clone(),
        plan.patch[2].clone(),
        plan.patch[3].clone(),
        Patch::AddFrame {
            id: "c".into(),
            body: "(a (retire b))".into(),
        },
        Patch::Relate {
            from: "a".into(),
            relation: "supports".into(),
            to: "missing".into(),
        },
        Patch::RemoveFrame {
            id: "missing".into(),
        },
    ] {
        plan.patch.push(illegal);
        assert!(project(&plan).is_err());
        assert!(parent.frames.is_empty());
        plan.patch.pop();
    }
    plan.patch.push(Patch::Unrelate {
        from: "a".into(),
        relation: "supports".into(),
        to: "b".into(),
    });
    assert!(project(&plan).unwrap().mind.relations.is_empty());
    plan.patch.pop();
    plan.patch.push(Patch::RemoveFrame { id: "b".into() });
    assert_eq!(project(&plan).unwrap().pruned_edges.len(), 1);
    plan.patch.push(plan.patch[1].clone());
    assert!(project(&plan).is_err());
    assert!(
        serde_json::from_value::<Execution>(json!({"profile":"sealed","network":"off"})).is_err()
    );
    assert!(serde_json::from_value::<Selection>(json!({"base":"all","include":[]})).is_err());
}

#[test]
fn cognitive_fork_delegate_contract_distinguishes_legacy_presence_from_defaults() {
    use crate::orchestrator::context::cognitive_fork::Fork;
    let legacy = json!({"task":"k","context_scope":"current_session"});
    assert_eq!(Fork::parse(&legacy).unwrap(), None);
    let mut request = json!({"task":"k","execution":{"profile":"sealed"},"initial_context":{
        "snapshot_id":"s","mind":{"base":"all"},"inbox":{"base":"only","include":[]}}});
    let fork = Fork::parse(&request).unwrap().unwrap();
    assert!(matches!(fork.execution, Execution::Sealed {}));
    for bad in [
        "execution",
        "initial_context",
        "model",
        "reasoning_effort",
        "mode",
        "success_when",
        "context_scope",
    ] {
        let mut invalid = request.clone();
        invalid[bad] = json!(null);
        assert!(Fork::parse(&invalid).is_err());
    }
    request["context_scope"] = json!("current_session");
    assert!(Fork::parse(&request).is_err());
    let id = |call| {
        Fork::command_id("parent", "origin", "owner", "activation", "attempt", call).unwrap()
    };
    assert_eq!(id("a"), id("a"));
    assert_ne!(id("a"), id("b"));
    assert_eq!(id("a").len(), 64);
    assert!(id("a").bytes().all(|c| c.is_ascii_hexdigit()));
}

async fn branch_request(
    store: &SqliteStore,
    engine: &ContextEngine,
) -> crate::memory::cognitive_branch::Commission {
    use crate::orchestrator::context::cognitive_fork::DelegatePlan;
    let scope = authorized_origin(store).await;
    message(store, "one").await;
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 0) (derive f (from one) (fact shared)))",
        )
        .await
        .unwrap();
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await.unwrap().sequence,
        [],
        [],
    );
    let snap = engine
        .capture_cognitive_snapshot(&scope, &view, "freeze")
        .await
        .unwrap();
    let plan = InitialContext {
        snapshot_id: snap.snapshot_id,
        mind: Selection::All { exclude: vec![] },
        inbox: Selection::All { exclude: vec![] },
        patch: vec![Patch::AppendObservation {
            text: "constructed".into(),
        }],
    };
    engine
        .prepare_branch(DelegatePlan {
            parent_route: parent_fence(),
            scope,
            context: plan,
            execution: Execution::Sealed {},
            task: "Read K".into(),
            success_when: None,
            model: None,
            reasoning_effort: None,
            mode: "attached".into(),
            command: "a".repeat(64),
            active_limit: 8,
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn delegate_private_snapshot_transfers_only_its_own_pin() -> Result<(), DynError> {
    let (_dir, store, engine) = fixture().await;
    let mut request = branch_request(&store, &engine).await;
    let owner = request.pinned.owner.clone();
    let explicit = request.plan.snapshot_id.clone();
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await?.sequence,
        [],
        [],
    );
    let scratch = engine
        .capture_cognitive_snapshot(&owner, &view, &format!("implicit:{}", request.command))
        .await?
        .snapshot_id;
    request.plan.snapshot_id = scratch.clone();
    request.pinned = store.read_cognitive_snapshot(&owner, &scratch).await?;
    let receipt = store.commission_cognitive_branch(&request).await?.receipt;
    assert!(store
        .read_cognitive_snapshot(&owner, &scratch)
        .await
        .is_err());
    assert!(store
        .read_cognitive_snapshot(&owner, &explicit)
        .await
        .is_ok());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_snapshots WHERE released=0")
            .fetch_one(store.pool())
            .await?,
        1
    );
    assert_eq!(
        store
            .commission_cognitive_branch(&request)
            .await?
            .receipt
            .environment_digest,
        receipt.environment_digest
    );
    assert_eq!(
        store
            .get_context_state(&receipt.context_id)
            .await?
            .unwrap()
            .state,
        request.state
    );
    Ok(())
}

#[tokio::test]
async fn handoff_fences_stale_parent_after_preflight() -> Result<(), DynError> {
    let (_dir, store, engine) = fixture().await;
    let mut req = branch_request(&store, &engine).await;
    for update in [
        "UPDATE threads SET status='cancelled'",
        "UPDATE threads SET status='open',generation=2",
        "UPDATE threads SET status='completed',generation=1",
    ] {
        sqlx::query(update).execute(store.pool()).await?;
        assert!(store
            .commission_cognitive_branch(&req)
            .await
            .unwrap_err()
            .to_string()
            .contains("Stale cognitive delegation route"));
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_branches")
                .fetch_one(store.pool())
                .await?,
            0
        );
    }
    req.mode = "detached".into();
    sqlx::query("UPDATE thread_activations SET status='completed'")
        .execute(store.pool())
        .await?;
    assert!(store
        .commission_cognitive_branch(&req)
        .await?
        .start
        .is_some());
    Ok(())
}

#[tokio::test]
async fn atomic_fork_rolls_back_last_write_and_replays_one_handoff() {
    let (_dir, store, engine) = fixture().await;
    let request = branch_request(&store, &engine).await;
    sqlx::query(
        "CREATE TRIGGER fail_fork_signal BEFORE INSERT ON thread_signals
       BEGIN SELECT RAISE(ABORT,'injected signal error'); END",
    )
    .execute(store.pool())
    .await
    .unwrap();
    let err = store
        .commission_cognitive_branch(&request)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("injected signal error"), "{err}");
    for table in [
        "cognitive_branches",
        "contextdb_forks",
        "contextdb_fork_nodes",
        "delegations",
        "cognitive_material",
        "cognitive_observations",
    ] {
        let count = sqlx::query_scalar::<_, i64>(&format!("SELECT count(*) FROM {table}"))
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(count, 0, "{table}");
    }
    sqlx::query("DROP TRIGGER fail_fork_signal")
        .execute(store.pool())
        .await
        .unwrap();
    let (a, b) = tokio::join!(
        store.commission_cognitive_branch(&request),
        store.commission_cognitive_branch(&request)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.receipt, b.receipt);
    assert_ne!(a.start.is_some(), b.start.is_some());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM thread_signals")
            .fetch_one(store.pool())
            .await
            .unwrap(),
        1
    );

    let ctx = &a.receipt.context_id;
    use crate::memory::cognitive_branch::{AuditKind, AuditRequest};
    let mut audit = AuditRequest {
        delegation_id: a.receipt.delegation_id.clone(),
        collection: AuditKind::Patch,
        limit: 1,
        cursor: None,
    };
    let mut altered = request.clone();
    altered.task = "changed".into();
    assert!(store.commission_cognitive_branch(&altered).await.is_err());
    let owner = &request.pinned.owner;
    store
        .release_cognitive_snapshot(owner, &request.plan.snapshot_id)
        .await
        .unwrap();
    let mut fresh = request.clone();
    let page = store.audit_cognitive_branch(owner, &audit).await.unwrap();
    assert_eq!(page.receipt, a.receipt);
    assert!(!page.items[0].to_string().contains("constructed"));
    assert!(page.items[0]["entry"]["text"]["digest"].is_string());
    audit.collection = AuditKind::Inbox;
    let page = store.audit_cognitive_branch(owner, &audit).await.unwrap();
    assert_eq!(page.items[0]["entry"]["id"], "one");
    assert_eq!(page.items[0]["selected"], true);
    audit.collection = AuditKind::Sources;
    let sources = store.audit_cognitive_branch(owner, &audit).await.unwrap();
    assert_eq!(sources.items[0]["entry"]["source"], "one");
    assert_eq!(sources.items[0]["entry"]["frame"], "f");
    assert_eq!(sources.items[0]["selected"], true);
    fresh.command = "b".repeat(64);
    assert!(store.commission_cognitive_branch(&fresh).await.is_err());
    assert_eq!(
        store
            .commission_cognitive_branch(&request)
            .await
            .unwrap()
            .receipt,
        a.receipt
    );
    assert_eq!(
        store.get_context_state(ctx).await.unwrap().unwrap().state,
        request.state
    );
    let record = store
        .get_latest_context_snapshot(ctx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        engine.decode_mind_anchor(ctx, &record).await.unwrap().0,
        request.state
    );
    assert!(store.cognitive_branch_policy(ctx).await.unwrap().is_some());
    let real = engine.find_event(ctx, "fork_obs_1").await.unwrap().unwrap();
    let simulated = engine.find_event(ctx, "fork_obs_2").await.unwrap().unwrap();
    assert_eq!(event_text(&real), "SECRET-one");
    assert_eq!(event_text(&simulated), "constructed");
    assert_eq!(simulated.actor, "Parent-Constructed-Material");
    assert!(!crate::event::is_input_event(&simulated));
    assert!(engine.find_event(ctx, "one").await.unwrap().is_none());
    let search = |query: &str, excluded: Vec<String>| RecallSearchRequest {
        context_id: ctx.clone(),
        query: query.into(),
        start_time: query
            .is_empty()
            .then_some(real.timestamp - chrono::Duration::seconds(1)),
        end_time: None,
        limit: 8,
        cursor: None,
        view_manifest: Some(ContextViewManifest::context_wide(
            ctx,
            0,
            real.sequence.unwrap(),
            excluded,
            [],
        )),
    };
    for q in ["secret", ""] {
        let hits = engine.search_recall(search(q, vec![])).await.unwrap();
        assert_eq!(hits.matches.len(), 1, "{hits:?}");
        assert_eq!(hits.matches[0].document_id, "fork_obs_1");
        assert!(hits.event_references.contains_key("fork_obs_1"));
        assert!(engine
            .search_recall(search(q, vec!["fork_obs_1".into()]))
            .await
            .unwrap()
            .matches
            .is_empty());
    }
    engine.audit_mind_projection(ctx).await.unwrap();
    assert!(engine.find_frame(ctx, "f").await.unwrap().is_some());
    sqlx::query(
        "UPDATE session_principal_bindings SET unbound_at=bound_at WHERE session_id='origin'",
    )
    .execute(store.pool())
    .await
    .unwrap();
    assert!(store.cognitive_branch_policy(ctx).await.is_err());
    assert!(store.audit_cognitive_branch(owner, &audit).await.is_err());
    assert!(engine.find_event(ctx, "fork_obs_1").await.is_err());
    assert!(engine.find_frame(ctx, "f").await.is_err());
    assert!(engine
        .search_recall(search("secret", vec![]))
        .await
        .is_err());
    assert!(store.commission_cognitive_branch(&request).await.is_err());
}

#[tokio::test]
async fn partial_manifest_collection_refills_on_recapture_and_expires_on_write() {
    let (_dir, store, engine) = fixture().await;
    let scope = authorized_origin(&store).await;
    let ops = (0..155)
        .map(|i| format!(" (create f{i} (fact v{i}))"))
        .collect::<String>();
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            &format!("(context-tx (base-version 0){ops})"),
        )
        .await
        .unwrap();
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await.unwrap().sequence,
        [],
        [],
    );
    let capture = |command| engine.capture_cognitive_snapshot(&scope, &view, command);
    let count = || {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_manifest_members")
            .fetch_one(store.pool())
    };
    let one = capture("one").await.unwrap();
    let two = capture("two").await.unwrap();
    assert_eq!(count().await.unwrap(), 155);
    assert!(store
        .release_cognitive_snapshot(
            &Scope {
                principal_id: "intruder".to_owned(),
                ..scope.clone()
            },
            &one.snapshot_id
        )
        .await
        .is_err());
    store
        .release_cognitive_snapshot(&scope, &one.snapshot_id)
        .await
        .unwrap();
    assert_eq!(count().await.unwrap(), 155);
    store
        .release_cognitive_snapshot(&scope, &two.snapshot_id)
        .await
        .unwrap();
    assert_eq!(count().await.unwrap(), 27);
    let three = capture("three").await.unwrap();
    assert_eq!(one.manifest_digest, three.manifest_digest);
    assert_eq!(count().await.unwrap(), 155);
    assert!(capture("two").await.is_err());
    sqlx::query("UPDATE cognitive_snapshots SET expires_at=0 WHERE id=$1")
        .bind(&three.snapshot_id)
        .execute(store.pool())
        .await
        .unwrap();
    assert!(store
        .read_cognitive_snapshot(&scope, &three.snapshot_id)
        .await
        .is_err());
    let four = capture("four").await.unwrap();
    assert_eq!(count().await.unwrap(), 155);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT owner FROM cognitive_manifest_pins")
            .fetch_all(store.pool())
            .await
            .unwrap(),
        vec![four.snapshot_id.clone()]
    );
    for expected in [27, 0, 0] {
        store
            .release_cognitive_snapshot(&scope, &four.snapshot_id)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap(), expected);
    }
}

#[tokio::test]
async fn independent_yao_node_restarts_with_two_private_edits_and_revokes() {
    use crate::memory::fork_workspace::{WorkspaceCall, WorkspaceOp::*, YaoProject};
    use crate::orchestrator::context::cognitive_fork::Network;
    let (dir, store, engine) = fixture().await;
    let mut req = branch_request(&store, &engine).await;
    let scope = req.pinned.owner.clone();
    let project = YaoProject {
        revision: "commit-9".into(),
        dependency_lock: "no-host".into(),
        source: "(eval (add input 0))".into(),
        tests: vec![(1, 2), (4, 5)],
    };
    let handle = store.register_fork_project(&scope, &project).await.unwrap();
    let mount = |network| Execution::Independent {
        workspace_ref: handle.clone(),
        network,
    };
    req.execution = mount(Network::Restricted);
    assert!(store.commission_cognitive_branch(&req).await.is_err());
    req.execution = mount(Network::Off);
    let a = store
        .commission_cognitive_branch(&req)
        .await
        .unwrap()
        .receipt;
    req.command = "b".repeat(64);
    let b = store
        .commission_cognitive_branch(&req)
        .await
        .unwrap()
        .receipt;
    req.command = "c".repeat(64);
    req.execution = Execution::Sealed {};
    let c = store
        .commission_cognitive_branch(&req)
        .await
        .unwrap()
        .receipt;
    let call = |r: &crate::memory::cognitive_branch::BranchReceipt, operation| WorkspaceCall {
        context_id: r.context_id.clone(),
        session_id: r.session_id.clone(),
        principal: scope.principal_id.clone(),
        command: "one".into(),
        operation,
    };
    let read = || Read {
        path: "main.yao".into(),
    };
    assert!(store
        .operate_fork_workspace(&call(&c, read()))
        .await
        .is_err());
    assert!(store
        .operate_fork_workspace(&call(
            &a,
            Read {
                path: "../other/main.yao".into()
            }
        ))
        .await
        .is_err());
    for (r, source) in [(&a, "(eval (add input 1))"), (&b, "(eval (sub input -1))")] {
        let run = |op| {
            let call = call(r, op);
            let store = &store;
            async move { store.operate_fork_workspace(&call).await.unwrap() }
        };
        assert_eq!(run(read()).await["result"], project.source);
        assert_eq!(
            run(Test {}).await["result"]["failed"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let edit = || Write {
            path: "main.yao".into(),
            expected_revision: 0,
            text: source.into(),
        };
        assert_eq!(run(edit()).await, run(edit()).await);
        assert_eq!(run(read()).await["revision"], 1);
        assert_eq!(run(read()).await["result"], source);
        assert!(run(Compile {}).await["result"]["compiled"].is_string());
        assert_eq!(run(Test {}).await["result"]["failed"], json!([]));
        assert_eq!(run(Patch {}).await["result"]["replace_with"], source);
        assert!(store
            .operate_fork_workspace(&call(
                r,
                Write {
                    path: "main.yao".into(),
                    expected_revision: 0,
                    text: "changed".into()
                }
            ))
            .await
            .is_err());
    }
    store.pool().close().await;
    let db = SqliteStore::new(dir.path().join("fork.db").to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(
        db.operate_fork_workspace(&call(&a, read())).await.unwrap()["result"],
        "(eval (add input 1))"
    );
    assert_eq!(
        db.operate_fork_workspace(&call(&b, read())).await.unwrap()["result"],
        "(eval (sub input -1))"
    );
    assert_eq!(
        db.operate_fork_workspace(&call(&a, Test {})).await.unwrap()["result"]["failed"],
        json!([])
    );
    db.revoke_fork_project(&scope, &handle).await.unwrap();
    assert!(db.operate_fork_workspace(&call(&a, read())).await.is_err());
    assert!(db.cognitive_branch_policy(&b.context_id).await.is_err());
    assert!(db.register_fork_project(&scope, &project).await.is_err());
}

#[tokio::test]
async fn checkpoint_rollback_and_projection_retire_do_not_exit_branch() {
    let (_dir, db, engine) = fixture().await;
    let req = branch_request(&db, &engine).await;
    let receipt = db.commission_cognitive_branch(&req).await.unwrap().receipt;
    let ctx = &receipt.context_id;
    let sid = &receipt.session_id;
    let write = |tx| engine.apply_context_transaction(ctx, sid, tx);
    write("(context-tx (base-version 0) (checkpoint local))")
        .await
        .unwrap();
    write("(context-tx (base-version 1) (revise f (fact modified)) (reason consolidated) (retire fork_obs_1))").await.unwrap();
    let count = || {
        sqlx::query_scalar::<_,i64>("SELECT count(*) FROM session_projections WHERE context_id=$1 AND event_id LIKE 'fork_material_%'").bind(ctx).fetch_one(db.pool())
    };
    assert_eq!(count().await.unwrap(), 1);
    let hits = db.search_recall_documents(ctx, "secret", 5).await.unwrap();
    assert_eq!(hits[0].document_id, "fork_obs_1");
    assert!(hits[0].retired);
    write("(context-tx (base-version 2) (reason recover) (rollback local))")
        .await
        .unwrap();
    assert_eq!(count().await.unwrap(), 2);
    assert_eq!(
        db.get_context_state(ctx)
            .await
            .unwrap()
            .unwrap()
            .state
            .frames[0]
            .body,
        "(fact shared)"
    );
    assert!(db
        .search_recall_documents(ctx, "modified", 5)
        .await
        .unwrap()
        .iter()
        .all(|h| h.document_id != "f"));
    assert!(engine.find_event(ctx, "one").await.unwrap().is_none());
    engine.audit_mind_projection(ctx).await.unwrap();
}

#[tokio::test]
async fn terminal_retention_resumes_and_reclaims_only_the_last_shared_base() {
    use crate::memory::cognitive_branch::{AuditKind, AuditRequest, EndRetention};
    let (_dir, store, engine) = fixture().await;
    let mut req = branch_request(&store, &engine).await;
    let first = store
        .commission_cognitive_branch(&req)
        .await
        .unwrap()
        .receipt;
    req.command = "b".repeat(64);
    let second = store
        .commission_cognitive_branch(&req)
        .await
        .unwrap()
        .receipt;
    for (index, receipt) in [&first, &second].into_iter().enumerate() {
        let ctx = &receipt.context_id;
        let input = EndRetention {
            owner: req.pinned.owner.clone(),
            delegation_id: receipt.delegation_id.clone(),
            expected_initial_digest: receipt.initial_digest.clone(),
        };
        assert_eq!(
            engine.load_current_mind(ctx, None).await.unwrap(),
            req.state
        );
        assert!(store.end_branch_retention(&input).await.is_err());
        for sql in [
            "UPDATE threads SET status='cancelled' WHERE context_id=$1",
            "UPDATE sessions SET status='archived' WHERE context_id=$1",
            "UPDATE delegations SET status='cancelled' WHERE child_context_id=$1",
        ] {
            sqlx::query(sql)
                .bind(ctx)
                .execute(store.pool())
                .await
                .unwrap();
        }
        assert!(store.end_branch_retention(&input).await.is_err());
        sqlx::query("UPDATE thread_signals SET status='acknowledged' WHERE event_id=(SELECT start_event_id FROM cognitive_branches WHERE context_id=$1)")
            .bind(ctx).execute(store.pool()).await.unwrap();
        assert!(store
            .end_branch_retention(&EndRetention {
                expected_initial_digest: "wrong".into(),
                ..input.clone()
            })
            .await
            .is_err());
        sqlx::query("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<130)
            INSERT INTO contextdb_fork_masks(context_id,node_id,detached_at) SELECT $1,'retired-'||i,2 FROM n")
            .bind(ctx).execute(store.pool()).await.unwrap();
        let retained = store.end_branch_retention(&input).await.unwrap();
        assert!(!retained.complete);
        assert!(retained.rows_reclaimed >= 64);
        assert!(engine.load_current_mind(ctx, None).await.is_err());
        for _ in 0..10 {
            if store.end_branch_retention(&input).await.unwrap().complete {
                break;
            }
        }
        let completed = store.end_branch_retention(&input).await.unwrap();
        assert!(completed.complete);
        assert_eq!(completed.rows_reclaimed, 0);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM contextdb_fork_bases")
                .fetch_one(store.pool())
                .await
                .unwrap(),
            (1 - index) as i64
        );
        let page = store
            .audit_cognitive_branch(
                &input.owner,
                &AuditRequest {
                    delegation_id: input.delegation_id,
                    collection: AuditKind::Mind,
                    limit: 10,
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert!(!page.reconstructible);
        assert_eq!(page.receipt, *receipt);
        assert_eq!(page.items.len(), 1);
    }
    assert_eq!(
        store
            .get_context_state("parent")
            .await
            .unwrap()
            .unwrap()
            .state
            .version,
        1
    );
}

#[tokio::test]
async fn branch_keywords_continue_past_equal_versions_and_reject_stale_views(
) -> Result<(), DynError> {
    use crate::orchestrator::context::cognitive_fork::DelegatePlan;
    let (_dir, store, engine) = fixture().await;
    let scope = authorized_origin(&store).await;
    let frames = (0..540)
        .map(|i| format!("(create n{i} (fact needle))"))
        .collect::<String>();
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            &format!("(context-tx (base-version 0) {frames})"),
        )
        .await?;
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await?.sequence,
        [],
        [],
    );
    let captured = engine
        .capture_cognitive_snapshot(&scope, &view, "seek")
        .await?;
    let plan = InitialContext {
        snapshot_id: captured.snapshot_id,
        mind: Selection::All {
            exclude: vec!["n10".into()],
        },
        inbox: Selection::All { exclude: vec![] },
        patch: vec![Patch::ReplaceFrame {
            id: "n11".into(),
            expected_revision: 1,
            body: "(fact needle replacement)".into(),
        }],
    };
    let request = engine
        .prepare_branch(DelegatePlan {
            parent_route: parent_fence(),
            scope,
            context: plan,
            execution: Execution::Sealed {},
            task: "K".into(),
            success_when: None,
            model: None,
            reasoning_effort: None,
            mode: "attached".into(),
            command: "a".repeat(64),
            active_limit: 8,
        })
        .await?;
    let receipt = store.commission_cognitive_branch(&request).await?.receipt;
    let ctx = receipt.context_id;
    let mut query = RecallSearchRequest {
        context_id: ctx.clone(),
        query: "needle".into(),
        start_time: None,
        end_time: None,
        limit: 37,
        cursor: None,
        view_manifest: Some(ContextViewManifest::context_wide(
            &ctx,
            0,
            store.event_tail_checkpoint().await?.sequence,
            [],
            ["n9".into()],
        )),
    };
    let mut ids = std::collections::HashSet::new();
    let mut first = None;
    for page in 0..19 {
        let result = engine.search_recall(query.clone()).await?;
        assert!(result.matches.len() <= 37);
        for hit in result.matches {
            assert!(ids.insert(hit.document_id));
        }
        if page == 0 {
            first = result.next_cursor.clone();
        }
        if result.next_cursor.is_none() {
            break;
        }
        assert_ne!(query.cursor, result.next_cursor);
        query.cursor = result.next_cursor;
    }
    assert!(first.is_some());
    assert_eq!(ids.len(), 538);
    assert!(!ids.contains("n9") && !ids.contains("n10") && ids.contains("n11"));
    // A single missing term must not force a lifetime scan. Resume past
    // several sparse shared windows to reach the private replacement.
    let mut sparse = query.clone();
    sparse.query = "replacement".into();
    sparse.cursor = None;
    let mut seen = Vec::new();
    for _ in 0..8 {
        let result = engine.search_recall(sparse.clone()).await?;
        seen.extend(result.matches.into_iter().map(|h| h.document_id));
        let Some(next) = result.next_cursor else {
            break;
        };
        assert_ne!(sparse.cursor.as_ref(), Some(&next));
        sparse.cursor = Some(next);
    }
    assert_eq!(seen, ["n11"]);
    query.cursor = first;
    let mut changed = query.clone();
    changed.query = "another".into();
    assert!(engine.search_recall(changed).await.is_err());
    engine
        .apply_context_transaction(
            &ctx,
            &receipt.session_id,
            "(context-tx (base-version 0) (revise n12 (fact removed)))",
        )
        .await?;
    assert!(engine.search_recall(query).await.is_err());
    Ok(())
}

#[tokio::test]
async fn snapshot_detects_changed_observation_at_the_same_locator() -> Result<(), DynError> {
    use crate::orchestrator::context::cognitive_fork::DelegatePlan;
    let (_dir, store, engine) = fixture().await;
    let original = branch_request(&store, &engine).await;
    sqlx::query("UPDATE events SET payload=json_set(payload,'$.text','EDITED') WHERE id='one'")
        .execute(store.pool())
        .await?;
    let make = |context| DelegatePlan {
        parent_route: parent_fence(),
        scope: original.pinned.owner.clone(),
        context,
        execution: Execution::Sealed {},
        task: "K".into(),
        success_when: None,
        model: None,
        reasoning_effort: None,
        mode: "attached".into(),
        command: "d".repeat(64),
        active_limit: 8,
    };
    let err = engine
        .prepare_branch(make(original.plan.clone()))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("observation version"), "{err}");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_branches")
            .fetch_one(store.pool())
            .await?,
        0
    );
    let mut without = original.plan.clone();
    without.inbox = Selection::Only { include: vec![] };
    let request = engine.prepare_branch(make(without)).await?;
    assert!(request.state.frames[0].sources.is_empty());
    assert_eq!(request.observations.len(), 1);
    assert_eq!(request.observations[0].text, "constructed");
    let committed = store.commission_cognitive_branch(&request).await?;
    let mapping = store
        .audit_cognitive_branch(
            &request.pinned.owner,
            &crate::memory::cognitive_branch::AuditRequest {
                delegation_id: committed.receipt.delegation_id,
                collection: crate::memory::cognitive_branch::AuditKind::Sources,
                limit: 1,
                cursor: None,
            },
        )
        .await?;
    assert_eq!(mapping.items[0]["entry"]["source"], "one");
    assert_eq!(mapping.items[0]["selected"], false);
    Ok(())
}

#[tokio::test]
async fn committed_fork_lost_wake_is_claimed_once_across_cold_workers() -> Result<(), DynError> {
    use crate::memory::{NewThreadActivation, NewThreadSignal};
    let (dir, store, engine) = fixture().await;
    let req = branch_request(&store, &engine).await;
    let h = store.commission_cognitive_branch(&req).await?;
    let start = h.start.unwrap();
    let ctx = h.receipt.context_id;
    let sid = h.receipt.session_id;
    // Simulate a crash between commit and EventBus wakeup. No subscribers.
    store
        .release_cognitive_snapshot(&req.pinned.owner, &req.plan.snapshot_id)
        .await?;
    store.pool().close().await;
    drop(engine);
    drop(store);
    let path = dir.path().join("fork.db");
    let a = Arc::new(SqliteStore::new(path.to_str().unwrap()).await?);
    let b = Arc::new(SqliteStore::new(path.to_str().unwrap()).await?);
    assert!(a.commission_cognitive_branch(&req).await?.start.is_none());
    let original = a.get_thread_by_root(&start.id).await?.unwrap();
    let msg = a.next_pending_thread_signal(&original.id).await?.unwrap();
    assert_eq!(msg.event_id, start.id);
    let signal = NewThreadSignal {
        id: msg.id.clone(),
        thread_id: original.id.clone(),
        thread_generation: msg.thread_generation,
        event_id: start.id.clone(),
        principal_id: msg.principal_id.clone(),
        sequence: msg.sequence,
        kind: msg.kind.clone(),
        parent_activation_id: None,
    };
    let activation = NewThreadActivation {
        id: "fork_recover".into(),
        agent_id: "agent".into(),
        context_id: ctx.clone(),
        session_id: sid,
        initiating_principal_id: msg.principal_id,
        trigger_event_id: start.id.clone(),
        trigger_sequence: msg.sequence,
        trigger_kind: msg.kind,
        root_turn_id: start.id.clone(),
        parent_activation_id: None,
    };
    let (left, right) = tokio::try_join!(
        a.claim_thread_signal_batch(signal.clone(), activation.clone(), 32),
        b.claim_thread_signal_batch(signal, activation, 32)
    )?;
    assert!(left.is_some() || right.is_some());
    for claimed in [left, right].into_iter().flatten() {
        assert_eq!(claimed.root_turn_id, start.id);
        assert_eq!(claimed.id, "fork_recover");
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM thread_activations WHERE context_id=$1")
            .bind(&ctx)
            .fetch_one(a.pool())
            .await?,
        1
    );
    assert!(b.next_pending_thread_signal(&original.id).await?.is_none());
    let recovered = engine_for(&b);
    assert_eq!(recovered.load_current_mind(&ctx, None).await?, req.state);
    assert_eq!(
        event_text(&recovered.find_event(&ctx, "fork_obs_1").await?.unwrap()),
        "SECRET-one"
    );
    Ok(())
}

#[tokio::test]
async fn sealed_capability_is_checked_at_job_plan_message_and_nested_entry() -> Result<(), DynError>
{
    use crate::memory::{ExecutionJobStore, ExecutionRetrySafety, NewExecutionJob};
    use crate::plan_execution::{
        PlanArtifactBinding, PlanExecutionCoordinator, PlanExecutionRoute,
    };
    use crate::tool::{
        DelegateTool, Registry, SendMessageTool, Tool, CURRENT_ATTEMPT_ID, CURRENT_CONTEXT_ID,
        CURRENT_SESSION_ID,
    };
    let (_dir, store, engine) = fixture().await;
    let req = branch_request(&store, &engine).await;
    let receipt = store.commission_cognitive_branch(&req).await?.receipt;
    let ctx = receipt.context_id;
    let sid = receipt.session_id;
    for (index, name) in [
        "exec",
        "host_external",
        "read",
        "search",
        "list_skills",
        "infer",
        "eval",
    ]
    .into_iter()
    .enumerate()
    {
        let job = NewExecutionJob {
            id: format!("external-{index}"),
            activation_id: "unused".into(),
            thread_id: "unused".into(),
            agent_id: "agent".into(),
            context_id: ctx.clone(),
            session_id: sid.clone(),
            initiating_principal_id: Some("owner".into()),
            target_id: "target-default".into(),
            tool_call_id: "call".into(),
            tool_name: name.into(),
            request: json!({}),
            retry_safety: ExecutionRetrySafety::Idempotent,
            requires_approval: index % 2 == 0,
        };
        let error = store.create_execution_job(job).await.unwrap_err();
        assert!(error.to_string().contains("Isolated branch"), "{error}");
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM execution_jobs WHERE context_id=$1")
            .bind(&ctx)
            .fetch_one(store.pool())
            .await?,
        0
    );
    let registry = Arc::new(Registry::new());
    let program = crate::sexpr_eval::validate(
        "(eval (host.view runtime.context (returns Json)))",
        &registry,
        &crate::sexpr_eval::AllowList::new(std::iter::empty::<&str>()),
    )?;
    let coord = PlanExecutionCoordinator::new(store.clone(), registry);
    let route = PlanExecutionRoute {
        activation_id: "unused".into(),
        thread_id: "unused".into(),
        agent_id: "agent".into(),
        context_id: ctx.clone(),
        session_id: sid.clone(),
        initiating_principal_id: Some("owner".into()),
        tool_call_id: "tool".into(),
        objective_id: None,
        objective_evaluation_id: None,
    };
    assert!(coord
        .ensure(route, &program, PlanArtifactBinding::default())
        .await
        .unwrap_err()
        .to_string()
        .contains("Isolated branch"));

    let bus = Arc::new(crate::event::InMemoryEventBus::new());
    let send = SendMessageTool::new(bus.clone(), store.clone());
    for (from, session, to) in [
        (ctx.as_str(), sid.as_str(), "origin"),
        ("parent", "origin", sid.as_str()),
    ] {
        let input = json!({"session_id":to,"content":"PRIVATE"}).to_string();
        let err = CURRENT_CONTEXT_ID
            .scope(
                from.to_owned(),
                CURRENT_SESSION_ID.scope(
                    session.to_owned(),
                    CURRENT_ATTEMPT_ID.scope("trial".into(), send.execute(&input)),
                ),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Branch communication"), "{err}");
    }
    let nested = DelegateTool::new(bus);
    for input in [
        json!({"task":"forbidden"}),
        json!({"task":"forbidden","execution":{"profile":"normal"}}),
    ] {
        let err = CURRENT_CONTEXT_ID
            .scope(
                ctx.clone(),
                CURRENT_SESSION_ID.scope(sid.clone(), nested.execute(&input.to_string())),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Nested delegation"), "{err}");
    }
    Ok(())
}

#[tokio::test]
async fn interrupted_dispatch_survives_restart_and_late_receipts_do_not_unlock_it(
) -> Result<(), DynError> {
    let (dir, store, engine) = fixture().await;
    let req = branch_request(&store, &engine).await;
    let h = store.commission_cognitive_branch(&req).await?;
    let ctx = h.receipt.context_id;
    let session = h.receipt.session_id;
    let state = |event: &str, attempt: &str, s: &str, terminal: bool| {
        Event::new(
            event.to_owned(),
            "Runtime-Orchestrator".into(),
            "runtime_control".into(),
            "runtime/model_attempt_state".into(),
            json!({"context_id":ctx,"session_id":session,
            "activation_id":"once","attempt_id":attempt,"state":s,"terminal":terminal})
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    store
        .append(state("queued", "before", "queued", false))
        .await?;
    assert!(
        !store
            .cognitive_dispatch_pending(&ctx, &session, "once")
            .await?
    );
    store
        .append(state("start", "first", "streaming", false))
        .await?;
    store.pool().close().await;
    drop(engine);
    drop(store);
    let db = SqliteStore::new(dir.path().join("fork.db").to_str().unwrap()).await?;
    assert!(
        db.cognitive_dispatch_pending(&ctx, &session, "once")
            .await?
    );
    assert!(
        !db.cognitive_dispatch_pending(&ctx, &session, "other")
            .await?
    );
    assert!(db
        .cognitive_dispatch_pending(&ctx, "origin", "once")
        .await
        .is_err());
    let second = state("second-start", "second", "streaming", false);
    assert!(db
        .append(second.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("FORK_OUTCOME_UNKNOWN"));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM events WHERE id='second-start'")
            .fetch_one(db.pool())
            .await?,
        0
    );
    db.append(state("first-result", "first", "failed", true))
        .await?;
    assert!(
        !db.cognitive_dispatch_pending(&ctx, &session, "once")
            .await?
    );
    db.append(second).await?;
    db.append(state("first-late", "first", "completed", true))
        .await?;
    db.append(state("lost", "second", "outcome_unknown", true))
        .await?;
    assert!(
        db.cognitive_dispatch_pending(&ctx, &session, "once")
            .await?
    );
    Ok(())
}

#[tokio::test]
async fn protected_selection_and_budget_are_checked_before_any_child_exists() -> Result<(), DynError>
{
    use crate::orchestrator::context::cognitive_fork::DelegatePlan;
    let (_dir, store, engine) = fixture().await;
    let scope = authorized_origin(&store).await;
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 0) (create guard (fact keep)) (protect guard))",
        )
        .await?;
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
        store.event_tail_checkpoint().await?.sequence,
        [],
        [],
    );
    let snap = engine
        .capture_cognitive_snapshot(&scope, &view, "protection")
        .await?;
    let mut plan = InitialContext {
        snapshot_id: snap.snapshot_id,
        mind: Selection::All { exclude: vec![] },
        inbox: Selection::Only { include: vec![] },
        patch: vec![],
    };
    for change in [
        Patch::RemoveFrame { id: "guard".into() },
        Patch::ReplaceFrame {
            id: "guard".into(),
            expected_revision: 1,
            body: "(fact changed)".into(),
        },
    ] {
        plan.patch = vec![change];
        assert!(engine
            .project_snapshot(&scope, &plan)
            .await
            .unwrap_err()
            .to_string()
            .contains("Protected frame"));
    }
    plan.patch.clear();
    plan.mind = Selection::All {
        exclude: vec!["guard".into()],
    };
    let (_, projection) = engine.project_snapshot(&scope, &plan).await?;
    assert!(projection.mind.frames.is_empty() && projection.mind.protected.is_empty());
    assert!(engine
        .load_current_mind("parent", None)
        .await?
        .protected
        .contains("guard"));
    let small = ContextEngine::new(
        store.clone(),
        OrchestratorConfig {
            context_hard_token_limit: 4096,
            context_soft_token_limit: 2048,
            context_maintenance_reserve_tokens: 512,
            ..Default::default()
        },
    )
    .with_context_store(store.clone())
    .with_session_store(store.clone())
    .with_session_projection_store(store.clone());
    plan.patch = vec![Patch::AppendObservation {
        text: "x".repeat(32768),
    }];
    let error = small
        .prepare_branch(DelegatePlan {
            scope,
            context: plan,
            execution: Execution::Sealed {},
            command: "b".repeat(64),
            parent_route: parent_fence(),
            task: "k".into(),
            success_when: None,
            model: None,
            reasoning_effort: None,
            mode: "attached".into(),
            active_limit: 1,
        })
        .await
        .unwrap_err();
    assert!(error.to_string().contains("INPUT_TOO_LARGE"), "{error}");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_branches")
            .fetch_one(store.pool())
            .await?,
        0
    );
    Ok(())
}
