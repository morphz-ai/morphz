//! Explicit, irreversible-in-place compatibility fence for Session IO storage.
//! Fresh databases do not auto-install guards. One-way table-retiring upgrades
//! (such as Batch 2) atomically install or upgrade the `v2` guard when opened by
//! a Session IO-enabled Runtime so legacy (`v1` / `0`) writers are rejected
//! before executing DDL or DML. Downgrading past a `v2` upgrade requires
//! restoring a pre-upgrade database backup rather than rolling back binaries.
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{Connection, Row};
use std::path::Path;

type Error = Box<dyn std::error::Error + Send + Sync>;
const GUARD: &str = "morphz_session_io_guard";
const FUNCTION: &str = "morphz_session_io_check_writer";
const SETTING: &str = "morphz.session_io_writer";
const LEGACY_V1_VERSION: i64 = 1;
pub(crate) const VERSION: i64 = 2;

#[cfg(test)]
#[path = "fence_tests.rs"]
mod tests;

#[derive(Debug, Serialize)]
pub struct FenceStatus {
    pub installed: bool,
    pub min_writer_version: Option<i64>,
    pub protected_tables: usize,
}

fn absent() -> FenceStatus {
    FenceStatus {
        installed: false,
        min_writer_version: None,
        protected_tables: 0,
    }
}
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}
fn trigger_name(table: &str, operation: &str) -> String {
    format!(
        "morphz_io_{}_{operation}",
        &format!("{:x}", Sha256::digest(table.as_bytes()))[..24]
    )
}
fn compatible(enabled: bool) -> Result<(), Error> {
    if enabled {
        Ok(())
    } else {
        Err("Session IO storage requires an IO-enabled compatible writer; restore a pre-IO backup to downgrade".into())
    }
}

pub(crate) async fn sqlite_writer(
    connection: &mut sqlx::SqliteConnection,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    register_sqlite_writer_version(connection, if enabled { 2 } else { 0 }).await
}

async fn register_sqlite_writer_version(
    connection: &mut sqlx::SqliteConnection,
    version: i32,
) -> Result<(), sqlx::Error> {
    use libsqlite3_sys as ffi;
    unsafe extern "C" fn legacy(
        ctx: *mut ffi::sqlite3_context,
        _: i32,
        _: *mut *mut ffi::sqlite3_value,
    ) {
        unsafe { ffi::sqlite3_result_int(ctx, 0) };
    }
    unsafe extern "C" fn io_v1(
        ctx: *mut ffi::sqlite3_context,
        _: i32,
        _: *mut *mut ffi::sqlite3_value,
    ) {
        unsafe { ffi::sqlite3_result_int(ctx, 1) };
    }
    unsafe extern "C" fn io_v2(
        ctx: *mut ffi::sqlite3_context,
        _: i32,
        _: *mut *mut ffi::sqlite3_value,
    ) {
        unsafe { ffi::sqlite3_result_int(ctx, 2) };
    }
    let callback = match version {
        2 => io_v2,
        1 => io_v1,
        _ => legacy,
    };
    let mut handle = connection.lock_handle().await?;
    // SQLx's locked handle excludes its worker for registration. Static callbacks
    // own no data and are safe for every future use of this physical connection.
    let code = unsafe {
        ffi::sqlite3_create_function_v2(
            handle.as_raw_handle().as_ptr(),
            c"morphz_session_io_writer_version".as_ptr(),
            0,
            ffi::SQLITE_UTF8 | ffi::SQLITE_INNOCUOUS,
            std::ptr::null_mut(),
            Some(callback),
            None,
            None,
            None,
        )
    };
    if code == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(sqlx::Error::Protocol(format!(
            "SQLite IO writer registration failed: {code}"
        )))
    }
}

