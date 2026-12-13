//! Explicit storage probes. Keep the ordinary suite small; set
//! MORPHZ_FORK_STORAGE_PROBE=1 for a 1 MiB / 100 branch release run.
use super::cognitive_fork::fixture;
use super::*;

async fn storage_bytes(store: &SqliteStore, ctx: &str) -> [u64; 4] {
    let mut sizes = [0; 4];
    for (slot,sql) in sizes.iter_mut().zip([
        "SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM events WHERE context_id=? AND topic='runtime/context_seeded'",
        "SELECT COALESCE(SUM(length(CAST(state_json AS BLOB))),0) FROM mind_snapshots WHERE context_id=?",
        "SELECT COALESCE(SUM(length(CAST(body_sexpr AS BLOB))),0) FROM contextdb_nodes WHERE context_id=?",
        "SELECT COALESCE(SUM(length(CAST(document_json AS BLOB))),0) FROM recall_projection_outbox WHERE context_id=? AND document_kind='frame'",
    ]) {
        *slot=sqlx::query_scalar::<_,i64>(sql).bind(ctx).fetch_one(store.pool()).await.unwrap() as u64;
    }
    sizes
}

fn disk_bytes(dir: &TempDir) -> u64 {
    std::fs::read_dir(dir.path())
        .unwrap()
        .map(|f| f.unwrap().metadata().unwrap().len())
        .sum()
}

#[tokio::test]
async fn legacy_seed_storage_baseline() {
    let (dir, store, engine) = fixture().await;
    let extended = std::env::var("MORPHZ_FORK_STORAGE_PROBE").as_deref() == Ok("1");
    let (frames, copies) = if extended { (256, 100) } else { (4, 2) };
    let tx = (0..frames)
        .map(|i| format!("(create f{i} (note \"{}\"))", "token ".repeat(682)))
        .collect::<String>();
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            &format!("(context-tx (base-version 0) {tx})"),
        )
        .await
        .unwrap();
    let before = disk_bytes(&dir);
    let mut totals = [0_u64; 4];
    let mut durations = Vec::new();
    for i in 1..=copies {
        let target = format!("seed-{i:03}");
        store
            .create_test_context(NewCognitiveContext {
                id: target.clone(),
                agent_id: "agent".into(),
                title: target.clone(),
            })
            .await
            .unwrap();
        let start = Instant::now();
        engine
            .seed_context_from_mind("parent", Some(1), &target)
            .await
            .unwrap();
        durations.push(start.elapsed().as_micros());
        for (total, size) in totals.iter_mut().zip(storage_bytes(&store, &target).await) {
            *total += size;
        }
        if [1, 10, 100].contains(&i) {
            let mut time = durations.clone();
            time.sort_unstable();
            eprintln!("legacy seed branches={i} input_bytes={} cumulative[event,snapshot,ast,index_queue]={totals:?} disk_delta={} p50_us={} p95_us={}",
              tx.len(),disk_bytes(&dir) as i64-before as i64,time[(i-1)/2],time[(i*95_usize).div_ceil(100)-1]);
        }
    }
    assert!(totals.iter().all(|&size| size > 0));
}

