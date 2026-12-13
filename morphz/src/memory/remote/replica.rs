//! Disposable computation replica. TEMP triggers capture the final row delta
//! of native transactions, including cascades; rollbacks erase their journal
//! entries too. No Runtime acknowledgement is produced by this module.
use super::protocol::{Change, StoreError};
use crate::config::SqliteStorageConfig;
use crate::memory::sqlite::SqliteStore;
use futures_util::TryStreamExt;
use sha2::{Digest, Sha256};
use sqlx::{Row, Sqlite, SqlitePool};
use std::sync::Arc;

pub(super) struct Table {
    name: String,
    columns: Vec<String>,
}

const REPLICA_DIR_ENV: &str = "MORPHZ_REMOTE_REPLICA_DIR";

struct ReplicaDiskGuard {
    dir: std::path::PathBuf,
    db_path: std::path::PathBuf,
}

impl Drop for ReplicaDiskGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.db_path);
        let _ = std::fs::remove_file(format!("{}-wal", self.db_path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", self.db_path.display()));
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn ensure_safe_base_dir(path: &std::path::Path) -> Result<(), StoreError> {
    if !path.is_absolute() {
        return Err("remote Store replica directory must be an absolute path".into());
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("remote Store replica directory cannot be a symlink".into());
            }
            if !meta.file_type().is_dir() {
                return Err("remote Store replica path must be a directory".into());
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(path)?;
            let meta = std::fs::symlink_metadata(path)?;
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err("remote Store replica directory must not be a symlink".into());
            }
            Ok(())
        }
        Err(err) => Err(Box::new(err)),
    }
}

fn resolve_replica_base_candidates(
    explicit_base: Option<&std::path::Path>,
) -> Result<(Vec<std::path::PathBuf>, bool), StoreError> {
    if let Some(base) = explicit_base {
        ensure_safe_base_dir(base)?;
        return Ok((vec![base.to_path_buf()], true));
    }
    if let Some(env_val) = std::env::var_os(REPLICA_DIR_ENV) {
        let trimmed = env_val.to_string_lossy();
        let trimmed = trimmed.trim();
        if !trimmed.is_empty() {
            let path = std::path::PathBuf::from(trimmed);
            ensure_safe_base_dir(&path)?;
            return Ok((vec![path], true));
        }
    }
    #[cfg(target_os = "linux")]
    let persistent_tmp = (std::env::var_os("TMPDIR").is_none_or(|v| v.is_empty()))
        .then(|| {
            let var_tmp = std::path::Path::new("/var/tmp");
            std::fs::symlink_metadata(var_tmp)
                .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.file_type().is_dir())
                .then(|| var_tmp.to_path_buf())
        })
        .flatten();
    #[cfg(not(target_os = "linux"))]
    let persistent_tmp = None;
    let candidates = persistent_tmp
        .into_iter()
        .chain(std::iter::once(std::env::temp_dir()))
        .collect();
    Ok((candidates, false))
}

fn create_replica_disk_guard_in_base(base: &std::path::Path) -> std::io::Result<ReplicaDiskGuard> {
    let pid = std::process::id();
    for _ in 0..16 {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|err| {
            std::io::Error::other(format!("cannot generate replica directory name: {err}"))
        })?;
        let hex: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let dir = base.join(format!("morphz-replica-{pid}-{hex}"));
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&dir) {
            Ok(()) => {
                let db_path = dir.join("replica.sqlite");
                return Ok(ReplicaDiskGuard { dir, db_path });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "exhausted attempts to allocate unique replica directory",
    ))
}

fn create_replica_disk_guard(
    explicit_base: Option<&std::path::Path>,
) -> Result<ReplicaDiskGuard, StoreError> {
    let (candidates, strict) = resolve_replica_base_candidates(explicit_base)?;
    let total = candidates.len();
    for (idx, base) in candidates.into_iter().enumerate() {
        match create_replica_disk_guard_in_base(&base) {
            Ok(guard) => return Ok(guard),
            Err(err) => {
                let is_last = idx + 1 >= total;
                if strict || is_last {
                    return Err(Box::new(err));
                }
            }
        }
    }
    Err("no writable replica directory available".into())
}

pub(super) struct Replica {
    // Drop order: `store` must close before `_disk_guard` removes the directory.
    pub store: Arc<SqliteStore>,
    _disk_guard: ReplicaDiskGuard,
    pub schema: String,
    pub before_fork_schema: String,
    pub revision: u64,
    pub sequence: u64,
    pub generation: u64,
    tables: Vec<Table>,
    suspended_triggers: std::sync::Mutex<Vec<String>>,
    #[cfg(test)]
    pub last_export_materialized_rows: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub last_export_materialized_bytes: std::sync::atomic::AtomicUsize,
}

fn legacy_table_mapping(source_table: &str) -> (&str, Option<&'static [&'static str]>) {
    match source_table {
        "session_discussions" => (
            "session_lanes",
            Some(&[
                "session_id",
                "id",
                "principal_id",
                "context_id",
                "source_event_id",
                "source_key",
                "title",
                "preview",
                "locator_json",
                "main_visible",
                "created_at_micros",
            ]),
        ),
        "session_discussion_roots" => (
            "session_lane_roots",
            Some(&[
                "session_id",
                "root_turn_id",
                "lane_id",
                "principal_id",
                "context_id",
                "input_bytes_bound",
                "main_visible",
            ]),
        ),
        "events" => (
            "events",
            Some(&[
                "id",
                "timestamp",
                "actor",
                "type",
                "topic",
                "context_id",
                "session_id",
                "thread_id",
                "activation_id",
                "root_turn_id",
                "objective_id",
                "payload",
                "main_presentation",
                "lane_id",
            ]),
        ),
        "session_message_timeline" => (
            "session_message_timeline",
            Some(&[
                "session_id",
                "entry_id",
                "source_event_id",
                "source_sequence",
                "root_turn_id",
                "attempt_id",
                "visible_at_micros",
                "output_visible_at_micros",
                "display_kind",
                "is_final",
                "metadata_only",
                "lane_id",
                "main_visible",
            ]),
        ),
        "session_message_requests" => (
            "session_message_requests",
            Some(&[
                "session_id",
                "client_message_id",
                "event_id",
                "request_fingerprint",
                "created_at",
                "lane_id",
            ]),
        ),
        "agent_rom_heads" => (
            "agent_custom_heads",
            Some(&[
                "entry_id",
                "agent_id",
                "namespace",
                "principal_scope",
                "current_revision",
                "created_at",
                "updated_at",
            ]),
        ),
        "agent_rom_versions" => (
            "agent_custom_versions",
            Some(&[
                "entry_id",
                "revision",
                "schema_tag",
                "canonical_sexpr",
                "canonical_format_version",
                "content_hash",
                "enabled",
                "created_by",
                "created_at",
                "canonical_authoring_state",
            ]),
        ),
        "agent_rom_command_receipts" => (
            "agent_custom_command_receipts",
            Some(&[
                "command_id",
                "actor_authority_id",
                "request_hash",
                "entry_id",
                "expected_revision",
                "committed_revision",
                "committed_at",
            ]),
        ),
        "thread_rom_mounts" => (
            "thread_custom_mounts",
            Some(&[
                "thread_id",
                "agent_id",
                "initiating_principal_id",
                "manifest_hash",
                "compiler_hash",
                "bound_at",
            ]),
        ),
        "thread_rom_bindings" => (
            "thread_custom_bindings",
            Some(&["thread_id", "entry_id", "revision", "ordinal"]),
        ),
        "experimental_contextdb_contexts" => (
            "contextdb_contexts",
            Some(&[
                "context_id",
                "tenant_id",
                "agent_id",
                "revision",
                "root_node_id",
                "root_hash",
                "schema_version",
                "created_at",
                "updated_at",
            ]),
        ),
        "experimental_contextdb_runtime_heads" => (
            "contextdb_runtime_heads",
            Some(&[
                "context_id",
                "revision",
                "state_hash",
                "head_event_id",
                "updated_at",
            ]),
        ),
        "experimental_contextdb_nodes" => (
            "contextdb_nodes",
            Some(&[
                "context_id",
                "node_id",
                "parent_id",
                "order_key",
                "owner_domain",
                "node_revision",
                "body_sexpr",
                "content_hash",
                "subtree_hash",
            ]),
        ),
        "experimental_contextdb_receipts" => (
            "contextdb_receipts",
            Some(&[
                "context_id",
                "idempotency_key",
                "request_hash",
                "receipt_json",
                "committed_at",
            ]),
        ),
        other => (other, None),
    }
}