async fn sqlite_tables(connection: &mut sqlx::SqliteConnection) -> Result<Vec<String>, Error> {
    Ok(sqlx::query_scalar("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .fetch_all(connection).await?)
}
fn sqlite_trigger_for_version(table: &str, operation: &str, version: i64) -> String {
    let condition = if table == GUARD {
        String::new()
    } else {
        format!(" WHEN morphz_session_io_writer_version() <> {version} OR COALESCE((SELECT min_writer_version FROM {GUARD} WHERE singleton=1), -1) <> {version}")
    };
    format!("CREATE TRIGGER {} BEFORE {operation} ON {}{condition} BEGIN SELECT RAISE(ABORT, 'Incompatible Session IO writer or immutable IO guard'); END",
        quoted(&trigger_name(table, operation)), quoted(table))
}
fn sqlite_trigger(table: &str, operation: &str) -> String {
    sqlite_trigger_for_version(table, operation, VERSION)
}
pub(crate) async fn sqlite_check(
    connection: &mut sqlx::SqliteConnection,
    enabled: bool,
) -> Result<(), Error> {
    if sqlite_inspect_allowing(connection, true).await?.installed {
        compatible(enabled)?;
    }
    Ok(())
}
async fn sqlite_inspect(connection: &mut sqlx::SqliteConnection) -> Result<FenceStatus, Error> {
    sqlite_inspect_allowing(connection, false).await
}
async fn sqlite_inspect_allowing(
    connection: &mut sqlx::SqliteConnection,
    allow_v1: bool,
) -> Result<FenceStatus, Error> {
    let exists: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name=?")
            .bind(GUARD)
            .fetch_one(&mut *connection)
            .await?;
    if exists == 0 {
        return Ok(absent());
    }
    let row = sqlx::query(&format!(
        "SELECT min_writer_version, manifest FROM {GUARD} WHERE singleton=1"
    ))
    .fetch_one(&mut *connection)
    .await?;
    let version: i64 = row.try_get(0)?;
    if version != VERSION && !(allow_v1 && version == LEGACY_V1_VERSION) {
        return Err("Unsupported Session IO storage version".into());
    }
    let manifest: Vec<String> = serde_json::from_str(row.try_get::<&str, _>(1)?)?;
    if manifest != sqlite_tables(connection).await? {
        return Err("Session IO guard table coverage changed; explicit migration required".into());
    }
    let triggers: Vec<(String, String)> =
        sqlx::query_as("SELECT name, sql FROM sqlite_schema WHERE type='trigger'")
            .fetch_all(&mut *connection)
            .await?;
    for table in &manifest {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            let expected = sqlite_trigger_for_version(table, operation, version);
            if !triggers.iter().any(|(name, sql)| {
                name == &trigger_name(table, operation) && sql.trim_end_matches(';') == expected
            }) {
                return Err(format!(
                    "Session IO guard missing or modified for {table}/{operation}"
                )
                .into());
            }
        }
    }
    Ok(FenceStatus {
        installed: true,
        min_writer_version: Some(version),
        protected_tables: manifest.len(),
    })
}
/// Read only. Never creates a database or installs a guard.
pub async fn sqlite_status(path: &Path) -> Result<FenceStatus, Error> {
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false);
    let mut connection = sqlx::SqliteConnection::connect_with(&options).await?;
    sqlite_inspect_allowing(&mut connection, true).await
}
async fn rewrite_sqlite_triggers_to_version(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    manifest: &[String],
    extra_old_tables: &[&str],
    target_version: i64,
) -> Result<(), Error> {
    for old_table in extra_old_tables {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&format!(
                "DROP TRIGGER IF EXISTS {}",
                quoted(&trigger_name(old_table, operation))
            ))
            .execute(&mut **transaction)
            .await?;
        }
    }
    for table in manifest {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&format!(
                "DROP TRIGGER IF EXISTS {}",
                quoted(&trigger_name(table, operation))
            ))
            .execute(&mut **transaction)
            .await?;
        }
    }
    sqlx::query(&format!(
        "UPDATE {GUARD} SET min_writer_version = ?, manifest = ? WHERE singleton = 1"
    ))
    .bind(target_version)
    .bind(serde_json::to_string(manifest)?)
    .execute(&mut **transaction)
    .await?;
    for table in manifest {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&sqlite_trigger_for_version(
                table,
                operation,
                target_version,
            ))
            .execute(&mut **transaction)
            .await?;
        }
    }
    Ok(())
}
pub(crate) async fn ensure_sqlite_v2_in_transaction(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
) -> Result<(), Error> {
    let status = sqlite_inspect_allowing(transaction, true).await?;
    if !status.installed {
        let tables = sqlite_tables(transaction).await?;
        require_runtime(&tables)?;
        sqlx::query(&format!("CREATE TABLE {GUARD} (singleton INTEGER PRIMARY KEY CHECK(singleton=1), min_writer_version INTEGER NOT NULL, manifest TEXT NOT NULL)"))
            .execute(&mut **transaction).await?;
        let tables = sqlite_tables(transaction).await?;
        sqlx::query(&format!("INSERT INTO {GUARD} VALUES (1, ?, ?)"))
            .bind(VERSION)
            .bind(serde_json::to_string(&tables)?)
            .execute(&mut **transaction)
            .await?;
        for table in tables {
            for operation in ["INSERT", "UPDATE", "DELETE"] {
                sqlx::query(&sqlite_trigger(&table, operation))
                    .execute(&mut **transaction)
                    .await?;
            }
        }
    } else if status.min_writer_version == Some(LEGACY_V1_VERSION) {
        let tables = sqlite_tables(transaction).await?;
        rewrite_sqlite_triggers_to_version(transaction, &tables, &[], VERSION).await?;
    }
    sqlite_inspect(transaction).await?;
    Ok(())
}
pub(crate) async fn drop_sqlite_table_triggers_in_transaction(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    tables: &[&str],
) -> Result<(), Error> {
    for table in tables {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&format!(
                "DROP TRIGGER IF EXISTS {}",
                quoted(&trigger_name(table, operation))
            ))
            .execute(&mut **transaction)
            .await?;
        }
    }
    Ok(())
}