#[tokio::test]
async fn cognitive_fork_native_nodes_share_runs_and_detach_once_on_mutation() {
    use crate::context_db_runtime::materialize_context_state_snapshot as materialize;
    use crate::context_store::{context_state_commitment as commitment, ContextStateHead};
    let (_dir, store, engine) = fixture().await;
    engine.apply_context_transaction("parent","origin","(context-tx (base-version 0) (create a (fact first)) (create b (fact hidden)) (create c (fact third)))").await.unwrap();
    let source = store
        .get_context_state("parent")
        .await
        .unwrap()
        .unwrap()
        .state;
    let all = project_mind_seed(&source);
    let now = Utc::now();
    let base = materialize("parent", &all, &commitment(&all).unwrap(), None, now).unwrap();
    for ctx in ["left", "right"] {
        store
            .create_context(NewCognitiveContext {
                id: ctx.into(),
                agent_id: "agent".into(),
                title: ctx.into(),
            })
            .await
            .unwrap();
        let mut state = all.clone();
        if ctx == "left" {
            state.frames.remove(1);
        }
        let native = commitment(&state).unwrap();
        let head = ContextStateHead {
            context_id: ctx.into(),
            revision: 0,
            state_hash: native.state_hash().into(),
            head_event_id: Some(format!("seed_{ctx}")),
            updated_at: now,
        };
        let child = materialize(ctx, &state, &native, head.head_event_id.as_deref(), now).unwrap();
        let mut tx = store.pool().begin().await.unwrap();
        crate::context_db_fork::sqlite::install(&mut tx, "agent", &base, &child, &head)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            store.get_context_state(ctx).await.unwrap().unwrap().state,
            state
        );
        store
            .create_session(NewSession {
                id: format!("{ctx}-session"),
                context_id: ctx.into(),
                agent_id: "agent".into(),
                title: ctx.into(),
                parent_session_id: None,
                mount_kind: SessionMountKind::NewBlankContext,
            })
            .await
            .unwrap();
    }

    let count = |sql: &'static str| sqlx::query_scalar::<_, i64>(sql).fetch_one(store.pool());
    assert_eq!(
        count("SELECT count(*) FROM contextdb_fork_nodes")
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        count("SELECT count(*) FROM contextdb_fork_ranges")
            .await
            .unwrap(),
        3
    );
    assert_eq!(count("SELECT count(*) FROM contextdb_nodes WHERE context_id IN ('left','right') AND parent_id='morphz/frames'").await.unwrap(),0);
    let mut read = store.pool().begin().await.unwrap();
    let state = store.get_context_state("left").await.unwrap().unwrap();
    let zero = crate::context_db_fork::sqlite::checkpoint(&mut read, "left", &state.state)
        .await
        .unwrap();
    read.commit().await.unwrap();
    assert!(!zero.to_string().contains("first"));
    assert_eq!(
        count("SELECT count(*) FROM contextdb_fork_docs")
            .await
            .unwrap(),
        3
    );
    assert!(store
        .search_recall_documents("left", "hidden", 1)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .search_recall_documents("right", "hidden", 1)
            .await
            .unwrap()[0]
            .document_id,
        "b"
    );
    assert_eq!(
        store
            .search_recall_documents("left", "third", 1)
            .await
            .unwrap()[0]
            .document_id,
        "c"
    );
    for v in 0..2 {
        engine
            .apply_context_transaction(
                "left",
                "left-session",
                &format!("(context-tx (base-version {v}) (revise c (fact local{v})))"),
            )
            .await
            .unwrap();
        let state = store
            .get_context_state("left")
            .await
            .unwrap()
            .unwrap()
            .state;
        assert_eq!(state.frames.len(), 2);
        assert_eq!(state.frames[1].body, format!("(fact local{v})"));
        assert_eq!(count("SELECT count(*) FROM contextdb_nodes WHERE context_id='left' AND parent_id='morphz/frames'").await.unwrap(),1);
    }
    assert_eq!(
        store
            .get_context_state("right")
            .await
            .unwrap()
            .unwrap()
            .state,
        all
    );
    assert_eq!(
        store
            .get_context_state("parent")
            .await
            .unwrap()
            .unwrap()
            .state,
        source
    );
    assert!(store
        .search_recall_documents("left", "third", 1)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .search_recall_documents("right", "third", 1)
            .await
            .unwrap()[0]
            .document_id,
        "c"
    );
    assert_eq!(
        store
            .search_recall_documents("left", "local1", 1)
            .await
            .unwrap()[0]
            .document_id,
        "c"
    );
    store
        .replace_recall_documents("right", &all_frame_recall_documents("right", &all))
        .await
        .unwrap();
    assert_eq!(
        count("SELECT count(*) FROM recall_documents WHERE context_id='right'")
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .inspect_recall_index("right")
            .await
            .unwrap()
            .frame_documents,
        3
    );
    assert_eq!(
        store
            .inspect_recall_index("left")
            .await
            .unwrap()
            .frame_documents,
        2
    );
    let expanded = crate::context_db_fork::sqlite::expand(
        store.pool(),
        Some(MindSnapshotRecord {
            id: "snap".into(),
            context_id: "left".into(),
            revision: 0,
            state: zero,
            state_hash: state.state_hash,
            head_event_id: "seed_left".into(),
            created_at: now,
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        serde_json::from_value::<MindState>(expanded.state).unwrap(),
        state.state
    );
    use sqlx::Row;
    let statement = crate::context_db_runtime::runtime_snapshot_sql("contextdb_").unwrap();
    let plan = sqlx::query(&format!("EXPLAIN QUERY PLAN {statement}"))
        .bind("left")
        .fetch_all(store.pool())
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !plan.contains("SCAN contextdb_nodes")
            && !plan.contains("SCAN r ")
            && plan.contains("SEARCH b USING")
            && plan.contains("ordinal>?"),
        "{plan}"
    );
}

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL database; creates an isolated schema"]
async fn postgres_cognitive_fork_shares_verified_nodes_and_seeks() -> Result<(), DynError> {
    use crate::context_db_runtime::materialize_context_state_snapshot as materialize;
    use crate::context_store::{context_state_commitment as commitment, ContextStateHead};
    use crate::memory::postgres::PostgresStore;
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL")?;
    let schema = format!(
        "fork_nodes_{}_{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap().unsigned_abs()
    );
    let admin = sqlx::PgPool::connect(&url).await?;
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await?;
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    let db = Arc::new(PostgresStore::new(&scoped, 6).await?);
    pg_large_plans(db.pool()).await?;
    let ctx = "child";
    db.create_agent_bundle(
        NewAgent {
            id: "agent".into(),
            title: "test".into(),
            root_context_id: ctx.into(),
        },
        NewCognitiveContext {
            id: ctx.into(),
            agent_id: "agent".into(),
            title: ctx.into(),
        },
        NewSession {
            id: "session".into(),
            context_id: ctx.into(),
            agent_id: "agent".into(),
            parent_session_id: None,
            title: ctx.into(),
            mount_kind: SessionMountKind::NewBlankContext,
        },
    )
    .await?;
    let engine = ContextEngine::new(db.clone(), Default::default())
        .with_session_store(db.clone())
        .with_context_store(db.clone())
        .with_session_projection_store(db.clone())
        .with_recall_projection_store(db.clone());
    let mut all = project_mind_seed(&MindState::default());
    for i in 0..256 {
        all.frames.push(ContextFrame {
            id: format!("f{i}"),
            body: format!("(fact v{i})"),
            revision: 1,
            sources: vec![],
            provenance: Default::default(),
            created_version: 0,
            updated_version: 0,
        });
    }
    let now = Utc::now();
    let base = materialize("parent", &all, &commitment(&all)?, None, now)?;
    let mut state = all;
    state.frames = state.frames.split_off(254);
    let native = commitment(&state)?;
    let head = ContextStateHead {
        context_id: ctx.into(),
        revision: 0,
        state_hash: native.state_hash().into(),
        head_event_id: Some("seed".into()),
        updated_at: now,
    };
    let child = materialize(ctx, &state, &native, head.head_event_id.as_deref(), now)?;
    let mut tx = db.pool().begin().await?;
    crate::context_db_fork::postgres::install(&mut tx, "agent", &base, &child, &head).await?;
    let checkpoint = crate::context_db_fork::postgres::checkpoint(&mut tx, ctx, &state).await?;
    tx.commit().await?;

    assert_eq!(db.get_context_state(ctx).await?.unwrap().state, state);
    assert_eq!(
        db.search_recall_documents(ctx, "fact", 1).await?[0].document_id,
        "f254"
    );
    assert!(db.search_recall_documents(ctx, "v198", 1).await?.is_empty());
    engine
        .apply_context_transaction(
            ctx,
            "session",
            "(context-tx (base-version 0) (revise f254 (fact local)))",
        )
        .await?;
    let actual = db.get_context_state(ctx).await?.unwrap().state;
    assert!(db.search_recall_documents(ctx, "v254", 1).await?.is_empty());
    assert_eq!(
        db.search_recall_documents(ctx, "local", 1).await?[0].document_id,
        "f254"
    );
    assert_eq!(actual.frames.len(), 2);
    assert_eq!(actual.frames[0].body, "(fact local)");
    let expanded = crate::context_db_fork::postgres::expand(
        db.pool(),
        Some(MindSnapshotRecord {
            id: "snap".into(),
            context_id: ctx.into(),
            revision: 0,
            state: checkpoint,
            state_hash: head.state_hash,
            head_event_id: "seed".into(),
            created_at: now,
        }),
    )
    .await?
    .unwrap();
    assert_eq!(serde_json::from_value::<MindState>(expanded.state)?, state);
    sqlx::raw_sql("ANALYZE contextdb_fork_nodes; ANALYZE contextdb_fork_ranges;")
        .execute(db.pool())
        .await?;
    let plan=sqlx::query_scalar::<_,String>("EXPLAIN(ANALYZE,BUFFERS) SELECT node_id FROM contextdb_resolved_nodes WHERE context_id=$1 AND parent_id='morphz/frames' AND node_id=$2")
        .bind(ctx).bind(&child.nodes.iter().find(|n|n.body_sexpr.contains("v255")).unwrap().node_id)
        .fetch_all(db.pool()).await?.join("\n");
    eprintln!("{plan}");
    assert!(!plan.contains("Seq Scan on contextdb_fork_nodes"), "{plan}");
    use crate::orchestrator::context::cognitive_fork::{
        DelegatePlan, Execution, InitialContext, Selection,
    };
    db.ensure_principal(NewPrincipal {
        id: "owner".into(),
        provider_id: "test".into(),
        assurance: "test".into(),
        display_name: None,
    })
    .await?;
    // Only this test constructs a raw AST without its rev-0 Event.
    // Use an ordinary second Context as the real delegation source.
    db.create_context(NewCognitiveContext {
        id: "source".into(),
        agent_id: "agent".into(),
        title: "source".into(),
    })
    .await?;
    db.create_session(NewSession {
        id: "pg-parent".into(),
        context_id: "source".into(),
        agent_id: "agent".into(),
        parent_session_id: None,
        title: "origin".into(),
        mount_kind: SessionMountKind::NewBlankContext,
    })
    .await?;
    db.bind_session_principal("pg-parent", "owner").await?;
    for sql in [
        super::cognitive_fork::PARENT_THREAD,
        super::cognitive_fork::PARENT_ACT,
    ] {
        sqlx::query(sql)
            .bind("source")
            .bind("pg-parent")
            .execute(db.pool())
            .await?;
    }
    db.append(Event::new(
        "pg-observation".into(),
        "User".into(),
        TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({"context_id":"source","session_id":"pg-parent","text":"quasar nebula"})
            .as_object()
            .unwrap()
            .clone(),
    ))
    .await?;
    let scope = crate::memory::cognitive_snapshot::Scope {
        context_id: "source".into(),
        session_id: "pg-parent".into(),
        principal_id: "owner".into(),
    };
    engine
        .apply_context_transaction(
            "source",
            "pg-parent",
            "(context-tx (base-version 0) (derive f (from pg-observation) (fact frozen)))",
        )
        .await?;
    let view = db
        .read_context_encoding_state_snapshot("source", &["pg-parent".to_owned()], false, None)
        .await?;
    let mut boundary =
        ContextViewManifest::context_wide("source", 1, view.event_sequence_upper_bound, [], []);
    boundary.event_visibility_snapshot = view.event_visibility_snapshot;
    let snap = engine
        .capture_cognitive_snapshot(&scope, &boundary, "pg-fork")
        .await?;
    let context = InitialContext {
        snapshot_id: snap.snapshot_id,
        mind: Selection::All { exclude: vec![] },
        inbox: Selection::All { exclude: vec![] },
        patch: vec![],
    };
    let request = engine
        .prepare_branch(DelegatePlan {
            parent_route: super::cognitive_fork::parent_fence(),
            scope,
            context,
            execution: Execution::Sealed {},
            task: "Read K".into(),
            success_when: None,
            model: None,
            reasoning_effort: None,
            mode: "attached".into(),
            command: "c".repeat(64),
            active_limit: 8,
        })
        .await?;
    let (a, b) = tokio::try_join!(
        db.commission_cognitive_branch(&request),
        db.commission_cognitive_branch(&request)
    )?;
    assert_eq!(a.receipt, b.receipt);
    assert_ne!(a.start.is_some(), b.start.is_some());
    let owner = &request.pinned.owner;
    let query = crate::memory::cognitive_branch::AuditRequest {
        delegation_id: a.receipt.delegation_id.clone(),
        collection: crate::memory::cognitive_branch::AuditKind::Inbox,
        cursor: None,
        limit: 1,
    };
    let page = db.audit_cognitive_branch(owner, &query).await?;
    assert_eq!(page.items[0]["entry"]["id"], "pg-observation");
    let mut sources = query.clone();
    sources.collection = crate::memory::cognitive_branch::AuditKind::Sources;
    let page = db.audit_cognitive_branch(owner, &sources).await?;
    assert_eq!(page.items[0]["entry"]["source"], "pg-observation");
    assert_eq!(page.items[0]["selected"], true);
    let request_page = RecallSearchRequest {
        context_id: a.receipt.context_id.clone(),
        query: "quasar".into(),
        start_time: None,
        end_time: None,
        limit: 1,
        cursor: None,
        view_manifest: None,
    };
    let hits = engine.search_recall(request_page.clone()).await?;
    assert_eq!(hits.matches[0].document_id, "fork_obs_1");
    let frames = engine
        .search_recall(RecallSearchRequest {
            query: "frozen".into(),
            ..request_page
        })
        .await?;
    assert_eq!(frames.matches[0].document_id, "f");
    assert_eq!(
        db.search_recall_documents(&a.receipt.context_id, "quasar", 1)
            .await?[0]
            .document_id,
        "fork_obs_1"
    );
    let project = crate::memory::fork_workspace::YaoProject {
        revision: "1".into(),
        dependency_lock: "offline".into(),
        source: "(eval (add input 1))".into(),
        tests: vec![(2, 3)],
    };
    let id = db.register_fork_project(owner, &project).await?;
    let mut other = request.clone();
    other.command = "e".repeat(64);
    other.execution = Execution::Independent {
        workspace_ref: id.clone(),
        network: Default::default(),
    };
    let node = db.commission_cognitive_branch(&other).await?.receipt;
    let call = crate::memory::fork_workspace::WorkspaceCall {
        context_id: node.context_id,
        session_id: node.session_id,
        command: "test".into(),
        principal: "owner".into(),
        operation: crate::memory::fork_workspace::WorkspaceOp::Test {},
    };
    assert_eq!(
        db.operate_fork_workspace(&call).await?["result"]["failed"],
        json!([])
    );
    db.revoke_fork_project(owner, &id).await?;
    assert!(db.operate_fork_workspace(&call).await.is_err());
    db.release_cognitive_snapshot(owner, &a.receipt.snapshot_id)
        .await?;
    assert_eq!(
        db.audit_cognitive_branch(owner, &query).await?.receipt,
        a.receipt
    );
    assert_eq!(
        db.get_context_state(&a.receipt.context_id)
            .await?
            .unwrap()
            .state,
        request.state
    );
    db.create_context(NewCognitiveContext {
        id: "pg-source".into(),
        agent_id: "agent".into(),
        title: "source".into(),
    })
    .await?;
    db.create_session(NewSession {
        id: "pg-origin".into(),
        agent_id: "agent".into(),
        context_id: "pg-source".into(),
        parent_session_id: None,
        title: "origin".into(),
        mount_kind: SessionMountKind::NewBlankContext,
    })
    .await?;
    ordinary_seed_fixture(db.as_ref(), &engine, "pg-source", "pg-origin").await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_payloads")
            .fetch_one(db.pool())
            .await?,
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM cognitive_projection_refs")
            .fetch_one(db.pool())
            .await?,
        2
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(DISTINCT digest) FROM contextdb_forks WHERE context_id LIKE 'ordinary-%'"
        )
        .fetch_one(db.pool())
        .await?,
        1
    );
    db.pool().close().await;
    let reopened = PostgresStore::new(&scoped, 3).await?;
    let events = reopened
        .query_session_projections("ordinary-0", &["ordinary-session-0".to_owned()], false)
        .await?;
    assert_eq!(event_text(&events[0]), "material".repeat(4096));
    reopened.pool().close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await?;
    Ok(())
}