fn ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}
fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn values_expression(table: &Table, prefix: &str) -> String {
    let fields = table
        .columns
        .iter()
        .map(|name| {
            let field = format!("{prefix}{}", ident(name));
            format!(
                "CASE typeof({field}) WHEN 'null' THEN json_array('null') \
            WHEN 'integer' THEN json_array('integer', CAST({field} AS TEXT)) \
            WHEN 'real' THEN json_array('real', printf('%!.26g', {field})) \
            WHEN 'blob' THEN json_array('blob', hex({field})) \
            ELSE json_array('text', {field}) END"
            )
        })
        .collect::<Vec<_>>();
    format!("json_array({})", fields.join(","))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub(super) enum LegacyMigratedTable {
    AgentRomCommandReceipts = 0,
    AgentRomHeads = 1,
    AgentRomVersions = 2,
    CognitiveStoreControl = 3,
    ContextHeads = 4,
    ExperimentalContextdbContexts = 5,
    ExperimentalContextdbNodes = 6,
    ExperimentalContextdbReceipts = 7,
    ExperimentalContextdbRuntimeHeads = 8,
    MindProjections = 9,
    SessionDiscussionRoots = 10,
    SessionDiscussions = 11,
    SignalOutbox = 12,
    ThreadRomBindings = 13,
    ThreadRomMounts = 14,
}

impl LegacyMigratedTable {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "agent_rom_command_receipts" => Some(Self::AgentRomCommandReceipts),
            "agent_rom_heads" => Some(Self::AgentRomHeads),
            "agent_rom_versions" => Some(Self::AgentRomVersions),
            "cognitive_store_control" => Some(Self::CognitiveStoreControl),
            "context_heads" => Some(Self::ContextHeads),
            "experimental_contextdb_contexts" => Some(Self::ExperimentalContextdbContexts),
            "experimental_contextdb_nodes" => Some(Self::ExperimentalContextdbNodes),
            "experimental_contextdb_receipts" => Some(Self::ExperimentalContextdbReceipts),
            "experimental_contextdb_runtime_heads" => Some(Self::ExperimentalContextdbRuntimeHeads),
            "mind_projections" => Some(Self::MindProjections),
            "session_discussion_roots" => Some(Self::SessionDiscussionRoots),
            "session_discussions" => Some(Self::SessionDiscussions),
            "signal_outbox" => Some(Self::SignalOutbox),
            "thread_rom_bindings" => Some(Self::ThreadRomBindings),
            "thread_rom_mounts" => Some(Self::ThreadRomMounts),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::AgentRomCommandReceipts => "agent_rom_command_receipts",
            Self::AgentRomHeads => "agent_rom_heads",
            Self::AgentRomVersions => "agent_rom_versions",
            Self::CognitiveStoreControl => "cognitive_store_control",
            Self::ContextHeads => "context_heads",
            Self::ExperimentalContextdbContexts => "experimental_contextdb_contexts",
            Self::ExperimentalContextdbNodes => "experimental_contextdb_nodes",
            Self::ExperimentalContextdbReceipts => "experimental_contextdb_receipts",
            Self::ExperimentalContextdbRuntimeHeads => "experimental_contextdb_runtime_heads",
            Self::MindProjections => "mind_projections",
            Self::SessionDiscussionRoots => "session_discussion_roots",
            Self::SessionDiscussions => "session_discussions",
            Self::SignalOutbox => "signal_outbox",
            Self::ThreadRomBindings => "thread_rom_bindings",
            Self::ThreadRomMounts => "thread_rom_mounts",
        }
    }
}

#[derive(Debug, Default)]
pub(super) struct Batch2LegacyImportState {
    pub staging_created: bool,
    pub saw_retired_tables: bool,
    pub canonical_rows: [usize; 4],
    pub experimental_rows: [usize; 4],
    pub exact_overlap_rows: [usize; 4],
}

impl Batch2LegacyImportState {
    fn saw_experimental_contextdb(&self) -> bool {
        self.experimental_rows.iter().any(|&count| count > 0)
    }
}

fn contextdb_table_index(table_name: &str) -> Option<(usize, bool)> {
    match table_name {
        "contextdb_contexts" => Some((0, false)),
        "contextdb_runtime_heads" => Some((1, false)),
        "contextdb_nodes" => Some((2, false)),
        "contextdb_receipts" => Some((3, false)),
        "experimental_contextdb_contexts" => Some((0, true)),
        "experimental_contextdb_runtime_heads" => Some((1, true)),
        "experimental_contextdb_nodes" => Some((2, true)),
        "experimental_contextdb_receipts" => Some((3, true)),
        _ => None,
    }
}

