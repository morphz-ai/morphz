//! Reproduce Mind commit cost using a fresh, disposable local test database.
//! See docs/architecture/mind_commit_reuse.md for the comparison protocol.
use morphz::config::OrchestratorConfig;
use morphz::context_store::context_state_hash;
use morphz::event::{Event, TYPE_USER_MESSAGE};
use morphz::memory::{
    postgres::PostgresStore, sqlite::SqliteStore, ContextStore, EventAppend, EventStore, NewAgent,
    NewCognitiveContext, NewPrincipal, NewSession, RecallProjectionStore, SessionDirectoryStore,
    SessionMountKind, SessionProjectionStore, SessionStore,
};
use morphz::orchestrator::context::ContextEngine;
use morphz::session_io::fence;
use serde_json::json;
use std::{env, path::PathBuf, sync::Arc, time::Instant};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const CONTEXT: &str = "root";
const SESSION: &str = "origin";
const BATCH: usize = 500;
const SIZE: usize = 100_000;

fn key(i: usize) -> String {
    format!("event_{i:018}")
}
fn observation(i: usize) -> Event {
    let id = key(i);
    Event::new(
        id.clone(),
        "User".into(),
        TYPE_USER_MESSAGE.into(),
        "chat/user_message".into(),
        json!({"context_id":CONTEXT,"session_id":SESSION,"principal_id":"owner",
         "client_message_id":id,"text":"test observation"})
        .as_object()
        .unwrap()
        .clone(),
    )
}
fn engine<S>(db: Arc<S>) -> ContextEngine
where
    S: SessionStore
        + EventStore
        + ContextStore
        + SessionProjectionStore
        + RecallProjectionStore
        + 'static,
{
    ContextEngine::new(db.clone(), OrchestratorConfig::default())
        .with_context_store(db.clone())
        .with_session_store(db.clone())
        .with_session_projection_store(db.clone())
        .with_recall_projection_store(db)
}

async fn apply(e: &ContextEngine, rev: u64, ops: &str) -> Result<()> {
    let receipt = e
        .apply_context_transaction_strict(
            CONTEXT,
            SESSION,
            &format!("(context-tx (base-version {rev}) (reason probe) {ops})"),
        )
        .await?;
    assert_eq!(
        (receipt.before_version, receipt.after_version),
        (rev, rev + 1)
    );
    Ok(())
}
fn print_stats(tag: &str, mut samples: Vec<u128>) {
    samples.sort_unstable();
    let len = samples.len();
    eprintln!(
        "{tag} n={len} p50_us={} p95_us={}",
        samples[(len - 1) / 2],
        samples[(len * 95).div_ceil(100) - 1]
    );
}

async fn seed<S>(db: Arc<S>, size: usize) -> Result<()>
where
    S: SessionDirectoryStore
        + SessionStore
        + EventStore
        + ContextStore
        + SessionProjectionStore
        + RecallProjectionStore
        + 'static,
{
    db.create_agent_bundle(
        NewAgent {
            id: "agent".into(),
            title: "lab".into(),
            root_context_id: CONTEXT.into(),
        },
        NewCognitiveContext {
            id: CONTEXT.into(),
            agent_id: "agent".into(),
            title: "lab".into(),
        },
        NewSession {
            id: SESSION.into(),
            agent_id: "agent".into(),
            context_id: CONTEXT.into(),
            parent_session_id: None,
            title: "lab".into(),
            mount_kind: SessionMountKind::NewBlankContext,
        },
    )
    .await?;
    db.ensure_principal(NewPrincipal {
        id: "owner".into(),
        provider_id: "lab".into(),
        assurance: "lab".into(),
        display_name: None,
    })
    .await?;
    db.bind_session_principal(SESSION, "owner").await?;
    let e = engine(db.clone());
    let start = Instant::now();
    let mut commits = Vec::new();
    for b in 0..size / BATCH {
        let ids = b * BATCH..(b + 1) * BATCH;
        db.append_batch(
            ids.clone()
                .map(|i| EventAppend {
                    event: observation(i),
                })
                .collect(),
        )
        .await?;
        let ops = ids
            .map(|i| format!("(retire {})", key(i)))
            .collect::<String>();
        let t = Instant::now();
        apply(&e, b as u64, &ops).await?;
        commits.push(t.elapsed().as_micros());
        let n = (b + 1) * BATCH;
        if b == 0 || n.is_multiple_of(10_000) || n == size {
            let head = db.get_context_state_head(CONTEXT).await?.unwrap();
            assert_eq!(head.revision, b as u64 + 1);
            eprintln!(
                "seed retired={n} revision={} elapsed_s={:.2}",
                head.revision,
                start.elapsed().as_secs_f64()
            );
        }
        if n.is_multiple_of(10_000) || n == size {
            print_stats(&format!("batch_at_{n}"), std::mem::take(&mut commits));
        }
    }
    if size == 0 {
        db.append(observation(0)).await?;
        return Ok(());
    }
    let state = db.get_context_state(CONTEXT).await?.unwrap();
    assert_eq!(state.state.retired.len(), size);
    assert_eq!(state.state.mutation_clocks.lifecycle_versions.len(), size);
    assert_eq!(context_state_hash(&state.state)?, state.state_hash);
    eprintln!(
        "seed committed {size} retire operations in {} transactions",
        size / BATCH
    );
    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 3)]