#[tokio::test]
async fn cognitive_fork_storage_scaling() -> Result<(), DynError> {
    use crate::orchestrator::context::cognitive_fork::{
        DelegatePlan, Execution, InitialContext, Patch, Selection,
    };
    let (dir, store, _) = fixture().await;
    let config = OrchestratorConfig {
        context_hard_token_limit: 1_048_576,
        ..Default::default()
    };
    let engine = ContextEngine::new(store.clone(), config)
        .with_context_store(store.clone())
        .with_session_store(store.clone())
        .with_session_projection_store(store.clone())
        .with_recall_projection_store(store.clone());
    let scope = super::cognitive_fork::authorized_origin(&store).await;
    let extended = std::env::var("MORPHZ_FORK_STORAGE_PROBE").as_deref() == Ok("1");
    let (frames, copies) = if extended { (256, 100) } else { (8, 3) };
    let stress = !extended || std::env::var("MORPHZ_FORK_STRESS").as_deref() == Ok("1");
    let body_size = if std::env::var("MORPHZ_FORK_DOUBLE").as_deref() == Ok("1") {
        1364
    } else {
        682
    };
    let input = (0..frames)
        .map(|n| format!("(create f{n} (note \"{}\"))", "token ".repeat(body_size)))
        .collect::<String>();
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            &format!("(context-tx (base-version 0) {input})"),
        )
        .await?;
    let mut version = 1;
    if stress {
        store.append(Event::new("long-observation".into(),"User".into(),TYPE_USER_MESSAGE.into(),"chat/user_message".into(),
           json!({"context_id":"parent","session_id":"origin","text":"observation ".repeat(8192)}).as_object().unwrap().clone())).await?;
        // Staged retirement only finalizes when the successor also
        // declares the superseded frames as formation sources.
        let sources = (frames / 2..frames)
            .map(|n| format!("f{n}"))
            .collect::<Vec<_>>()
            .join(" ");
        let changes = (3..frames)
            .map(|n| {
                if n >= frames / 2 {
                    format!("(relate consolidated supersedes f{n}) (retire f{n})")
                } else {
                    format!("(relate f0 supports f{n})")
                }
            })
            .collect::<String>();
        engine
            .apply_context_transaction(
                "parent",
                "origin",
                &format!("(context-tx (base-version 1) (reason consolidate) (derive consolidated (from {sources}) (fact successor)) {changes})"),
            )
            .await?;
        version += 1;
        assert_eq!(
            engine
                .load_current_mind("parent", None)
                .await?
                .retired
                .len(),
            frames / 2
        );
        for i in 0..if extended { 65 } else { 2 } {
            engine
                .apply_context_transaction(
                    "parent",
                    "origin",
                    &format!("(context-tx (base-version {version}) (revise f3 (note history{i})))"),
                )
                .await?;
            version += 1;
        }
    }
    let view = ContextViewManifest::context_wide(
        "parent",
        version,
        store.event_tail_checkpoint().await?.sequence,
        [],
        [],
    );
    let before = disk_bytes(&dir);
    let start = Instant::now();
    let captured = engine
        .capture_cognitive_snapshot(&scope, &view, "first")
        .await?;
    let capture_us = start.elapsed().as_micros();
    let start = Instant::now();
    let repeat = engine
        .capture_cognitive_snapshot(&scope, &view, "second")
        .await?;
    let repeat_us = start.elapsed().as_micros();
    assert_eq!(captured.manifest_digest, repeat.manifest_digest);
    let count = |sql: &'static str| sqlx::query_scalar::<_, i64>(sql).fetch_one(store.pool());
    let directory = count("SELECT sum(length(descriptor)) FROM cognitive_manifest_members").await?;
    eprintln!("fork input_bytes={} capture_us={capture_us} repeat_us={repeat_us} directory_bytes={directory}",input.len());
    // Collect log traffic only in a dedicated single-writer benchmark.
    // Checkpoint samples change I/O timing; keep them out of normal timing runs.
    let sample_log = extended && std::env::var("MORPHZ_FORK_LOG_PROBE").as_deref() == Ok("1");
    let checkpoint = || {
        sqlx::query_as::<_, (i64, i64, i64)>("PRAGMA wal_checkpoint(RESTART)")
            .fetch_one(store.pool())
    };
    let mut log_frames = 0;
    if sample_log {
        assert_eq!(checkpoint().await?.0, 0);
        let mut samples = Vec::new();
        for i in 0..20 {
            let start = Instant::now();
            let snap = engine
                .capture_cognitive_snapshot(&scope, &view, &format!("sample-{i}"))
                .await?;
            samples.push(start.elapsed().as_micros());
            assert_eq!(snap.manifest_digest, captured.manifest_digest);
            let (busy, frames, written) = checkpoint().await?;
            assert_eq!((busy, frames), (0, written));
            assert!((1..1000).contains(&frames));
            log_frames += frames;
        }
        samples.sort_unstable();
        eprintln!(
            "repeat_capture samples=20 p50_us={} p95_us={} wal_frames={log_frames}",
            samples[9], samples[18]
        );
        assert_eq!(
            count("SELECT sum(length(descriptor)) FROM cognitive_manifest_members").await?,
            directory
        );
        log_frames = 0;
    }
    let mut timings: [Vec<u128>; 4] = std::array::from_fn(|_| Vec::new());
    for i in 1..=copies {
        let mut context = InitialContext {
            snapshot_id: captured.snapshot_id.clone(),
            mind: Selection::All { exclude: vec![] },
            inbox: Selection::All { exclude: vec![] },
            patch: vec![],
        };
        if i % 3 == 2 {
            context.mind = Selection::All {
                exclude: vec![format!("f{}", frames / 2)],
            };
        } else if i % 3 == 0 {
            context.patch.push(Patch::ReplaceFrame {
                id: "f2".into(),
                expected_revision: 1,
                body: "(note replaced)".into(),
            });
        }
        let start = Instant::now();
        let request = engine
            .prepare_branch(DelegatePlan {
                scope: scope.clone(),
                context,
                execution: Execution::Sealed {},
                task: "test".into(),
                success_when: None,
                model: None,
                reasoning_effort: None,
                parent_route: super::cognitive_fork::parent_fence(),
                mode: "detached".into(),
                command: format!("{i:064x}"),
                active_limit: 128,
            })
            .await?;
        let receipt = store.commission_cognitive_branch(&request).await?.receipt;
        let ctx = &receipt.context_id;
        timings[0].push(start.elapsed().as_micros());
        let start = Instant::now();
        assert_eq!(
            store.get_context_state(ctx).await?.unwrap().state,
            request.state
        );
        timings[1].push(start.elapsed().as_micros());
        let start = Instant::now();
        engine
            .apply_context_transaction(
                ctx,
                &receipt.session_id,
                "(context-tx (base-version 0) (revise f1 (fact local)))",
            )
            .await?;
        timings[2].push(start.elapsed().as_micros());
        let start = Instant::now();
        let head = store.get_context_state_head(ctx).await?.unwrap();
        let restored = engine
            .resolve_captured_mind(&head, store.event_tail_checkpoint().await?.sequence)
            .await?;
        assert_eq!(restored.frames[1].body, "(fact local)");
        timings[3].push(start.elapsed().as_micros());
        if sample_log {
            let (busy, frames, written) = checkpoint().await?;
            assert_eq!((busy, frames), (0, written));
            assert!((1..1000).contains(&frames));
            log_frames += frames;
            if matches!(i, 1 | 10 | 100) {
                eprintln!(
                    "log branches={i} sampled_wal_frames={log_frames} page_bytes={}",
                    count("PRAGMA page_size").await?
                );
            }
        }
        if [1, 10, 100].contains(&i) || i == copies {
            let base = count("SELECT sum(byte_count) FROM contextdb_fork_bases").await?;
            let lex = count("SELECT sum(bytes) FROM contextdb_fork_docs").await?;
            let local=count("SELECT sum(length(body_sexpr)) FROM contextdb_nodes WHERE context_id LIKE 'fork-ctx-%'").await?;
            let events =
                count("SELECT sum(length(payload)) FROM events WHERE context_id LIKE 'fork-ctx-%'")
                    .await?;
            let snapshots=count("SELECT sum(length(state_json)) FROM mind_snapshots WHERE context_id LIKE 'fork-ctx-%'").await?;
            let index=count("SELECT coalesce(sum(length(searchable_text)),0) FROM recall_documents WHERE context_id LIKE 'fork-ctx-%'").await?;
            let percentiles = timings.clone().map(|mut values| {
                values.sort_unstable();
                (
                    values[(i - 1) / 2],
                    values[(i * 95_usize).div_ceil(100) - 1],
                )
            });
            let material = count("SELECT coalesce(sum(bytes),0) FROM cognitive_material").await?;
            let terms = count("SELECT sum(length(term)) FROM contextdb_fork_terms").await?;
            let refs=count("SELECT coalesce(sum(length(identity)+length(descriptor)),0) FROM cognitive_branch_changes").await?;
            if stress {
                assert_eq!(material, 98304);
            }
            let pages = count(
                "SELECT page_count-freelist_count FROM pragma_page_count,pragma_freelist_count",
            )
            .await?;
            let page_size = count("PRAGMA page_size").await?;
            eprintln!("fork stress={stress} version={version} observations={material} postings={terms} audit={refs} db_inuse={} bytes",pages*page_size);
            eprintln!("fork branches={i} shared[ast,index]=[{base},{lex}] local[ast,events,snapshots,index]=[{local},{events},{snapshots},{index}] disk_delta={} us_p50_p95[derive,read,write,recover]={percentiles:?}",disk_bytes(&dir) as i64-before as i64);
            assert_eq!(
                count("SELECT count(*) FROM contextdb_fork_docs").await?,
                frames as i64 + i64::from(stress)
            );
            assert_eq!(count("SELECT count(*) FROM contextdb_fork_bases").await?, 1);
            assert!(local + snapshots + index + events < (i as i64) * 32 * 1024);
        }
    }
    Ok(())
}