fn batch2_retired_staging_spec(
    table_name: &str,
) -> Option<(&'static str, &'static [&'static str])> {
    match table_name {
        "cognitive_store_control" => Some((
            "batch2_legacy_cognitive_store_control",
            &["singleton", "active_store", "updated_at"],
        )),
        "signal_outbox" => Some((
            "batch2_legacy_signal_outbox",
            &[
                "event_id",
                "status",
                "signal_id",
                "created_at",
                "resolved_at",
            ],
        )),
        "mind_projections" => Some((
            "batch2_legacy_mind_projections",
            &[
                "context_id",
                "revision",
                "state_json",
                "state_hash",
                "updated_at",
            ],
        )),
        "context_heads" => Some((
            "batch2_legacy_context_heads",
            &[
                "context_id",
                "revision",
                "projection_hash",
                "head_event_id",
                "updated_at",
            ],
        )),
        _ => None,
    }
}

/// Fixed-memory plan (`<= 256 KiB` = `16,384` compact `(LegacyMigratedTable, i64)` entries)
/// recorded during the initial snapshot pass so ordinary migrations clean up legacy keys
/// with zero extra `page()` calls, while overflowed tables resume via exact per-table range
/// cursors (`[table_name, last_buffered_key]`) without scanning unrelated tables.
pub(super) const LEGACY_TOMBSTONE_BUFFER_MAX_KEYS: usize = 16_384;

pub(super) struct LegacyTombstonePlan {
    max_buffered_keys: usize,
    pub buffered_keys: Vec<(LegacyMigratedTable, i64)>,
    pub overflow_resume_key_by_table:
        std::collections::BTreeMap<LegacyMigratedTable, Option<String>>,
    last_buffered_key_by_table: std::collections::BTreeMap<LegacyMigratedTable, String>,
}

impl Default for LegacyTombstonePlan {
    fn default() -> Self {
        Self::with_max_buffered_keys(LEGACY_TOMBSTONE_BUFFER_MAX_KEYS)
    }
}

impl LegacyTombstonePlan {
    pub fn with_max_buffered_keys(max_buffered_keys: usize) -> Self {
        Self {
            max_buffered_keys,
            buffered_keys: Vec::new(),
            overflow_resume_key_by_table: std::collections::BTreeMap::new(),
            last_buffered_key_by_table: std::collections::BTreeMap::new(),
        }
    }

    pub fn record_legacy_key(&mut self, table: LegacyMigratedTable, key: &str, rowid: i64) {
        if self.overflow_resume_key_by_table.contains_key(&table) {
            return;
        }
        if self.buffered_keys.len() < self.max_buffered_keys && rowid.to_string() == key {
            self.buffered_keys.push((table, rowid));
            self.last_buffered_key_by_table
                .insert(table, key.to_string());
        } else {
            let resume_from = self.last_buffered_key_by_table.get(&table).cloned();
            self.overflow_resume_key_by_table.insert(table, resume_from);
        }
    }
}

/// Provable upper bound on the serialized JSON byte size of a `Change` record
/// (`{"table":"...","key":"...","values":[...]}, `), accounting for full JSON string
/// escaping (`\\`, `\"`, `\u00XX`) via SQLite `json_quote` and hex expansion on BLOBs.
fn serialized_row_bytes_upper_bound_expression(table: &Table) -> String {
    let base_overhead = 64usize + table.name.len();
    let cols = table
        .columns
        .iter()
        .map(|name| {
            let field = ident(name);
            format!(
                "CASE typeof({field}) \
                 WHEN 'null' THEN 10 \
                 WHEN 'integer' THEN 36 \
                 WHEN 'real' THEN 48 \
                 WHEN 'blob' THEN octet_length({field}) * 2 + 12 \
                 ELSE octet_length(json_quote({field})) + 10 END"
            )
        })
        .collect::<Vec<_>>()
        .join(" + ");
    if cols.is_empty() {
        format!("{base_overhead}")
    } else {
        format!("{base_overhead} + {cols}")
    }
}

impl Replica {
    pub async fn create() -> Result<Self, StoreError> {
        Self::create_with_base(None).await
    }

    #[cfg(test)]
    pub(super) async fn create_in_dir(dir: &std::path::Path) -> Result<Self, StoreError> {
        Self::create_with_base(Some(dir)).await
    }

    async fn create_with_base(explicit_base: Option<&std::path::Path>) -> Result<Self, StoreError> {
        // Disposable disk-backed SQLite replica: keeps the single-connection
        // operation-serialized execution cache semantics while bounding RSS
        // via cache_size and avoiding in-memory DB capacity limits.
        let disk_guard = create_replica_disk_guard(explicit_base)?;
        let config = SqliteStorageConfig {
            max_connections: 1,
            ..Default::default()
        };
        let store =
            Arc::new(SqliteStore::new_disposable_replica(&disk_guard.db_path, &config).await?);
        let pool = store.computation_pool();
        let mut tables = Vec::new();
        for row in sqlx::query("PRAGMA main.table_list")
            .fetch_all(pool)
            .await?
        {
            let name: String = row.try_get("name")?;
            let kind: String = row.try_get("type")?;
            if name == "sqlite_sequence" {
                return Err(
                    "remote Store requires an explicit capture contract for AUTOINCREMENT counters"
                        .into(),
                );
            }
            if name.starts_with("sqlite_") || kind == "shadow" {
                continue;
            }
            // These read-only projections own no rows. Their DDL is included
            // in the schema hash below; all source tables are journaled.
            if kind == "view"
                && matches!(
                    name.as_str(),
                    "activation_pending_approval_waits" | "contextdb_resolved_nodes"
                )
            {
                continue;
            }
            if kind == "virtual" && name == "recall_documents_fts" {
                continue;
            }
            if kind != "table" || row.try_get::<i64, _>("wr")? != 0 {
                return Err(
                    format!("remote Store needs a capture contract for {kind} {name}").into(),
                );
            }
            let mut columns = Vec::new();
            for column in sqlx::query(&format!("PRAGMA main.table_xinfo({})", literal(&name)))
                .fetch_all(pool)
                .await?
            {
                if column.try_get::<i64, _>("hidden")? != 0 {
                    return Err(
                        format!("remote Store does not admit generated columns in {name}").into(),
                    );
                }
                let column: String = column.try_get("name")?;
                if column.eq_ignore_ascii_case("_rowid_") {
                    return Err("remote Store row identity is shadowed by a column".into());
                }
                columns.push(column);
            }
            tables.push(Table { name, columns });
        }
        tables.sort_by(|a, b| a.name.cmp(&b.name));
        let ddl: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
        ).fetch_all(pool).await?;
        // Data-only migrations also change compatibility even when DDL does not.
        // Include their identities, not wall-clock-dependent applied_at values.
        let migrations: Vec<String> =
            sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version")
                .fetch_all(pool)
                .await?;
        // Admit exactly the direct predecessor, not an arbitrary head that
        // happens to lack migration markers. The v1 change is additive.
        let mut fork_objects =
            std::collections::HashSet::from(["idx_events_mind_tail", "contextdb_resolved_nodes"]);
        for sql in crate::memory::cognitive_snapshot::SCHEMA
            .iter()
            .chain(crate::memory::cognitive_branch::SCHEMA)
            .chain(crate::memory::fork_workspace::SCHEMA)
            .chain(crate::context_db_fork::SCHEMA)
            .chain(crate::memory::fork_recall::SCHEMA)
        {
            let name = sql
                .split_once("IF NOT EXISTS ")
                .and_then(|(_, tail)| tail.split([' ', '(', '\n']).next())
                .ok_or("Unknown cognitive schema shape")?;
            fork_objects.insert(name);
        }
        let prior_ddl = ddl
            .iter()
            .filter(|(_, name, _)| !fork_objects.contains(name.as_str()))
            .collect::<Vec<_>>();
        let prior_markers = migrations
            .iter()
            .filter(|m| !super::FORK_MIGRATIONS.contains(&m.as_str()))
            .collect::<Vec<_>>();
        let before_fork_schema = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(prior_ddl, prior_markers))?)
        );
        let schema = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(ddl, migrations))?)
        );
        Ok(Self {
            store,
            _disk_guard: disk_guard,
            schema,
            before_fork_schema,
            revision: 0,
            sequence: 0,
            generation: 0,
            tables,
            suspended_triggers: std::sync::Mutex::new(Vec::new()),
            #[cfg(test)]
            last_export_materialized_rows: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            last_export_materialized_bytes: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    pub(super) fn storage_path(&self) -> &std::path::Path {
        &self._disk_guard.db_path
    }

    pub fn pool(&self) -> &SqlitePool {
        self.store.computation_pool()
    }

    pub async fn install_journal(&self) -> Result<(), StoreError> {
        sqlx::query("CREATE TEMP TABLE remote_delta (table_name TEXT NOT NULL, row_key TEXT NOT NULL, row_values TEXT, PRIMARY KEY(table_name, row_key))")
            .execute(self.pool()).await?;
        for table in &self.tables {
            let name = literal(&table.name);
            let upsert = format!(
                "INSERT INTO remote_delta VALUES ({name}, CAST(NEW._rowid_ AS TEXT), {}) \
                ON CONFLICT(table_name, row_key) DO UPDATE SET row_values = excluded.row_values;",
                values_expression(table, "NEW.")
            );
            let delete = format!(
                "INSERT INTO remote_delta VALUES ({name}, CAST(OLD._rowid_ AS TEXT), NULL) \
                ON CONFLICT(table_name, row_key) DO UPDATE SET row_values = NULL;"
            );
            for (suffix, event, statements) in [
                ("i", "INSERT", upsert.clone()),
                ("d", "DELETE", delete.clone()),
                ("u", "UPDATE", format!("{delete} {upsert}")),
            ] {
                let condition = if event == "UPDATE" {
                    let unchanged = table
                        .columns
                        .iter()
                        .map(|column| format!("OLD.{} IS NEW.{}", ident(column), ident(column)))
                        .collect::<Vec<_>>()
                        .join(" AND ");
                    format!(" WHEN NOT (OLD._rowid_ IS NEW._rowid_ AND {unchanged})")
                } else {
                    String::new()
                };
                let sql = format!("CREATE TEMP TRIGGER {} AFTER {event} ON main.{}{condition} BEGIN {statements} END",
                    ident(&format!("remote_{}_{suffix}", table.name)), ident(&table.name));
                sqlx::query(&sql).execute(self.pool()).await?;
            }
        }
        Ok(())
    }

    pub async fn changes(&self) -> Result<Vec<Change>, StoreError> {
        let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT table_name, row_key, row_values FROM temp.remote_delta ORDER BY table_name, row_key",
        ).fetch_all(self.pool()).await?;
        rows.into_iter()
            .map(|(table, key, values)| {
                Ok(Change {
                    table,
                    key,
                    values: values
                        .map(|value| serde_json::from_str(&value))
                        .transpose()?,
                })
            })
            .collect()
    }

    pub async fn clear_journal(&self) -> Result<(), StoreError> {
        sqlx::query("DELETE FROM temp.remote_delta")
            .execute(self.pool())
            .await?;
        Ok(())
    }

    pub async fn seed(&self) -> Result<Vec<Change>, StoreError> {
        let mut changes = Vec::new();
        for table in &self.tables {
            let rows: Vec<(String, String)> = sqlx::query_as(&format!(
                "SELECT CAST(_rowid_ AS TEXT), {} FROM {} ORDER BY _rowid_",
                values_expression(table, ""),
                ident(&table.name),
            ))
            .fetch_all(self.pool())
            .await?;
            for (key, values) in rows {
                changes.push(Change {
                    table: table.name.clone(),
                    key,
                    values: Some(serde_json::from_str(&values)?),
                });
            }
        }
        Ok(changes)
    }

    /// Called only on a freshly constructed replica, before journal capture.
    /// A failed or cancelled import is discarded in its entirety by the caller.
    pub async fn clear_seed(&self) -> Result<(), StoreError> {
        // Suspend non-FTS triggers while restoring snapshot rows. Snapshot
        // tables are exported alphabetically (e.g. `thread_signals` before
        // `threads`, `schedules` before `threads`, `approval_requests` before
        // `execution_jobs`), so firing derived-column `AFTER INSERT` triggers
        // before parent tables are imported would overwrite valid restored
        // `directory_*` columns with NULL.
        let triggers: Vec<(String, String)> = sqlx::query_as(
            "SELECT name, sql FROM sqlite_schema \
             WHERE type = 'trigger' AND sql IS NOT NULL \
               AND name NOT LIKE 'recall_documents_%' \
             ORDER BY name",
        )
        .fetch_all(self.pool())
        .await?;
        let mut saved = Vec::with_capacity(triggers.len());
        for (name, sql) in triggers {
            sqlx::query(&format!("DROP TRIGGER IF EXISTS {}", ident(&name)))
                .execute(self.pool())
                .await?;
            saved.push(sql);
        }
        {
            let mut guard = self
                .suspended_triggers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *guard = saved;
        }
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(self.pool())
            .await?;
        let mut tx = self.pool().begin().await?;
        for table in &self.tables {
            sqlx::query(&format!("DELETE FROM {}", ident(&table.name)))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn import(&self, records: &[Change]) -> Result<(), StoreError> {
        if records.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool().begin().await?;
        for record in records {
            self.import_record_into_conn(&mut tx, &record.table, record, false)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Explicit cross-version snapshot import for legacy pre-Session-Lane,
    /// pre-Custom-table-rename, and pre-Batch-2 ContextDB snapshots
    /// (`session_discussions*`, `agent_rom_*`, `thread_rom_*`,
    /// `experimental_contextdb_*`, and retired `signal_outbox` /
    /// `mind_projections` / `context_heads` / `cognitive_store_control`).
    /// Columns are mapped explicitly by legacy column name into the current
    /// Replica column order so column reordering can never shift fields.
    /// Any unrecognized table or column-count mismatch fails cleanly with a
    /// schema mismatch error without mutating the remote authority.
    pub async fn import_legacy_records(
        &self,
        records: &[Change],
        tombstone_plan: &mut LegacyTombstonePlan,
        batch2_state: &mut Batch2LegacyImportState,
    ) -> Result<(), StoreError> {
        if records.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool().begin().await?;
        for record in records {
            if let Some((staging_table, cols)) = batch2_retired_staging_spec(record.table.as_str())
            {
                let values = record
                    .values
                    .as_ref()
                    .ok_or("remote RuntimeStore schema mismatch; explicit migration required")?;
                if values.len() != cols.len() {
                    return Err(
                        "remote RuntimeStore schema mismatch; explicit migration required".into(),
                    );
                }
                if !batch2_state.staging_created {
                    self.create_batch2_retired_staging_tables(&mut tx).await?;
                    batch2_state.staging_created = true;
                }
                let rowid = record.key.parse::<i64>().map_err(|_| -> StoreError {
                    "remote RuntimeStore schema mismatch; explicit migration required".into()
                })?;
                let col_list = cols.iter().map(|c| ident(c)).collect::<Vec<_>>().join(",");
                let placeholders = vec!["?"; values.len() + 1].join(",");
                let stmt = format!(
                    "INSERT INTO temp.{} (_rowid_, {col_list}) VALUES ({placeholders})",
                    ident(staging_table)
                );
                let mut query = sqlx::query(&stmt).bind(rowid);
                for value in values {
                    query = bind_value(query, value)?;
                }
                query.execute(&mut *tx).await.map_err(|_| -> StoreError {
                    "remote RuntimeStore schema mismatch; explicit migration required".into()
                })?;
                batch2_state.saw_retired_tables = true;
                let legacy_table = LegacyMigratedTable::from_name(record.table.as_str())
                    .ok_or("remote RuntimeStore schema mismatch; explicit migration required")?;
                tombstone_plan.record_legacy_key(legacy_table, record.key.as_str(), rowid);
                continue;
            }

            let (target_table, legacy_columns) = legacy_table_mapping(record.table.as_str());
            let values = record
                .values
                .as_ref()
                .ok_or("remote RuntimeStore schema mismatch; explicit migration required")?;
            let mapped_record = if let Some(src_cols) = legacy_columns {
                let table = self
                    .tables
                    .iter()
                    .find(|table| table.name == target_table)
                    .ok_or("remote RuntimeStore schema mismatch; explicit migration required")?;
                if values.len() != src_cols.len() || table.columns.len() != src_cols.len() {
                    return Err(
                        "remote RuntimeStore schema mismatch; explicit migration required".into(),
                    );
                }
                let mut reordered = Vec::with_capacity(table.columns.len());
                for dest_col in &table.columns {
                    let src_index = src_cols
                        .iter()
                        .position(|col| *col == dest_col.as_str())
                        .ok_or(
                            "remote RuntimeStore schema mismatch; explicit migration required",
                        )?;
                    reordered.push(values[src_index].clone());
                }
                Change {
                    table: target_table.to_string(),
                    key: record.key.clone(),
                    values: Some(reordered),
                }
            } else {
                record.clone()
            };

            let mut replace_existing = true;
            let mut skip_insert = false;
            if let Some((idx, is_experimental)) = contextdb_table_index(record.table.as_str()) {
                let opposite_rows = if is_experimental {
                    batch2_state.experimental_rows[idx] += 1;
                    batch2_state.canonical_rows[idx]
                } else {
                    batch2_state.canonical_rows[idx] += 1;
                    batch2_state.experimental_rows[idx]
                };
                if opposite_rows > 0 {
                    let table = self.tables.iter().find(|t| t.name == target_table).ok_or(
                        "remote RuntimeStore schema mismatch; explicit migration required",
                    )?;
                    let rowid = record.key.parse::<i64>().map_err(|_| -> StoreError {
                        "remote RuntimeStore schema mismatch; explicit migration required".into()
                    })?;
                    let existing_json: Option<String> = sqlx::query_scalar(&format!(
                        "SELECT {} FROM {} WHERE _rowid_ = ?",
                        values_expression(table, ""),
                        ident(&table.name)
                    ))
                    .bind(rowid)
                    .fetch_optional(&mut *tx)
                    .await?;
                    if let Some(json) = existing_json {
                        let existing_values: Vec<Vec<String>> = serde_json::from_str(&json)?;
                        if Some(&existing_values) == mapped_record.values.as_ref() {
                            batch2_state.exact_overlap_rows[idx] += 1;
                            skip_insert = true;
                        } else {
                            return Err(
                                "remote RuntimeStore schema mismatch; conflicting experimental_contextdb_* and contextdb_* rows"
                                    .into(),
                            );
                        }
                    }
                    replace_existing = false;
                } else if is_experimental {
                    replace_existing = false;
                }
            }

            if !skip_insert {
                self.import_record_into_conn(
                    &mut tx,
                    target_table,
                    &mapped_record,
                    replace_existing,
                )
                .await
                .map_err(|_| -> StoreError {
                    "remote RuntimeStore schema mismatch; explicit migration required".into()
                })?;
            }
            if let Some(legacy_table) = LegacyMigratedTable::from_name(record.table.as_str()) {
                let rowid = record.key.parse::<i64>().map_err(|_| -> StoreError {
                    "remote RuntimeStore schema mismatch; explicit migration required".into()
                })?;
                tombstone_plan.record_legacy_key(legacy_table, record.key.as_str(), rowid);
            }
        }
        tx.commit().await?;
        Ok(())
    }

    async fn create_batch2_retired_staging_tables(
        &self,
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), StoreError> {
        for ddl in [
            "CREATE TEMP TABLE IF NOT EXISTS batch2_legacy_cognitive_store_control (
                singleton INTEGER PRIMARY KEY,
                active_store TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )",
            "CREATE TEMP TABLE IF NOT EXISTS batch2_legacy_signal_outbox (
                event_id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                signal_id TEXT,
                created_at TEXT NOT NULL,
                resolved_at TEXT
            )",
            "CREATE TEMP TABLE IF NOT EXISTS batch2_legacy_mind_projections (
                context_id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL,
                state_json TEXT NOT NULL,
                state_hash TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )",
            "CREATE TEMP TABLE IF NOT EXISTS batch2_legacy_context_heads (
                context_id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL,
                projection_hash TEXT NOT NULL,
                head_event_id TEXT,
                updated_at TEXT NOT NULL
            )",
        ] {
            sqlx::query(ddl).execute(&mut *conn).await?;
        }
        Ok(())
    }

    async fn drop_batch2_retired_staging_tables(&self) {
        for table in [
            "batch2_legacy_cognitive_store_control",
            "batch2_legacy_signal_outbox",
            "batch2_legacy_mind_projections",
            "batch2_legacy_context_heads",
        ] {
            let _ = sqlx::query(&format!("DROP TABLE IF EXISTS temp.{}", ident(table)))
                .execute(self.pool())
                .await;
        }
    }

    pub(super) async fn finalize_batch2_legacy_import(
        &self,
        has_batch2: bool,
        batch2_state: &Batch2LegacyImportState,
    ) -> Result<(), StoreError> {
        let result = self
            .validate_batch2_legacy_import_inner(has_batch2, batch2_state)
            .await;
        if batch2_state.staging_created {
            self.drop_batch2_retired_staging_tables().await;
        }
        result
    }

    async fn validate_batch2_legacy_import_inner(
        &self,
        has_batch2: bool,
        batch2_state: &Batch2LegacyImportState,
    ) -> Result<(), StoreError> {
        if has_batch2 {
            if batch2_state.saw_experimental_contextdb() || batch2_state.saw_retired_tables {
                return Err(
                    "remote RuntimeStore schema mismatch; snapshot marks Batch 2 complete but still contains legacy ContextDB or retired rows"
                        .into(),
                );
            }
            return Ok(());
        }

        for idx in 0..4 {
            if batch2_state.experimental_rows[idx] > 0
                && batch2_state.canonical_rows[idx] > 0
                && batch2_state.exact_overlap_rows[idx] != batch2_state.canonical_rows[idx]
                && batch2_state.exact_overlap_rows[idx] != batch2_state.experimental_rows[idx]
            {
                return Err(
                    "remote RuntimeStore schema mismatch; snapshot contains conflicting experimental_contextdb_* and contextdb_* rows"
                        .into(),
                );
            }
        }

        if batch2_state.staging_created {
            let mut tx = self.pool().begin().await?;
            let active_store = sqlx::query_scalar::<_, String>(
                "SELECT active_store FROM temp.batch2_legacy_cognitive_store_control WHERE singleton = 1",
            )
            .fetch_optional(&mut *tx)
            .await?;
            match active_store.as_deref() {
                None | Some("context_db") => {}
                Some("legacy") => {
                    return Err(
                        "remote cognitive_store_control selects retired 'legacy' store; migrate to ContextDB before restoring"
                            .into(),
                    );
                }
                Some(other) => {
                    return Err(format!(
                        "remote cognitive_store_control selects unsupported store '{other}'; migrate before restoring"
                    )
                    .into());
                }
            }

            let has_unresolved: bool = sqlx::query_scalar::<_, i64>(
                "SELECT EXISTS(SELECT 1 FROM temp.batch2_legacy_signal_outbox WHERE status IS NULL OR status NOT IN ('materialized', 'discarded'))",
            )
            .fetch_one(&mut *tx)
            .await?
                != 0;
            if has_unresolved {
                return Err(
                    "remote signal_outbox still contains pending or unresolved rows; materialize or repair legacy signals before restoring"
                        .into(),
                );
            }

            crate::memory::sqlite::validate_sqlite_batch2_legacy_equivalence(
                &mut tx,
                Some("contextdb_"),
                Some("temp.batch2_legacy_mind_projections"),
                Some("temp.batch2_legacy_context_heads"),
            )
            .await?;
            tx.commit().await?;
        }

        Ok(())
    }

    /// Exports rows from a single table in bounded keyset batches (`_rowid_ > after_rowid`,
    /// or from the smallest `_rowid_` including `i64::MIN`, negative keys, and `0` when
    /// `after_rowid` is `None`), enforcing both row and provable serialized JSON byte budgets
    /// before materializing bodies.
    pub async fn export_table_batch(
        &self,
        table_name: &str,
        after_rowid: Option<i64>,
        max_rows: i64,
        max_bytes: usize,
    ) -> Result<(Vec<Change>, Option<i64>), StoreError> {
        let table = self
            .tables
            .iter()
            .find(|table| table.name == table_name)
            .ok_or("unknown replica table for bounded export")?;
        if after_rowid == Some(i64::MAX) {
            #[cfg(test)]
            {
                self.last_export_materialized_rows
                    .store(0, std::sync::atomic::Ordering::SeqCst);
                self.last_export_materialized_bytes
                    .store(0, std::sync::atomic::Ordering::SeqCst);
            }
            return Ok((Vec::new(), None));
        }
        let mut cutoff_rowid: Option<i64> = None;
        let mut est_bytes: usize = 0;
        {
            let expr = serialized_row_bytes_upper_bound_expression(table);
            let tname = ident(&table.name);
            let size_sql = if after_rowid.is_some() {
                format!(
                    "SELECT _rowid_, {expr} FROM {tname} WHERE _rowid_ > ? ORDER BY _rowid_ ASC LIMIT ?"
                )
            } else {
                format!("SELECT _rowid_, {expr} FROM {tname} ORDER BY _rowid_ ASC LIMIT ?")
            };
            let mut size_stream = if let Some(after) = after_rowid {
                sqlx::query_as::<_, (i64, i64)>(&size_sql)
                    .bind(after)
                    .bind(max_rows)
                    .fetch(self.pool())
            } else {
                sqlx::query_as::<_, (i64, i64)>(&size_sql)
                    .bind(max_rows)
                    .fetch(self.pool())
            };
            while let Some((rowid, row_est)) = size_stream.try_next().await? {
                let row_bytes = usize::try_from(row_est.max(1)).unwrap_or(usize::MAX);
                if cutoff_rowid.is_none()
                    && row_bytes > super::protocol::MAX_RECORD_BYTES.saturating_mul(2)
                {
                    return Err(
                        "remote RuntimeStore migration record exceeds backend capacity".into(),
                    );
                }
                if cutoff_rowid.is_some() && est_bytes.saturating_add(row_bytes) > max_bytes {
                    break;
                }
                est_bytes = est_bytes.saturating_add(row_bytes);
                cutoff_rowid = Some(rowid);
            }
        }
        let Some(cutoff_rowid) = cutoff_rowid else {
            #[cfg(test)]
            {
                self.last_export_materialized_rows
                    .store(0, std::sync::atomic::Ordering::SeqCst);
                self.last_export_materialized_bytes
                    .store(0, std::sync::atomic::Ordering::SeqCst);
            }
            return Ok((Vec::new(), None));
        };
        let vals = values_expression(table, "");
        let tname = ident(&table.name);
        let rows: Vec<(i64, String)> = if let Some(after) = after_rowid {
            sqlx::query_as(&format!(
                "SELECT _rowid_, {vals} FROM {tname} WHERE _rowid_ > ? AND _rowid_ <= ? ORDER BY _rowid_ ASC"
            ))
            .bind(after)
            .bind(cutoff_rowid)
            .fetch_all(self.pool())
            .await?
        } else {
            sqlx::query_as(&format!(
                "SELECT _rowid_, {vals} FROM {tname} WHERE _rowid_ <= ? ORDER BY _rowid_ ASC"
            ))
            .bind(cutoff_rowid)
            .fetch_all(self.pool())
            .await?
        };
        #[cfg(test)]
        {
            let mat_bytes: usize = rows.iter().map(|(_, json)| json.len() + 8).sum();
            self.last_export_materialized_rows
                .store(rows.len(), std::sync::atomic::Ordering::SeqCst);
            self.last_export_materialized_bytes
                .store(mat_bytes, std::sync::atomic::Ordering::SeqCst);
        }
        let mut batch = Vec::new();
        let mut bytes: usize = 0;
        let mut last_rowid = None;
        for (rowid, values_json) in rows {
            let change = Change {
                table: table.name.clone(),
                key: rowid.to_string(),
                values: Some(serde_json::from_str(&values_json)?),
            };
            let change_bytes = serde_json::to_vec(&change)?.len() + 2;
            if change_bytes > super::protocol::MAX_RECORD_BYTES {
                return Err("remote RuntimeStore migration record exceeds backend capacity".into());
            }
            if !batch.is_empty() && bytes.saturating_add(change_bytes) > max_bytes {
                break;
            }
            bytes = bytes.saturating_add(change_bytes);
            last_rowid = Some(rowid);
            batch.push(change);
        }
        Ok((batch, last_rowid))
    }

    /// Exports rows from `temp.remote_delta` in bounded keyset batches ordered by
    /// `(table_name, row_key)`, enforcing byte bounds before materializing `row_values`.
    pub async fn export_delta_batch(
        &self,
        after_key: Option<&(String, String)>,
        only_schema_migrations: bool,
        max_rows: i64,
        max_bytes: usize,
    ) -> Result<(Vec<Change>, Option<(String, String)>), StoreError> {
        let filter = if only_schema_migrations {
            "table_name = 'schema_migrations'"
        } else {
            "table_name != 'schema_migrations'"
        };
        let mut cutoff_key: Option<(String, String)> = None;
        let mut est_bytes: usize = 0;
        match after_key {
            None => {
                let sql = format!(
                    "SELECT table_name, row_key, \
                     octet_length(json_quote(table_name)) + octet_length(json_quote(row_key)) + COALESCE(octet_length(row_values), 4) + 64 \
                     FROM temp.remote_delta \
                     WHERE {filter} \
                     ORDER BY table_name ASC, row_key ASC LIMIT ?"
                );
                let mut stream = sqlx::query_as::<_, (String, String, i64)>(&sql)
                    .bind(max_rows)
                    .fetch(self.pool());
                while let Some((table, key, row_est)) = stream.try_next().await? {
                    let row_bytes = usize::try_from(row_est.max(1)).unwrap_or(max_bytes);
                    if cutoff_key.is_some() && est_bytes.saturating_add(row_bytes) > max_bytes {
                        break;
                    }
                    est_bytes = est_bytes.saturating_add(row_bytes);
                    cutoff_key = Some((table, key));
                }
            }
            Some((last_table, last_key)) => {
                let sql = format!(
                    "SELECT table_name, row_key, \
                     octet_length(json_quote(table_name)) + octet_length(json_quote(row_key)) + COALESCE(octet_length(row_values), 4) + 64 \
                     FROM temp.remote_delta \
                     WHERE {filter} AND (table_name, row_key) > (?, ?) \
                     ORDER BY table_name ASC, row_key ASC LIMIT ?"
                );
                let mut stream = sqlx::query_as::<_, (String, String, i64)>(&sql)
                    .bind(last_table)
                    .bind(last_key)
                    .bind(max_rows)
                    .fetch(self.pool());
                while let Some((table, key, row_est)) = stream.try_next().await? {
                    let row_bytes = usize::try_from(row_est.max(1)).unwrap_or(max_bytes);
                    if cutoff_key.is_some() && est_bytes.saturating_add(row_bytes) > max_bytes {
                        break;
                    }
                    est_bytes = est_bytes.saturating_add(row_bytes);
                    cutoff_key = Some((table, key));
                }
            }
        }
        let Some((cutoff_table, cutoff_row_key)) = cutoff_key else {
            return Ok((Vec::new(), None));
        };
        let rows: Vec<(String, String, Option<String>)> = match after_key {
            None => {
                sqlx::query_as(&format!(
                    "SELECT table_name, row_key, row_values FROM temp.remote_delta \
                     WHERE {filter} AND (table_name, row_key) <= (?, ?) \
                     ORDER BY table_name ASC, row_key ASC"
                ))
                .bind(&cutoff_table)
                .bind(&cutoff_row_key)
                .fetch_all(self.pool())
                .await?
            }
            Some((last_table, last_key)) => {
                sqlx::query_as(&format!(
                    "SELECT table_name, row_key, row_values FROM temp.remote_delta \
                     WHERE {filter} AND (table_name, row_key) > (?, ?) \
                       AND (table_name, row_key) <= (?, ?) \
                     ORDER BY table_name ASC, row_key ASC"
                ))
                .bind(last_table)
                .bind(last_key)
                .bind(&cutoff_table)
                .bind(&cutoff_row_key)
                .fetch_all(self.pool())
                .await?
            }
        };
        let mut batch = Vec::new();
        let mut bytes: usize = 0;
        let mut last_cursor = None;
        for (table, key, values_json) in rows {
            let change = Change {
                table: table.clone(),
                key: key.clone(),
                values: values_json
                    .map(|text| serde_json::from_str(&text))
                    .transpose()?,
            };
            let change_bytes = serde_json::to_vec(&change)?.len() + 2;
            if change_bytes > super::protocol::MAX_RECORD_BYTES {
                return Err("remote RuntimeStore migration record exceeds backend capacity".into());
            }
            if !batch.is_empty() && bytes.saturating_add(change_bytes) > max_bytes {
                break;
            }
            bytes = bytes.saturating_add(change_bytes);
            last_cursor = Some((table, key));
            batch.push(change);
        }
        Ok((batch, last_cursor))
    }

    pub async fn has_migration(&self, version: &str) -> Result<bool, StoreError> {
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM schema_migrations WHERE version = ?")
                .bind(version)
                .fetch_one(self.pool())
                .await?;
        Ok(count > 0)
    }

    pub async fn record_migration(&self, version: &str) -> Result<(), StoreError> {
        sqlx::query("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)")
            .bind(version)
            .bind(chrono::Utc::now().to_rfc3339())
            .execute(self.pool())
            .await?;
        Ok(())
    }

    async fn import_record_into_conn(
        &self,
        conn: &mut sqlx::SqliteConnection,
        target_table: &str,
        record: &Change,
        replace_existing: bool,
    ) -> Result<(), StoreError> {
        let table = self
            .tables
            .iter()
            .find(|table| table.name == target_table)
            .ok_or("remote snapshot contains an unknown table")?;
        let values = record
            .values
            .as_ref()
            .ok_or("remote snapshot contains a tombstone")?;
        if values.len() != table.columns.len() {
            return Err("remote snapshot column count mismatch".into());
        }
        let columns = table
            .columns
            .iter()
            .map(|name| ident(name))
            .collect::<Vec<_>>()
            .join(",");
        let placeholders = vec!["?"; values.len() + 1].join(",");
        let verb = if replace_existing {
            "INSERT OR REPLACE"
        } else {
            "INSERT"
        };
        let statement = format!(
            "{verb} INTO {} (_rowid_, {columns}) VALUES ({placeholders})",
            ident(&table.name)
        );
        let mut query = sqlx::query(&statement).bind(record.key.parse::<i64>()?);
        for value in values {
            query = bind_value(query, value)?;
        }
        query.execute(&mut *conn).await?;
        Ok(())
    }

    pub async fn finish_import(&self) -> Result<(), StoreError> {
        if sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(self.pool())
            .await?
            .is_some()
        {
            return Err("remote snapshot violates relational integrity".into());
        }
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(self.pool())
            .await?;
        let triggers = {
            let mut guard = self
                .suspended_triggers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::take(&mut *guard)
        };
        for sql in triggers {
            sqlx::query(&sql).execute(self.pool()).await?;
        }
        Ok(())
    }
}

