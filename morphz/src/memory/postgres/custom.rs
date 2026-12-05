//! PostgreSQL counterpart of caller-owned Custom. Agent-row serialization makes
//! writes and a new Thread's mount observe one atomic configuration boundary.
use super::{PostgresStore, StoreError};
use crate::context::custom::*;
use crate::memory::CustomStore;
use chrono::{DateTime, Utc};
use sqlx::{postgres::PgRow, PgConnection, PgPool, Row};

const SELECT_VERSION: &str = "SELECT h.entry_id,h.agent_id,h.namespace,h.principal_scope,v.revision,v.schema_tag,v.canonical_sexpr,v.canonical_authoring_state,v.canonical_format_version,v.content_hash,v.enabled,v.created_by,v.created_at FROM agent_custom_heads h JOIN agent_custom_versions v ON v.entry_id=h.entry_id";

pub(super) async fn migrate(pool: &PgPool) -> Result<(), StoreError> {
    let mut tx = pool.begin().await?;
    sqlx::raw_sql(r#"
    CREATE TABLE IF NOT EXISTS agent_custom_heads (
        entry_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id),
        namespace TEXT NOT NULL, principal_scope TEXT REFERENCES principals(id),
        current_revision BIGINT NOT NULL CHECK(current_revision >= 1),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_public_key ON agent_custom_heads(agent_id,namespace) WHERE principal_scope IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_private_key ON agent_custom_heads(agent_id,namespace,principal_scope) WHERE principal_scope IS NOT NULL;
    CREATE TABLE IF NOT EXISTS agent_custom_versions (
        entry_id TEXT NOT NULL REFERENCES agent_custom_heads(entry_id), revision BIGINT NOT NULL CHECK(revision >= 1),
        schema_tag TEXT NOT NULL, canonical_sexpr TEXT NOT NULL,
        canonical_format_version BIGINT NOT NULL, content_hash TEXT NOT NULL,
        enabled BOOLEAN NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
        canonical_authoring_state TEXT,
        PRIMARY KEY(entry_id,revision)
    );
    CREATE TABLE IF NOT EXISTS agent_custom_command_receipts (
        command_id TEXT PRIMARY KEY, actor_authority_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        entry_id TEXT NOT NULL, expected_revision BIGINT NOT NULL CHECK(expected_revision >= 0),
        committed_revision BIGINT NOT NULL, committed_at TEXT NOT NULL,
        FOREIGN KEY(entry_id,committed_revision) REFERENCES agent_custom_versions(entry_id,revision)
    );
    CREATE TABLE IF NOT EXISTS thread_custom_mounts (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id), agent_id TEXT NOT NULL REFERENCES agents(id),
        initiating_principal_id TEXT REFERENCES principals(id), manifest_hash TEXT NOT NULL,
        compiler_hash TEXT NOT NULL, bound_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_custom_bindings (
        thread_id TEXT NOT NULL REFERENCES thread_custom_mounts(thread_id), entry_id TEXT NOT NULL,
        revision BIGINT NOT NULL, ordinal BIGINT NOT NULL CHECK(ordinal >= 0),
        PRIMARY KEY(thread_id,entry_id), UNIQUE(thread_id,ordinal),
        FOREIGN KEY(entry_id,revision) REFERENCES agent_custom_versions(entry_id,revision)
    );
    "#).execute(&mut *tx).await?;
    let applied: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM schema_migrations WHERE version='20261002_01_agent_rom'",
    )
    .fetch_one(&mut *tx)
    .await?;
    if applied == 0 {
        let now = Utc::now().to_rfc3339();
        // Existing work is explicitly mounted empty. The marker and mounts
        // commit together; restarting migration cannot bind later work empty.
        sqlx::query("INSERT INTO thread_custom_mounts(thread_id,agent_id,initiating_principal_id,manifest_hash,compiler_hash,bound_at) SELECT id,agent_id,initiating_principal_id,$1,$2,$3 FROM threads ON CONFLICT(thread_id) DO NOTHING")
            .bind(legacy_manifest_hash(&[])).bind(legacy_compiler_hash()).bind(&now).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO schema_migrations(version,applied_at) VALUES('20261002_01_agent_rom',$1)",
        )
        .bind(&now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// A separate versioned migration is required: existing v1 installations skip
/// the original migration altogether. Nullable preserves every historical row.
pub(super) async fn migrate_authoring_state(pool: &PgPool) -> Result<(), StoreError> {
    let mut tx = pool.begin().await?;
    let has_custom_versions = sqlx::query_scalar::<_, String>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'agent_custom_versions' LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    let target_table = if has_custom_versions {
        "agent_custom_versions"
    } else {
        "agent_rom_versions"
    };
    sqlx::query(&format!(
        "ALTER TABLE {target_table} ADD COLUMN IF NOT EXISTS canonical_authoring_state TEXT",
    ))
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO schema_migrations(version,applied_at) VALUES('20261002_02_agent_rom_authoring_state',$1) ON CONFLICT(version) DO NOTHING")
        .bind(Utc::now().to_rfc3339()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Renames legacy `agent_rom_*` / `thread_rom_*` tables and indexes to
/// `agent_custom_*` / `thread_custom_*` on existing PostgreSQL deployments.
pub(super) async fn migrate_table_names(pool: &PgPool) -> Result<(), StoreError> {
    let mut tx = pool.begin().await?;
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
            "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1 LIMIT 1",
        )
        .bind(new_table)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !has_new {
            let has_old = sqlx::query_scalar::<_, String>(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1 LIMIT 1",
            )
            .bind(old_table)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
            if has_old {
                sqlx::query(&format!("ALTER TABLE {old_table} RENAME TO {new_table}"))
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_public_key ON agent_custom_heads(agent_id,namespace) WHERE principal_scope IS NULL",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS agent_custom_private_key ON agent_custom_heads(agent_id,namespace,principal_scope) WHERE principal_scope IS NOT NULL",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_product_custom_scope ON agent_custom_heads(agent_id,principal_scope,namespace,entry_id)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn record(row: PgRow) -> Result<Custom, StoreError> {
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
    connection: &mut PgConnection,
    thread_id: &str,
) -> Result<Option<ThreadCustomManifest>, StoreError> {
    let Some(row) = sqlx::query("SELECT m.*,t.agent_id AS actual_agent,t.initiating_principal_id AS actual_principal FROM thread_custom_mounts m JOIN threads t ON t.id=m.thread_id WHERE m.thread_id=$1")
        .bind(thread_id).fetch_optional(&mut *connection).await? else { return Ok(None); };
    let agent_id: String = row.try_get("agent_id")?;
    let principal: Option<String> = row.try_get("initiating_principal_id")?;
    if agent_id != row.try_get::<String, _>("actual_agent")?
        || principal != row.try_get::<Option<String>, _>("actual_principal")?
    {
        return Err(CustomError::Integrity("Thread Custom mount route mismatch".into()).into());
    }
    let entries = sqlx::query(&format!("{SELECT_VERSION} JOIN thread_custom_bindings b ON b.entry_id=v.entry_id AND b.revision=v.revision WHERE b.thread_id=$1 ORDER BY b.ordinal"))
        .bind(thread_id).fetch_all(&mut *connection).await?.into_iter().map(record).collect::<Result<Vec<_>, _>>()?;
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
    connection: &mut PgConnection,
    agent_id: &str,
) -> Result<(), StoreError> {
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM agent_custom_heads WHERE agent_id=$1")
            .bind(agent_id)
            .fetch_one(&mut *connection)
            .await?;
    if total > CUSTOM_MAX_SELECTED_ENTRIES as i64 {
        return Err(CustomError::Invalid(
            "Agent Custom configuration exceeds 32 entries (including disabled entries)".into(),
        )
        .into());
    }
    // Only scope sizes are aggregated, not unrelated Humans' configuration
    // bodies. A public update must fit alongside every existing private scope.
    let rows = sqlx::query("SELECT h.principal_scope,COUNT(*) AS entries,SUM(octet_length(v.canonical_sexpr))::bigint AS bytes FROM agent_custom_heads h JOIN agent_custom_versions v ON v.entry_id=h.entry_id AND v.revision=h.current_revision WHERE h.agent_id=$1 AND v.enabled GROUP BY h.principal_scope")
        .bind(agent_id).fetch_all(connection).await?;
    let mut public = (0i64, 0i64);
    let mut private = Vec::new();
    for row in rows {
        let stats = (
            row.try_get::<i64, _>("entries")?,
            row.try_get::<i64, _>("bytes")?,
        );
        if row
            .try_get::<Option<String>, _>("principal_scope")?
            .is_none()
        {
            public = stats;
        } else {
            private.push(stats);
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
impl CustomStore for PostgresStore {
    async fn get_custom(&self, key: &CustomKey) -> Result<Option<Custom>, StoreError> {
        validate_key(key)?;
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=$1 AND h.namespace=$2 AND h.principal_scope IS NOT DISTINCT FROM $3::text AND v.revision=h.current_revision"))
            .bind(&key.agent_id).bind(&key.namespace).bind(&key.principal_scope).fetch_optional(&self.pool).await?.map(record).transpose()
    }
    async fn get_custom_revision(
        &self,
        key: &CustomKey,
        revision: u64,
    ) -> Result<Option<Custom>, StoreError> {
        validate_key(key)?;
        if revision == 0 {
            return Ok(None);
        }
        let Ok(revision) = i64::try_from(revision) else {
            return Ok(None);
        };
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=$1 AND h.namespace=$2 AND h.principal_scope IS NOT DISTINCT FROM $3::text AND v.revision=$4"))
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
        let mut query = custom_query!(sqlx::Postgres, agent, scope, &page)?;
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
                    enabled: row.try_get("enabled")?,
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
    ) -> Result<Vec<Custom>, StoreError> {
        validate_key(&CustomKey {
            agent_id: agent_id.into(),
            namespace: "scope".into(),
            principal_scope: principal_scope.map(str::to_owned),
        })?;
        sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=$1 AND h.principal_scope IS NOT DISTINCT FROM $2::text AND v.revision=h.current_revision ORDER BY h.namespace,h.entry_id"))
            .bind(agent_id).bind(principal_scope).fetch_all(&self.pool).await?.into_iter().map(record).collect()
    }

    async fn put_custom(
        &self,
        command: PutCustomCommand,
        actor_authority_id: &str,
    ) -> Result<CustomMutation, StoreError> {
        let (canonical, content_hash, request_hash) =
            prepare_command(&command, actor_authority_id)?;
        let authoring = canonicalize_authoring_state(command.authoring_state_sexpr.as_deref())?;
        let mut tx = self.pool.begin().await?;
        // Command IDs are global. Lock their domain before the Agent row so
        // cross-Agent reuse also yields an intentional idempotency error.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!(
                "morphz.agent-custom.command:{}",
                command.command_id
            ))
            .execute(&mut *tx)
            .await?;
        if let Some(row) =
            sqlx::query("SELECT * FROM agent_custom_command_receipts WHERE command_id=$1")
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
                    "{SELECT_VERSION} WHERE h.entry_id=$1 AND v.revision=$2"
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
        if sqlx::query_scalar::<_, String>("SELECT id FROM agents WHERE id=$1 FOR UPDATE")
            .bind(&command.key.agent_id)
            .fetch_optional(&mut *tx)
            .await?
            .is_none()
        {
            return Ok(CustomMutation::NotFound);
        }
        let current = sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=$1 AND h.namespace=$2 AND h.principal_scope IS NOT DISTINCT FROM $3::text AND v.revision=h.current_revision"))
            .bind(&command.key.agent_id).bind(&command.key.namespace).bind(&command.key.principal_scope)
            .fetch_optional(&mut *tx).await?.map(record).transpose()?;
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
            sqlx::query("INSERT INTO agent_custom_heads(entry_id,agent_id,namespace,principal_scope,current_revision,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6)")
                .bind(&entry_id).bind(&command.key.agent_id).bind(&command.key.namespace).bind(&command.key.principal_scope)
                .bind(revision as i64).bind(&timestamp).execute(&mut *tx).await?;
        } else {
            let updated = sqlx::query("UPDATE agent_custom_heads SET current_revision=$1,updated_at=$2 WHERE entry_id=$3 AND current_revision=$4")
                .bind(revision as i64).bind(&timestamp).bind(&entry_id).bind(command.expected_revision as i64).execute(&mut *tx).await?;
            if updated.rows_affected() != 1 {
                return Err(CustomError::Integrity(
                    "Custom CAS changed while Agent row lock held".into(),
                )
                .into());
            }
        }
        sqlx::query("INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_authoring_state,canonical_format_version,content_hash,enabled,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
            .bind(&entry_id).bind(revision as i64).bind(&command.schema_tag).bind(&canonical).bind(&authoring).bind(CUSTOM_FORMAT_VERSION as i64)
            .bind(&content_hash).bind(command.enabled).bind(actor_authority_id).bind(&timestamp).execute(&mut *tx).await?;
        validate_all_selections(&mut tx, &command.key.agent_id).await?;
        sqlx::query("INSERT INTO agent_custom_command_receipts(command_id,actor_authority_id,request_hash,entry_id,expected_revision,committed_revision,committed_at) VALUES($1,$2,$3,$4,$5,$6,$7)")
            .bind(&command.command_id).bind(actor_authority_id).bind(&request_hash).bind(&entry_id)
            .bind(command.expected_revision as i64).bind(revision as i64).bind(&timestamp).execute(&mut *tx).await?;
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

    async fn bind_thread_custom(
        &self,
        thread_id: &str,
    ) -> Result<ThreadCustomManifest, StoreError> {
        let mut tx = self.pool.begin().await?;
        if let Some(manifest) = load_manifest(&mut tx, thread_id).await? {
            tx.commit().await?;
            return Ok(manifest);
        }
        let agent_id: String = sqlx::query_scalar("SELECT agent_id FROM threads WHERE id=$1")
            .bind(thread_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                CustomError::Invalid("Cannot bind Custom: Thread does not exist".into())
            })?;
        // Same agent lock as put. Lock Thread only afterwards, then recheck
        // mount: concurrent first Attempts must receive exactly one manifest.
        sqlx::query("SELECT id FROM agents WHERE id=$1 FOR UPDATE")
            .bind(&agent_id)
            .fetch_one(&mut *tx)
            .await?;
        let row = sqlx::query(
            "SELECT agent_id,initiating_principal_id FROM threads WHERE id=$1 FOR UPDATE",
        )
        .bind(thread_id)
        .fetch_one(&mut *tx)
        .await?;
        if row.try_get::<String, _>("agent_id")? != agent_id {
            return Err(CustomError::Integrity(
                "Thread Agent changed during Custom binding".into(),
            )
            .into());
        }
        if let Some(manifest) = load_manifest(&mut tx, thread_id).await? {
            tx.commit().await?;
            return Ok(manifest);
        }
        let principal: Option<String> = row.try_get("initiating_principal_id")?;
        // Keep the same durable Context boundary as SQLite, including nested
        // delegates and new Threads after restart. Never fetch suppressed bodies.
        let suppress_custom: bool = sqlx::query_scalar(
            "WITH RECURSIVE ancestry(context_id) AS (
                SELECT context_id FROM threads WHERE id=$1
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
            sqlx::query(&format!("{SELECT_VERSION} WHERE h.agent_id=$1 AND (h.principal_scope IS NULL OR h.principal_scope=$2) AND v.revision=h.current_revision AND v.enabled ORDER BY h.namespace,h.principal_scope NULLS FIRST,h.entry_id"))
                .bind(&agent_id).bind(&principal).fetch_all(&mut *tx).await?.into_iter().map(record).collect::<Result<Vec<_>, _>>()?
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
        sqlx::query("INSERT INTO thread_custom_mounts(thread_id,agent_id,initiating_principal_id,manifest_hash,compiler_hash,bound_at) VALUES($1,$2,$3,$4,$5,$6)")
            .bind(thread_id).bind(&manifest.agent_id).bind(&manifest.initiating_principal_id).bind(&manifest.manifest_hash)
            .bind(&manifest.compiler_hash).bind(manifest.bound_at.to_rfc3339()).execute(&mut *tx).await?;
        for (ordinal, entry) in manifest.entries.iter().enumerate() {
            sqlx::query("INSERT INTO thread_custom_bindings(thread_id,entry_id,revision,ordinal) VALUES($1,$2,$3,$4)")
                .bind(thread_id).bind(&entry.entry_id).bind(entry.revision as i64).bind(ordinal as i64).execute(&mut *tx).await?;
        }
        manifest.context_custom()?;
        tx.commit().await?;
        Ok(manifest)
    }

    async fn get_thread_custom(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadCustomManifest>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        load_manifest(&mut connection, thread_id).await
    }
}
