//! Per-admission versions. Only the Runtime builder can attach a recorder.
//! Disabled or unsupported stores do not open a ledger or start a recorder.
use super::*;
use crate::memory::MessageClaim;
pub(crate) use schema::Workspace;
use schema::{scope, Dialect};
use sqlx::Row;
mod audit;
mod fork;
pub(crate) mod historical;
pub use historical::EvaluationBoundary;
mod local_recall;
#[cfg(test)]
pub use audit::SEALED_RESULT_PREVIEW_MAX_BYTES;
pub use audit::{ForkAuditCollection, SealedForkDetail, SealedForkSummary};
pub(crate) mod ordinary;
pub(crate) mod rewind;
pub(crate) mod sealed;
pub(crate) mod snapshot;
pub(crate) mod writable;
pub(crate) mod writable_index;
pub use fork::{CognitiveFork, CognitivePatch, CognitiveSelection};
pub(crate) use snapshot::SnapshotTool;
pub use snapshot::{CognitiveSnapshotRef, SnapshotCollection, SnapshotPage};
mod schema;
mod storage;
pub use rewind::{CognitiveRewindReceipt, RewindOptions};

// Private: public CognitiveVersion values and caller-supplied projections
// must never serve as proof of a valid source.
struct Verified {
    version: CognitiveVersion,
    events: Vec<Event>,
    authority: (String, String, String, String, String),
    checksum: String,
    sources: BTreeMap<String, String>,
}
type ResultOf<T> = Result<T, DynError>;
pub(in crate::orchestrator) const PRIVATE_LIFE: i64 = 7 * 86400 * 1000;
const QUOTA: i64 = 256 * 1024 * 1024;
const SLOTS: usize = 32;
const MAX_PACK: usize = 48 * 1024;
const MAX_READS: usize = 1024;
const MAX_KEY: usize = 512;
const MAX_LIVE: usize = 512;
const MAX_EVENT_BYTES: usize = 128 * 1024;
const MAX_HISTORY_BYTES: usize = 8 * 1024 * 1024;
const MAX_BASE_BYTES: usize = 4 * 1024 * 1024;
// One explicitly requested, indexed base (including archived checkpoints).
// No base body is read on message admission or by the ledger worker.
const MAX_SNAPSHOT_READ_BYTES: usize = 64 * 1024 * 1024;
const MAX_ANCHOR_BYTES: usize = 4096;
const MIND_TOPIC: &str = "chat/context_tx_committed";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cut {
    format: u32,
    generation: String,
    session: String,
    context: String,
    agent: String,
    principal: String,
    binding: String,
    input: String,
    client: String,
    sharing: String,
    revision: u64,
    hash: Option<String>,
    head: Option<String>,
    base_id: Option<String>,
    last: Option<String>,
    through: i64,
    members: i64,
    visibility: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Request<'a> {
    principal: &'a str,
    session: &'a str,
    client: &'a str,
    event: &'a str,

    generation: &'a str,
}
#[derive(Debug)]
struct Draft {
    session: String,
    principal: String,
    born: std::time::Instant,
    event: String,
    client: String,
    raw: String,
}

#[derive(Debug, Default, Clone, Copy)]
struct Ledger {
    stored: u64,
    unavailable: u64,
    gc: u64,
    runs: u64,
    retries: u64,
    stale: u64,
    highwater: usize,
    batches: u64,
    max_begin_us: u64,
    max_batch: usize,
}

#[derive(Default, Clone)]
struct Budget {
    generation: Option<String>,
    count: usize,
    bytes: usize,
    sources: BTreeMap<String, String>,
}

/// Verified historical state; observations are ordered references, never a
/// permission to fetch the source after the current authorization expires.
pub struct CognitiveVersion {
    pub context_id: String,
    pub session_id: String,
    pub input_event_id: String,
    pub mind_hash: String,
    pub mind: MindState,
    pub inbox: BTreeMap<i64, String>,
}

/// Compact pre-input cognitive version metadata for bounded pagination & UI checks.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CognitiveVersionSummary {
    pub event_id: String,
    pub client_message_id: String,
    pub created_at: String,
    pub mind_revision: u64,
    pub live_count: usize,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

/// Keyset-paginated cognitive version metadata page for a single Session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CognitiveVersionPage {
    pub items: Vec<CognitiveVersionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before_event_id: Option<String>,
    pub window_days: u32,
    pub window_points: usize,
}

macro_rules! backend {
    ($module:ident,$sql:ty,$dialect:expr,$store:ident) => {
        pub(crate) mod $module {
            use super::*;
            pub(super) use crate::memory::$store::{
                append_cognitive_event as append_fact, install_fork_work,
            };
            type Conn = <$sql as sqlx::Database>::Connection;
            type Pool = sqlx::Pool<$sql>;
            type LifeTx = sqlx::Transaction<'static, $sql>;
            const D: Dialect = $dialect;
            include!("cognitive_version/reader.rs");
            include!("cognitive_version/points.rs");
            include!("cognitive_version/worker.rs");
            include!("cognitive_version/migration.rs");
            include!("cognitive_version/claim.rs");
            include!("cognitive_version/snapshot_sql.rs");
            include!("cognitive_version/historical_sql.rs");
            include!("cognitive_version/records.rs");
            include!("cognitive_version/writable_sql.rs");
            include!("cognitive_version/writable_index_sql.rs");
        }
    };
}
backend!(sqlite, sqlx::Sqlite, Dialect::Sqlite, sqlite);
backend!(pg, sqlx::Postgres, Dialect::Postgres, postgres);

