use super::{begin_immediate_sqlite_transaction, SqliteStore};
use crate::context::custom::*;
use crate::memory::CustomStore;
use chrono::{DateTime, Utc};
use sqlx::{sqlite::SqliteRow, Row, SqlitePool};
type Error = Box<dyn std::error::Error + Send + Sync>;

const SELECT_VERSION: &str = "SELECT h.entry_id,h.agent_id,h.namespace,h.principal_scope,v.revision,v.schema_tag,v.canonical_sexpr,v.canonical_authoring_state,v.canonical_format_version,v.content_hash,v.enabled,v.created_by,v.created_at FROM agent_custom_heads h JOIN agent_custom_versions v ON v.entry_id=h.entry_id";

pub(super) async fn migrate(pool: &SqlitePool) -> Result<(), Error> {
    let mut tx = begin_immediate_sqlite_transaction(pool).await?;
    for legacy_index in ["agent_rom_public_key", "agent_rom_private_key"] {
        sqlx::query(&format!("DROP INDEX IF EXISTS {legacy_index}"))
            .execute(&mut *tx)
            .await?;
    }
    for (old_table, new_table) in [
        ("agent_rom_heads", "agent_custom_heads"),
        ("agent_rom_versions", "agent_custom_versions"),
        (
            "agent_rom_command_receipts",
            "agent_custom_command_receipts",
        ),
        ("thread_rom_mounts", "thread_custom_mounts"),
        ("thread_rom_bindings", "thread_custom_bindings"),
    ] {
        let has_new = sqlx::query_scalar::<_, String>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
        )
        .bind(new_table)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !has_new {
            let has_old = sqlx::query_scalar::<_, String>(
                "SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
            )
            .bind(old_table)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
            if has_old {
                if old_table == "agent_rom_heads" {
                    sqlx::query("DROP INDEX IF EXISTS idx_product_custom_scope")
                        .execute(&mut *tx)
                        .await?;
                }
                sqlx::query(&format!("ALTER TABLE {old_table} RENAME TO {new_table}"))
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    let schema = r#"
    CREATE TABLE IF NOT EXISTS agent_custom_heads (
        entry_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id),
        namespace TEXT NOT NULL, principal_scope TEXT REFERENCES principals(id),
        current_revision INTEGER NOT NULL CHECK(current_revision >= 1),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_public_key ON agent_custom_heads(agent_id,namespace) WHERE principal_scope IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_private_key ON agent_custom_heads(agent_id,namespace,principal_scope) WHERE principal_scope IS NOT NULL;
    CREATE TABLE IF NOT EXISTS agent_custom_versions (
        entry_id TEXT NOT NULL REFERENCES agent_custom_heads(entry_id), revision INTEGER NOT NULL CHECK(revision >= 1),
        schema_tag TEXT NOT NULL, canonical_sexpr TEXT NOT NULL,
        canonical_format_version INTEGER NOT NULL, content_hash TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), created_by TEXT NOT NULL, created_at TEXT NOT NULL,
        canonical_authoring_state TEXT,
        PRIMARY KEY(entry_id,revision)
    );
    CREATE TABLE IF NOT EXISTS agent_custom_command_receipts (
        command_id TEXT PRIMARY KEY, actor_authority_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        entry_id TEXT NOT NULL, expected_revision INTEGER NOT NULL CHECK(expected_revision >= 0),
        committed_revision INTEGER NOT NULL, committed_at TEXT NOT NULL,
        FOREIGN KEY(entry_id,committed_revision) REFERENCES agent_custom_versions(entry_id,revision)
    );
    CREATE TABLE IF NOT EXISTS thread_custom_mounts (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id), agent_id TEXT NOT NULL REFERENCES agents(id),
        initiating_principal_id TEXT REFERENCES principals(id), manifest_hash TEXT NOT NULL,
        compiler_hash TEXT NOT NULL, bound_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_custom_bindings (
        thread_id TEXT NOT NULL REFERENCES thread_custom_mounts(thread_id), entry_id TEXT NOT NULL,
        revision INTEGER NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
        PRIMARY KEY(thread_id,entry_id), UNIQUE(thread_id,ordinal),
        FOREIGN KEY(entry_id,revision) REFERENCES agent_custom_versions(entry_id,revision)
    );
    "#;
    // Prepared single statements keep the migration Future Send through the
    // remote replica's async-trait boundary (SQLx RawSql has an HRTB limitation).
    for statement in schema.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        sqlx::query(statement).execute(&mut *tx).await?;
    }
    let migrated: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM schema_migrations WHERE version='20261002_01_agent_rom'",
    )
    .fetch_one(&mut *tx)
    .await?;
    if migrated == 0 {
        // Existing work must remain bound to no Custom, not acquire new settings on recovery.
        sqlx::query("INSERT INTO thread_custom_mounts(thread_id,agent_id,initiating_principal_id,manifest_hash,compiler_hash,bound_at) SELECT id,agent_id,initiating_principal_id,?,?,? FROM threads")
            .bind(legacy_manifest_hash(&[])).bind(legacy_compiler_hash()).bind(Utc::now().to_rfc3339()).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO schema_migrations(version,applied_at) VALUES('20261002_01_agent_rom',?)",
        )
        .bind(Utc::now().to_rfc3339())
        .execute(&mut *tx)
        .await?;
    }
    // SQLite has no ADD COLUMN IF NOT EXISTS. Inspect under the same immediate
    // write transaction so an old v1 database upgrades safely and only once.
    let columns = sqlx::query("PRAGMA table_info(agent_custom_versions)")
        .fetch_all(&mut *tx)
        .await?;
    if !columns.iter().any(|row| {
        row.try_get::<String, _>("name")
            .is_ok_and(|name| name == "canonical_authoring_state")
    }) {
        sqlx::query("ALTER TABLE agent_custom_versions ADD COLUMN canonical_authoring_state TEXT")
            .execute(&mut *tx)
            .await?;
    }
    let now = Utc::now().to_rfc3339();
    sqlx::query("INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES('20261002_02_agent_rom_authoring_state',?)")
        .bind(&now).execute(&mut *tx).await?;
    sqlx::query("INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(?,?)")
        .bind(AGENT_CUSTOM_TABLES_MIGRATION)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

