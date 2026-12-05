//! Scoped product reads. Immutable ordering keys survive mutations between pages.
use serde::{Deserialize, Serialize};
pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub use super::directory::CursorPage;
pub const MAX_ROWS: usize = 100;
pub const MAX_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReadPage {
    pub scope: String,
    pub cursor: Option<String>,
    pub limit: usize,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Seek {
    scope: String,
    pub clock: String,
    pub id: String,
}
impl ReadPage {
    pub fn new(scope: String, cursor: Option<String>, limit: usize) -> Self {
        Self {
            scope,
            cursor,
            limit,
        }
    }
    pub fn key(&self) -> Result<Option<Seek>, Error> {
        use base64::Engine;
        if !(1..=MAX_ROWS).contains(&self.limit) || self.scope.len() > 2048 {
            return Err("invalid product page budget or scope".into());
        }
        self.cursor
            .as_ref()
            .map(|raw| {
                if raw.is_empty() || raw.len() > 8192 {
                    return Err("invalid product cursor".into());
                }
                let key: Seek = serde_json::from_slice(
                    &base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(raw)?,
                )?;
                if key.scope != self.scope
                    || key.id.is_empty()
                    || key.id.len() > 2048
                    || key.clock.len() > 128
                {
                    return Err("product cursor scope changed".into());
                }
                Ok(key)
            })
            .transpose()
    }
    pub fn cursor(&self, clock: String, id: String) -> String {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Seek {
                scope: self.scope.clone(),
                clock,
                id,
            })
            .expect("typed seek"),
        )
    }
    /// A byte-limited page always resumes after the last returned object. A
    /// single over-budget object is an explicit error, never false absence.
    pub fn finish<T: Serialize>(
        &self,
        rows: Vec<T>,
        coordinate: impl Fn(&T) -> (String, String),
    ) -> Result<CursorPage<T>, Error> {
        let mut bytes = 0;
        let mut items = Vec::new();
        let mut has_more = false;
        for row in rows {
            if items.len() == self.limit {
                has_more = true;
                break;
            }
            let size = serde_json::to_vec(&row)?.len();
            if size > MAX_BYTES {
                return Err(
                    "product metadata object exceeds page byte budget; use its exact object read"
                        .into(),
                );
            }
            if items.len() == self.limit || bytes + size > MAX_BYTES {
                has_more = true;
                break;
            }
            bytes += size;
            items.push(row);
        }
        let next_cursor = if has_more {
            items.last().map(|row| {
                let (clock, id) = coordinate(row);
                self.cursor(clock, id)
            })
        } else {
            None
        };
        Ok(CursorPage {
            items,
            has_more,
            next_cursor,
        })
    }
}

