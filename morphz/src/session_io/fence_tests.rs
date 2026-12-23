use super::*;
use crate::{
    config::SqliteStorageConfig,
    event::Event,
    memory::{postgres::PostgresStore, sqlite::SqliteStore, EventStore, QueryFilter},
};
use sqlx::Executor;
use std::sync::Arc;
use tempfile::TempDir;

fn event(id: &str) -> Event {
    Event::new(
        id.into(),
        "fixture".into(),
        "fixture".into(),
        "test/fence".into(),
        serde_json::Map::new(),
    )
}
async fn open_sqlite(path: &Path) -> sqlx::SqliteConnection {
    sqlx::SqliteConnection::connect_with(
        &sqlx::sqlite::SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(false),
    )
    .await
    .unwrap()
}
async fn compatible_sqlite(path: &str) -> SqliteStore {
    SqliteStore::new_for_runtime(path, &SqliteStorageConfig::default(), true)
        .await
        .unwrap()
}

#[tokio::test]
async fn sqlite_explicit_fence_blocks_live_and_reopened_legacy_writers_but_not_readers() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("runtime.db");
    let old = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    old.append(event("before")).await.unwrap();
    assert!(!sqlite_status(&path).await.unwrap().installed);
    let mut raw_old = open_sqlite(&path).await;
    sqlx::query("UPDATE events SET actor=actor WHERE id='before'")
        .execute(&mut raw_old)
        .await
        .unwrap();
    let prepared = raw_old
        .prepare("UPDATE events SET actor='changed' WHERE id='before'")
        .await
        .unwrap();
    let backup = temp.path().join("before.db");
    sqlx::query("VACUUM INTO ?")
        .bind(backup.to_str().unwrap())
        .execute(&mut raw_old)
        .await
        .unwrap();
    let current = compatible_sqlite(path.to_str().unwrap()).await;
    let status = install_sqlite(&path).await.unwrap();
    assert!(status.installed && status.protected_tables > 30);
    assert_eq!(
        install_sqlite(&path).await.unwrap().protected_tables,
        status.protected_tables
    );
    assert!(old.append(event("old-live")).await.is_err());
    use sqlx::Statement;
    assert!(prepared.query().execute(&mut raw_old).await.is_err());
    for command in [
        "DELETE FROM events",
        "UPDATE events SET actor='corrupt'",
        "INSERT INTO events SELECT * FROM events",
    ] {
        assert!(
            sqlx::query(command).execute(&mut raw_old).await.is_err(),
            "{command}"
        );
    }
    assert_eq!(old.query(QueryFilter::default()).await.unwrap().len(), 1);
    assert!(SqliteStore::new(path.to_str().unwrap()).await.is_err());
    assert!(sqlx::query("DELETE FROM events")
        .execute(&mut open_sqlite(&path).await)
        .await
        .is_err());
    current.append(event("compatible-live")).await.unwrap();
    drop(current);
    let reopened = compatible_sqlite(path.to_str().unwrap()).await;
    reopened.append(event("compatible-reopen")).await.unwrap();
    let mut direct = open_sqlite(&path).await;
    sqlite_writer(&mut direct, true).await.unwrap();
    assert!(
        sqlx::query(&format!("UPDATE {GUARD} SET min_writer_version=0"))
            .execute(&mut direct)
            .await
            .is_err()
    );
    let restored = SqliteStore::new(backup.to_str().unwrap()).await.unwrap();
    restored.append(event("restored-old-writer")).await.unwrap();
    assert!(!sqlite_status(&backup).await.unwrap().installed);
    assert_eq!(
        reopened.query(QueryFilter::default()).await.unwrap().len(),
        3
    );
}

#[tokio::test]
async fn sqlite_install_is_atomic_and_drift_is_not_silently_repaired() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("atomic.db");
    let _store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    let mut raw = open_sqlite(&path).await;
    // A conflicting name makes installation fail part-way through guard creation.
    let conflict = trigger_name("events", "INSERT");
    sqlx::query(&format!(
        "CREATE TRIGGER {} BEFORE INSERT ON events BEGIN SELECT 1; END",
        quoted(&conflict)
    ))
    .execute(&mut raw)
    .await
    .unwrap();
    assert!(install_sqlite(&path).await.is_err());
    assert!(!sqlite_status(&path).await.unwrap().installed);
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name LIKE 'morphz_io_%'",
    )
    .fetch_one(&mut raw)
    .await
    .unwrap();
    assert_eq!(count, 1);
    sqlx::query(&format!("DROP TRIGGER {}", quoted(&conflict)))
        .execute(&mut raw)
        .await
        .unwrap();
    install_sqlite(&path).await.unwrap();
    sqlx::query("CREATE TABLE future_unprotected (id INTEGER)")
        .execute(&mut raw)
        .await
        .unwrap();
    assert!(sqlite_status(&path).await.is_err());
    assert!(SqliteStore::new_for_runtime(
        path.to_str().unwrap(),
        &SqliteStorageConfig::default(),
        true
    )
    .await
    .is_err());
    assert!(install_sqlite(&path).await.is_err());
}