fn record(row: SqliteRow) -> Result<Custom, Error> {
    Ok(Custom {
        entry_id: row.try_get("entry_id")?,
        key: CustomKey {
            agent_id: row.try_get("agent_id")?,
            namespace: row.try_get("namespace")?,
            principal_scope: row.try_get("principal_scope")?,
        },
        revision: u64::try_from(row.try_get::<i64, _>("revision")?)?,
        schema_tag: row.try_get("schema_tag")?,
        canonical_sexpr: row.try_get("canonical_sexpr")?,
        canonical_authoring_state: row.try_get("canonical_authoring_state")?,
        canonical_format_version: u32::try_from(
            row.try_get::<i64, _>("canonical_format_version")?,
        )?,
        content_hash: row.try_get("content_hash")?,
        enabled: row.try_get("enabled")?,
        created_by: row.try_get("created_by")?,
        created_at: DateTime::parse_from_rfc3339(&row.try_get::<String, _>("created_at")?)?
            .with_timezone(&Utc),
    })
}

async fn load_manifest(
    connection: &mut sqlx::SqliteConnection,
    thread_id: &str,
) -> Result<Option<ThreadCustomManifest>, Error> {
    let Some(row) = sqlx::query("SELECT m.*,t.agent_id AS actual_agent,t.initiating_principal_id AS actual_principal FROM thread_custom_mounts m JOIN threads t ON t.id=m.thread_id WHERE m.thread_id=?").bind(thread_id).fetch_optional(&mut *connection).await? else { return Ok(None); };
    let agent_id: String = row.try_get("agent_id")?;
    let principal: Option<String> = row.try_get("initiating_principal_id")?;
    if agent_id != row.try_get::<String, _>("actual_agent")?
        || principal != row.try_get::<Option<String>, _>("actual_principal")?
    {
        return Err(CustomError::Integrity("Thread Custom mount route mismatch".into()).into());
    }
    let entries = sqlx::query(&format!("{SELECT_VERSION} JOIN thread_custom_bindings b ON b.entry_id=v.entry_id AND b.revision=v.revision WHERE b.thread_id=? ORDER BY b.ordinal"))
        .bind(thread_id).fetch_all(&mut *connection).await?.into_iter().map(record).collect::<Result<Vec<_>,_>>()?;
    let manifest = ThreadCustomManifest {
        thread_id: thread_id.into(),
        agent_id,
        initiating_principal_id: principal,
        manifest_hash: row.try_get("manifest_hash")?,
        compiler_hash: row.try_get("compiler_hash")?,
        bound_at: DateTime::parse_from_rfc3339(&row.try_get::<String, _>("bound_at")?)?
            .with_timezone(&Utc),
        entries,
    }
    .without_authoring_state();
    if manifest.entries.is_empty() {
        if manifest.manifest_hash != manifest_hash_for_compiler(&[], &manifest.compiler_hash)? {
            return Err(
                CustomError::Integrity("Empty Custom manifest integrity mismatch".into()).into(),
            );
        }
    } else {
        manifest.context_custom()?;
    }
    Ok(Some(manifest))
}

