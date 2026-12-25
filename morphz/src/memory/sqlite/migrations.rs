use super::*;

pub(super) async fn migrate_thread_evaluation_policy_control(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // The absence check and additive DDL share the same writer reservation.
    // Otherwise two processes reopening an old database can both observe the
    // missing column and the second ALTER fails with a duplicate-column error.
    let mut migration = begin_immediate_sqlite_transaction(pool).await?;
    let columns = sqlx::query("PRAGMA table_info(threads)")
        .fetch_all(&mut *migration)
        .await?;
    if !columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "evaluation_policy_revision")
    {
        sqlx::query("ALTER TABLE threads ADD COLUMN evaluation_policy_revision INTEGER CHECK(evaluation_policy_revision IS NULL OR (evaluation_policy_revision >= 1 AND evaluation_policy_revision <= revision))")
            .execute(&mut *migration).await?;
    }
    migration.commit().await?;
    reset_startup_sqlite_statement_metadata(pool).await?;
    Ok(())
}

pub(super) async fn reset_startup_sqlite_statement_metadata(
    pool: &SqlitePool,
) -> Result<(), sqlx::Error> {
    // Only initialization owns this pool; it has not been published to Runtime
    // callers. SQLx caches SELECT * column descriptions, while SQLite can
    // reprepare that VM after additive DDL without updating SQLx's description.
    // Hold every existing connection so clearing cannot repeatedly visit only
    // the same idle connection. Keep the connections and normal runtime cache.
    let mut connections = Vec::with_capacity(pool.size() as usize);
    for _ in 0..pool.size() {
        connections.push(pool.acquire().await?);
    }
    for connection in &mut connections {
        // A connection can also retain SQLite's old schema until a VM steps.
        // Step a fixed-shape query first: sqlite3_step may reprepare safely
        // without changing this single integer column. Then discard SQLx's
        // old column descriptions before any wildcard domain query runs.
        sqlx::query_scalar::<_, i64>("SELECT 1 FROM sqlite_schema LIMIT 1")
            .persistent(false)
            .fetch_optional(&mut **connection)
            .await?;
        connection.clear_cached_statements().await?;
    }
    Ok(())
}

pub(super) const ATTENTION_PROJECTION_BACKFILL_MIGRATION: &str =
    "20260723_01_attention_acknowledgement_projection";
pub(super) const LEGACY_OBJECTIVE_THREAD_KIND_MIGRATION: &str =
    "20260815_04_legacy_objective_thread_kind";
pub(super) const THREAD_SIGNAL_GENERATION_BACKFILL_MIGRATION: &str =
    "20260815_05_thread_signal_generation_backfill";
pub(super) const THREAD_OUTCOME_ID_BACKFILL_MIGRATION: &str =
    "20260815_08_thread_outcome_id_backfill";
pub(super) const SCHEDULE_DEPENDENCY_BACKFILL_MIGRATION: &str =
    "20260815_06_schedule_dependency_backfill";
pub(super) const LEGACY_ACTIVATION_WAIT_STATUS_MIGRATION: &str =
    "20260815_07_legacy_activation_wait_status";
pub(super) const DIRECTORY_FOREIGN_KEYS_MIGRATION: &str = "20260816_04_directory_foreign_keys";
pub(super) const BOUNDED_READ_MODEL_MIGRATION: &str = "20260816_05_bounded_read_model";
pub(super) const RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION: &str =
    "20260815_01_recall_whole_document_index";
pub(super) const RECALL_WHOLE_DOCUMENT_EVENT_BACKFILL_MIGRATION: &str =
    "20260815_02_recall_whole_document_event_backfill";
pub(super) const TOOL_CALL_HISTORY_MIGRATION: &str = "20260820_01_tool_call_history";
pub(super) const PRINCIPAL_CONTEXT_ENCOUNTERS_MIGRATION: &str =
    "20260820_02_principal_context_encounters";

pub(super) async fn sqlite_migration_applied(
    pool: &SqlitePool,
    version: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    Ok(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
            .bind(version)
            .fetch_one(pool)
            .await?
            > 0,
    )
}

pub(super) async fn mark_sqlite_migration(
    pool: &SqlitePool,
    version: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(version)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) async fn migrate_bounded_read_model(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if !sqlite_migration_applied(pool, BOUNDED_READ_MODEL_MIGRATION).await? {
        sqlx::query(
            r#"UPDATE thread_activations AS activation
               SET admission_rank = COALESCE((
                 SELECT CASE
                   WHEN event.type IN ('user_message', 'session_message') THEN 0
                   WHEN activation.trigger_kind = 'chat/thread_completion_ready' THEN 1
                   WHEN event.objective_id IS NOT NULL
                     OR json_type(event.payload, '$.objective_evaluation_id') IS NOT NULL
                     OR substr(event.topic, 1, 10) = 'objective/' THEN 2
                   WHEN json_extract(event.payload, '$.runtime_maintenance') = 1
                     OR event.topic IN ('runtime/context_maintenance', 'chat/context_maintenance') THEN 4
                   ELSE 3
                 END
                 FROM events AS event
                 WHERE event.id = activation.trigger_event_id
               ), 3)"#,
        )
        .execute(pool)
        .await?;
        mark_sqlite_migration(pool, BOUNDED_READ_MODEL_MIGRATION).await?;
    }
    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_thread_activations_admission_queue
           ON thread_activations(admission_rank, created_at, id)
           WHERE status = 'queued'"#,
    )
    .execute(pool)
    .await?;
    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_attention_ack_context_sequence
           ON attention_acknowledgements(context_id, event_sequence, key)"#,
    )
    .execute(pool)
    .await?;
    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_delegations_active_updated
           ON delegations(updated_at, id)
           WHERE status IN ('queued', 'running')"#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

pub(super) async fn sqlite_has_foreign_key(
    pool: &SqlitePool,
    table: &str,
    column: &str,
    parent_table: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let rows = sqlx::query(&format!("PRAGMA foreign_key_list({table})"))
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().any(|row| {
        row.get::<String, _>("from") == column && row.get::<String, _>("table") == parent_table
    }))
}

