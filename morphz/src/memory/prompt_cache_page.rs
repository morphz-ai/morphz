//! A directory of call references, an exact Seed, and a complete continuation.
//! Historical Seed bodies are never part of a directory or continuation page.
const RECENT_CALLS: i64 = 32;
const LINEAGE_ROWS: i64 = 256;
const CHUNK_BYTES: i64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum PromptCacheWindow<'a> {
    RecentCalls,
    /// A separate proof page, never eligible for tool result replay. All
    /// callers must still compare against the current authorized Mind.
    MindEvidence {
        from: u64,
        context_id: &'a str,
        principal_id: &'a str,
    },
    Seed(&'a str),
    Lineage {
        from: u64,
        root_turn_id: Option<&'a str>,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct PromptCacheRead<'a> {
    pub session_id: &'a str,
    /// Upper bound on the selected projection, independent of chunk size.
    pub max_bytes: usize,
    pub through: u64,
    pub visibility_snapshot: Option<&'a str>,
    pub window: PromptCacheWindow<'a>,
}

// Project only a pointer from each recent call. Never return historical
// Contexts or appended blocks just to select a candidate.
fn projection(window: PromptCacheWindow<'_>, pg: bool) -> &'static str {
    match (window, pg) {
        // Keep the provenance, not the peer's prompt, arguments, transcript,
        // seed or ordinary results. Only standalone context_tx is eligible.
        (PromptCacheWindow::MindEvidence { .. }, false) => "json_object(
            'session_id',session_id,'root_turn_id',root_turn_id,'thread_id',thread_id,
            'model_attempt_id',payload->'model_attempt_id','activation_id',payload->'activation_id',
            'attempt_id',payload->'attempt_id','assistant_call_event_id',payload->'assistant_call_event_id',
            'call_id',payload->'$.tool_calls[0].id','tool_name',payload->'tool_name','tool_call_id',payload->'tool_call_id',
            'before_version',payload->'before_version','after_version',payload->'after_version',
            'changes',payload->'changes','scope_hash',payload->'model_command_scope_hash',
            'text',CASE WHEN type='tool_output' THEN payload->>'text' END)",
        (PromptCacheWindow::MindEvidence { .. }, true) => "jsonb_build_object(
            'session_id',session_id,'root_turn_id',root_turn_id,'thread_id',thread_id,
            'model_attempt_id',payload->'model_attempt_id','activation_id',payload->'activation_id',
            'attempt_id',payload->'attempt_id','assistant_call_event_id',payload->'assistant_call_event_id',
            'call_id',payload#>'{tool_calls,0,id}','tool_name',payload->'tool_name','tool_call_id',payload->'tool_call_id',
            'before_version',payload->'before_version','after_version',payload->'after_version',
            'changes',payload->'changes','scope_hash',payload->'model_command_scope_hash',
            'text',CASE WHEN type='tool_output' THEN payload->>'text' END)::text",
        (PromptCacheWindow::RecentCalls, false) => "json_object(
            'root_turn_id',root_turn_id,
            'seed_version',json_extract(payload,'$.prompt_cache_transport_seed.version'),
            'step_version',json_extract(payload,'$.prompt_cache_lineage_step.version'),
            'seed_event_id',json_extract(payload,'$.prompt_cache_lineage_step.seed_event_id'),
            'seed_event_sequence',json_extract(payload,'$.prompt_cache_lineage_step.seed_event_sequence'))",
        (PromptCacheWindow::RecentCalls, true) => "jsonb_build_object(
            'root_turn_id',root_turn_id,
            'seed_version',payload#>'{prompt_cache_transport_seed,version}',
            'step_version',payload#>'{prompt_cache_lineage_step,version}',
            'seed_event_id',payload#>'{prompt_cache_lineage_step,seed_event_id}',
            'seed_event_sequence',payload#>'{prompt_cache_lineage_step,seed_event_sequence}')::text",
        (PromptCacheWindow::Seed(_), false) => "json_object(
            'session_id',json_extract(payload,'$.session_id'),'root_turn_id',root_turn_id,
            'prompt_cache_transport_seed',json_extract(payload,'$.prompt_cache_transport_seed'))",
        (PromptCacheWindow::Seed(_), true) => "jsonb_build_object(
            'session_id',payload->'session_id','root_turn_id',root_turn_id,
            'prompt_cache_transport_seed',payload->'prompt_cache_transport_seed')::text",
        // Text for tool outputs comes from the current authorized Observation.
        // Only context_tx needs the original receipt to fence a committed write.
        (PromptCacheWindow::Lineage { .. }, false) => "CASE WHEN type='agent_call' THEN json_object(
            'root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','text',payload->'text',
            'terminal_outcome',payload->'terminal_outcome',
            'tool_calls',json(coalesce(payload->'continuation_tool_calls',payload->'transcript_tool_calls',payload->'tool_calls','[]')),
            'prompt_cache_lineage_step',payload->'prompt_cache_lineage_step')
            ELSE json_object('root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','tool_call_id',payload->'tool_call_id',
            'tool_name',payload->'tool_name','text',CASE WHEN payload->>'tool_name'='context_tx' THEN payload->>'text' END,
            'io_message',json_object('format',json_object('id',payload->'$.io_message.format.id')),
            'has_attachments',json_array_length(payload,'$.model_attachments')) END",
        (PromptCacheWindow::Lineage { .. }, true) => "(CASE WHEN type='agent_call' THEN jsonb_build_object(
            'root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','text',payload->'text',
            'terminal_outcome',payload->'terminal_outcome',
            'tool_calls',coalesce(payload->'continuation_tool_calls',payload->'transcript_tool_calls',payload->'tool_calls','[]'::jsonb),
            'prompt_cache_lineage_step',payload->'prompt_cache_lineage_step')
            ELSE jsonb_build_object('root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','tool_call_id',payload->'tool_call_id',
            'tool_name',payload->'tool_name','text',CASE WHEN payload->>'tool_name'='context_tx' THEN payload->>'text' END,
            'io_message',jsonb_build_object('format',jsonb_build_object('id',payload#>'{io_message,format,id}')),
            'has_attachments',CASE WHEN jsonb_typeof(payload->'model_attachments')='array'
            THEN jsonb_array_length(payload->'model_attachments') END) END)::text",
    }
}