pub(crate) fn validate_title(title: &str) -> Result<(), Error> {
    if title.chars().count() > 200 {
        return Err(
            "directory title exceeds 200 characters; the original value was not changed".into(),
        );
    }
    Ok(())
}
pub(crate) fn bounded_len<T: Serialize>(items: &[T], row_limit: usize) -> Result<usize, Error> {
    let mut bytes = 0;
    let mut count = 0;
    for item in items.iter().take(row_limit) {
        let size = serde_json::to_vec(item)?.len();
        if bytes + size > MAX_BYTES {
            if count == 0 {
                return Err(
                    "directory object exceeds byte budget; use its exact object read".into(),
                );
            }
            break;
        }
        bytes += size;
        count += 1;
    }
    Ok(count)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CancellationLocator {
    pub id: String,
    pub revision: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveAttemptRecord {
    pub id: String,
    pub created_at: String,
    pub timestamp: Option<String>,
    pub payload: Option<serde_json::Value>,
}

// Select one bounded Session-native activation page first. Each selected
// activation owns one indexed latest-state seek, rather than a Session history
// prefix. A later physical attempt supersedes earlier attempts on that same
// activation; parallel activations remain independent.
macro_rules! attempt_query {
    ($db:ty,$context:expr,$session:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static,$db>, crate::memory::product_page::Error> {
            let page=$page; let key=page.key()?;
            let pg=stringify!($db).contains("Postgres");
            let bytes=if pg {"octet_length(e.payload::text)"} else {"length(CAST(e.payload AS BLOB))"};
            let mut q=sqlx::QueryBuilder::<$db>::new("SELECT a.id,a.created_at,e.timestamp,");
            q.push("CAST(").push(bytes).push(" AS BIGINT) AS payload_bytes,CASE WHEN ").push(bytes).push("<=16384 THEN e.payload ELSE NULL END AS payload FROM (SELECT id,created_at FROM thread_activations WHERE context_id=");
            q.push_bind($context.to_owned()).push(" AND session_id=").push_bind($session.to_owned()).push(" AND status IN ('queued','running')");
            if let Some(key)=key {q.push(" AND (created_at,id)>(").push_bind(key.clock).push(",").push_bind(key.id).push(")");}
            q.push(" ORDER BY created_at,id LIMIT ").push_bind((page.limit+1) as i64).push(") a");
            // Keep the selected Event lookup parameterized. Without LATERAL's
            // one-row boundary PostgreSQL may hash the whole Session history.
            if pg {q.push(" LEFT JOIN LATERAL (SELECT native.timestamp,native.payload FROM events native WHERE native.id=(");}
            else {q.push(" LEFT JOIN events e ON e.id=(");}
            // Exact composite-prefix bounds retain the ordering keys. A plain
            // correlated equality may make PostgreSQL prefer the global
            // sequence index and discard a lifetime of unrelated Events.
            q.push("SELECT id FROM events WHERE (activation_id,topic)>=(a.id,'runtime/model_attempt_state') AND (activation_id,topic)<=(a.id,'runtime/model_attempt_state') ORDER BY activation_id DESC,topic DESC,")
                .push(if pg {"sequence"}else{"rowid"}).push(" DESC LIMIT 1)");
            q.push(if pg {" AND native.session_id="}else{" AND e.session_id="}).push_bind($session.to_owned())
                .push(if pg {" AND native.context_id="}else{" AND e.context_id="}).push_bind($context.to_owned());
            if pg {q.push(" LIMIT 1) e ON TRUE");}
            q.push(" ORDER BY a.created_at,a.id");
            Ok(q)
        })()
    }};
}
pub(crate) use attempt_query;

