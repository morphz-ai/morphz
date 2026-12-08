use super::*;
use sqlx::{Execute, Row};

const ASSISTANT: &str = "chat/assistant_call";

fn windows() -> [PromptCacheRead<'static>; 4] {
    let read = PromptCacheRead {
        session_id: "sparse",
        through: 26000,
        visibility_snapshot: None,
        window: PromptCacheWindow::RecentCalls,
    };
    [
        read,
        PromptCacheRead {
            window: PromptCacheWindow::Seed("event-2"),
            ..read
        },
        PromptCacheRead {
            session_id: "large",
            window: PromptCacheWindow::Lineage {
                from: 2001,
                root_turn_id: Some("root"),
            },
            ..read
        },
        PromptCacheRead {
            window: PromptCacheWindow::Lineage {
                from: 26000,
                root_turn_id: None,
            },
            ..read
        },
    ]
}

fn expect() -> [Vec<(i64, Option<i64>)>; 4] {
    [
        vec![(1, Some(2)), (1, Some(26000))],
        vec![(1, Some(2))],
        vec![(0, None)],
        vec![(1, Some(26000))],
    ]
}

#[tokio::test]
async fn sqlite_prompt_cache_windows_seek_and_enforce_budget() {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql("CREATE TABLE events (id TEXT PRIMARY KEY,session_id TEXT,root_turn_id TEXT,
        type TEXT,topic TEXT,timestamp TEXT,actor TEXT,payload TEXT);
        CREATE INDEX idx_events_session_sequence ON events(session_id);
        CREATE INDEX idx_events_session_topic ON events(session_id,topic);
        WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<26000)
        INSERT INTO events SELECT 'event-'||n,CASE WHEN n IN (2,26000) THEN 'sparse' ELSE 'large' END,
        CASE WHEN n IN (2,26000) THEN 'root' ELSE 'wrong-root' END,
        CASE WHEN n IN (2,26000) THEN 'agent_call' ELSE 'noise' END,
        CASE WHEN n IN (2,26000) THEN 'chat/assistant_call' ELSE 'unrelated' END,
        '2026-01-01T00:00:00Z','testing','{}' FROM nums; ANALYZE events;")
        .execute(&pool).await.unwrap();
    for ((read, rows), index) in windows().into_iter().zip(expect()).zip([
        "idx_events_session_topic (session_id=? AND topic=? AND rowid<?)",
        "sqlite_autoindex_events_1 (id=?)",
        "idx_events_session_sequence (session_id=? AND rowid>? AND rowid<?)",
        "idx_events_session_sequence (session_id=? AND rowid>? AND rowid<?)",
    ]) {
        let mut builder = sqlite_query(read);
        let actual = builder.build().fetch_all(&pool).await.unwrap();
        assert_eq!(
            actual
                .iter()
                .map(|r| (r.get("fits"), r.get("sequence")))
                .collect::<Vec<_>>(),
            rows
        );
        let mut builder = sqlite_query(read);
        let mut query = builder.build();
        let sql = format!("EXPLAIN QUERY PLAN {}", query.sql());
        let plan = sqlx::query_with(&sql, query.take_arguments().unwrap().unwrap())
            .fetch_all(&pool)
            .await
            .unwrap();
        let detail = plan
            .iter()
            .map(|r| r.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(detail.contains(index), "{detail}");
        assert!(!detail.contains("SCAN events"), "{detail}");
    }
    sqlx::query(
        "UPDATE events SET payload=json_object('text',hex(zeroblob(?))) WHERE id='event-2'",
    )
    .bind(PAGE_BYTES / 2)
    .execute(&pool)
    .await
    .unwrap();
    let row = sqlite_query(windows()[0])
        .build()
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<i64, _>("fits"),
            row.get::<Option<String>, _>("payload")
        ),
        (0, None)
    );
    let foreign_seed = PromptCacheRead {
        session_id: "large",
        ..windows()[1]
    };
    let row = sqlite_query(foreign_seed)
        .build()
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<i64, _>("fits"),
            row.get::<Option<String>, _>("payload")
        ),
        (1, None)
    );
    let older = PromptCacheRead {
        through: 25999,
        ..windows()[0]
    };
    assert_eq!(
        sqlite_query(older)
            .build()
            .fetch_one(&pool)
            .await
            .unwrap()
            .get::<i64, _>("fits"),
        0
    );
}