// Other Event kinds count towards the physical lineage window, but the Store
// never materializes their bodies for this consumer.
const RELEVANT: &str = "((type = 'agent_call' AND topic = 'chat/assistant_call') \
    OR (type = 'tool_output' AND topic <> 'chat/context_inspect'))";

// PostgreSQL cannot use xmax or the wall clock as visibility. `append_xid`
// is the durable transaction identity (xmin can be frozen on old rows).
const PG_VISIBLE: &str = "pg_visible_in_snapshot(append_xid, CAST(";

pub(super) fn sqlite_query(read: PromptCacheRead<'_>) -> sqlx::QueryBuilder<'static, sqlx::Sqlite> {
    let mut q = sqlx::QueryBuilder::new(
        "WITH RECURSIVE candidates AS MATERIALIZED (SELECT rowid AS sequence, CASE WHEN ",
    );
    if let PromptCacheWindow::MindEvidence { principal_id, .. } = read.window {
        q.push("payload->>'principal_id'=").push_bind(principal_id.to_owned())
            .push(" AND ((type='context_transaction' AND topic='chat/context_tx_committed' AND actor='Agent-Context')
            OR (type='agent_call' AND topic='chat/assistant_call' AND json_array_length(payload,'$.tool_calls')=1
                AND payload->>'$.tool_calls[0].function.name'='context_tx')
            OR (type='tool_output' AND topic='chat/tool_output' AND payload->>'tool_name'='context_tx'
                AND payload->>'tool_status'='success'))");
    } else {
        q.push(RELEVANT);
    }
    if let PromptCacheWindow::Lineage {
        root_turn_id: Some(root),
        ..
    } = read.window
    {
        q.push(" AND root_turn_id = ").push_bind(root.to_owned());
    }
    q.push(" THEN CAST(")
        .push(projection(read.window, false))
        .push(" AS BLOB) END AS body FROM ");
    match read.window {
        PromptCacheWindow::MindEvidence {
            from, context_id, ..
        } => {
            q.push("events INDEXED BY idx_events_context_sequence WHERE context_id=")
                .push_bind(context_id.to_owned())
                .push(" AND rowid>=")
                .push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                .push(" AND rowid<=")
                .push_bind(i64::try_from(read.through).unwrap_or(i64::MAX))
                .push(" ORDER BY rowid");
            return finish(q, read, "c.body", "events AS e ON e.rowid=c.sequence ");
        }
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
        PromptCacheWindow::Lineage { .. } | PromptCacheWindow::MindEvidence { .. } => {
            " ORDER BY rowid"
        }
        PromptCacheWindow::Seed(_) => "",
    });
    finish(q, read, "c.body", "events AS e ON e.rowid=c.sequence ")
}