/// SQLite can add columns in place but cannot add a foreign key to an
/// existing table. Rebuild the small directory/routing projections once so
/// both storage backends reject the same orphan routes. No row is repaired or
/// discarded implicitly: an inconsistent legacy database fails with exact
/// orphan counts and remains untouched for explicit operator repair.
pub(super) async fn migrate_directory_foreign_keys(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if sqlite_migration_applied(pool, DIRECTORY_FOREIGN_KEYS_MIGRATION).await? {
        return Ok(());
    }

    let expected = [
        ("cognitive_contexts", "agent_id", "agents"),
        ("sessions", "agent_id", "agents"),
        ("sessions", "context_id", "cognitive_contexts"),
        ("sessions", "parent_session_id", "sessions"),
        ("session_mounts", "session_id", "sessions"),
        ("session_mounts", "context_id", "cognitive_contexts"),
        ("delegations", "agent_id", "agents"),
        ("delegations", "parent_context_id", "cognitive_contexts"),
        ("delegations", "parent_session_id", "sessions"),
        ("delegations", "child_context_id", "cognitive_contexts"),
        ("delegations", "child_session_id", "sessions"),
    ];
    let mut complete = true;
    for (table, column, parent) in expected {
        complete &= sqlite_has_foreign_key(pool, table, column, parent).await?;
    }
    if complete {
        mark_sqlite_migration(pool, DIRECTORY_FOREIGN_KEYS_MIGRATION).await?;
        return Ok(());
    }

    let orphan_queries = [
        (
            "cognitive_contexts.agent_id",
            r#"SELECT COUNT(*) FROM cognitive_contexts c
               LEFT JOIN agents a ON a.id = c.agent_id
               WHERE a.id IS NULL"#,
        ),
        (
            "sessions.agent_id",
            r#"SELECT COUNT(*) FROM sessions s
               LEFT JOIN agents a ON a.id = s.agent_id
               WHERE a.id IS NULL"#,
        ),
        (
            "sessions.context_id",
            r#"SELECT COUNT(*) FROM sessions s
               LEFT JOIN cognitive_contexts c ON c.id = s.context_id
               WHERE c.id IS NULL"#,
        ),
        (
            "sessions.parent_session_id",
            r#"SELECT COUNT(*) FROM sessions s
               LEFT JOIN sessions p ON p.id = s.parent_session_id
               WHERE s.parent_session_id IS NOT NULL AND p.id IS NULL"#,
        ),
        (
            "session_mounts.context_id",
            r#"SELECT COUNT(*) FROM session_mounts m
               LEFT JOIN cognitive_contexts c ON c.id = m.context_id
               WHERE c.id IS NULL"#,
        ),
        (
            "delegations.agent_id",
            r#"SELECT COUNT(*) FROM delegations d
               LEFT JOIN agents a ON a.id = d.agent_id
               WHERE a.id IS NULL"#,
        ),
        (
            "delegations.parent_context_id",
            r#"SELECT COUNT(*) FROM delegations d
               LEFT JOIN cognitive_contexts c ON c.id = d.parent_context_id
               WHERE c.id IS NULL"#,
        ),
        (
            "delegations.parent_session_id",
            r#"SELECT COUNT(*) FROM delegations d
               LEFT JOIN sessions s ON s.id = d.parent_session_id
               WHERE s.id IS NULL"#,
        ),
        (
            "delegations.child_context_id",
            r#"SELECT COUNT(*) FROM delegations d
               LEFT JOIN cognitive_contexts c ON c.id = d.child_context_id
               WHERE c.id IS NULL"#,
        ),
        (
            "delegations.child_session_id",
            r#"SELECT COUNT(*) FROM delegations d
               LEFT JOIN sessions s ON s.id = d.child_session_id
               WHERE s.id IS NULL"#,
        ),
    ];
    let mut orphans = Vec::new();
    for (route, query) in orphan_queries {
        let count = sqlx::query_scalar::<_, i64>(query).fetch_one(pool).await?;
        if count != 0 {
            orphans.push(format!("{route}={count}"));
        }
    }
    if !orphans.is_empty() {
        return Err(format!(
            "SQLite 目录外键迁移发现孤儿路由；未修改数据库：{}",
            orphans.join(", ")
        )
        .into());
    }

    let mut connection = pool.acquire().await?;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&mut *connection)
        .await?;
    let migration = async {
        let mut tx = connection.begin().await?;
        for temporary in [
            "cognitive_contexts_directory_fk_migration",
            "sessions_directory_fk_migration",
            "session_mounts_directory_fk_migration",
            "delegations_directory_fk_migration",
        ] {
            sqlx::query(&format!("DROP TABLE IF EXISTS {temporary}"))
                .execute(&mut *tx)
                .await?;
        }

        sqlx::query(
            r#"CREATE TABLE cognitive_contexts_directory_fk_migration (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                seed_context_id TEXT,
                seed_context_version INTEGER,
                seed_snapshot_hash TEXT,
                seed_projection TEXT,
                requested_hard_token_limit INTEGER,
                token_budget_revision INTEGER NOT NULL DEFAULT 0 CHECK(token_budget_revision >= 0),
                FOREIGN KEY(agent_id) REFERENCES agents(id)
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO cognitive_contexts_directory_fk_migration
               SELECT id, agent_id, title, status, created_at, updated_at,
                      seed_context_id, seed_context_version, seed_snapshot_hash,
                      seed_projection, requested_hard_token_limit, token_budget_revision
               FROM cognitive_contexts"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE cognitive_contexts")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "ALTER TABLE cognitive_contexts_directory_fk_migration RENAME TO cognitive_contexts",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX idx_contexts_agent_updated ON cognitive_contexts(agent_id, updated_at DESC)",
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            r#"CREATE TABLE sessions_directory_fk_migration (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL,
                context_id TEXT NOT NULL,
                parent_session_id TEXT,
                title TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
                model_alias TEXT,
                reasoning_effort TEXT,
                permission_mode TEXT CHECK(permission_mode IN ('request_approval', 'auto_review', 'full_access')),
                sandbox_mode TEXT CHECK(sandbox_mode IN ('workspace-write', 'danger-full-access')),
                default_target_id TEXT,
                context_sharing TEXT NOT NULL DEFAULT 'shared'
                    CHECK(context_sharing IN ('shared', 'isolated')),
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_activity_at TEXT NOT NULL,
                FOREIGN KEY(agent_id) REFERENCES agents(id),
                FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id),
                FOREIGN KEY(parent_session_id) REFERENCES sessions(id)
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO sessions_directory_fk_migration
               SELECT id, agent_id, context_id, parent_session_id, title, status, model_alias,
                      reasoning_effort, permission_mode, sandbox_mode, default_target_id, context_sharing,
                      created_at, updated_at, last_activity_at
               FROM sessions"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE sessions")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ALTER TABLE sessions_directory_fk_migration RENAME TO sessions")
            .execute(&mut *tx)
            .await?;
        for statement in [
            "CREATE INDEX idx_sessions_agent_activity ON sessions(agent_id, last_activity_at DESC)",
            "CREATE INDEX idx_sessions_context_activity ON sessions(context_id, last_activity_at DESC, id)",
            "CREATE INDEX idx_sessions_parent ON sessions(parent_session_id)",
        ] {
            sqlx::query(statement).execute(&mut *tx).await?;
        }

        sqlx::query(
            r#"CREATE TABLE session_mounts_directory_fk_migration (
                session_id TEXT NOT NULL,
                generation INTEGER NOT NULL,
                context_id TEXT NOT NULL,
                mount_kind TEXT NOT NULL,
                mounted_at TEXT NOT NULL,
                unmounted_at TEXT,
                attention_state TEXT NOT NULL DEFAULT 'active'
                    CHECK(attention_state IN ('active', 'retired')),
                attention_revision INTEGER NOT NULL DEFAULT 0 CHECK(attention_revision >= 0),
                attention_reason TEXT,
                attention_changed_at TEXT,
                attention_event_id TEXT,
                PRIMARY KEY(session_id, generation),
                FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
                FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id)
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO session_mounts_directory_fk_migration
               SELECT session_id, generation, context_id, mount_kind, mounted_at,
                      unmounted_at, attention_state, attention_revision,
                      attention_reason, attention_changed_at, attention_event_id
               FROM session_mounts"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE session_mounts")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "ALTER TABLE session_mounts_directory_fk_migration RENAME TO session_mounts",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX idx_session_mounts_context ON session_mounts(context_id, unmounted_at)",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"CREATE UNIQUE INDEX idx_session_mounts_one_active
               ON session_mounts(session_id) WHERE unmounted_at IS NULL"#,
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            r#"CREATE TABLE delegations_directory_fk_migration (
                id TEXT PRIMARY KEY,
                agent_id TEXT NOT NULL,
                parent_context_id TEXT NOT NULL,
                parent_session_id TEXT NOT NULL,
                child_context_id TEXT NOT NULL,
                child_session_id TEXT NOT NULL,
                initiating_principal_id TEXT,
                task TEXT NOT NULL,
                success_when TEXT,
                context_scope TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN (
                    'queued', 'running', 'completed', 'failed', 'cancelled'
                )),
                result_event_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(agent_id) REFERENCES agents(id),
                FOREIGN KEY(parent_context_id) REFERENCES cognitive_contexts(id),
                FOREIGN KEY(parent_session_id) REFERENCES sessions(id),
                FOREIGN KEY(child_context_id) REFERENCES cognitive_contexts(id),
                FOREIGN KEY(child_session_id) REFERENCES sessions(id)
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO delegations_directory_fk_migration
               SELECT id, agent_id, parent_context_id, parent_session_id,
                      child_context_id, child_session_id, initiating_principal_id,
                      task, success_when, context_scope, status, result_event_id,
                      created_at, updated_at
               FROM delegations"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE delegations")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ALTER TABLE delegations_directory_fk_migration RENAME TO delegations")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE INDEX idx_delegations_parent ON delegations(parent_session_id, updated_at DESC)",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("CREATE UNIQUE INDEX idx_delegations_child ON delegations(child_session_id)")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE INDEX idx_delegations_status_updated ON delegations(status, updated_at DESC, id)",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX idx_delegations_active_updated ON delegations(updated_at, id) WHERE status IN ('queued', 'running')",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX idx_delegations_parent_context_updated ON delegations(parent_context_id, updated_at DESC, id)",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX idx_delegations_child_context_updated ON delegations(child_context_id, updated_at DESC, id)",
        )
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    }
    .await;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&mut *connection)
        .await?;
    migration?;

    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await?;
    if !violations.is_empty() {
        return Err(format!("SQLite 目录外键迁移后发现 {} 条外键违规", violations.len()).into());
    }
    mark_sqlite_migration(pool, DIRECTORY_FOREIGN_KEYS_MIGRATION).await?;
    Ok(())
}

pub(super) async fn migrate_schedule_dependency_index(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if sqlite_migration_applied(pool, SCHEDULE_DEPENDENCY_BACKFILL_MIGRATION).await? {
        return Ok(());
    }
    let mut after_id: Option<String> = None;
    loop {
        let rows = if let Some(after) = after_id.as_deref() {
            sqlx::query(
                r#"SELECT id, dependency_thread_ids_json FROM schedules
                   WHERE id > ?
                   ORDER BY id ASC
                   LIMIT 500"#,
            )
            .bind(after)
            .fetch_all(pool)
            .await?
        } else {
            sqlx::query(
                r#"SELECT id, dependency_thread_ids_json FROM schedules
                   ORDER BY id ASC
                   LIMIT 500"#,
            )
            .fetch_all(pool)
            .await?
        };
        if rows.is_empty() {
            break;
        }
        let mut tx = pool.begin().await?;
        for row in &rows {
            let schedule_id = row.get::<String, _>("id");
            let dependency_ids: Vec<String> =
                serde_json::from_str(&row.get::<String, _>("dependency_thread_ids_json"))?;
            for dependency_thread_id in dependency_ids {
                sqlx::query(
                    "INSERT OR IGNORE INTO schedule_dependencies (schedule_id, dependency_thread_id) VALUES (?, ?)",
                )
                .bind(&schedule_id)
                .bind(dependency_thread_id)
                .execute(&mut *tx)
                .await?;
            }
        }
        tx.commit().await?;
        after_id = rows.last().map(|row| row.get::<String, _>("id"));
        tokio::task::yield_now().await;
    }
    mark_sqlite_migration(pool, SCHEDULE_DEPENDENCY_BACKFILL_MIGRATION).await
}

/// Collapses the temporary multi-row Recall projection back into one physical
/// document. Pages bound both row count and materialized body bytes while preserving
/// the complete suffix of long Events and Frames. Old chunks overlap by up to 32
/// terms, so migration must remove that overlap instead of blindly concatenating rows.
pub(super) async fn migrate_whole_recall_documents(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    has_legacy_chunks: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const PAGE: i64 = 250;
    const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
    let mut cursor: Option<(String, String, String)> = None;
    loop {
        let size_rows: Vec<(String, String, String, i64)> = match &cursor {
            Some((context_id, document_kind, document_id)) => {
                sqlx::query_as(
                    r#"SELECT d.context_id, d.document_kind, d.document_id,
                              COALESCE(octet_length(d.searchable_text), 0)
                       FROM recall_documents d
                       WHERE (d.context_id, d.document_kind, d.document_id) > (?, ?, ?)
                       ORDER BY d.context_id, d.document_kind, d.document_id
                       LIMIT ?"#,
                )
                .bind(context_id)
                .bind(document_kind)
                .bind(document_id)
                .bind(PAGE)
                .fetch_all(&mut **tx)
                .await?
            }

            None => {
                sqlx::query_as(
                    r#"SELECT d.context_id, d.document_kind, d.document_id,
                              COALESCE(octet_length(d.searchable_text), 0)
                       FROM recall_documents d
                       ORDER BY d.context_id, d.document_kind, d.document_id
                       LIMIT ?"#,
                )
                .bind(PAGE)
                .fetch_all(&mut **tx)
                .await?
            }
        };
        if size_rows.is_empty() {
            break;
        }
        let mut total_bytes: usize = 0;
        let mut cutoff: Option<(String, String, String)> = None;
        for (ctx, kind, doc_id, row_bytes) in size_rows {
            let entry_bytes = usize::try_from(row_bytes.max(0)).unwrap_or(usize::MAX);
            if entry_bytes > crate::memory::recall_migration::DOCUMENT_BYTES {
                return Err(format!("Recall migration: '{ctx}/{kind}/{doc_id}' exceeds the single-document budget; no text was dropped").into());
            }
            if cutoff.is_some() && total_bytes.saturating_add(entry_bytes) > MAX_PAGE_BYTES {
                break;
            }
            total_bytes = total_bytes.saturating_add(entry_bytes);
            cutoff = Some((ctx, kind, doc_id));
        }
        let (cut_ctx, cut_kind, cut_id) = cutoff.expect("non-empty size_rows yields cutoff");
        let page = match &cursor {
            Some((context_id, document_kind, document_id)) => sqlx::query(
                r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                   FROM recall_documents
                   WHERE (context_id, document_kind, document_id) > (?, ?, ?)
                     AND (context_id, document_kind, document_id) <= (?, ?, ?)
                   ORDER BY context_id, document_kind, document_id"#,
            )
            .bind(context_id)
            .bind(document_kind)
            .bind(document_id)
            .bind(&cut_ctx)
            .bind(&cut_kind)
            .bind(&cut_id),
            None => sqlx::query(
                r#"SELECT context_id, document_kind, document_id, searchable_text, retired
                   FROM recall_documents
                   WHERE (context_id, document_kind, document_id) <= (?, ?, ?)
                   ORDER BY context_id, document_kind, document_id"#,
            )
            .bind(&cut_ctx)
            .bind(&cut_kind)
            .bind(&cut_id),
        }
        .fetch_all(&mut **tx)
        .await?;
        if page.is_empty() {
            break;
        }
        let last = &page[page.len() - 1];
        for row in &page {
            let context_id = row.get::<String, _>("context_id");
            let document_kind = row.get::<String, _>("document_kind");
            let document_id = row.get::<String, _>("document_id");
            let stored = row.get::<String, _>("searchable_text");
            let retired = row.get::<i64, _>("retired") != 0;
            let segmented = if has_legacy_chunks {
                crate::memory::recall_migration::sqlite_chunks(
                    tx,
                    &context_id,
                    &document_kind,
                    &document_id,
                )
                .await?
            } else {
                None
            }
            .unwrap_or_else(|| crate::memory::segment_recall_text(&stored));
            sqlx::query(
                r#"UPDATE recall_documents SET searchable_text = ?, state_hash = ?
                   WHERE context_id = ? AND document_kind = ? AND document_id = ?"#,
            )
            .bind(&segmented)
            .bind(crate::memory::recall_state_hash(&segmented, retired))
            .bind(&context_id)
            .bind(&document_kind)
            .bind(&document_id)
            .execute(&mut **tx)
            .await?;
        }
        cursor = Some((
            last.get::<String, _>("context_id"),
            last.get::<String, _>("document_kind"),
            last.get::<String, _>("document_id"),
        ));
    }

    Ok(())
}