async fn main() -> Result<()> {
    if cfg!(debug_assertions) {
        return Err("use --release".into());
    }
    let op = env::var("MZ_PROBE")?;
    let size = match env::var("MZ_SIZE").as_deref() {
        Ok("small") => 1000,
        Ok("tiny") => 0,
        _ => SIZE,
    };
    let dir = PathBuf::from(env::var("MZ_LAB")?);
    let file = dir.join("runtime.db");
    let pg = match env::var("MZ_BACKEND")?.as_str() {
        "postgres" => Some(env::var("MORPHZ_TEST_POSTGRES_URL")?),
        "sqlite" => None,
        _ => return Err("expected explicit test backend".into()),
    };
    if op != "seed" && !dir.is_dir() {
        return Err("Missing isolated fixture".into());
    }
    if pg.is_none() && op != "seed" && !file.is_file() {
        return Err("Missing SQLite fixture".into());
    }
    if op == "seed" {
        std::fs::create_dir(&dir)?;
        if let Some(url) = pg {
            let admin = sqlx::PgPool::connect(&url).await?;
            sqlx::query("CREATE SCHEMA mind_commit_lab")
                .execute(&admin)
                .await?;
            admin.close().await;
            let url = scoped(&url);
            let db = Arc::new(
                PostgresStore::new_for_runtime(&url, 6, Arc::new(Default::default()), true).await?,
            );
            assert!(fence::install_postgres(&url).await?.installed);
            seed(db.clone(), size).await?;
            db.pool().close().await;
        } else {
            let db = Arc::new(
                SqliteStore::new_for_runtime(file.to_str().unwrap(), &Default::default(), true)
                    .await?,
            );
            assert!(fence::install_sqlite(&file).await?.installed);
            seed(db, size).await?;
        }
        return Ok(());
    }
    if op == "native" {
        if let Some(url) = pg {
            let db = Arc::new(
                PostgresStore::new_for_runtime(
                    &scoped(&url),
                    6,
                    Arc::new(Default::default()),
                    true,
                )
                .await?,
            );
            return native(db).await;
        }
        let db = Arc::new(
            SqliteStore::new_for_runtime(file.to_str().unwrap(), &Default::default(), true).await?,
        );
        return native(db).await;
    }
    Err("expected seed or native".into())
}
fn scoped(url: &str) -> String {
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}options=-csearch_path%3Dmind_commit_lab")
}

async fn native<S>(db: Arc<S>) -> Result<()>
where
    S: SessionStore
        + EventStore
        + ContextStore
        + SessionProjectionStore
        + RecallProjectionStore
        + 'static,
{
    let e = engine(db.clone());
    if db.get_context_state_head(CONTEXT).await?.is_none() {
        apply(&e, 0, "(create warm (fact warm))").await?;
    }
    let before = db.get_context_state(CONTEXT).await?.unwrap();
    let n = before.state.retired.len();
    let mut rev = before.revision;
    if n != 0 {
        assert_eq!(rev as usize * BATCH, n);
    }
    let mut hash = vec![];
    for _ in 0..6 {
        let t = Instant::now();
        let h = context_state_hash(&before.state)?;
        hash.push(t.elapsed().as_micros());
        assert_eq!(h, before.state_hash);
    }
    print_stats("native_rehash", hash);
    let first = Instant::now();
    apply(&e, rev, "(create f (fact before))").await?;
    eprintln!("cold_create_us={}", first.elapsed().as_micros());
    rev += 1;
    let mut write = vec![];
    let mut fast = vec![];
    let mut read = vec![];
    for i in 0..if n == 0 { 386 } else { 16 } {
        let cmd = format!("(revise f (fact value{i}))");
        let start = Instant::now();
        apply(&e, rev, &cmd).await?;
        if i >= 2 {
            write.push(start.elapsed().as_micros());
        }
        rev += 1;
        for _ in 0..10 {
            let t = Instant::now();
            let got = db.get_context_state_head(CONTEXT).await?.unwrap();
            fast.push(t.elapsed().as_micros());
            assert_eq!(got.revision, rev);
            let t = Instant::now();
            let old = e.find_event(CONTEXT, &key(0)).await?.unwrap();
            read.push(t.elapsed().as_micros());
            assert_eq!(old.id, key(0));
        }
    }
    eprintln!("native unchanged retirement cardinality={n}");
    print_stats("native_rev", write);
    print_stats("native_head", fast);
    print_stats("native_event", read);
    let after = db.get_context_state(CONTEXT).await?.unwrap();
    assert_eq!(context_state_hash(&after.state)?, after.state_hash);
    eprintln!("verified rev={rev} hash={}", after.state_hash);
    assert_eq!(after.state.retired, before.state.retired);
    assert_eq!(
        after.state.mutation_clocks.lifecycle_versions,
        before.state.mutation_clocks.lifecycle_versions
    );
    Ok(())
}