#[tokio::test]
async fn sqlite_fence_cli_requires_explicit_target_and_write_acknowledgement() {
    use crate::cli::morphz_command;
    for args in [
        vec!["morphz", "storage", "session-io-fence"],
        vec![
            "morphz",
            "storage",
            "session-io-fence",
            "--sqlite",
            "fixture.db",
            "--install",
        ],
        vec![
            "morphz",
            "storage",
            "session-io-fence",
            "--sqlite",
            "fixture.db",
            "--postgres-url-env",
            "FIXTURE_URL",
        ],
    ] {
        assert!(morphz_command().try_get_matches_from(args).is_err());
    }
    let invocation = crate::cli::morphz_command_line_parser_for(crate::i18n::Locale::English)
        .parse([
            "storage",
            "session-io-fence",
            "--sqlite",
            "fixture.db",
            "--install",
            "--acknowledge-write-block",
        ])
        .unwrap();
    assert!(invocation.has_option("install"));
    assert!(invocation.has_option("acknowledge-write-block"));
    assert!(invocation.option("sqlite").is_some());
    let temp = TempDir::new().unwrap();
    let absent = temp.path().join("missing.db");
    assert!(sqlite_status(&absent).await.is_err());
    assert!(install_sqlite(&absent).await.is_err());
    assert!(!absent.exists());
}

#[tokio::test]
async fn sqlite_install_waits_for_old_transaction_then_blocks_its_next_write() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("transaction.db");
    let old = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
    old.append(event("before")).await.unwrap();
    let mut raw = open_sqlite(&path).await;
    let mut transaction = raw.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("UPDATE events SET actor='before-install' WHERE id='before'")
        .execute(&mut *transaction)
        .await
        .unwrap();
    let install_path = path.clone();
    let mut pending = tokio::spawn(async move { install_sqlite(&install_path).await });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut pending)
            .await
            .is_err()
    );
    assert!(!sqlite_status(&path).await.unwrap().installed);
    transaction.commit().await.unwrap();
    assert!(pending.await.unwrap().unwrap().installed);
    assert!(
        sqlx::query("UPDATE events SET actor='after-install' WHERE id='before'")
            .execute(&mut raw)
            .await
            .is_err()
    );
    assert_eq!(
        old.query(QueryFilter::default()).await.unwrap()[0].actor,
        "before-install"
    );
}

