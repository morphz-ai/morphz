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
