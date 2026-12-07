use super::*;

pub(in crate::memory::postgres) async fn ensure_schema_migrations_pool(
    pool: &PgPool,
) -> Result<(), StoreError> {
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
        )"#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

pub(in crate::memory::postgres) async fn run_versioned_migration_pool<F>(
    pool: &PgPool,
    version: &str,
    migration: F,
) -> Result<(), StoreError>
where
    F: Future<Output = Result<(), StoreError>>,
{
    if sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = $1")
        .bind(version)
        .fetch_one(pool)
        .await?
        > 0
    {
        return Ok(());
    }
    migration.await?;
    sqlx::query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT(version) DO NOTHING",
    )
    .bind(version)
    .bind(now_text())
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn postgres_table_exists<'e, E>(
    executor: E,
    schema: &str,
    table: &str,
) -> Result<bool, StoreError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p'))",
    )
    .bind(schema)
    .bind(table)
    .fetch_one(executor)
    .await?)
}

pub(crate) fn quote_pg_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub(crate) async fn postgres_index_exists<'e, E>(
    executor: E,
    schema: &str,
    index: &str,
) -> Result<bool, StoreError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND indexname = $2)",
    )
    .bind(schema)
    .bind(index)
    .fetch_one(executor)
    .await?)
}

pub(crate) fn postgres_batch2_equivalence_page_sql(
    qschema: &str,
    left_table: &str,
    left_hash_col: &str,
    heads_table: &str,
    include_head_event_id: bool,
    continuation: bool,
) -> String {
    let qleft = format!("{qschema}.{}", quote_pg_ident(left_table));
    let qheads = format!("{qschema}.{}", quote_pg_ident(heads_table));
    let head_event_select = if include_head_event_id {
        "m.head_event_id"
    } else {
        "NULL::text AS head_event_id"
    };
    let (cursor_clause, limit_param) = if continuation {
        ("WHERE m.context_id > $1 ", "$2")
    } else {
        ("", "$1")
    };
    format!(
        "WITH page AS MATERIALIZED ( \
           SELECT m.context_id, m.revision::BIGINT, m.{left_hash_col}, {head_event_select} \
           FROM {qleft} m {cursor_clause} ORDER BY m.context_id LIMIT {limit_param} \
         ) SELECT m.context_id, m.revision, m.{left_hash_col}, m.head_event_id, \
                  h.revision::BIGINT, h.state_hash, h.head_event_id \
           FROM page m LEFT JOIN LATERAL ( \
             SELECT h.revision, h.state_hash, h.head_event_id FROM {qheads} h \
             WHERE h.context_id = m.context_id LIMIT 1 \
           ) h ON TRUE ORDER BY m.context_id"
    )
}

