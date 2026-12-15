use super::parse_time;

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL test database"]
async fn product_read_pages_postgres() {
    use super::PostgresStore;
    use sqlx::{Execute, Row};
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_product_pages_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    crate::memory::product_page::tests::fixture!(sqlx::Postgres, &store);
    sqlx::query("ANALYZE threads,thread_activations,execution_jobs,events")
        .execute(&store.pool)
        .await
        .unwrap();
    for (name, mut query) in crate::memory::product_page::tests::plans!(sqlx::Postgres) {
        let mut built = query.build();
        let args = built.take_arguments().unwrap().unwrap();
        let row = sqlx::query_with(
            &format!("EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) {}", built.sql()),
            args,
        )
        .fetch_one(&store.pool)
        .await
        .unwrap();
        let plan: serde_json::Value = row.get(0);
        eprintln!("{name}: {plan}");
        if name == "latest_execution_target" {
            let text = plan.to_string();
            assert!(text.contains("idx_inspection_job_thread"), "{plan}");
            assert!(!text.contains(r#""Node Type":"Sort""#), "{plan}");
        }
        fn check(node: &serde_json::Value, name: &str) {
            if node["Relation Name"] == "threads" {
                assert_ne!(node["Node Type"], "Seq Scan", "{name}: {node}");
            }
            if matches!(
                node["Relation Name"].as_str(),
                Some("threads" | "thread_activations" | "execution_jobs" | "events")
            ) {
                assert!(
                    node["Actual Rows"].as_u64().unwrap_or(0)
                        + node["Rows Removed by Filter"].as_u64().unwrap_or(0)
                        <= 16,
                    "{name} read beyond the selected page: {node}"
                );
            }
            if let Some(children) = node["Plans"].as_array() {
                for child in children {
                    check(child, name);
                }
            }
        }
        check(&plan[0]["Plan"], name);
    }
    crate::memory::product_page::tests::contracts!(sqlx::Postgres, &store);
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
#[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
async fn message_claim_locks_session_before_principal_binding_postgres() {
    use super::*;
    use crate::memory::{
        DeliveryIngressStore, MessageClaim, MessageDispatchMode, NewAgent, NewCognitiveContext,
        NewPrincipal, NewSession, SessionDirectoryStore, SessionMountKind,
    };
    use serde_json::json;
    use std::{sync::Arc, time::Duration};
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_claim_order_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!(
        "{url}{separator}options=-csearch_path%3D{schema}%2Cpublic%20-capplication_name%3D{schema}"
    );
    let store = Arc::new(PostgresStore::new(&scoped, 4).await.unwrap());
    store
        .create_agent(NewAgent {
            id: "lock-agent".into(),
            title: "TEST".into(),
            root_context_id: "lock-context".into(),
        })
        .await
        .unwrap();
    store
        .create_context(NewCognitiveContext {
            id: "lock-context".into(),
            agent_id: "lock-agent".into(),
            title: "TEST".into(),
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: "lock-session".into(),
            agent_id: "lock-agent".into(),
            context_id: "lock-context".into(),
            parent_session_id: None,
            title: "TEST".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    store
        .ensure_principal(NewPrincipal {
            id: "lock-principal".into(),
            provider_id: "TEST".into(),
            assurance: "verified".into(),
            display_name: None,
        })
        .await
        .unwrap();
    store
        .bind_session_principal("lock-session", "lock-principal")
        .await
        .unwrap();
    for (index, mode) in [MessageDispatchMode::Parallel, MessageDispatchMode::FollowUp]
        .into_iter()
        .enumerate()
    {
        let mut blocker = store.pool.begin().await.unwrap();
        let blocker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM sessions WHERE id='lock-session' FOR UPDATE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        let event = Event::new(format!("lock-event-{index}"),"TEST".into(),crate::event::TYPE_USER_MESSAGE.into(),"chat/user_message".into(),json!({"context_id":"lock-context","session_id":"lock-session","principal_id":"lock-principal","text":"TEST"}).as_object().unwrap().clone());
        let claimant = Arc::clone(&store);
        let claim = tokio::spawn(async move {
            claimant
                .claim_message(
                    "lock-session",
                    &format!("lock-client-{index}"),
                    &event,
                    mode,
                )
                .await
        });
        // Observe the real database wait instead of sleeping and hoping the
        // claimant has reached its locking statement.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid)))").bind(&schema).bind(blocker_pid).fetch_one(&admin).await.unwrap();
                if waiting { break; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("the claim must reach the held Session lock");
        sqlx::query("SET LOCAL lock_timeout='200ms'")
            .execute(&mut *blocker)
            .await
            .unwrap();
        let binding_write = sqlx::query("UPDATE session_principal_bindings SET bound_at=bound_at WHERE session_id='lock-session' AND principal_id='lock-principal'").execute(&mut *blocker).await;
        assert!(binding_write.is_ok(),"a Session-blocked claimant must not already hold its principal binding: {binding_write:?}");
        blocker.commit().await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(3), claim)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            matches!(result, MessageClaim::Accepted { .. }),
            "{result:?}"
        );
    }
    // Reuse the same Session-lock fixture for both delivery commits. A
    // rearm may supersede a claimed timer while commit waits on the Session.
    use crate::memory::{
        DeliveryFlushCommit, NewThread, ThreadKind, ThreadStore, ThreadSupervision,
    };
    for reply in [false, true] {
        let timer_id = format!("delivery-lock-{reply}");
        sqlx::query("INSERT INTO runtime_timers (id,generation,kind,owner_id,due_at,status,payload_json,created_at,updated_at) VALUES ($1,1,'delivery_flush','lock-session',$2,'claimed','{}',$2,$2)")
            .bind(&timer_id).bind(now_text()).execute(&store.pool).await.unwrap();
        let mut blocker = store.pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "SELECT pg_backend_pid() FROM sessions WHERE id='lock-session' FOR UPDATE",
        )
        .fetch_one(&mut *blocker)
        .await
        .unwrap();
        let worker = Arc::clone(&store);
        let id = timer_id.clone();
        let writer = tokio::spawn(async move {
            let event = Event::new(format!("delivery-{reply}"), "TEST".into(), crate::event::TYPE_TOOL_OUTPUT.into(),
                 if reply {"chat/reply"} else {"chat/thread_completion_ready"}.into(),
                 json!({"context_id":"lock-context","session_id":"lock-session","covers":["pending"]}).as_object().unwrap().clone());
            if reply {
                worker.commit_delivery_flush_reply(&id, 1, &event).await
            } else {
                worker
                    .commit_delivery_flush(
                        &id,
                        1,
                        &event,
                        &NewThread {
                            id: "lock-thread".into(),
                            agent_id: "lock-agent".into(),
                            context_id: "lock-context".into(),
                            session_id: "lock-session".into(),
                            initiating_principal_id: None,
                            root_turn_id: event.id.clone(),
                            kind: ThreadKind::Delivery,
                            executor_kind: "self".to_string(),
                            executor_id: None,
                            target_id: None,
                            supervision: ThreadSupervision::runtime("delivery-router"),
                            response_annotations: crate::response_annotations::Protocol::Off,
                            model_alias: None,
                            reasoning_effort: None,
                        },
                    )
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid)))").bind(&schema).bind(pid).fetch_one(&admin).await.unwrap();
                if waiting {break}
                assert!(!writer.is_finished(), "delivery bypassed the Session lock");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("delivery must acquire Session before timer");
        sqlx::query("SET LOCAL lock_timeout='200ms'")
            .execute(&mut *blocker)
            .await
            .unwrap();
        let advanced = sqlx::query("UPDATE runtime_timers SET generation=2 WHERE id=$1")
            .bind(timer_id)
            .execute(&mut *blocker)
            .await
            .unwrap();
        assert_eq!(advanced.rows_affected(), 1);
        blocker.commit().await.unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), writer)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            DeliveryFlushCommit::Stale
        );
    }
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
#[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
async fn thread_projection_dependencies_seek_current_edges_postgres() {
    use super::*;
    use crate::scheduler::SchedulerDependencyStore;
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL URL required");
    let schema = format!(
        "morphz_dep_projection_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
        INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,metadata_json,created_at,updated_at)
        SELECT 'history-'||n,'thread','selected',1,'resource','history-'||n,1,TRUE,'pending','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter"#).execute(&store.pool).await.unwrap();
    // A tiny pending-group inventory legitimately favors a global partial
    // index. Exercise the real adversarial boundary instead: thousands of
    // unrelated pending groups must still seek this exact owner's index.
    sqlx::query(r#"WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000)
        INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,metadata_json,created_at,updated_at)
        SELECT 'unrelated-pending-'||n,'thread','unrelated-owner-'||n,1,'thread_group','unrelated-group-'||n,1,TRUE,'pending','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM counter"#).execute(&store.pool).await.unwrap();
    for (id, owner, generation, kind, status, required) in [
        (
            "current-resource",
            "selected",
            2,
            "resource",
            "pending",
            true,
        ),
        (
            "current-group",
            "selected",
            2,
            "thread_group",
            "pending",
            true,
        ),
        ("old-group", "selected", 1, "thread_group", "pending", false),
        ("old-resource", "selected", 1, "resource", "pending", true),
        (
            "current-optional",
            "selected",
            2,
            "resource",
            "pending",
            false,
        ),
        (
            "current-satisfied",
            "selected",
            2,
            "resource",
            "satisfied",
            true,
        ),
        ("foreign", "foreign", 2, "resource", "pending", true),
    ] {
        let mut query=sqlx::QueryBuilder::<sqlx::Postgres>::new("INSERT INTO scheduler_dependencies(id,owner_kind,owner_id,owner_generation,dependency_kind,dependency_id,dependency_generation,required,status,created_at,updated_at) ");
        query.push_values(
            [(id, owner, generation, kind, status, required)],
            |mut row, (id, owner, generation, kind, status, required)| {
                row.push_bind(id)
                    .push_bind("thread")
                    .push_bind(owner)
                    .push_bind(generation as i64)
                    .push_bind(kind)
                    .push_bind(id)
                    .push_bind(1_i64)
                    .push_bind(required)
                    .push_bind(status)
                    .push_bind("2026-11-01T00:00:00Z")
                    .push_bind("2026-11-01T00:00:00Z");
            },
        );
        query.build().execute(&store.pool).await.unwrap();
    }
    let mut owners = (0..129)
        .map(|n| (format!("absent-{n}"), 2_u64))
        .collect::<Vec<_>>();
    owners.insert(0, ("selected".into(), 2));
    owners.push(("selected".into(), 2));
    let edges = store
        .list_thread_projection_dependencies(&owners)
        .await
        .unwrap();
    assert_eq!(
        edges
            .iter()
            .map(|edge| edge.id.as_str())
            .collect::<Vec<_>>(),
        vec!["current-group", "current-resource", "old-group"]
    );
    let later = store
        .list_thread_projection_dependencies(&[("selected".into(), 3)])
        .await
        .unwrap();
    assert_eq!(later.iter().map(|edge|edge.id.as_str()).collect::<Vec<_>>(),vec!["current-group","old-group"],"old group edges remain available for invariant diagnostics; no current resource is borrowed across generations");
    assert!(store
        .list_thread_projection_dependencies(&[])
        .await
        .unwrap()
        .is_empty());

    sqlx::query("ANALYZE scheduler_dependencies")
        .execute(&store.pool)
        .await
        .unwrap();
    let pair = [("selected".into(), 2_i64)];
    let builder = super::scheduler::thread_projection_dependencies_query(&pair);
    let plan: serde_json::Value =
        sqlx::query_scalar(&format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", builder.sql()))
            .bind("selected")
            .bind(2_i64)
            .fetch_one(&store.pool)
            .await
            .unwrap();
    fn dependency_scans<'a>(node: &'a serde_json::Value, scans: &mut Vec<&'a serde_json::Value>) {
        if node["Relation Name"] == "scheduler_dependencies" {
            scans.push(node);
        }
        for child in node["Plans"].as_array().into_iter().flatten() {
            dependency_scans(child, scans);
        }
    }
    let mut scans = Vec::new();
    dependency_scans(&plan[0]["Plan"], &mut scans);
    assert_eq!(scans.len(), 2, "{plan}");
    assert!(
        scans.iter().all(|scan| {
            scan["Node Type"] == "Index Scan"
                && scan["Index Cond"]
                    .as_str()
                    .is_some_and(|condition| condition.contains("owner_id"))
                && scan["Actual Rows"].as_u64().is_some_and(|rows| rows <= 2)
                && scan["Rows Removed by Filter"].as_u64().unwrap_or(0) == 0
        }),
        "both branches must seek only the selected edges: {plan}"
    );
    assert!(scans.iter().any(|scan| scan["Index Cond"].as_str().is_some_and(|condition| condition.contains("owner_generation"))), "the required branch must seek the current generation, not filter a lifetime of pending edges: {plan}");
    assert!(
        scans.iter().any(|scan| {
            scan["Index Name"] == "idx_audit_pending_group"
                || (scan["Index Name"] == "idx_pg_scheduler_thread_pending_projection"
                    && scan["Index Cond"]
                        .as_str()
                        .is_some_and(|condition| condition.contains("dependency_kind")))
        }),
        "the group branch must seek its owner within a pending-group index: {plan}"
    );
    assert!(!plan.to_string().contains("Seq Scan"), "{plan}");
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
#[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
async fn thread_event_sources_seek_each_topic_before_limit_postgres() {
    use super::*;
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL URL required");
    let schema = format!(
        "morphz_source_tails_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    sqlx::query(r#"INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,thread_id,payload)
        SELECT 'source-'||n, CASE WHEN n%2=0 THEN '2026-01-01T00:00:00Z' ELSE '2026-12-01T00:00:00Z' END,
          'TEST', CASE WHEN n%13=0 THEN 'other-type' ELSE 'runtime_control' END,
          CASE WHEN n%17=0 THEN 'other-topic' WHEN n%3=0 THEN 'topic-999' ELSE 'topic-000' END,
          CASE WHEN n%11=0 THEN 'foreign-context' ELSE 'source-context' END, 'source-session',
          CASE WHEN n%100=0 THEN 'thread-a' WHEN n%100=1 THEN 'thread-b' ELSE 'noise-thread' END,
          jsonb_build_object('text',repeat('前',1024)) FROM generate_series(1,8000) AS n"#)
        .execute(&store.pool).await.unwrap();
    sqlx::query("ANALYZE events")
        .execute(&store.pool)
        .await
        .unwrap();
    let mut topics = (0..129)
        .map(|n| format!("topic-{n:03}"))
        .collect::<Vec<_>>();
    topics.push("topic-999".into());
    topics.push("topic-000".into());
    let topics = topics.iter().map(String::as_str).collect::<Vec<_>>();
    let ids = vec!["thread-a".into(), "thread-b".into(), "thread-a".into()];
    let events = store
        .list_thread_event_sources("source-context", &ids, "runtime_control", &topics, 7)
        .await
        .unwrap();
    let mut expected = Vec::new();
    for remainder in [0, 1] {
        expected.extend(
            (1..=8000)
                .rev()
                .filter(|n| n % 100 == remainder && n % 11 != 0 && n % 13 != 0 && n % 17 != 0)
                .take(7),
        );
    }
    expected.sort_unstable();
    assert_eq!(
        events.iter().map(|e| e.id.clone()).collect::<Vec<_>>(),
        expected
            .iter()
            .map(|n| format!("source-{n}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(events.len(), 14);
    let pair = [("thread-a".into(), "topic-000".into())];
    let builder = postgres_thread_source_query("source-context", &pair, "runtime_control", 7);
    let explain = format!("EXPLAIN (FORMAT JSON) {}", builder.sql());
    let plan: JsonValue = sqlx::query_scalar(&explain)
        .bind("thread-a")
        .bind("topic-000")
        .bind("source-context")
        .bind("runtime_control")
        .bind(7_i64)
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let plan = plan.to_string();
    assert!(
        plan.contains("idx_pg_events_context_thread_type_topic_sequence"),
        "{plan}"
    );
    assert!(
        !plan.contains("Seq Scan") && !plan.contains("WindowAgg") && !plan.contains("Sort"),
        "{plan}"
    );
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[test]
fn parses_legacy_postgres_timestamp_text_and_rfc3339() {
    let legacy = parse_time("2026-07-22 01:01:28.08005+00").unwrap();
    let canonical = parse_time("2026-07-22T01:01:28.080050Z").unwrap();

    assert_eq!(legacy, canonical);
}
#[tokio::test]
#[ignore = "requires dedicated PostgreSQL test database"]
async fn runtime_directory_keyset_pages_postgres() {
    use super::PostgresStore;
    use crate::memory::EventStore;
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_directory_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    {
        use crate::memory::EventStore;
        let mut changes = store.subscribe_event_changes().unwrap();
        let peer = sqlx::PgPool::connect(&scoped).await.unwrap();
        let mut transaction = peer.begin().await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-commit','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&mut *transaction).await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), changes.changed())
                .await
                .is_err(),
            "an uncommitted write is not a change receipt"
        );
        transaction.commit().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), changes.changed())
            .await
            .unwrap()
            .unwrap();
        changes.borrow_and_update();
        let mut rollback = peer.begin().await.unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-rollback','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&mut *rollback).await.unwrap();
        rollback.rollback().await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), changes.changed())
                .await
                .is_err(),
            "rolled back Event must not wake a committed tail"
        );
        let pid: i32 =
            sqlx::query_scalar("SELECT pid FROM pg_stat_activity WHERE application_name=$1")
                .bind(format!("morphz-store-{schema}"))
                .fetch_one(&peer)
                .await
                .unwrap();
        sqlx::query("SELECT pg_terminate_backend($1)")
            .bind(pid)
            .execute(&peer)
            .await
            .unwrap();
        sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('notification-gap','2026-11-01T00:00:00Z','fixture','test','test/change','{}')").execute(&peer).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), changes.changed())
            .await
            .unwrap()
            .unwrap();
        let recovered = store
            .query(crate::memory::QueryFilter {
                event_id: Some("notification-gap".into()),
                top_k: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            recovered.len(),
            1,
            "reconnect must wake a bounded durable gap read even if a notification was missed"
        );
        peer.close().await;
    }

    use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryQuery, SessionDirectoryStore};
    store
        .ensure_agent(crate::memory::NewAgent {
            id: "dir-agent".into(),
            title: "TEST directory".into(),
            root_context_id: "dir-a".into(),
        })
        .await
        .unwrap();
    for id in ["dir-a", "dir-b"] {
        store
            .ensure_context(crate::memory::NewCognitiveContext {
                id: id.into(),
                agent_id: "dir-agent".into(),
                title: id.into(),
            })
            .await
            .unwrap();
    }
    for id in ["dir-human-a", "dir-human-b"] {
        store
            .ensure_principal(crate::memory::NewPrincipal {
                id: id.into(),
                provider_id: "test".into(),
                assurance: "test".into(),
                display_name: None,
            })
            .await
            .unwrap();
    }
    let mut expected = Vec::new();
    for i in 0..105 {
        let id = format!("s-{i:04}");
        let context = if i % 3 == 0 { "dir-b" } else { "dir-a" };
        let principal = if i % 2 == 0 {
            "dir-human-a"
        } else {
            "dir-human-b"
        };
        store
            .create_session_for_principal(
                crate::memory::NewSession {
                    id: id.clone(),
                    agent_id: "dir-agent".into(),
                    context_id: context.into(),
                    parent_session_id: None,
                    title: id.clone(),
                    mount_kind: crate::memory::SessionMountKind::ExistingContext,
                },
                principal,
            )
            .await
            .unwrap();
        if i % 7 == 0 {
            let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
                "UPDATE sessions SET status='archived' WHERE id=",
            );
            query
                .push_bind(&id)
                .build()
                .execute(&store.pool)
                .await
                .unwrap();
        } else if principal == "dir-human-a" && context == "dir-a" {
            expected.push(id);
        }
    }
    sqlx::query("WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<10000) INSERT INTO sessions(id,agent_id,context_id,title,status,context_sharing,created_at,updated_at,last_activity_at,mount_kind) SELECT 'a-noise-'||n,'dir-agent','dir-a','noise','archived','shared','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','existing_context' FROM counter").execute(&store.pool).await.unwrap();

    sqlx::query("INSERT INTO session_principal_bindings(session_id,principal_id,bound_at) SELECT id,'dir-human-b','2026-11-01T00:00:00Z' FROM sessions WHERE id LIKE 'a-noise-%'").execute(&store.pool).await.unwrap();
    sqlx::query(
        "UPDATE sessions SET last_activity_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 's-%'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE cognitive_contexts SET updated_at='2026-11-01T01:02:03.100Z' WHERE id LIKE 'dir-%'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    let seed = "x".repeat(1024 * 1024);
    let mut update =
        sqlx::QueryBuilder::<sqlx::Postgres>::new("UPDATE cognitive_contexts SET seed_projection=");
    update
        .push_bind(&seed)
        .push(" WHERE id='dir-a'")
        .build()
        .execute(&store.pool)
        .await
        .unwrap();
    let mut request = RuntimeDirectoryQuery {
        kind: RuntimeDirectoryKind::Sessions,
        include_archived: false,
        identity_order: false,
        cursor: None,
        limit: 7,
        principal_id: Some("dir-human-a".into()),
        context_id: Some("dir-a".into()),
        agent_id: None,
        ids: None,
    };
    let mut seen = Vec::new();
    loop {
        let page = store
            .read_runtime_directory_page(request.clone())
            .await
            .unwrap();
        assert!(page.sessions.len() <= 7);
        assert!(page
            .sessions
            .iter()
            .all(|row| row.context_id == "dir-a"
                && row.status == crate::memory::SessionStatus::Active));
        seen.extend(page.sessions.iter().map(|row| row.id.clone()));
        if !page.has_more {
            assert!(page.next_cursor.is_none());
            break;
        }
        let cursor = page.next_cursor.unwrap();
        assert!(request
            .cursor
            .as_ref()
            .is_none_or(|previous| previous != &cursor));
        request.cursor = Some(cursor);
    }
    assert_eq!(seen,expected,"complete authorized continuation, no duplicates, archived/foreign rows never consume the page");
    let first = store
        .read_runtime_directory_page(RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Contexts,
            include_archived: true,
            limit: 1,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(first.contexts.len(), 1);
    assert!(first.has_more);
    assert!(
        first.contexts[0].seed_projection.is_none(),
        "directory does not transfer large seed bodies"
    );
    let second = store
        .read_runtime_directory_page(RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Contexts,
            include_archived: true,
            limit: 1,
            cursor: first.next_cursor,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(second.contexts[0].id, "dir-b");
    assert!(!second.has_more);
    assert_eq!(
        store
            .get_context("dir-a")
            .await
            .unwrap()
            .unwrap()
            .seed_projection
            .as_deref(),
        Some(seed.as_str()),
        "full exact object retained"
    );
    let forbidden = RuntimeDirectoryQuery {
        kind: RuntimeDirectoryKind::Contexts,
        principal_id: Some("dir-human-a".into()),
        limit: 5,
        ..Default::default()
    };
    assert!(store.read_runtime_directory_page(forbidden).await.is_err());
    request.cursor = Some(String::new());
    assert!(store
        .read_runtime_directory_page(request.clone())
        .await
        .is_err());
    request.cursor = Some(
        crate::memory::directory::DirectoryCursor {
            sort_at: "1900-01-01T00:00:00Z".into(),
            id: "zzzz".into(),
        }
        .encode(),
    );
    let empty = store
        .read_runtime_directory_page(request.clone())
        .await
        .unwrap();
    assert!(empty.sessions.is_empty() && !empty.has_more);
    request.cursor = Some(
        crate::memory::directory::DirectoryCursor {
            sort_at: "2026-11-01T01:02:03.100Z".into(),
            id: "s-0020".into(),
        }
        .encode(),
    );

    sqlx::query("ANALYZE sessions")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("ANALYZE session_principal_bindings")
        .execute(&store.pool)
        .await
        .unwrap();
    use sqlx::Execute;
    let mut query =
        crate::memory::directory::directory_query!(sqlx::Postgres, &request, true).unwrap();
    let plan_sql = format!("EXPLAIN (FORMAT JSON) {}", query.sql());
    let args = query.build().take_arguments().unwrap().unwrap();
    let plan: serde_json::Value = sqlx::query_scalar_with(&plan_sql, args)
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let plan = plan.to_string();
    assert!(!plan.contains("Seq Scan"), "{plan}");

    crate::memory::directory::tests::lifecycle!(&store);
    crate::memory::directory::tests::related_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::approval_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::scoped_pending_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::session_priority!(sqlx::Postgres, &store);
    crate::memory::directory::tests::inspection_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::schedule_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::activity_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::delegation_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::job_header_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::scalar_authority_heads!(sqlx::Postgres, &store);
    // Two independent transactions must stay concurrent, yet a late
    // commit below an accepted sequence must remain an exact indexed seek.
    let initial = store.event_tail_checkpoint().await.unwrap();
    let mut late = store.pool.begin().await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('tail-late','2026-11-01T00:00:00Z','TEST','test','test/tail','{}')").execute(&mut *late).await.unwrap();
    store
        .append(crate::event::Event::new(
            "tail-newer".into(),
            "TEST".into(),
            "test".into(),
            "test/tail".into(),
            Default::default(),
        ))
        .await
        .unwrap();
    let page = store.read_event_tail_page(&initial, 7).await.unwrap();
    assert_eq!(
        page.records
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec!["tail-newer"]
    );
    let checkpoint = store.event_tail_checkpoint().await.unwrap();
    late.commit().await.unwrap();
    for mut cursor in [page.next, checkpoint] {
        let mut seen = Vec::new();
        for _ in 0..8 {
            let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
            seen.extend(page.records.iter().map(|r| r.id.clone()));
            cursor = page.next;
            if !page.has_more {
                break;
            }
        }
        assert_eq!(
            seen,
            vec!["tail-late"],
            "a sequence head is not a commit visibility boundary"
        );
    }
    let mut late = store.pool.begin().await.unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25) INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'tail-many-'||CAST(i AS TEXT),'2026-11-01T00:00:00Z','TEST','test','test/tail','{}' FROM n").execute(&mut *late).await.unwrap();
    store
        .append(crate::event::Event::new(
            "tail-after-many".into(),
            "TEST".into(),
            "test".into(),
            "test/tail".into(),
            Default::default(),
        ))
        .await
        .unwrap();
    let mut cursor = store.event_tail_checkpoint().await.unwrap();
    late.commit().await.unwrap();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..12 {
        let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
        assert!(page.records.len() <= 7);
        for row in page.records {
            assert!(seen.insert(row.id));
        }
        cursor = page.next;
        if !page.has_more {
            break;
        }
    }
    assert_eq!(seen.len(), 25);
    let mut rollback = store.pool.begin().await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('tail-aborted','2026-11-01T00:00:00Z','TEST','test','test/tail','{}')").execute(&mut *rollback).await.unwrap();
    let mut cursor = store.event_tail_checkpoint().await.unwrap();
    rollback.rollback().await.unwrap();
    for _ in 0..4 {
        let page = store.read_event_tail_page(&cursor, 7).await.unwrap();
        assert!(page.records.is_empty());
        cursor = page.next;
        if !page.has_more {
            break;
        }
    }
    assert!(cursor.transactions.is_empty());

    crate::memory::directory::tests::terminal_catalog_pages!(sqlx::Postgres, &store);
    crate::memory::directory::tests::identity_recovery!(sqlx::Postgres, &store, true);
    crate::memory::directory::tests::transfer_recovery!(sqlx::Postgres, &store, true);
    crate::memory::directory::tests::scheduler_recovery_pages!(
        sqlx::Postgres,
        &store,
        crate::memory::recovery::postgres_scheduler_indexes
    );
    // The fixture inserts large current/retained inventories and then
    // changes their native principals. Do not let the plan contract depend
    // on whether autovacuum sampled a half-built fixture on this runner.
    // Keep the same row/sort bounds and use the planner's normal settings.
    // Include Schedules explicitly: fresh status/bucket statistics exposed
    // a bitmap intersection and an unbounded live-row sort. Depending on
    // autovacuum to reach this state made that regression intermittent.
    sqlx::query("ANALYZE approval_requests, execution_jobs, sessions, session_principal_bindings, threads, thread_activations, schedules")
        .execute(&store.pool)
        .await
        .unwrap();
    for (name, mut query) in crate::memory::directory::tests::plan_cases!(sqlx::Postgres) {
        use sqlx::{Execute, Row};
        let mut built = query.build();
        let args = built.take_arguments().unwrap().unwrap();
        let row = sqlx::query_with(
            &format!("EXPLAIN(ANALYZE,FORMAT JSON) {}", built.sql()),
            args,
        )
        .fetch_one(&store.pool)
        .await
        .unwrap();
        let plan: serde_json::Value = row.get(0);
        fn check(node: &serde_json::Value, name: &str) {
            if node["Node Type"] == "Sort" {
                let inputs = node["Plans"][0]["Actual Rows"].as_u64().unwrap();
                assert!(inputs <= 16, "{name} sorted an unbounded input: {node}");
            }
            if matches!(
                node["Relation Name"].as_str(),
                Some("approval_requests" | "schedules" | "threads" | "sessions")
            ) {
                assert_ne!(node["Node Type"], "Seq Scan", "{name}: {node}");
            }
            if node["Relation Name"] == "schedules" {
                assert!(
                    node["Actual Rows"].as_u64().unwrap() <= 8,
                    "{name} read beyond the Schedule page: {node}"
                );
            }
            if let Some(children) = node["Plans"].as_array() {
                for child in children {
                    check(child, name);
                }
            }
        }
        check(&plan[0]["Plan"], name);
        assert!(
            plan[0]["Plan"]["Actual Rows"].as_u64().unwrap() <= 8,
            "{name}: {plan}"
        );
    }
    {
        use sqlx::{Execute, Row};
        let key = crate::memory::directory::DirectoryCursor {
            sort_at: "2026-11-01T01:02:03.100Z".into(),
            id: "approval-zz".into(),
        }
        .encode();
        let mut query = crate::memory::approval_page::pending_query!(
            sqlx::Postgres,
            Some(key.as_str()),
            7usize
        )
        .unwrap();
        let mut built = query.build();
        let arguments = built.take_arguments().unwrap().unwrap();
        sqlx::query("ANALYZE approval_requests")
            .execute(&store.pool)
            .await
            .unwrap();
        let explain = format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", built.sql());
        let row = sqlx::query_with(&explain, arguments)
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let plan = row.get::<serde_json::Value, _>(0).to_string();
        fn bounded_rows(node: &serde_json::Value) -> Option<u64> {
            match node["Node Type"].as_str()? {
                "Limit" => node["Plan Rows"].as_u64(),
                "Sort" | "Subquery Scan" => bounded_rows(&node["Plans"][0]),
                "Append" | "Merge Append" => node["Plans"]
                    .as_array()?
                    .iter()
                    .try_fold(0u64, |sum, child| Some(sum + bounded_rows(child)?)),
                _ => None,
            }
        }
        fn check_sorts(node: &serde_json::Value) {
            if node["Node Type"] == "Sort" {
                assert!(
                    bounded_rows(&node["Plans"][0]).is_some_and(|rows| rows <= 16),
                    "a pending sort may merge only the two independently limited branches: {node}"
                );
            }
            if let Some(children) = node["Plans"].as_array() {
                for child in children {
                    check_sorts(child);
                }
            }
        }
        let parsed: serde_json::Value = serde_json::from_str(&plan).unwrap();
        check_sorts(&parsed[0]["Plan"]);
        // PostgreSQL may select the pre-existing full index instead of
        // its pending-only equivalent. Check the physical seek and the
        // executed row budget, not one particular index name.
        fn check_seeks(node: &serde_json::Value) -> usize {
            assert_ne!(node["Node Type"], "Seq Scan", "{node}");
            let mut found = 0;
            if node["Relation Name"] == "approval_requests" {
                assert_eq!(node["Node Type"], "Index Scan", "{node}");
                assert_eq!(node["Scan Direction"], "Forward", "{node}");
                let condition = node["Index Cond"].as_str().unwrap();
                assert!(
                    condition.contains("status =") && condition.contains("ROW(created_at, id) >"),
                    "{node}"
                );
                assert!(node["Actual Rows"].as_u64().unwrap() <= 8, "{node}");
                assert_eq!(
                    node["Rows Removed by Filter"].as_u64().unwrap_or(0),
                    0,
                    "{node}"
                );
                found += 1;
            }
            if let Some(children) = node["Plans"].as_array() {
                for child in children {
                    found += check_seeks(child);
                }
            }
            found
        }
        assert_eq!(
            check_seeks(&parsed[0]["Plan"]),
            2,
            "both pending statuses must seek independently"
        );
    }

    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}
#[tokio::test]
#[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
async fn session_text_timeline_pages_seek_past_metadata_postgres() {
    use super::*;
    use crate::memory::SessionTimelineStore;
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_text_pages_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!(
        "{url}{separator}options=-csearch_path%3D{schema}%2Cpublic%20-capplication_name%3D{schema}"
    );
    let store = PostgresStore::new(&scoped, 4).await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'text-page-status-'||i,'2026-11-01T01:00:00Z','Runtime-ProviderRecovery','tool_output','runtime/provider_recovered',jsonb_build_object('session_id','text-page-session','root_turn_id','root','runtime_force_evaluation',true,'dependency_id','dependency','recovery_event_id','recovery') FROM generate_series(0,4095) AS n(i)").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES ('text-page-one','2026-10-31T01:00:00Z','Human','session_message','chat/user_message','{}'),('text-page-two','2026-10-31T01:01:00Z','Model','session_message','chat/reply','{\"text\":\"readable\"}')").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final) SELECT 'text-page-session',id,id,sequence,'root',CASE WHEN topic='runtime/provider_recovered' THEN 1000000+sequence ELSE sequence END,'progress',TRUE FROM events WHERE id LIKE 'text-page-%'").execute(&store.pool).await.unwrap();
    sqlx::query("DROP INDEX idx_pg_session_message_timeline_text_page")
        .execute(&store.pool)
        .await
        .unwrap();
    store.migrate_session_timeline_text_pages().await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM session_message_timeline WHERE metadata_only"
        )
        .fetch_one(&store.pool)
        .await
        .unwrap(),
        4096
    );
    let page = store
        .query_session_text_timeline("text-page-session", None, 2)
        .await
        .unwrap();
    assert_eq!(
        page.iter()
            .map(|item| item.entry_id.as_str())
            .collect::<Vec<_>>(),
        ["text-page-one", "text-page-two"]
    );
    let before = super::super::SessionTimelineCursor {
        visible_at_micros: page[0].visible_at_micros,
        entry_id: page[0].entry_id.clone(),
    };
    assert!(store
        .query_session_text_timeline("text-page-session", Some(&before), 2)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .query_session_timeline("text-page-session", None, 2)
        .await
        .unwrap()
        .iter()
        .all(|item| item.entry_id.starts_with("text-page-status-")));
    assert!(store
        .session_timeline_entry("text-page-session", "text-page-status-4095")
        .await
        .unwrap()
        .is_some());
    sqlx::query("ANALYZE session_message_timeline")
        .execute(&store.pool)
        .await
        .unwrap();
    sqlx::query("ANALYZE events")
        .execute(&store.pool)
        .await
        .unwrap();
    for has_before in [false, true] {
        let statement = session_timeline_page_statement(false, has_before, true);
        let explain = format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}");
        let mut query = sqlx::query_scalar::<_, JsonValue>(&explain).bind("text-page-session");
        if has_before {
            query = query.bind(before.visible_at_micros).bind(&before.entry_id);
        }
        let plan = query.bind(2_i64).fetch_one(&store.pool).await.unwrap();
        let encoded = serde_json::to_string(&plan).unwrap();
        assert!(
            encoded.contains("idx_pg_session_message_timeline_text_page"),
            "{encoded}"
        );
        fn inspect(node: &JsonValue) {
            if let Some(object) = node.as_object() {
                if object.get("Relation Name").and_then(JsonValue::as_str)
                    == Some("session_message_timeline")
                {
                    assert_eq!(
                        object
                            .get("Rows Removed by Filter")
                            .and_then(JsonValue::as_u64)
                            .unwrap_or(0),
                        0,
                        "{node}"
                    );
                    assert!(
                        object
                            .get("Actual Rows")
                            .and_then(JsonValue::as_u64)
                            .unwrap_or(0)
                            <= 2,
                        "{node}"
                    );
                }
                if object.get("Relation Name").and_then(JsonValue::as_str) == Some("events") {
                    assert!(
                        object
                            .get("Actual Rows")
                            .and_then(JsonValue::as_u64)
                            .unwrap_or(0)
                            <= 1,
                        "{node}"
                    );
                    assert!(
                        object
                            .get("Actual Loops")
                            .and_then(JsonValue::as_u64)
                            .unwrap_or(0)
                            <= 2,
                        "{node}"
                    );
                    assert!(
                        object
                            .get("Index Cond")
                            .and_then(JsonValue::as_str)
                            .is_some_and(|condition| condition.contains("id =")),
                        "{node}"
                    );
                }
                for value in object.values() {
                    inspect(value);
                }
            } else if let Some(array) = node.as_array() {
                for value in array {
                    inspect(value);
                }
            }
        }
        inspect(&plan);
    }
    // The normal writer must classify new rows exactly like the bounded
    // backfill, without suppressing friendly recovery explanations.
    for (id, text) in [
        ("text-page-new-status", None),
        (
            "text-page-readable-status",
            Some("Service resumed; continuing work."),
        ),
    ] {
        let mut payload = serde_json::json!({"session_id":"text-page-session","root_turn_id":"root","runtime_force_evaluation":true,"dependency_id":"dependency","recovery_event_id":"recovery"});
        if let Some(text) = text {
            payload["text"] = serde_json::json!(text);
        }
        store
            .append(Event::new(
                id.into(),
                "Runtime-ProviderRecovery".into(),
                "tool_output".into(),
                "runtime/provider_recovered".into(),
                serde_json::from_value(payload).unwrap(),
            ))
            .await
            .unwrap();
    }
    assert!(sqlx::query_scalar::<_, bool>(
        "SELECT metadata_only FROM session_message_timeline WHERE session_id=$1 AND entry_id=$2"
    )
    .bind("text-page-session")
    .bind("text-page-new-status")
    .fetch_one(&store.pool)
    .await
    .unwrap());
    let readable_page = store
        .query_session_text_timeline("text-page-session", None, 3)
        .await
        .unwrap();
    assert_eq!(
        readable_page
            .iter()
            .map(|item| item.entry_id.as_str())
            .collect::<Vec<_>>(),
        [
            "text-page-one",
            "text-page-two",
            "text-page-readable-status"
        ]
    );
    let newest_page = store
        .query_session_text_timeline("text-page-session", None, 2)
        .await
        .unwrap();
    assert_eq!(newest_page, readable_page[1..]);
    let cursor = super::super::SessionTimelineCursor {
        visible_at_micros: newest_page[0].visible_at_micros,
        entry_id: newest_page[0].entry_id.clone(),
    };
    assert_eq!(
        store
            .query_session_text_timeline("text-page-session", Some(&cursor), 2)
            .await
            .unwrap(),
        readable_page[..1]
    );
    store.migrate_session_timeline_text_pages().await.unwrap();
    assert_eq!(
        store
            .query_session_text_timeline("text-page-session", None, 3)
            .await
            .unwrap(),
        readable_page
    );
    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL test database"]