/// SQLite moves the original triggers to the renamed table and removes them
/// when it is dropped. Only call inside the verified lease rebuild transaction.
pub(crate) async fn guard_rebuilt_sqlite_leases(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    session_io: bool,
) -> Result<(), Error> {
    compatible(session_io)?;
    for operation in ["INSERT", "UPDATE", "DELETE"] {
        sqlx::query(&sqlite_trigger("capability_leases", operation))
            .execute(&mut **transaction)
            .await?;
    }
    sqlite_inspect(transaction).await?;
    Ok(())
}

/// Operator-authorized migration only. Rollback requires a pre-install backup.
pub async fn install_sqlite(path: &Path) -> Result<FenceStatus, Error> {
    compatible(true)?;
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_secs(5));
    let mut connection = sqlx::SqliteConnection::connect_with(&options).await?;
    sqlite_writer(&mut connection, true).await?;
    let mut transaction = connection.begin_with("BEGIN IMMEDIATE").await?;
    ensure_sqlite_v2_in_transaction(&mut transaction).await?;
    transaction.commit().await?;
    sqlite_inspect(&mut connection).await
}
fn require_runtime(tables: &[String]) -> Result<(), Error> {
    if !["events", "sessions"]
        .iter()
        .all(|table| tables.iter().any(|name| name == table))
    {
        return Err(
            "Initialize and back up the Runtime database before installing the Session IO fence"
                .into(),
        );
    }
    Ok(())
}

pub(crate) async fn postgres_writer(
    connection: &mut sqlx::PgConnection,
    enabled: bool,
) -> Result<(), sqlx::Error> {
    register_postgres_writer_version(connection, if enabled { "2" } else { "0" }).await
}