fn bind_value<'q>(
    query: sqlx::query::Query<'q, Sqlite, sqlx::sqlite::SqliteArguments<'q>>,
    value: &[String],
) -> Result<sqlx::query::Query<'q, Sqlite, sqlx::sqlite::SqliteArguments<'q>>, StoreError> {
    Ok(match value {
        [kind] if kind == "null" => query.bind(Option::<String>::None),
        [kind, value] if kind == "integer" => query.bind(value.parse::<i64>()?),
        [kind, value] if kind == "real" => {
            let number: f64 = value.parse()?;
            if !number.is_finite() {
                return Err("remote snapshot has a non-finite real".into());
            }
            query.bind(number)
        }
        [kind, value] if kind == "text" => query.bind(value.clone()),
        [kind, value] if kind == "blob" => {
            if !value.len().is_multiple_of(2) || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return Err("remote snapshot contains invalid blob encoding".into());
            }
            let bytes: Result<Vec<_>, _> = value
                .as_bytes()
                .chunks_exact(2)
                .map(|bytes| {
                    u8::from_str_radix(std::str::from_utf8(bytes).expect("validated hex"), 16)
                })
                .collect();
            query.bind(bytes?)
        }
        _ => return Err("remote snapshot contains an unknown value encoding".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn complete_native_schema_roundtrips_without_a_local_durable_file() {
        let source = Replica::create().await.unwrap();
        let snapshot = source.seed().await.unwrap();
        assert!(source.tables.iter().any(|table| table.name == "events"));
        for name in [
            "contextdb_forks",
            "contextdb_fork_nodes",
            "contextdb_fork_ranges",
            "contextdb_fork_masks",
            "cognitive_snapshots",
            "cognitive_branches",
            "cognitive_retention",
            "cognitive_workspaces",
            "cognitive_payloads",
            "cognitive_material_terms",
            "cognitive_branch_changes",
            "cognitive_dispatches",
        ] {
            assert!(
                source.tables.iter().any(|t| t.name == name),
                "not journaled: {name}"
            );
        }
        assert!(!source
            .tables
            .iter()
            .any(|t| t.name == "contextdb_resolved_nodes"));
        assert!(source
            .tables
            .iter()
            .any(|table| table.name == "execution_jobs"));
        assert!(source
            .tables
            .iter()
            .any(|table| table.name.starts_with("contextdb_")));
        let destination = Replica::create().await.unwrap();
        assert_eq!(source.schema, destination.schema);
        destination.clear_seed().await.unwrap();
        destination.import(&snapshot).await.unwrap();
        destination.finish_import().await.unwrap();
        assert_eq!(snapshot, destination.seed().await.unwrap());
        destination.install_journal().await.unwrap();
        assert!(destination.changes().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn import_preserves_derived_directory_columns_across_alphabetical_table_order() {
        use crate::memory::{
            NewAgent, NewCognitiveContext, NewSession, SessionDirectoryStore, SessionMountKind,
        };
        let source = Replica::create().await.unwrap();
        source
            .store
            .create_agent_bundle(
                NewAgent {
                    id: "a1".into(),
                    title: "Agent".into(),
                    root_context_id: "c1".into(),
                },
                NewCognitiveContext {
                    id: "c1".into(),
                    agent_id: "a1".into(),
                    title: "Context".into(),
                },
                NewSession {
                    id: "s1".into(),
                    agent_id: "a1".into(),
                    context_id: "c1".into(),
                    parent_session_id: None,
                    title: "Session".into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
            )
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id) \
             VALUES ('e1','2026-12-05T00:00:00Z','User','user_message','chat/user_message','{\"context_id\":\"c1\",\"session_id\":\"s1\"}','s1','c1')",
        )
        .execute(source.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO threads(id,kind,agent_id,context_id,session_id,root_turn_id,status,executor_kind,created_at,updated_at) \
             VALUES ('t1','dialogue_turn','a1','c1','s1','e1','open','self','2026-12-05T00:00:00Z','2026-12-05T00:00:00Z')",
        )
        .execute(source.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO thread_signals(id,thread_id,event_id,sequence,kind,status,created_at) \
             VALUES ('sig1','t1','e1',1,'user_message','pending','2026-12-05T00:00:00Z')",
        )
        .execute(source.pool())
        .await
        .unwrap();
        let before: Option<String> =
            sqlx::query_scalar("SELECT directory_context_id FROM thread_signals WHERE id = 'sig1'")
                .fetch_one(source.pool())
                .await
                .unwrap();
        assert_eq!(before.as_deref(), Some("c1"));

        let snapshot = source.seed().await.unwrap();
        let destination = Replica::create().await.unwrap();
        destination.clear_seed().await.unwrap();
        destination.import(&snapshot).await.unwrap();
        destination.finish_import().await.unwrap();

        let restored: Option<String> =
            sqlx::query_scalar("SELECT directory_context_id FROM thread_signals WHERE id = 'sig1'")
                .fetch_one(destination.pool())
                .await
                .unwrap();
        assert_eq!(
            restored.as_deref(),
            Some("c1"),
            "snapshot import must not overwrite restored directory_context_id with NULL"
        );

        // Verify triggers are reinstalled after finish_import().
        sqlx::query(
            "INSERT INTO events(id,timestamp,actor,type,topic,payload,session_id,context_id) \
             VALUES ('e2','2026-12-05T00:00:01Z','User','user_message','chat/user_message','{\"context_id\":\"c1\",\"session_id\":\"s1\"}','s1','c1')",
        )
        .execute(destination.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO thread_signals(id,thread_id,event_id,sequence,kind,status,created_at) \
             VALUES ('sig2','t1','e2',2,'user_message','pending','2026-12-05T00:00:01Z')",
        )
        .execute(destination.pool())
        .await
        .unwrap();
        let live: Option<String> =
            sqlx::query_scalar("SELECT directory_context_id FROM thread_signals WHERE id = 'sig2'")
                .fetch_one(destination.pool())
                .await
                .unwrap();
        assert_eq!(live.as_deref(), Some("c1"));
    }

    #[tokio::test]
    async fn capture_is_transactional_and_coalesces_multiple_updates() {
        let mut replica = Replica::create().await.unwrap();
        sqlx::query("CREATE TABLE capture_probe (id INTEGER PRIMARY KEY, counter INTEGER, fraction REAL, text_value TEXT, bytes BLOB, optional TEXT)")
            .execute(replica.pool()).await.unwrap();
        replica.tables.push(Table {
            name: "capture_probe".into(),
            columns: vec![
                "id",
                "counter",
                "fraction",
                "text_value",
                "bytes",
                "optional",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
        });
        replica.install_journal().await.unwrap();
        let mut tx = replica.pool().begin().await.unwrap();
        sqlx::query("INSERT INTO capture_probe VALUES (1, 9223372036854775807, 0.12345678901234567, '事件', X'000AFF', NULL)")
            .execute(&mut *tx).await.unwrap();
        tx.rollback().await.unwrap();
        assert!(replica.changes().await.unwrap().is_empty());
        let mut tx = replica.pool().begin().await.unwrap();
        sqlx::query("INSERT INTO capture_probe VALUES (1, 9223372036854775807, 0.12345678901234567, '事件', X'000AFF', NULL)")
            .execute(&mut *tx).await.unwrap();
        sqlx::query("UPDATE capture_probe SET text_value = 'final'")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let changes = replica.changes().await.unwrap();
        assert_eq!(changes.len(), 1);
        let values = changes[0].values.as_ref().unwrap();
        assert_eq!(values[1], ["integer", "9223372036854775807"]);
        assert_eq!(
            values[2][1].parse::<f64>().unwrap().to_bits(),
            0.12345678901234567_f64.to_bits()
        );
        assert_eq!(values[3], ["text", "final"]);
        assert_eq!(values[4], ["blob", "000AFF"]);
        assert_eq!(values[5], ["null"]);
        sqlx::query("DELETE FROM capture_probe")
            .execute(replica.pool())
            .await
            .unwrap();
        assert!(replica.changes().await.unwrap()[0].values.is_none());
    }

    #[tokio::test]
    async fn disk_replica_uses_file_storage_matches_in_memory_schema_and_cleans_up_on_drop() {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).unwrap();
        let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
        let temp_base = std::env::temp_dir().join(format!("morphz-replica-test-{hex}"));
        std::fs::create_dir_all(&temp_base).unwrap();

        let replica = Replica::create_in_dir(&temp_base).await.unwrap();
        let db_path = replica.storage_path().to_path_buf();
        let replica_dir = db_path.parent().unwrap().to_path_buf();
        assert!(db_path.is_file());

        let db_list: Vec<(i64, String, String)> = sqlx::query_as("PRAGMA database_list")
            .fetch_all(replica.pool())
            .await
            .unwrap();
        let main_file = db_list
            .into_iter()
            .find(|(_, name, _)| name == "main")
            .map(|(_, _, file)| file)
            .unwrap();
        assert_eq!(
            std::fs::canonicalize(&main_file).unwrap(),
            std::fs::canonicalize(&db_path).unwrap()
        );

        let journal_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(replica.pool())
            .await
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        let synchronous: i64 = sqlx::query_scalar("PRAGMA synchronous")
            .fetch_one(replica.pool())
            .await
            .unwrap();
        assert_eq!(synchronous, 0);
        let cache_size: i64 = sqlx::query_scalar("PRAGMA cache_size")
            .fetch_one(replica.pool())
            .await
            .unwrap();
        assert_eq!(cache_size, -32768);
        let temp_store: i64 = sqlx::query_scalar("PRAGMA temp_store")
            .fetch_one(replica.pool())
            .await
            .unwrap();
        assert_eq!(temp_store, 1);

        // Ensure schema hash matches :memory: byte-for-byte.
        let mem_config = SqliteStorageConfig {
            max_connections: 1,
            ..Default::default()
        };
        let mem_store = SqliteStore::new_with_config(":memory:", &mem_config)
            .await
            .unwrap();
        let mem_pool = mem_store.computation_pool();
        let ddl: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .fetch_all(mem_pool)
        .await
        .unwrap();
        let migrations: Vec<String> =
            sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version")
                .fetch_all(mem_pool)
                .await
                .unwrap();
        let mem_schema = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(ddl, migrations)).unwrap())
        );
        assert_eq!(replica.schema, mem_schema);

        drop(replica);
        assert!(!db_path.exists());
        assert!(!std::path::PathBuf::from(format!("{}-wal", db_path.display())).exists());
        assert!(!std::path::PathBuf::from(format!("{}-shm", db_path.display())).exists());
        assert!(!replica_dir.exists());

        let _ = std::fs::remove_dir_all(&temp_base);
    }

    #[test]
    fn replica_dir_validation_rejects_relative_path_and_symlink() {
        let rel_err = create_replica_disk_guard(Some(std::path::Path::new("relative/replica")))
            .err()
            .expect("relative replica dir must fail");
        assert!(rel_err.to_string().contains("absolute path"));

        #[cfg(unix)]
        {
            let mut nonce = [0u8; 8];
            getrandom::fill(&mut nonce).unwrap();
            let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
            let root = std::env::temp_dir().join(format!("morphz-replica-symlink-test-{hex}"));
            let target = root.join("target");
            let link = root.join("link");
            std::fs::create_dir_all(&target).unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();

            let link_err = create_replica_disk_guard(Some(&link))
                .err()
                .expect("symlink replica dir must fail");
            assert!(link_err.to_string().contains("symlink"));

            let _ = std::fs::remove_dir_all(&root);
        }
    }
}
