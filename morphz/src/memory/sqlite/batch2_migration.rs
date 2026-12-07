use super::*;

pub(crate) async fn sqlite_table_exists<'e, E>(
    executor: E,
    table: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .bind(table)
    .fetch_one(executor)
    .await?
        > 0)
}

pub(crate) async fn sqlite_index_exists<'e, E>(
    executor: E,
    index: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?",
    )
    .bind(index)
    .fetch_one(executor)
    .await?
        > 0)
}

pub(crate) const BATCH2_CONTEXTDB_MIGRATION: &str = "20261207_02_contextdb_canonical_tables";

pub(crate) fn sqlite_batch2_equivalence_page_sql(
    left_table: &str,
    left_hash_col: &str,
    heads_table: &str,
    include_head_event_id: bool,
    continuation: bool,
) -> String {
    let head_event_select = if include_head_event_id {
        "m.head_event_id"
    } else {
        "NULL AS head_event_id"
    };
    let cursor_clause = if continuation {
        "WHERE m.context_id > ? AND h.context_id > ? "
    } else {
        ""
    };
    format!(
        "SELECT m.context_id, m.revision, m.{left_hash_col}, {head_event_select}, \
                h.revision, h.state_hash, h.head_event_id \
         FROM {left_table} m \
         JOIN {heads_table} h ON h.context_id = m.context_id \
         {cursor_clause}\
         ORDER BY m.context_id ASC LIMIT ?"
    )
}