async fn ordinary_seed_fixture(
    store: &(impl crate::memory::EventStore + crate::memory::DelegationStore),
    engine: &ContextEngine,
    parent: &str,
    session: &str,
) -> Result<String, DynError> {
    use crate::memory::NewDelegation;
    let content = "material".repeat(4096);
    store
        .append(Event::new(
            "obs".into(),
            "User".into(),
            TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            json!({"context_id":parent,"session_id":session,"text":content})
                .as_object()
                .unwrap()
                .clone(),
        ))
        .await?;
    engine
        .apply_context_transaction(
            parent,
            session,
            "(context-tx (base-version 0) (derive f (from obs) (fact stable)) (protect obs))",
        )
        .await?;
    for (i, scope) in ["current_session", "current_session", "mind_only"]
        .into_iter()
        .enumerate()
    {
        let ctx = format!("ordinary-{i}");
        let sid = format!("ordinary-session-{i}");
        let id = format!("sample-{i}");
        let plan = if scope == "current_session" {
            Some(
                engine
                    .prepare_session_projection_seed(parent, session, &ctx, &sid, "K")
                    .await?,
            )
        } else {
            None
        };
        store
            .create_delegation_scaffold(
                NewCognitiveContext {
                    id: ctx.clone(),
                    agent_id: "agent".into(),
                    title: "K".into(),
                },
                NewSession {
                    id: sid.clone(),
                    agent_id: "agent".into(),
                    context_id: ctx.clone(),
                    parent_session_id: None,
                    title: "K".into(),
                    mount_kind: SessionMountKind::DelegationProjection,
                },
                NewDelegation {
                    id: id.clone(),
                    agent_id: "agent".into(),
                    parent_context_id: parent.into(),
                    parent_session_id: session.into(),
                    child_context_id: ctx.clone(),
                    child_session_id: sid.clone(),
                    initiating_principal_id: None,
                    task: "K".into(),
                    success_when: None,
                    context_scope: scope.into(),
                },
            )
            .await?;
        engine
            .seed_delegation(&id, parent, &ctx, plan.as_ref())
            .await?;
        if let Some(plan) = plan {
            engine.import_prepared_session_projection(plan).await?;
        }
        let view = engine
            .build_context_encoding(&ctx, &sid, &HashSet::new())
            .await?;
        assert_eq!(view.state.frames[0].body, "(fact stable)");
        assert_eq!(view.observations.len(), usize::from(i != 2));
        if i != 2 {
            assert!(view.sexpr.contains("materialmaterial"));
        }
        engine.audit_mind_projection(&ctx).await?;
    }
    Ok(content)
}

