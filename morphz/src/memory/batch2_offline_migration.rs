//! Standalone one-off offline conversion from pre-Batch-2 legacy
//! `mind_projections` / `context_heads` (including `v1`-fenced Session IO
//! databases) into the canonical single-track `contextdb_*` schema sealed at
//! Session IO `v2`.

use super::batch2_ast_audit::{legacy_state_sql, require_legacy_body, MAX_LEGACY_STATE_BYTES};
use crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter;
use crate::context_db_runtime::ContextDbRuntimeAdapter;
use crate::context_store::context_state_commitment;
use crate::memory::postgres::{
    lock_postgres_batch2_tables, now_text, postgres_index_exists, postgres_table_exists,
    quote_pg_ident, validate_postgres_batch2_legacy_equivalence, SCHEMA_MIGRATION_LOCK,
};
use crate::memory::sqlite::{
    begin_immediate_sqlite_transaction, sqlite_index_exists, sqlite_table_exists,
    validate_sqlite_batch2_legacy_equivalence, BATCH2_CONTEXTDB_MIGRATION,
};
use crate::orchestrator::context::{mind_state_hash_matches, MindState};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::path::Path;
use std::time::Duration;

type MigrationError = Box<dyn std::error::Error + Send + Sync>;

const CONTEXTDB_RENAMES: [(&str, &str); 4] = [
    ("experimental_contextdb_contexts", "contextdb_contexts"),
    (
        "experimental_contextdb_runtime_heads",
        "contextdb_runtime_heads",
    ),
    ("experimental_contextdb_nodes", "contextdb_nodes"),
    ("experimental_contextdb_receipts", "contextdb_receipts"),
];
const RETIRED_TABLES: [&str; 4] = [
    "signal_outbox",
    "mind_projections",
    "context_heads",
    "cognitive_store_control",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct OfflineBatch2MigrationReport {
    pub backend: String,
    pub previous_active_store: Option<String>,
    pub previous_fence_version: Option<i64>,
    pub final_fence_version: i64,
    pub migrated_contexts: usize,
    pub verified_contexts: usize,
    pub renamed_tables: Vec<String>,
    pub created_tables: Vec<String>,
    pub dropped_tables: Vec<String>,
}

fn parse_rfc3339_utc(raw: &str) -> Result<DateTime<Utc>, MigrationError> {
    Ok(DateTime::parse_from_rfc3339(raw)?.with_timezone(&Utc))
}

fn require_legacy_head(
    context_id: &str,
    revision: i64,
    state_hash: &str,
    head: Option<(i64, String, Option<String>)>,
) -> Result<Option<String>, MigrationError> {
    let Some((head_revision, head_hash, event_id)) = head else {
        return Err(format!("legacy mind_projections Context '{context_id}' has no context_heads row; preserve the database and repair the legacy pair before retrying").into());
    };
    if head_revision != revision || head_hash != state_hash {
        return Err(format!("legacy Context '{context_id}' has inconsistent mind_projections and context_heads (projection revision {revision}, head revision {head_revision}); preserve the database and repair the legacy pair before retrying").into());
    }
    Ok(event_id)
}

fn unpaired_legacy_head(context_id: String) -> MigrationError {
    format!("legacy context_heads Context '{context_id}' has no mind_projections row; preserve the database and repair the legacy pair before retrying").into()
}

fn invalid_head_event(context_id: &str, event_id: &str) -> MigrationError {
    format!("legacy Context '{context_id}' head Event '{event_id}' is missing or belongs to another Context; preserve the database and repair the legacy pair before retrying").into()
}

/// Converts a pre-Batch-2 SQLite database (including `v1`-fenced `legacy` mode)
/// atomically into canonical `contextdb_*` sealed with a `v2` Session IO fence.
pub async fn migrate_sqlite_legacy_to_contextdb(
    path: &Path,
) -> Result<OfflineBatch2MigrationReport, MigrationError> {
    if !path.is_file() {
        return Err(format!("SQLite database file does not exist: {}", path.display()).into());
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _| Box::pin(crate::session_io::fence::sqlite_writer(conn, true)))
        .connect_with(options)
        .await?;

    crate::session_io::fence::sqlite_check(&mut *pool.acquire().await?, true).await?;

    let mut tx = begin_immediate_sqlite_transaction(&pool).await?;
    crate::session_io::fence::sqlite_check(&mut tx, true).await?;

    let has_guard = sqlite_table_exists(&mut *tx, "morphz_session_io_guard").await?;
    let previous_fence_version = if has_guard {
        Some(
            sqlx::query_scalar::<_, i64>(
                "SELECT min_writer_version FROM morphz_session_io_guard WHERE singleton = 1",
            )
            .fetch_one(&mut *tx)
            .await?,
        )
    } else {
        None
    };

    let mut rename_flags = Vec::with_capacity(CONTEXTDB_RENAMES.len());
    let mut any_old = false;
    let mut any_new = false;
    for (old, new) in CONTEXTDB_RENAMES {
        let has_old = sqlite_table_exists(&mut *tx, old).await?;
        let has_new = sqlite_table_exists(&mut *tx, new).await?;
        if has_old && has_new {
            return Err(format!(
                "SQLite simultaneously contains {old} and {new}; refusing to guess authoritative ContextDB table"
            )
            .into());
        }
        any_old |= has_old;
        any_new |= has_new;
        rename_flags.push((old, new, has_old));
    }
    if any_old && any_new {
        return Err(
            "SQLite simultaneously contains experimental_contextdb_* and contextdb_* tables; refusing to guess authoritative ContextDB tables"
                .into(),
        );
    }

    if sqlite_table_exists(&mut *tx, "signal_outbox").await? {
        let has_unresolved = sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM signal_outbox WHERE status IS NULL OR status NOT IN ('materialized', 'discarded'))",
        )
        .fetch_one(&mut *tx)
        .await?
            != 0;
        if has_unresolved {
            return Err(
                "SQLite signal_outbox still contains pending or unresolved rows; materialize or discard them on the pre-Batch-2 release before running morphz-migrate-legacy-contextdb"
                    .into(),
            );
        }
    }

    let previous_active_store = if sqlite_table_exists(&mut *tx, "cognitive_store_control").await? {
        sqlx::query_scalar::<_, String>(
            "SELECT active_store FROM cognitive_store_control WHERE singleton = 1",
        )
        .fetch_optional(&mut *tx)
        .await?
    } else {
        None
    };
    match previous_active_store.as_deref() {
        None | Some("legacy") | Some("context_db") => {}
        Some(other) => {
            return Err(format!(
                "SQLite cognitive_store_control selects unsupported store '{other}'"
            )
            .into());
        }
    }

    let has_mind_projections = sqlite_table_exists(&mut *tx, "mind_projections").await?;
    let has_context_heads = sqlite_table_exists(&mut *tx, "context_heads").await?;
    let copy_legacy = previous_active_store.as_deref() != Some("context_db");
    if copy_legacy && has_context_heads {
        let query = if has_mind_projections {
            "SELECT h.context_id FROM context_heads h WHERE NOT EXISTS (SELECT 1 FROM mind_projections m WHERE m.context_id = h.context_id) ORDER BY h.context_id LIMIT 1"
        } else {
            "SELECT context_id FROM context_heads ORDER BY context_id LIMIT 1"
        };
        if let Some(context_id) = sqlx::query_scalar(query).fetch_optional(&mut *tx).await? {
            return Err(unpaired_legacy_head(context_id));
        }
    }

    let mut renamed = Vec::new();
    for (old, new, has_old) in rename_flags {
        if has_old {
            sqlx::query(&format!("ALTER TABLE {old} RENAME TO {new}"))
                .execute(&mut *tx)
                .await?;
            renamed.push((old, new));
        }
    }
    let has_old_nodes_index =
        sqlite_index_exists(&mut *tx, "idx_experimental_contextdb_nodes_parent").await?;
    if sqlite_table_exists(&mut *tx, "contextdb_nodes").await?
        && (renamed.iter().any(|(_, new)| *new == "contextdb_nodes") || has_old_nodes_index)
    {
        sqlx::query("DROP INDEX IF EXISTS idx_experimental_contextdb_nodes_parent")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE INDEX IF NOT EXISTS idx_contextdb_nodes_parent
               ON contextdb_nodes(context_id, parent_id, order_key, node_id)"#,
        )
        .execute(&mut *tx)
        .await?;
    }

    let mut created = Vec::new();
    for table in [
        "contextdb_contexts",
        "contextdb_runtime_heads",
        "contextdb_nodes",
        "contextdb_receipts",
    ] {
        if !sqlite_table_exists(&mut *tx, table).await? {
            created.push(table);
        }
    }
    if !created.is_empty() {
        crate::context_db_runtime::ensure_schema_in_transaction(&mut tx).await?;
    }

    // If the DB was sealed by `v1`, drop any carried-over `v1` triggers on the
    // ContextDB tables inside this transaction so writer `v2` can populate/repair
    // `contextdb_*` atomically before `reconcile_sqlite_migration` re-seals all
    // tables at `v2`.
    if previous_fence_version == Some(1) {
        crate::session_io::fence::drop_sqlite_table_triggers_in_transaction(
            &mut tx,
            &[
                "experimental_contextdb_contexts",
                "experimental_contextdb_runtime_heads",
                "experimental_contextdb_nodes",
                "experimental_contextdb_receipts",
                "contextdb_contexts",
                "contextdb_runtime_heads",
                "contextdb_nodes",
                "contextdb_receipts",
            ],
        )
        .await?;
    }

    let adapter = ContextDbRuntimeAdapter::from_pool_uninitialized(pool.clone());
    let mut migrated_contexts = 0usize;
    let mut verified_contexts = 0usize;

    if copy_legacy && has_mind_projections {
        const PAGE: i64 = 128;
        let mut last_context_id: Option<String> = None;
        loop {
            let rows: Vec<(String, i64, String, String)> =
                if let Some(after) = last_context_id.as_deref() {
                    sqlx::query_as(
                        "SELECT context_id, revision, state_hash, updated_at \
                         FROM mind_projections WHERE context_id > ? \
                         ORDER BY context_id ASC LIMIT ?",
                    )
                    .bind(after)
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                } else {
                    sqlx::query_as(
                        "SELECT context_id, revision, state_hash, updated_at \
                         FROM mind_projections \
                         ORDER BY context_id ASC LIMIT ?",
                    )
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                };
            if rows.is_empty() {
                break;
            }
            let reached_end = rows.len() < PAGE as usize;
            for (context_id, revision, legacy_hash, updated_at_raw) in rows {
                last_context_id = Some(context_id.clone());
                let rev_u64 = u64::try_from(revision).map_err(|_| {
                    format!("SQLite mind_projections context '{context_id}' has negative revision {revision}")
                })?;
                let state_json = sqlx::query_scalar(&legacy_state_sql(
                    "mind_projections",
                    "length(CAST(state_json AS BLOB))",
                    "state_json",
                ))
                .bind(&context_id)
                .bind(MAX_LEGACY_STATE_BYTES)
                .fetch_one(&mut *tx)
                .await?;
                let state_json = require_legacy_body(state_json, &context_id)?;
                let state: MindState = serde_json::from_str(&state_json).map_err(|err| {
                    format!(
                        "SQLite mind_projections context '{context_id}' has corrupt JSON: {err}"
                    )
                })?;
                if state.version != rev_u64 || !mind_state_hash_matches(&state, &legacy_hash)? {
                    return Err(format!(
                        "SQLite mind_projections context '{context_id}' fails historical hash check"
                    )
                    .into());
                }
                let head_info: Option<(i64, String, Option<String>)> = if has_context_heads {
                    sqlx::query_as(
                        "SELECT revision, projection_hash, head_event_id FROM context_heads WHERE context_id = ?",
                    )
                    .bind(&context_id)
                    .fetch_optional(&mut *tx)
                    .await?
                } else {
                    None
                };
                let head_event_id =
                    require_legacy_head(&context_id, revision, &legacy_hash, head_info)?;
                if let Some(event_id) = head_event_id.as_deref() {
                    let matches: i64 = sqlx::query_scalar(
                        "SELECT EXISTS(SELECT 1 FROM events WHERE id = ? AND context_id = ?)",
                    )
                    .bind(event_id)
                    .bind(&context_id)
                    .fetch_one(&mut *tx)
                    .await?;
                    if matches == 0 {
                        return Err(invalid_head_event(&context_id, event_id));
                    }
                }

                let commitment = context_state_commitment(&state)?;
                let updated_at = parse_rfc3339_utc(&updated_at_raw).unwrap_or_else(|_| Utc::now());
                let cdb_head: Option<(i64, String, Option<String>)> = sqlx::query_as(
                    "SELECT revision, state_hash, head_event_id FROM contextdb_runtime_heads WHERE context_id = ?",
                )
                .bind(&context_id)
                .fetch_optional(&mut *tx)
                .await?;
                match cdb_head {
                    None => {
                        let has_orphan_ctx: i64 = sqlx::query_scalar(
                            "SELECT COUNT(*) FROM contextdb_contexts WHERE context_id = ?",
                        )
                        .bind(&context_id)
                        .fetch_one(&mut *tx)
                        .await?;
                        if has_orphan_ctx > 0 {
                            return Err(format!(
                                "SQLite ContextDB context '{context_id}' exists without runtime head; repair it without discarding its receipts"
                            )
                            .into());
                        }
                        adapter
                            .install_context_state_in_transaction(
                                &mut tx,
                                &context_id,
                                &state,
                                &commitment,
                                head_event_id.as_deref(),
                                updated_at,
                            )
                            .await?;
                        migrated_contexts += 1;
                    }
                    Some((cdb_rev, cdb_hash, cdb_event)) => {
                        let cdb_rev_u64 = u64::try_from(cdb_rev).map_err(|_| {
                            format!("SQLite ContextDB context '{context_id}' has negative revision {cdb_rev}")
                        })?;
                        if cdb_rev_u64 < rev_u64 {
                            if previous_active_store.as_deref() != Some("legacy") {
                                return Err(format!(
                                    "SQLite ContextDB context '{context_id}' revision {cdb_rev_u64} lags mind_projections {rev_u64} without an authoritative legacy marker"
                                )
                                .into());
                            }
                            let old = super::batch2_ast_audit::sqlite(
                                &mut tx,
                                "contextdb_",
                                &context_id,
                            )
                            .await?
                            .ok_or_else(|| {
                                format!("ContextDB is missing the shadow AST for '{context_id}'")
                            })?;
                            if old.revision != cdb_rev_u64
                                || old.state_hash != cdb_hash
                                || old.head_event_id != cdb_event
                            {
                                return Err(format!("ContextDB shadow AST for '{context_id}' diverges from its runtime head").into());
                            }
                            let new_head = crate::context_ast::ContextAstHead {
                                revision: rev_u64,
                                state_hash: commitment.state_hash().to_owned(),
                                head_event_id,
                                updated_at,
                            };
                            super::batch2_shadow_refresh::sqlite(
                                &mut tx,
                                "",
                                super::batch2_shadow_refresh::Refresh {
                                    context: &context_id,
                                    state: &state,
                                    commitment: &commitment,
                                    head: &new_head,
                                },
                            )
                            .await?;
                            migrated_contexts += 1;
                        // The final equivalence pass verifies same-revision ASTs
                        // without replacing divergent data or deleting receipts.
                        } else if cdb_rev_u64 > rev_u64
                            && previous_active_store.as_deref() == Some("legacy")
                        {
                            return Err(format!(
                                "SQLite ContextDB context '{context_id}' revision {cdb_rev_u64} is unexpectedly ahead of active_store=legacy revision {rev_u64}"
                            )
                            .into());
                        }
                    }
                }
                verified_contexts += 1;
            }
            if reached_end {
                break;
            }
        }
    }

    validate_sqlite_batch2_legacy_equivalence(
        &mut tx,
        Some("contextdb_"),
        if has_mind_projections {
            Some("mind_projections")
        } else {
            None
        },
        if has_context_heads {
            Some("context_heads")
        } else {
            None
        },
    )
    .await?;

    let mut dropped = Vec::new();
    for table in RETIRED_TABLES {
        if sqlite_table_exists(&mut *tx, table).await? {
            sqlx::query(&format!("DROP TABLE {table}"))
                .execute(&mut *tx)
                .await?;
            dropped.push(table);
        }
    }

    if has_guard {
        let changed = !renamed.is_empty() || !dropped.is_empty() || !created.is_empty();
        if changed || previous_fence_version.unwrap_or(0) < crate::session_io::fence::VERSION {
            crate::session_io::fence::reconcile_sqlite_migration(
                &mut tx, true, &renamed, &dropped, &created,
            )
            .await?;
        }
    } else {
        crate::session_io::fence::ensure_sqlite_v2_in_transaction(&mut tx).await?;
    }

    if sqlite_table_exists(&mut *tx, "schema_migrations").await? {
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(BATCH2_CONTEXTDB_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;
    pool.close().await;

    Ok(OfflineBatch2MigrationReport {
        backend: "sqlite".to_string(),
        previous_active_store,
        previous_fence_version,
        final_fence_version: crate::session_io::fence::VERSION,
        migrated_contexts,
        verified_contexts,
        renamed_tables: renamed
            .into_iter()
            .map(|(old, new)| format!("{old}->{new}"))
            .collect(),
        created_tables: created.into_iter().map(str::to_string).collect(),
        dropped_tables: dropped.into_iter().map(str::to_string).collect(),
    })
}

/// Converts a pre-Batch-2 PostgreSQL database (including `v1`-fenced `legacy` mode)
/// atomically into canonical `contextdb_*` sealed with a `v2` Session IO fence.
pub async fn migrate_postgres_legacy_to_contextdb(
    database_url: &str,
) -> Result<OfflineBatch2MigrationReport, MigrationError> {
    let options = database_url.parse::<PgConnectOptions>()?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _| Box::pin(crate::session_io::fence::postgres_writer(conn, true)))
        .connect_with(options)
        .await?;

    crate::session_io::fence::postgres_check(&mut *pool.acquire().await?, true).await?;

    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL lock_timeout='5s'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(SCHEMA_MIGRATION_LOCK)
        .execute(&mut *tx)
        .await?;

    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut *tx)
        .await?;
    let qschema = quote_pg_ident(&schema);
    lock_postgres_batch2_tables(&mut tx, &schema).await?;
    crate::session_io::fence::postgres_check(&mut tx, true).await?;

    let has_guard = postgres_table_exists(&mut *tx, &schema, "morphz_session_io_guard").await?;
    let previous_fence_version = if has_guard {
        Some(
            sqlx::query_scalar::<_, i64>(&format!(
                "SELECT min_writer_version FROM {qschema}.\"morphz_session_io_guard\" WHERE singleton = 1"
            ))
            .fetch_one(&mut *tx)
            .await?,
        )
    } else {
        None
    };

    let mut rename_flags = Vec::with_capacity(CONTEXTDB_RENAMES.len());
    let mut any_old = false;
    let mut any_new = false;
    for (old, new) in CONTEXTDB_RENAMES {
        let has_old = postgres_table_exists(&mut *tx, &schema, old).await?;
        let has_new = postgres_table_exists(&mut *tx, &schema, new).await?;
        if has_old && has_new {
            return Err(format!(
                "PostgreSQL simultaneously contains {old} and {new}; refusing to guess authoritative ContextDB table"
            )
            .into());
        }
        any_old |= has_old;
        any_new |= has_new;
        rename_flags.push((old, new, has_old));
    }
    if any_old && any_new {
        return Err(
            "PostgreSQL simultaneously contains experimental_contextdb_* and contextdb_* tables; refusing to guess authoritative ContextDB tables"
                .into(),
        );
    }

    if postgres_table_exists(&mut *tx, &schema, "signal_outbox").await? {
        let has_unresolved: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM {qschema}.\"signal_outbox\" WHERE status IS NULL OR status NOT IN ('materialized', 'discarded'))"
        ))
        .fetch_one(&mut *tx)
        .await?;
        if has_unresolved {
            return Err(
                "PostgreSQL signal_outbox still contains pending or unresolved rows; materialize or discard them on the pre-Batch-2 release before running morphz-migrate-legacy-contextdb"
                    .into(),
            );
        }
    }

    let previous_active_store =
        if postgres_table_exists(&mut *tx, &schema, "cognitive_store_control").await? {
            sqlx::query_scalar::<_, String>(&format!(
                "SELECT active_store FROM {qschema}.\"cognitive_store_control\" WHERE singleton = 1"
            ))
            .fetch_optional(&mut *tx)
            .await?
        } else {
            None
        };
    match previous_active_store.as_deref() {
        None | Some("legacy") | Some("context_db") => {}
        Some(other) => {
            return Err(format!(
                "PostgreSQL cognitive_store_control selects unsupported store '{other}'"
            )
            .into());
        }
    }

    let has_mind_projections = postgres_table_exists(&mut *tx, &schema, "mind_projections").await?;
    let has_context_heads = postgres_table_exists(&mut *tx, &schema, "context_heads").await?;
    let copy_legacy = previous_active_store.as_deref() != Some("context_db");
    if copy_legacy && has_context_heads {
        let qch = format!("{qschema}.\"context_heads\"");
        let query = if has_mind_projections {
            format!("SELECT h.context_id FROM {qch} h WHERE NOT EXISTS (SELECT 1 FROM {qschema}.\"mind_projections\" m WHERE m.context_id = h.context_id) ORDER BY h.context_id LIMIT 1")
        } else {
            format!("SELECT context_id FROM {qch} ORDER BY context_id LIMIT 1")
        };
        if let Some(context_id) = sqlx::query_scalar(&query).fetch_optional(&mut *tx).await? {
            return Err(unpaired_legacy_head(context_id));
        }
    }

    let mut renamed = Vec::new();
    for (old, new, has_old) in rename_flags {
        if has_old {
            sqlx::query(&format!(
                "ALTER TABLE {qschema}.{} RENAME TO {}",
                quote_pg_ident(old),
                quote_pg_ident(new)
            ))
            .execute(&mut *tx)
            .await?;
            renamed.push((old, new));
        }
    }
    let has_old_nodes_index =
        postgres_index_exists(&mut *tx, &schema, "idx_experimental_contextdb_nodes_parent").await?;
    if postgres_table_exists(&mut *tx, &schema, "contextdb_nodes").await?
        && (renamed.iter().any(|(_, new)| *new == "contextdb_nodes") || has_old_nodes_index)
    {
        sqlx::query(&format!(
            "DROP INDEX IF EXISTS {qschema}.\"idx_experimental_contextdb_nodes_parent\""
        ))
        .execute(&mut *tx)
        .await?;
        sqlx::query(&format!(
            "CREATE INDEX IF NOT EXISTS \"idx_contextdb_nodes_parent\" ON {qschema}.\"contextdb_nodes\"(context_id, parent_id, order_key, node_id)"
        ))
        .execute(&mut *tx)
        .await?;
    }

    let mut created = Vec::new();
    for table in [
        "contextdb_contexts",
        "contextdb_runtime_heads",
        "contextdb_nodes",
        "contextdb_receipts",
    ] {
        if !postgres_table_exists(&mut *tx, &schema, table).await? {
            created.push(table);
        }
    }
    if !created.is_empty() {
        PostgresContextDbRuntimeAdapter::initialize_in_transaction(&mut tx).await?;
    }

    let mut reinstall_existing: Vec<&'static str> = Vec::new();
    if previous_fence_version == Some(1) {
        let mut pairs: Vec<(&str, &str)> = renamed.clone();
        for table in [
            "contextdb_contexts",
            "contextdb_runtime_heads",
            "contextdb_nodes",
            "contextdb_receipts",
        ] {
            if !renamed.iter().any(|(_, new)| *new == table) && !created.contains(&table) {
                pairs.push((table, table));
                reinstall_existing.push(table);
            }
        }
        crate::session_io::fence::drop_postgres_table_triggers_in_transaction(
            &mut tx, &schema, &pairs,
        )
        .await?;
    }

    let adapter = PostgresContextDbRuntimeAdapter::from_pool_uninitialized(pool.clone());
    let mut migrated_contexts = 0usize;
    let mut verified_contexts = 0usize;

    if copy_legacy && has_mind_projections {
        const PAGE: i64 = 128;
        let qmp = format!("{qschema}.\"mind_projections\"");
        let qch = format!("{qschema}.\"context_heads\"");
        let qcontexts = format!("{qschema}.\"contextdb_contexts\"");
        let qheads = format!("{qschema}.\"contextdb_runtime_heads\"");
        let mut last_context_id: Option<String> = None;
        loop {
            let rows: Vec<(String, i64, String, String)> =
                if let Some(after) = last_context_id.as_deref() {
                    sqlx::query_as(&format!(
                        "SELECT context_id, revision::BIGINT, state_hash, updated_at \
                         FROM {qmp} WHERE context_id > $1 \
                         ORDER BY context_id ASC LIMIT $2"
                    ))
                    .bind(after)
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                } else {
                    sqlx::query_as(&format!(
                        "SELECT context_id, revision::BIGINT, state_hash, updated_at \
                         FROM {qmp} ORDER BY context_id ASC LIMIT $1"
                    ))
                    .bind(PAGE)
                    .fetch_all(&mut *tx)
                    .await?
                };
            if rows.is_empty() {
                break;
            }
            let reached_end = rows.len() < PAGE as usize;
            for (context_id, revision, legacy_hash, updated_at_raw) in rows {
                last_context_id = Some(context_id.clone());
                let rev_u64 = u64::try_from(revision).map_err(|_| {
                    format!("PostgreSQL mind_projections context '{context_id}' has negative revision {revision}")
                })?;
                let state_json = sqlx::query_scalar(&legacy_state_sql(
                    &qmp,
                    "octet_length(state_json::text)",
                    "state_json::text",
                ))
                .bind(&context_id)
                .bind(MAX_LEGACY_STATE_BYTES)
                .fetch_one(&mut *tx)
                .await?;
                let state_json = require_legacy_body(state_json, &context_id)?;
                let state: MindState = serde_json::from_str(&state_json).map_err(|err| {
                    format!("PostgreSQL mind_projections context '{context_id}' has corrupt JSON: {err}")
                })?;
                if state.version != rev_u64 || !mind_state_hash_matches(&state, &legacy_hash)? {
                    return Err(format!(
                        "PostgreSQL mind_projections context '{context_id}' fails historical hash check"
                    )
                    .into());
                }
                let head_info: Option<(i64, String, Option<String>)> = if has_context_heads {
                    sqlx::query_as(&format!(
                        "SELECT revision::BIGINT, projection_hash, head_event_id FROM {qch} WHERE context_id = $1"
                    ))
                    .bind(&context_id)
                    .fetch_optional(&mut *tx)
                    .await?
                } else {
                    None
                };
                let head_event_id =
                    require_legacy_head(&context_id, revision, &legacy_hash, head_info)?;
                if let Some(event_id) = head_event_id.as_deref() {
                    let matches: bool = sqlx::query_scalar(&format!(
                        "SELECT EXISTS(SELECT 1 FROM {qschema}.events WHERE id = $1 AND context_id = $2)",
                    ))
                    .bind(event_id)
                    .bind(&context_id)
                    .fetch_one(&mut *tx)
                    .await?;
                    if !matches {
                        return Err(invalid_head_event(&context_id, event_id));
                    }
                }

                let commitment = context_state_commitment(&state)?;
                let updated_at = parse_rfc3339_utc(&updated_at_raw).unwrap_or_else(|_| Utc::now());
                let cdb_head: Option<(i64, String, Option<String>)> = sqlx::query_as(&format!(
                    "SELECT revision::BIGINT, state_hash, head_event_id FROM {qheads} WHERE context_id = $1"
                ))
                .bind(&context_id)
                .fetch_optional(&mut *tx)
                .await?;
                match cdb_head {
                    None => {
                        let has_orphan_ctx: bool = sqlx::query_scalar(&format!(
                            "SELECT EXISTS(SELECT 1 FROM {qcontexts} WHERE context_id = $1)"
                        ))
                        .bind(&context_id)
                        .fetch_one(&mut *tx)
                        .await?;
                        if has_orphan_ctx {
                            return Err(format!(
                                "PostgreSQL ContextDB context '{context_id}' exists without runtime head; repair it without discarding its receipts"
                            )
                            .into());
                        }
                        adapter
                            .install_context_state_in_transaction(
                                &mut tx,
                                &context_id,
                                &state,
                                &commitment,
                                head_event_id.as_deref(),
                                updated_at,
                            )
                            .await?;
                        migrated_contexts += 1;
                    }
                    Some((cdb_rev, cdb_hash, cdb_event)) => {
                        let cdb_rev_u64 = u64::try_from(cdb_rev).map_err(|_| {
                            format!("PostgreSQL ContextDB context '{context_id}' has negative revision {cdb_rev}")
                        })?;
                        if cdb_rev_u64 < rev_u64 {
                            if previous_active_store.as_deref() != Some("legacy") {
                                return Err(format!(
                                    "PostgreSQL ContextDB context '{context_id}' revision {cdb_rev_u64} lags mind_projections {rev_u64} without an authoritative legacy marker"
                                )
                                .into());
                            }
                            let old = super::batch2_ast_audit::postgres(
                                &mut tx,
                                &schema,
                                "contextdb_",
                                &context_id,
                            )
                            .await?
                            .ok_or_else(|| {
                                format!("ContextDB is missing the shadow AST for '{context_id}'")
                            })?;
                            if old.revision != cdb_rev_u64
                                || old.state_hash != cdb_hash
                                || old.head_event_id != cdb_event
                            {
                                return Err(format!("ContextDB shadow AST for '{context_id}' diverges from its runtime head").into());
                            }
                            let new_head = crate::context_ast::ContextAstHead {
                                revision: rev_u64,
                                state_hash: commitment.state_hash().to_owned(),
                                head_event_id,
                                updated_at,
                            };
                            super::batch2_shadow_refresh::postgres(
                                &mut tx,
                                &format!("{qschema}."),
                                super::batch2_shadow_refresh::Refresh {
                                    context: &context_id,
                                    state: &state,
                                    commitment: &commitment,
                                    head: &new_head,
                                },
                            )
                            .await?;
                            migrated_contexts += 1;
                        } else if cdb_rev_u64 > rev_u64
                            && previous_active_store.as_deref() == Some("legacy")
                        {
                            return Err(format!(
                                "PostgreSQL ContextDB context '{context_id}' revision {cdb_rev_u64} is unexpectedly ahead of active_store=legacy revision {rev_u64}"
                            )
                            .into());
                        }
                    }
                }
                verified_contexts += 1;
            }
            if reached_end {
                break;
            }
        }
    }

    validate_postgres_batch2_legacy_equivalence(
        &mut tx,
        &schema,
        Some("contextdb_"),
        has_mind_projections,
        has_context_heads,
    )
    .await?;

    let mut dropped = Vec::new();
    for table in RETIRED_TABLES {
        if postgres_table_exists(&mut *tx, &schema, table).await? {
            sqlx::query(&format!("DROP TABLE {qschema}.{}", quote_pg_ident(table)))
                .execute(&mut *tx)
                .await?;
            dropped.push(table);
        }
    }

    if has_guard {
        crate::session_io::fence::reinstall_postgres_table_triggers_in_transaction(
            &mut tx,
            &schema,
            &reinstall_existing,
        )
        .await?;
        let changed = !renamed.is_empty() || !dropped.is_empty() || !created.is_empty();
        if changed || previous_fence_version.unwrap_or(0) < crate::session_io::fence::VERSION {
            crate::session_io::fence::reconcile_postgres_migration(
                &mut tx, true, &renamed, &dropped, &created,
            )
            .await?;
        }
    } else {
        crate::session_io::fence::ensure_postgres_v2_in_transaction(&mut tx).await?;
    }

    if postgres_table_exists(&mut *tx, &schema, "schema_migrations").await? {
        sqlx::query(
            "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        )
        .bind(BATCH2_CONTEXTDB_MIGRATION)
        .bind(now_text())
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;
    pool.close().await;

    Ok(OfflineBatch2MigrationReport {
        backend: "postgres".to_string(),
        previous_active_store,
        previous_fence_version,
        final_fence_version: crate::session_io::fence::VERSION,
        migrated_contexts,
        verified_contexts,
        renamed_tables: renamed
            .into_iter()
            .map(|(old, new)| format!("{old}->{new}"))
            .collect(),
        created_tables: created.into_iter().map(str::to_string).collect(),
        dropped_tables: dropped.into_iter().map(str::to_string).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::SqliteStorageConfig;
    use crate::memory::sqlite::SqliteStore;
    use crate::memory::{
        ContextStore, EventStore, NewAgent, NewCognitiveContext, SessionDirectoryStore,
    };
    use crate::orchestrator::context::{
        mind_state_hash_v20, ContextFrame, FrameIdentityProvenance, MindState,
    };
    use sqlx::Connection;

    fn head_event(id: &str, context: &str) -> crate::event::Event {
        crate::event::Event::new(
            id.into(),
            "Agent".into(),
            "context".into(),
            "chat/context_tx".into(),
            serde_json::json!({"context_id": context})
                .as_object()
                .unwrap()
                .clone(),
        )
    }

    fn stale_shadow() -> MindState {
        MindState {
            version: 1,
            frames: vec![ContextFrame {
                id: "stale-shadow-only".into(),
                body: "(fact stale-shadow)".into(),
                sources: vec![],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            }],
            ..Default::default()
        }
    }

    async fn create_sqlite_fenced_legacy_fixture(
        db_path: &Path,
        unresolved_outbox: bool,
    ) -> MindState {
        let path_str = db_path.to_str().unwrap();
        let store = SqliteStore::new(path_str).await.unwrap();
        store
            .create_agent(NewAgent {
                id: "agent-legacy-off".into(),
                title: "Legacy Offline".into(),
                root_context_id: "ctx-legacy-off".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "ctx-legacy-off".into(),
                agent_id: "agent-legacy-off".into(),
                title: "Ctx Offline".into(),
            })
            .await
            .unwrap();
        store
            .create_session(crate::memory::NewSession {
                id: "sess-legacy-off".into(),
                agent_id: "agent-legacy-off".into(),
                context_id: "ctx-legacy-off".into(),
                parent_session_id: None,
                title: "Sess".into(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            })
            .await
            .unwrap();
        store
            .append(head_event("evt-legacy-2", "ctx-legacy-off"))
            .await
            .unwrap();
        let shadow = stale_shadow();
        store
            .initialize_context_state(
                "ctx-legacy-off",
                &shadow,
                &context_state_commitment(&shadow).unwrap(),
                None,
                &[],
            )
            .await
            .unwrap();
        sqlx::query("INSERT INTO contextdb_receipts (context_id,idempotency_key,request_hash,receipt_json,committed_at) VALUES ('ctx-legacy-off','old-shadow-receipt','old-request','{}','2026-01-01T00:00:00Z')")
            .execute(store.pool()).await.unwrap();
        store.pool().close().await;

        let legacy_state = MindState {
            version: 2,
            frames: vec![ContextFrame {
                id: "frame-legacy-1".into(),
                body: "(fact legacy-survived-v1-fence)".into(),
                sources: vec!["evt-legacy-2".into()],
                provenance: FrameIdentityProvenance::default(),
                revision: 2,
                created_version: 1,
                updated_version: 2,
            }],
            ..Default::default()
        };
        let v20_hash = mind_state_hash_v20(&legacy_state).unwrap().unwrap();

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
        sqlx::query("DROP INDEX IF EXISTS idx_contextdb_nodes_parent")
            .execute(&mut conn)
            .await
            .unwrap();
        sqlx::query(
            "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE cognitive_store_control (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO cognitive_store_control VALUES (1, 'legacy', '2026-01-01T00:00:00Z')",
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
            "INSERT INTO mind_projections VALUES ('ctx-legacy-off', 2, ?, ?, '2026-01-01T00:00:00Z')",
        )
        .bind(serde_json::to_string(&legacy_state).unwrap())
        .bind(&v20_hash)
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
            "INSERT INTO context_heads VALUES ('ctx-legacy-off', 2, ?, 'evt-legacy-2', '2026-01-01T00:00:00Z')",
        )
        .bind(&v20_hash)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
        )
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query("INSERT INTO signal_outbox VALUES ('evt-sig', ?, '2026-01-01T00:00:00Z')")
            .bind(if unresolved_outbox {
                "pending"
            } else {
                "materialized"
            })
            .execute(&mut conn)
            .await
            .unwrap();
        conn.close().await.unwrap();

        let status = crate::session_io::fence::install_legacy_v1_sqlite_for_test(db_path)
            .await
            .unwrap();
        assert_eq!(status.min_writer_version, Some(1));
        legacy_state
    }

    #[tokio::test]
    async fn offline_migration_converts_v1_fenced_legacy_sqlite_and_seals_v2() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("fenced_legacy.sqlite");
        let expected_state = create_sqlite_fenced_legacy_fixture(&db_path, false).await;

        // Core runtime refuses direct startup before offline conversion.
        assert!(SqliteStore::new_for_runtime(
            db_path.to_str().unwrap(),
            &SqliteStorageConfig::default(),
            true
        )
        .await
        .is_err());

        let report = migrate_sqlite_legacy_to_contextdb(&db_path).await.unwrap();
        assert_eq!(report.backend, "sqlite");
        assert_eq!(report.previous_active_store.as_deref(), Some("legacy"));
        assert_eq!(report.previous_fence_version, Some(1));
        assert_eq!(report.final_fence_version, 2);
        assert_eq!(report.migrated_contexts, 1);

        // Idempotent re-run succeeds with 0 additional migrations.
        let second = migrate_sqlite_legacy_to_contextdb(&db_path).await.unwrap();
        assert_eq!(second.previous_fence_version, Some(2));
        assert_eq!(second.migrated_contexts, 0);

        // New Runtime starts cleanly and reads the migrated ContextDB state + event head.
        let runtime = SqliteStore::new_for_runtime(
            db_path.to_str().unwrap(),
            &SqliteStorageConfig::default(),
            true,
        )
        .await
        .unwrap();
        let loaded = runtime
            .get_context_state("ctx-legacy-off")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.revision, 2);
        assert_eq!(loaded.head_event_id.as_deref(), Some("evt-legacy-2"));
        assert_eq!(loaded.state, expected_state);
        let old_receipt: String = sqlx::query_scalar("SELECT request_hash FROM contextdb_receipts WHERE context_id = 'ctx-legacy-off' AND idempotency_key = 'old-shadow-receipt'")
            .fetch_one(runtime.pool()).await.unwrap();
        assert_eq!(old_receipt, "old-request");
        runtime.pool().close().await;

        // Legacy v1 rollback writer is rejected before DDL.
        let mut legacy_conn = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(&db_path)
                .create_if_missing(false),
        )
        .await
        .unwrap();
        assert!(
            crate::session_io::fence::simulate_legacy_v1_sqlite_check(&mut legacy_conn)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn offline_migration_refuses_unresolved_signal_outbox_without_mutating_db() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("fenced_pending_signal.sqlite");
        let _ = create_sqlite_fenced_legacy_fixture(&db_path, true).await;

        let err = migrate_sqlite_legacy_to_contextdb(&db_path)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("signal_outbox"), "{err}");

        let status = crate::session_io::fence::sqlite_status(&db_path)
            .await
            .unwrap();
        assert_eq!(status.min_writer_version, Some(1));
    }

    #[tokio::test]
    async fn offline_migration_rejects_incomplete_or_stale_legacy_pairs_without_mutating_sqlite() {
        let dir = tempfile::tempdir().unwrap();
        for (case, statement, diagnostic) in [
            (
                "missing",
                "DELETE FROM context_heads",
                "no context_heads row",
            ),
            (
                "stale",
                "UPDATE context_heads SET revision = 1",
                "inconsistent mind_projections and context_heads",
            ),
            (
                "hash",
                "UPDATE context_heads SET projection_hash = 'different'",
                "inconsistent mind_projections and context_heads",
            ),
            (
                "head_only",
                "DELETE FROM mind_projections",
                "no mind_projections row",
            ),
            (
                "wrong_event",
                "UPDATE context_heads SET head_event_id = 'not-in-this-context'",
                "head Event",
            ),
        ] {
            let path = dir.path().join(format!("{case}.sqlite"));
            create_sqlite_fenced_legacy_fixture(&path, false).await;
            let mut conn =
                sqlx::SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&path))
                    .await
                    .unwrap();
            crate::session_io::fence::sqlite_writer_version_for_test(&mut conn, 1)
                .await
                .unwrap();
            sqlx::query(statement).execute(&mut conn).await.unwrap();
            let before: (i64, i64) = sqlx::query_as("SELECT (SELECT COUNT(*) FROM mind_projections), (SELECT COUNT(*) FROM context_heads)")
                .fetch_one(&mut conn).await.unwrap();
            let error = migrate_sqlite_legacy_to_contextdb(&path)
                .await
                .unwrap_err()
                .to_string();
            assert!(error.contains(diagnostic), "{case}: {error}");
            let after: (i64, i64) = sqlx::query_as("SELECT (SELECT COUNT(*) FROM mind_projections), (SELECT COUNT(*) FROM context_heads)")
                .fetch_one(&mut conn).await.unwrap();
            assert_eq!(after, before);
            assert!(
                sqlite_table_exists(&mut conn, "experimental_contextdb_receipts")
                    .await
                    .unwrap()
            );
            assert!(!sqlite_table_exists(&mut conn, "contextdb_nodes")
                .await
                .unwrap());
            assert_eq!(
                crate::session_io::fence::sqlite_status(&path)
                    .await
                    .unwrap()
                    .min_writer_version,
                Some(1)
            );
        }
    }

    #[tokio::test]
    async fn offline_migration_converts_postgres_v1_fenced_legacy_and_seals_v2() {
        let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
            return;
        };
        let suffix = chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs();
        let schema = format!("morphz_offline_mig_{}_{}", std::process::id(), suffix);
        let mut admin = sqlx::PgConnection::connect(&url).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&mut admin)
            .await
            .unwrap();
        let sep = if url.contains('?') { '&' } else { '?' };
        let scoped_url = format!("{url}{sep}options=-csearch_path%3D{schema}");

        let store = crate::memory::postgres::PostgresStore::new(&scoped_url, 2)
            .await
            .unwrap();
        store
            .create_agent(NewAgent {
                id: "pg-off-agent".into(),
                title: "PG Offline".into(),
                root_context_id: "pg-off-ctx".into(),
            })
            .await
            .unwrap();
        store
            .create_context(NewCognitiveContext {
                id: "pg-off-ctx".into(),
                agent_id: "pg-off-agent".into(),
                title: "PG Offline".into(),
            })
            .await
            .unwrap();
        store
            .create_session(crate::memory::NewSession {
                id: "pg-off-sess".into(),
                agent_id: "pg-off-agent".into(),
                context_id: "pg-off-ctx".into(),
                parent_session_id: None,
                title: "Sess".into(),
                mount_kind: crate::memory::SessionMountKind::NewBlankContext,
            })
            .await
            .unwrap();
        store
            .append(head_event("evt-pg-2", "pg-off-ctx"))
            .await
            .unwrap();
        let shadow = stale_shadow();
        store
            .initialize_context_state(
                "pg-off-ctx",
                &shadow,
                &context_state_commitment(&shadow).unwrap(),
                None,
                &[],
            )
            .await
            .unwrap();
        sqlx::query("INSERT INTO contextdb_receipts (context_id,idempotency_key,request_hash,receipt_json,committed_at) VALUES ('pg-off-ctx','old-shadow-receipt','old-request','{}'::jsonb,'2026-01-01T00:00:00Z')")
            .execute(store.pool()).await.unwrap();
        store.pool().close().await;

        let legacy_state = MindState {
            version: 2,
            frames: vec![ContextFrame {
                id: "frame-pg-off".into(),
                body: "(fact pg-legacy-converted)".into(),
                sources: vec!["evt-pg-2".into()],
                provenance: FrameIdentityProvenance::default(),
                revision: 2,
                created_version: 1,
                updated_version: 2,
            }],
            ..Default::default()
        };
        let v20_hash = mind_state_hash_v20(&legacy_state).unwrap().unwrap();
        let mut conn = sqlx::PgConnection::connect(&scoped_url).await.unwrap();
        for sql in [
            "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
            "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
            "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
            "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
            "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
            "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
            "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
            "INSERT INTO cognitive_store_control VALUES (1, 'legacy', '2026-01-01T00:00:00Z')",
            "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
            "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
            "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
            "INSERT INTO signal_outbox VALUES ('evt-done', 'materialized', '2026-01-01T00:00:00Z')",
        ] {
            sqlx::query(sql).execute(&mut conn).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO mind_projections VALUES ('pg-off-ctx', 2, $1::jsonb, $2, '2026-01-01T00:00:00Z')",
        )
        .bind(serde_json::to_string(&legacy_state).unwrap())
        .bind(&v20_hash)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO context_heads VALUES ('pg-off-ctx', 2, $1, 'evt-pg-2', '2026-01-01T00:00:00Z')",
        )
        .bind(&v20_hash)
        .execute(&mut conn)
        .await
        .unwrap();
        conn.close().await.unwrap();

        let v1_status = crate::session_io::fence::install_legacy_v1_postgres_for_test(&scoped_url)
            .await
            .unwrap();
        assert_eq!(v1_status.min_writer_version, Some(1));

        let mut check = sqlx::PgConnection::connect(&scoped_url).await.unwrap();
        crate::session_io::fence::postgres_writer_version_for_test(&mut check, "1")
            .await
            .unwrap();
        sqlx::query("UPDATE context_heads SET revision = 1")
            .execute(&mut check)
            .await
            .unwrap();
        let error = migrate_postgres_legacy_to_contextdb(&scoped_url)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("inconsistent mind_projections and context_heads"),
            "{error}"
        );
        let preserved: (i64, bool, bool) = sqlx::query_as(
            r#"SELECT (SELECT min_writer_version FROM morphz_session_io_guard),
                      to_regclass('experimental_contextdb_receipts') IS NOT NULL,
                      to_regclass('contextdb_nodes') IS NOT NULL"#,
        )
        .fetch_one(&mut check)
        .await
        .unwrap();
        assert_eq!(preserved, (1, true, false));
        sqlx::query("UPDATE context_heads SET revision = 2")
            .execute(&mut check)
            .await
            .unwrap();
        check.close().await.unwrap();

        let report = migrate_postgres_legacy_to_contextdb(&scoped_url)
            .await
            .unwrap();
        assert_eq!(report.backend, "postgres");
        assert_eq!(report.previous_active_store.as_deref(), Some("legacy"));
        assert_eq!(report.previous_fence_version, Some(1));
        assert_eq!(report.final_fence_version, 2);
        assert_eq!(report.migrated_contexts, 1);

        let runtime = crate::memory::postgres::PostgresStore::new_for_runtime(
            &scoped_url,
            2,
            std::sync::Arc::new(crate::observability::Observability::default()),
            true,
        )
        .await
        .unwrap();
        let loaded = runtime
            .get_context_state("pg-off-ctx")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.revision, 2);
        assert_eq!(loaded.head_event_id.as_deref(), Some("evt-pg-2"));
        assert_eq!(loaded.state, legacy_state);
        let old_receipt: String = sqlx::query_scalar("SELECT request_hash FROM contextdb_receipts WHERE context_id = 'pg-off-ctx' AND idempotency_key = 'old-shadow-receipt'")
            .fetch_one(runtime.pool()).await.unwrap();
        assert_eq!(old_receipt, "old-request");
        runtime.pool().close().await;

        let mut legacy_conn = sqlx::PgConnection::connect(&scoped_url).await.unwrap();
        assert!(
            crate::session_io::fence::simulate_legacy_v1_postgres_check(&mut legacy_conn)
                .await
                .is_err()
        );
        legacy_conn.close().await.unwrap();

        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&mut admin)
            .await
            .unwrap();
        admin.close().await.unwrap();
    }
}
