use super::*;
use sqlx::{PgPool, SqlitePool};
use std::path::{Path, PathBuf};
pub(super) fn nonce() -> ResultOf<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "cannot allocate version generation")?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}
pub(super) fn generation(raw: String) -> ResultOf<String> {
    if raw.len() != 32 || !raw.bytes().all(|x| x.is_ascii_hexdigit()) {
        return Err("invalid version generation".into());
    }
    Ok(raw)
}
pub(crate) fn companion(path: &Path) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(".versions.sqlite");
    PathBuf::from(value)
}

async fn version_file(path: &Path, file: &Path) -> ResultOf<SqlitePool> {
    let mut uri = url::Url::from_file_path(path).map_err(|_| "invalid database path")?;
    uri.set_query(Some("mode=ro"));
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(file)
        .create_if_missing(false)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .busy_timeout(std::time::Duration::from_millis(25))
        .pragma("trusted_schema", "OFF")
        .pragma("max_page_count", "131072")
        .pragma("journal_size_limit", "16777216");
    Ok(sqlx::sqlite::SqlitePoolOptions::new().max_connections(1)
    .after_connect(move |c,_|{
        let source=uri.to_string();
        Box::pin(async move {
            let unexpected=sqlx::query_scalar::<_,i64>("SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type IN ('table','view','trigger') AND name NOT IN ('mz_version_points','mz_version_control'))").fetch_one(&mut *c).await?;
            if unexpected!=0{return Err(sqlx::Error::Protocol("unexpected version schema".into()));}
            sqlx::query("ATTACH DATABASE $1 AS source").bind(source).execute(&mut *c).await?;
            Ok(())
        })
    }).connect_with(options).await?)
}
async fn pg_side(pool: &sqlx::PgPool) -> ResultOf<sqlx::PgPool> {
    Ok(sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|c, _| {
            Box::pin(async move {
                crate::session_io::fence::postgres_writer(c, true).await?;
                sqlx::query("SET lock_timeout = '25ms'")
                    .execute(&mut *c)
                    .await?;
                sqlx::query("SET statement_timeout = '1s'")
                    .execute(&mut *c)
                    .await?;
                Ok(())
            })
        })
        .connect_with(pool.connect_options().as_ref().clone())
        .await?)
}