#[tokio::test]
async fn ordinary_delegates_share_seed_and_observations_without_snapshot_handles(
) -> Result<(), DynError> {
    let (dir, store, engine) = fixture().await;
    let content = ordinary_seed_fixture(store.as_ref(), &engine, "parent", "origin").await?;
    let n = |sql| sqlx::query_scalar::<_, i64>(sql).fetch_one(store.pool());
    assert_eq!(n("SELECT count(*) FROM cognitive_snapshots").await?, 0);
    assert_eq!(
        n("SELECT count(*) FROM cognitive_projection_refs").await?,
        2
    );
    assert_eq!(n("SELECT count(*) FROM cognitive_payloads").await?, 1);
    assert_eq!(n("SELECT count(*) FROM contextdb_fork_bases").await?, 1);
    assert!(
        n("SELECT max(length(payload)) FROM events WHERE topic='context/projected_observation'")
            .await?
            < 1024
    );
    store.pool().close().await;
    let db = Arc::new(SqliteStore::new(dir.path().join("fork.db").to_str().unwrap()).await?);
    let engine = ContextEngine::new(db.clone(), OrchestratorConfig::default())
        .with_context_store(db.clone())
        .with_session_store(db.clone())
        .with_session_projection_store(db.clone());
    let events = db
        .query_session_projections("ordinary-0", &["ordinary-session-0".to_owned()], false)
        .await?;
    assert_eq!(event_text(&events[0]), content);
    assert_eq!(
        engine
            .find_event("ordinary-0", &events[0].id)
            .await?
            .unwrap()
            .payload,
        events[0].payload
    );
    assert!(engine
        .find_event("ordinary-2", &events[0].id)
        .await?
        .is_none());
    Ok(())
}

