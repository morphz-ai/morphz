use super::*;
use crate::context_store::{context_state_commitment, context_state_hash};
use crate::orchestrator::context::{ContextFrame, FrameIdentityProvenance, MindState};
use std::path::Path;
#[tokio::test]
async fn lane_scope_pages_use_indexed_keyset_before_payload_joins() {
    let directory = tempfile::tempdir().unwrap();
    let store = SqliteStore::new(directory.path().join("plans.sqlite").to_str().unwrap())
        .await
        .unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8191) INSERT INTO events(id,timestamp,actor,type,topic,payload) SELECT 'lane-plan-'||i,'2026-11-04T01:00:00Z','Model','session_message','chat/reply',json_object('session_id','plans','text','TEST') FROM n").execute(&store.pool).await.unwrap();
    sqlx::query("INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final,main_visible,lane_id,metadata_only) SELECT 'plans',id,id,rowid,id,rowid,'reply',1,CASE WHEN rowid%1000=0 THEN 1 ELSE 0 END,CASE WHEN rowid%500=0 THEN 'requested' ELSE 'unrelated' END,CASE WHEN rowid%2=0 THEN 0 ELSE 1 END FROM events WHERE id LIKE 'lane-plan-%'").execute(&store.pool).await.unwrap();
    sqlx::query("ANALYZE").execute(&store.pool).await.unwrap();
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
                false,
                true,
            );
            let explain = format!("EXPLAIN QUERY PLAN {statement}");
            let mut query = sqlx::query(&explain).bind("plans");
            let index = if let crate::lane::TimelineScope::Lane { id } = &scope {
                query = query.bind(id);
                "idx_lane_timeline_text_page"
            } else {
                "idx_main_timeline_text_page"
            };
            if before {
                query = query.bind(7000_i64).bind("lane-plan-7000");
            }
            let plan = query
                .bind(3_i64)
                .fetch_all(&store.pool)
                .await
                .unwrap()
                .into_iter()
                .map(|row| row.get::<String, _>("detail"))
                .collect::<Vec<_>>()
                .join("\n");
            assert!(plan.contains(index), "{plan}");
            assert!(!plan.contains("SCAN session_message_timeline"), "{plan}");
            if before {
                assert!(plan.contains("visible_at_micros"), "{plan}");
            }
        }
    }
}