impl Versions {
    pub(crate) async fn sqlite(
        db: &SqlitePool,
        path: &Path,
        workspace: Workspace,
    ) -> ResultOf<Self> {
        let path = std::fs::canonicalize(path)?;
        let file = companion(&path);
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let saved:Option<String>=sqlx::query_scalar("SELECT dflt_value FROM pragma_table_info('cognitive_contexts') WHERE name='mz_version_source'").fetch_optional(&mut *tx).await?;
        let fresh = saved.is_none();
        let id = match saved {
            Some(value) => generation(
                value
                    .strip_prefix('\'')
                    .and_then(|x| x.strip_suffix('\''))
                    .ok_or("unrecognized version schema")?
                    .to_owned(),
            )?,
            None => nonce()?,
        };
        let exists = match std::fs::symlink_metadata(&file) {
            Ok(meta) if !fresh && meta.file_type().is_file() => true,
            Ok(_) => return Err("unexpected version companion; check database pairing".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        sqlite::install_guards(&mut tx, fresh, &id).await?;
        if sqlite::install_records(&mut tx).await? {
            crate::session_io::fence::reconcile_sqlite_migration(
                &mut tx,
                true,
                &[],
                &[],
                &["mz_fork_records"],
            )
            .await?;
        }
        // A failed first boot after this commit can create the missing ledger
        // next time. Captures never rebuild lost history from current state.
        tx.commit().await?;
        if !exists {
            let mut opts = std::fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            opts.create_new(true).write(true).open(&file)?;
        }
        let worker = version_file(&path, &file).await?;
        let mut init = worker.begin().await?;
        if !exists {
            sqlite::install_points(&mut init, &id).await?;
        }
        let stored: String =
            sqlx::query_scalar("SELECT generation FROM main.mz_version_control WHERE singleton=1")
                .fetch_one(&mut *init)
                .await?;
        if id != stored {
            return Err("version companion belongs to another store".into());
        }
        init.commit().await?;
        let reader = Reader::Sqlite {
            ledger: version_file(&path, &file).await?,
            original: db.clone(),
        };
        Ok(Self {
            generation: id.clone(),
            cancels: tokio::sync::broadcast::channel(32).0,
            baseline: Default::default(),
            expiry: Expiry::start(&reader),
            reader,
            writer: sqlite::spawn(
                worker,
                sqlite::capture_sql(&workspace, &id),
                workspace.clone(),
            ),
            workspace,
        })
    }

    pub(crate) async fn postgres(db: &PgPool, workspace: Workspace) -> ResultOf<Self> {
        let mut tx = db.begin().await?;
        sqlx::query("SET LOCAL lock_timeout='5s'")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(crate::memory::postgres::SCHEMA_MIGRATION_LOCK)
            .execute(&mut *tx)
            .await?;
        let fresh:bool=sqlx::query_scalar("SELECT NOT EXISTS (SELECT 1 FROM pg_class WHERE relname='mz_version_control' AND relnamespace=current_schema()::regnamespace)").fetch_one(&mut *tx).await?;
        if fresh {
            pg::install_points(&mut tx, &nonce()?).await?;
            crate::session_io::fence::reconcile_postgres_migration(
                &mut tx,
                true,
                &[],
                &[],
                &["mz_version_control", "mz_version_points"],
            )
            .await?;
        }
        let id = generation(
            sqlx::query_scalar("SELECT generation FROM mz_version_control WHERE singleton=1")
                .fetch_one(&mut *tx)
                .await?,
        )?;
        pg::install_guards(&mut tx, fresh, &id).await?;
        if pg::install_records(&mut tx).await? {
            crate::session_io::fence::reconcile_postgres_migration(
                &mut tx,
                true,
                &[],
                &[],
                &["mz_fork_records"],
            )
            .await?;
        }
        tx.commit().await?;
        let worker = pg_side(db).await?;
        let reader = Reader::Pg {
            ledger: pg_side(db).await?,
            original: db.clone(),
        };
        Ok(Self {
            generation: id.clone(),
            cancels: tokio::sync::broadcast::channel(32).0,
            baseline: Default::default(),
            expiry: Expiry::start(&reader),
            reader,
            writer: pg::spawn(worker, pg::capture_sql(&workspace, &id), workspace.clone()),
            workspace,
        })
    }
}

// No polling: a write only advances the nearest deadline, and the worker
// never holds an Arc to Versions or a connection while sleeping.
pub(super) struct Expiry {
    wake: tokio::sync::watch::Sender<i64>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Expiry {
    fn drop(&mut self) {
        self.task.abort()
    }
}
impl Expiry {
    pub(super) fn start(reader: &Reader) -> Self {
        let (wake, mut rx) = tokio::sync::watch::channel(i64::MAX);
        let reader = reader.clone();
        let task = tokio::spawn(async move {
            let mut errors = 0;
            loop {
                let now = Utc::now().timestamp_millis();
                let next = match &reader {
                    Reader::Sqlite { original, .. } => sqlite::collect(original, now).await,
                    Reader::Pg { original, .. } => pg::collect(original, now).await,
                };
                let deadline = match next {
                    Ok(t) => {
                        errors = 0;
                        t.unwrap_or(i64::MAX)
                    }
                    Err(e) => {
                        errors += 1;
                        tracing::warn!(
                            event_code = "context.cognitive_version.fork_expiry_deferred",
                            error = %e,
                            "Fork expiry deferred"
                        );
                        if errors > 4 {
                            i64::MAX
                        } else {
                            now + 500 * errors
                        }
                    }
                };
                if deadline <= now {
                    tokio::task::yield_now().await;
                    continue;
                }
                tokio::select! {
                    changed=rx.changed()=>if changed.is_err(){return},
                    _=tokio::time::sleep(std::time::Duration::from_millis(deadline.saturating_sub(now) as u64)),if deadline!=i64::MAX=>{}
                }
            }
        });
        Self { wake, task }
    }
    pub(super) fn notify(&self, at: i64) {
        self.wake.send_replace(at);
    }
}