#[tokio::test]
#[ignore = "requires an explicitly prepared dedicated PostgreSQL test database"]
async fn postgres_prompt_cache_windows_seek_and_enforce_budget() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("dedicated PostgreSQL URL required");
    let mut connection = sqlx::PgPool::connect(&url)
        .await
        .unwrap()
        .acquire()
        .await
        .unwrap();
    sqlx::raw_sql("CREATE TEMP TABLE events(sequence BIGSERIAL PRIMARY KEY,id TEXT UNIQUE,
        session_id TEXT,root_turn_id TEXT,type TEXT,topic TEXT,timestamp TEXT,actor TEXT,payload JSONB,
        append_xid xid8 NOT NULL DEFAULT pg_current_xact_id());
        CREATE INDEX idx_pg_events_session_sequence ON events(session_id,sequence);
        CREATE INDEX idx_pg_events_session_topic_sequence ON events(session_id,topic,sequence DESC);
        INSERT INTO events(id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
        SELECT 'event-'||n,CASE WHEN n IN (2,26000) THEN 'sparse' ELSE 'large' END,
        CASE WHEN n IN (2,26000) THEN 'root' ELSE 'wrong-root' END,
        CASE WHEN n IN (2,26000) THEN 'agent_call' ELSE 'noise' END,
        CASE WHEN n IN (2,26000) THEN 'chat/assistant_call' ELSE 'unrelated' END,
        '2026-01-01T00:00:00Z','testing','{}'::jsonb FROM generate_series(1,26000) n;
        ANALYZE events;")
        .execute(&mut *connection).await.unwrap();
    for ((read, rows), index) in windows().into_iter().zip(expect()).zip([
        "idx_pg_events_session_topic_sequence",
        "events_id_key",
        "idx_pg_events_session_sequence",
        "idx_pg_events_session_sequence",
    ]) {
        let mut builder = postgres_query(read);
        let actual = builder.build().fetch_all(&mut *connection).await.unwrap();
        assert_eq!(
            actual
                .iter()
                .map(|r| (i64::from(r.get::<i32, _>("fits")), r.get("sequence")))
                .collect::<Vec<_>>(),
            rows
        );
        let mut builder = postgres_query(read);
        let mut query = builder.build();
        let sql = format!("EXPLAIN (ANALYZE, FORMAT JSON) {}", query.sql());
        let plan: serde_json::Value =
            sqlx::query_scalar_with(&sql, query.take_arguments().unwrap().unwrap())
                .fetch_one(&mut *connection)
                .await
                .unwrap();
        let plan = plan.to_string();
        assert!(plan.contains(index), "{plan}");
        // The final small sort/CTE scans are bounded; a base-table sequential
        // scan or bitmap scan in the candidate or point lookup is not.
        assert!(
            !plan.contains("\"Node Type\":\"Seq Scan\"") && !plan.contains("Bitmap Heap Scan"),
            "{plan}"
        );
    }
    let snapshot: String = sqlx::query_scalar("SELECT pg_current_snapshot()::text")
        .fetch_one(&mut *connection)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO events(id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
        VALUES('later','sparse','root','agent_call',$1,'2026-01-01T00:00:00Z','testing','{}')",
    )
    .bind(ASSISTANT)
    .execute(&mut *connection)
    .await
    .unwrap();
    let read = PromptCacheRead {
        through: 26001,
        visibility_snapshot: Some(&snapshot),
        ..windows()[0]
    };
    let actual = postgres_query(read)
        .build()
        .fetch_all(&mut *connection)
        .await
        .unwrap();
    assert_eq!(
        actual
            .iter()
            .map(|r| r.get::<i64, _>("sequence"))
            .collect::<Vec<_>>(),
        vec![2, 26000]
    );
    sqlx::query(
        "UPDATE events SET payload=jsonb_build_object('text',repeat('界', $1)) WHERE id='event-2'",
    )
    .bind((PAGE_BYTES / 3) as i32)
    .execute(&mut *connection)
    .await
    .unwrap();
    let row = postgres_query(windows()[0])
        .build()
        .fetch_one(&mut *connection)
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<i32, _>("fits"),
            row.get::<Option<String>, _>("payload")
        ),
        (0, None)
    );
}