macro_rules! active_query {
    ($db:ty,$context:expr,$session:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static, $db>, crate::memory::product_page::Error> {
            let page = $page;
            let key = page.key()?;
            let mut q = sqlx::QueryBuilder::<$db>::new(
                "SELECT * FROM thread_activations WHERE context_id=",
            );
            q.push_bind($context.to_owned())
                .push(" AND status IN ('queued','running')");
            if let Some(session) = $session {
                q.push(" AND session_id=").push_bind(session.to_owned());
            }
            if let Some(key) = key {
                q.push(" AND (created_at,id)>(")
                    .push_bind(key.clock)
                    .push(",")
                    .push_bind(key.id)
                    .push(")");
            }
            q.push(" ORDER BY created_at,id LIMIT ")
                .push_bind((page.limit + 1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use active_query;

macro_rules! cancellation_query {
    ($db:ty,$context:expr,$session:expr,$through:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static, $db>, crate::memory::product_page::Error> {
            let page = $page;
            let key = page.key()?;
            let mut q = sqlx::QueryBuilder::<$db>::new(
                "SELECT id,revision,created_at FROM threads WHERE context_id=",
            );
            q.push_bind($context.to_owned())
                .push(" AND session_id=")
                .push_bind($session.to_owned())
                .push(" AND status='open' AND created_at<=")
                .push_bind($through.to_owned());
            if let Some(key) = key {
                q.push(" AND (created_at,id)>(")
                    .push_bind(key.clock)
                    .push(",")
                    .push_bind(key.id)
                    .push(")");
            }
            q.push(" ORDER BY created_at,id LIMIT ")
                .push_bind((page.limit + 1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use cancellation_query;

macro_rules! custom_query {
    ($db:ty,$agent:expr,$scope:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static,$db>, crate::memory::product_page::Error> {
            let page=$page;let key=page.key()?;
            let mut q=sqlx::QueryBuilder::<$db>::new("SELECT h.entry_id,h.agent_id,h.namespace,h.principal_scope,v.revision,v.schema_tag,v.content_hash,v.enabled,v.created_at FROM agent_custom_heads h JOIN agent_custom_versions v ON v.entry_id=h.entry_id AND v.revision=h.current_revision WHERE h.agent_id=");
            q.push_bind($agent.to_owned());
            if let Some(scope)=$scope {q.push(" AND h.principal_scope=").push_bind(scope.to_owned());} else {q.push(" AND h.principal_scope IS NULL");}
            if let Some(key)=key {q.push(" AND (h.namespace,h.entry_id)>(").push_bind(key.clock).push(",").push_bind(key.id).push(")");}
            q.push(" ORDER BY h.namespace,h.entry_id LIMIT ").push_bind((page.limit+1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use custom_query;

pub(crate) fn job_scope(filter: &super::ExecutionJobFilter) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&serde_json::json!([
                filter.context_id,
                filter.session_id,
                filter.thread_id,
                filter.thread_ids,
                filter.root_turn_ids,
                filter.visible_principal_id,
                filter.include_legacy_principal,
                filter.activation_id,
                filter.target_id,
                filter.tool_name,
                filter.status,
                filter.include_terminal,
                filter.newest_first,
            ]))
            .expect("typed scope")
        )
    )
}

macro_rules! job_query {
    ($db:ty,$filter:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static,$db>,crate::memory::product_page::Error> {
            let filter=$filter; let page=$page;let key=page.key()?;
            let descending=filter.newest_first;
            let order=if descending {" ORDER BY created_at DESC,id DESC LIMIT "}else{" ORDER BY created_at,id LIMIT "};
            let progress_bytes=if stringify!($db).contains("Postgres") {"octet_length(source.progress_ref)"}else{"length(CAST(source.progress_ref AS BLOB))"};
            let columns=format!("SELECT source.id,source.revision,source.activation_id,source.thread_id,source.agent_id,source.context_id,source.session_id,source.initiating_principal_id,source.target_id,source.tool_name,CASE WHEN LENGTH(source.tool_call_id)<=512 THEN source.tool_call_id ELSE NULL END AS tool_call_id,source.status,source.created_at,source.updated_at,source.cancel_requested_at,SUBSTR(source.error,1,1024) AS error,source.exit_code,source.result_event_id,source.approval_ref,source.claimed_by,CASE WHEN {progress_bytes}<=8192 THEN source.progress_ref ELSE NULL END AS progress_ref,CAST(CASE WHEN {progress_bytes}>8192 THEN 1 ELSE 0 END AS BIGINT) AS progress_over_budget FROM (");
            let mut q=sqlx::QueryBuilder::<$db>::new(columns);
            let threads=if filter.thread_ids.is_empty(){vec![filter.thread_id.clone()]}else{filter.thread_ids.iter().map(|id|Some(id.clone())).collect()};
            let mut branch=0;
            for thread in threads {for legacy in 0..if filter.include_legacy_principal {2}else{1} {
                if branch>0 {q.push(" UNION ALL ");}branch+=1;
                q.push("SELECT * FROM (SELECT id,created_at FROM execution_jobs WHERE ");
                if legacy==1 {q.push("initiating_principal_id IS NULL");} else {q.push("initiating_principal_id=").push_bind(filter.visible_principal_id.clone().ok_or("Job page requires a Principal")?);}
                if let Some(context)=&filter.context_id {q.push(" AND context_id=").push_bind(context.clone());}
                if let Some(session)=&filter.session_id {q.push(" AND session_id=").push_bind(session.clone());}
                if let Some(thread)=&thread {q.push(" AND thread_id=").push_bind(thread.clone());}
                if let Some(target)=&filter.target_id {q.push(" AND target_id=").push_bind(target.clone());}
                if let Some(activation)=&filter.activation_id {q.push(" AND activation_id=").push_bind(activation.clone());}
                if let Some(tool)=&filter.tool_name {q.push(" AND tool_name=").push_bind(tool.clone());}
                if let Some(status)=&filter.status {q.push(" AND status=").push_bind(status.as_str());} else if !filter.include_terminal {q.push(" AND status IN ('queued','running','waiting_approval')");}
                if let Some(key)=&key {q.push(if descending {" AND (created_at,id)<("}else{" AND (created_at,id)>("}).push_bind(key.clock.clone()).push(",").push_bind(key.id.clone()).push(")");}
                q.push(order).push_bind((page.limit+1) as i64).push(") job_range");
            }}
            q.push(order).push_bind((page.limit+1) as i64).push(") selected");
            if stringify!($db).contains("Postgres") {q.push(" CROSS JOIN LATERAL (SELECT * FROM execution_jobs native WHERE native.id=selected.id LIMIT 1) source");}
            else {q.push(" CROSS JOIN execution_jobs source WHERE source.id=selected.id");}
            q.push(if descending {" ORDER BY selected.created_at DESC,selected.id DESC"}else{" ORDER BY selected.created_at,selected.id"});
            Ok(q)
        })()
    }};
}
pub(crate) use job_query;

// Control traversal is internal and scoped to one already-authorized owner.
// All generations are not interchangeable; terminal physical rows in the
// closing generation still own cancellation notifications and running Jobs.
macro_rules! generation_query {
    ($db:ty,$context:expr,$root:expr,$generation:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static, $db>, crate::memory::product_page::Error> {
            let page = $page;
            let key = page.key()?;
            let mut q = sqlx::QueryBuilder::<$db>::new(
                "SELECT * FROM thread_activations WHERE context_id=",
            );
            q.push_bind($context.to_owned())
                .push(" AND root_turn_id=")
                .push_bind($root.to_owned())
                .push(" AND generation=")
                .push_bind(i64::try_from($generation)?);
            if let Some(key) = key {
                q.push(" AND (created_at,id)>(")
                    .push_bind(key.clock)
                    .push(",")
                    .push_bind(key.id)
                    .push(")");
            }
            q.push(" ORDER BY created_at,id LIMIT ")
                .push_bind((page.limit + 1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use generation_query;
macro_rules! job_cancel_query {
    ($db:ty,$activation:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static, $db>, crate::memory::product_page::Error> {
            let page = $page;
            let key = page.key()?;
            let mut q = sqlx::QueryBuilder::<$db>::new(
                "SELECT id,revision,created_at FROM execution_jobs WHERE activation_id=",
            );
            q.push_bind($activation.to_owned())
                .push(" AND status IN ('queued','running','waiting_approval')");
            if let Some(key) = key {
                q.push(" AND (created_at,id)>(")
                    .push_bind(key.clock)
                    .push(",")
                    .push_bind(key.id)
                    .push(")");
            }
            q.push(" ORDER BY created_at,id LIMIT ")
                .push_bind((page.limit + 1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use job_cancel_query;

const INDEXES: &[&str] = &[
    "CREATE INDEX IF NOT EXISTS idx_product_job_session_owner_live ON execution_jobs(session_id,initiating_principal_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_job_context_owner_live ON execution_jobs(context_id,initiating_principal_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_job_target_owner_live ON execution_jobs(target_id,initiating_principal_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_job_thread_owner ON execution_jobs(thread_id,initiating_principal_id,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_thread_owner_live ON execution_jobs(thread_id,initiating_principal_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_generation_activation ON thread_activations(context_id,root_turn_id,generation,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_cancel_job ON execution_jobs(activation_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_active_session ON thread_activations(context_id,session_id,created_at,id) WHERE status IN ('queued','running')",
    "CREATE INDEX IF NOT EXISTS idx_product_cancel_session ON threads(context_id,session_id,created_at,id) WHERE status='open'",
    "CREATE INDEX IF NOT EXISTS idx_product_custom_scope ON agent_custom_heads(agent_id,principal_scope,namespace,entry_id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_owner ON execution_jobs(initiating_principal_id,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_owner_live ON execution_jobs(initiating_principal_id,created_at,id) WHERE status IN ('queued','running','waiting_approval')",
    "CREATE INDEX IF NOT EXISTS idx_product_job_owner_status ON execution_jobs(initiating_principal_id,status,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_context_owner ON execution_jobs(context_id,initiating_principal_id,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_session_owner ON execution_jobs(session_id,initiating_principal_id,created_at,id)",
    "CREATE INDEX IF NOT EXISTS idx_product_job_target_owner ON execution_jobs(target_id,initiating_principal_id,created_at,id)",
];
pub(crate) async fn sqlite(pool: &sqlx::SqlitePool) -> Result<(), Error> {
    for sql in INDEXES.iter().chain(super::stage_index::SCHEMA) {
        sqlx::query(sql).execute(pool).await?;
    }
    Ok(())
}
pub(crate) async fn postgres(pool: &sqlx::PgPool) -> Result<(), Error> {
    for sql in INDEXES.iter().chain(super::stage_index::SCHEMA) {
        sqlx::query(sql).execute(pool).await?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