async fn validate_all_selections(
    connection: &mut sqlx::SqliteConnection,
    agent_id: &str,
) -> Result<(), Error> {
    // Aggregate only metadata. A public update must remain mountable with every
    // private scope; unrelated Humans' bodies are never loaded for this check.
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_custom_heads WHERE agent_id=?")
        .bind(agent_id)
        .fetch_one(&mut *connection)
        .await?;
    if total > CUSTOM_MAX_SELECTED_ENTRIES as i64 {
        return Err(CustomError::Invalid(
            "Agent Custom configuration exceeds 32 entries (including disabled entries)".into(),
        )
        .into());
    }
    let rows = sqlx::query("SELECT h.principal_scope,COUNT(*) AS entries,SUM(length(CAST(v.canonical_sexpr AS BLOB))) AS bytes FROM agent_custom_heads h JOIN agent_custom_versions v ON v.entry_id=h.entry_id AND v.revision=h.current_revision WHERE h.agent_id=? AND v.enabled=1 GROUP BY h.principal_scope")
        .bind(agent_id).fetch_all(connection).await?;
    let mut public = (0i64, 0i64);
    let mut private = Vec::new();
    for row in rows {
        let count: i64 = row.try_get("entries")?;
        let bytes: i64 = row.try_get("bytes")?;
        if row
            .try_get::<Option<String>, _>("principal_scope")?
            .is_none()
        {
            public = (count, bytes);
        } else {
            private.push((count, bytes));
        }
    }
    private.push((0, 0));
    if private.into_iter().any(|p| {
        p.0 + public.0 > CUSTOM_MAX_SELECTED_ENTRIES as i64
            || p.1 + public.1 > CUSTOM_MAX_SELECTED_BYTES as i64
    }) {
        return Err(CustomError::Invalid(
            "Public + Human Custom selection exceeds 32 entries or 32 KiB".into(),
        )
        .into());
    }
    Ok(())
}

