//! Optional cache evidence only. A page over its row or byte budget must
//! produce a new canonical Context, not an apparently complete partial lineage.

const RECENT_CALLS: i64 = 32;
const LINEAGE_ROWS: i64 = 256;
const PAGE_BYTES: i64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum PromptCacheWindow<'a> {
    RecentCalls,
    Seed(&'a str),
    Lineage {
        from: u64,
        root_turn_id: Option<&'a str>,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct PromptCacheRead<'a> {
    pub session_id: &'a str,
    pub through: u64,
    pub visibility_snapshot: Option<&'a str>,
    pub window: PromptCacheWindow<'a>,
}

// Other Event kinds count towards the physical lineage window, but the Store
// never materializes their bodies for this consumer.
const RELEVANT: &str = "((type = 'agent_call' AND topic = 'chat/assistant_call') \
    OR (type = 'tool_output' AND topic <> 'chat/context_inspect'))";

// PostgreSQL cannot use xmax or the wall clock as visibility. `append_xid`
// is the durable transaction identity (xmin can be frozen on old rows).
const PG_VISIBLE: &str = "pg_visible_in_snapshot(append_xid, CAST(";

pub(super) fn sqlite_query(read: PromptCacheRead<'_>) -> sqlx::QueryBuilder<'static, sqlx::Sqlite> {
    let size = "length(CAST(payload AS BLOB))+length(CAST(id AS BLOB))+\
        length(CAST(type AS BLOB))+length(CAST(topic AS BLOB))+\
        length(CAST(actor AS BLOB))+length(CAST(timestamp AS BLOB))";
    let mut q = sqlx::QueryBuilder::new(
        "WITH candidates AS MATERIALIZED (SELECT rowid AS sequence, CASE WHEN ",
    );
    q.push(RELEVANT);
    if let PromptCacheWindow::Lineage {
        root_turn_id: Some(root),
        ..
    } = read.window
    {
        q.push(" AND root_turn_id = ").push_bind(root.to_owned());
    }
    q.push(" THEN ").push(size).push(" + 64 END AS bytes FROM ");
    match read.window {
        PromptCacheWindow::RecentCalls => {
            q.push("events INDEXED BY idx_events_session_topic WHERE topic='chat/assistant_call'");
        }
        PromptCacheWindow::Seed(id) => {
            q.push("events INDEXED BY sqlite_autoindex_events_1 WHERE topic='chat/assistant_call' AND id=")
                .push_bind(id.to_owned());
        }
        PromptCacheWindow::Lineage { from, .. } => {
            q.push("events INDEXED BY idx_events_session_sequence WHERE rowid>=")
                .push_bind(i64::try_from(from).unwrap_or(i64::MAX));
        }
    }
    q.push(" AND session_id=")
        .push_bind(read.session_id.to_owned());
    q.push(" AND rowid<=")
        .push_bind(i64::try_from(read.through).unwrap_or(i64::MAX));
    q.push(match read.window {
        PromptCacheWindow::RecentCalls => " ORDER BY rowid DESC",
        PromptCacheWindow::Lineage { .. } => " ORDER BY rowid",
        PromptCacheWindow::Seed(_) => "",
    });
    finish(
        q,
        read.window,
        "payload",
        "events AS e ON e.rowid=c.sequence ",
    )
}

pub(super) fn postgres_query(
    read: PromptCacheRead<'_>,
) -> sqlx::QueryBuilder<'static, sqlx::Postgres> {
    let size = "octet_length(payload::text)+octet_length(id)+octet_length(type)+\
        octet_length(topic)+octet_length(actor)+octet_length(timestamp)";
    let mut q =
        sqlx::QueryBuilder::new("WITH candidates AS MATERIALIZED (SELECT sequence, CASE WHEN ");
    q.push(RELEVANT);
    if let Some(snapshot) = read.visibility_snapshot {
        q.push(" AND ")
            .push(PG_VISIBLE)
            .push_bind(snapshot.to_owned())
            .push(" AS pg_snapshot))");
    }
    if let PromptCacheWindow::Lineage {
        root_turn_id: Some(root),
        ..
    } = read.window
    {
        q.push(" AND root_turn_id = ").push_bind(root.to_owned());
    }
    q.push(" THEN ")
        .push(size)
        .push(" + 64 END AS bytes FROM events WHERE ");
    let through = i64::try_from(read.through).unwrap_or(i64::MAX);
    let session = read.session_id;
    // Closed range of the exact composite key. ORDER BY includes the leading
    // columns so a dense Session cannot make the planner prefer a global scan
    // for a sparse entry. The row cap is applied before any lineage filtering.
    match read.window {
        PromptCacheWindow::RecentCalls => {
            q.push("(session_id,topic,sequence)>=(")
                .push_bind(session.to_owned())
                .push(",'chat/assistant_call',1) AND (session_id,topic,sequence)<=(")
                .push_bind(session.to_owned())
                .push(",'chat/assistant_call',")
                .push_bind(through)
                .push(") ORDER BY session_id,topic,sequence DESC");
        }
        PromptCacheWindow::Seed(id) => {
            q.push("id=")
                .push_bind(id.to_owned())
                .push(" AND session_id=")
                .push_bind(session.to_owned())
                .push(" AND topic='chat/assistant_call' AND sequence<=")
                .push_bind(through);
        }
        PromptCacheWindow::Lineage { from, .. } => {
            q.push("(session_id,sequence)>=(")
                .push_bind(session.to_owned())
                .push(",")
                .push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                .push(") AND (session_id,sequence)<=(")
                .push_bind(session.to_owned())
                .push(",")
                .push_bind(through)
                .push(") ORDER BY session_id,sequence");
        }
    }
    // An exact unique-key read for each bounded Event; do not allow a
    // many-row join plan to turn a cache budget into a table scan.
    finish(q, read.window, "payload::text", "LATERAL (SELECT id,timestamp,actor,type,topic,payload FROM events WHERE sequence=c.sequence LIMIT 1) e ON TRUE ")
}

fn finish<DB: sqlx::Database>(
    mut q: sqlx::QueryBuilder<'static, DB>,
    window: PromptCacheWindow<'_>,
    payload: &str,
    source: &str,
) -> sqlx::QueryBuilder<'static, DB>
where
    i64: sqlx::Type<DB> + sqlx::Encode<'static, DB>,
{
    let (limit, overflows) = match window {
        // A capped recent tail is a bounded seed search, not a claim that
        // earlier seeds do not exist. Only Lineage requires completeness.
        PromptCacheWindow::RecentCalls => (RECENT_CALLS, false),
        PromptCacheWindow::Seed(_) => (1, false),
        PromptCacheWindow::Lineage { .. } => (LINEAGE_ROWS, true),
    };
    q.push(" LIMIT ")
        .push_bind(limit)
        .push("), bounds AS MATERIALIZED (SELECT CASE WHEN COALESCE(SUM(bytes),0)<=")
        .push_bind(PAGE_BYTES);
    if overflows {
        q.push(" AND COUNT(*)<").push_bind(limit);
    }
    q.push(
        " THEN 1 ELSE 0 END AS fits FROM candidates) \
        SELECT bounds.fits,c.sequence,e.id,e.timestamp,e.actor,e.type,e.topic,e.",
    )
    .push(payload)
    .push(
        " AS payload FROM bounds \
            LEFT JOIN candidates c ON bounds.fits=1 AND c.bytes IS NOT NULL LEFT JOIN ",
    );
    q.push(source).push("ORDER BY c.sequence");
    q
}

#[cfg(test)]
mod tests;