#[tokio::test]
async fn legacy_discussion_schema_migrates_losslessly_to_session_lanes() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("legacy-discussions.sqlite");
    let db_str = db_path.to_str().unwrap();

    // 1. Initialize a clean DB, then revert its lane schema back to the legacy discussion
    //    schema with seeded rows to simulate an existing user database before upgrade.
    {
        let store = SqliteStore::new(db_str).await.unwrap();
        sqlx::query("DROP TRIGGER IF EXISTS project_thread_lane")
            .execute(&store.pool)
            .await
            .unwrap();
        for idx in [
            "idx_session_main_message_requests",
            "idx_lane_source_page",
            "idx_lane_operator_source_page",
            "idx_lane_session_page",
            "idx_lane_operator_session_page",
            "idx_lane_roots_scope",
            "idx_lane_timeline_page",
            "idx_lane_timeline_text_page",
            "idx_events_lane_page",
        ] {
            sqlx::query(&format!("DROP INDEX IF EXISTS {idx}"))
                .execute(&store.pool)
                .await
                .unwrap();
        }
        sqlx::query("ALTER TABLE session_lane_roots RENAME COLUMN lane_id TO discussion_id")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_lane_roots RENAME TO session_discussion_roots")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_lanes RENAME TO session_discussions")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_message_timeline RENAME COLUMN lane_id TO discussion_id")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE session_message_requests RENAME COLUMN lane_id TO discussion_id")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE events RENAME COLUMN lane_id TO discussion_id")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE INDEX idx_discussion_timeline_page ON session_message_timeline (session_id,discussion_id,visible_at_micros DESC,entry_id DESC) WHERE discussion_id IS NOT NULL",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
            .bind(super::super::lanes::SESSION_LANE_PAYLOAD_MIGRATION)
            .execute(&store.pool)
            .await
            .unwrap();
        let legacy_req = serde_json::json!({
            "io_version": "1",
            "client_message_id": "lane-legacy",
            "message": {
                "format": { "id": "morphz.chat", "version": "1" },
                "content": { "encoding": "utf8", "value": "legacy discussion question" }
            },
            "discussion": {
                "id": "lane-legacy",
                "publish_to_session": false,
                "source": {
                    "key": "k1",
                    "title": "t1",
                    "text": "body",
                    "locator": { "kind": "doc" }
                }
            }
        });
        let canonical_req: crate::session_io::Request = {
            let mut v = legacy_req.clone();
            let obj = v.as_object_mut().unwrap();
            let disc = obj.remove("discussion").unwrap();
            obj.insert("lane".into(), disc);
            serde_json::from_value(v).unwrap()
        };
        let legacy_payload = serde_json::json!({
            "session_id": "sess-legacy",
            "principal_id": "p1",
            "text": "legacy discussion question",
            "discussion": {
                "id": "lane-legacy",
                "publish_to_session": false,
                "source": { "key": "k1", "title": "t1", "text": "body", "locator": { "kind": "doc" } }
            },
            "session_io": {
                "request": legacy_req,
                "request_fingerprint": "legacy-discussion-fingerprint-hash",
                "binding": {
                    "io_version": "1",
                    "limits": crate::session_io::Limits::default(),
                    "input": {
                        "format": { "id": "morphz.chat", "version": "1", "encoding": "utf8" },
                        "validation": "registered",
                        "schema_validation": "none",
                        "definition": null
                    },
                    "accept_formats": [],
                    "required_formats": [],
                    "execution": null,
                    "resources": []
                }
            }
        });
        super::super::SessionDirectoryStore::create_agent_bundle(
            &store,
            super::super::NewAgent {
                id: "a1".into(),
                title: "Legacy Agent".into(),
                root_context_id: "c1".into(),
            },
            super::super::NewCognitiveContext {
                id: "c1".into(),
                agent_id: "a1".into(),
                title: "Legacy Context".into(),
            },
            super::super::NewSession {
                id: "sess-legacy".into(),
                agent_id: "a1".into(),
                context_id: "c1".into(),
                parent_session_id: None,
                title: "Legacy Session".into(),
                mount_kind: super::super::SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,main_presentation,discussion_id)
             VALUES ('evt-legacy-1','2026-11-04T01:00:00Z','User','session_message','chat/user_message',
             ?,'sess-legacy',0,'lane-legacy')",
        )
        .bind(serde_json::to_string(&legacy_payload).unwrap())
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_message_requests(session_id,client_message_id,event_id,request_fingerprint,created_at,discussion_id)
             VALUES ('sess-legacy','lane-legacy','evt-legacy-1','legacy-discussion-fingerprint-hash','2026-11-04T01:00:00Z','lane-legacy')",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_discussions(session_id,id,principal_id,context_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros)
             VALUES ('sess-legacy','lane-legacy','p1','c1','evt-legacy-1','k1','t1','body','{\"kind\":\"doc\"}',0,1000)",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_discussion_roots(session_id,root_turn_id,discussion_id,principal_id,context_id,input_bytes_bound,main_visible)
             VALUES ('sess-legacy','evt-legacy-1','lane-legacy','p1','c1',128,0)",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO session_message_timeline(session_id,entry_id,source_event_id,source_sequence,root_turn_id,visible_at_micros,display_kind,is_final,main_visible,discussion_id,metadata_only)
             VALUES ('sess-legacy','entry-legacy-1','evt-legacy-1',1,'evt-legacy-1',1000,'input',1,0,'lane-legacy',0)",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        store.pool.close().await;

        // Verify expected canonical fingerprint outside the setup block.
        assert_ne!(
            canonical_req.fingerprint("p1"),
            "legacy-discussion-fingerprint-hash"
        );
    }

    // 2. Re-open with the upgraded SqliteStore and verify lossless schema + payload + fingerprint migration.
    let upgraded = SqliteStore::new(db_str).await.unwrap();
    let migrated_payload: String =
        sqlx::query_scalar("SELECT payload FROM events WHERE id = 'evt-legacy-1'")
            .fetch_one(&upgraded.pool)
            .await
            .unwrap();
    let migrated_json: serde_json::Value = serde_json::from_str(&migrated_payload).unwrap();
    assert!(migrated_json.get("discussion").is_none());
    assert!(migrated_json.get("lane").is_some());
    let accepted: crate::session_io::AcceptedInput =
        serde_json::from_value(migrated_json.get("session_io").unwrap().clone())
            .expect("migrated session_io payload must deserialize into canonical AcceptedInput");
    let expected_fp = accepted.request.fingerprint("p1");
    assert_eq!(accepted.request_fingerprint, expected_fp);
    assert_eq!(
        accepted.request.lane.as_ref().map(|l| l.id.as_str()),
        Some("lane-legacy")
    );
    let stored_fp: String = sqlx::query_scalar(
        "SELECT request_fingerprint FROM session_message_requests WHERE event_id = 'evt-legacy-1'",
    )
    .fetch_one(&upgraded.pool)
    .await
    .unwrap();
    assert_eq!(stored_fp, expected_fp);
    let plan_rows = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT session_id, lane_id, rowid, id, payload \
         FROM events \
         WHERE lane_id IS NOT NULL AND session_id IS NOT NULL \
           AND (session_id, lane_id, rowid) > ('a', 'b', 1) \
         ORDER BY session_id ASC, lane_id ASC, rowid ASC LIMIT 200",
    )
    .fetch_all(&upgraded.pool)
    .await
    .unwrap();
    let joined_plan = plan_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        joined_plan.contains("idx_events_lane_page"),
        "payload migration must seek idx_events_lane_page, got:\n{joined_plan}"
    );
    assert!(
        !joined_plan.contains("TEMP B-TREE"),
        "payload migration must avoid temp sort, got:\n{joined_plan}"
    );
    let update_plan_rows = sqlx::query(
        "EXPLAIN QUERY PLAN UPDATE session_message_requests \
         SET request_fingerprint = 'fp' \
         WHERE session_id = 'sess-legacy' AND client_message_id = 'lane-legacy' AND event_id = 'evt-legacy-1'",
    )
    .fetch_all(&upgraded.pool)
    .await
    .unwrap();
    let update_plan = update_plan_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        update_plan.contains("SEARCH session_message_requests USING INDEX"),
        "request fingerprint update must seek composite PK index, got:\n{update_plan}"
    );
    assert!(
        !update_plan.contains("SCAN session_message_requests"),
        "request fingerprint update must not full-scan session_message_requests, got:\n{update_plan}"
    );
    let context_seq_plan_rows = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload \
         FROM events WHERE context_id = 'c1' AND rowid > 0 ORDER BY rowid ASC LIMIT 64",
    )
    .fetch_all(&upgraded.pool)
    .await
    .unwrap();
    let context_seq_plan = context_seq_plan_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        context_seq_plan.contains("idx_events_context_sequence"),
        "context trajectory forward seek must use idx_events_context_sequence, got:\n{context_seq_plan}"
    );
    assert!(
        !context_seq_plan.contains("TEMP B-TREE"),
        "context trajectory forward seek must avoid temp sort, got:\n{context_seq_plan}"
    );
    let lane = super::super::SessionTimelineStore::session_lane(
        &upgraded,
        "sess-legacy",
        Some("p1"),
        "lane-legacy",
    )
    .await
    .unwrap()
    .expect("migrated lane descriptor must be preserved");
    assert_eq!(lane.source_key, "k1");
    assert_eq!(lane.source_event_id, "evt-legacy-1");
    let route = super::super::SessionTimelineStore::lane_root_route(
        &upgraded,
        "sess-legacy",
        "evt-legacy-1",
    )
    .await
    .unwrap()
    .expect("migrated lane root route must be preserved");
    assert_eq!(route.lane_id, "lane-legacy");
    assert!(!route.main_visible);
    let all_lanes = super::super::SessionTimelineStore::session_lanes(
        &upgraded,
        "sess-legacy",
        Some("p1"),
        None,
        None,
        10,
    )
    .await
    .unwrap();
    assert_eq!(all_lanes.len(), 1);
    assert_eq!(all_lanes[0].id, "lane-legacy");
    let timeline = super::super::SessionTimelineStore::query_scoped_session_timeline(
        &upgraded,
        "sess-legacy",
        Some("p1"),
        &crate::lane::TimelineScope::Lane {
            id: "lane-legacy".into(),
        },
        None,
        10,
        true,
    )
    .await
    .unwrap();
    assert_eq!(timeline.len(), 1);
    assert_eq!(timeline[0].entry_id, "entry-legacy-1");
}