async fn register_postgres_writer_version(
    connection: &mut sqlx::PgConnection,
    version: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT set_config($1, $2, false)")
        .bind(SETTING)
        .bind(version)
        .execute(connection)
        .await?;
    Ok(())
}
async fn postgres_tables(
    connection: &mut sqlx::PgConnection,
    schema: &str,
) -> Result<Vec<String>, Error> {
    Ok(sqlx::query_scalar("SELECT c.relname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p') ORDER BY c.relname")
        .bind(schema).fetch_all(connection).await?)
}
fn postgres_function_for_version(schema: &str, version: i64) -> String {
    format!("BEGIN\nIF TG_TABLE_NAME = '{GUARD}' THEN RAISE EXCEPTION 'Immutable Session IO guard'; END IF;\nIF COALESCE(pg_catalog.current_setting('{SETTING}', true), '') <> '{version}' OR COALESCE((SELECT min_writer_version FROM {}.{GUARD} WHERE singleton=1), -1) <> {version} THEN RAISE EXCEPTION 'Incompatible Session IO writer'; END IF;\nRETURN NULL;\nEND;", quoted(schema))
}
fn postgres_function(schema: &str) -> String {
    postgres_function_for_version(schema, VERSION)
}
pub(crate) async fn postgres_check(
    connection: &mut sqlx::PgConnection,
    enabled: bool,
) -> Result<(), Error> {
    if postgres_inspect_allowing(connection, true).await?.installed {
        compatible(enabled)?;
    }
    Ok(())
}
async fn postgres_inspect(connection: &mut sqlx::PgConnection) -> Result<FenceStatus, Error> {
    postgres_inspect_allowing(connection, false).await
}
async fn postgres_inspect_allowing(
    connection: &mut sqlx::PgConnection,
    allow_v1: bool,
) -> Result<FenceStatus, Error> {
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut *connection)
        .await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r')")
        .bind(&schema).bind(GUARD).fetch_one(&mut *connection).await?;
    if !exists {
        return Ok(absent());
    }
    let row = sqlx::query(&format!(
        "SELECT min_writer_version, manifest FROM {}.{GUARD} WHERE singleton=1",
        quoted(&schema)
    ))
    .fetch_one(&mut *connection)
    .await?;
    let version: i64 = row.try_get(0)?;
    if version != VERSION && !(allow_v1 && version == LEGACY_V1_VERSION) {
        return Err("Unsupported Session IO storage version".into());
    }
    let manifest: Vec<String> = serde_json::from_str(row.try_get::<&str, _>(1)?)?;
    if manifest != postgres_tables(connection, &schema).await? {
        return Err("Session IO guard table coverage changed; explicit migration required".into());
    }
    let body: Option<String> = sqlx::query_scalar("SELECT p.prosrc FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE n.nspname=$1 AND p.proname=$2 AND p.pronargs=0 AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'] AND l.lanname='plpgsql'")
        .bind(&schema).bind(FUNCTION).fetch_optional(&mut *connection).await?;
    if body.as_deref() != Some(&postgres_function_for_version(&schema, version)) {
        return Err("Session IO guard function missing or modified".into());
    }
    let triggers: Vec<(String, String)> = sqlx::query_as("SELECT c.relname::text, t.tgname::text FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid WHERE n.nspname=$1 AND p.pronamespace=n.oid AND p.proname=$2 AND p.pronargs=0 AND NOT t.tgisinternal AND t.tgtype=62 AND t.tgenabled='A' AND t.tgqual IS NULL AND t.tgnargs=0")
        .bind(&schema).bind(FUNCTION).fetch_all(&mut *connection).await?;
    for table in &manifest {
        if !triggers.contains(&(table.clone(), trigger_name(table, "write"))) {
            return Err(format!("Session IO guard missing or modified for {table}").into());
        }
    }
    Ok(FenceStatus {
        installed: true,
        min_writer_version: Some(version),
        protected_tables: manifest.len(),
    })
}
pub async fn postgres_status(url: &str) -> Result<FenceStatus, Error> {
    let mut connection = sqlx::PgConnection::connect(url).await?;
    let mut transaction = connection.begin().await?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *transaction)
        .await?;
    postgres_inspect_allowing(&mut transaction, true).await
}
async fn upgrade_postgres_guard_to_version(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    schema: &str,
    function: &str,
    manifest: &[String],
    target_version: i64,
    replace_function: bool,
) -> Result<(), Error> {
    let guard_target = format!("{}.{}", quoted(schema), quoted(GUARD));
    let guard_trigger = quoted(&trigger_name(GUARD, "write"));
    sqlx::query(&format!(
        "DROP TRIGGER IF EXISTS {guard_trigger} ON {guard_target}"
    ))
    .execute(&mut **transaction)
    .await?;
    sqlx::query(&format!(
        "UPDATE {guard_target} SET min_writer_version = $1, manifest = $2 WHERE singleton = 1"
    ))
    .bind(target_version)
    .bind(serde_json::to_string(manifest)?)
    .execute(&mut **transaction)
    .await?;
    if replace_function {
        sqlx::query(&format!(
            "CREATE OR REPLACE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fence${}$fence$",
            postgres_function_for_version(schema, target_version)
        ))
        .execute(&mut **transaction)
        .await?;
    }
    install_postgres_table_trigger(transaction, schema, function, GUARD).await?;
    Ok(())
}
pub(crate) async fn ensure_postgres_v2_in_transaction(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), Error> {
    let status = postgres_inspect_allowing(transaction, true).await?;
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut **transaction)
        .await?;
    let function = format!("{}.{}", quoted(&schema), quoted(FUNCTION));
    if !status.installed {
        let tables = postgres_tables(transaction, &schema).await?;
        require_runtime(&tables)?;
        let qualified = tables
            .iter()
            .map(|table| format!("{}.{}", quoted(&schema), quoted(table)))
            .collect::<Vec<_>>()
            .join(", ");
        sqlx::query(&format!("LOCK TABLE {qualified} IN ACCESS EXCLUSIVE MODE"))
            .execute(&mut **transaction)
            .await?;
        sqlx::query(&format!("CREATE TABLE {}.{GUARD} (singleton BIGINT PRIMARY KEY CHECK(singleton=1), min_writer_version BIGINT NOT NULL, manifest TEXT NOT NULL)", quoted(&schema)))
            .execute(&mut **transaction).await?;
        let tables = postgres_tables(transaction, &schema).await?;
        sqlx::query(&format!(
            "INSERT INTO {}.{GUARD} VALUES (1, $1, $2)",
            quoted(&schema)
        ))
        .bind(VERSION)
        .bind(serde_json::to_string(&tables)?)
        .execute(&mut **transaction)
        .await?;
        sqlx::query(&format!("CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fence${}$fence$", postgres_function(&schema)))
            .execute(&mut **transaction).await?;
        for table in tables {
            install_postgres_table_trigger(transaction, &schema, &function, &table).await?;
        }
    } else if status.min_writer_version == Some(LEGACY_V1_VERSION) {
        let tables = postgres_tables(transaction, &schema).await?;
        upgrade_postgres_guard_to_version(transaction, &schema, &function, &tables, VERSION, true)
            .await?;
    }
    postgres_inspect(transaction).await?;
    Ok(())
}
pub(crate) async fn drop_postgres_table_triggers_in_transaction(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    schema: &str,
    trigger_source_table_and_target_table: &[(&str, &str)],
) -> Result<(), Error> {
    for (trigger_source_table, target_table) in trigger_source_table_and_target_table {
        let target = format!("{}.{}", quoted(schema), quoted(target_table));
        let old_trigger = quoted(&trigger_name(trigger_source_table, "write"));
        sqlx::query(&format!("DROP TRIGGER IF EXISTS {old_trigger} ON {target}"))
            .execute(&mut **transaction)
            .await?;
    }
    Ok(())
}

