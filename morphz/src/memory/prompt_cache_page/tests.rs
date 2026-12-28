use super::*;
use sqlx::{Execute, Row};

const ASSISTANT: &str = "chat/assistant_call";

const WAIT_FIXTURE: &str = r#"INSERT INTO events(id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
    VALUES ('wait','waiting','current','agent_call','runtime/thread_waiting','2026-01-01T00:00:00Z','Runtime',
    '{"attempt_id":"a","prompt_cache_lineage_step":{"activation_id":"a"},"text":"private","tool_calls":[1]}'),
    ('peer-wait','waiting','peer','agent_call','runtime/thread_waiting','2026-01-01T00:00:00Z','Runtime',
    '{"prompt_cache_lineage_step":{"activation_id":"b"}}'),
    ('old-wait','waiting','current','agent_call','runtime/thread_waiting','2026-01-01T00:00:00Z','Runtime','{}'),
    ('foreign','other','current','agent_call','runtime/thread_waiting','2026-01-01T00:00:00Z','Runtime',
    '{"prompt_cache_lineage_step":{"activation_id":"c"}}'),
    ('untrusted','waiting','current','agent_call','runtime/thread_waiting','2026-01-01T00:00:00Z','Other',
    '{"prompt_cache_lineage_step":{"activation_id":"d"}}')"#;

fn wait_windows() -> impl Iterator<Item = (PromptCacheRead<'static>, usize)> {
    [(Some("unknown"), 0), (Some("current"), 1), (None, 2)]
        .into_iter()
        .map(|(root_turn_id, len)| {
            (
                PromptCacheRead {
                    session_id: "waiting",
                    through: 27000,
                    window: PromptCacheWindow::Lineage {
                        from: 26001,
                        root_turn_id,
                    },
                    ..windows()[0]
                },
                len,
            )
        })
}

fn check_wait_projection(payload: &[u8]) {
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(payload).unwrap(),
        serde_json::json!({"root_turn_id":"current","attempt_id":"a",
            "prompt_cache_lineage_step":{"activation_id":"a"}})
    );
}

#[test]
fn incomplete_or_discontinuous_chunks_never_return_partial_events() {
    let mut missing = Chunks::default();
    assert!(missing.push(1, 0, 2, b"{").unwrap().is_none());
    assert!(missing.finish().is_none());
    let mut fragment = Chunks::default();
    assert!(fragment.push(1, 0, 2, b"{").unwrap().is_none());
    assert!(fragment.push(2, 1, 2, b"}").is_err());
    assert!(fragment.push(1, 0, 2, b"}").is_err());
}