pub(crate) use pg::verify_fork_delivery as verify_pg_fork_delivery;
pub(crate) use sqlite::verify_fork_delivery as verify_sqlite_fork_delivery;

#[derive(Clone)]
enum Reader {
    Sqlite {
        ledger: sqlx::SqlitePool,
        original: sqlx::SqlitePool,
    },
    Pg {
        ledger: sqlx::PgPool,
        original: sqlx::PgPool,
    },
}
struct Producer {
    sql: Arc<str>,
    tx: tokio::sync::mpsc::Sender<Draft>,
    wake: tokio::sync::watch::Sender<u64>,
    _worker: tokio::task::JoinHandle<ResultOf<Ledger>>,
    progress: tokio::sync::watch::Receiver<Ledger>,
}
pub(crate) struct Versions {
    workspace: Workspace,
    pub(crate) cancels: tokio::sync::broadcast::Sender<String>,
    generation: String,
    expiry: storage::Expiry,
    baseline: snapshot::Cache,
    writer: Producer,
    reader: Reader,
}
impl Versions {
    #[cfg(test)]
    pub(crate) async fn check_rewind_plan(
        &self,
        ctx: &str,
        session: &str,
        principal: &str,
        hash: &str,
    ) -> ResultOf<()> {
        match &self.reader {
            Reader::Sqlite { original, .. } => {
                sqlite::check_rewind_plan(&self.workspace, original, ctx, session, principal, hash)
                    .await
            }
            Reader::Pg { original, .. } => {
                pg::check_rewind_plan(&self.workspace, original, ctx, session, principal, hash)
                    .await
            }
        }
    }
    pub(crate) fn invalidate(&self) {
        self.writer.wake.send_modify(|v| *v = v.wrapping_add(1));
    }
    pub(crate) async fn admit<F>(
        &self,
        session: &str,
        principal: &str,
        client: &str,
        claim: F,
    ) -> ResultOf<MessageClaim>
    where
        F: std::future::Future<Output = ResultOf<MessageClaim>>,
    {
        use crate::memory::version_capture::{Capture, CURRENT};
        let Ok(slot) = self.writer.tx.try_reserve() else {
            tracing::warn!(
                event_code = "context.cognitive_version.queue_unavailable",
                "Cognitive version queue unavailable"
            );
            return claim.await;
        };
        CURRENT
            .scope(
                Capture {
                    sql: self.writer.sql.clone(),
                    data: Default::default(),
                },
                async move {
                    let receipt = claim.await?;
                    if let MessageClaim::Accepted { event, .. } = &receipt {
                        if let Some(raw) = CURRENT.with(|s| s.data.take()) {
                            slot.send(Draft {
                                session: session.to_owned(),
                                principal: principal.to_owned(),
                                client: client.to_owned(),
                                event: event.id.clone(),
                                born: std::time::Instant::now(),
                                raw,
                            });
                        }
                    }
                    Ok(receipt)
                },
            )
            .await
    }
    pub(crate) async fn open(
        &self,
        session: &str,
        principal: &str,
        client: &str,
        event: &str,
    ) -> ResultOf<CognitiveVersion> {
        let r = Request {
            session,
            principal,
            client,
            event,
            generation: "morphz-v1",
        };
        Ok(self.read_point(&r, false).await?.version)
    }
    pub(crate) async fn list_points(
        &self,
        session: &str,
        principal: &str,
        before: Option<(&str, &str)>,
        limit: usize,
    ) -> ResultOf<CognitiveVersionPage> {
        let now = Utc::now();
        match &self.reader {
            Reader::Sqlite { ledger, .. } => {
                sqlite::list_from(
                    &self.workspace,
                    ledger,
                    session,
                    principal,
                    before,
                    limit,
                    now,
                )
                .await
            }
            Reader::Pg { ledger, .. } => {
                pg::list_from(
                    &self.workspace,
                    ledger,
                    session,
                    principal,
                    before,
                    limit,
                    now,
                )
                .await
            }
        }
    }
    pub(crate) async fn inspect_point(
        &self,
        session: &str,
        principal: &str,
        client: &str,
        event: &str,
    ) -> ResultOf<CognitiveVersionSummary> {
        let r = Request {
            session,
            principal,
            client,
            event,
            generation: "morphz-v1",
        };
        let now = Utc::now();
        match &self.reader {
            Reader::Sqlite { ledger, .. } => {
                sqlite::inspect_from(&self.workspace, ledger, &r, now).await
            }
            Reader::Pg { ledger, .. } => pg::inspect_from(&self.workspace, ledger, &r, now).await,
        }
    }
    async fn read_point(&self, r: &Request<'_>, materialize: bool) -> ResultOf<Verified> {
        match &self.reader {
            Reader::Sqlite { ledger, .. } => {
                sqlite::open_from(&self.workspace, ledger, r, Utc::now(), materialize).await
            }
            Reader::Pg { ledger, .. } => {
                pg::open_from(&self.workspace, ledger, r, Utc::now(), materialize).await
            }
        }
    }
    pub(crate) fn counts(&self) -> (u64, u64, u64) {
        let x = *self.writer.progress.borrow();
        (x.stored, x.unavailable, x.gc)
    }
}