#[tokio::test]
async fn batch2_incomplete_ast_or_meta_mismatch_fails_closed_and_preserves_legacy_tables() {
    for corrupt_kind in ["missing_node", "tampered_meta_head"] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join(format!("b2_ast_{corrupt_kind}.sqlite"));
        let path_str = path.to_str().unwrap();

        let store = SqliteStore::new(path_str).await.unwrap();
        store
            .create_agent(NewAgent {
                id: "agent-ast".into(),
                title: "Agent AST".into(),
                root_context_id: "ctx-ast".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "ctx-ast".into(),
                agent_id: "agent-ast".into(),
                title: "Ctx AST".into(),
            })
            .await
            .unwrap();
        let state = MindState {
            version: 1,
            frames: vec![ContextFrame {
                id: "frame-ast".into(),
                body: "(fact keep-me-recoverable)".into(),
                sources: vec!["evt-ast-1".into()],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            }],
            ..Default::default()
        };
        let state_hash = context_state_hash(&state).unwrap();
        store
            .initialize_context_state(
                "ctx-ast",
                &state,
                &context_state_commitment(&state).unwrap(),
                Some("evt-ast-1"),
                &[],
            )
            .await
            .unwrap();
        store.pool.close().await;

        let mut conn = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(path_str)
                .create_if_missing(false),
        )
        .await
        .unwrap();
        for (new_name, old_name) in [
            ("contextdb_receipts", "experimental_contextdb_receipts"),
            ("contextdb_nodes", "experimental_contextdb_nodes"),
            (
                "contextdb_runtime_heads",
                "experimental_contextdb_runtime_heads",
            ),
            ("contextdb_contexts", "experimental_contextdb_contexts"),
        ] {
            sqlx::query(&format!("ALTER TABLE {new_name} RENAME TO {old_name}"))
                .execute(&mut conn)
                .await
                .unwrap();
        }
        sqlx::query(
            "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO mind_projections VALUES ('ctx-ast', 1, ?, ?, '2026-01-01T00:00:00Z')",
        )
        .bind(serde_json::to_string(&state).unwrap())
        .bind(&state_hash)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO context_heads VALUES ('ctx-ast', 1, ?, 'evt-ast-1', '2026-01-01T00:00:00Z')",
        )
        .bind(&state_hash)
        .execute(&mut conn)
        .await
        .unwrap();

        if corrupt_kind == "missing_node" {
            let deleted = sqlx::query(
                "DELETE FROM experimental_contextdb_nodes WHERE context_id = 'ctx-ast' AND parent_id = 'morphz/frames'",
            )
            .execute(&mut conn)
            .await
            .unwrap();
            assert_eq!(deleted.rows_affected(), 1);
        } else {
            let meta_body: String = sqlx::query_scalar(
                "SELECT body_sexpr FROM experimental_contextdb_nodes WHERE context_id = 'ctx-ast' AND node_id = 'morphz/meta'",
            )
            .fetch_one(&mut conn)
            .await
            .unwrap();
            let tampered = meta_body.replace("evt-ast-1", "evt-tampered");
            assert_ne!(tampered, meta_body);
            let updated = sqlx::query(
                "UPDATE experimental_contextdb_nodes SET body_sexpr = ? WHERE context_id = 'ctx-ast' AND node_id = 'morphz/meta'",
            )
            .bind(tampered)
            .execute(&mut conn)
            .await
            .unwrap();
            assert_eq!(updated.rows_affected(), 1);
        }
        conn.close().await.unwrap();

        let err = SqliteStore::new_for_runtime(path_str, &SqliteStorageConfig::default(), true)
            .await
            .err()
            .expect("corrupt AST with matching raw hash must fail closed");
        assert!(
            err.to_string().contains("ContextDB AST")
                || err.to_string().contains("ContextDB integrity")
                || err.to_string().contains("diverges")
                || err.to_string().contains("corrupt"),
            "{corrupt_kind}: {err}"
        );

        // Recoverable legacy tables and experimental_contextdb_* must remain completely intact!
        let mut verify = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(path_str)
                .read_only(true),
        )
        .await
        .unwrap();
        assert!(sqlite_table_exists(&mut verify, "mind_projections")
            .await
            .unwrap());
        assert!(sqlite_table_exists(&mut verify, "context_heads")
            .await
            .unwrap());
        assert!(
            sqlite_table_exists(&mut verify, "experimental_contextdb_nodes")
                .await
                .unwrap()
        );
        assert!(!sqlite_table_exists(&mut verify, "morphz_session_io_guard")
            .await
            .unwrap());
        let row_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM mind_projections")
            .fetch_one(&mut verify)
            .await
            .unwrap();
        assert_eq!(row_count, 1);
        verify.close().await.unwrap();
    }
}