#[async_trait::async_trait]
impl CustomStore for SqliteStore {
    async fn get_custom(&self, key: &CustomKey) -> Result<Option<Custom>, Error> {
        validate_key(key)?;
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=? AND h.namespace=? AND h.principal_scope IS ? AND v.revision=h.current_revision"))
            .bind(&key.agent_id).bind(&key.namespace).bind(&key.principal_scope).fetch_optional(&self.pool).await?.map(record).transpose()
    }
    async fn get_custom_revision(
        &self,
        key: &CustomKey,
        revision: u64,
    ) -> Result<Option<Custom>, Error> {
        validate_key(key)?;
        if revision == 0 {
            return Ok(None);
        }
        let Ok(revision) = i64::try_from(revision) else {
            return Ok(None);
        };
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=? AND h.namespace=? AND h.principal_scope IS ? AND v.revision=?"))
            .bind(&key.agent_id).bind(&key.namespace).bind(&key.principal_scope).bind(revision).fetch_optional(&self.pool).await?.map(record).transpose()
    }
    async fn custom_metadata_page(
        &self,
        agent: &str,
        scope: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<CustomPage, Box<dyn std::error::Error + Send + Sync>> {
        use crate::memory::product_page::*;
        validate_key(&CustomKey {
            agent_id: agent.into(),
            namespace: "scope".into(),
            principal_scope: scope.map(str::to_owned),
        })?;
        let page = ReadPage::new(
            serde_json::to_string(&("custom", agent, scope))?,
            cursor.map(str::to_owned),
            limit,
        );
        let mut query = custom_query!(sqlx::Sqlite, agent, scope, &page)?;
        let entries = query
            .build()
            .fetch_all(&self.pool)
            .await?
            .into_iter()
            .map(|row| -> Result<_, Error> {
                Ok(CustomSummary {
                    entry_id: row.try_get("entry_id")?,
                    key: CustomKey {
                        agent_id: row.try_get("agent_id")?,
                        namespace: row.try_get("namespace")?,
                        principal_scope: row.try_get("principal_scope")?,
                    },
                    revision: u64::try_from(row.try_get::<i64, _>("revision")?)?,
                    schema_tag: row.try_get("schema_tag")?,
                    content_hash: row.try_get("content_hash")?,
                    enabled: row.try_get::<i64, _>("enabled")? != 0,
                    created_at: DateTime::parse_from_rfc3339(
                        &row.try_get::<String, _>("created_at")?,
                    )?
                    .with_timezone(&Utc),
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let page = page.finish(entries, |row| {
            (row.key.namespace.clone(), row.entry_id.clone())
        })?;
        Ok(CustomPage {
            entries: page.items,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
        })
    }

    async fn list_custom(
        &self,
        agent_id: &str,
        principal_scope: Option<&str>,
    ) -> Result<Vec<Custom>, Error> {
        validate_key(&CustomKey {
            agent_id: agent_id.into(),
            namespace: "scope".into(),
            principal_scope: principal_scope.map(str::to_owned),
        })?;
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=? AND h.principal_scope IS ? AND v.revision=h.current_revision ORDER BY h.namespace,h.entry_id"))
            .bind(agent_id).bind(principal_scope).fetch_all(&self.pool).await?.into_iter().map(record).collect()
    }
    async fn put_custom(
        &self,
        command: PutCustomCommand,
        actor_authority_id: &str,
    ) -> Result<CustomMutation, Error> {
        let (canonical, content_hash, request_hash) =
            prepare_command(&command, actor_authority_id)?;
        let authoring = canonicalize_authoring_state(command.authoring_state_sexpr.as_deref())?;
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        if let Some(row) =
            sqlx::query("SELECT * FROM agent_custom_command_receipts WHERE command_id=?")
                .bind(&command.command_id)
                .fetch_optional(&mut *tx)
                .await?
        {
            if row.try_get::<String, _>("actor_authority_id")? != actor_authority_id
                || row.try_get::<String, _>("request_hash")? != request_hash
            {
                return Err(CustomError::CommandReuse.into());
            }
            let receipt = CustomCommandReceipt {
                command_id: command.command_id,
                actor_authority_id: actor_authority_id.into(),
                request_hash,
                entry_id: row.try_get("entry_id")?,
                expected_revision: u64::try_from(row.try_get::<i64, _>("expected_revision")?)?,
                committed_revision: u64::try_from(row.try_get::<i64, _>("committed_revision")?)?,
                committed_at: DateTime::parse_from_rfc3339(
                    &row.try_get::<String, _>("committed_at")?,
                )?
                .with_timezone(&Utc),
            };
            let version = record(
                sqlx::query(&format!(
                    "{SELECT_VERSION} WHERE h.entry_id=? AND v.revision=?"
                ))
                .bind(&receipt.entry_id)
                .bind(receipt.committed_revision as i64)
                .fetch_one(&mut *tx)
                .await?,
            )?;
            tx.commit().await?;
            return Ok(CustomMutation::Committed {
                record: version,
                receipt,
                duplicate: true,
            });
        }
        if sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents WHERE id=?")
            .bind(&command.key.agent_id)
            .fetch_one(&mut *tx)
            .await?
            == 0
        {
            return Ok(CustomMutation::NotFound);
        }
        let current=sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=? AND h.namespace=? AND h.principal_scope IS ? AND v.revision=h.current_revision"))
            .bind(&command.key.agent_id).bind(&command.key.namespace).bind(&command.key.principal_scope).fetch_optional(&mut *tx).await?.map(record).transpose()?;
        if current.as_ref().map_or(0, |v| v.revision) != command.expected_revision {
            return Ok(CustomMutation::Conflict { current });
        }
        let now = Utc::now();
        let timestamp = now.to_rfc3339();
        let entry_id = current
            .as_ref()
            .map(|v| v.entry_id.clone())
            .unwrap_or_else(|| stable_entry_id(&command.key));
        let revision = command.expected_revision + 1;
        if current.is_none() {
            sqlx::query("INSERT INTO agent_custom_heads(entry_id,agent_id,namespace,principal_scope,current_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
                .bind(&entry_id).bind(&command.key.agent_id).bind(&command.key.namespace).bind(&command.key.principal_scope).bind(revision as i64).bind(&timestamp).bind(&timestamp).execute(&mut *tx).await?;
        } else {
            let updated=sqlx::query("UPDATE agent_custom_heads SET current_revision=?,updated_at=? WHERE entry_id=? AND current_revision=?").bind(revision as i64).bind(&timestamp).bind(&entry_id).bind(command.expected_revision as i64).execute(&mut *tx).await?;
            if updated.rows_affected() != 1 {
                return Err(CustomError::Integrity(
                    "Custom CAS changed while write lock held".into(),
                )
                .into());
            }
        }
        sqlx::query("INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_authoring_state,canonical_format_version,content_hash,enabled,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
            .bind(&entry_id).bind(revision as i64).bind(&command.schema_tag).bind(&canonical).bind(&authoring).bind(CUSTOM_FORMAT_VERSION as i64).bind(&content_hash).bind(command.enabled).bind(actor_authority_id).bind(&timestamp).execute(&mut *tx).await?;
        validate_all_selections(&mut tx, &command.key.agent_id).await?;
        sqlx::query("INSERT INTO agent_custom_command_receipts(command_id,actor_authority_id,request_hash,entry_id,expected_revision,committed_revision,committed_at) VALUES(?,?,?,?,?,?,?)")
            .bind(&command.command_id).bind(actor_authority_id).bind(&request_hash).bind(&entry_id).bind(command.expected_revision as i64).bind(revision as i64).bind(&timestamp).execute(&mut *tx).await?;
        let version = Custom {
            entry_id: entry_id.clone(),
            key: command.key,
            revision,
            schema_tag: command.schema_tag,
            canonical_sexpr: canonical,
            canonical_authoring_state: authoring,
            canonical_format_version: CUSTOM_FORMAT_VERSION,
            content_hash,
            enabled: command.enabled,
            created_by: actor_authority_id.into(),
            created_at: now,
        };
        let receipt = CustomCommandReceipt {
            command_id: command.command_id,
            actor_authority_id: actor_authority_id.into(),
            request_hash,
            entry_id,
            expected_revision: command.expected_revision,
            committed_revision: revision,
            committed_at: now,
        };
        tx.commit().await?;
        Ok(CustomMutation::Committed {
            record: version,
            receipt,
            duplicate: false,
        })
    }
    async fn bind_thread_custom(&self, thread_id: &str) -> Result<ThreadCustomManifest, Error> {
        let mut tx = begin_immediate_sqlite_transaction(&self.pool).await?;
        if let Some(manifest) = load_manifest(&mut tx, thread_id).await? {
            tx.commit().await?;
            return Ok(manifest);
        }
        let row = sqlx::query("SELECT agent_id,initiating_principal_id FROM threads WHERE id=?")
            .bind(thread_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                CustomError::Invalid("Cannot bind Custom: Thread does not exist".into())
            })?;
        let agent_id: String = row.try_get("agent_id")?;
        let principal: Option<String> = row.try_get("initiating_principal_id")?;
        // Blank delegation is a durable cognitive boundary, not a one-Attempt
        // prompt option. Follow Context ancestry so later Threads and nested
        // delegates cannot silently reacquire the original Agent/Human Custom.
        // UNION bounds cycles; completed delegations still define provenance.
        let suppress_custom: bool = sqlx::query_scalar(
            "WITH RECURSIVE ancestry(context_id) AS (
                SELECT context_id FROM threads WHERE id=?
                UNION
                SELECT d.parent_context_id FROM delegations d
                JOIN ancestry a ON d.child_context_id=a.context_id
             )
             SELECT EXISTS(SELECT 1 FROM delegations d
                JOIN ancestry a ON d.child_context_id=a.context_id
                WHERE d.context_scope='blank')",
        )
        .bind(thread_id)
        .fetch_one(&mut *tx)
        .await?;
        let mut entries = if suppress_custom {
            Vec::new()
        } else {
            sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=? AND (h.principal_scope IS NULL OR h.principal_scope=?) AND v.revision=h.current_revision AND v.enabled=1 ORDER BY h.namespace,h.principal_scope,h.entry_id"))
                .bind(&agent_id).bind(&principal).fetch_all(&mut *tx).await?.into_iter().map(record).collect::<Result<Vec<_>,_>>()?
        };
        retain_new_thread_effective_custom(&mut entries);
        validate_selection(&entries)?;
        let manifest = ThreadCustomManifest {
            thread_id: thread_id.into(),
            agent_id,
            initiating_principal_id: principal,
            manifest_hash: manifest_hash(&entries),
            compiler_hash: compiler_hash(),
            bound_at: Utc::now(),
            entries,
        }
        .without_authoring_state();
        sqlx::query("INSERT INTO thread_custom_mounts(thread_id,agent_id,initiating_principal_id,manifest_hash,compiler_hash,bound_at) VALUES(?,?,?,?,?,?)")
            .bind(thread_id).bind(&manifest.agent_id).bind(&manifest.initiating_principal_id).bind(&manifest.manifest_hash).bind(&manifest.compiler_hash).bind(manifest.bound_at.to_rfc3339()).execute(&mut *tx).await?;
        for (ordinal, entry) in manifest.entries.iter().enumerate() {
            sqlx::query("INSERT INTO thread_custom_bindings(thread_id,entry_id,revision,ordinal) VALUES(?,?,?,?)").bind(thread_id).bind(&entry.entry_id).bind(entry.revision as i64).bind(ordinal as i64).execute(&mut *tx).await?;
        }
        manifest.context_custom()?;
        tx.commit().await?;
        Ok(manifest)
    }
    async fn get_thread_custom(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadCustomManifest>, Error> {
        let mut connection = self.pool.acquire().await?;
        load_manifest(&mut connection, thread_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::{
        NewAgent, NewCognitiveContext, NewSession, NewThread, SessionDirectoryStore,
        SessionMountKind, ThreadKind, ThreadStore, ThreadSupervision,
    };

    async fn create_thread(store: &SqliteStore, id: &str) {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: id.into(),
                agent_id: "custom-agent".into(),
                context_id: "custom-context".into(),
                session_id: "custom-session".into(),
                initiating_principal_id: None,
                root_turn_id: format!("{id}-root"),
                kind: ThreadKind::Execution,
                executor_kind: "runtime".into(),
                executor_id: None,
                target_id: None,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn custom_sqlite_reopens_frozen_legacy_bytes_and_original_receipts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("custom-compat.sqlite");
        let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
        store
            .create_agent_bundle(
                NewAgent {
                    id: "custom-agent".into(),
                    title: "Custom".into(),
                    root_context_id: "custom-context".into(),
                },
                NewCognitiveContext {
                    id: "custom-context".into(),
                    agent_id: "custom-agent".into(),
                    title: "Context".into(),
                },
                NewSession {
                    id: "custom-session".into(),
                    agent_id: "custom-agent".into(),
                    context_id: "custom-context".into(),
                    parent_session_id: None,
                    title: "Session".into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();
        let original = PutCustomCommand {
            command_id: "legacy-command".into(),
            expected_revision: 0,
            key: CustomKey {
                agent_id: "custom-agent".into(),
                namespace: "example.profile".into(),
                principal_scope: None,
            },
            schema_tag: "profile/v1".into(),
            body_sexpr: "(profile (name Echo))".into(),
            authoring_state_sexpr: Some("(editor (inactive PRIVATE_RETAINED_STYLE))".into()),
            enabled: true,
        };
        let (first, receipt) = match store.put_custom(original.clone(), "host").await.unwrap() {
            CustomMutation::Committed {
                record,
                receipt,
                duplicate: false,
            } => (record, receipt),
            other => panic!("Expected first commit: {other:?}"),
        };
        create_thread(&store, "legacy-thread").await;
        let selected = store.bind_thread_custom("legacy-thread").await.unwrap();
        // Install an exact historical fixture; no production migration rewrites a mount.
        sqlx::query(
            "UPDATE thread_custom_mounts SET compiler_hash=?,manifest_hash=? WHERE thread_id=?",
        )
        .bind(legacy_compiler_hash())
        .bind(legacy_manifest_hash(&selected.entries))
        .bind("legacy-thread")
        .execute(&store.pool)
        .await
        .unwrap();
        let legacy = store
            .get_thread_custom("legacy-thread")
            .await
            .unwrap()
            .unwrap();
        let legacy_bytes = legacy.context_custom().unwrap().unwrap().to_string();
        assert_eq!(legacy_bytes, "(agent-rom (entry (namespace example.profile) (scope agent) (revision 1) (schema profile/v1) (body (profile (name Echo)))))");
        assert_eq!(legacy.system_rule().unwrap(), LEGACY_ROM_SYSTEM_RULE);
        assert_eq!(legacy.manifest_hash, legacy_manifest_hash(&legacy.entries));
        assert!(!serde_json::to_string(&legacy)
            .unwrap()
            .contains("PRIVATE_RETAINED_STYLE"));

        let mut replacement = original.clone();
        replacement.command_id = "custom-command".into();
        replacement.expected_revision = 1;
        replacement.body_sexpr = "(profile (name Nora))".into();
        assert!(matches!(
            store.put_custom(replacement.clone(), "host").await.unwrap(),
            CustomMutation::Committed {
                duplicate: false,
                ..
            }
        ));
        match store.put_custom(original.clone(), "host").await.unwrap() {
            CustomMutation::Committed {
                record,
                receipt: replay,
                duplicate: true,
            } => {
                assert_eq!(record, first);
                assert_eq!(replay, receipt);
            }
            other => panic!("Expected original receipt replay: {other:?}"),
        }
        assert_eq!(
            store
                .get_custom(&original.key)
                .await
                .unwrap()
                .unwrap()
                .revision,
            2
        );
        assert!(store
            .put_custom(original.clone(), "different-host")
            .await
            .is_err());
        create_thread(&store, "custom-thread").await;
        let current = store.bind_thread_custom("custom-thread").await.unwrap();
        let current_bytes = current.context_custom().unwrap().unwrap().to_string();
        assert!(current_bytes.starts_with("(custom "));
        assert!(current_bytes.contains("(name Nora)"));
        assert_eq!(current.system_rule().unwrap(), CUSTOM_SYSTEM_RULE);
        assert!(!serde_json::to_string(&current)
            .unwrap()
            .contains("PRIVATE_RETAINED_STYLE"));

        replacement.command_id = "disabled-command".into();
        replacement.expected_revision = 2;
        replacement.enabled = false;
        store.put_custom(replacement, "host").await.unwrap();
        create_thread(&store, "empty-thread").await;
        let empty = store.bind_thread_custom("empty-thread").await.unwrap();
        assert_eq!(empty.context_custom().unwrap(), None);
        create_thread(&store, "legacy-empty-thread").await;
        store
            .bind_thread_custom("legacy-empty-thread")
            .await
            .unwrap();
        sqlx::query(
            "UPDATE thread_custom_mounts SET compiler_hash=?,manifest_hash=? WHERE thread_id=?",
        )
        .bind(legacy_compiler_hash())
        .bind(legacy_manifest_hash(&[]))
        .bind("legacy-empty-thread")
        .execute(&store.pool)
        .await
        .unwrap();
        store.pool.close().await;
        drop(store);

        let reopened = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
        assert_eq!(
            reopened
                .bind_thread_custom("legacy-thread")
                .await
                .unwrap()
                .context_custom()
                .unwrap()
                .unwrap()
                .to_string(),
            legacy_bytes
        );
        assert_eq!(
            reopened
                .bind_thread_custom("custom-thread")
                .await
                .unwrap()
                .context_custom()
                .unwrap()
                .unwrap()
                .to_string(),
            current_bytes
        );
        for id in ["empty-thread", "legacy-empty-thread"] {
            assert_eq!(
                reopened
                    .bind_thread_custom(id)
                    .await
                    .unwrap()
                    .context_custom()
                    .unwrap(),
                None
            );
        }
        match reopened.put_custom(original, "host").await.unwrap() {
            CustomMutation::Committed {
                record,
                receipt: replay,
                duplicate: true,
            } => {
                assert_eq!(record, first);
                assert_eq!(replay, receipt);
            }
            other => panic!("Expected restart receipt replay: {other:?}"),
        }
        for (id, valid) in [
            ("legacy-thread", legacy),
            ("custom-thread", current),
            ("empty-thread", empty),
        ] {
            sqlx::query(
                "UPDATE thread_custom_mounts SET manifest_hash='tampered' WHERE thread_id=?",
            )
            .bind(id)
            .execute(&reopened.pool)
            .await
            .unwrap();
            assert!(reopened.get_thread_custom(id).await.is_err());
            sqlx::query("UPDATE thread_custom_mounts SET manifest_hash=?,compiler_hash='unknown' WHERE thread_id=?")
                .bind(&valid.manifest_hash).bind(id).execute(&reopened.pool).await.unwrap();
            assert!(reopened.get_thread_custom(id).await.is_err());
            sqlx::query("UPDATE thread_custom_mounts SET compiler_hash=? WHERE thread_id=?")
                .bind(&valid.compiler_hash)
                .bind(id)
                .execute(&reopened.pool)
                .await
                .unwrap();
            assert_eq!(
                reopened.get_thread_custom(id).await.unwrap().unwrap(),
                valid
            );
        }
        reopened.pool.close().await;
    }

    #[tokio::test]
    async fn custom_sqlite_upgrades_legacy_agent_rom_tables_and_indexes_losslessly() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy-rom-tables.sqlite");
        let store = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
        store
            .create_agent_bundle(
                NewAgent {
                    id: "custom-agent".into(),
                    title: "Custom".into(),
                    root_context_id: "custom-context".into(),
                },
                NewCognitiveContext {
                    id: "custom-context".into(),
                    agent_id: "custom-agent".into(),
                    title: "Context".into(),
                },
                NewSession {
                    id: "custom-session".into(),
                    agent_id: "custom-agent".into(),
                    context_id: "custom-context".into(),
                    parent_session_id: None,
                    title: "Session".into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();
        let cmd = PutCustomCommand {
            command_id: "rom-table-cmd".into(),
            expected_revision: 0,
            key: CustomKey {
                agent_id: "custom-agent".into(),
                namespace: "example.profile".into(),
                principal_scope: None,
            },
            schema_tag: "profile/v1".into(),
            body_sexpr: "(profile (name Echo))".into(),
            authoring_state_sexpr: Some("(editor (draft true))".into()),
            enabled: true,
        };
        let (expected_record, expected_receipt) =
            match store.put_custom(cmd.clone(), "host").await.unwrap() {
                CustomMutation::Committed {
                    record,
                    receipt,
                    duplicate: false,
                } => (record, receipt),
                other => panic!("expected commit: {other:?}"),
            };
        create_thread(&store, "rom-mounted-thread").await;
        let expected_mount = store
            .bind_thread_custom("rom-mounted-thread")
            .await
            .unwrap();
        store.pool.close().await;
        drop(store);

        // Downgrade physical table & index names back to pre-clean-slate `agent_rom_*` / `thread_rom_*`.
        let raw = sqlx::SqlitePool::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&raw)
            .await
            .unwrap();
        for idx in [
            "agent_custom_public_key",
            "agent_custom_private_key",
            "idx_product_custom_scope",
        ] {
            sqlx::query(&format!("DROP INDEX IF EXISTS {idx}"))
                .execute(&raw)
                .await
                .unwrap();
        }
        for (new_table, old_table) in [
            ("thread_custom_bindings", "thread_rom_bindings"),
            ("thread_custom_mounts", "thread_rom_mounts"),
            (
                "agent_custom_command_receipts",
                "agent_rom_command_receipts",
            ),
            ("agent_custom_versions", "agent_rom_versions"),
            ("agent_custom_heads", "agent_rom_heads"),
        ] {
            sqlx::query(&format!("ALTER TABLE {new_table} RENAME TO {old_table}"))
                .execute(&raw)
                .await
                .unwrap();
        }
        sqlx::query("CREATE UNIQUE INDEX agent_rom_public_key ON agent_rom_heads(agent_id,namespace) WHERE principal_scope IS NULL")
            .execute(&raw)
            .await
            .unwrap();
        sqlx::query("CREATE UNIQUE INDEX agent_rom_private_key ON agent_rom_heads(agent_id,namespace,principal_scope) WHERE principal_scope IS NOT NULL")
            .execute(&raw)
            .await
            .unwrap();
        sqlx::query("CREATE INDEX idx_product_custom_scope ON agent_rom_heads(agent_id,principal_scope,namespace,entry_id)")
            .execute(&raw)
            .await
            .unwrap();
        sqlx::query("DELETE FROM schema_migrations WHERE version=?")
            .bind(AGENT_CUSTOM_TABLES_MIGRATION)
            .execute(&raw)
            .await
            .unwrap();
        raw.close().await;

        let upgraded = SqliteStore::new(path.to_str().unwrap()).await.unwrap();
        let legacy_objects: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'agent_rom_%' OR name LIKE 'thread_rom_%'",
        )
        .fetch_one(&upgraded.pool)
        .await
        .unwrap();
        assert_eq!(
            legacy_objects, 0,
            "all legacy agent_rom/thread_rom tables and indexes must be gone"
        );
        assert!(
            sqlx::query("PRAGMA foreign_key_check")
                .fetch_optional(&upgraded.pool)
                .await
                .unwrap()
                .is_none(),
            "foreign_key_check must be clean after table rename"
        );
        let plan_rows = sqlx::query(
            "EXPLAIN QUERY PLAN SELECT h.entry_id FROM agent_custom_heads h WHERE h.agent_id='custom-agent' AND h.principal_scope IS NULL ORDER BY h.namespace,h.entry_id LIMIT 10",
        )
        .fetch_all(&upgraded.pool)
        .await
        .unwrap();
        let plan_detail = plan_rows
            .iter()
            .filter_map(|row| row.try_get::<String, _>("detail").ok())
            .collect::<Vec<_>>()
            .join(" | ");
        assert!(
            plan_detail.contains("idx_product_custom_scope")
                || plan_detail.contains("agent_custom_public_key"),
            "expected indexed seek on agent_custom_heads, got: {plan_detail}"
        );
        assert_eq!(
            upgraded.get_custom(&cmd.key).await.unwrap(),
            Some(expected_record.clone())
        );
        assert_eq!(
            upgraded
                .get_thread_custom("rom-mounted-thread")
                .await
                .unwrap(),
            Some(expected_mount)
        );
        match upgraded.put_custom(cmd, "host").await.unwrap() {
            CustomMutation::Committed {
                record,
                receipt,
                duplicate: true,
            } => {
                assert_eq!(record, expected_record);
                assert_eq!(receipt, expected_receipt);
            }
            other => panic!("expected duplicate receipt replay after table rename: {other:?}"),
        }
        upgraded.pool.close().await;
    }
}