async fn update_session_concurrent_title_and_isolation_postgres() {
    use super::PostgresStore;
    use crate::memory::{
        NewAgent, NewCognitiveContext, NewSession, SessionContextSharing, SessionDirectoryStore,
        SessionMountKind, SessionUpdate,
    };
    use std::sync::Arc;

    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL required");
    let schema = format!(
        "morphz_session_patch_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic");
    let store = Arc::new(PostgresStore::new(&scoped, 4).await.unwrap());
    store
        .create_agent(NewAgent {
            id: "pg-partial-agent".into(),
            title: "Agent".into(),
            root_context_id: "pg-partial-ctx".into(),
        })
        .await
        .unwrap();
    store
        .create_context(NewCognitiveContext {
            id: "pg-partial-ctx".into(),
            agent_id: "pg-partial-agent".into(),
            title: "Context".into(),
        })
        .await
        .unwrap();

    for i in 0..10 {
        let sid = format!("pg-sess-race-{i}");
        store
            .create_session(NewSession {
                id: sid.clone(),
                agent_id: "pg-partial-agent".into(),
                context_id: "pg-partial-ctx".into(),
                parent_session_id: None,
                title: format!("Initial-{i}"),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        let s_iso = Arc::clone(&store);
        let s_title = Arc::clone(&store);
        let sid_iso = sid.clone();
        let sid_title = sid.clone();
        let expected_title = format!("Concurrent-{i}");
        let (res_iso, res_title) = tokio::join!(
            async move {
                s_iso
                    .update_session(
                        &sid_iso,
                        SessionUpdate {
                            context_sharing: Some(SessionContextSharing::Isolated),
                            ..Default::default()
                        },
                    )
                    .await
            },
            async move {
                s_title
                    .update_session(
                        &sid_title,
                        SessionUpdate {
                            title: Some(expected_title),
                            ..Default::default()
                        },
                    )
                    .await
            }
        );
        assert!(res_iso.unwrap().is_some());
        assert!(res_title.unwrap().is_some());
        let final_session = store.get_session(&sid).await.unwrap().unwrap();
        assert_eq!(final_session.title, format!("Concurrent-{i}"));
        assert_eq!(
            final_session.context_sharing,
            SessionContextSharing::Isolated
        );
    }

    store.pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}