#[tokio::test]
async fn batch2_unfenced_upgrade_installs_v2_fence_atomically_and_blocks_v1_rollback() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("b2_unfenced_atomic.sqlite");
    let path_str = path.to_str().unwrap();

    let store = SqliteStore::new_for_runtime(path_str, &SqliteStorageConfig::default(), true)
        .await
        .unwrap();
    store
        .create_agent(NewAgent {
            id: "agent-atomic".into(),
            title: "Atomic".into(),
            root_context_id: "ctx-atomic".into(),
        })
        .await
        .unwrap();
    store
        .create_context(NewCognitiveContext {
            id: "ctx-atomic".into(),
            agent_id: "agent-atomic".into(),
            title: "Atomic".into(),
        })
        .await
        .unwrap();
    let state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-atomic".into(),
            body: "(fact atomic-upgrade)".into(),
            sources: vec![],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..Default::default()
    };
    let state_hash = context_state_hash(&state).unwrap();
    store
        .initialize_context_state(
            "ctx-atomic",
            &state,
            &context_state_commitment(&state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    store.pool.close().await;

    let mut conn = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path_str)
            .create_if_missing(false),
    )
    .await
    .unwrap();
    for (new_name, old_name) in [
        ("contextdb_receipts", "experimental_contextdb_receipts"),
        ("contextdb_nodes", "experimental_contextdb_nodes"),
        (
            "contextdb_runtime_heads",
            "experimental_contextdb_runtime_heads",
        ),
        ("contextdb_contexts", "experimental_contextdb_contexts"),
    ] {
        sqlx::query(&format!("ALTER TABLE {new_name} RENAME TO {old_name}"))
            .execute(&mut conn)
            .await
            .unwrap();
    }
    sqlx::query(
        "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-atomic', 1, ?, ?, '2026-01-01T00:00:00Z')",
    )
    .bind(serde_json::to_string(&state).unwrap())
    .bind(&state_hash)
    .execute(&mut conn)
    .await
    .unwrap();
    sqlx::query("DROP TABLE IF EXISTS morphz_session_io_guard")
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();

    let upgraded = SqliteStore::new_for_runtime(path_str, &SqliteStorageConfig::default(), true)
        .await
        .unwrap();
    let fence_status = crate::session_io::fence::sqlite_status(Path::new(path_str))
        .await
        .unwrap();
    assert!(fence_status.installed);
    assert_eq!(fence_status.min_writer_version, Some(2));
    assert_eq!(
        upgraded
            .get_context_state("ctx-atomic")
            .await
            .unwrap()
            .unwrap()
            .state,
        state
    );
    upgraded.pool.close().await;

    let mut legacy_conn = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path_str)
            .create_if_missing(false),
    )
    .await
    .unwrap();
    assert!(
        crate::session_io::fence::simulate_legacy_v1_sqlite_check(&mut legacy_conn)
            .await
            .is_err()
    );
    legacy_conn.close().await.unwrap();

    // Interrupt-and-resume test: simulate a crash immediately after the
    // atomic schema + v2-fence transaction commits (before post-DDL DML
    // backfills). A v1 writer must already be rejected without recreating
    // any retired table, and a clean v2 startup must recover and read the
    // original Context state.
    let interrupt_path = directory.path().join("b2_interrupt_recover.sqlite");
    let interrupt_str = interrupt_path.to_str().unwrap();
    let seed_store =
        SqliteStore::new_for_runtime(interrupt_str, &SqliteStorageConfig::default(), true)
            .await
            .unwrap();
    seed_store
        .create_agent(NewAgent {
            id: "agent-interrupt".into(),
            title: "Interrupt".into(),
            root_context_id: "ctx-interrupt".into(),
        })
        .await
        .unwrap();
    seed_store
        .create_context(NewCognitiveContext {
            id: "ctx-interrupt".into(),
            agent_id: "agent-interrupt".into(),
            title: "Interrupt".into(),
        })
        .await
        .unwrap();
    seed_store
        .initialize_context_state(
            "ctx-interrupt",
            &state,
            &context_state_commitment(&state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    seed_store.pool.close().await;

    let mut iconn = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(interrupt_str)
            .create_if_missing(false),
    )
    .await
    .unwrap();
    for (new_name, old_name) in [
        ("contextdb_receipts", "experimental_contextdb_receipts"),
        ("contextdb_nodes", "experimental_contextdb_nodes"),
        (
            "contextdb_runtime_heads",
            "experimental_contextdb_runtime_heads",
        ),
        ("contextdb_contexts", "experimental_contextdb_contexts"),
    ] {
        sqlx::query(&format!("ALTER TABLE {new_name} RENAME TO {old_name}"))
            .execute(&mut iconn)
            .await
            .unwrap();
    }
    sqlx::query(
        "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut iconn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut iconn)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut iconn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-interrupt', 1, ?, ?, '2026-01-01T00:00:00Z')",
    )
    .bind(serde_json::to_string(&state).unwrap())
    .bind(&state_hash)
    .execute(&mut iconn)
    .await
    .unwrap();
    sqlx::query("DROP TABLE IF EXISTS morphz_session_io_guard")
        .execute(&mut iconn)
        .await
        .unwrap();
    sqlx::query("DELETE FROM schema_migrations WHERE version = ?")
        .bind(BATCH2_CONTEXTDB_MIGRATION)
        .execute(&mut iconn)
        .await
        .unwrap();
    iconn.close().await.unwrap();

    let partial_pool = SqlitePoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _| Box::pin(crate::session_io::fence::sqlite_writer(conn, true)))
        .connect_with(
            SqliteConnectOptions::new()
                .filename(interrupt_str)
                .create_if_missing(false)
                .journal_mode(SqliteJournalMode::Wal)
                .foreign_keys(true),
        )
        .await
        .unwrap();
    assert!(
        migrate_sqlite_retire_legacy_and_rename_contextdb(&partial_pool, true)
            .await
            .unwrap()
    );
    // Simulate process crash right after the atomic commit (before DML backfills).
    partial_pool.close().await;

    let mut old_writer = sqlx::SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(interrupt_str)
            .create_if_missing(false),
    )
    .await
    .unwrap();
    assert!(
        crate::session_io::fence::simulate_legacy_v1_sqlite_check(&mut old_writer)
            .await
            .is_err(),
        "old v1 writer must already be rejected right after the atomic upgrade tx commits"
    );
    // Verify retired tables stay absent.
    for retired in [
        "signal_outbox",
        "mind_projections",
        "context_heads",
        "cognitive_store_control",
        "experimental_contextdb_contexts",
    ] {
        assert!(
            !sqlite_table_exists(&mut old_writer, retired).await.unwrap(),
            "{retired} must remain absent after interrupted upgrade"
        );
    }
    old_writer.close().await.unwrap();

    let recovered =
        SqliteStore::new_for_runtime(interrupt_str, &SqliteStorageConfig::default(), true)
            .await
            .unwrap();
    assert_eq!(
        recovered
            .get_context_state("ctx-interrupt")
            .await
            .unwrap()
            .unwrap()
            .state,
        state
    );
    recovered.pool.close().await;
}