// Real SQL plans with a populated tail. Keep the data local to the
// fixture and roll all synthetic history back before returning.
const MEMBER_SEEK:&str="SELECT ordinal,descriptor FROM cognitive_manifest_members WHERE digest='seek' AND collection=0 AND ordinal>=8176 ORDER BY ordinal LIMIT 9";
const GC_SEEK:&str="SELECT collection,ordinal FROM cognitive_manifest_members WHERE digest='seek' ORDER BY collection,ordinal LIMIT 128";
const TERM_SEEK:&str="SELECT ordinal FROM contextdb_fork_terms WHERE digest='seek' AND term='needle' AND ordinal BETWEEN 8189 AND 8192 ORDER BY ordinal LIMIT 4";
const REVERSE_SEEK:&str="SELECT id FROM cognitive_snapshots WHERE session_id='fake' AND released=0 AND expires_at<=999999 ORDER BY expires_at,id LIMIT 16";
const MIND_SEEK:&str="SELECT revision FROM mind_snapshots WHERE context_id='parent' AND revision<=8192 ORDER BY revision DESC LIMIT 1";
fn large_plans_data(postgres: bool) -> Vec<String> {
    let rows = if postgres {
        "generate_series(1,8192) AS n(i)"
    } else {
        "(WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM r WHERE i<8192) SELECT i FROM r) AS n"
    };
    vec![format!("INSERT INTO cognitive_manifest_members(digest,collection,ordinal,identity,descriptor) SELECT 'seek',0,i,'n'||i,'{{}}' FROM {rows}"),
 format!("INSERT INTO contextdb_fork_terms(digest,term,ordinal) SELECT 'seek','needle',i FROM {rows}"),
 format!("INSERT INTO cognitive_snapshots(id,context_id,session_id,principal_id,agent_id,bound_at,command_key,request_hash,digest,receipt,expires_at) SELECT 'h'||i,'parent',CASE WHEN i>8160 THEN 'fake' ELSE 'other_'||i END,'user','agent','now','key'||i,'key','seek','{{}}',i FROM {rows}")]
}

