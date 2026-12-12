use super::*;

#[tokio::test]
#[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL"]
async fn postgres_activation_assistant_tail_seeks_in_custom_and_generic_plans() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "activation_tail_{}_{}",
        std::process::id(),
        Utc::now().timestamp_nanos_opt().unwrap().unsigned_abs()
    );
    let admin = PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}");
    // Keep the Store's prepared statement and its EXPLAIN on one connection.
    let store = PostgresStore::new(&scoped, 1).await.unwrap();
    let snapshot: String = sqlx::query_scalar("SELECT pg_current_snapshot()::text")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    // A long Session surrounded by many small ones makes an average Session
    // an attractive but incorrect cost estimate for a generic plan.
    sqlx::query(
        r#"INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,activation_id,payload)
           SELECT 'call_'||n,'2026-12-01T00:00:00Z','Agent','agent_call',
                  CASE WHEN n%10=0 THEN 'chat/assistant_call' ELSE 'runtime/other' END,
                  CASE WHEN n<=30000 THEN 'ctx' ELSE 'ctx'||((n-1)/10) END,
                  CASE WHEN n<=30000 THEN 'sess' ELSE 'sess'||((n-1)/10) END,
                  'a'||((n-1)/10),'{}'
           FROM generate_series(1,60000) t(n)"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,activation_id,payload)
           VALUES ('retry','2026-11-01T00:00:00Z','Agent','agent_call','chat/assistant_call','ctx','sess','a0','{}'),
                  ('wrong_session','2026-11-01T00:00:00Z','Agent','agent_call','chat/assistant_call','ctx','other','a0','{}'),
                  ('wrong_context','2026-11-01T00:00:00Z','Agent','agent_call','chat/assistant_call','other','sess','a0','{}'),
                  ('reply','2026-11-01T00:00:00Z','Agent','reply','chat/reply','ctx','sess','a0','{}')"#,
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE events")
        .execute(&store.pool)
        .await
        .unwrap();
    let filter = QueryFilter {
        context_id: Some("ctx".into()),
        session_id: Some("sess".into()),
        activation_id: Some("a0".into()),
        topic: Some("chat/assistant_call".into()),
        latest_k: Some(1),
        ..Default::default()
    };
    store
        .pool
        .acquire()
        .await
        .unwrap()
        .clear_cached_statements()
        .await
        .unwrap();
    let recovered = store.query(filter.clone()).await.unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id, "retry");
    let mut tx = store.pool.begin().await.unwrap();
    let statement: String = sqlx::query_scalar(
        "SELECT name FROM pg_prepared_statements WHERE cardinality(parameter_types)=5
         AND statement LIKE '%activation_id%' ORDER BY prepare_time DESC LIMIT 1",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::query(&format!("SET LOCAL plan_cache_mode={mode}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        for activation in ["a0", "missing"] {
            let plan: JsonValue = sqlx::query_scalar(&format!(
                "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE {}('ctx','sess','chat/assistant_call','{activation}',1)",
                quote_pg_ident(&statement),
            ))
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let mut node = &plan[0]["Plan"];
            assert_eq!(node["Actual Rows"], u64::from(activation == "a0"));
            while let Some(child) = node["Plans"].get(0) {
                assert_ne!(node["Node Type"], "Sort", "{mode}: {plan}");
                node = child;
            }
            assert_eq!(
                node["Index Name"], "idx_pg_events_activation_topic_sequence",
                "{mode}: {plan}"
            );
            let cond = node["Index Cond"].as_str().unwrap();
            assert!(
                cond.contains("activation_id") && cond.contains("topic"),
                "{mode}: {plan}"
            );
            assert_eq!(cond.contains('$'), mode == "force_generic_plan");
            assert!(
                node["Actual Rows"].as_u64().unwrap()
                    + node["Rows Removed by Filter"].as_u64().unwrap_or(0)
                    <= 3,
                "{mode}: {plan}"
            );
        }
    }
    tx.rollback().await.unwrap();
    // Adjacent filters must retain the full QueryFilter semantics.
    let older = store
        .query(QueryFilter {
            before_sequence: recovered[0].sequence,
            ..filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(older[0].id, "call_10");
    let both = store
        .query(QueryFilter {
            latest_k: Some(2),
            ..filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(
        both.iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        ["call_10", "retry"]
    );
    let wildcard = store
        .query(QueryFilter {
            topic: Some("chat/*".into()),
            ..filter.clone()
        })
        .await
        .unwrap();
    assert_eq!(wildcard[0].id, "reply");
    assert!(store
        .query(QueryFilter {
            event_visibility_snapshot: Some(snapshot),
            ..filter
        })
        .await
        .unwrap()
        .is_empty());
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}