/// Rebuilds Frame search text from the authoritative current Mind using bounded
/// node pages (<= 128 frames / <= 4 MiB per batch) rather than loading a multi-MiB
/// full Context AST into memory at once.
pub(super) async fn rebuild_frame_recall_documents(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    context_db: &crate::context_db_runtime::ContextDbRuntimeAdapter,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const CONTEXT_PAGE_LIMIT: usize = 128;
    const FRAME_PAGE_LIMIT: usize = 128;
    const RELATION_PAGE_LIMIT: usize = 256;
    const MAX_NODE_BATCH_BYTES: usize = 4 * 1024 * 1024;

    use crate::memory::recall_migration as scratch;
    sqlx::query(scratch::CREATE_INDEX)
        .execute(&mut **tx)
        .await?;
    let mut after_context_id: Option<String> = None;
    loop {
        let context_ids = context_db
            .load_context_ids_page_in_transaction(
                tx,
                after_context_id.as_deref(),
                CONTEXT_PAGE_LIMIT,
            )
            .await?;
        if context_ids.is_empty() {
            break;
        }
        after_context_id = context_ids.last().cloned();
        for context_id in context_ids {
            sqlx::query(scratch::CLEAR_INDEX).execute(&mut **tx).await?;
            let mut relation_cursor: Option<(i64, String)> = None;
            loop {
                let page = context_db
                    .load_relations_byte_bounded_page_in_transaction(
                        tx,
                        &context_id,
                        relation_cursor
                            .as_ref()
                            .map(|(order, node)| (*order, node.as_str())),
                        RELATION_PAGE_LIMIT,
                        MAX_NODE_BATCH_BYTES,
                    )
                    .await?;
                if page.is_empty() {
                    break;
                }
                for (order, node, relation) in page {
                    scratch::sqlite_put(tx, order, &node, &relation.subject, &relation.object)
                        .await?;
                    relation_cursor = Some((order, node));
                }
            }
            sqlx::query(
                "DELETE FROM recall_documents WHERE context_id = ? AND document_kind = 'frame'",
            )
            .bind(&context_id)
            .execute(&mut **tx)
            .await?;

            let mut frame_cursor: Option<(i64, String)> = None;
            loop {
                let frame_page = context_db
                    .load_frame_nodes_byte_bounded_page_in_transaction(
                        tx,
                        &context_id,
                        frame_cursor
                            .as_ref()
                            .map(|(order_key, node_id)| (*order_key, node_id.as_str())),
                        FRAME_PAGE_LIMIT,
                        MAX_NODE_BATCH_BYTES,
                    )
                    .await?;
                if frame_page.is_empty() {
                    break;
                }
                frame_cursor = frame_page
                    .last()
                    .map(|(order_key, node_id, _)| (*order_key, node_id.clone()));

                for (_, _, frame) in &frame_page {
                    let retiring = context_db
                        .load_retiring_entry_in_transaction(tx, &context_id, &frame.id)
                        .await?;
                    let retired = context_db
                        .is_event_retired_in_transaction(tx, &context_id, &frame.id)
                        .await?;
                    let mut text =
                        crate::orchestrator::context::frame_recall_text(frame, retiring.as_ref());
                    scratch::sqlite_append(tx, &context_id, &frame.id, &mut text).await?;
                    let document = crate::orchestrator::context::finish_frame_recall_document(
                        &context_id,
                        frame,
                        retired,
                        &text,
                    );
                    upsert_recall_document_in_transaction(tx, &document).await?;
                }
            }
        }
    }
    sqlx::query(scratch::DROP_INDEX).execute(&mut **tx).await?;
    Ok(())
}

/// Event payload remains the immutable source of record, while these columns
/// are its query projection for causal routing.  In particular, the
/// Dashboard's Thread inspector must never search an unindexed JSON blob just
/// to discover events already routed to a known Thread.
pub(super) async fn migrate_event_causal_columns(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let columns = sqlx::query("PRAGMA table_info(events)")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    for column in ["thread_id", "activation_id", "root_turn_id", "objective_id"] {
        if !columns.contains(column) {
            sqlx::query(&format!("ALTER TABLE events ADD COLUMN {column} TEXT"))
                .execute(pool)
                .await?;
        }
    }
    // This order matches the exact lookup used by `Runtime::thread_detail`.
    // It keeps a three-second Dashboard refresh bounded even when a Context
    // has accumulated many Events.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_events_context_session_topic_thread_time \
         ON events(context_id, session_id, topic, thread_id, timestamp)",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_events_context_thread_time \
         ON events(context_id, thread_id, timestamp)",
    )
    .execute(pool)
    .await?;
    // Equality on all four fields leaves the implicit rowid suffix available
    // for an indexed newest-first seek, independent of wall-clock timestamps.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_events_context_thread_type_topic \
         ON events(context_id, thread_id, type, topic)",
    )
    .execute(pool)
    .await?;
    // A Session participant can page one input root's public Events without
    // walking every Event in a long, shared Session.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_events_session_root \
         ON events(session_id, root_turn_id)",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_events_session_root_attempt \
         ON events(session_id, root_turn_id, json_extract(payload, '$.attempt_id'))",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS event_causal_projection_backfills (\
         context_id TEXT NOT NULL, session_id TEXT NOT NULL, thread_id TEXT NOT NULL, \
         topic TEXT NOT NULL, completed_at TEXT NOT NULL, \
         PRIMARY KEY(context_id, session_id, thread_id, topic))",
    )
    .execute(pool)
    .await?;
    Ok(())
}