#[tokio::test]
#[ignore = "requires a dedicated fresh PostgreSQL test database"]
async fn postgres_explicit_fence_live_connections_atomicity_and_reopen() {
    let url = std::env::var("MORPHZ_SESSION_IO_FENCE_TEST_POSTGRES_URL")
        .expect("fresh test database URL");
    assert!(url
        .rsplit('/')
        .next()
        .unwrap()
        .starts_with("morphz_io_test_fence_"));
    let mut raw = sqlx::PgConnection::connect(&url).await.unwrap();
    let tables: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pg_catalog.pg_tables WHERE schemaname=current_schema()",
    )
    .fetch_one(&mut raw)
    .await
    .unwrap();
    assert_eq!(tables, 0, "fence test must start with a fresh database");
    let old = PostgresStore::new(&url, 2).await.unwrap();
    old.append(event("before")).await.unwrap();
    assert!(!postgres_status(&url).await.unwrap().installed);
    let prepared = raw
        .prepare("UPDATE events SET actor='changed' WHERE id='before'")
        .await
        .unwrap();
    // Force an error after table guards start being created: all DDL must roll back.
    sqlx::query(&format!("CREATE FUNCTION {FUNCTION}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$"))
        .execute(&mut raw).await.unwrap();
    assert!(install_postgres(&url).await.is_err());
    assert!(!postgres_status(&url).await.unwrap().installed);
    sqlx::query(&format!("DROP FUNCTION {FUNCTION}()"))
        .execute(&mut raw)
        .await
        .unwrap();
    let current = PostgresStore::new_for_runtime(
        &url,
        2,
        Arc::new(crate::observability::Observability::default()),
        true,
    )
    .await
    .unwrap();
    // A legacy transaction completes before the fence's exclusive-lock boundary.
    let mut transaction = raw.begin().await.unwrap();
    sqlx::query("UPDATE events SET actor='before-install' WHERE id='before'")
        .execute(&mut *transaction)
        .await
        .unwrap();
    let install_url = url.clone();
    let mut pending = tokio::spawn(async move { install_postgres(&install_url).await });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut pending)
            .await
            .is_err()
    );
    transaction.commit().await.unwrap();
    let status = pending.await.unwrap().unwrap();
    assert!(status.protected_tables > 30);
    assert_eq!(
        install_postgres(&url).await.unwrap().protected_tables,
        status.protected_tables
    );
    assert!(old.append(event("old-live")).await.is_err());
    use sqlx::Statement;
    assert!(prepared.query().execute(&mut raw).await.is_err());
    for command in [
        "DELETE FROM events",
        "UPDATE events SET actor='corrupt'",
        "INSERT INTO events SELECT * FROM events",
        "TRUNCATE events CASCADE",
    ] {
        assert!(
            sqlx::query(command).execute(&mut raw).await.is_err(),
            "{command}"
        );
    }
    assert_eq!(old.query(QueryFilter::default()).await.unwrap().len(), 1);
    assert!(PostgresStore::new(&url, 2).await.is_err());
    assert!(simulate_legacy_v1_postgres_check(&mut raw).await.is_err());
    postgres_writer_version_for_test(&mut raw, "1")
        .await
        .unwrap();
    assert!(sqlx::query("DELETE FROM events")
        .execute(&mut raw)
        .await
        .is_err());
    current.append(event("compatible-live")).await.unwrap();
    let connection = current.pool().acquire().await.unwrap();
    connection.close().await.unwrap();
    current
        .append(event("replacement-connection"))
        .await
        .unwrap();
    let restarted = PostgresStore::new_for_runtime(
        &url,
        2,
        Arc::new(crate::observability::Observability::default()),
        true,
    )
    .await
    .unwrap();
    restarted.append(event("compatible-reopen")).await.unwrap();
    assert_eq!(
        restarted.query(QueryFilter::default()).await.unwrap().len(),
        4
    );
    // Even a compatible connection cannot accidentally lower the marker.
    postgres_writer(&mut raw, true).await.unwrap();
    assert!(
        sqlx::query(&format!("UPDATE {GUARD} SET min_writer_version=0"))
            .execute(&mut raw)
            .await
            .is_err()
    );
    sqlx::query("CREATE TABLE future_unprotected (id INTEGER)")
        .execute(&mut raw)
        .await
        .unwrap();
    assert!(postgres_status(&url).await.is_err());
    assert!(install_postgres(&url).await.is_err());
}