pub(crate) async fn reinstall_postgres_table_triggers_in_transaction(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    schema: &str,
    tables: &[&str],
) -> Result<(), Error> {
    if tables.is_empty() {
        return Ok(());
    }
    let function = format!("{}.{}", quoted(schema), quoted(FUNCTION));
    for table in tables {
        install_postgres_table_trigger(transaction, schema, &function, table).await?;
    }
    Ok(())
}

/// Explicit operator migration, never called by fresh Runtime startup.
pub async fn install_postgres(url: &str) -> Result<FenceStatus, Error> {
    compatible(true)?;
    let mut connection = sqlx::PgConnection::connect(url).await?;
    postgres_writer(&mut connection, true).await?;
    let mut transaction = connection.begin().await?;
    sqlx::query("SET LOCAL lock_timeout='5s'")
        .execute(&mut *transaction)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(crate::memory::postgres::SCHEMA_MIGRATION_LOCK)
        .execute(&mut *transaction)
        .await?;
    ensure_postgres_v2_in_transaction(&mut transaction).await?;
    transaction.commit().await?;
    postgres_inspect(&mut connection).await
}

async fn install_postgres_table_trigger(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    schema: &str,
    function: &str,
    table: &str,
) -> Result<(), Error> {
    let target = format!("{}.{}", quoted(schema), quoted(table));
    let trigger = quoted(&trigger_name(table, "write"));
    sqlx::query(&format!(
        "CREATE TRIGGER {trigger} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON {target} FOR EACH STATEMENT EXECUTE FUNCTION {function}()"
    ))
    .execute(&mut **transaction)
    .await?;
    sqlx::query(&format!(
        "ALTER TABLE {target} ENABLE ALWAYS TRIGGER {trigger}"
    ))
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

fn compute_reconciled_manifest(
    old_manifest: Vec<String>,
    renamed: &[(&str, &str)],
    dropped: &[&str],
    created: &[&str],
) -> Result<Vec<String>, Error> {
    let old_set: std::collections::BTreeSet<&str> =
        old_manifest.iter().map(String::as_str).collect();
    for (old, new) in renamed {
        if !old_set.contains(old) {
            return Err(format!(
                "Session IO guard migration expected source table '{old}' in manifest"
            )
            .into());
        }
        if old_set.contains(new) {
            return Err(format!(
                "Session IO guard migration target table '{new}' already present in manifest"
            )
            .into());
        }
    }
    for table in dropped {
        if !old_set.contains(table) {
            return Err(format!(
                "Session IO guard migration expected retired table '{table}' in manifest"
            )
            .into());
        }
    }
    for table in created {
        if old_set.contains(table) {
            return Err(format!(
                "Session IO guard migration created table '{table}' already present in manifest"
            )
            .into());
        }
    }

    let mut targets = std::collections::BTreeSet::new();
    for &(_, new) in renamed {
        if !targets.insert(new) {
            return Err(
                format!("Session IO guard migration duplicate target table '{new}'").into(),
            );
        }
    }
    for &table in created {
        if !targets.insert(table) {
            return Err(
                format!("Session IO guard migration duplicate target table '{table}'").into(),
            );
        }
    }

    let mut updated = old_manifest
        .into_iter()
        .filter(|table| {
            !dropped.contains(&table.as_str())
                && !renamed.iter().any(|(old, _)| *old == table.as_str())
        })
        .collect::<Vec<_>>();
    updated.extend(renamed.iter().map(|(_, new)| (*new).to_string()));
    updated.extend(created.iter().map(|table| (*table).to_string()));
    updated.sort();
    updated.dedup();
    Ok(updated)
}

/// Atomically reconciles an existing Session IO guard after an authorized
/// built-in schema migration (table renames, retirements, or additions) in the
/// same transaction. Never repairs unauthorized table drift.
pub(crate) async fn reconcile_sqlite_migration(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    session_io: bool,
    renamed: &[(&str, &str)],
    dropped: &[&str],
    created: &[&str],
) -> Result<(), Error> {
    let exists: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name=?")
            .bind(GUARD)
            .fetch_one(&mut **transaction)
            .await?;
    if exists == 0 {
        return Ok(());
    }
    compatible(session_io)?;
    let row = sqlx::query(&format!(
        "SELECT min_writer_version, manifest FROM {GUARD} WHERE singleton=1"
    ))
    .fetch_one(&mut **transaction)
    .await?;
    let version: i64 = row.try_get(0)?;
    if version != VERSION && version != LEGACY_V1_VERSION {
        return Err("Unsupported Session IO storage version".into());
    }
    let old_manifest: Vec<String> = serde_json::from_str(row.try_get::<&str, _>(1)?)?;
    let expected_manifest = compute_reconciled_manifest(old_manifest, renamed, dropped, created)?;
    let current_tables = sqlite_tables(transaction).await?;
    if expected_manifest != current_tables {
        return Err(
            "Session IO guard table coverage mismatch during schema migration; explicit migration required"
                .into(),
        );
    }

    if version == LEGACY_V1_VERSION {
        let old_names: Vec<&str> = renamed.iter().map(|(old, _)| *old).collect();
        rewrite_sqlite_triggers_to_version(transaction, &expected_manifest, &old_names, VERSION)
            .await?;
    } else {
        for (old, new) in renamed {
            for operation in ["INSERT", "UPDATE", "DELETE"] {
                sqlx::query(&format!(
                    "DROP TRIGGER IF EXISTS {}",
                    quoted(&trigger_name(old, operation))
                ))
                .execute(&mut **transaction)
                .await?;
                sqlx::query(&sqlite_trigger(new, operation))
                    .execute(&mut **transaction)
                    .await?;
            }
        }
        for table in created {
            for operation in ["INSERT", "UPDATE", "DELETE"] {
                sqlx::query(&sqlite_trigger(table, operation))
                    .execute(&mut **transaction)
                    .await?;
            }
        }
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&format!(
                "DROP TRIGGER IF EXISTS {}",
                quoted(&trigger_name(GUARD, operation))
            ))
            .execute(&mut **transaction)
            .await?;
        }
        sqlx::query(&format!(
            "UPDATE {GUARD} SET manifest = ? WHERE singleton = 1"
        ))
        .bind(serde_json::to_string(&expected_manifest)?)
        .execute(&mut **transaction)
        .await?;
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&sqlite_trigger(GUARD, operation))
                .execute(&mut **transaction)
                .await?;
        }
    }
    sqlite_inspect(transaction).await?;
    Ok(())
}

