//! Shared, transaction-local Session Lane projection. SQL adapters instantiate
//! this recipe with their own concrete database; no second message body store.

pub(crate) const SESSION_LANE_PAYLOAD_MIGRATION: &str = "20261205_02_session_lane_payloads";

type RewrittenRequest = (String, String);
type PayloadRewrite = (bool, Option<RewrittenRequest>);
type PendingPayloadUpdate<T> = (String, String, T, Option<RewrittenRequest>);

/// Upgrades a persisted legacy `discussion` event payload in-place to the
/// canonical `lane` representation, recomputing `session_io.request_fingerprint`
/// when `session_io.request.discussion` was rewritten.
/// Returns `(payload_changed, Option<(client_message_id, updated_request_fingerprint)>)`.
fn rewrite_legacy_discussion_event_payload(
    payload: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<PayloadRewrite, Box<dyn std::error::Error + Send + Sync>> {
    let mut changed = false;
    if let Some(legacy_discussion) = payload.remove("discussion") {
        payload
            .entry("lane".to_string())
            .or_insert(legacy_discussion);
        changed = true;
    }
    let principal = payload
        .get("principal_id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let mut updated_request = None;
    if let Some(io) = payload
        .get_mut("session_io")
        .and_then(serde_json::Value::as_object_mut)
    {
        let mut request_rewritten = false;
        if let Some(request) = io
            .get_mut("request")
            .and_then(serde_json::Value::as_object_mut)
        {
            if let Some(legacy_discussion) = request.remove("discussion") {
                request
                    .entry("lane".to_string())
                    .or_insert(legacy_discussion);
                request_rewritten = true;
                changed = true;
            }
        }
        if request_rewritten {
            if let (Some(principal_id), Some(request_val)) =
                (principal.as_deref(), io.get("request"))
            {
                let parsed: crate::session_io::Request =
                    serde_json::from_value(request_val.clone())?;
                let next_fp = parsed.fingerprint(principal_id);
                io.insert(
                    "request_fingerprint".to_string(),
                    serde_json::Value::String(next_fp.clone()),
                );
                updated_request = Some((parsed.client_message_id, next_fp));
            }
        }
    }
    Ok((changed, updated_request))
}

pub(crate) async fn migrate_session_lane_payloads_sqlite(
    pool: &sqlx::SqlitePool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const BATCH_SIZE: i64 = 200;
    let already_applied =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
            .bind(SESSION_LANE_PAYLOAD_MIGRATION)
            .fetch_one(pool)
            .await?;
    if already_applied > 0 {
        return Ok(());
    }
    let mut cursor: Option<(String, String, i64)> = None;
    loop {
        let rows: Vec<(String, String, i64, String, String)> = match &cursor {
            None => {
                sqlx::query_as(
                    "SELECT session_id, lane_id, rowid, id, payload \
                     FROM events \
                     WHERE lane_id IS NOT NULL AND session_id IS NOT NULL \
                     ORDER BY session_id ASC, lane_id ASC, rowid ASC \
                     LIMIT ?",
                )
                .bind(BATCH_SIZE)
                .fetch_all(pool)
                .await?
            }
            Some((last_session, last_lane, last_rowid)) => {
                sqlx::query_as(
                    "SELECT session_id, lane_id, rowid, id, payload \
                     FROM events \
                     WHERE lane_id IS NOT NULL AND session_id IS NOT NULL \
                       AND (session_id, lane_id, rowid) > (?, ?, ?) \
                     ORDER BY session_id ASC, lane_id ASC, rowid ASC \
                     LIMIT ?",
                )
                .bind(last_session)
                .bind(last_lane)
                .bind(*last_rowid)
                .bind(BATCH_SIZE)
                .fetch_all(pool)
                .await?
            }
        };
        if rows.is_empty() {
            break;
        }
        let mut updates = Vec::<PendingPayloadUpdate<String>>::new();
        for (session_id, lane_id, rowid, id, raw_payload) in &rows {
            cursor = Some((session_id.clone(), lane_id.clone(), *rowid));
            if !raw_payload.contains("\"discussion\"") {
                continue;
            }
            if let Ok(serde_json::Value::Object(mut map)) =
                serde_json::from_str::<serde_json::Value>(raw_payload)
            {
                let (changed, next_req) = rewrite_legacy_discussion_event_payload(&mut map)?;
                if changed {
                    let encoded = serde_json::to_string(&serde_json::Value::Object(map))?;
                    updates.push((session_id.clone(), id.clone(), encoded, next_req));
                }
            }
        }
        if !updates.is_empty() {
            let mut tx = pool.begin().await?;
            for (session_id, event_id, encoded_payload, next_req) in updates {
                sqlx::query("UPDATE events SET payload = ? WHERE id = ?")
                    .bind(&encoded_payload)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                if let Some((client_message_id, fp)) = next_req {
                    sqlx::query(
                        "UPDATE session_message_requests \
                         SET request_fingerprint = ? \
                         WHERE session_id = ? AND client_message_id = ? AND event_id = ?",
                    )
                    .bind(&fp)
                    .bind(&session_id)
                    .bind(&client_message_id)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            tx.commit().await?;
        }
        if (rows.len() as i64) < BATCH_SIZE {
            break;
        }
    }
    sqlx::query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .bind(SESSION_LANE_PAYLOAD_MIGRATION)
        .bind(chrono::Utc::now().to_rfc3339())
        .execute(pool)
        .await?;
    Ok(())
}

pub(crate) async fn migrate_session_lane_payloads_postgres(
    pool: &sqlx::PgPool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const BATCH_SIZE: i64 = 200;
    let mut cursor: Option<(String, String, i64)> = None;
    loop {
        let rows: Vec<(String, String, i64, String, serde_json::Value)> = match &cursor {
            None => {
                sqlx::query_as(
                    "SELECT session_id, lane_id, sequence, id, payload \
                     FROM events \
                     WHERE lane_id IS NOT NULL AND session_id IS NOT NULL \
                     ORDER BY session_id ASC, lane_id ASC, sequence ASC \
                     LIMIT $1",
                )
                .bind(BATCH_SIZE)
                .fetch_all(pool)
                .await?
            }
            Some((last_session, last_lane, last_seq)) => {
                sqlx::query_as(
                    "SELECT session_id, lane_id, sequence, id, payload \
                     FROM events \
                     WHERE lane_id IS NOT NULL AND session_id IS NOT NULL \
                       AND (session_id, lane_id, sequence) > ($1, $2, $3) \
                     ORDER BY session_id ASC, lane_id ASC, sequence ASC \
                     LIMIT $4",
                )
                .bind(last_session)
                .bind(last_lane)
                .bind(*last_seq)
                .bind(BATCH_SIZE)
                .fetch_all(pool)
                .await?
            }
        };
        if rows.is_empty() {
            break;
        }
        let mut updates = Vec::<PendingPayloadUpdate<serde_json::Value>>::new();
        for (session_id, lane_id, sequence, id, payload_val) in rows.iter() {
            cursor = Some((session_id.clone(), lane_id.clone(), *sequence));
            if let serde_json::Value::Object(mut map) = payload_val.clone() {
                let (changed, next_req) = rewrite_legacy_discussion_event_payload(&mut map)?;
                if changed {
                    updates.push((
                        session_id.clone(),
                        id.clone(),
                        serde_json::Value::Object(map),
                        next_req,
                    ));
                }
            }
        }
        if !updates.is_empty() {
            let mut tx = pool.begin().await?;
            for (session_id, event_id, encoded_payload, next_req) in updates {
                sqlx::query("UPDATE events SET payload = $1 WHERE id = $2")
                    .bind(&encoded_payload)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                if let Some((client_message_id, fp)) = next_req {
                    sqlx::query(
                        "UPDATE session_message_requests \
                         SET request_fingerprint = $1 \
                         WHERE session_id = $2 AND client_message_id = $3 AND event_id = $4",
                    )
                    .bind(&fp)
                    .bind(&session_id)
                    .bind(&client_message_id)
                    .bind(&event_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            tx.commit().await?;
        }
        if (rows.len() as i64) < BATCH_SIZE {
            break;
        }
    }
    Ok(())
}

pub(crate) const TABLES: &[&str] = &[
    "CREATE INDEX IF NOT EXISTS idx_session_main_message_requests ON session_message_requests
       (session_id,created_at DESC,event_id DESC) WHERE lane_id IS NULL",
    "CREATE TABLE IF NOT EXISTS session_lanes (
       session_id TEXT NOT NULL, id TEXT NOT NULL,
       principal_id TEXT NOT NULL, context_id TEXT NOT NULL,
       source_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
       source_key TEXT NOT NULL, title TEXT NOT NULL, preview TEXT NOT NULL, locator_json TEXT NOT NULL,
       main_visible INTEGER NOT NULL CHECK(main_visible IN (0,1)),
       created_at_micros BIGINT NOT NULL, PRIMARY KEY(session_id,id))",
    "CREATE INDEX IF NOT EXISTS idx_lane_source_page ON session_lanes
       (session_id,principal_id,source_key,created_at_micros DESC,id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_lane_operator_source_page ON session_lanes
       (session_id,source_key,created_at_micros DESC,id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_lane_session_page ON session_lanes
       (session_id,principal_id,created_at_micros DESC,id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_lane_operator_session_page ON session_lanes
       (session_id,created_at_micros DESC,id DESC)",
    "CREATE TABLE IF NOT EXISTS session_lane_roots (
       session_id TEXT NOT NULL, root_turn_id TEXT NOT NULL,
       lane_id TEXT NOT NULL, principal_id TEXT NOT NULL,
       context_id TEXT NOT NULL, input_bytes_bound BIGINT NOT NULL CHECK(input_bytes_bound >= 0), main_visible INTEGER NOT NULL CHECK(main_visible IN (0,1)),
       PRIMARY KEY(session_id,root_turn_id),
       FOREIGN KEY(session_id,lane_id) REFERENCES session_lanes(session_id,id) ON DELETE CASCADE)",
    "CREATE INDEX IF NOT EXISTS idx_lane_roots_scope ON session_lane_roots(session_id,lane_id,root_turn_id)",
    "CREATE INDEX IF NOT EXISTS idx_lane_timeline_page ON session_message_timeline
       (session_id,lane_id,visible_at_micros DESC,entry_id DESC)
       WHERE lane_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_lane_timeline_text_page ON session_message_timeline
       (session_id,lane_id,visible_at_micros DESC,entry_id DESC)
       WHERE lane_id IS NOT NULL AND metadata_only = 0",
    "CREATE INDEX IF NOT EXISTS idx_main_timeline_page ON session_message_timeline
       (session_id,visible_at_micros DESC,entry_id DESC)
       WHERE main_visible = 1",
    "CREATE INDEX IF NOT EXISTS idx_main_timeline_text_page ON session_message_timeline
       (session_id,visible_at_micros DESC,entry_id DESC)
       WHERE main_visible = 1 AND metadata_only = 0",
];

// A child Thread's native supervisor, not a client label, inherits the route.
// Each edge is projected when created, so a deep tree never becomes a history
// traversal on a message read. The joins are exact primary-key lookups.
pub(crate) const INHERITED_ROUTE: &str = "
    SELECT NEW.session_id, NEW.root_turn_id, route.lane_id,
           route.principal_id, route.context_id, MAX(route.input_bytes_bound), route.main_visible
    FROM session_lane_roots route
    WHERE route.session_id = NEW.session_id
      AND route.context_id = NEW.context_id
      AND route.principal_id = NEW.initiating_principal_id
      AND route.root_turn_id IN (
        SELECT root_turn_id FROM threads WHERE id = NEW.parent_thread_id
          AND session_id = NEW.session_id AND context_id = NEW.context_id
          AND initiating_principal_id = NEW.initiating_principal_id
        UNION ALL
        SELECT root_turn_id FROM thread_activations WHERE id = NEW.origin_evaluation_id
          AND session_id = NEW.session_id AND context_id = NEW.context_id
          AND initiating_principal_id = NEW.initiating_principal_id
        UNION ALL
        SELECT COALESCE(source.root_turn_id, source.id) FROM objectives objective
          JOIN events source ON source.id = objective.source_event_id
          WHERE objective.id = NEW.supervisor_id AND NEW.supervisor_kind = 'objective'
          AND objective.coordinator_session_id = NEW.session_id AND objective.context_id = NEW.context_id
          AND objective.initiating_principal_id = NEW.initiating_principal_id
      ) GROUP BY route.lane_id,route.principal_id,route.context_id,route.main_visible";

macro_rules! lane_migration {
    ($database:ty, $sqlite:literal) => {
        async fn migrate_session_lanes(
            pool: &sqlx::Pool<$database>,
        ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            // 1. Drop legacy discussion triggers and indexes before renaming columns/tables
            // so SQLite/PostgreSQL ALTER TABLE RENAME succeeds atomically on existing DBs.
            if $sqlite {
                sqlx::query("DROP TRIGGER IF EXISTS project_thread_discussion").execute(pool).await?;
            } else {
                sqlx::query("DROP TRIGGER IF EXISTS project_thread_discussion ON threads").execute(pool).await?;
                sqlx::query("DROP FUNCTION IF EXISTS project_thread_discussion()").execute(pool).await?;
            }
            for legacy_index in [
                "idx_session_main_message_requests",
                "idx_discussion_source_page",
                "idx_discussion_operator_source_page",
                "idx_discussion_roots_scope",
                "idx_discussion_timeline_page",
                "idx_discussion_timeline_text_page",
                "idx_events_discussion_page",
            ] {
                sqlx::query(&format!("DROP INDEX IF EXISTS {legacy_index}")).execute(pool).await?;
            }

            // 2. Ensure events.main_presentation precedes events.lane_id (matching the
            // canonical column order of all pre-Session-Lane SQLite/Postgres databases),
            // and rename legacy discussion_id -> lane_id or add lane_id on existing tables.
            if $sqlite {
                if sqlx::query_scalar::<_, String>("SELECT name FROM pragma_table_info('events') WHERE name = 'main_presentation' LIMIT 1").fetch_optional(pool).await?.is_none() {
                    sqlx::query("ALTER TABLE events ADD COLUMN main_presentation INTEGER NOT NULL DEFAULT 1").execute(pool).await?;
                }
            } else {
                sqlx::query("ALTER TABLE events ADD COLUMN IF NOT EXISTS main_presentation INTEGER NOT NULL DEFAULT 1").execute(pool).await?;
            }
            for (table, old_col, new_col, def) in [
                ("session_message_timeline", "discussion_id", "lane_id", "TEXT"),
                ("session_message_requests", "discussion_id", "lane_id", "TEXT"),
                ("events", "discussion_id", "lane_id", "TEXT"),
            ] {
                if $sqlite {
                    let has_new = sqlx::query_scalar::<_, String>(&format!(
                        "SELECT name FROM pragma_table_info('{table}') WHERE name = '{new_col}' LIMIT 1"
                    )).fetch_optional(pool).await?.is_some();
                    if !has_new {
                        let has_old = sqlx::query_scalar::<_, String>(&format!(
                            "SELECT name FROM pragma_table_info('{table}') WHERE name = '{old_col}' LIMIT 1"
                        )).fetch_optional(pool).await?.is_some();
                        if has_old {
                            sqlx::query(&format!("ALTER TABLE {table} RENAME COLUMN {old_col} TO {new_col}")).execute(pool).await?;
                        } else {
                            sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN {new_col} {def}")).execute(pool).await?;
                        }
                    }
                } else {
                    let has_new = sqlx::query_scalar::<_, String>(
                        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2 LIMIT 1"
                    ).bind(table).bind(new_col).fetch_optional(pool).await?.is_some();
                    if !has_new {
                        let has_old = sqlx::query_scalar::<_, String>(
                            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2 LIMIT 1"
                        ).bind(table).bind(old_col).fetch_optional(pool).await?.is_some();
                        if has_old {
                            sqlx::query(&format!("ALTER TABLE {table} RENAME COLUMN {old_col} TO {new_col}")).execute(pool).await?;
                        } else {
                            sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {new_col} {def}")).execute(pool).await?;
                        }
                    }
                }
            }

            // Ensure session_message_timeline.main_visible exists (added after lane_id/discussion_id).
            if $sqlite {
                if sqlx::query_scalar::<_, String>("SELECT name FROM pragma_table_info('session_message_timeline') WHERE name = 'main_visible' LIMIT 1").fetch_optional(pool).await?.is_none() {
                    sqlx::query("ALTER TABLE session_message_timeline ADD COLUMN main_visible INTEGER NOT NULL DEFAULT 1 CHECK(main_visible IN (0,1))").execute(pool).await?;
                }
            } else {
                sqlx::query("ALTER TABLE session_message_timeline ADD COLUMN IF NOT EXISTS main_visible INTEGER NOT NULL DEFAULT 1 CHECK(main_visible IN (0,1))").execute(pool).await?;
            }

            // 3. Losslessly rename legacy session_discussions / session_discussion_roots tables if present.
            if $sqlite {
                let has_new_lanes = sqlx::query_scalar::<_, String>(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_lanes' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if !has_new_lanes {
                    let has_old_discussions = sqlx::query_scalar::<_, String>(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_discussions' LIMIT 1"
                    ).fetch_optional(pool).await?.is_some();
                    if has_old_discussions {
                        sqlx::query("ALTER TABLE session_discussions RENAME TO session_lanes").execute(pool).await?;
                    }
                }
                let has_new_roots = sqlx::query_scalar::<_, String>(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_lane_roots' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if !has_new_roots {
                    let has_old_roots = sqlx::query_scalar::<_, String>(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_discussion_roots' LIMIT 1"
                    ).fetch_optional(pool).await?.is_some();
                    if has_old_roots {
                        sqlx::query("ALTER TABLE session_discussion_roots RENAME TO session_lane_roots").execute(pool).await?;
                    }
                }
                let roots_has_old_col = sqlx::query_scalar::<_, String>(
                    "SELECT name FROM pragma_table_info('session_lane_roots') WHERE name = 'discussion_id' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if roots_has_old_col {
                    sqlx::query("ALTER TABLE session_lane_roots RENAME COLUMN discussion_id TO lane_id").execute(pool).await?;
                }
            } else {
                let has_new_lanes = sqlx::query_scalar::<_, String>(
                    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'session_lanes' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if !has_new_lanes {
                    let has_old_discussions = sqlx::query_scalar::<_, String>(
                        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'session_discussions' LIMIT 1"
                    ).fetch_optional(pool).await?.is_some();
                    if has_old_discussions {
                        sqlx::query("ALTER TABLE session_discussions RENAME TO session_lanes").execute(pool).await?;
                    }
                }
                let has_new_roots = sqlx::query_scalar::<_, String>(
                    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'session_lane_roots' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if !has_new_roots {
                    let has_old_roots = sqlx::query_scalar::<_, String>(
                        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'session_discussion_roots' LIMIT 1"
                    ).fetch_optional(pool).await?.is_some();
                    if has_old_roots {
                        sqlx::query("ALTER TABLE session_discussion_roots RENAME TO session_lane_roots").execute(pool).await?;
                    }
                }
                let roots_has_old_col = sqlx::query_scalar::<_, String>(
                    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'session_lane_roots' AND column_name = 'discussion_id' LIMIT 1"
                ).fetch_optional(pool).await?.is_some();
                if roots_has_old_col {
                    sqlx::query("ALTER TABLE session_lane_roots RENAME COLUMN discussion_id TO lane_id").execute(pool).await?;
                }
            }

            // 4. Create tables and indexes idempotently.
            let topics = crate::sdk::conversation_event_topics().iter().map(|topic| format!("'{topic}'")).collect::<Vec<_>>().join(",");
            let keys = if $sqlite { "session_id" } else { "session_id,sequence" };
            let expected_conv_index_sql = format!(
                "CREATE INDEX idx_events_main_conversation ON events({keys}) WHERE main_presentation = 1 AND topic IN ({topics})"
            );
            {
                let mut conv_idx_conn = pool.acquire().await?;
                if $sqlite {
                    let existing_conv_index_sql: Option<String> = sqlx::query_scalar(
                        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_main_conversation'",
                    )
                    .persistent(false)
                    .fetch_optional(&mut *conv_idx_conn)
                    .await?
                    .flatten();
                    if let Some(existing) = existing_conv_index_sql {
                        if existing.trim() != expected_conv_index_sql {
                            sqlx::query("DROP INDEX IF EXISTS idx_events_main_conversation")
                                .persistent(false)
                                .execute(&mut *conv_idx_conn)
                                .await?;
                        }
                    }
                } else {
                    let existing_conv_index_def: Option<String> = sqlx::query_scalar(
                        "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'events' AND indexname = 'idx_events_main_conversation'",
                    )
                    .persistent(false)
                    .fetch_optional(&mut *conv_idx_conn)
                    .await?
                    .flatten();
                    if let Some(def) = existing_conv_index_def {
                        if !crate::sdk::conversation_event_topics()
                            .iter()
                            .all(|topic| def.contains(&format!("'{topic}'")))
                        {
                            sqlx::query("DROP INDEX IF EXISTS idx_events_main_conversation")
                                .persistent(false)
                                .execute(&mut *conv_idx_conn)
                                .await?;
                        }
                    }
                }
                sqlx::query(&format!("CREATE INDEX IF NOT EXISTS idx_events_main_conversation ON events({keys}) WHERE main_presentation = 1 AND topic IN ({topics})"))
                    .persistent(false)
                    .execute(&mut *conv_idx_conn)
                    .await?;
            }
            let keys = if $sqlite { "session_id,lane_id" } else { "session_id,lane_id,sequence" };
            sqlx::query(&format!("CREATE INDEX IF NOT EXISTS idx_events_lane_page ON events({keys}) WHERE lane_id IS NOT NULL")).execute(pool).await?;
            let keys = if $sqlite { "session_id" } else { "session_id,sequence" };
            sqlx::query(&format!("CREATE INDEX IF NOT EXISTS idx_events_main_page ON events({keys}) WHERE main_presentation = 1")).execute(pool).await?;
            for statement in super::lanes::TABLES {
                let statement = if $sqlite { statement.to_string() } else { statement.replace("metadata_only = 0", "NOT metadata_only") };
                sqlx::query(&statement).execute(pool).await?;
            }

            // 5. Install thread route-inheritance trigger.
            let source = super::lanes::INHERITED_ROUTE;
            if $sqlite {
                sqlx::query(&format!(
                    "CREATE TRIGGER IF NOT EXISTS project_thread_lane AFTER INSERT ON threads BEGIN
                     SELECT CASE WHEN (SELECT COUNT(DISTINCT lane_id) FROM ({source})) > 1
                       THEN RAISE(ABORT,'Conflicting lane supervision routes') END;
                     INSERT OR IGNORE INTO session_lane_roots
                       (session_id,root_turn_id,lane_id,principal_id,context_id,input_bytes_bound,main_visible)
                       {source}; END"
                )).execute(pool).await?;
            } else {
                sqlx::query(&format!(
                    "CREATE OR REPLACE FUNCTION project_thread_lane() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                       IF (SELECT COUNT(DISTINCT lane_id) FROM ({source}) inherited) > 1 THEN
                         RAISE EXCEPTION 'Conflicting lane supervision routes';
                       END IF;
                       INSERT INTO session_lane_roots
                         (session_id,root_turn_id,lane_id,principal_id,context_id,input_bytes_bound,main_visible)
                         {source} ON CONFLICT(session_id,root_turn_id) DO NOTHING;
                       RETURN NEW;
                     END $$"
                )).execute(pool).await?;
                sqlx::query("DROP TRIGGER IF EXISTS project_thread_lane ON threads").execute(pool).await?;
                sqlx::query("CREATE TRIGGER project_thread_lane AFTER INSERT ON threads FOR EACH ROW EXECUTE FUNCTION project_thread_lane()").execute(pool).await?;
            }
            Ok(())
        }
    };
}
pub(crate) use lane_migration;

pub(crate) fn scoped_timeline_statement(
    base: &str,
    before: bool,
    scope: &crate::lane::TimelineScope,
    postgres: bool,
    text_only: bool,
) -> String {
    let header = base
        .split("FROM session_message_timeline t")
        .next()
        .expect("timeline select");
    let mut parameter = 0;
    let mut bind = || {
        parameter += 1;
        if postgres {
            format!("${parameter}")
        } else {
            "?".into()
        }
    };
    let session = bind();
    let scope_predicate = match scope {
        crate::lane::TimelineScope::Main => "main_visible = 1".to_string(),
        crate::lane::TimelineScope::Lane { .. } => {
            format!("lane_id = {}", bind())
        }
    };
    let cursor = if before {
        format!(
            " AND (visible_at_micros,entry_id) < ({},{})",
            bind(),
            bind()
        )
    } else {
        String::new()
    };
    let limit = bind();
    let text = if !text_only {
        "TRUE"
    } else if postgres {
        "NOT metadata_only"
    } else {
        "metadata_only = 0"
    };
    let index = if postgres {
        ""
    } else {
        match (scope, text_only) {
            (crate::lane::TimelineScope::Main, true) => " INDEXED BY idx_main_timeline_text_page",
            (crate::lane::TimelineScope::Main, false) => " INDEXED BY idx_main_timeline_page",
            (crate::lane::TimelineScope::Lane { .. }, true) => {
                " INDEXED BY idx_lane_timeline_text_page"
            }
            (crate::lane::TimelineScope::Lane { .. }, false) => {
                " INDEXED BY idx_lane_timeline_page"
            }
        }
    };
    let parents = format!("SELECT * FROM session_message_timeline{index} WHERE {text} AND session_id = {session} AND {scope_predicate}{cursor} ORDER BY visible_at_micros DESC,entry_id DESC LIMIT {limit}");
    let joins = if postgres {
        "JOIN LATERAL (SELECT * FROM events WHERE id = t.source_event_id LIMIT 1) e ON TRUE
         LEFT JOIN LATERAL (SELECT * FROM events WHERE id = t.root_turn_id AND session_id = t.session_id AND id <> e.id LIMIT 1) r ON TRUE"
    } else {
        "JOIN events e ON e.id = t.source_event_id
         LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id"
    };
    format!("{header}FROM ({parents}) t {joins} ORDER BY t.visible_at_micros DESC,t.entry_id DESC")
}

pub(crate) fn lane_text_sql(postgres: bool) -> String {
    let field = |path: &str| {
        if postgres {
            let path = path.replace('.', ",");
            format!("CASE WHEN jsonb_typeof(e.payload#>'{{{path}}}')='string' THEN e.payload#>>'{{{path}}}' END")
        } else {
            format!("CASE WHEN json_type(e.payload,'$.{path}')='text' THEN json_extract(e.payload,'$.{path}') END")
        }
    };
    let kind = field("session_io.request.client_metadata.value.kind.value");
    let platform = field("session_io.request.client_metadata.value.source.value.body.value");
    let dashboard = field("session_io.request.client_metadata.value.body.value");
    let plain = field("text");
    let error = field("error");
    let message = field("message");
    format!("COALESCE(CASE WHEN t.display_kind='input' THEN CASE WHEN ({kind})='morphz.platform-input' THEN ({platform}) WHEN ({kind})='morphz.dashboard-discussion' THEN ({dashboard}) END END,({plain}),({error}),({message}),'')")
}

macro_rules! lane_reads {
    ($database:ty) => {
        async fn read_lane_root_route(pool:&sqlx::Pool<$database>,session:&str,root:&str)
          -> Result<Option<crate::lane::LaneRootRoute>,Box<dyn std::error::Error+Send+Sync>> {
            use sqlx::Row;
            let mut query=sqlx::QueryBuilder::<$database>::new("SELECT lane_id,principal_id,main_visible FROM session_lane_roots WHERE session_id = ");
            query.push_bind(session).push(" AND root_turn_id = ").push_bind(root);
            Ok(query.build().fetch_optional(pool).await?.map(|row|crate::lane::LaneRootRoute {
                lane_id:row.get("lane_id"),principal_id:row.get("principal_id"),main_visible:row.get::<i32,_>("main_visible")!=0,
            }))
        }
        async fn lane_page_budget(pool:&sqlx::Pool<$database>,session:&str,id:&str,before:Option<&super::SessionTimelineCursor>,limit:i64,text_only:bool)
          -> Result<(i64,bool),Box<dyn std::error::Error+Send+Sync>> {
            use sqlx::Row;
            let postgres=stringify!($database).contains("Postgres");
            let mut query=sqlx::QueryBuilder::<$database>::new("SELECT p.entry_id,p.source_event_id,p.root_turn_id,p.visible_at_micros,p.display_kind,p.attempt_id,p.is_final,e.id AS event_id,route.input_bytes_bound AS input_bound,");
            query.push(if postgres {"COALESCE(octet_length(e.payload::text),0)+COALESCE(octet_length(r.payload::text),0)+GREATEST(COALESCE(octet_length(e.payload::text),0),COALESCE(octet_length(r.payload::text),0),COALESCE(route.input_bytes_bound,0))"}else{"COALESCE(length(CAST(e.payload AS BLOB)),0)+COALESCE(length(CAST(r.payload AS BLOB)),0)+MAX(COALESCE(length(CAST(e.payload AS BLOB)),0),COALESCE(length(CAST(r.payload AS BLOB)),0),COALESCE(route.input_bytes_bound,0))"});
            query.push(" AS payload_bytes FROM (SELECT * FROM session_message_timeline");
            if !postgres {query.push(if text_only {" INDEXED BY idx_lane_timeline_text_page"}else{" INDEXED BY idx_lane_timeline_page"});}
            query.push(" WHERE session_id = ").push_bind(session).push(" AND lane_id = ").push_bind(id);
            if text_only {query.push(if postgres {" AND NOT metadata_only"}else{" AND metadata_only = 0"});}
            if let Some(before)=before {query.push(" AND (visible_at_micros,entry_id) < (").push_bind(before.visible_at_micros).push(",").push_bind(&before.entry_id).push(")");}
            query.push(" ORDER BY visible_at_micros DESC,entry_id DESC LIMIT ").push_bind(limit).push(") p LEFT JOIN events e ON e.id=p.source_event_id LEFT JOIN events r ON r.id=p.root_turn_id AND r.id<>e.id AND r.session_id=p.session_id LEFT JOIN session_lane_roots route ON route.session_id=p.session_id AND route.root_turn_id=p.root_turn_id ORDER BY p.visible_at_micros DESC,p.entry_id DESC");
            let rows=query.build().fetch_all(pool).await?;
            let mut total=0_i64;let mut count=0_i64;
            for row in &rows {
                if row.get::<Option<String>,_>("event_id").is_none()||row.get::<Option<i64>,_>("input_bound").is_none(){return Err("Lane timeline has incomplete native input provenance".into())}
                let bytes=row.get::<i64,_>("payload_bytes").saturating_add(16*1024);
                if total.saturating_add(bytes)>crate::lane::MAX_PAGE_BYTES as i64 {
                    if count==0 {return Err(Box::new(crate::lane::PageBudgetBoundary{entry_id:row.get("entry_id"),event_id:row.get("source_event_id"),root_turn_id:row.get("root_turn_id"),visible_at_micros:row.get("visible_at_micros"),display_kind:row.get("display_kind"),attempt_id:row.get("attempt_id"),final_event:row.get("is_final"),content_bytes:bytes}));}
                    break;
                }
                total+=bytes;count+=1;
            }
            Ok((count,count<rows.len() as i64))
        }
        async fn read_lane_chunk(pool:&sqlx::Pool<$database>,session:&str,lane:&str,entry:&str,event:&str,offset:i64)
          -> Result<Option<crate::lane::MessageChunk>,Box<dyn std::error::Error+Send+Sync>> {
            use sqlx::Row;
            let postgres=stringify!($database).contains("Postgres");
            let text=super::lanes::lane_text_sql(postgres);
            let mut query=sqlx::QueryBuilder::<$database>::new(format!("WITH selected AS (SELECT t.entry_id,t.source_event_id,t.root_turn_id,t.visible_at_micros,t.display_kind,{text} AS body FROM session_message_timeline t JOIN events e ON e.id=t.source_event_id WHERE t.session_id = "));
            query.push_bind(session).push(" AND t.lane_id = ").push_bind(lane).push(" AND t.entry_id = ").push_bind(entry).push(" AND t.source_event_id = ").push_bind(event).push(" LIMIT 1) SELECT entry_id,source_event_id,root_turn_id,visible_at_micros,display_kind,");
            query.push(if postgres {"substring(body FROM "}else{"substr(body,"}).push_bind(offset+1).push(if postgres {"::integer FOR 32768)"}else{",32768)"}).push(" AS content,");
            query.push(if postgres {"char_length(body)::bigint"}else{"length(body)"}).push(" AS characters FROM selected");
            let Some(row)=query.build().fetch_optional(pool).await? else {return Ok(None)};
            let characters=row.get::<i64,_>("characters");let text=row.get::<String,_>("content");
            let next=offset+text.chars().count() as i64;
            Ok(Some(crate::lane::MessageChunk{id:row.get("entry_id"),event_id:row.get("source_event_id"),root_id:row.get("root_turn_id"),created_at_micros:row.get("visible_at_micros"),kind:row.get("display_kind"),text,next_offset:(next<characters).then_some(next)}))
        }
        async fn read_lane_descriptors(
            pool: &sqlx::Pool<$database>,
            session: &str,
            principal: Option<&str>,
            source: Option<&str>,
            id: Option<&str>,
            before: Option<&crate::lane::LaneCursor>,
            limit: usize,
        ) -> Result<Vec<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
            use sqlx::Row;
            let mut query = sqlx::QueryBuilder::<$database>::new("SELECT session_id,id,principal_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros FROM session_lanes WHERE session_id = ");
            query.push_bind(session);
            if let Some(principal) = principal { query.push(" AND principal_id = ").push_bind(principal); }
            if let Some(source) = source { query.push(" AND source_key = ").push_bind(source); }
            if let Some(id) = id { query.push(" AND id = ").push_bind(id); }
            if let Some(before) = before { query.push(" AND (created_at_micros,id) < (").push_bind(before.created_at_micros).push(",").push_bind(&before.id).push(")"); }
            query.push(" ORDER BY created_at_micros DESC,id DESC LIMIT ").push_bind(i64::try_from(limit.clamp(1,crate::lane::MAX_PAGE_ROWS + 1))?);
            let rows = query.build().fetch_all(pool).await?;
            rows.into_iter().map(|row| Ok(crate::lane::LaneDescriptor {
                id: row.get("id"),session_id:row.get("session_id"),principal_id:row.get("principal_id"),source_event_id:row.get("source_event_id"),source_key:row.get("source_key"),title:row.get("title"),preview:row.get("preview"),locator:serde_json::from_str(&row.get::<String,_>("locator_json"))?,publish_to_session:row.get::<i32,_>("main_visible") != 0,created_at_micros:row.get("created_at_micros"),
            })).collect()
        }
    };
}
pub(crate) use lane_reads;

macro_rules! lane_projection {
    ($database:ty) => {
        async fn project_event_lane_route(
            tx: &mut sqlx::Transaction<'_, $database>, event: &crate::event::Event,
        ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            use sqlx::Row;
            let Some(session) = event.payload.get("session_id").and_then(serde_json::Value::as_str) else {return Ok(())};
            let Some(root) = event.payload.get("root_turn_id").and_then(serde_json::Value::as_str) else {return Ok(())};
            let mut read = sqlx::QueryBuilder::<$database>::new("SELECT main_visible,lane_id FROM session_lane_roots WHERE session_id = ");
            read.push_bind(session).push(" AND root_turn_id = ").push_bind(root);
            if let Some(row) = read.build().fetch_optional(&mut **tx).await? {
                let mut update = sqlx::QueryBuilder::<$database>::new("UPDATE events SET main_presentation = ");
                update.push_bind(row.get::<i32,_>("main_visible")).push(", lane_id = ").push_bind(row.get::<String,_>("lane_id")).push(" WHERE id = ").push_bind(&event.id);
                update.build().execute(&mut **tx).await?;
            }
            Ok(())
        }
        async fn project_lane_in_transaction(
            tx: &mut sqlx::Transaction<'_, $database>,
            event: &crate::event::Event,
            entry: &super::session_timeline::TimelineMutation,
        ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            use sqlx::Row;
            let mut selected = None;
            if crate::event::is_input_event(event) {
                if let Some(request) = crate::lane::from_event(event)? {
                    let client_id = event.payload.get("client_message_id").and_then(serde_json::Value::as_str).ok_or("Lane input requires a command ID")?;
                    request.validate(client_id)?;
                    let native = event.payload.get("session_io").and_then(|io| {
                        io.pointer("/request/lane").or_else(|| io.pointer("/request/discussion"))
                    })
                        .cloned().map(serde_json::from_value::<crate::lane::LaneInput>).transpose()?;
                    if native.as_ref() != Some(&request) {
                        return Err("Lane route must come from the accepted native Session IO request".into());
                    }
                    let mut claim = sqlx::QueryBuilder::<$database>::new("SELECT 1 FROM session_message_requests WHERE session_id = ");
                    claim.push_bind(&entry.session_id).push(" AND client_message_id = ").push_bind(client_id).push(" AND event_id = ").push_bind(&event.id);
                    if claim.build().fetch_optional(&mut **tx).await?.is_none() {
                        return Err("Lane source requires an atomic message acceptance receipt".into());
                    }
                    let principal = event.payload.get("principal_id").and_then(serde_json::Value::as_str).ok_or("Lane input requires a Principal")?;
                    let context = event.payload.get("context_id").and_then(serde_json::Value::as_str).ok_or("Lane input requires a Context")?;
                    if let Some(source) = request.source.as_ref() {
                        if source.locator.get("kind").and_then(serde_json::Value::as_str) == Some("runtime-event") {
                            let source_id = source.locator.get("event_id").and_then(serde_json::Value::as_str).filter(|value| !value.is_empty() && value.len() <= 512).ok_or("A native message source requires its exact Event identity")?;
                            let mut source_read = sqlx::QueryBuilder::<$database>::new("SELECT 1 FROM events WHERE id = ");
                            source_read.push_bind(source_id).push(" AND session_id = ").push_bind(&entry.session_id);
                            if source_read.build().fetch_optional(&mut **tx).await?.is_none() {
                                return Err("Lane source is unavailable in the authorized Session".into());
                            }
                        }
                        let preview: String = source.text.chars().take(160).collect();
                        let metadata=event.payload.get("session_io").and_then(|io| io.pointer("/request/client_metadata")).cloned().and_then(|value|serde_json::from_value::<crate::session_io::Data>(value).ok());
                        let authored=metadata.as_ref().and_then(|data|match data.get("kind").and_then(crate::session_io::Data::string) {
                            Some("morphz.platform-input")=>data.get("source").and_then(|source|source.get("body")).and_then(crate::session_io::Data::string),
                            Some("morphz.dashboard-discussion")=>data.get("body").and_then(crate::session_io::Data::string),_=>None,
                        }).filter(|text|!text.trim().is_empty()).unwrap_or(&source.title);
                        let title:String=authored.chars().take(120).collect();

                        let mut insert = sqlx::QueryBuilder::<$database>::new("INSERT INTO session_lanes (session_id,id,principal_id,context_id,source_event_id,source_key,title,preview,locator_json,main_visible,created_at_micros) VALUES (");
                        insert.push_bind(&entry.session_id).push(",").push_bind(&request.id).push(",").push_bind(principal).push(",").push_bind(context).push(",").push_bind(&event.id).push(",").push_bind(&source.key).push(",").push_bind(title).push(",").push_bind(preview).push(",").push_bind(serde_json::to_string(&source.locator)?).push(",").push_bind(if request.publish_to_session.unwrap_or(false) { 1_i32 } else { 0_i32 }).push(",").push_bind(entry.visible_at_micros).push(") ON CONFLICT(session_id,id) DO NOTHING");
                        insert.build().execute(&mut **tx).await?;
                    }
                    let mut read = sqlx::QueryBuilder::<$database>::new("SELECT id,principal_id,context_id,source_event_id,main_visible FROM session_lanes WHERE session_id = ");
                    read.push_bind(&entry.session_id).push(" AND id = ").push_bind(&request.id);
                    let row = read.build().fetch_optional(&mut **tx).await?.ok_or("The lane's first input has not been accepted")?;
                    if row.get::<String,_>("principal_id") != principal
                        || row.get::<String,_>("context_id") != context
                        || (request.source.is_some() && row.get::<String,_>("source_event_id") != event.id)
                    {
                        return Err(crate::steering::conflict("Lane identity belongs to another accepted input or Principal"));
                    }
                    selected = Some((request.id, principal.to_owned(), context.to_owned(), row.get::<i32,_>("main_visible"),i64::try_from(serde_json::to_vec(&event.payload)?.len())?));
                }
            }
            // Directed supplements inherit the exact target root. Public
            // output and child work use the same native, transaction-bound map.
            let root = event.payload.get("root_turn_id").and_then(serde_json::Value::as_str).unwrap_or(&entry.root_turn_id);
            let mut read = sqlx::QueryBuilder::<$database>::new("SELECT lane_id,principal_id,context_id,main_visible,input_bytes_bound FROM session_lane_roots WHERE session_id = ");
            read.push_bind(&entry.session_id).push(" AND root_turn_id = ").push_bind(root);
            if let Some(row) = read.build().fetch_optional(&mut **tx).await? {
                let inherited = (row.get::<String,_>("lane_id"),row.get::<String,_>("principal_id"),row.get::<String,_>("context_id"),row.get::<i32,_>("main_visible"),row.get::<i64,_>("input_bytes_bound"));
                if selected.as_ref().is_some_and(|value| (value.0.as_str(),value.1.as_str(),value.2.as_str(),value.3) != (inherited.0.as_str(),inherited.1.as_str(),inherited.2.as_str(),inherited.3)) {
                    return Err(crate::steering::conflict("A directed input cannot move work into another lane"));
                }
                selected = Some(inherited);
            }
            let Some((id,principal,context,visible,_bound)) = selected else { return Ok(()) };
            if event.payload.get("principal_id").and_then(serde_json::Value::as_str).is_some_and(|value| value != principal)
                || event.payload.get("context_id").and_then(serde_json::Value::as_str).is_some_and(|value| value != context)
            {
                return Err("Lane publication has conflicting native provenance".into());
            }
            if crate::event::is_input_event(event) {
                let mut insert = sqlx::QueryBuilder::<$database>::new("INSERT INTO session_lane_roots(session_id,root_turn_id,lane_id,principal_id,context_id,input_bytes_bound,main_visible) VALUES (");
                insert.push_bind(&entry.session_id).push(",").push_bind(&event.id).push(",").push_bind(&id).push(",").push_bind(&principal).push(",").push_bind(&context).push(",").push_bind(i64::try_from(serde_json::to_vec(&event.payload)?.len())?).push(",").push_bind(visible).push(") ON CONFLICT(session_id,root_turn_id) DO NOTHING");
                insert.build().execute(&mut **tx).await?;
                let mut request = sqlx::QueryBuilder::<$database>::new("UPDATE session_message_requests SET lane_id = ");
                request.push_bind(&id).push(" WHERE session_id = ").push_bind(&entry.session_id).push(" AND event_id = ").push_bind(&event.id);
                request.build().execute(&mut **tx).await?;
            }
            let mut visibility = sqlx::QueryBuilder::<$database>::new("UPDATE events SET main_presentation = ");
            visibility.push_bind(visible).push(", lane_id = ").push_bind(&id).push(" WHERE id = ").push_bind(&event.id);
            visibility.build().execute(&mut **tx).await?;
            let mut update = sqlx::QueryBuilder::<$database>::new("UPDATE session_message_timeline SET lane_id = ");
            update.push_bind(&id).push(", main_visible = ").push_bind(visible).push(" WHERE session_id = ").push_bind(&entry.session_id).push(" AND entry_id = ").push_bind(&entry.entry_id);
            update.build().execute(&mut **tx).await?;
            Ok(())
        }
    };
}
pub(crate) use lane_projection;