#[tokio::test]
async fn sqlite_fence_reconciles_batch2_table_renames_and_drops_across_double_reboot() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("fenced-batch2.db");
    let store = compatible_sqlite(path.to_str().unwrap()).await;
    store.append(event("before-fence")).await.unwrap();
    store
        .create_test_context(crate::memory::NewCognitiveContext {
            id: "ctx-fence".into(),
            agent_id: "agent-fence".into(),
            title: "Fenced Upgrade Context".into(),
        })
        .await
        .unwrap();
    let initial_state = crate::orchestrator::context::MindState::default();
    let initial_hash = crate::context_store::context_state_hash(&initial_state).unwrap();
    crate::memory::ContextStore::initialize_context_state(
        &store,
        "ctx-fence",
        &initial_state,
        &crate::context_store::context_state_commitment(&initial_state).unwrap(),
        None,
        &[],
    )
    .await
    .unwrap();
    drop(store);

    let mut raw = open_sqlite(&path).await;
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
            .execute(&mut raw)
            .await
            .unwrap();
    }
    sqlx::query("DROP INDEX IF EXISTS idx_contextdb_nodes_parent")
        .execute(&mut raw)
        .await
        .unwrap();
    sqlx::query(
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    let initial_json = serde_json::to_string(&initial_state).unwrap();
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-fence', 0, ?, ?, '2026-01-01T00:00:00Z')",
    )
    .bind(&initial_json)
    .bind(&initial_hash)
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO context_heads VALUES ('ctx-fence', 0, ?, NULL, '2026-01-01T00:00:00Z')",
    )
    .bind(&initial_hash)
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO signal_outbox VALUES ('evt-done', 'discarded', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    raw.close().await.unwrap();

    let v1_status = install_legacy_v1_sqlite_for_test(&path).await.unwrap();
    assert_eq!(v1_status.min_writer_version, Some(1));

    // First boot upgrades v1 fenced pre-Batch-2 schema atomically to v2.
    let first = compatible_sqlite(path.to_str().unwrap()).await;
    first.append(event("after-upgrade")).await.unwrap();
    let status = sqlite_status(&path).await.unwrap();
    assert!(status.installed);
    assert_eq!(status.min_writer_version, Some(VERSION));
    drop(first);

    // Pre-Batch-2 (`v1`) rollback is rejected before executing any DDL.
    let mut legacy_rollback = open_sqlite(&path).await;
    let rollback_err = simulate_legacy_v1_sqlite_check(&mut legacy_rollback)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        rollback_err.contains("Unsupported Session IO storage version"),
        "{rollback_err}"
    );
    legacy_rollback.close().await.unwrap();

    // Second boot verifies reconciled v2 fence manifest survives reboot.
    let second = compatible_sqlite(path.to_str().unwrap()).await;
    second.append(event("second-reboot")).await.unwrap();
    assert_eq!(second.query(QueryFilter::default()).await.unwrap().len(), 3);
    drop(second);

    // Non-IO and live legacy `v1` writers remain blocked on renamed and unchanged tables.
    assert!(SqliteStore::new(path.to_str().unwrap()).await.is_err());
    let mut blocked_v0 = open_sqlite(&path).await;
    sqlite_writer(&mut blocked_v0, false).await.unwrap();
    for statement in ["DELETE FROM events", "DELETE FROM contextdb_contexts"] {
        assert!(
            sqlx::query(statement)
                .execute(&mut blocked_v0)
                .await
                .is_err(),
            "{statement} must fail under v2 fence for v0 writer"
        );
    }
    blocked_v0.close().await.unwrap();

    let mut blocked_v1 = open_sqlite(&path).await;
    sqlite_writer_version_for_test(&mut blocked_v1, 1)
        .await
        .unwrap();
    for statement in ["DELETE FROM events", "DELETE FROM contextdb_contexts"] {
        assert!(
            sqlx::query(statement)
                .execute(&mut blocked_v1)
                .await
                .is_err(),
            "{statement} must fail under v2 fence for live v1 writer"
        );
    }
    blocked_v1.close().await.unwrap();

    let mut blocked = open_sqlite(&path).await;
    sqlite_writer(&mut blocked, false).await.unwrap();

    // Unauthorized schema drift still fails closed after reconciliation.
    sqlx::query("CREATE TABLE future_unprotected (id INTEGER)")
        .execute(&mut blocked)
        .await
        .unwrap();
    blocked.close().await.unwrap();
    assert!(sqlite_status(&path).await.is_err());
    assert!(SqliteStore::new_for_runtime(
        path.to_str().unwrap(),
        &SqliteStorageConfig::default(),
        true
    )
    .await
    .is_err());
}