pub(super) fn postgres_query(
    read: PromptCacheRead<'_>,
) -> sqlx::QueryBuilder<'static, sqlx::Postgres> {
    let mut q = sqlx::QueryBuilder::new(
        "WITH RECURSIVE candidates AS MATERIALIZED (SELECT sequence, CASE WHEN ",
    );
    if let PromptCacheWindow::MindEvidence { principal_id, .. } = read.window {
        q.push("payload->>'principal_id'=").push_bind(principal_id.to_owned())
            .push(" AND ((type='context_transaction' AND topic='chat/context_tx_committed' AND actor='Agent-Context')
            OR (type='agent_call' AND topic='chat/assistant_call' AND
                CASE WHEN jsonb_typeof(payload->'tool_calls')='array' THEN jsonb_array_length(payload->'tool_calls')=1 ELSE false END
                AND payload#>>'{tool_calls,0,function,name}'='context_tx')
            OR (type='tool_output' AND topic='chat/tool_output' AND payload->>'tool_name'='context_tx'
                AND payload->>'tool_status'='success'))");
    } else {
        q.push(RELEVANT);
    }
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
    q.push(" THEN convert_to(")
        .push(projection(read.window, true))
        .push(",'UTF8') END AS body FROM events WHERE ");
    let through = i64::try_from(read.through).unwrap_or(i64::MAX);
    let session = read.session_id;
    // Closed range of the exact composite key. ORDER BY includes the leading
    // columns so a dense Session cannot make the planner prefer a global scan
    // for a sparse entry. The row cap is applied before any lineage filtering.
    match read.window {
        PromptCacheWindow::MindEvidence {
            from, context_id, ..
        } => {
            q.push("(context_id,sequence)>=(")
                .push_bind(context_id.to_owned())
                .push(",")
                .push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                .push(") AND (context_id,sequence)<=(")
                .push_bind(context_id.to_owned())
                .push(",")
                .push_bind(through)
                .push(") ORDER BY context_id,sequence");
        }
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
    finish(q, read, "c.body", "LATERAL (SELECT id,timestamp,actor,type,topic FROM events WHERE sequence=c.sequence LIMIT 1) e ON TRUE ")
}

fn finish<DB: sqlx::Database>(
    mut q: sqlx::QueryBuilder<'static, DB>,
    read: PromptCacheRead<'_>,
    blob: &str,
    source: &str,
) -> sqlx::QueryBuilder<'static, DB>
where
    i64: sqlx::Type<DB> + sqlx::Encode<'static, DB>,
{
    let (limit, overflows) = match read.window {
        PromptCacheWindow::RecentCalls => (RECENT_CALLS, false),
        PromptCacheWindow::Seed(_) => (1, false),
        PromptCacheWindow::Lineage { .. } | PromptCacheWindow::MindEvidence { .. } => {
            (LINEAGE_ROWS, true)
        }
    };
    // Completeness is checked over the *projected* range. The request budget
    // and physical row guard bound reconstruction. CHUNK_BYTES only frames
    // transport; a large base or step is never truncated at a chunk boundary.
    q.push(" LIMIT ").push_bind(limit)
        .push("), sized AS MATERIALIZED (SELECT sequence, CAST(length(body) AS BIGINT) AS bytes FROM candidates), \
            bounds AS MATERIALIZED (SELECT CASE WHEN COALESCE(SUM(bytes),0)<=")
        .push_bind(i64::try_from(read.max_bytes).unwrap_or(i64::MAX));
    if overflows {
        q.push(" AND COUNT(*)<").push_bind(limit);
    }
    q.push(
        " THEN 1 ELSE 0 END AS fits FROM sized), \
        parts(seq,pos,bytes) AS (SELECT sequence, CAST(0 AS BIGINT), bytes FROM sized \
            WHERE bytes IS NOT NULL AND (SELECT fits FROM bounds)=1 UNION ALL \
            SELECT seq,pos+",
    )
    .push_bind(CHUNK_BYTES)
    .push(",bytes FROM parts WHERE pos+")
    .push_bind(CHUNK_BYTES)
    .push(
        "<bytes) SELECT bounds.fits,c.sequence,e.id,e.timestamp,e.actor,e.type,e.topic, \
            p.pos,p.bytes,substr(",
    )
    .push(blob)
    .push(",CAST(p.pos+1 AS INT),CAST(")
    .push_bind(CHUNK_BYTES)
    .push(
        " AS INT)) AS payload FROM bounds LEFT JOIN parts p ON bounds.fits=1 \
            LEFT JOIN candidates c ON c.sequence=p.seq LEFT JOIN ",
    );
    q.push(source).push("ORDER BY c.sequence,p.pos");
    q
}

/// Decode only complete immutable records. Byte offsets (not character
/// offsets) also let a UTF-8 character span two chunks.
#[derive(Default)]
pub(super) struct Chunks {
    pub(super) events: Vec<crate::event::Event>,
    pending: Vec<u8>,
    sequence: Option<i64>,
}

impl Chunks {
    pub(super) fn push(
        &mut self,
        sequence: i64,
        pos: i64,
        bytes: i64,
        slice: &[u8],
    ) -> Result<
        Option<serde_json::Map<String, serde_json::Value>>,
        Box<dyn std::error::Error + Send + Sync>,
    > {
        if pos != self.pending.len() as i64
            || self.sequence.is_some_and(|id| id != sequence)
            || slice.is_empty()
            || slice.len() as i64 > CHUNK_BYTES
            || pos + slice.len() as i64 > bytes
        {
            return Err("invalid cache fragment boundary".into());
        }
        self.pending.extend_from_slice(slice);
        if self.pending.len() as i64 != bytes {
            self.sequence = Some(sequence);
            return Ok(None);
        }
        self.sequence = None;
        let body = serde_json::from_slice(&self.pending)?;
        self.pending.clear();
        Ok(Some(body))
    }

    pub(super) fn finish(self) -> Option<Vec<crate::event::Event>> {
        self.pending.is_empty().then_some(self.events)
    }
}

#[cfg(test)]
mod tests;