/// Atomically reconciles an existing PostgreSQL Session IO guard after an
/// authorized built-in schema migration in the same transaction.
pub(crate) async fn reconcile_postgres_migration(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    session_io: bool,
    renamed: &[(&str, &str)],
    dropped: &[&str],
    created: &[&str],
) -> Result<(), Error> {
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut **transaction)
        .await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r')",
    )
    .bind(&schema)
    .bind(GUARD)
    .fetch_one(&mut **transaction)
    .await?;
    if !exists {
        return Ok(());
    }
    compatible(session_io)?;
    let row = sqlx::query(&format!(
        "SELECT min_writer_version, manifest FROM {}.{GUARD} WHERE singleton=1",
        quoted(&schema)
    ))
    .fetch_one(&mut **transaction)
    .await?;
    let version: i64 = row.try_get(0)?;
    if version != VERSION && version != LEGACY_V1_VERSION {
        return Err("Unsupported Session IO storage version".into());
    }
    let old_manifest: Vec<String> = serde_json::from_str(row.try_get::<&str, _>(1)?)?;
    let expected_manifest = compute_reconciled_manifest(old_manifest, renamed, dropped, created)?;
    let current_tables = postgres_tables(transaction, &schema).await?;
    if expected_manifest != current_tables {
        return Err(
            "Session IO guard table coverage mismatch during schema migration; explicit migration required"
                .into(),
        );
    }

    let function = format!("{}.{}", quoted(&schema), quoted(FUNCTION));
    upgrade_postgres_guard_to_version(
        transaction,
        &schema,
        &function,
        &expected_manifest,
        VERSION,
        version == LEGACY_V1_VERSION,
    )
    .await?;
    for (old, new) in renamed {
        let target = format!("{}.{}", quoted(&schema), quoted(new));
        let old_trigger = quoted(&trigger_name(old, "write"));
        sqlx::query(&format!("DROP TRIGGER IF EXISTS {old_trigger} ON {target}"))
            .execute(&mut **transaction)
            .await?;
        install_postgres_table_trigger(transaction, &schema, &function, new).await?;
    }
    for table in created {
        install_postgres_table_trigger(transaction, &schema, &function, table).await?;
    }
    postgres_inspect(transaction).await?;
    Ok(())
}

