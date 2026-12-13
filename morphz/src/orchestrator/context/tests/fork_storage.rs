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
            && plan.contains("order_key>?"),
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
    let scope = crate::memory::cognitive_snapshot::Scope {
        context_id: "source".into(),
        session_id: "pg-parent".into(),
        principal_id: "owner".into(),
    };
    engine
        .apply_context_transaction(
            "source",
            "pg-parent",
            "(context-tx (base-version 0) (create f (fact frozen)))",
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
            parent_root: None,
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
    assert_eq!(
        db.get_context_state(&a.receipt.context_id)
            .await?
            .unwrap()
            .state,
        request.state
    );
    db.pool().close().await;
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
    let mut config = OrchestratorConfig::default();
    config.context_hard_token_limit = 1_048_576;
    let engine = ContextEngine::new(store.clone(), config)
        .with_context_store(store.clone())
        .with_session_store(store.clone())
        .with_session_projection_store(store.clone())
        .with_recall_projection_store(store.clone());
    let scope = super::cognitive_fork::authorized_origin(&store).await;
    let extended = std::env::var("MORPHZ_FORK_STORAGE_PROBE").as_deref() == Ok("1");
    let (frames, copies) = if extended { (256, 100) } else { (8, 3) };
    let input = (0..frames)
        .map(|n| format!("(create f{n} (note \"{}\"))", "token ".repeat(682)))
        .collect::<String>();
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            &format!("(context-tx (base-version 0) {input})"),
        )
        .await?;
    let view = ContextViewManifest::context_wide(
        "parent",
        1,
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
                parent_root: None,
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
            eprintln!("fork branches={i} shared[ast,index]=[{base},{lex}] local[ast,events,snapshots,index]=[{local},{events},{snapshots},{index}] disk_delta={} us_p50_p95[derive,read,write,recover]={percentiles:?}",disk_bytes(&dir) as i64-before as i64);
            assert_eq!(
                count("SELECT count(*) FROM contextdb_fork_docs").await?,
                frames as i64
            );
            assert_eq!(count("SELECT count(*) FROM contextdb_fork_bases").await?, 1);
            assert!(local + snapshots + index + events < (i as i64) * 32 * 1024);
        }
    }
    Ok(())
}