#[tokio::test]
async fn batch2_equivalence_query_plan_and_byte_bounded_migrations_preserve_completeness() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("b2_plan_and_bounds.sqlite");
    let path_str = path.to_str().unwrap();

    let store = SqliteStore::new(path_str).await.unwrap();
    // 1. Seed 1,000 rows in mind_projections & contextdb_runtime_heads and verify EQP seeks BOTH sides.
    let default_state = MindState::default();
    let default_json = serde_json::to_string(&default_state).unwrap();
    let default_hash = context_state_hash(&default_state).unwrap();
    let mut tx = store.pool.begin().await.unwrap();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    for i in 0..1_000 {
        let agent_id = format!("agent-eqp-{i:04}");
        let ctx_id = format!("ctx-eqp-{i:04}");
        sqlx::query(
            "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES (?, ?, 'active', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .bind(&agent_id)
        .bind(&agent_id)
        .bind(&ctx_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .bind(&ctx_id)
        .bind(&agent_id)
        .bind(&ctx_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO contextdb_contexts (context_id, tenant_id, agent_id, revision, root_node_id, root_hash, schema_version, created_at, updated_at) VALUES (?, ?, ?, 1, 'morphz/root', 'rh', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .bind(&ctx_id)
        .bind(&agent_id)
        .bind(&agent_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO contextdb_runtime_heads (context_id, revision, state_hash, head_event_id, updated_at) VALUES (?, 0, ?, NULL, '2026-01-01T00:00:00Z')",
        )
        .bind(&ctx_id)
        .bind(&default_hash)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO mind_projections (context_id, revision, state_json, state_hash, updated_at) VALUES (?, 0, ?, ?, '2026-01-01T00:00:00Z')",
        )
        .bind(&ctx_id)
        .bind(&default_json)
        .bind(&default_hash)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    let eqp_sql = format!(
        "EXPLAIN QUERY PLAN {}",
        sqlite_batch2_equivalence_page_sql(
            "mind_projections",
            "state_hash",
            "contextdb_runtime_heads",
            false,
            true,
        )
    );
    let plan_rows = sqlx::query(&eqp_sql)
        .bind("ctx-eqp-0500")
        .bind("ctx-eqp-0500")
        .bind(128_i64)
        .fetch_all(&store.pool)
        .await
        .unwrap();
    let plan = plan_rows
        .iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !plan.contains("SCAN "),
        "continuation equivalence query must use index seek on both join sides, got:\n{plan}"
    );
    assert!(
        plan.contains("SEARCH m USING INDEX") && plan.contains("SEARCH h USING INDEX"),
        "expected index SEARCH on both m and h, got:\n{plan}"
    );
    let backfill = crate::context_db_runtime::runtime_head_backfill_page_sql(true);
    let backfill_plan = sqlx::query(&format!("EXPLAIN QUERY PLAN {backfill}"))
        .bind("ctx-eqp-0500")
        .bind(128_i64)
        .fetch_all(&store.pool)
        .await
        .unwrap()
        .iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        backfill_plan.contains("SEARCH contextdb_contexts USING COVERING INDEX")
            && backfill_plan.contains("SEARCH h USING COVERING INDEX"),
        "runtime-head backfill must seek both key indexes, got:\n{backfill_plan}"
    );

    // 2. Verify byte-bounded recall rebuild and terminal delivery observation backfill admit
    //    both multi-MiB batches and an oversized (> 4 MiB) single record without truncation.
    let bounds_agent_id = "agent-eqp-bounds";
    let bounds_ctx_id = "ctx-eqp-bounds";
    store
        .create_agent(NewAgent {
            id: bounds_agent_id.into(),
            title: "Bounds Agent".into(),
            root_context_id: bounds_ctx_id.into(),
        })
        .await
        .unwrap();
    store
        .create_context(NewCognitiveContext {
            id: bounds_ctx_id.into(),
            agent_id: bounds_agent_id.into(),
            title: "Bounds Context".into(),
        })
        .await
        .unwrap();
    let large_text_3mb = "word ".repeat(650_000); // ~3.25 MB
    let oversized_text_5mb = "oversized ".repeat(520_000); // ~5.2 MB (> 4 MiB page budget)
    let frame_state = MindState {
        version: 1,
        relations: (0..270)
            .map(|i| crate::context_state::ContextRelation {
                subject: "frame-large-1".into(),
                object: if i == 128 {
                    "frame-large-1".into()
                } else {
                    format!("related-object-{i}")
                },
                relation: format!("relatedmarker{i}"),
                created_version: 1,
            })
            .collect(),
        frames: vec![
            ContextFrame {
                id: "frame-large-1".into(),
                body: format!("(fact \"{}\")", large_text_3mb.trim()),
                sources: vec![],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            },
            ContextFrame {
                id: "frame-large-2".into(),
                body: format!("(fact \"{}\")", large_text_3mb.trim()),
                sources: vec![],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            },
            ContextFrame {
                id: "frame-oversized-3".into(),
                body: format!("(fact \"{}\")", oversized_text_5mb.trim()),
                sources: vec![],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            },
        ],
        ..Default::default()
    };
    store
        .initialize_context_state(
            bounds_ctx_id,
            &frame_state,
            &context_state_commitment(&frame_state).unwrap(),
            None,
            &[],
        )
        .await
        .unwrap();
    let context_db = crate::context_db_runtime::ContextDbRuntimeAdapter::attach(store.pool.clone())
        .await
        .unwrap();
    let mut tx = store.pool.begin().await.unwrap();
    let checked = super::super::batch2_ast_audit::sqlite(&mut tx, "contextdb_", bounds_ctx_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        checked.state_hash,
        context_state_hash(&frame_state).unwrap()
    );
    let (_, next) = super::super::batch2_ast_audit::child_page_sql("contextdb_nodes");
    let ast_plan: Vec<(i64, i64, i64, String)> =
        sqlx::query_as(&format!("EXPLAIN QUERY PLAN {next}"))
            .bind(bounds_ctx_id)
            .bind("morphz/relations")
            .bind(128_i64)
            .bind("cursor")
            .bind(128_i64)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert!(
        ast_plan
            .iter()
            .any(|(_, _, _, detail)| detail.contains("SEARCH")
                && detail.contains("idx_contextdb_nodes_parent")),
        "{ast_plan:?}"
    );
    assert!(
        !ast_plan
            .iter()
            .any(|(_, _, _, detail)| detail.contains("TEMP B-TREE")),
        "{ast_plan:?}"
    );
    rebuild_frame_recall_documents(&mut tx, &context_db)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rebuilt_frames: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM recall_documents WHERE context_id = 'ctx-eqp-bounds' AND document_kind = 'frame'",
    )
    .fetch_one(&store.pool)
    .await
    .unwrap();
    assert_eq!(
        rebuilt_frames, 3,
        "byte-bounded frame rebuild must preserve all frames including >4 MiB frames"
    );
    let document: String = sqlx::query_scalar(
        "SELECT searchable_text FROM recall_documents WHERE context_id = 'ctx-eqp-bounds' AND document_kind = 'frame' AND document_id = 'frame-large-1'",
    ).fetch_one(&store.pool).await.unwrap();
    assert_eq!(
        document.matches("relatedmarker128").count(),
        1,
        "self-relations must not be duplicated"
    );
    assert!(
        document.contains("relatedmarker269"),
        "last child page must be included"
    );

    let big_payload_2_5mb = serde_json::json!({
        "kind": "tool_output",
        "session_id": "sess-term-bounds",
        "surface": "terminal",
        "blob": "x".repeat(2_600_000),
    })
    .to_string();
    let huge_payload_4_5mb = serde_json::json!({
        "kind": "tool_output",
        "session_id": "sess-term-bounds",
        "surface": "terminal",
        "blob": "y".repeat(4_600_000),
    })
    .to_string();
    sqlx::query(
        "INSERT INTO sessions (id, agent_id, context_id, title, status, created_at, updated_at, last_activity_at) VALUES ('sess-term-bounds', 'agent-eqp-bounds', 'ctx-eqp-bounds', 'Term', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    for (idx, payload) in [
        ("evt-tb-1", &big_payload_2_5mb),
        ("evt-tb-2", &big_payload_2_5mb),
        ("evt-tb-3", &huge_payload_4_5mb),
    ] {
        sqlx::query(
            "INSERT INTO events (id, timestamp, actor, type, topic, context_id, session_id, payload) VALUES (?, '2026-01-01T00:00:00Z', 'agent', 'observation', 'session/io_state', 'ctx-eqp-bounds', 'sess-term-bounds', ?)",
        )
        .bind(idx)
        .bind(payload)
        .execute(&store.pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "DELETE FROM schema_migrations WHERE version = '20261018_01_terminal_delivery_observations'",
    )
    .execute(&store.pool)
    .await
    .unwrap();
    migrate_terminal_delivery_observations(&store.pool, &context_db)
        .await
        .unwrap();
    let applied_term =
        sqlite_migration_applied(&store.pool, "20261018_01_terminal_delivery_observations")
            .await
            .unwrap();
    assert!(applied_term);
}

#[tokio::test]
async fn idx_events_main_conversation_rebuilds_when_topic_predicate_is_stale() {
    let directory = tempfile::tempdir().unwrap();
    let db_path = directory.path().join("stale-conv-idx.sqlite");
    let db_str = db_path.to_str().unwrap();

    // Initialize store once, then downgrade idx_events_main_conversation to an older
    // subset of topics without 'runtime/dialogue_interrupted'.
    let store = SqliteStore::new(db_str).await.unwrap();
    {
        let mut conn = store.pool.acquire().await.unwrap();
        sqlx::query("DROP INDEX IF EXISTS idx_events_main_conversation")
            .persistent(false)
            .execute(&mut *conn)
            .await
            .unwrap();
        let stale_topics = crate::sdk::conversation_event_topics()
            .iter()
            .filter(|&&topic| topic != "runtime/dialogue_interrupted")
            .map(|topic| format!("'{topic}'"))
            .collect::<Vec<_>>()
            .join(",");
        sqlx::query(&format!(
            "CREATE INDEX idx_events_main_conversation ON events(session_id) WHERE main_presentation = 1 AND topic IN ({stale_topics})"
        ))
        .persistent(false)
        .execute(&mut *conn)
        .await
        .unwrap();
    }
    store.pool.close().await;

    // Reopen SqliteStore: migration must detect predicate drift and rebuild the index.
    let reopened = SqliteStore::new(db_str).await.unwrap();
    let idx_sql: String = sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_main_conversation'",
    )
    .fetch_one(&reopened.pool)
    .await
    .unwrap();
    assert!(
        idx_sql.contains("'runtime/dialogue_interrupted'"),
        "expected rebuilt idx_events_main_conversation to include runtime/dialogue_interrupted, got: {idx_sql}"
    );

    sqlx::query(
        "INSERT INTO events (id, timestamp, actor, type, topic, context_id, session_id, payload, main_presentation) VALUES ('evt-conv-1', '2026-12-12T03:00:00Z', 'human', 'message', 'chat/user_message', 'ctx-1', 'sess-stale-idx', '{\"text\":\"hi\"}', 1)",
    )
    .execute(&reopened.pool)
    .await
    .unwrap();

    let rows = reopened
        .query(crate::memory::QueryFilter {
            session_id: Some("sess-stale-idx".into()),
            main_conversation_only: true,
            latest_k: Some(10),
            ..Default::default()
        })
        .await
        .expect("query with main_conversation_only must succeed after index upgrade");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "evt-conv-1");

    let all_topics = crate::sdk::conversation_event_topics()
        .iter()
        .map(|topic| format!("'{topic}'"))
        .collect::<Vec<_>>()
        .join(",");
    let plan: Vec<(i64, i64, i64, String)> = sqlx::query_as(&format!(
        "EXPLAIN QUERY PLAN SELECT rowid, id FROM events INDEXED BY idx_events_main_conversation WHERE main_presentation = 1 AND topic IN ({all_topics}) AND session_id = 'sess-stale-idx' ORDER BY rowid DESC LIMIT 10"
    ))
    .fetch_all(&reopened.pool)
    .await
    .unwrap();
    assert!(
        plan.iter()
            .any(|(_, _, _, detail)| detail.contains("idx_events_main_conversation")),
        "expected query plan to use idx_events_main_conversation, got: {plan:?}"
    );
}