#[cfg(test)]
pub(crate) async fn sqlite_writer_version_for_test(
    connection: &mut sqlx::SqliteConnection,
    version: i32,
) -> Result<(), sqlx::Error> {
    register_sqlite_writer_version(connection, version).await
}

#[cfg(test)]
pub(crate) async fn postgres_writer_version_for_test(
    connection: &mut sqlx::PgConnection,
    version: &str,
) -> Result<(), sqlx::Error> {
    register_postgres_writer_version(connection, version).await
}

/// Simulates pre-Batch-2 (`HEAD`, `VERSION = 1`) startup check before any DDL runs.
#[cfg(test)]
pub(crate) async fn simulate_legacy_v1_sqlite_check(
    connection: &mut sqlx::SqliteConnection,
) -> Result<(), Error> {
    let exists: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name=?")
            .bind(GUARD)
            .fetch_one(&mut *connection)
            .await?;
    if exists == 0 {
        return Ok(());
    }
    let version: i64 = sqlx::query_scalar(&format!(
        "SELECT min_writer_version FROM {GUARD} WHERE singleton=1"
    ))
    .fetch_one(&mut *connection)
    .await?;
    if version != LEGACY_V1_VERSION {
        return Err("Unsupported Session IO storage version".into());
    }
    Ok(())
}

