use super::*;
#[tokio::test]
#[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL; CI runs this explicitly"]
async fn discussion_scope_pages_use_indexed_keyset_postgres() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL")
        .expect("dedicated PostgreSQL test database required");
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    let schema = format!(
        "discussion_plans_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let scoped = format!(
        "{url}{}options=-csearch_path%3D{schema}",
        if url.contains('?') { '&' } else { '?' }
    );
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'lane-plan-'||i,'2026-11-04T01:00:00Z','Model','session_message','chat/reply',jsonb_build_object('session_id','plans','text','TEST') FROM generate_series(1,8192) i").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final,main_visible,lane_id,metadata_only) SELECT 'plans',id,id,sequence,id,sequence,'reply',true,CASE WHEN sequence%1000=0 THEN 1 ELSE 0 END,CASE WHEN sequence%500=0 THEN 'requested' ELSE 'unrelated' END,sequence%2<>0 FROM events WHERE id LIKE 'lane-plan-%'").execute(&store.pool).await.unwrap();
    sqlx::query("ANALYZE session_message_timeline")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("ANALYZE events")
        .execute(&store.pool)
        .await
        .unwrap();
    fn inspect(node: &serde_json::Value) {
        if node["Relation Name"] == "session_message_timeline" {
            assert_eq!(
                node["Rows Removed by Filter"].as_u64().unwrap_or(0),
                0,
                "{node}"
            );
            assert!(node["Actual Rows"].as_u64().unwrap() <= 3, "{node}");
            assert_ne!(node["Node Type"], "Seq Scan", "{node}");
        }
        if let Some(children) = node["Plans"].as_array() {
            for child in children {
                inspect(child);
            }
        }
    }
    for scope in [
        crate::lane::TimelineScope::Main,
        crate::lane::TimelineScope::Lane {
            id: "requested".into(),
        },
    ] {
        for before in [false, true] {
            let statement = super::super::lanes::scoped_timeline_statement(
                &session_timeline_page_statement(false, before, false),
                before,
                &scope,
                true,
                true,
            );
            let explain = format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}");
            let mut query = sqlx::query_scalar::<_, serde_json::Value>(&explain).bind("plans");
            let index = if let crate::lane::TimelineScope::Lane { id } = &scope {
                query = query.bind(id);
                "idx_lane_timeline_text_page"
            } else {
                "idx_main_timeline_text_page"
            };
            if before {
                query = query.bind(7000_i64).bind("lane-plan-7000");
            }
            let plan = query.bind(3_i64).fetch_one(&store.pool).await.unwrap();
            assert!(plan.to_string().contains(index), "{plan}");
            inspect(&plan[0]["Plan"]);
        }
    }
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
async fn postgres_batch2_equivalence_query_plan_seeks_both_sides() {
    use sqlx::Connection;
    let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return;
    };
    let suffix = chrono::Utc::now()
        .timestamp_nanos_opt()
        .unwrap()
        .unsigned_abs();
    let schema = format!("morphz_b2_eqp_{}_{}", std::process::id(), suffix);
    let mut admin = sqlx::PgConnection::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&mut admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let scoped_url = format!("{url}{sep}options=-csearch_path%3D{schema}");
    let store = PostgresStore::new(&scoped_url, 2).await.unwrap();

    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"WITH gs AS (SELECT generate_series(0, 49999) AS i),
           ins_a AS (
             INSERT INTO agents (id, title, root_context_id, created_at, updated_at)
             SELECT 'ag-' || lpad(i::text, 5, '0'), 'a', 'ctx-' || lpad(i::text, 5, '0'), '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM gs
           ),
           ins_c AS (
             INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at)
             SELECT 'ctx-' || lpad(i::text, 5, '0'), 'ag-' || lpad(i::text, 5, '0'), 'c', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM gs
           ),
           ins_cc AS (
             INSERT INTO contextdb_contexts (context_id, tenant_id, agent_id, revision, root_node_id, root_hash, schema_version, created_at, updated_at)
             SELECT 'ctx-' || lpad(i::text, 5, '0'), 'ag-' || lpad(i::text, 5, '0'), 'ag-' || lpad(i::text, 5, '0'), 1, 'morphz/root', 'rh', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM gs
           ),
           ins_h AS (
             INSERT INTO contextdb_runtime_heads (context_id, revision, state_hash, head_event_id, updated_at)
             SELECT 'ctx-' || lpad(i::text, 5, '0'), 0, 'h', NULL, '2026-01-01T00:00:00Z' FROM gs
           )
           INSERT INTO mind_projections (context_id, revision, state_json, state_hash, updated_at)
           SELECT 'ctx-' || lpad(i::text, 5, '0'), 0, '{}'::jsonb, 'h', '2026-01-01T00:00:00Z' FROM gs
           WHERE i < 2 OR i >= 45000"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE mind_projections")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("ANALYZE contextdb_runtime_heads")
        .execute(&store.pool)
        .await
        .unwrap();

    let qschema = quote_pg_ident(&schema);
    let next_sql = postgres_batch2_equivalence_page_sql(
        &qschema,
        "mind_projections",
        "state_hash",
        "contextdb_runtime_heads",
        false,
        true,
    );
    let mut tx = store.pool.begin().await.unwrap();
    sqlx::query("SET LOCAL plan_cache_mode = force_generic_plan")
        .execute(&mut *tx)
        .await
        .unwrap();
    let plan: serde_json::Value =
        sqlx::query_scalar(&format!("EXPLAIN (ANALYZE, FORMAT JSON) {next_sql}"))
            .bind("ctx-00000")
            .bind(128_i64)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    fn assert_no_seq_scan_and_bounded(node: &serde_json::Value) {
        if let Some(rel) = node["Relation Name"].as_str() {
            assert!(
                node["Node Type"]
                    .as_str()
                    .is_some_and(|t| t.contains("Index")),
                "{rel}: {node}"
            );
            assert!(node["Index Cond"].is_string(), "{rel}: {node}");
            let loops = node["Actual Loops"].as_u64().unwrap();
            let rows = node["Actual Rows"].as_u64().unwrap();
            assert!(
                (rows + node["Rows Removed by Filter"].as_u64().unwrap_or(0)) * loops <= 128,
                "{rel} scanned beyond page bound: {node}"
            );
        }
        if let Some(children) = node["Plans"].as_array() {
            for child in children {
                assert_no_seq_scan_and_bounded(child);
            }
        }
    }
    assert_no_seq_scan_and_bounded(&plan[0]["Plan"]);
    assert_eq!(plan[0]["Plan"]["Actual Rows"], 128);
    let page = crate::context_db_runtime::runtime_head_backfill_page_sql(true);
    let backfill_plan: serde_json::Value =
        sqlx::query_scalar(&format!("EXPLAIN (ANALYZE, FORMAT JSON) {page}"))
            .bind("ctx-45000")
            .bind(128_i64)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_no_seq_scan_and_bounded(&backfill_plan[0]["Plan"]);
    assert_eq!(backfill_plan[0]["Plan"]["Actual Rows"], 128);
    tx.rollback().await.unwrap();

    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&mut admin)
        .await
        .unwrap();
    admin.close().await.unwrap();
}