pub(in crate::memory::postgres) async fn verify_postgres_contextdb_ast_for_batch2(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    schema: &str,
    prefix: &str,
    table_label: &str,
    context_id: &str,
    head: crate::memory::batch2_ast_audit::RuntimeHead<'_>,
) -> Result<crate::context_ast::ContextAstHead, StoreError> {
    let (head_revision, head_state_hash, head_event_id) = head;
    let head_rev_u64 = u64::try_from(head_revision).map_err(|_| {
        format!(
            "PostgreSQL ContextDB runtime head '{context_id}' has negative revision {head_revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
    })?;
    let Some(cdb) =
        crate::memory::batch2_ast_audit::postgres(tx, schema, prefix, context_id).await?
    else {
        return Err(format!(
            "PostgreSQL ContextDB AST missing for {table_label} context '{context_id}'; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
        .into());
    };
    if cdb.revision != head_rev_u64
        || cdb.state_hash != head_state_hash
        || cdb.head_event_id.as_deref() != head_event_id
    {
        return Err(format!(
            "PostgreSQL ContextDB AST for {table_label} context '{context_id}' diverges from runtime_heads; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
        )
        .into());
    }
    Ok(cdb)
}

pub(crate) async fn validate_postgres_batch2_legacy_equivalence(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    schema: &str,
    contextdb_prefix: Option<&str>,
    has_mind_projections: bool,
    has_context_heads: bool,
) -> Result<(), StoreError> {
    const LEGACY_EQUIVALENCE_BATCH: i64 = 128;

    let qschema = quote_pg_ident(schema);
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

    if !has_mind_projections && !has_context_heads {
        return Ok(());
    }

    if let Some((_, contexts, nodes, heads)) = heads_table {
        if !postgres_table_exists(&mut **tx, schema, contexts).await?
            || !postgres_table_exists(&mut **tx, schema, nodes).await?
            || !postgres_table_exists(&mut **tx, schema, heads).await?
        {
            return Err(format!(
                "PostgreSQL ContextDB table set '{contexts}' / '{nodes}' / '{heads}' is incomplete; preserve legacy tables and repair offline via morphz-migrate-legacy-contextdb"
            )
            .into());
        }
        let qcontexts = format!("{qschema}.{}", quote_pg_ident(contexts));
        let qheads = format!("{qschema}.{}", quote_pg_ident(heads));
        let parity_mismatch: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS( \
                 SELECT 1 FROM {qcontexts} c LEFT JOIN {qheads} h ON h.context_id = c.context_id WHERE h.context_id IS NULL \
                 UNION ALL \
                 SELECT 1 FROM {qheads} h LEFT JOIN {qcontexts} c ON c.context_id = h.context_id WHERE c.context_id IS NULL \
             )"
        ))
        .fetch_one(&mut **tx)
        .await?;
        if parity_mismatch {
            return Err(
                "PostgreSQL ContextDB contexts and runtime_heads are out of sync; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    .into(),
            );
        }
    }

    if has_mind_projections {
        let qmp = format!("{qschema}.\"mind_projections\"");
        match heads_table {
            None => {
                let count = sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {qmp}"))
                    .fetch_one(&mut **tx)
                    .await?;
                if count > 0 {
                    return Err(format!(
                        "PostgreSQL contains {count} unmigrated or divergent mind_projections context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
            }
            Some((prefix, _, _, heads)) => {
                let qheads = format!("{qschema}.{}", quote_pg_ident(heads));
                let unmigrated = sqlx::query_scalar::<_, i64>(&format!(
                    "SELECT COUNT(*) FROM {qmp} m \
                     LEFT JOIN {qheads} h ON h.context_id = m.context_id \
                     WHERE h.context_id IS NULL OR m.revision > h.revision"
                ))
                .fetch_one(&mut **tx)
                .await?;
                if unmigrated > 0 {
                    return Err(format!(
                        "PostgreSQL contains {unmigrated} unmigrated or divergent mind_projections context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
                let first_sql = postgres_batch2_equivalence_page_sql(
                    &qschema,
                    "mind_projections",
                    "state_hash",
                    heads,
                    false,
                    false,
                );
                let next_sql = postgres_batch2_equivalence_page_sql(
                    &qschema,
                    "mind_projections",
                    "state_hash",
                    heads,
                    false,
                    true,
                );
                let point_state_sql = crate::memory::batch2_ast_audit::legacy_state_sql(
                    &qmp,
                    "octet_length(state_json::text)",
                    "state_json::text",
                );
                let mut last_context_id: Option<String> = None;
                loop {
                    let candidates: Vec<crate::memory::batch2_ast_audit::EquivalenceRow> =
                        if let Some(after) = last_context_id.as_deref() {
                            sqlx::query_as(&next_sql)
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
                                "PostgreSQL mind_projections context '{context_id}' has negative revision {revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                            )
                        })?;
                        let cdb = verify_postgres_contextdb_ast_for_batch2(
                            tx,
                            schema,
                            prefix,
                            "mind_projections",
                            &context_id,
                            (head_revision, &head_state_hash, head_event_id.as_deref()),
                        )
                        .await?;
                        if rev_u64 > cdb.revision {
                            return Err(format!(
                                "PostgreSQL mind_projections context '{context_id}' revision {rev_u64} exceeds ContextDB AST revision {}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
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
                                        "PostgreSQL mind_projections context '{context_id}' has corrupt state JSON relative to ContextDB: {error}"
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
                                    "PostgreSQL mind_projections context '{context_id}' state diverges from ContextDB AST; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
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

    if has_context_heads {
        let qch = format!("{qschema}.\"context_heads\"");
        match heads_table {
            None => {
                let count = sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {qch}"))
                    .fetch_one(&mut **tx)
                    .await?;
                if count > 0 {
                    return Err(format!(
                        "PostgreSQL contains {count} unmigrated or divergent context_heads context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
            }
            Some((prefix, _, _, heads)) => {
                let qheads = format!("{qschema}.{}", quote_pg_ident(heads));
                let unmigrated = sqlx::query_scalar::<_, i64>(&format!(
                    "SELECT COUNT(*) FROM {qch} m \
                     LEFT JOIN {qheads} h ON h.context_id = m.context_id \
                     WHERE h.context_id IS NULL OR m.revision > h.revision \
                        OR (m.revision = h.revision AND m.head_event_id IS DISTINCT FROM h.head_event_id)"
                ))
                .fetch_one(&mut **tx)
                .await?;
                if unmigrated > 0 {
                    return Err(format!(
                        "PostgreSQL contains {unmigrated} unmigrated or divergent context_heads context(s) relative to ContextDB; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                    )
                    .into());
                }
                let first_sql = postgres_batch2_equivalence_page_sql(
                    &qschema,
                    "context_heads",
                    "projection_hash",
                    heads,
                    true,
                    false,
                );
                let next_sql = postgres_batch2_equivalence_page_sql(
                    &qschema,
                    "context_heads",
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
                                "PostgreSQL context_heads context '{context_id}' has negative revision {revision}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                            )
                        })?;
                        let cdb = verify_postgres_contextdb_ast_for_batch2(
                            tx,
                            schema,
                            prefix,
                            "context_heads",
                            &context_id,
                            (head_revision, &head_state_hash, head_event_id.as_deref()),
                        )
                        .await?;
                        if rev_u64 > cdb.revision {
                            return Err(format!(
                                "PostgreSQL context_heads context '{context_id}' revision {rev_u64} exceeds ContextDB AST revision {}; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
                                cdb.revision
                            )
                            .into());
                        }
                        if rev_u64 == cdb.revision
                            && (cdb.head_event_id != legacy_head_event_id
                                || (legacy_hash != cdb.state_hash
                                    && !verify_postgres_batch2_historical_head(
                                        tx,
                                        has_mind_projections
                                            .then_some(format!("{qschema}.\"mind_projections\""))
                                            .as_deref(),
                                        &context_id,
                                        rev_u64,
                                        &legacy_hash,
                                        &cdb.state_hash,
                                    )
                                    .await?))
                        {
                            return Err(format!(
                                "PostgreSQL context_heads context '{context_id}' diverges from ContextDB hash '{}'; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz",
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

pub(in crate::memory::postgres) async fn verify_postgres_batch2_historical_head(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    legacy_table: Option<&str>,
    context_id: &str,
    revision: u64,
    legacy_hash: &str,
    native_hash: &str,
) -> Result<bool, StoreError> {
    let Some(table) = legacy_table else {
        return Ok(false);
    };
    let point = crate::memory::batch2_ast_audit::legacy_state_sql(
        table,
        "octet_length(state_json::text)",
        "state_json::text",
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

pub(in crate::memory::postgres) async fn validate_postgres_batch2_preconditions_in_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    schema: &str,
) -> Result<Vec<(&'static str, &'static str, bool)>, StoreError> {
    const CONTEXTDB_RENAMES: [(&str, &str); 4] = [
        ("experimental_contextdb_contexts", "contextdb_contexts"),
        (
            "experimental_contextdb_runtime_heads",
            "contextdb_runtime_heads",
        ),
        ("experimental_contextdb_nodes", "contextdb_nodes"),
        ("experimental_contextdb_receipts", "contextdb_receipts"),
    ];

    let qschema = quote_pg_ident(schema);
    let mut rename_flags = Vec::with_capacity(CONTEXTDB_RENAMES.len());
    let mut any_old = false;
    let mut any_new = false;
    for (old, new) in CONTEXTDB_RENAMES {
        let has_old = postgres_table_exists(&mut **tx, schema, old).await?;
        let has_new = postgres_table_exists(&mut **tx, schema, new).await?;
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

    if postgres_table_exists(&mut **tx, schema, "cognitive_store_control").await? {
        let active_store = sqlx::query_scalar::<_, String>(&format!(
            "SELECT active_store FROM {qschema}.\"cognitive_store_control\" WHERE singleton = 1"
        ))
        .fetch_optional(&mut **tx)
        .await?;
        match active_store.as_deref() {
            None | Some("context_db") => {}
            Some("legacy") => {
                return Err(
                    "PostgreSQL cognitive_store_control selects retired 'legacy' store; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                        .into(),
                );
            }
            Some(other) => {
                return Err(format!(
                    "PostgreSQL cognitive_store_control selects unsupported store '{other}'; migrate offline via morphz-migrate-legacy-contextdb before starting Morphz"
                )
                .into());
            }
        }
    }

    let contextdb_prefix =
        if postgres_table_exists(&mut **tx, schema, "contextdb_runtime_heads").await? {
            Some("contextdb_")
        } else if postgres_table_exists(&mut **tx, schema, "experimental_contextdb_runtime_heads")
            .await?
        {
            Some("experimental_contextdb_")
        } else {
            None
        };
    let has_mind_projections = postgres_table_exists(&mut **tx, schema, "mind_projections").await?;
    let has_context_heads = postgres_table_exists(&mut **tx, schema, "context_heads").await?;
    validate_postgres_batch2_legacy_equivalence(
        tx,
        schema,
        contextdb_prefix,
        has_mind_projections,
        has_context_heads,
    )
    .await?;

    if postgres_table_exists(&mut **tx, schema, "signal_outbox").await? {
        let has_unresolved: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(SELECT 1 FROM {qschema}.\"signal_outbox\" WHERE status IS NULL OR status NOT IN ('materialized', 'discarded'))"
        ))
        .fetch_one(&mut **tx)
        .await?;
        if has_unresolved {
            return Err(
                "PostgreSQL signal_outbox still contains pending or unresolved rows; materialize or repair legacy signals before upgrading"
                    .into(),
            );
        }
    }

    Ok(rename_flags)
}

pub(in crate::memory::postgres) async fn preflight_validate_postgres_batch2(
    pool: &PgPool,
    schema: &str,
    session_io: bool,
) -> Result<(), StoreError> {
    let has_any_batch2_table: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(
               SELECT 1
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1
                 AND ((c.relkind IN ('r', 'p') AND c.relname IN (
                     'experimental_contextdb_contexts',
                     'experimental_contextdb_runtime_heads',
                     'experimental_contextdb_nodes',
                     'experimental_contextdb_receipts',
                     'signal_outbox',
                     'mind_projections',
                     'context_heads',
                     'cognitive_store_control'
                 )) OR (c.relkind IN ('i', 'I') AND c.relname = 'idx_experimental_contextdb_nodes_parent'))
           )"#,
    )
    .bind(schema)
    .fetch_one(pool)
    .await?;
    if !has_any_batch2_table {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    // Only the irreversible transaction holds exclusive table locks. Keep
    // this earlier diagnostic on one snapshot even if an older writer is live.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    let res = validate_postgres_batch2_preconditions_in_tx(&mut tx, schema).await;
    tx.rollback().await?;
    res?;
    require_postgres_batch2_fence_writer(session_io)
}

pub(in crate::memory::postgres) fn require_postgres_batch2_fence_writer(
    session_io: bool,
) -> Result<(), StoreError> {
    if !session_io {
        return Err("PostgreSQL Batch 2 storage upgrade requires a Session IO fence-aware Runtime writer; no legacy tables were changed".into());
    }
    Ok(())
}

pub(in crate::memory::postgres) async fn migrate_postgres_retire_legacy_and_rename_contextdb(
    pool: &PgPool,
    session_io: bool,
) -> Result<bool, StoreError> {
    const RETIRED_TABLES: [&str; 4] = [
        "signal_outbox",
        "mind_projections",
        "context_heads",
        "cognitive_store_control",
    ];

    let (has_legacy_or_drift, has_guard): (bool, bool) = sqlx::query_as(
        r#"SELECT
             EXISTS(
               SELECT 1
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema()
                 AND (
                   (c.relkind IN ('r', 'p') AND c.relname IN (
                     'experimental_contextdb_contexts',
                     'experimental_contextdb_runtime_heads',
                     'experimental_contextdb_nodes',
                     'experimental_contextdb_receipts',
                     'signal_outbox',
                     'mind_projections',
                     'context_heads',
                     'cognitive_store_control'
                   ))
                   OR (c.relkind IN ('i', 'I') AND c.relname = 'idx_experimental_contextdb_nodes_parent')
                   OR (c.relkind = 'r' AND c.relname = 'morphz_session_io_guard'
                       AND (SELECT COUNT(*)
                            FROM pg_catalog.pg_class c2
                            JOIN pg_catalog.pg_namespace n2 ON n2.oid = c2.relnamespace
                            WHERE n2.nspname = current_schema()
                              AND c2.relkind IN ('r', 'p')
                              AND c2.relname IN (
                                'contextdb_contexts',
                                'contextdb_runtime_heads',
                                'contextdb_nodes',
                                'contextdb_receipts'
                              )) < 4)
                 )
             ),
             EXISTS(
               SELECT 1
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema()
                 AND c.relkind = 'r'
                 AND c.relname = 'morphz_session_io_guard'
             )"#,
    )
    .fetch_one(pool)
    .await?;
    let needs_work = if has_legacy_or_drift {
        true
    } else if has_guard {
        let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
            .fetch_one(pool)
            .await?;
        let qschema = quote_pg_ident(&schema);
        sqlx::query_scalar::<_, i64>(&format!(
            "SELECT COALESCE((SELECT min_writer_version FROM {qschema}.\"morphz_session_io_guard\" WHERE singleton = 1), 0)"
        ))
        .fetch_one(pool)
        .await?
            < crate::session_io::fence::VERSION
    } else {
        false
    };
    if !needs_work {
        return Ok(false);
    }

    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL lock_timeout='5s'")
        .execute(&mut *tx)
        .await?;
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut *tx)
        .await?;
    let qschema = quote_pg_ident(&schema);
    require_postgres_batch2_fence_writer(session_io)?;
    lock_postgres_batch2_tables(&mut tx, &schema).await?;
    let rename_flags = validate_postgres_batch2_preconditions_in_tx(&mut tx, &schema).await?;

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

    let mut dropped = Vec::new();
    for table in RETIRED_TABLES {
        if postgres_table_exists(&mut *tx, &schema, table).await? {
            sqlx::query(&format!("DROP TABLE {qschema}.{}", quote_pg_ident(table)))
                .execute(&mut *tx)
                .await?;
            dropped.push(table);
        }
    }

    let tx_has_guard = postgres_table_exists(&mut *tx, &schema, "morphz_session_io_guard").await?;
    let needs_fence_v1_upgrade = if tx_has_guard {
        sqlx::query_scalar::<_, i64>(&format!(
            "SELECT min_writer_version FROM {qschema}.\"morphz_session_io_guard\" WHERE singleton = 1"
        ))
        .fetch_one(&mut *tx)
        .await?
            < crate::session_io::fence::VERSION
    } else {
        false
    };

    let upgraded_pre_batch2 = !renamed.is_empty() || !dropped.is_empty();
    let mut created = Vec::new();
    if tx_has_guard || upgraded_pre_batch2 {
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
            crate::context_db_postgres_runtime::PostgresContextDbRuntimeAdapter::initialize_in_transaction(&mut tx)
                .await?;
        }
    }

    let changed = !renamed.is_empty() || !dropped.is_empty() || !created.is_empty();
    if tx_has_guard && (changed || needs_fence_v1_upgrade) {
        crate::session_io::fence::reconcile_postgres_migration(
            &mut tx, session_io, &renamed, &dropped, &created,
        )
        .await?;
    } else if !tx_has_guard && (changed || has_old_nodes_index) {
        crate::session_io::fence::ensure_postgres_v2_in_transaction(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(upgraded_pre_batch2)
}

pub(crate) async fn lock_postgres_batch2_tables(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    schema: &str,
) -> Result<(), StoreError> {
    // The schema advisory lock serializes migration clients, not an older
    // Runtime's ordinary writes. Hold physical locks from validation to DDL.
    let mut tables = Vec::new();
    for table in [
        "cognitive_store_control",
        "context_heads",
        "contextdb_contexts",
        "contextdb_nodes",
        "contextdb_receipts",
        "contextdb_runtime_heads",
        "experimental_contextdb_contexts",
        "experimental_contextdb_nodes",
        "experimental_contextdb_receipts",
        "experimental_contextdb_runtime_heads",
        "mind_projections",
        "signal_outbox",
    ] {
        if postgres_table_exists(&mut **tx, schema, table).await? {
            tables.push(format!(
                "{}.{}",
                quote_pg_ident(schema),
                quote_pg_ident(table)
            ));
        }
    }
    if !tables.is_empty() {
        sqlx::query(&format!(
            "LOCK TABLE {} IN ACCESS EXCLUSIVE MODE",
            tables.join(", ")
        ))
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(in crate::memory::postgres) async fn migrate_supported_capabilities_pool(
    pool: &PgPool,
) -> Result<(), StoreError> {
    // Phase 4 introduces only tables whose complete atomic semantics are
    // implemented cleanly; scheduler and identity tables are installed by
    // their own canonical migrations in `connect_for_runtime`.
    for statement in [
        r#"CREATE TABLE IF NOT EXISTS agents (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active'
                CONSTRAINT agents_status_domain
                CHECK(status IN ('active', 'archived')),
            root_context_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"#,
        r#"CREATE TABLE IF NOT EXISTS cognitive_contexts (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL REFERENCES agents(id),
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active'
                CONSTRAINT cognitive_contexts_status_domain
                CHECK(status IN ('active', 'archived')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            seed_context_id TEXT,
            seed_context_version BIGINT,
            seed_snapshot_hash TEXT,
            seed_projection TEXT,
            requested_hard_token_limit BIGINT,
            token_budget_revision BIGINT NOT NULL DEFAULT 0
                CONSTRAINT cognitive_contexts_token_budget_revision_nonnegative
                CHECK(token_budget_revision >= 0)
        )"#,
        r#"CREATE TABLE IF NOT EXISTS context_capability_bindings (
            context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            capability_id TEXT NOT NULL,
            enabled BOOLEAN NOT NULL,
            revision BIGINT NOT NULL CHECK(revision >= 1),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(context_id, capability_id)
        )"#,
        r#"CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL REFERENCES agents(id),
            context_id TEXT NOT NULL REFERENCES cognitive_contexts(id),
            parent_session_id TEXT,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active'
                CONSTRAINT sessions_status_domain
                CHECK(status IN ('active', 'archived')),
            model_alias TEXT,
            reasoning_effort TEXT,
            permission_mode TEXT
                CONSTRAINT sessions_permission_mode_domain
                CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
            sandbox_mode TEXT
                CONSTRAINT sessions_sandbox_mode_domain
                CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
            default_target_id TEXT,
            context_sharing TEXT NOT NULL DEFAULT 'shared'
                CONSTRAINT sessions_context_sharing_domain
                CHECK(context_sharing IN ('shared', 'isolated')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_activity_at TEXT NOT NULL,
            attention_state TEXT NOT NULL DEFAULT 'active'
                CONSTRAINT sessions_attention_state_domain
                CHECK(attention_state IN ('active', 'retired')),
            attention_revision BIGINT NOT NULL DEFAULT 0
                CONSTRAINT sessions_attention_revision_nonnegative
                CHECK(attention_revision >= 0),
            attention_reason TEXT,
            attention_changed_at TEXT,
            attention_event_id TEXT,
            mount_kind TEXT NOT NULL
                CONSTRAINT sessions_mount_kind_domain CHECK(mount_kind IN (
                'existing_context', 'new_blank_context',
                'new_context_from_mind', 'delegation_projection'
                ))
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_sessions_context_activity
           ON sessions(context_id, last_activity_at DESC, id)"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_alias TEXT"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode TEXT"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sandbox_mode TEXT"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS default_target_id TEXT"#,
        r#"ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_sharing TEXT NOT NULL DEFAULT 'shared'"#,
        r#"CREATE TABLE IF NOT EXISTS events (
            sequence BIGSERIAL PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            timestamp TEXT NOT NULL,
            actor TEXT NOT NULL,
            type TEXT NOT NULL,
            topic TEXT NOT NULL,
            context_id TEXT,
            session_id TEXT,
            thread_id TEXT,
            activation_id TEXT,
            root_turn_id TEXT,
            objective_id TEXT,
            payload JSONB NOT NULL
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_sequence
           ON events(context_id, sequence)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_session_sequence
           ON events(session_id, sequence)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_session_topic_sequence
           ON events(session_id, topic, sequence DESC)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_topic_sequence
           ON events(topic, sequence)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_topic_time
           ON events(context_id, topic, timestamp, sequence)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_context_session_topic_thread_time
           ON events(context_id, session_id, topic, thread_id, timestamp, sequence)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_events_activation_topic_sequence
           ON events(activation_id, topic, sequence)"#,
        r#"CREATE TABLE IF NOT EXISTS session_projections (
            event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
            context_id TEXT NOT NULL,
            session_id TEXT,
            event_sequence BIGINT NOT NULL
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_session_projections_context_session
           ON session_projections(context_id, session_id, event_id)"#,
        r#"CREATE TABLE IF NOT EXISTS mind_snapshots (
            id TEXT PRIMARY KEY,
            context_id TEXT NOT NULL REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            revision BIGINT NOT NULL,
            state_json JSONB NOT NULL,
            state_hash TEXT NOT NULL,
            head_event_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(context_id, revision)
        )"#,
        r#"CREATE TABLE IF NOT EXISTS runtime_timers (
            id TEXT PRIMARY KEY,
            generation BIGINT NOT NULL,
            kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            due_at TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json JSONB NOT NULL,
            claimed_by TEXT,
            claim_expires_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            fired_at TEXT
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_runtime_timers_due
           ON runtime_timers(status, due_at, claim_expires_at, id)"#,
        r#"CREATE TABLE IF NOT EXISTS objectives (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL REFERENCES agents(id),
            context_id TEXT NOT NULL REFERENCES cognitive_contexts(id),
            coordinator_session_id TEXT NOT NULL REFERENCES sessions(id),
            delivery_session_id TEXT NOT NULL REFERENCES sessions(id),
            parent_objective_id TEXT REFERENCES objectives(id),
            source_event_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            stated_objective TEXT NOT NULL,
            revision BIGINT NOT NULL,
            generation BIGINT NOT NULL DEFAULT 1 CHECK(generation >= 1),
            status TEXT NOT NULL,
            status_reason TEXT,
            wait_condition_json JSONB,
            completion_intent_json JSONB,
            active_evaluation_id TEXT,
            evaluation_lease_expires_at TEXT,
            continuation_sequence BIGINT NOT NULL DEFAULT 0,
            token_budget BIGINT,
            tokens_used BIGINT NOT NULL DEFAULT 0,
            time_used_seconds BIGINT NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_context_status_updated
           ON objectives(context_id, status, updated_at DESC)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_coordinator_status
           ON objectives(coordinator_session_id, status)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_delivery_status
           ON objectives(delivery_session_id, status)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_recovery
           ON objectives(status, evaluation_lease_expires_at, updated_at)"#,
        r#"CREATE INDEX IF NOT EXISTS idx_pg_objectives_recoverable_created
           ON objectives(created_at, id)
           WHERE status IN ('active', 'paused', 'blocked')
              OR active_evaluation_id IS NOT NULL"#,
        r#"ALTER TABLE objectives
           ADD COLUMN IF NOT EXISTS initiating_principal_id TEXT"#,
        r#"ALTER TABLE objectives
           ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1"#,
        r#"ALTER TABLE objectives
           ADD COLUMN IF NOT EXISTS completion_intent_json JSONB"#,
    ] {
        sqlx::query(statement).execute(pool).await?;
    }
    Ok(())
}