/// Simulates pre-Batch-2 (`HEAD`, `VERSION = 1`) PostgreSQL startup check before any DDL runs.
#[cfg(test)]
pub(crate) async fn simulate_legacy_v1_postgres_check(
    connection: &mut sqlx::PgConnection,
) -> Result<(), Error> {
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut *connection)
        .await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r')")
        .bind(&schema).bind(GUARD).fetch_one(&mut *connection).await?;
    if !exists {
        return Ok(());
    }
    let version: i64 = sqlx::query_scalar(&format!(
        "SELECT min_writer_version FROM {}.{GUARD} WHERE singleton=1",
        quoted(&schema)
    ))
    .fetch_one(&mut *connection)
    .await?;
    if version != LEGACY_V1_VERSION {
        return Err("Unsupported Session IO storage version".into());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) async fn install_legacy_v1_sqlite_for_test(path: &Path) -> Result<FenceStatus, Error> {
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_secs(5));
    let mut connection = sqlx::SqliteConnection::connect_with(&options).await?;
    register_sqlite_writer_version(&mut connection, 1).await?;
    let mut transaction = connection.begin_with("BEGIN IMMEDIATE").await?;
    let tables = sqlite_tables(&mut transaction).await?;
    require_runtime(&tables)?;
    sqlx::query(&format!("CREATE TABLE {GUARD} (singleton INTEGER PRIMARY KEY CHECK(singleton=1), min_writer_version INTEGER NOT NULL, manifest TEXT NOT NULL)"))
        .execute(&mut *transaction).await?;
    let tables = sqlite_tables(&mut transaction).await?;
    sqlx::query(&format!("INSERT INTO {GUARD} VALUES (1, ?, ?)"))
        .bind(LEGACY_V1_VERSION)
        .bind(serde_json::to_string(&tables)?)
        .execute(&mut *transaction)
        .await?;
    for table in tables {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::query(&sqlite_trigger_for_version(
                &table,
                operation,
                LEGACY_V1_VERSION,
            ))
            .execute(&mut *transaction)
            .await?;
        }
    }
    transaction.commit().await?;
    sqlite_inspect_allowing(&mut connection, true).await
}

#[cfg(test)]
pub(crate) async fn install_legacy_v1_postgres_for_test(url: &str) -> Result<FenceStatus, Error> {
    let mut connection = sqlx::PgConnection::connect(url).await?;
    register_postgres_writer_version(&mut connection, "1").await?;
    let mut transaction = connection.begin().await?;
    sqlx::query("SET LOCAL lock_timeout='5s'")
        .execute(&mut *transaction)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(crate::memory::postgres::SCHEMA_MIGRATION_LOCK)
        .execute(&mut *transaction)
        .await?;
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut *transaction)
        .await?;
    let tables = postgres_tables(&mut transaction, &schema).await?;
    require_runtime(&tables)?;
    let qualified = tables
        .iter()
        .map(|table| format!("{}.{}", quoted(&schema), quoted(table)))
        .collect::<Vec<_>>()
        .join(", ");
    sqlx::query(&format!("LOCK TABLE {qualified} IN ACCESS EXCLUSIVE MODE"))
        .execute(&mut *transaction)
        .await?;
    sqlx::query(&format!(
        "CREATE TABLE {}.{GUARD} (singleton BIGINT PRIMARY KEY CHECK(singleton=1), min_writer_version BIGINT NOT NULL, manifest TEXT NOT NULL)",
        quoted(&schema)
    ))
    .execute(&mut *transaction)
    .await?;
    let tables = postgres_tables(&mut transaction, &schema).await?;
    sqlx::query(&format!(
        "INSERT INTO {}.{GUARD} VALUES (1, $1, $2)",
        quoted(&schema)
    ))
    .bind(LEGACY_V1_VERSION)
    .bind(serde_json::to_string(&tables)?)
    .execute(&mut *transaction)
    .await?;
    let function = format!("{}.{}", quoted(&schema), quoted(FUNCTION));
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fence${}$fence$",
        postgres_function_for_version(&schema, LEGACY_V1_VERSION)
    ))
    .execute(&mut *transaction)
    .await?;
    for table in tables {
        install_postgres_table_trigger(&mut transaction, &schema, &function, &table).await?;
    }
    transaction.commit().await?;
    postgres_inspect_allowing(&mut connection, true).await
}