#[tokio::test]
async fn sqlite_prompt_cache_resolves_seed_outside_large_recent_tail() {
    use crate::memory::{sqlite::SqliteStore, EventStore};
    let dir = tempfile::tempdir().unwrap();
    let store = SqliteStore::new(dir.path().join("large.db").to_str().unwrap())
        .await
        .unwrap();
    // A sibling produces 32 more calls carrying >12 MiB in total. Seek the
    // original root directly, projecting only pointers, then fetch its Seed.
    sqlx::raw_sql("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<33)
        INSERT INTO events(rowid,id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
        SELECT i,'call-'||i,'sparse',CASE WHEN i=1 THEN 'root' ELSE 'peer' END,'agent_call','chat/assistant_call','2026-01-01T00:00:00Z','test',
        CASE WHEN i=33 THEN json_object('session_id','sparse','prompt_cache_lineage_step',
            json_object('version',4,'seed_event_id','call-1','seed_event_sequence',1,'appended_deltas',json_array()))
        ELSE json_object('session_id','sparse','prompt_cache_transport_seed',
            json_object('version',4,'content',hex(zeroblob(210000)))) END FROM n;")
        .execute(store.pool()).await.unwrap();
    let read = PromptCacheRead {
        max_bytes: 512 * 1024,
        through: 33,
        ..windows()[0]
    };
    let tail = store.read_prompt_cache_events(read).await.unwrap().unwrap();
    assert_eq!(tail.len(), 2);
    assert_eq!(tail[0].sequence, Some(1));
    assert!(serde_json::to_vec(&tail).unwrap().len() < 16 * 1024);
    let latest = tail.last().unwrap();
    let id = latest.payload["seed_event_id"].as_str().unwrap();
    let seed = store
        .read_prompt_cache_events(PromptCacheRead {
            window: PromptCacheWindow::Seed(id),
            ..read
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(seed.len(), 1);
    assert_eq!(
        seed[0].sequence,
        latest.payload["seed_event_sequence"].as_u64()
    );
    assert_eq!(
        seed[0].payload["prompt_cache_transport_seed"]["content"]
            .as_str()
            .unwrap()
            .len(),
        420000
    );
    let chain = store
        .read_prompt_cache_events(PromptCacheRead {
            window: PromptCacheWindow::Lineage {
                from: 1,
                root_turn_id: None,
            },
            ..read
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(chain.len(), 33);
    assert!(chain
        .iter()
        .all(|e| !e.payload.contains_key("prompt_cache_transport_seed")));
    assert_eq!(
        chain[32].payload["prompt_cache_lineage_step"]["seed_event_id"],
        "call-1"
    );
}

#[tokio::test]
async fn sqlite_cache_reads_across_batches_only_with_complete_evidence() {
    use crate::memory::{sqlite::SqliteStore, EventStore};
    let dir = tempfile::tempdir().unwrap();
    let store = SqliteStore::new(dir.path().join("chain.db").to_str().unwrap())
        .await
        .unwrap();
    let n = 2 * FETCH_ROWS as u64;
    // A chain may end exactly on a transfer boundary. A newer, visible
    // result on a later page must never be silently dropped for lack of room.
    sqlx::query("WITH RECURSIVE nums(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM nums WHERE i<=?)
        INSERT INTO events(rowid,id,session_id,context_id,root_turn_id,type,topic,timestamp,actor,payload)
        SELECT i,'call-'||i,'large','shared','root','agent_call','chat/assistant_call',
        '2026-01-01T00:00:00Z','test',json_object('principal_id','owner','tool_calls',
        json_array(json_object('id','proof-id','function',json_object('name','context_tx')))) FROM nums")
        .bind(n as i64).execute(store.pool()).await.unwrap();
    for window in [windows()[2].window, proof_window(1).window] {
        let mut read = PromptCacheRead {
            session_id: "large",
            through: n,
            max_bytes: CHUNK_BYTES as usize,
            window,
            ..windows()[0]
        };
        if let PromptCacheWindow::Lineage { from, .. } = &mut read.window {
            *from = 1;
        }
        let rows = sqlite_query(read)
            .build()
            .fetch_all(store.pool())
            .await
            .unwrap();
        let size = rows[0].get::<i64, _>("bytes") as usize;
        read.max_bytes = size * n as usize;
        let events = store.read_prompt_cache_events(read).await.unwrap().unwrap();
        assert!(events.iter().map(|e| e.sequence.unwrap()).eq(1..=n));
        read.through = n + 1;
        assert!(store
            .read_prompt_cache_events(read)
            .await
            .unwrap()
            .is_none());
        read.max_bytes += size;
        let events = store.read_prompt_cache_events(read).await.unwrap().unwrap();
        assert!(events.iter().map(|e| e.sequence.unwrap()).eq(1..=n + 1));
        read.max_bytes -= 1;
        assert!(store
            .read_prompt_cache_events(read)
            .await
            .unwrap()
            .is_none());
    }
}

fn windows() -> [PromptCacheRead<'static>; 10] {
    let read = PromptCacheRead {
        session_id: "sparse",
        max_bytes: 2 * CHUNK_BYTES as usize,
        through: 26000,
        visibility_snapshot: None,
        window: PromptCacheWindow::CallPointers {
            root_turn_id: "root",
            version: 4,
        },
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
        proof_window(25990),
        proof_window(1),
        PromptCacheRead {
            window: PromptCacheWindow::BranchSeed { contract: "match" },
            ..read
        },
        PromptCacheRead {
            window: PromptCacheWindow::ConcurrentSeed {
                after: 1,
                context_version: 1259,
                contract: "match",
            },
            ..read
        },
        PromptCacheRead {
            window: PromptCacheWindow::LatestUserRoute,
            through: 25998,
            ..read
        },
        PromptCacheRead {
            session_id: "large",
            window: PromptCacheWindow::UserPosture {
                context_id: "shared",
                thread_id: "original",
                after: 4,
            },
            through: 25998,
            ..read
        },
    ]
}

fn proof_window(from: u64) -> PromptCacheRead<'static> {
    PromptCacheRead {
        session_id: "sparse",
        max_bytes: 4096,
        through: 25998,
        visibility_snapshot: None,
        window: PromptCacheWindow::MindEvidence {
            from,
            context_id: "shared",
            principal_id: "owner",
        },
    }
}

fn expect() -> [Vec<(i64, Option<i64>)>; 10] {
    [
        vec![(1, Some(2)), (1, Some(26000))],
        vec![(1, Some(2))],
        vec![(1, None)],
        vec![(1, Some(26000))],
        vec![(1, Some(25994))],
        vec![(1, Some(25994))],
        vec![(1, Some(2))],
        vec![(1, Some(2))],
        vec![(1, Some(3))],
        vec![(1, Some(9))],
    ]
}

#[tokio::test]
async fn sqlite_prompt_cache_windows_seek_and_enforce_budget() {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql("CREATE TABLE events (id TEXT PRIMARY KEY,session_id TEXT,root_turn_id TEXT,
        type TEXT,topic TEXT,timestamp TEXT,actor TEXT,payload TEXT);
        CREATE INDEX idx_events_session_sequence ON events(session_id);
        CREATE INDEX idx_events_session_topic ON events(session_id,topic);
        CREATE INDEX IF NOT EXISTS idx_events_session_cache_seed
            ON events(session_id, json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest'))
            WHERE topic='chat/assistant_call' AND type='agent_call'
              AND json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest') IS NOT NULL;
        CREATE INDEX idx_events_session_root ON events(session_id,root_turn_id);
        WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<26000)
        INSERT INTO events SELECT 'event-'||n,CASE WHEN n IN (2,26000) THEN 'sparse' ELSE 'large' END,
        CASE WHEN n IN (2,26000) THEN 'root' ELSE 'wrong-root' END,
        CASE WHEN n IN (2,26000) THEN 'agent_call' ELSE 'noise' END,
        CASE WHEN n IN (2,26000) THEN 'chat/assistant_call' ELSE 'unrelated' END,
        '2026-01-01T00:00:00Z','testing','{}' FROM nums;
        ALTER TABLE events ADD COLUMN context_id TEXT DEFAULT 'shared';
        ALTER TABLE events ADD COLUMN thread_id TEXT DEFAULT 'peer';
        CREATE INDEX idx_events_context_sequence ON events(context_id);
        UPDATE events SET payload=json_object('prompt_cache_transport_seed',json_object('version',4,'context_version',1259,'session_contract_digest','match')) WHERE rowid=2;
        UPDATE events SET type='agent_call', topic='chat/assistant_call',
        context_id=CASE WHEN rowid=25996 THEN 'other' ELSE 'shared' END,
        payload=json_object('principal_id',CASE WHEN rowid=25995 THEN 'other' ELSE 'owner' END,
        'text','not projected','tool_calls',json_array(json_object('id','proof-id',
        'function',json_object('name',CASE WHEN rowid=25997 THEN 'read' ELSE 'context_tx' END,
        'arguments','not projected')))) WHERE rowid IN (25994,25995,25996,25997,25999);
        UPDATE events SET session_id='sparse',type='session_message',topic='chat/user_message',
        payload=json_object('principal_id','owner','text','not projected','session_io',
            json_object('request',json_object('lane',json_object('id','my-lane'))))
        WHERE rowid=3;
        CREATE INDEX idx_events_context_thread_type_topic
            ON events(context_id,thread_id,type,topic);
        UPDATE events SET type='runtime_control',topic='runtime/turn_posture',
          thread_id=CASE WHEN rowid IN (5,9,25999) THEN 'original' ELSE 'receipt-'||rowid END,
          payload=json_object('posture',CASE WHEN rowid=9 THEN 'work' ELSE 'chat' END,
            'reason','cached_work','principal_id','owner','text','not projected')
          WHERE rowid BETWEEN 5 AND 25993 OR rowid=25999;
         ANALYZE events;")
        .execute(&pool).await.unwrap();
    for ((read, rows), index) in windows().into_iter().zip(expect()).zip([
        "idx_events_session_topic (session_id=? AND topic=? AND rowid<?)",
        "sqlite_autoindex_events_1 (id=?)",
        "idx_events_session_root (session_id=? AND root_turn_id=? AND rowid>? AND rowid<?)",
        "idx_events_session_sequence (session_id=? AND rowid>? AND rowid<?)",
        "idx_events_context_sequence (context_id=? AND rowid>? AND rowid<?)",
        "idx_events_context_sequence (context_id=? AND rowid>? AND rowid<?)",
        "idx_events_session_cache_seed",
        "idx_events_session_topic (session_id=? AND topic=? AND rowid>? AND rowid<?)",
        "idx_events_session_topic (session_id=? AND topic=? AND rowid<?)",
        "idx_events_context_thread_type_topic (context_id=? AND thread_id=? AND type=? AND topic=? AND rowid>? AND rowid<?)",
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
        if matches!(read.window, PromptCacheWindow::UserPosture { .. }) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(body["posture"], "work");
            assert_eq!(body["principal_id"], "owner");
            assert!(body.get("text").is_none());
        }
        if matches!(read.window, PromptCacheWindow::LatestUserRoute) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(
                body,
                serde_json::json!({
                    "context_id": "shared", "principal_id": "owner", "lane_id": "my-lane"
                })
            );
        }
        if matches!(
            read.window,
            PromptCacheWindow::MindEvidence { from: 25990, .. }
        ) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(body["call_id"], "proof-id");
            assert_eq!(body["thread_id"], "peer");
            assert!(!body.to_string().contains("not projected"));
        }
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
    sqlx::query("UPDATE events SET payload=json_object('session_id','sparse','prompt_cache_transport_seed',json_object('version',4,'data',hex(zeroblob(?)))) WHERE id='event-2'").bind(CHUNK_BYTES/2+100).execute(&pool).await.unwrap();
    let tail = sqlite_query(windows()[0])
        .build()
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(tail.len(), 2);
    let pointer = tail[0].get::<Vec<u8>, _>("payload");
    assert!(pointer.len() < 512);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&pointer).unwrap()["seed_version"],
        4
    );
    let chunks = sqlite_query(windows()[1])
        .build()
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(chunks.len(), 2);
    let mut decoded = Chunks::default();
    let mut result = None;
    for chunk in chunks {
        result = decoded
            .push(
                chunk.get("sequence"),
                chunk.get("pos"),
                chunk.get("bytes"),
                chunk.get("payload"),
            )
            .unwrap();
    }
    let record = result.unwrap();
    assert!(
        record["prompt_cache_transport_seed"]["data"]
            .as_str()
            .unwrap()
            .len()
            > CHUNK_BYTES as usize
    );
    let too_large = PromptCacheRead {
        max_bytes: CHUNK_BYTES as usize,
        ..windows()[1]
    };
    let row = sqlite_query(too_large)
        .build()
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<i64, _>("fits"),
            row.get::<Option<Vec<u8>>, _>("payload")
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
            row.get::<Option<Vec<u8>>, _>("payload")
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
        1
    );
    sqlx::query(WAIT_FIXTURE).execute(&pool).await.unwrap();
    for (window, expected) in wait_windows() {
        let rows = sqlite_query(window).build().fetch_all(&pool).await.unwrap();
        let data: Vec<_> = rows
            .iter()
            .filter_map(|r| r.get::<Option<Vec<u8>>, _>("payload"))
            .collect();
        assert_eq!(data.len(), expected);
        if expected > 0 {
            check_wait_projection(&data[0]);
        }
    }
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
        CREATE INDEX IF NOT EXISTS idx_pg_events_session_cache_seed
                    ON events(session_id, (payload#>>'{prompt_cache_transport_seed,session_contract_digest}'), sequence DESC)
                    WHERE topic='chat/assistant_call' AND type='agent_call'
                      AND payload#>>'{prompt_cache_transport_seed,session_contract_digest}' IS NOT NULL;
        CREATE INDEX idx_pg_events_session_root_sequence ON events(session_id,root_turn_id,sequence DESC);
        INSERT INTO events(id,session_id,root_turn_id,type,topic,timestamp,actor,payload)
        SELECT 'event-'||n,CASE WHEN n IN (2,26000) THEN 'sparse' ELSE 'large' END,
        CASE WHEN n IN (2,26000) THEN 'root' ELSE 'wrong-root' END,
        CASE WHEN n IN (2,26000) THEN 'agent_call' ELSE 'noise' END,
        CASE WHEN n IN (2,26000) THEN 'chat/assistant_call' ELSE 'unrelated' END,
        '2026-01-01T00:00:00Z','testing','{}'::jsonb FROM generate_series(1,26000) n;
        ALTER TABLE events ADD COLUMN context_id TEXT DEFAULT 'shared';
        ALTER TABLE events ADD COLUMN thread_id TEXT DEFAULT 'peer';
        CREATE INDEX idx_pg_events_context_sequence ON events(context_id,sequence);
        UPDATE events SET payload=jsonb_build_object('prompt_cache_transport_seed',jsonb_build_object('version',4,'context_version',1259,'session_contract_digest','match')) WHERE sequence=2;
        UPDATE events SET type='agent_call', topic='chat/assistant_call',
        context_id=CASE WHEN sequence=25996 THEN 'other' ELSE 'shared' END,
        payload=jsonb_build_object('principal_id',CASE WHEN sequence=25995 THEN 'other' ELSE 'owner' END,
        'text','not projected','tool_calls',jsonb_build_array(jsonb_build_object('id','proof-id',
        'function',jsonb_build_object('name',CASE WHEN sequence=25997 THEN 'read' ELSE 'context_tx' END,
        'arguments','not projected')))) WHERE sequence IN (25994,25995,25996,25997,25999);

        UPDATE events SET session_id='sparse',type='session_message',topic='chat/user_message',
        payload=jsonb_build_object('principal_id','owner','text','not projected','session_io',
            jsonb_build_object('request',jsonb_build_object('lane',jsonb_build_object('id','my-lane'))))
        WHERE sequence=3;
        CREATE INDEX idx_pg_events_context_thread_type_topic_sequence
            ON events(context_id,thread_id,type,topic,sequence DESC);
        UPDATE events SET type='runtime_control',topic='runtime/turn_posture',
          thread_id=CASE WHEN sequence IN (5,9,25999) THEN 'original' ELSE 'receipt-'||sequence END,
          payload=jsonb_build_object('posture',CASE WHEN sequence=9 THEN 'work' ELSE 'chat' END,
            'reason','cached_work','principal_id','owner','text','not projected')
          WHERE sequence BETWEEN 5 AND 25993 OR sequence=25999;
        ANALYZE events;")
        .execute(&mut *connection).await.unwrap();
    for ((read, rows), index) in windows().into_iter().zip(expect()).zip([
        "idx_pg_events_session_topic_sequence",
        "events_id_key",
        "idx_pg_events_session_root_sequence",
        "idx_pg_events_session_sequence",
        "idx_pg_events_context_sequence",
        "idx_pg_events_context_sequence",
        "idx_pg_events_session_cache_seed",
        "idx_pg_events_session_cache_seed",
        "idx_pg_events_session_topic_sequence",
        "idx_pg_events_context_thread_type_topic_sequence",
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
        if matches!(read.window, PromptCacheWindow::UserPosture { .. }) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(body["posture"], "work");
            assert_eq!(body["principal_id"], "owner");
            assert!(body.get("text").is_none());
        }
        if matches!(read.window, PromptCacheWindow::LatestUserRoute) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(
                body,
                serde_json::json!({
                    "context_id": "shared", "principal_id": "owner", "lane_id": "my-lane"
                })
            );
        }
        if matches!(
            read.window,
            PromptCacheWindow::MindEvidence { from: 25990, .. }
        ) {
            let raw = actual[0].get::<Vec<u8>, _>("payload");
            let body = serde_json::from_slice::<serde_json::Value>(&raw).unwrap();
            assert_eq!(body["call_id"], "proof-id");
            assert_eq!(body["thread_id"], "peer");
            assert!(!body.to_string().contains("not projected"));
        }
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
        VALUES('later','sparse','root','agent_call',$1,'2026-01-01T00:00:00Z','testing',
            jsonb_build_object('prompt_cache_transport_seed',jsonb_build_object(
                'version',4,'context_version',1259,'session_contract_digest','match')))",
    )
    .bind(ASSISTANT)
    .execute(&mut *connection)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO events(id,session_id,context_id,thread_id,type,topic,timestamp,actor,payload)
        VALUES('settled','large','shared','original','runtime_control','runtime/turn_posture',
        '2026-01-01T00:00:00Z','testing',jsonb_build_object('posture','chat'))",
    )
    .execute(&mut *connection)
    .await
    .unwrap();
    for (visibility_snapshot, expected) in [(Some(snapshot.as_str()), 25999_i64), (None, 26002)] {
        let lookup = PromptCacheRead {
            through: 26002,
            visibility_snapshot,
            ..windows()[9]
        };
        let row = postgres_query(lookup)
            .build()
            .fetch_one(&mut *connection)
            .await
            .unwrap();
        assert_eq!(row.get::<i64, _>("sequence"), expected);
    }
    let read = PromptCacheRead {
        through: 26001,
        visibility_snapshot: Some(&snapshot),
        ..windows()[0]
    };
    for search in &windows()[6..=7] {
        for (visibility_snapshot, expected) in [(Some(snapshot.as_str()), 2_i64), (None, 26001)] {
            let lookup = PromptCacheRead {
                through: 26001,
                visibility_snapshot,
                ..*search
            };
            let row = postgres_query(lookup)
                .build()
                .fetch_one(&mut *connection)
                .await
                .unwrap();
            assert_eq!(row.get::<i64, _>("sequence"), expected);
        }
    }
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
    sqlx::query("UPDATE events SET payload=jsonb_build_object('session_id','sparse','prompt_cache_transport_seed',jsonb_build_object('version',4,'data',repeat('界', $1))) WHERE id='event-2'").bind((CHUNK_BYTES/3+100) as i32).execute(&mut *connection).await.unwrap();
    let tail = postgres_query(windows()[0])
        .build()
        .fetch_all(&mut *connection)
        .await
        .unwrap();
    assert_eq!(tail.len(), 2);
    let pointer = tail[0].get::<Vec<u8>, _>("payload");
    assert!(pointer.len() < 512);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&pointer).unwrap()["seed_version"],
        4
    );
    let chunks = postgres_query(windows()[1])
        .build()
        .fetch_all(&mut *connection)
        .await
        .unwrap();
    assert_eq!(chunks.len(), 2);
    let mut decoded = Chunks::default();
    let mut result = None;
    for chunk in chunks {
        result = decoded
            .push(
                chunk.get("sequence"),
                chunk.get("pos"),
                chunk.get("bytes"),
                chunk.get("payload"),
            )
            .unwrap();
    }
    let record = result.unwrap();
    assert!(
        record["prompt_cache_transport_seed"]["data"]
            .as_str()
            .unwrap()
            .len()
            > CHUNK_BYTES as usize
    );
    let too_large = PromptCacheRead {
        max_bytes: CHUNK_BYTES as usize,
        ..windows()[1]
    };
    let row = postgres_query(too_large)
        .build()
        .fetch_one(&mut *connection)
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<i32, _>("fits"),
            row.get::<Option<Vec<u8>>, _>("payload")
        ),
        (0, None)
    );
    sqlx::query(WAIT_FIXTURE)
        .execute(&mut *connection)
        .await
        .unwrap();
    for (window, expected) in wait_windows() {
        let rows = postgres_query(window)
            .build()
            .fetch_all(&mut *connection)
            .await
            .unwrap();
        let data: Vec<_> = rows
            .iter()
            .filter_map(|r| r.get::<Option<Vec<u8>>, _>("payload"))
            .collect();
        assert_eq!(data.len(), expected);
        if expected > 0 {
            check_wait_projection(&data[0]);
        }
    }
}