#[tokio::test]
async fn sqlite_branch_hot_queries_seek_through_large_history() -> Result<(), DynError> {
    use sqlx::Row;
    let (_dir, store, _) = fixture().await;
    let mut tx = store.pool().begin().await?;
    for stmt in large_plans_data(false) {
        sqlx::query(&stmt).execute(&mut *tx).await?;
    }
    let step = crate::memory::mind_replay::SQLITE_STEP
        .replace("?1", "'parent'")
        .replace("?2", "8191")
        .replace("?3", "8200")
        .replace("?4", "4096");
    for (stmt, expected) in [
        (MEMBER_SEEK, "ordinal>?"),
        (GC_SEEK, "digest=?"),
        (TERM_SEEK, "ordinal>?"),
        (REVERSE_SEEK, "idx_cognitive_snapshot_owner"),
        (MIND_SEEK, "revision<?"),
        (step.as_str(), "idx_events_mind_tail"),
    ] {
        let plan = sqlx::query(&format!("EXPLAIN QUERY PLAN {stmt}"))
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|r| r.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        eprintln!("sqlite fork seek {plan}");
        assert!(
            plan.contains(expected) && !plan.contains("SCAN ") && !plan.contains("TEMP B-TREE"),
            "{plan}"
        );
    }
    let page = sqlx::query(MEMBER_SEEK).fetch_all(&mut *tx).await?;
    assert_eq!(page.len(), 9);
    assert_eq!(page[0].get::<i64, _>("ordinal"), 8176);
    let hits = sqlx::query_scalar::<_, i64>(TERM_SEEK)
        .fetch_all(&mut *tx)
        .await?;
    assert_eq!(hits, [8189, 8190, 8191, 8192]);
    let handles = sqlx::query_scalar::<_, String>(REVERSE_SEEK)
        .fetch_all(&mut *tx)
        .await?;
    assert_eq!((&handles[0][..], handles.len()), ("h8161", 16));
    tx.rollback().await?;
    Ok(())
}