pub(super) async fn verify_sqlite_contextdb_ast_for_batch2(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    prefix: &str,
    table_label: &str,
    context_id: &str,
    head: crate::memory::batch2_ast_audit::RuntimeHead<'_>,
) -> Result<crate::context_ast::ContextAstHead, Box<dyn std::error::Error + Send + Sync>> {
    let (head_revision, head_state_hash, head_event_id) = head;
    let head_rev_u64 = u64::try_from(head_revision).map_err(|_| {
        format!(
            "SQLite ContextDB runtime head '{context_id}' has negative revision {head_revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
    })?;
    let Some(cdb) = crate::memory::batch2_ast_audit::sqlite(tx, prefix, context_id).await? else {
        return Err(format!(
            "SQLite ContextDB AST missing for {table_label} context '{context_id}'; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
        .into());
    };
    if cdb.revision != head_rev_u64
        || cdb.state_hash != head_state_hash
        || cdb.head_event_id.as_deref() != head_event_id
    {
        return Err(format!(
            "SQLite ContextDB AST for {table_label} context '{context_id}' diverges from runtime_heads; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
        .into());
    }
    Ok(cdb)
}

pub(crate) async fn validate_sqlite_batch2_legacy_equivalence(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    contextdb_prefix: Option<&str>,
    mind_projections_table: Option<&str>,
    context_heads_table: Option<&str>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const LEGACY_EQUIVALENCE_BATCH: i64 = 128;

    let heads_table = match contextdb_prefix {
        Some("contextdb_") => Some((
            "contextdb_",
            "contextdb_contexts",
            "contextdb_nodes",
            "contextdb_runtime_heads",
        )),
        Some("experimental_contextdb_") => Some((
            "experimental_contextdb_",
            "experimental_contextdb_contexts",
            "experimental_contextdb_nodes",
            "experimental_contextdb_runtime_heads",
        )),
        Some(other) => {
            return Err(format!("unsupported ContextDB prefix '{other}'").into());
        }
        None => None,
    };

    if mind_projections_table.is_none() && context_heads_table.is_none() {
        return Ok(());
    }

    if let Some((_, contexts, nodes, heads)) = heads_table {
        if !sqlite_table_exists(&mut **tx, contexts).await?
            || !sqlite_table_exists(&mut **tx, nodes).await?
            || !sqlite_table_exists(&mut **tx, heads).await?
        {
            return Err(format!(
                "SQLite ContextDB table set '{contexts}' / '{nodes}' / '{heads}' is incomplete; preserve legacy tables and repair offline via morphz-migrate-legacy-contextdb"
            )
            .into());
        }
        let parity_mismatch: i64 = sqlx::query_scalar(&format!(
            "SELECT EXISTS( \
                 SELECT 1 FROM {contexts} c LEFT JOIN {heads} h ON h.context_id = c.context_id WHERE h.context_id IS NULL \
                 UNION ALL \
                 SELECT 1 FROM {heads} h LEFT JOIN {contexts} c ON c.context_id = h.context_id WHERE c.context_id IS NULL \
             )"
        ))
        .fetch_one(&mut **tx)
        .await?;
        if parity_mismatch != 0 {
            return Err(
                "SQLite ContextDB contexts and runtime_heads are out of sync; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    .into(),
            );
        }
    }

    if let Some(mp_table) = mind_projections_table {
        if !matches!(
            mp_table,
            "mind_projections" | "temp.batch2_legacy_mind_projections"
        ) {
            return Err(format!("unsupported mind_projections source table '{mp_table}'").into());
        }
        match heads_table {
            None => {
                let count =
                    sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {mp_table}"))
                        .fetch_one(&mut **tx)
                        .await?;
                if count > 0 {
                    return Err(format!(
                        "SQLite contains {count} unmigrated or divergent mind_projections context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
            }
            Some((prefix, _, _, heads)) => {
                let unmigrated = sqlx::query_scalar::<_, i64>(&format!(
                    "SELECT COUNT(*) FROM {mp_table} m \
                     LEFT JOIN {heads} h ON h.context_id = m.context_id \
                     WHERE h.context_id IS NULL OR m.revision > h.revision"
                ))
                .fetch_one(&mut **tx)
                .await?;
                if unmigrated > 0 {
                    return Err(format!(
                        "SQLite contains {unmigrated} unmigrated or divergent mind_projections context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
                let first_sql =
                    sqlite_batch2_equivalence_page_sql(mp_table, "state_hash", heads, false, false);
                let next_sql =
                    sqlite_batch2_equivalence_page_sql(mp_table, "state_hash", heads, false, true);
                let point_state_sql = crate::memory::batch2_ast_audit::legacy_state_sql(
                    mp_table,
                    "length(CAST(state_json AS BLOB))",
                    "state_json",
                );
                let mut last_context_id: Option<String> = None;
                loop {
                    let candidates: Vec<crate::memory::batch2_ast_audit::EquivalenceRow> =
                        if let Some(after) = last_context_id.as_deref() {
                            sqlx::query_as(&next_sql)
                                .bind(after)
                                .bind(after)
                                .bind(LEGACY_EQUIVALENCE_BATCH)
                                .fetch_all(&mut **tx)
                                .await?
                        } else {
                            sqlx::query_as(&first_sql)
                                .bind(LEGACY_EQUIVALENCE_BATCH)
                                .fetch_all(&mut **tx)
                                .await?
                        };
                    if candidates.is_empty() {
                        break;
                    }
                    let reached_end = candidates.len() < LEGACY_EQUIVALENCE_BATCH as usize;
                    for (
                        context_id,
                        revision,
                        legacy_hash,
                        _,
                        head_revision,
                        head_state_hash,
                        head_event_id,
                    ) in candidates
                    {
                        last_context_id = Some(context_id.clone());
                        let rev_u64 = u64::try_from(revision).map_err(|_| {
                            format!(
                                "SQLite mind_projections context '{context_id}' has negative revision {revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                            )
                        })?;
                        let cdb = verify_sqlite_contextdb_ast_for_batch2(
                            tx,
                            prefix,
                            "mind_projections",
                            &context_id,
                            (head_revision, &head_state_hash, head_event_id.as_deref()),
                        )
                        .await?;
                        if rev_u64 > cdb.revision {
                            return Err(format!(
                                "SQLite mind_projections context '{context_id}' revision {rev_u64} exceeds ContextDB AST revision {}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
                                cdb.revision
                            )
                            .into());
                        }
                        if rev_u64 == cdb.revision {
                            let state_json: Option<String> = sqlx::query_scalar(&point_state_sql)
                                .bind(&context_id)
                                .bind(crate::memory::batch2_ast_audit::MAX_LEGACY_STATE_BYTES)
                                .fetch_one(&mut **tx)
                                .await?;
                            let state_json = crate::memory::batch2_ast_audit::require_legacy_body(
                                state_json,
                                &context_id,
                            )?;
                            let state: crate::orchestrator::context::MindState =
                                serde_json::from_str(&state_json).map_err(|error| {
                                    format!(
                                        "SQLite mind_projections context '{context_id}' has corrupt state JSON relative to ContextDB: {error}"
                                    )
                                })?;
                            if state.version != rev_u64
                                || !crate::orchestrator::context::mind_state_hash_matches(
                                    &state,
                                    &legacy_hash,
                                )?
                                || crate::context_store::context_state_hash(&state)?
                                    != cdb.state_hash
                            {
                                return Err(format!(
                                    "SQLite mind_projections context '{context_id}' state diverges from ContextDB AST; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                                )
                                .into());
                            }
                        }
                    }
                    if reached_end {
                        break;
                    }
                }
            }
        }
    }

    if let Some(ch_table) = context_heads_table {
        if !matches!(
            ch_table,
            "context_heads" | "temp.batch2_legacy_context_heads"
        ) {
            return Err(format!("unsupported context_heads source table '{ch_table}'").into());
        }
        match heads_table {
            None => {
                let count =
                    sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {ch_table}"))
                        .fetch_one(&mut **tx)
                        .await?;
                if count > 0 {
                    return Err(format!(
                        "SQLite contains {count} unmigrated or divergent context_heads context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
            }
            Some((prefix, _, _, heads)) => {
                let unmigrated = sqlx::query_scalar::<_, i64>(&format!(
                    "SELECT COUNT(*) FROM {ch_table} m \
                     LEFT JOIN {heads} h ON h.context_id = m.context_id \
                     WHERE h.context_id IS NULL OR m.revision > h.revision \
                        OR (m.revision = h.revision AND m.head_event_id IS NOT h.head_event_id)"
                ))
                .fetch_one(&mut **tx)
                .await?;
                if unmigrated > 0 {
                    return Err(format!(
                        "SQLite contains {unmigrated} unmigrated or divergent context_heads context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
                let first_sql = sqlite_batch2_equivalence_page_sql(
                    ch_table,
                    "projection_hash",
                    heads,
                    true,
                    false,
                );
                let next_sql = sqlite_batch2_equivalence_page_sql(
                    ch_table,
                    "projection_hash",
                    heads,
                    true,
                    true,
                );
                let mut last_context_id: Option<String> = None;
                loop {
                    let candidates: Vec<crate::memory::batch2_ast_audit::EquivalenceRow> =
                        if let Some(after) = last_context_id.as_deref() {
                            sqlx::query_as(&next_sql)
                                .bind(after)
                                .bind(after)
                                .bind(LEGACY_EQUIVALENCE_BATCH)
                                .fetch_all(&mut **tx)
                                .await?
                        } else {
                            sqlx::query_as(&first_sql)
                                .bind(LEGACY_EQUIVALENCE_BATCH)
                                .fetch_all(&mut **tx)
                                .await?
                        };
                    if candidates.is_empty() {
                        break;
                    }
                    let reached_end = candidates.len() < LEGACY_EQUIVALENCE_BATCH as usize;
                    for (
                        context_id,
                        revision,
                        legacy_hash,
                        legacy_head_event_id,
                        head_revision,
                        head_state_hash,
                        head_event_id,
                    ) in candidates
                    {
                        last_context_id = Some(context_id.clone());
                        let rev_u64 = u64::try_from(revision).map_err(|_| {
                            format!(
                                "SQLite context_heads context '{context_id}' has negative revision {revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                            )
                        })?;
                        let cdb = verify_sqlite_contextdb_ast_for_batch2(
                            tx,
                            prefix,
                            "context_heads",
                            &context_id,
                            (head_revision, &head_state_hash, head_event_id.as_deref()),
                        )
                        .await?;
                        if rev_u64 > cdb.revision {
                            return Err(format!(
                                "SQLite context_heads context '{context_id}' revision {rev_u64} exceeds ContextDB AST revision {}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
                                cdb.revision
                            )
                            .into());
                        }
                        if rev_u64 == cdb.revision
                            && (cdb.head_event_id != legacy_head_event_id
                                || (legacy_hash != cdb.state_hash
                                    && !verify_sqlite_batch2_historical_head(
                                        tx,
                                        mind_projections_table,
                                        &context_id,
                                        rev_u64,
                                        &legacy_hash,
                                        &cdb.state_hash,
                                    )
                                    .await?))
                        {
                            return Err(format!(
                                "SQLite context_heads context '{context_id}' diverges from ContextDB hash '{}'; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
                                cdb.state_hash
                            )
                            .into());
                        }
                    }
                    if reached_end {
                        break;
                    }
                }
            }
        }
    }

    Ok(())
}

pub(super) async fn verify_sqlite_batch2_historical_head(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    legacy_table: Option<&str>,
    context_id: &str,
    revision: u64,
    legacy_hash: &str,
    native_hash: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let Some(table) = legacy_table else {
        return Ok(false);
    };
    let point = crate::memory::batch2_ast_audit::legacy_state_sql(
        table,
        "length(CAST(state_json AS BLOB))",
        "state_json",
    );
    let Some(body): Option<Option<String>> = sqlx::query_scalar(&point)
        .bind(context_id)
        .bind(crate::memory::batch2_ast_audit::MAX_LEGACY_STATE_BYTES)
        .fetch_optional(&mut **tx)
        .await?
    else {
        return Ok(false);
    };
    let body = crate::memory::batch2_ast_audit::require_legacy_body(body, context_id)?;
    let state: crate::context_state::MindState = serde_json::from_str(&body)?;
    Ok(state.version == revision
        && crate::context_store::context_state_hash(&state)? == native_hash
        && crate::orchestrator::context::mind_state_hash_matches(&state, legacy_hash)?)
}

pub(super) const BATCH2_CONTEXTDB_RENAMES: [(&str, &str); 4] = [
    ("experimental_contextdb_contexts", "contextdb_contexts"),
    (
        "experimental_contextdb_runtime_heads",
        "contextdb_runtime_heads",
    ),
    ("experimental_contextdb_nodes", "contextdb_nodes"),
    ("experimental_contextdb_receipts", "contextdb_receipts"),
];

pub(super) async fn validate_sqlite_batch2_preconditions_in_tx(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
) -> Result<Vec<(&'static str, &'static str, bool)>, Box<dyn std::error::Error + Send + Sync>> {
    let mut rename_flags = Vec::with_capacity(BATCH2_CONTEXTDB_RENAMES.len());
    let mut any_old = false;
    let mut any_new = false;
    for (old, new) in BATCH2_CONTEXTDB_RENAMES {
        let has_old = sqlite_table_exists(&mut **tx, old).await?;
        let has_new = sqlite_table_exists(&mut **tx, new).await?;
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

    if sqlite_table_exists(&mut **tx, "cognitive_store_control").await? {
        let active_store = sqlx::query_scalar::<_, String>(
            "SELECT active_store FROM cognitive_store_control WHERE singleton = 1",
        )
        .fetch_optional(&mut **tx)
        .await?;
        match active_store.as_deref() {
            None | Some("context_db") => {}
            Some("legacy") => {
                return Err(
                    "SQLite cognitive_store_control selects retired 'legacy' store; migrate offline to ContextDB before starting Morphz"
                        .into(),
                );
            }
            Some(other) => {
                return Err(format!(
                    "SQLite cognitive_store_control selects unsupported store '{other}'; migrate offline before starting Morphz"
                )
                .into());
            }
        }
    }

    let contextdb_prefix = if sqlite_table_exists(&mut **tx, "contextdb_runtime_heads").await? {
        Some("contextdb_")
    } else if sqlite_table_exists(&mut **tx, "experimental_contextdb_runtime_heads").await? {
        Some("experimental_contextdb_")
    } else {
        None
    };
    let mp_table = if sqlite_table_exists(&mut **tx, "mind_projections").await? {
        Some("mind_projections")
    } else {
        None
    };
    let ch_table = if sqlite_table_exists(&mut **tx, "context_heads").await? {
        Some("context_heads")
    } else {
        None
    };
    validate_sqlite_batch2_legacy_equivalence(tx, contextdb_prefix, mp_table, ch_table).await?;

    if sqlite_table_exists(&mut **tx, "signal_outbox").await? {
        let has_unresolved: bool = sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM signal_outbox WHERE status IS NULL OR status NOT IN ('materialized', 'discarded'))",
        )
        .fetch_one(&mut **tx)
        .await?
            != 0;
        if has_unresolved {
            return Err(
                "SQLite signal_outbox still contains pending or unresolved rows; materialize or repair legacy signals before upgrading"
                    .into(),
            );
        }
    }

    Ok(rename_flags)
}

pub(super) async fn preflight_validate_sqlite_batch2(
    pool: &SqlitePool,
    session_io: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let has_any_batch2_table: bool = sqlx::query_scalar::<_, i64>(
        r#"SELECT EXISTS(
               SELECT 1 FROM sqlite_master
               WHERE (type = 'table' AND name IN (
                 'experimental_contextdb_contexts',
                 'experimental_contextdb_runtime_heads',
                 'experimental_contextdb_nodes',
                 'experimental_contextdb_receipts',
                 'signal_outbox',
                 'mind_projections',
                 'context_heads',
                 'cognitive_store_control'
               )) OR (type = 'index' AND name = 'idx_experimental_contextdb_nodes_parent')
           )"#,
    )
    .fetch_one(pool)
    .await?
        != 0;
    if !has_any_batch2_table {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    let res = validate_sqlite_batch2_preconditions_in_tx(&mut tx).await;
    tx.rollback().await?;
    res?;
    require_sqlite_batch2_fence_writer(session_io)
}

pub(super) fn require_sqlite_batch2_fence_writer(
    session_io: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if !session_io {
        return Err("SQLite Batch 2 storage upgrade requires a Session IO fence-aware Runtime writer; no legacy tables were changed".into());
    }
    Ok(())
}

pub(super) async fn migrate_sqlite_retire_legacy_and_rename_contextdb(
    pool: &SqlitePool,
    session_io: bool,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    const RETIRED_TABLES: [&str; 4] = [
        "signal_outbox",
        "mind_projections",
        "context_heads",
        "cognitive_store_control",
    ];

    let (has_legacy_or_drift, has_guard): (i64, i64) = sqlx::query_as(
        r#"SELECT
             EXISTS(
               SELECT 1 FROM sqlite_master
               WHERE (type = 'table' AND name IN (
                        'experimental_contextdb_contexts',
                        'experimental_contextdb_runtime_heads',
                        'experimental_contextdb_nodes',
                        'experimental_contextdb_receipts',
                        'signal_outbox',
                        'mind_projections',
                        'context_heads',
                        'cognitive_store_control'
                      ))
                  OR (type = 'index' AND name = 'idx_experimental_contextdb_nodes_parent')
                  OR (type = 'table' AND name = 'morphz_session_io_guard'
                      AND (SELECT COUNT(*) FROM sqlite_master
                           WHERE type = 'table' AND name IN (
                             'contextdb_contexts',
                             'contextdb_runtime_heads',
                             'contextdb_nodes',
                             'contextdb_receipts'
                           )) < 4)
             ),
             EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'morphz_session_io_guard')"#,
    )
    .fetch_one(pool)
    .await?;
    let needs_work = if has_legacy_or_drift != 0 {
        true
    } else if has_guard != 0 {
        sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE((SELECT min_writer_version FROM morphz_session_io_guard WHERE singleton = 1), 0)",
        )
        .fetch_one(pool)
        .await?
            < crate::session_io::fence::VERSION
    } else {
        false
    };
    if !needs_work {
        return Ok(false);
    }

    let mut tx = begin_immediate_sqlite_transaction(pool).await?;
    let rename_flags = validate_sqlite_batch2_preconditions_in_tx(&mut tx).await?;
    // Do not allow any rename/drop path to run without the matching writer fence.
    require_sqlite_batch2_fence_writer(session_io)?;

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

    let mut dropped = Vec::new();
    for table in RETIRED_TABLES {
        if sqlite_table_exists(&mut *tx, table).await? {
            sqlx::query(&format!("DROP TABLE {table}"))
                .execute(&mut *tx)
                .await?;
            dropped.push(table);
        }
    }

    let has_guard = sqlite_table_exists(&mut *tx, "morphz_session_io_guard").await?;
    let needs_fence_v1_upgrade = if has_guard {
        sqlx::query_scalar::<_, i64>(
            "SELECT min_writer_version FROM morphz_session_io_guard WHERE singleton = 1",
        )
        .fetch_one(&mut *tx)
        .await?
            < crate::session_io::fence::VERSION
    } else {
        false
    };

    let upgraded_pre_batch2 = !renamed.is_empty() || !dropped.is_empty();
    let mut created = Vec::new();
    if has_guard || upgraded_pre_batch2 {
        let contextdb_tables = [
            "contextdb_contexts",
            "contextdb_runtime_heads",
            "contextdb_nodes",
            "contextdb_receipts",
        ];
        for table in contextdb_tables {
            if !sqlite_table_exists(&mut *tx, table).await? {
                created.push(table);
            }
        }
        if !created.is_empty() {
            crate::context_db_runtime::ensure_schema_in_transaction(&mut tx).await?;
        }
    }

    let changed = !renamed.is_empty() || !dropped.is_empty() || !created.is_empty();
    if has_guard && (changed || needs_fence_v1_upgrade) {
        crate::session_io::fence::reconcile_sqlite_migration(
            &mut tx, session_io, &renamed, &dropped, &created,
        )
        .await?;
    } else if !has_guard && (changed || has_old_nodes_index) {
        crate::session_io::fence::ensure_sqlite_v2_in_transaction(&mut tx).await?;
    }
    if upgraded_pre_batch2 && sqlite_table_exists(&mut *tx, "schema_migrations").await? {
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(BATCH2_CONTEXTDB_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    if changed || needs_fence_v1_upgrade {
        reset_startup_sqlite_statement_metadata(pool).await?;
    }
    Ok(upgraded_pre_batch2)
}