#[tokio::test]
async fn sqlite_unfenced_batch2_runtime_upgrade_installs_v2_fence_blocking_legacy_v1_rollback() {
    let temp = TempDir::new().unwrap();
    let fresh_path = temp.path().join("fresh.db");
    let fresh = compatible_sqlite(fresh_path.to_str().unwrap()).await;
    drop(fresh);
    assert!(
        !sqlite_status(&fresh_path).await.unwrap().installed,
        "fresh Runtime startup must not auto-install Session IO fence"
    );

    let path = temp.path().join("unfenced-batch2.db");
    let store = compatible_sqlite(path.to_str().unwrap()).await;
    store.append(event("before-upgrade")).await.unwrap();
    store
        .create_test_context(crate::memory::NewCognitiveContext {
            id: "ctx-auto-fence".into(),
            agent_id: "agent-auto-fence".into(),
            title: "Unfenced Upgrade Context".into(),
        })
        .await
        .unwrap();
    let initial_state = crate::orchestrator::context::MindState::default();
    let initial_hash = crate::context_store::context_state_hash(&initial_state).unwrap();
    crate::memory::ContextStore::initialize_context_state(
        &store,
        "ctx-auto-fence",
        &initial_state,
        &crate::context_store::context_state_commitment(&initial_state).unwrap(),
        None,
        &[],
    )
    .await
    .unwrap();
    drop(store);

    let mut raw = open_sqlite(&path).await;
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
            .execute(&mut raw)
            .await
            .unwrap();
    }
    sqlx::query("DROP INDEX IF EXISTS idx_contextdb_nodes_parent")
        .execute(&mut raw)
        .await
        .unwrap();
    sqlx::query(
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    let initial_json = serde_json::to_string(&initial_state).unwrap();
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-auto-fence', 0, ?, ?, '2026-01-01T00:00:00Z')",
    )
    .bind(&initial_json)
    .bind(&initial_hash)
    .execute(&mut raw)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
    )
    .execute(&mut raw)
    .await
    .unwrap();
    raw.close().await.unwrap();
    assert!(!sqlite_status(&path).await.unwrap().installed);

    // Upgrading an unfenced pre-Batch-2 DB with session_io=true seals it at v2.
    let upgraded = compatible_sqlite(path.to_str().unwrap()).await;
    upgraded.append(event("after-auto-fence")).await.unwrap();
    drop(upgraded);

    let status = sqlite_status(&path).await.unwrap();
    assert!(status.installed);
    assert_eq!(status.min_writer_version, Some(VERSION));

    // Pre-Batch-2 (`v1`) rollback is rejected before any DDL; zero retired tables recreated.
    let mut legacy_rollback = open_sqlite(&path).await;
    assert!(simulate_legacy_v1_sqlite_check(&mut legacy_rollback)
        .await
        .unwrap_err()
        .to_string()
        .contains("Unsupported Session IO storage version"));
    legacy_rollback.close().await.unwrap();

    // Live v1 and v0 writers fail DML; non-IO open fails.
    assert!(SqliteStore::new(path.to_str().unwrap()).await.is_err());
    let mut blocked_v1 = open_sqlite(&path).await;
    sqlite_writer_version_for_test(&mut blocked_v1, 1)
        .await
        .unwrap();
    for statement in ["DELETE FROM events", "DELETE FROM contextdb_contexts"] {
        assert!(
            sqlx::query(statement)
                .execute(&mut blocked_v1)
                .await
                .is_err(),
            "{statement}"
        );
    }
    blocked_v1.close().await.unwrap();

    // Second boot reopens cleanly and preserves upgraded data.
    let reopened = compatible_sqlite(path.to_str().unwrap()).await;
    assert_eq!(
        reopened.query(QueryFilter::default()).await.unwrap().len(),
        2
    );
}

#[tokio::test]
#[ignore = "requires a dedicated fresh PostgreSQL test database"]
async fn postgres_guarded_principal_policy_upgrade_reconciles_and_reopens() {
    let base_url = std::env::var("MORPHZ_SESSION_IO_FENCE_TEST_POSTGRES_URL")
        .expect("fresh test database URL");
    assert!(base_url
        .rsplit('/')
        .next()
        .unwrap()
        .starts_with("morphz_io_test_fence_"));
    let schema = format!(
        "mz_principal_fence_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    let mut admin = sqlx::PgConnection::connect(&base_url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&mut admin)
        .await
        .unwrap();
    let mut scoped = reqwest::Url::parse(&base_url).unwrap();
    scoped
        .query_pairs_mut()
        .append_pair("options", &format!("-csearch_path={schema}"));
    let url = scoped.to_string();

    let result = async {
        let initial = PostgresStore::new(&url, 2).await.unwrap();
        initial.append(event("before-principal-fence")).await.unwrap();
        drop(initial);

        let mut raw = sqlx::PgConnection::connect(&url).await.unwrap();
        sqlx::query("DROP TABLE principal_policies")
            .execute(&mut raw)
            .await
            .unwrap();
        sqlx::query(
            "DELETE FROM schema_migrations WHERE version = '20261220_01_principal_policies_and_leases'",
        )
        .execute(&mut raw)
        .await
        .unwrap();
        raw.close().await.unwrap();

        let old = install_postgres(&url).await.unwrap();
        let upgraded = PostgresStore::new_for_runtime(
            &url,
            2,
            Arc::new(crate::observability::Observability::default()),
            true,
        )
        .await
        .unwrap();
        upgraded
            .append(event("after-principal-fence"))
            .await
            .unwrap();
        drop(upgraded);

        let current = postgres_status(&url).await.unwrap();
        assert_eq!(current.protected_tables, old.protected_tables + 1);
        assert_eq!(current.min_writer_version, old.min_writer_version);
        assert!(PostgresStore::new(&url, 2).await.is_err());

        let reopened = PostgresStore::new_for_runtime(
            &url,
            2,
            Arc::new(crate::observability::Observability::default()),
            true,
        )
        .await
        .unwrap();
        assert_eq!(reopened.query(QueryFilter::default()).await.unwrap().len(), 2);
        assert_eq!(
            install_postgres(&url).await.unwrap().protected_tables,
            current.protected_tables
        );
    }
    .await;

    let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE"))
        .execute(&mut admin)
        .await;
    admin.close().await.unwrap();
    result
}