#[tokio::test]
async fn ordinary_context_reads_do_not_capture_or_index_forks() -> Result<(), DynError> {
    use crate::tool::{DelegateTool, Tool};
    let (_dir, db, engine) = fixture().await;
    super::cognitive_fork::authorized_origin(&db).await;
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 0) (create k (fact material)))",
        )
        .await?;
    for _ in 0..3 {
        engine
            .build_context_encoding("parent", "origin", &std::collections::HashSet::new())
            .await?;
    }
    for table in [
        "cognitive_snapshots",
        "cognitive_manifest_members",
        "cognitive_observation_versions",
        "cognitive_manifest_pins",
        "contextdb_fork_bases",
        "contextdb_fork_terms",
        "cognitive_dispatches",
    ] {
        let count = sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(db.pool())
            .await?;
        assert_eq!(count, 0, "{table}");
    }
    let snapshot = crate::context_tools::ContextSnapshotTool(Arc::new(engine)).definition();
    let delegate = DelegateTool::new(Arc::new(crate::event::InMemoryEventBus::new())).definition();
    let after = serde_json::to_string(&[&delegate, &snapshot])?;
    let mut previous = delegate;
    for k in ["initial_context", "execution"] {
        previous.parameters["properties"]
            .as_object_mut()
            .unwrap()
            .remove(k)
            .unwrap();
    }
    let before = serde_json::to_string(&[&previous])?;
    eprintln!(
        "ordinary fork definition bytes {} -> {} estimated_tokens {} -> {}",
        before.len(),
        after.len(),
        estimate_text_tokens(&before),
        estimate_text_tokens(&after)
    );
    assert!(!after.contains("patch_example") && !after.contains("ordered_patch"));
    Ok(())
}

async fn pg_large_plans(pool: &sqlx::PgPool) -> Result<(), DynError> {
    let mut tx = pool.begin().await?;
    for stmt in large_plans_data(true) {
        sqlx::query(&stmt).execute(&mut *tx).await?;
    }
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,context_id,payload) SELECT 'seek_'||i,'2026-01-01T00:00:00Z','System','test',CASE WHEN i%7=0 THEN 'chat/context_tx_committed' ELSE 'other' END,'parent','{}'::jsonb FROM generate_series(1,8192) AS n(i)").execute(&mut *tx).await?;
    for name in [
        "cognitive_manifest_members",
        "contextdb_fork_terms",
        "cognitive_snapshots",
        "events",
    ] {
        sqlx::query(&format!("ANALYZE {name}"))
            .execute(&mut *tx)
            .await?;
    }
    let step = crate::memory::mind_replay::PG_STEP
        .replace("$1", "'parent'")
        .replace("$2", "8176")
        .replace("$3", "8215")
        .replace("$4", "4096");
    for (stmt, needed) in [
        (MEMBER_SEEK, "ordinal >="),
        (GC_SEEK, "digest"),
        (TERM_SEEK, "ordinal >="),
        (REVERSE_SEEK, "idx_cognitive_snapshot_owner"),
        (step.as_str(), "sequence >"),
    ] {
        let plan = sqlx::query_scalar::<_, String>(&format!("EXPLAIN (ANALYZE,BUFFERS) {stmt}"))
            .fetch_all(&mut *tx)
            .await?
            .join("\n");
        eprintln!("pg fork seek {plan}");
        assert!(
            plan.contains("Index")
                && plan.contains(needed)
                && !plan.contains("Seq Scan")
                && !plan.contains("Sort "),
            "non-seeking: {plan}"
        );
    }
    let handles = sqlx::query_scalar::<_, String>(REVERSE_SEEK)
        .fetch_all(&mut *tx)
        .await?;
    assert_eq!((&handles[0][..], handles.len()), ("h8161", 16));
    tx.rollback().await?;
    Ok(())
}