pub(super) async fn migrate_session_timeline(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const VERSION: &str = "20261016_01_evaluation_results_timeline";
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS session_message_timeline (\
           session_id TEXT NOT NULL, entry_id TEXT NOT NULL, \
           source_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, \
           source_sequence INTEGER NOT NULL CHECK(source_sequence > 0), \
           root_turn_id TEXT NOT NULL, attempt_id TEXT, \
           visible_at_micros INTEGER NOT NULL, output_visible_at_micros INTEGER, \
           display_kind TEXT NOT NULL CHECK(display_kind IN ('input', 'reply', 'progress', 'error')), \
           is_final INTEGER NOT NULL CHECK(is_final IN (0, 1)), \
           metadata_only INTEGER NOT NULL DEFAULT 0 CHECK(metadata_only IN (0, 1)), \
           PRIMARY KEY(session_id, entry_id)); \
         CREATE INDEX IF NOT EXISTS idx_session_message_timeline_page \
           ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC)",
    )
    .execute(pool)
    .await?;
    if sqlx::query_scalar::<_, String>(
        "SELECT name FROM pragma_table_info('session_message_timeline') WHERE name = 'metadata_only' LIMIT 1",
    )
    .fetch_optional(pool)
    .await?
    .is_none()
    {
        sqlx::query("ALTER TABLE session_message_timeline ADD COLUMN metadata_only INTEGER NOT NULL DEFAULT 0 CHECK(metadata_only IN (0, 1))")
            .execute(pool)
            .await?;
    }
    migrate_session_lanes(pool).await?;
    reset_startup_sqlite_statement_metadata(pool).await?;
    crate::memory::lanes::migrate_session_lane_payloads_sqlite(pool).await?;
    if sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
        .bind(VERSION)
        .fetch_one(pool)
        .await?
        != 0
    {
        return Ok(());
    }
    // Input entry IDs are the client-visible message IDs, not Event IDs.
    // This table is a rebuildable projection; immutable Events are retained.
    sqlx::query("DELETE FROM session_message_timeline WHERE display_kind = 'input'")
        .execute(pool)
        .await?;
    let high_water = sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(rowid), 0) FROM events")
        .fetch_one(pool)
        .await?;
    let mut cursor = 0_i64;
    loop {
        let rows = sqlx::query(
            "SELECT rowid AS event_sequence, id, timestamp, actor, type, topic, payload \
             FROM events WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 500",
        )
        .bind(cursor)
        .bind(high_water)
        .fetch_all(pool)
        .await?;
        if rows.is_empty() {
            break;
        }
        let mut tx = pool.begin().await?;
        for row in rows {
            let sequence = row.get::<i64, _>("event_sequence");
            let event = Event {
                id: row.get("id"),
                sequence: u64::try_from(sequence).ok(),
                timestamp: parse_time(&row.get::<String, _>("timestamp")),
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: serde_json::from_str(&row.get::<String, _>("payload"))?,
            };
            project_session_timeline_in_transaction(&mut tx, &event, sequence).await?;
            cursor = sequence;
        }
        tx.commit().await?;
    }
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(VERSION)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) async fn migrate_session_timeline_text_pages(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const VERSION: &str = "20261102_01_session_timeline_text_pages";
    if sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
        .bind(VERSION)
        .fetch_one(pool)
        .await?
        != 0
    {
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_session_message_timeline_text_page ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC) WHERE metadata_only = 0")
        .execute(pool)
        .await?;
        return Ok(());
    }
    // Derive only a page-membership bit; immutable Events and exact timeline
    // IDs stay intact. Materialize at most 500 small headers, never payloads.
    let high_water = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(MAX(rowid), 0) FROM session_message_timeline",
    )
    .fetch_one(pool)
    .await?;
    let mut cursor = 0_i64;
    loop {
        let rows = sqlx::query(
            "SELECT t.rowid AS projection_row, t.session_id, t.entry_id, t.metadata_only, \
               CASE WHEN e.topic = 'runtime/provider_recovered' AND NOT (\
                 COALESCE(json_type(e.payload, '$.text') = 'text' AND json_extract(e.payload, '$.text') <> '', 0) OR \
                 COALESCE(json_type(e.payload, '$.error') = 'text' AND json_extract(e.payload, '$.error') <> '', 0) OR \
                 COALESCE(json_type(e.payload, '$.message') = 'text' AND json_extract(e.payload, '$.message') <> '', 0)) \
                 THEN 1 ELSE 0 END AS derived_metadata_only \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             WHERE t.rowid > ? AND t.rowid <= ? ORDER BY t.rowid LIMIT 500",
        )
        .bind(cursor)
        .bind(high_water)
        .fetch_all(pool)
        .await?;
        if rows.is_empty() {
            break;
        }
        let mut tx = pool.begin().await?;
        for row in rows {
            cursor = row.get("projection_row");
            let flag = row.get::<bool, _>("derived_metadata_only");
            if flag != row.get::<bool, _>("metadata_only") {
                sqlx::query("UPDATE session_message_timeline SET metadata_only = ? WHERE session_id = ? AND entry_id = ?")
                    .bind(flag)
                    .bind(row.get::<String, _>("session_id"))
                    .bind(row.get::<String, _>("entry_id"))
                    .execute(&mut *tx)
                    .await?;
            }
        }
        tx.commit().await?;
    }
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_session_message_timeline_text_page ON session_message_timeline(session_id, visible_at_micros DESC, entry_id DESC) WHERE metadata_only = 0")
        .execute(pool)
        .await?;
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(VERSION)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) async fn migrate_recall_projection_schema_and_chunks(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS recall_documents (
               context_id TEXT NOT NULL,
               document_kind TEXT NOT NULL CHECK(document_kind IN ('event', 'frame')),
               document_id TEXT NOT NULL,
               revision INTEGER NOT NULL CHECK(revision >= 0),
               searchable_text TEXT NOT NULL,
               fts_rowid INTEGER,
               preview TEXT NOT NULL,
               retired INTEGER NOT NULL CHECK(retired IN (0, 1)),
               updated_sequence INTEGER NOT NULL CHECK(updated_sequence >= 0),
               state_hash TEXT NOT NULL,
               PRIMARY KEY(context_id, document_kind, document_id)
           );
           CREATE INDEX IF NOT EXISTS idx_recall_documents_context_updated
             ON recall_documents(context_id, updated_sequence DESC, document_id);
           CREATE TABLE IF NOT EXISTS recall_projection_outbox (
               context_id TEXT NOT NULL,
               document_kind TEXT NOT NULL CHECK(document_kind IN ('event', 'frame')),
               document_id TEXT NOT NULL,
               generation INTEGER NOT NULL CHECK(generation > 0),
               document_json TEXT NOT NULL,
               status TEXT NOT NULL CHECK(status IN ('pending', 'processing')),
               attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
               available_at TEXT NOT NULL,
               claimed_by TEXT,
               claim_expires_at TEXT,
               last_error TEXT,
               created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL,
               PRIMARY KEY(context_id, document_kind, document_id)
           );
           CREATE INDEX IF NOT EXISTS idx_recall_outbox_ready
             ON recall_projection_outbox(status, available_at, claim_expires_at, updated_at);"#,
    )
    .execute(pool)
    .await?;
    let recall_columns = sqlx::query("PRAGMA table_info(recall_documents)")
        .fetch_all(pool)
        .await?;
    if !recall_columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "fts_rowid")
    {
        sqlx::query("ALTER TABLE recall_documents ADD COLUMN fts_rowid INTEGER")
            .execute(pool)
            .await?;
    }

    if !sqlite_migration_applied(pool, RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION).await? {
        let mut tx = begin_immediate_sqlite_transaction(pool).await?;
        let index_already_applied = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = ?",
        )
        .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
        .fetch_one(&mut *tx)
        .await?
            > 0;
        let has_legacy_chunks = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recall_document_chunks'",
        )
        .fetch_one(&mut *tx)
        .await?
            > 0;
        let has_fts = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'recall_documents_fts'",
        )
        .fetch_one(&mut *tx)
        .await?
            > 0;
        if !index_already_applied && (has_legacy_chunks || !has_fts) {
            for statement in [
                "DROP TRIGGER IF EXISTS recall_documents_ai",
                "DROP TRIGGER IF EXISTS recall_documents_ad",
                "DROP TRIGGER IF EXISTS recall_documents_au",
                "DROP TRIGGER IF EXISTS recall_document_chunks_ai",
                "DROP TRIGGER IF EXISTS recall_document_chunks_ad",
                "DROP TRIGGER IF EXISTS recall_document_chunks_au",
                "DROP TABLE IF EXISTS recall_documents_fts",
            ] {
                sqlx::query(statement).execute(&mut *tx).await?;
            }
            migrate_whole_recall_documents(&mut tx, has_legacy_chunks).await?;
            sqlx::query("DROP TABLE IF EXISTS recall_document_chunks")
                .execute(&mut *tx)
                .await?;
            sqlx::query("UPDATE recall_documents SET fts_rowid = rowid WHERE fts_rowid IS NULL")
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_recall_documents_fts_rowid ON recall_documents(fts_rowid)",
            )
            .execute(&mut *tx)
            .await?;

            let fts = sqlx::query(
                r#"CREATE VIRTUAL TABLE recall_documents_fts USING fts5(
                       searchable_text,
                       content='recall_documents',
                       content_rowid='fts_rowid',
                       tokenize='unicode61'
                   )"#,
            )
            .execute(&mut *tx)
            .await;
            if let Err(error) = fts {
                tracing::warn!(event_code = "memory.sqlite.fts5_unavailable", error = %error, "SQLite does not support FTS5; Recall is limited to exact document-ID queries");
                tx.rollback().await?;
                return Ok(());
            }
            sqlx::query("INSERT INTO recall_documents_fts(recall_documents_fts) VALUES('rebuild')")
                .execute(&mut *tx)
                .await?;

            for statement in [
                r#"CREATE TRIGGER recall_documents_ai AFTER INSERT ON recall_documents BEGIN
                     UPDATE recall_documents SET fts_rowid = new.rowid
                       WHERE rowid = new.rowid AND fts_rowid IS NULL;
                     INSERT INTO recall_documents_fts(rowid, searchable_text)
                       SELECT fts_rowid, searchable_text FROM recall_documents
                       WHERE rowid = new.rowid;
                   END"#,
                r#"CREATE TRIGGER recall_documents_ad AFTER DELETE ON recall_documents BEGIN
                     INSERT INTO recall_documents_fts(recall_documents_fts, rowid, searchable_text)
                     VALUES ('delete', old.fts_rowid, old.searchable_text);
                   END"#,
                r#"CREATE TRIGGER recall_documents_au
                   AFTER UPDATE OF searchable_text ON recall_documents
                   WHEN old.searchable_text IS NOT new.searchable_text BEGIN
                     INSERT INTO recall_documents_fts(recall_documents_fts, rowid, searchable_text)
                     VALUES ('delete', old.fts_rowid, old.searchable_text);
                     INSERT INTO recall_documents_fts(rowid, searchable_text)
                     VALUES (new.fts_rowid, new.searchable_text);
                   END"#,
            ] {
                sqlx::query(statement).execute(&mut *tx).await?;
            }
            tx.commit().await?;
        } else {
            tx.rollback().await?;
        }
    }

    // Re-enqueue immutable Event sources once. This repairs databases whose
    // oldest projection retained only the first 16K characters before the
    // temporary chunked release existed; chunk collapse alone cannot recover
    // text that was never stored.
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(RECALL_WHOLE_DOCUMENT_EVENT_BACKFILL_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    let chunk_backfill_was_already_enqueued = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM schema_migrations WHERE version = '20260805_02_recall_chunk_event_backfill'",
    )
    .fetch_one(&mut *tx)
    .await?
        > 0;
    if chunk_backfill_was_already_enqueued {
        tx.commit().await?;
        return Ok(());
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT OR IGNORE INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, claimed_by, claim_expires_at,
            last_error, created_at, updated_at)
           SELECT e.context_id, 'event', e.id,
                  CASE WHEN e.rowid > 0 THEN e.rowid ELSE 1 END,
                  CASE WHEN COALESCE(d.retired, 0) = 1
                       THEN '{"retired":true}' ELSE '{"retired":false}' END,
                  'pending', 0, ?, NULL, NULL, NULL, ?, ?
           FROM events e
           LEFT JOIN recall_documents d
             ON d.context_id = e.context_id AND d.document_kind = 'event'
            AND d.document_id = e.id
           WHERE e.context_id IS NOT NULL
             AND e.topic IN (
               'chat/user_message', 'chat/reply', 'chat/tool_output',
               'chat/file_change', 'chat/outbound_message',
               'chat/context_tx_committed', 'runtime/thread_result',
               'runtime/delegation_result'
             )"#,
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn finalize_recall_frame_rebuild(
    pool: &SqlitePool,
    context_db: &crate::context_db_runtime::ContextDbRuntimeAdapter,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(RECALL_WHOLE_DOCUMENT_INDEX_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    rebuild_frame_recall_documents(&mut tx, context_db).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn migrate_attention_acknowledgements(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(ATTENTION_PROJECTION_BACKFILL_MIGRATION)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    sqlx::query(
        r#"INSERT INTO attention_acknowledgements
           (context_id, key, event_id, event_sequence, source_kind, source_id,
            source_revision, acknowledged_by, rationale, acknowledged_at)
           SELECT context_id,
                  json_extract(payload, '$.key'),
                  id,
                  rowid,
                  json_extract(payload, '$.source_kind'),
                  json_extract(payload, '$.source_id'),
                  CAST(json_extract(payload, '$.source_revision') AS INTEGER),
                  json_extract(payload, '$.acknowledged_by'),
                  json_extract(payload, '$.rationale'),
                  timestamp
           FROM events
           WHERE topic = 'runtime/attention_acknowledged'
             AND context_id IS NOT NULL
             AND json_extract(payload, '$.key') IS NOT NULL
           ORDER BY rowid ASC
           ON CONFLICT(context_id, key) DO UPDATE SET
             event_id = excluded.event_id,
             event_sequence = excluded.event_sequence,
             source_kind = excluded.source_kind,
             source_id = excluded.source_id,
             source_revision = excluded.source_revision,
             acknowledged_by = excluded.acknowledged_by,
             rationale = excluded.rationale,
             acknowledged_at = excluded.acknowledged_at
           WHERE excluded.event_sequence > attention_acknowledgements.event_sequence"#,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub(super) const EXECUTION_JOB_CHECKPOINT_MIGRATION: &str = "20260819_01_execution_job_checkpoints";

pub(super) async fn migrate_execution_job_checkpoints(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Semantic background-checkpoint fields are additive; legacy Jobs keep
    // running with NULL until their first `check_task_after` arms one.
    let columns = sqlx::query("PRAGMA table_info(execution_jobs)")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    if !columns.contains("checkpoint_generation") {
        sqlx::query(
            "ALTER TABLE execution_jobs ADD COLUMN checkpoint_generation INTEGER CHECK(checkpoint_generation IS NULL OR checkpoint_generation >= 1)",
        )
        .execute(pool)
        .await?;
    }
    if !columns.contains("checkpoint_due_at") {
        sqlx::query("ALTER TABLE execution_jobs ADD COLUMN checkpoint_due_at TEXT")
            .execute(pool)
            .await?;
    }
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(EXECUTION_JOB_CHECKPOINT_MIGRATION)
        .bind(&now)
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) const EXECUTION_TARGET_MIGRATION: &str = "20260721_01_execution_targets";
pub(super) const EDGE_EXECUTION_MIGRATION: &str = "20260721_02_edge_execution";

pub(super) async fn migrate_execution_targets(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // The default row must exist before old Jobs are backfilled or a fresh
    // Runtime creates its first Job. Startup later refreshes this placeholder
    // with the real platform, workspace, capabilities and policy digest.
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT OR IGNORE INTO execution_targets
           (id, revision, kind, name, status, capabilities_json, metadata_json,
            policy_digest, created_at, updated_at, last_seen_at)
           VALUES ('target-default', 1, 'in_process_local',
                   'Default local execution environment', 'online', '[]', '{}',
                   '', ?, ?, ?)"#,
    )
    .bind(&now)
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await?;

    let columns = sqlx::query("PRAGMA table_info(execution_jobs)")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    if !columns.contains("target_id") {
        sqlx::query(
            "ALTER TABLE execution_jobs ADD COLUMN target_id TEXT NOT NULL DEFAULT 'target-default'",
        )
        .execute(pool)
        .await?;
    }
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_execution_jobs_target_status ON execution_jobs(target_id, status, created_at, id)",
    )
    .execute(pool)
    .await?;
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(EXECUTION_TARGET_MIGRATION)
        .bind(&now)
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) async fn migrate_edge_execution(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Development builds may have created an early command projection before
    // the side-effect boundary became explicit. Additive migration keeps that
    // database readable without replaying or deleting any command.
    let columns = sqlx::query("PRAGMA table_info(edge_execution_commands)")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    if !columns.contains("side_effect_started_at") {
        sqlx::query("ALTER TABLE edge_execution_commands ADD COLUMN side_effect_started_at TEXT")
            .execute(pool)
            .await?;
    }
    if !columns.contains("route_json") {
        sqlx::query(
            "ALTER TABLE edge_execution_commands ADD COLUMN route_json TEXT NOT NULL DEFAULT '{}'",
        )
        .execute(pool)
        .await?;
    }
    let node_columns = sqlx::query("PRAGMA table_info(execution_nodes)")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<std::collections::HashSet<_>>();
    if !node_columns.contains("device_public_key") {
        sqlx::query(
            "ALTER TABLE execution_nodes ADD COLUMN device_public_key TEXT NOT NULL DEFAULT ''",
        )
        .execute(pool)
        .await?;
    }
    if !node_columns.contains("device_token_expires_at") {
        sqlx::query("ALTER TABLE execution_nodes ADD COLUMN device_token_expires_at TEXT")
            .execute(pool)
            .await?;
    }
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS execution_node_challenges (
            id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            nonce_hash TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            consumed_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(node_id) REFERENCES execution_nodes(id) ON DELETE CASCADE
        )"#,
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_execution_node_challenges_node_expiry ON execution_node_challenges(node_id, expires_at)",
    )
    .execute(pool)
    .await?;
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(EDGE_EXECUTION_MIGRATION)
        .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
        .execute(pool)
        .await?;
    Ok(())
}

pub(super) const SESSION_PROJECTION_MIGRATION: &str = "20260719_01_session_projections";
pub(super) const SESSION_PROJECTION_SEQUENCE_MIGRATION: &str =
    "20260815_03_session_projection_sequences";

/// Repair only the derived read index. Immutable outcomes and user inputs are
/// never rewritten or replayed, and explicit retirement remains authoritative.
pub(super) async fn migrate_terminal_delivery_observations(
    pool: &SqlitePool,
    context_db: &crate::context_db_runtime::ContextDbRuntimeAdapter,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const VERSION: &str = "20261018_01_terminal_delivery_observations";
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(VERSION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    const PAGE_SIZE: i64 = 256;
    const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;
    let mut after_rowid: Option<i64> = None;
    loop {
        let size_rows: Vec<(i64, i64)> = if let Some(after_rowid) = after_rowid {
            sqlx::query_as(
                r#"SELECT e.rowid, COALESCE(octet_length(e.payload), 0)
                   FROM events e
                   WHERE e.topic = 'session/io_state'
                     AND e.context_id IS NOT NULL
                     AND e.session_id IS NOT NULL
                     AND e.rowid > ?
                   ORDER BY e.rowid ASC
                   LIMIT ?"#,
            )
            .bind(after_rowid)
            .bind(PAGE_SIZE)
            .fetch_all(&mut *tx)
            .await?
        } else {
            sqlx::query_as(
                r#"SELECT e.rowid, COALESCE(octet_length(e.payload), 0)
                   FROM events e
                   WHERE e.topic = 'session/io_state'
                     AND e.context_id IS NOT NULL
                     AND e.session_id IS NOT NULL
                   ORDER BY e.rowid ASC
                   LIMIT ?"#,
            )
            .bind(PAGE_SIZE)
            .fetch_all(&mut *tx)
            .await?
        };
        if size_rows.is_empty() {
            break;
        }
        let mut total_bytes: usize = 0;
        let mut cutoff_rowid: Option<i64> = None;
        for (rowid, byte_len) in size_rows {
            let entry_bytes = usize::try_from(byte_len.max(0)).unwrap_or(usize::MAX);
            if cutoff_rowid.is_some() && total_bytes.saturating_add(entry_bytes) > MAX_PAGE_BYTES {
                break;
            }
            total_bytes = total_bytes.saturating_add(entry_bytes);
            cutoff_rowid = Some(rowid);
        }
        let cutoff_rowid = cutoff_rowid.expect("non-empty size_rows yields cutoff_rowid");
        let rows = if let Some(after_rowid) = after_rowid {
            sqlx::query(
                r#"SELECT e.rowid, e.id, e.context_id, e.timestamp, e.actor, e.type, e.topic, e.payload
                   FROM events e
                   WHERE e.topic = 'session/io_state'
                     AND e.context_id IS NOT NULL
                     AND e.session_id IS NOT NULL
                     AND e.rowid > ?
                     AND e.rowid <= ?
                   ORDER BY e.rowid ASC"#,
            )
            .bind(after_rowid)
            .bind(cutoff_rowid)
            .fetch_all(&mut *tx)
            .await?
        } else {
            sqlx::query(
                r#"SELECT e.rowid, e.id, e.context_id, e.timestamp, e.actor, e.type, e.topic, e.payload
                   FROM events e
                   WHERE e.topic = 'session/io_state'
                     AND e.context_id IS NOT NULL
                     AND e.session_id IS NOT NULL
                     AND e.rowid <= ?
                   ORDER BY e.rowid ASC"#,
            )
            .bind(cutoff_rowid)
            .fetch_all(&mut *tx)
            .await?
        };
        if rows.is_empty() {
            break;
        }
        after_rowid = Some(cutoff_rowid);
        for row in rows {
            let context_id = row.get::<String, _>("context_id");
            let id = row.get::<String, _>("id");
            if context_db
                .is_event_retired_in_transaction(&mut tx, &context_id, &id)
                .await?
            {
                continue;
            }
            let event = Event {
                id,
                sequence: None,
                timestamp: parse_time(&row.get::<String, _>("timestamp")),
                actor: row.get("actor"),
                event_type: row.get("type"),
                topic: row.get("topic"),
                payload: serde_json::from_str(&row.get::<String, _>("payload"))?,
            };
            project_observation_in_transaction(&mut tx, &event).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn migrate_session_projection_sequences(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let applied = sqlite_migration_applied(pool, SESSION_PROJECTION_SEQUENCE_MIGRATION).await?;
    let columns = sqlx::query("PRAGMA table_info(session_projections)")
        .fetch_all(pool)
        .await?;
    if !columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "event_sequence")
    {
        sqlx::query("ALTER TABLE session_projections ADD COLUMN event_sequence INTEGER")
            .execute(pool)
            .await?;
    }
    sqlx::query(
        r#"CREATE INDEX IF NOT EXISTS idx_session_projections_context_session_sequence
           ON session_projections(context_id, session_id, event_sequence)"#,
    )
    .execute(pool)
    .await?;
    if applied {
        return Ok(());
    }
    loop {
        let updated = sqlx::query(
            r#"UPDATE session_projections
               SET event_sequence = (
                   SELECT rowid FROM events WHERE events.id = session_projections.event_id
               )
               WHERE event_id IN (
                   SELECT event_id FROM session_projections
                   WHERE event_sequence IS NULL
                   ORDER BY event_id
                   LIMIT 1000
               )"#,
        )
        .execute(pool)
        .await?
        .rows_affected();
        if updated == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
    mark_sqlite_migration(pool, SESSION_PROJECTION_SEQUENCE_MIGRATION).await?;
    Ok(())
}

pub(super) async fn migrate_session_projections(
    pool: &SqlitePool,
    context_db: &crate::context_db_runtime::ContextDbRuntimeAdapter,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let applied =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
            .bind(SESSION_PROJECTION_MIGRATION)
            .fetch_one(pool)
            .await?
            > 0;
    if applied {
        return Ok(());
    }

    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(SESSION_PROJECTION_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    sqlx::query(
        r#"INSERT OR IGNORE INTO session_projections
           (event_id, context_id, session_id, event_sequence)
           SELECT id, context_id, session_id, rowid
           FROM events
           WHERE context_id IS NOT NULL
             AND (session_id IS NOT NULL
                  OR (topic = 'chat/context_observation'
                      AND json_extract(payload, '$.context_wide') = 1))
             AND type IN ('user_message', 'session_message', 'tool_output', 'agent_call', 'exception', 'file_change')
             AND topic NOT IN ('chat/assistant_call', 'chat/progress', 'chat/no_reply',
                               'chat/context_inspect', 'chat/context_tx_committed',
                               'chat/runtime_error')
                 AND substr(topic, 1, 8) != 'runtime/'
             AND NOT (
                 type = 'tool_output'
                     AND json_extract(payload, '$.tool_name') = 'context_tx'
                     AND substr(COALESCE(json_extract(payload, '$.text'), ''), 1, 22) != 'Tool execution failed:'
                     AND substr(COALESCE(json_extract(payload, '$.text'), ''), 1, 24) != 'Tool execution rejected:'
                     AND substr(COALESCE(json_extract(payload, '$.text'), ''), 1, 5) != '执行失败:'
                     AND substr(COALESCE(json_extract(payload, '$.text'), ''), 1, 5) != '执行拒绝:'
             )"#,
    )
    .execute(&mut *tx)
    .await?;

    const CONTEXT_PAGE_LIMIT: usize = 128;
    const RETIRED_PAGE_LIMIT: usize = 256;
    let mut after_context_id: Option<String> = None;
    loop {
        let context_ids = context_db
            .load_context_ids_page_in_transaction(
                &mut tx,
                after_context_id.as_deref(),
                CONTEXT_PAGE_LIMIT,
            )
            .await?;
        if context_ids.is_empty() {
            break;
        }
        after_context_id = context_ids.last().cloned();
        for context_id in context_ids {
            let mut cursor: Option<(i64, String)> = None;
            loop {
                let page = context_db
                    .load_retired_event_ids_page_for_context_in_transaction(
                        &mut tx,
                        &context_id,
                        cursor
                            .as_ref()
                            .map(|(order_key, node_id)| (*order_key, node_id.as_str())),
                        RETIRED_PAGE_LIMIT,
                    )
                    .await?;
                if page.is_empty() {
                    break;
                }
                cursor = page
                    .last()
                    .map(|(order_key, node_id, _)| (*order_key, node_id.clone()));
                for (_, _, event_id) in page {
                    sqlx::query(
                        "DELETE FROM session_projections WHERE context_id = ? AND event_id = ?",
                    )
                    .bind(&context_id)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn reindex_readable_assistant_calls(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const VERSION: &str = "20261224_01_readable_assistant_calls";
    if sqlite_migration_applied(pool, VERSION).await? {
        return Ok(());
    }
    // Queue only existing documents. Each page releases the writer, and
    // concurrent retirement/reprojection always owns the newer outbox entry.
    let mut cursor: i64 = 0;
    let high: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(rowid),0) FROM events WHERE topic='chat/assistant_call'",
    )
    .fetch_one(pool)
    .await?;
    while cursor < high {
        let next: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(seq) FROM (SELECT rowid AS seq FROM events INDEXED BY idx_events_topic \
             WHERE topic='chat/assistant_call' AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 256)",
        )
        .bind(cursor)
        .bind(high)
        .fetch_one(pool)
        .await?;
        let Some(next) = next else { break };
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT OR IGNORE INTO recall_projection_outbox
               (context_id,document_kind,document_id,generation,document_json,
                status,attempts,available_at,created_at,updated_at)
               SELECT e.context_id,'event',e.id,e.rowid,
                      CASE WHEN d.retired=1 THEN '{"retired":true}' ELSE '{"retired":false}' END,
                      'pending',0,?1,?1,?1
               FROM events e INDEXED BY idx_events_topic CROSS JOIN recall_documents d
               WHERE e.topic='chat/assistant_call' AND e.rowid>?2 AND e.rowid<=?3
                 AND d.context_id=e.context_id AND d.document_kind='event' AND d.document_id=e.id"#,
        )
        .bind(now)
        .bind(cursor)
        .bind(next)
        .execute(pool)
        .await?;
        cursor = next;
    }
    mark_sqlite_migration(pool, VERSION).await
}

/// Backfill model-selected tool actions into the same retireable Session and
/// Recall projections used by their tool results. Canonical Events remain the
/// authority; this migration only repairs derived read models created before
/// Assistant tool calls became model-visible execution history.
pub(super) async fn migrate_tool_call_history(
    pool: &SqlitePool,
    context_db: &crate::context_db_runtime::ContextDbRuntimeAdapter,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(TOOL_CALL_HISTORY_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }

    const PAGE_SIZE: usize = 256;
    let limit = PAGE_SIZE as i64;
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let mut after_rowid: Option<i64> = None;
    loop {
        let rows = if let Some(after_rowid) = after_rowid {
            sqlx::query(
                r#"SELECT e.rowid, e.id, e.context_id, e.session_id
                   FROM events e
                   WHERE e.topic = 'chat/assistant_call'
                     AND e.context_id IS NOT NULL
                     AND json_type(e.payload, '$.tool_calls') = 'array'
                     AND json_array_length(json_extract(e.payload, '$.tool_calls')) > 0
                     AND e.rowid > ?
                   ORDER BY e.rowid ASC
                   LIMIT ?"#,
            )
            .bind(after_rowid)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await?
        } else {
            sqlx::query(
                r#"SELECT e.rowid, e.id, e.context_id, e.session_id
                   FROM events e
                   WHERE e.topic = 'chat/assistant_call'
                     AND e.context_id IS NOT NULL
                     AND json_type(e.payload, '$.tool_calls') = 'array'
                     AND json_array_length(json_extract(e.payload, '$.tool_calls')) > 0
                   ORDER BY e.rowid ASC
                   LIMIT ?"#,
            )
            .bind(limit)
            .fetch_all(&mut *tx)
            .await?
        };
        if rows.is_empty() {
            break;
        }
        let page_len = rows.len();
        after_rowid = rows.last().map(|row| row.get::<i64, _>("rowid"));
        for row in rows {
            let id = row.get::<String, _>("id");
            let context_id = row.get::<String, _>("context_id");
            if context_db
                .is_event_retired_in_transaction(&mut tx, &context_id, &id)
                .await?
            {
                continue;
            }
            let session_id = row.get::<Option<String>, _>("session_id");
            let rowid = row.get::<i64, _>("rowid");
            if let Some(session_id) = session_id {
                sqlx::query(
                    r#"INSERT OR IGNORE INTO session_projections
                       (event_id, context_id, session_id, event_sequence)
                       VALUES (?, ?, ?, ?)"#,
                )
                .bind(&id)
                .bind(&context_id)
                .bind(&session_id)
                .bind(rowid)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query(
                r#"INSERT OR IGNORE INTO recall_projection_outbox
                   (context_id, document_kind, document_id, generation, document_json,
                    status, attempts, available_at, claimed_by, claim_expires_at,
                    last_error, created_at, updated_at)
                   VALUES (?, 'event', ?, ?, '{"retired":false}', 'pending', 0, ?, NULL, NULL, NULL, ?, ?)"#,
            )
            .bind(&context_id)
            .bind(&id)
            .bind(if rowid > 0 { rowid } else { 1 })
            .bind(&now)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
        }
        if page_len < PAGE_SIZE {
            break;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Persist the first authenticated interaction of each Principal in a
/// Cognitive Context. The marker is independent from Session membership: a
/// Principal may use several Sessions, while first-seen is Context-scoped.
pub(super) async fn migrate_principal_context_encounters(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = pool.begin().await?;
    let claimed =
        sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .bind(PRINCIPAL_CONTEXT_ENCOUNTERS_MIGRATION)
            .bind(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true))
            .execute(&mut *tx)
            .await?;
    if claimed.rows_affected() == 0 {
        tx.rollback().await?;
        return Ok(());
    }
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS principal_context_encounters (
            context_id TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            encounter_id TEXT NOT NULL UNIQUE,
            first_event_id TEXT NOT NULL,
            first_session_id TEXT NOT NULL,
            first_seen_at TEXT NOT NULL,
            PRIMARY KEY(context_id, principal_id),
            FOREIGN KEY(context_id) REFERENCES cognitive_contexts(id) ON DELETE CASCADE,
            FOREIGN KEY(principal_id) REFERENCES principals(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT OR IGNORE INTO principal_context_encounters
           (context_id, principal_id, encounter_id, first_event_id, first_session_id, first_seen_at)
           SELECT event.context_id,
                  json_extract(event.payload, '$.principal_id'),
                  'principal_encounter_' || event.id,
                  event.id,
                  event.session_id,
                  event.timestamp
           FROM events event
           WHERE event.topic = 'chat/user_message'
             AND event.context_id IS NOT NULL
             AND event.session_id IS NOT NULL
             AND json_type(event.payload, '$.principal_id') = 'text'
             AND event.rowid = (
                 SELECT candidate.rowid
                 FROM events candidate
                 WHERE candidate.topic = 'chat/user_message'
                   AND candidate.context_id = event.context_id
                   AND json_extract(candidate.payload, '$.principal_id') =
                       json_extract(event.payload, '$.principal_id')
                 ORDER BY candidate.rowid
                 LIMIT 1
             )"#,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Replace the pre-release Thread discriminator and state vocabulary in one
/// transaction. Public and persistence layers intentionally share the same
/// canonical values; old spellings exist only as migration input.
pub(super) async fn ensure_thread_response_annotations_column(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let columns = sqlx::query("PRAGMA table_info(threads)")
        .fetch_all(pool)
        .await?;
    if !columns.is_empty()
        && !columns
            .iter()
            .any(|row| row.get::<String, _>("name") == "response_annotations")
    {
        sqlx::query("ALTER TABLE threads ADD COLUMN response_annotations TEXT NOT NULL DEFAULT 'off' CHECK(response_annotations IN ('off', 'on'))").execute(pool).await?;
    }
    Ok(())
}

pub(super) async fn migrate_threads_to_canonical_domain(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    ensure_thread_response_annotations_column(pool).await?;
    let table_sql = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
    )
    .fetch_optional(pool)
    .await?
    .unwrap_or_default();
    // This migration predates the supervision columns added to `threads`.
    // A table that already uses the canonical Thread vocabulary must not be
    // rebuilt here: doing so would discard those newer columns and their
    // data. Legacy `objective` rows are corrected after the additive column
    // migrations below; fresh databases use the stricter CHECK constraint.
    if table_sql.is_empty()
        || (table_sql.contains("'dialogue_turn'")
            && table_sql.contains("'execution'")
            && table_sql.contains("'open'"))
    {
        return Ok(());
    }

    let unknown_rows = sqlx::query_scalar::<_, i64>(
        r#"SELECT COUNT(*) FROM threads
           WHERE kind NOT IN ('dialogue', 'dialogue_turn', 'work', 'execution', 'objective', 'delegation', 'delivery')
              OR status NOT IN ('active', 'waiting', 'open', 'completed', 'failed', 'cancelled')"#,
    )
    .fetch_one(pool)
    .await?;
    if unknown_rows != 0 {
        return Err(
            format!("threads 中存在 {unknown_rows} 条无法映射到规范 Thread 领域的记录").into(),
        );
    }

    // Rebuilding a parent table is SQLite's documented way to change CHECK
    // constraints. Foreign keys are disabled only on this initialization
    // connection, then verified before it is returned to the pool.
    let mut connection = pool.acquire().await?;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&mut *connection)
        .await?;
    let migration = async {
        let mut tx = connection.begin().await?;
        sqlx::query("DROP TABLE IF EXISTS threads_canonical_migration")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE TABLE threads_canonical_migration (
                id TEXT PRIMARY KEY,
                response_annotations TEXT NOT NULL DEFAULT 'off' CHECK(response_annotations IN ('off', 'on')),
                revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
                agent_id TEXT NOT NULL,
                context_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                root_turn_id TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL CHECK(kind IN ('dialogue_turn', 'execution', 'delivery')),
                status TEXT NOT NULL CHECK(status IN ('open', 'completed', 'failed', 'cancelled')),
                executor_kind TEXT NOT NULL,
                executor_id TEXT,
                result_text TEXT,
                result_event_id TEXT,
                delivery_status TEXT NOT NULL DEFAULT 'none' CHECK(delivery_status IN ('none', 'pending', 'deferred', 'delivered')),
                delivery_event_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO threads_canonical_migration
               (response_annotations, id, revision, agent_id, context_id, session_id, root_turn_id,
                kind, status, executor_kind, executor_id, result_text,
                result_event_id, delivery_status, delivery_event_id,
                created_at, updated_at)
               SELECT response_annotations, id, revision, agent_id, context_id, session_id, root_turn_id,
                      CASE kind
                          WHEN 'dialogue' THEN 'dialogue_turn'
                          WHEN 'work' THEN 'execution'
                          WHEN 'objective' THEN 'execution'
                          WHEN 'delegation' THEN 'execution'
                          ELSE kind
                      END,
                      CASE status
                          WHEN 'active' THEN 'open'
                          WHEN 'waiting' THEN 'open'
                          ELSE status
                      END,
                      executor_kind, executor_id, result_text, result_event_id,
                      delivery_status, delivery_event_id, created_at, updated_at
               FROM threads"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE threads")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ALTER TABLE threads_canonical_migration RENAME TO threads")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    }
    .await;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&mut *connection)
        .await?;
    migration?;

    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await?;
    if !violations.is_empty() {
        return Err(format!("Thread 领域迁移后发现 {} 条外键违规", violations.len()).into());
    }
    Ok(())
}

/// SQLite cannot widen the `supervisor_kind` CHECK constraint in place. The
/// Thread-owned attached lifetime is a new persisted domain value, so rebuild
/// the table once while preserving every projection column and inbound key.
pub(super) async fn migrate_thread_supervisor_kind_domain(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    ensure_thread_response_annotations_column(pool).await?;
    let table_sql = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
    )
    .fetch_optional(pool)
    .await?
    .unwrap_or_default();
    if table_sql.is_empty() || table_sql.contains("'thread'") {
        return Ok(());
    }

    let unknown_rows = sqlx::query_scalar::<_, i64>(
        r#"SELECT COUNT(*) FROM threads
           WHERE supervisor_kind NOT IN ('evaluation', 'objective', 'runtime', 'none', 'legacy')"#,
    )
    .fetch_one(pool)
    .await?;
    if unknown_rows != 0 {
        return Err(
            format!("threads 中存在 {unknown_rows} 条无法迁移的 supervisor_kind 记录").into(),
        );
    }

    let mut connection = pool.acquire().await?;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&mut *connection)
        .await?;
    let migration = async {
        let mut tx = connection.begin().await?;
        sqlx::query("DROP TABLE IF EXISTS threads_supervisor_migration")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE TABLE threads_supervisor_migration (
                id TEXT PRIMARY KEY,
                response_annotations TEXT NOT NULL DEFAULT 'off' CHECK(response_annotations IN ('off', 'on')),
                revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
                generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
                agent_id TEXT NOT NULL,
                context_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                initiating_principal_id TEXT,
                root_turn_id TEXT NOT NULL UNIQUE,
                kind TEXT NOT NULL CHECK(kind IN ('dialogue_turn', 'execution', 'delivery')),
                status TEXT NOT NULL CHECK(status IN ('open', 'completed', 'failed', 'cancelled')),
                control_state TEXT NOT NULL DEFAULT 'active' CHECK(control_state IN ('active', 'paused')),
                executor_kind TEXT NOT NULL,
                executor_id TEXT,
                target_id TEXT,
                lifetime TEXT NOT NULL DEFAULT 'durable'
                    CHECK(lifetime IN ('attached', 'durable', 'disposable')),
                supervisor_kind TEXT NOT NULL DEFAULT 'legacy'
                    CHECK(supervisor_kind IN ('thread', 'evaluation', 'objective', 'runtime', 'none', 'legacy')),
                supervisor_id TEXT,
                supervision_generation INTEGER NOT NULL DEFAULT 1
                    CHECK(supervision_generation >= 1),
                origin_evaluation_id TEXT,
                parent_thread_id TEXT,
                thread_group_id TEXT,
                completion_contract_json TEXT NOT NULL DEFAULT '{}',
                result_text TEXT,
                result_event_id TEXT,
                delivery_status TEXT NOT NULL DEFAULT 'none'
                    CHECK(delivery_status IN ('none', 'pending', 'deferred', 'delivered')),
                delivery_event_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO threads_supervisor_migration
               (response_annotations, id, revision, generation, agent_id, context_id, session_id,
                initiating_principal_id, root_turn_id, kind, status, control_state,
                executor_kind, executor_id, target_id, lifetime, supervisor_kind,
                supervisor_id, supervision_generation, origin_evaluation_id,
                parent_thread_id, thread_group_id, completion_contract_json,
                result_text, result_event_id, delivery_status, delivery_event_id,
                created_at, updated_at)
               SELECT response_annotations, id, revision, generation, agent_id, context_id, session_id,
                      initiating_principal_id, root_turn_id, kind, status, control_state,
                      executor_kind, executor_id, target_id, lifetime, supervisor_kind,
                      supervisor_id, supervision_generation, origin_evaluation_id,
                      parent_thread_id, thread_group_id, completion_contract_json,
                      result_text, result_event_id, delivery_status, delivery_event_id,
                      created_at, updated_at
               FROM threads"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE threads").execute(&mut *tx).await?;
        sqlx::query("ALTER TABLE threads_supervisor_migration RENAME TO threads")
            .execute(&mut *tx)
            .await?;
        for statement in [
            r#"CREATE INDEX idx_threads_context_status
               ON threads(context_id, status, updated_at DESC)"#,
            r#"CREATE INDEX idx_threads_session_delivery
               ON threads(session_id, delivery_status, updated_at)"#,
            r#"CREATE INDEX idx_threads_session_status
               ON threads(session_id, status, updated_at DESC)"#,
            r#"CREATE INDEX idx_threads_supervisor
               ON threads(supervisor_kind, supervisor_id, status, updated_at DESC)"#,
            r#"CREATE INDEX idx_threads_group
               ON threads(thread_group_id, status, updated_at DESC)"#,
        ] {
            sqlx::query(statement).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    }
    .await;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&mut *connection)
        .await?;
    migration?;

    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await?;
    if !violations.is_empty() {
        return Err(format!(
            "Thread supervisor 领域迁移后发现 {} 条外键违规",
            violations.len()
        )
        .into());
    }
    Ok(())
}

/// Upgrade only unfinished legacy attached work. Historical terminal rows keep
/// their Evaluation owner as immutable audit evidence; live work follows the
/// parent Thread generation that can actually continue across activations.
pub(super) async fn migrate_attached_supervision_to_parent_threads(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        r#"UPDATE threads AS child
           SET supervisor_kind = 'thread',
               supervisor_id = child.parent_thread_id,
               supervision_generation = (
                   SELECT parent.generation FROM threads AS parent
                   WHERE parent.id = child.parent_thread_id
               )
           WHERE child.lifetime = 'attached'
             AND child.status = 'open'
             AND child.supervisor_kind = 'evaluation'
             AND child.parent_thread_id IS NOT NULL
             AND EXISTS (
                 SELECT 1 FROM threads AS parent
                 WHERE parent.id = child.parent_thread_id
             )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"UPDATE thread_groups AS grouped
           SET supervisor_kind = 'thread',
               supervisor_id = (
                   SELECT child.supervisor_id
                   FROM thread_group_members AS member
                   JOIN threads AS child ON child.id = member.thread_id
                   WHERE member.group_id = grouped.id
                     AND child.supervisor_kind = 'thread'
                   ORDER BY member.ordinal
                   LIMIT 1
               ),
               generation = (
                   SELECT child.supervision_generation
                   FROM thread_group_members AS member
                   JOIN threads AS child ON child.id = member.thread_id
                   WHERE member.group_id = grouped.id
                     AND child.supervisor_kind = 'thread'
                   ORDER BY member.ordinal
                   LIMIT 1
               )
           WHERE grouped.status = 'open'
             AND grouped.supervisor_kind = 'evaluation'
             AND EXISTS (
                 SELECT 1
                 FROM thread_group_members AS member
                 JOIN threads AS child ON child.id = member.thread_id
                 WHERE member.group_id = grouped.id
                   AND child.supervisor_kind = 'thread'
             )"#,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// A Thread may move from a parent-Thread-owned Group to an Objective-owned
/// Group. The old membership is historical supervision evidence, so uniqueness
/// applies only to the currently pending membership rather than to every row
/// ever written for the Thread.
pub(super) async fn migrate_thread_group_member_history(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let table_sql = sqlx::query_scalar::<_, String>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'thread_group_members'",
    )
    .fetch_optional(pool)
    .await?
    .unwrap_or_default();
    if table_sql.is_empty() || !table_sql.contains("thread_id TEXT NOT NULL UNIQUE") {
        return Ok(());
    }

    let mut connection = pool.acquire().await?;
    sqlx::query("PRAGMA foreign_keys = OFF")
        .execute(&mut *connection)
        .await?;
    let migration = async {
        let mut tx = connection.begin().await?;
        sqlx::query("ALTER TABLE thread_group_members RENAME TO thread_group_members_legacy")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE TABLE thread_group_members (
                group_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                required INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'pending',
                outcome_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(group_id, ordinal),
                UNIQUE(group_id, thread_id),
                FOREIGN KEY(group_id) REFERENCES thread_groups(id) ON DELETE CASCADE,
                FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
            )"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO thread_group_members
               (group_id, thread_id, ordinal, required, status, outcome_id, created_at, updated_at)
               SELECT group_id, thread_id, ordinal, required, status, outcome_id, created_at, updated_at
               FROM thread_group_members_legacy"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DROP TABLE thread_group_members_legacy")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r#"CREATE INDEX idx_thread_group_members_group_status
               ON thread_group_members(group_id, status, ordinal)"#,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"CREATE UNIQUE INDEX idx_thread_group_members_pending_thread
               ON thread_group_members(thread_id) WHERE status = 'pending'"#,
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    }
    .await;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&mut *connection)
        .await?;
    migration?;

    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await?;
    if !violations.is_empty() {
        return Err(format!(
            "Thread Group 成员迁移后发现 {} 条外键违规",
            violations.len()
        )
        .into());
    }
    Ok(())
}

/// SQLite cannot widen a CHECK constraint in place. Preserve every Timer row
/// while adding Runtime-owned Delivery Flush and bounded Thread Wait kinds.
/// Runtime timers have no inbound foreign keys, so rebuilding only this table
/// is sufficient and remains transactional.
pub(super) async fn migrate_runtime_timer_bounded_wait_kinds(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let table_sql = sqlx::query_scalar::<_, Option<String>>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_timers'",
    )
    .fetch_one(pool)
    .await?
    .unwrap_or_default();
    if table_sql.contains("'delivery_flush'") && table_sql.contains("'thread_wait'") {
        return Ok(());
    }

    let mut tx = pool.begin().await?;
    sqlx::query("ALTER TABLE runtime_timers RENAME TO runtime_timers_legacy")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"CREATE TABLE runtime_timers (
            id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL CHECK(generation >= 0),
            kind TEXT NOT NULL CHECK(kind IN ('schedule', 'objective_wait', 'objective_lease', 'background_wake', 'thread_wait', 'activation_lease', 'delivery_flush')),
            owner_id TEXT NOT NULL,
            due_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending', 'claimed', 'fired', 'cancelled')),
            payload_json TEXT NOT NULL,
            claimed_by TEXT,
            claim_expires_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            fired_at TEXT
        )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO runtime_timers
           (id, generation, kind, owner_id, due_at, status, payload_json,
            claimed_by, claim_expires_at, last_error, created_at, updated_at, fired_at)
           SELECT id, generation, kind, owner_id, due_at, status, payload_json,
                  claimed_by, claim_expires_at, last_error, created_at, updated_at, fired_at
           FROM runtime_timers_legacy"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DROP TABLE runtime_timers_legacy")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "CREATE INDEX idx_runtime_timers_due ON runtime_timers(status, due_at, claim_expires_at, id)",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "CREATE INDEX idx_runtime_timers_owner ON runtime_timers(kind, owner_id, generation)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// SQLite cannot widen the pending-kind CHECK in place. Program Values add a
/// parent Plan waiting on a durable child Plan, so preserve every existing row
/// while rebuilding only this internal authority table.
pub(super) async fn migrate_plan_execution_program_wait_kind(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let table_sql = sqlx::query_scalar::<_, Option<String>>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plan_executions'",
    )
    .fetch_one(pool)
    .await?
    .unwrap_or_default();
    if table_sql.contains("'plan_execution'") {
        return Ok(());
    }

    let mut tx = pool.begin().await?;
    sqlx::query("ALTER TABLE plan_executions RENAME TO plan_executions_legacy")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"CREATE TABLE plan_executions (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            activation_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            initiating_principal_id TEXT,
            tool_call_id TEXT NOT NULL,
            objective_id TEXT,
            objective_evaluation_id TEXT,
            harness_id TEXT,
            harness_version TEXT,
            source_artifact_hash TEXT NOT NULL,
            ir_schema_version INTEGER NOT NULL CHECK(ir_schema_version >= 1),
            program_json TEXT NOT NULL,
            state_json TEXT NOT NULL,
            budget_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (
                'queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'
            )),
            pending_kind TEXT CHECK(pending_kind IN (
                'execution_job', 'action_group', 'evaluation', 'plan_execution'
            )),
            pending_id TEXT,
            claimed_by TEXT,
            claim_token TEXT,
            lease_expires_at TEXT,
            result_json TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(activation_id, tool_call_id),
            FOREIGN KEY(activation_id) REFERENCES thread_activations(id) ON DELETE CASCADE,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            CHECK((status = 'waiting' AND pending_kind IS NOT NULL AND pending_id IS NOT NULL)
               OR (status <> 'waiting' AND pending_kind IS NULL AND pending_id IS NULL))
        )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO plan_executions
           (id, revision, activation_id, thread_id, agent_id, context_id, session_id,
            initiating_principal_id, tool_call_id, objective_id, objective_evaluation_id,
            harness_id, harness_version, source_artifact_hash, ir_schema_version,
            program_json, state_json, budget_json, status, pending_kind, pending_id,
            claimed_by, claim_token, lease_expires_at, result_json, error,
            created_at, updated_at, finished_at)
           SELECT id, revision, activation_id, thread_id, agent_id, context_id, session_id,
                  initiating_principal_id, tool_call_id, objective_id, objective_evaluation_id,
                  harness_id, harness_version, source_artifact_hash, ir_schema_version,
                  program_json, state_json, budget_json, status, pending_kind, pending_id,
                  claimed_by, claim_token, lease_expires_at, result_json, error,
                  created_at, updated_at, finished_at
             FROM plan_executions_legacy"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DROP TABLE plan_executions_legacy")
        .execute(&mut *tx)
        .await?;
    for statement in [
        "CREATE INDEX idx_plan_executions_queue ON plan_executions(status, lease_expires_at, created_at, id)",
        "CREATE INDEX idx_plan_executions_context_status ON plan_executions(context_id, status, updated_at DESC)",
        "CREATE INDEX idx_plan_executions_pending ON plan_executions(pending_kind, pending_id) WHERE status = 'waiting'",
        "CREATE INDEX idx_plan_executions_wait_kind ON plan_executions(pending_kind, updated_at DESC, id) WHERE status = 'waiting'",
        r#"CREATE TRIGGER plan_executions_terminal_status_is_irreversible
           BEFORE UPDATE OF status ON plan_executions
           WHEN OLD.status IN ('succeeded', 'failed', 'cancelled')
                AND NEW.status <> OLD.status
           BEGIN
             SELECT RAISE(ABORT, 'plan execution terminal status is irreversible');
           END"#,
    ] {
        sqlx::query(statement).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// SQLite cannot widen a CHECK constraint in place. Rebuild only the Schedule
/// owner table and its reverse dependency index so pre-Phase-4 databases can
/// persist `paused` without dropping either the Schedule rows or dependency
/// routing. The whole migration is transactional.
pub(super) async fn migrate_schedule_paused_status(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let table_sql = sqlx::query_scalar::<_, Option<String>>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedules'",
    )
    .fetch_one(pool)
    .await?
    .unwrap_or_default();
    if table_sql.contains("'paused'") {
        return Ok(());
    }

    let mut tx = pool.begin().await?;
    sqlx::query("DROP TABLE IF EXISTS schedule_dependencies_migration")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"CREATE TEMP TABLE schedule_dependencies_migration AS
           SELECT schedule_id, dependency_thread_id
           FROM schedule_dependencies"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DROP TABLE schedule_dependencies")
        .execute(&mut *tx)
        .await?;
    sqlx::query("ALTER TABLE schedules RENAME TO schedules_legacy")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"CREATE TABLE schedules (
            id TEXT PRIMARY KEY,
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
            thread_id TEXT NOT NULL,
            source_turn_id TEXT NOT NULL,
            intent TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'paused', 'dispatched', 'completed', 'cancelled')),
            not_before TEXT,
            interval_seconds INTEGER CHECK(interval_seconds IS NULL OR interval_seconds > 0),
            dependency_thread_ids_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO schedules
           (id, revision, thread_id, source_turn_id, intent, status, not_before,
            interval_seconds, dependency_thread_ids_json, created_at, updated_at)
           SELECT id, revision, thread_id, source_turn_id, intent, status, not_before,
                  interval_seconds, dependency_thread_ids_json, created_at, updated_at
           FROM schedules_legacy"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DROP TABLE schedules_legacy")
        .execute(&mut *tx)
        .await?;
    sqlx::query("CREATE INDEX idx_schedules_due ON schedules(status, not_before, created_at)")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"CREATE TRIGGER schedules_terminal_status_is_irreversible
           BEFORE UPDATE OF status ON schedules
           WHEN OLD.status IN ('completed', 'cancelled') AND NEW.status <> OLD.status
           BEGIN
               SELECT RAISE(ABORT, 'scheduled intent terminal status is irreversible');
           END"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"CREATE TABLE schedule_dependencies (
            schedule_id TEXT NOT NULL,
            dependency_thread_id TEXT NOT NULL,
            PRIMARY KEY(schedule_id, dependency_thread_id),
            FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
            FOREIGN KEY(dependency_thread_id) REFERENCES threads(id) ON DELETE CASCADE
        )"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "CREATE INDEX idx_schedule_dependencies_thread ON schedule_dependencies(dependency_thread_id, schedule_id)",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO schedule_dependencies
           (schedule_id, dependency_thread_id)
           SELECT schedule_id, dependency_thread_id
           FROM schedule_dependencies_migration"#,
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("DROP TABLE schedule_dependencies_migration")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn backfill_objective_status_reasons(
    pool: &SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let events = sqlx::query(
        "SELECT payload FROM events WHERE type = 'objective_control' AND topic = 'objective/updated' ORDER BY timestamp",
    )
    .fetch_all(pool)
    .await?;
    for row in events {
        let payload = serde_json::from_str::<JsonValue>(&row.get::<String, _>("payload"))?;
        let Some(objective_id) = payload.get("objective_id").and_then(JsonValue::as_str) else {
            continue;
        };
        let Some(reason) = payload.get("reason").and_then(JsonValue::as_str) else {
            continue;
        };
        sqlx::query("UPDATE objectives SET status_reason = ? WHERE id = ?")
            .bind(reason)
            .bind(objective_id)
            .execute(pool)
            .await?;
    }
    Ok(())
}
