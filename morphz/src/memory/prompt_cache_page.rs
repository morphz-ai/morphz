//! A directory of call references, an exact Seed, and a complete continuation.
//! Historical Seed bodies are never part of a directory or continuation page.
// Transport framing only. A full batch advances the indexed cursor, never
// invalidates a chain. The byte budget is shared by all batches of a read.
const FETCH_ROWS: usize = 256;
const CHUNK_BYTES: i64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub enum PromptCacheWindow<'a> {
    /// Cold posture recovery only. Never return a retired message body, even
    /// if its caller has access to the original transcript.
    LatestUserRoute,
    /// Only the last decision of the identified user root. Detached child
    /// receipts use other threads even when they share the parent's Session.
    UserPosture {
        context_id: &'a str,
        thread_id: &'a str,
        after: u64,
    },
    CallPointers {
        root_turn_id: &'a str,
        version: u8,
    },
    /// Exact contract branch, including after restart or a pointerless
    /// completion. This is a hint, never permission to replay the transcript.
    BranchSeed {
        contract: &'a str,
    },
    /// A peer completed an old view after a compatible seed was published.
    /// Only seek between its captured frontier and its completion.
    ConcurrentSeed {
        after: u64,
        context_version: u64,
        contract: &'a str,
    },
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
        (PromptCacheWindow::LatestUserRoute, false) => "json_object(
            'context_id',context_id,'principal_id',payload->'principal_id',
            'lane_id',payload->'$.session_io.request.lane.id')",
        (PromptCacheWindow::LatestUserRoute, true) => "jsonb_build_object(
            'context_id',context_id,'principal_id',payload->'principal_id',
            'lane_id',payload#>'{session_io,request,lane,id}')::text",
        (PromptCacheWindow::UserPosture { .. }, false) => "json_object(
            'session_id',payload->'session_id','context_id',payload->'context_id',
            'root_turn_id',payload->'root_turn_id','thread_id',payload->'thread_id',
            'principal_id',payload->'principal_id',
            'posture',payload->'posture','reason',payload->'reason')",
        (PromptCacheWindow::UserPosture { .. }, true) => "jsonb_build_object(
            'session_id',payload->'session_id','context_id',payload->'context_id',
            'root_turn_id',payload->'root_turn_id','thread_id',payload->'thread_id',
            'principal_id',payload->'principal_id',
            'posture',payload->'posture','reason',payload->'reason')::text",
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
        (PromptCacheWindow::CallPointers { .. } | PromptCacheWindow::BranchSeed { .. } | PromptCacheWindow::ConcurrentSeed { .. }, false) => "json_object(
            'root_turn_id',root_turn_id,
            'view_through',payload->'$.context_view_manifest.event_sequence_upper_bound',
            'view_version',payload->'context_snapshot_version',
            'seed_version',json_extract(payload,'$.prompt_cache_transport_seed.version'),
            'step_version',json_extract(payload,'$.prompt_cache_lineage_step.version'),
            'seed_event_id',json_extract(payload,'$.prompt_cache_lineage_step.seed_event_id'),
            'seed_event_sequence',json_extract(payload,'$.prompt_cache_lineage_step.seed_event_sequence'))",
        (PromptCacheWindow::CallPointers { .. } | PromptCacheWindow::BranchSeed { .. } | PromptCacheWindow::ConcurrentSeed { .. }, true) => "jsonb_build_object(
            'root_turn_id',root_turn_id,
            'view_through',payload#>'{context_view_manifest,event_sequence_upper_bound}',
            'view_version',payload->'context_snapshot_version',
            'seed_version',payload#>'{prompt_cache_transport_seed,version}',
            'step_version',payload#>'{prompt_cache_lineage_step,version}',
            'seed_event_id',payload#>'{prompt_cache_lineage_step,seed_event_id}',
            'seed_event_sequence',payload#>'{prompt_cache_lineage_step,seed_event_sequence}')::text",
        (PromptCacheWindow::Seed(_), false) => "json_object(
            'view_through',payload->'$.context_view_manifest.event_sequence_upper_bound',
            'session_id',json_extract(payload,'$.session_id'),'root_turn_id',root_turn_id,
            'prompt_cache_transport_seed',json_extract(payload,'$.prompt_cache_transport_seed'))",
        (PromptCacheWindow::Seed(_), true) => "jsonb_build_object(
            'view_through',payload#>'{context_view_manifest,event_sequence_upper_bound}',
            'session_id',payload->'session_id','root_turn_id',root_turn_id,
            'prompt_cache_transport_seed',payload->'prompt_cache_transport_seed')::text",
        // Text for tool outputs comes from the current authorized Observation.
        // Only context_tx needs the original receipt to fence a committed write.
        (PromptCacheWindow::Lineage { .. }, false) => "CASE WHEN topic='runtime/thread_waiting' THEN json_object(
            'root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id',
            'prompt_cache_lineage_step',payload->'prompt_cache_lineage_step')
            WHEN type='agent_call' THEN json_object(
            'view_through',payload->'$.context_view_manifest.event_sequence_upper_bound',
            'root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','text',payload->'text',
            'terminal_outcome',payload->'terminal_outcome',
            'tool_calls',json(coalesce(payload->'continuation_tool_calls',payload->'transcript_tool_calls',payload->'tool_calls','[]')),
            'prompt_cache_lineage_step',payload->'prompt_cache_lineage_step')
            ELSE json_object('root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id','tool_call_id',payload->'tool_call_id',
            'tool_name',payload->'tool_name','text',CASE WHEN payload->>'tool_name'='context_tx' THEN payload->>'text' END,
            'io_message',json_object('format',json_object('id',payload->'$.io_message.format.id')),
            'has_attachments',json_array_length(payload,'$.model_attachments')) END",
        (PromptCacheWindow::Lineage { .. }, true) => "(CASE WHEN topic='runtime/thread_waiting' THEN jsonb_build_object(
            'root_turn_id',root_turn_id,'attempt_id',payload->'attempt_id',
            'prompt_cache_lineage_step',payload->'prompt_cache_lineage_step')
            WHEN type='agent_call' THEN jsonb_build_object(
            'view_through',payload#>'{context_view_manifest,event_sequence_upper_bound}',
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

// Scope the transcript in SQL, before paging or projecting the payload.
const RELEVANT: &str = "((type = 'agent_call' AND topic = 'chat/assistant_call') \
    OR (type='agent_call' AND topic='runtime/thread_waiting' AND actor='Runtime' \
        AND root_turn_id IS NOT NULL AND payload->'prompt_cache_lineage_step' IS NOT NULL) \
    OR (type = 'tool_output' AND topic <> 'chat/context_inspect'))";

// PostgreSQL cannot use xmax or the wall clock as visibility. `append_xid`
// is the durable transaction identity (xmin can be frozen on old rows).
const PG_VISIBLE: &str = "pg_visible_in_snapshot(append_xid, CAST(";

// The common path reads at most two pointers. A contract miss, an
// unanchored call or a proved late completion can trigger another seek.
// A busy sibling cannot evict the latter. Never read a prior Seed body here.
pub(super) fn sqlite_query(read: PromptCacheRead<'_>) -> sqlx::QueryBuilder<'static, sqlx::Sqlite> {
    let mut q = sqlx::QueryBuilder::new("WITH RECURSIVE ");
    let through = i64::try_from(read.through).unwrap_or(i64::MAX);
    let body = projection(read.window, false);
    match read.window {
        PromptCacheWindow::LatestUserRoute => {
            q.push("candidates AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_session_topic WHERE session_id=")
                .push_bind(read.session_id.to_owned())
                .push(" AND topic='chat/user_message' AND rowid<=")
                .push_bind(through)
                .push(" ORDER BY rowid DESC LIMIT 1");
        }
        PromptCacheWindow::UserPosture {
            context_id,
            thread_id,
            after,
        } => {
            q.push("candidates AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_context_thread_type_topic WHERE context_id=")
                .push_bind(context_id.to_owned())
                .push(" AND thread_id=").push_bind(thread_id.to_owned())
                .push(" AND type='runtime_control' AND topic='runtime/turn_posture' AND rowid>")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX))
                .push(" AND rowid<=").push_bind(through)
                .push(" AND session_id=").push_bind(read.session_id.to_owned())
                .push(" ORDER BY rowid DESC LIMIT 1");
        }
        PromptCacheWindow::BranchSeed { contract } => {
            q.push("candidates AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_session_cache_seed WHERE session_id=")
                .push_bind(read.session_id.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND rowid<=")
                .push_bind(through)
                .push(" AND json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest') IS NOT NULL AND json_extract(payload,'$.prompt_cache_transport_seed.session_contract_digest')=")
                .push_bind(contract.to_owned()).push(" ORDER BY rowid DESC LIMIT 1");
        }
        PromptCacheWindow::ConcurrentSeed {
            after,
            context_version,
            contract,
        } => {
            q.push("candidates AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_session_topic WHERE session_id=")
                .push_bind(read.session_id.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND rowid>")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX))
                .push(" AND rowid<=").push_bind(through)
                .push(" AND payload->>'$.prompt_cache_transport_seed.context_version'=")
                .push_bind(i64::try_from(context_version).unwrap_or(i64::MAX))
                .push(" AND payload->>'$.prompt_cache_transport_seed.session_contract_digest'=")
                .push_bind(contract.to_owned()).push(" ORDER BY rowid DESC LIMIT 1");
        }
        PromptCacheWindow::CallPointers {
            root_turn_id,
            version,
        } => {
            q.push("latest AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_session_topic WHERE session_id=")
                .push_bind(read.session_id.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND rowid<=")
                .push_bind(through)
                .push(" ORDER BY rowid DESC LIMIT 1), prior AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY idx_events_session_root WHERE session_id=")
                .push_bind(read.session_id.to_owned())
                .push(" AND root_turn_id=").push_bind(root_turn_id.to_owned())
                .push(" AND rowid<(SELECT sequence FROM latest) AND topic='chat/assistant_call' AND type='agent_call' AND (payload->>'$.prompt_cache_transport_seed.version'=")
                .push_bind(i32::from(version))
                .push(" OR payload->>'$.prompt_cache_lineage_step.version'=").push_bind(i32::from(version))
                .push(") ORDER BY rowid DESC LIMIT 1), candidates AS MATERIALIZED (SELECT * FROM latest UNION ALL SELECT * FROM prior");
        }
        window => {
            q.push("candidates AS MATERIALIZED (SELECT rowid AS sequence, CAST(")
                .push(body)
                .push(" AS BLOB) AS body FROM events INDEXED BY ");
            match window {
                PromptCacheWindow::Seed(id) => {
                    q.push("sqlite_autoindex_events_1 WHERE id=")
                        .push_bind(id.to_owned())
                        .push(" AND session_id=")
                        .push_bind(read.session_id.to_owned())
                        .push(" AND type='agent_call' AND topic='chat/assistant_call'");
                }
                PromptCacheWindow::Lineage { from, root_turn_id } => {
                    q.push(if root_turn_id.is_some() {
                        "idx_events_session_root"
                    } else {
                        "idx_events_session_sequence"
                    })
                    .push(" WHERE session_id=")
                    .push_bind(read.session_id.to_owned());
                    if let Some(root) = root_turn_id {
                        q.push(" AND root_turn_id=").push_bind(root.to_owned());
                    }
                    q.push(" AND rowid>=")
                        .push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                        .push(" AND ")
                        .push(RELEVANT);
                }
                PromptCacheWindow::MindEvidence {
                    from,
                    context_id,
                    principal_id,
                } => {
                    q.push("idx_events_context_sequence WHERE context_id=").push_bind(context_id.to_owned())
                        .push(" AND rowid>=").push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                        .push(" AND ((type='context_transaction' AND topic='chat/context_tx_committed' AND actor='Agent-Context')
                        OR (type='agent_call' AND topic='chat/assistant_call' AND json_array_length(payload,'$.tool_calls')=1
                            AND payload->>'$.tool_calls[0].function.name'='context_tx')
                        OR (type='tool_output' AND topic='chat/tool_output' AND payload->>'tool_name'='context_tx'
                            AND payload->>'tool_status'='success')) AND payload->>'principal_id'=")
                        .push_bind(principal_id.to_owned());
                }
                PromptCacheWindow::LatestUserRoute
                | PromptCacheWindow::UserPosture { .. }
                | PromptCacheWindow::CallPointers { .. }
                | PromptCacheWindow::BranchSeed { .. }
                | PromptCacheWindow::ConcurrentSeed { .. } => unreachable!(),
            }
            q.push(" AND rowid<=")
                .push_bind(through)
                .push(" ORDER BY rowid LIMIT ")
                .push_bind(read.fetch_rows());
        }
    }
    finish(q, read, "c.body", "events AS e ON e.rowid=c.sequence ")
}

fn visible(q: &mut sqlx::QueryBuilder<'static, sqlx::Postgres>, snapshot: Option<&str>) {
    if let Some(snapshot) = snapshot {
        q.push(" AND ")
            .push(PG_VISIBLE)
            .push_bind(snapshot.to_owned())
            .push(" AS pg_snapshot))");
    }
}

pub(super) fn postgres_query(
    read: PromptCacheRead<'_>,
) -> sqlx::QueryBuilder<'static, sqlx::Postgres> {
    let mut q = sqlx::QueryBuilder::new("WITH RECURSIVE ");
    let through = i64::try_from(read.through).unwrap_or(i64::MAX);
    let body = projection(read.window, true);
    let session = read.session_id;
    match read.window {
        PromptCacheWindow::LatestUserRoute => {
            q.push("candidates AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM events WHERE session_id=")
                .push_bind(session.to_owned())
                .push(" AND topic='chat/user_message' AND sequence<=")
                .push_bind(through);
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY session_id,topic,sequence DESC LIMIT 1");
        }
        PromptCacheWindow::UserPosture {
            context_id,
            thread_id,
            after,
        } => {
            q.push("candidates AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM events WHERE context_id=")
                .push_bind(context_id.to_owned())
                .push(" AND thread_id=")
                .push_bind(thread_id.to_owned())
                .push(" AND type='runtime_control' AND topic='runtime/turn_posture' AND sequence>")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX))
                .push(" AND sequence<=")
                .push_bind(through)
                .push(" AND session_id=")
                .push_bind(read.session_id.to_owned());
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY sequence DESC LIMIT 1");
        }
        PromptCacheWindow::BranchSeed { contract } => {
            q.push("candidates AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM events WHERE session_id=")
                .push_bind(session.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND sequence<=")
                .push_bind(through)
                .push(" AND payload#>>'{prompt_cache_transport_seed,session_contract_digest}' IS NOT NULL AND payload#>>'{prompt_cache_transport_seed,session_contract_digest}'=")
                .push_bind(contract.to_owned());
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY sequence DESC LIMIT 1");
        }
        PromptCacheWindow::ConcurrentSeed {
            after,
            context_version,
            contract,
        } => {
            q.push("candidates AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM events WHERE session_id=")
                .push_bind(session.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND sequence>")
                .push_bind(i64::try_from(after).unwrap_or(i64::MAX))
                .push(" AND sequence<=")
                .push_bind(through)
                .push(" AND payload#>>'{prompt_cache_transport_seed,context_version}'=")
                .push_bind(context_version.to_string())
                .push(" AND payload#>>'{prompt_cache_transport_seed,session_contract_digest}'=")
                .push_bind(contract.to_owned());
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY session_id,topic,sequence DESC LIMIT 1");
        }
        PromptCacheWindow::CallPointers {
            root_turn_id,
            version,
        } => {
            q.push("latest AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM events WHERE session_id=")
                .push_bind(session.to_owned())
                .push(" AND topic='chat/assistant_call' AND type='agent_call' AND sequence<=")
                .push_bind(through);
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY session_id,topic,sequence DESC LIMIT 1), prior AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body).push(",'UTF8') AS body FROM events WHERE session_id=").push_bind(session.to_owned())
                .push(" AND root_turn_id=").push_bind(root_turn_id.to_owned())
                .push(" AND sequence<(SELECT sequence FROM latest) AND type='agent_call' AND topic='chat/assistant_call'
                    AND (payload#>>'{prompt_cache_transport_seed,version}'=").push_bind(version.to_string())
                .push(" OR payload#>>'{prompt_cache_lineage_step,version}'=").push_bind(version.to_string()).push(")");
            visible(&mut q, read.visibility_snapshot);
            q.push(" ORDER BY session_id,root_turn_id,sequence DESC LIMIT 1), candidates AS MATERIALIZED (SELECT * FROM latest UNION ALL SELECT * FROM prior");
        }
        window => {
            q.push("candidates AS MATERIALIZED (SELECT sequence,convert_to(")
                .push(body)
                .push(",'UTF8') AS body FROM ");
            if matches!(window, PromptCacheWindow::MindEvidence { .. }) {
                // Seek the closed Context interval first. Otherwise Postgres
                // may plan a scan of every Event for the sparse JSON filter.
                q.push("(SELECT sequence,context_id,session_id,root_turn_id,thread_id,type,topic,actor,payload,append_xid FROM events WHERE ");
            } else {
                q.push("events WHERE ");
            }

            let order = match window {
                PromptCacheWindow::Seed(id) => {
                    q.push("id=")
                        .push_bind(id.to_owned())
                        .push(" AND session_id=")
                        .push_bind(session.to_owned())
                        .push(
                            " AND type='agent_call' AND topic='chat/assistant_call' AND sequence<=",
                        )
                        .push_bind(through);
                    ""
                }
                PromptCacheWindow::Lineage { from, root_turn_id } => {
                    let from = i64::try_from(from).unwrap_or(i64::MAX);
                    if let Some(root) = root_turn_id {
                        q.push("session_id=")
                            .push_bind(session.to_owned())
                            .push(" AND root_turn_id=")
                            .push_bind(root.to_owned())
                            .push(" AND sequence>=")
                            .push_bind(from)
                            .push(" AND sequence<=")
                            .push_bind(through);
                    } else {
                        q.push("(session_id,sequence)>=(")
                            .push_bind(session.to_owned())
                            .push(",")
                            .push_bind(from)
                            .push(") AND (session_id,sequence)<=(")
                            .push_bind(session.to_owned())
                            .push(",")
                            .push_bind(through)
                            .push(")");
                    }
                    q.push(" AND ").push(RELEVANT);
                    if root_turn_id.is_some() {
                        " ORDER BY session_id,root_turn_id,sequence"
                    } else {
                        " ORDER BY session_id,sequence"
                    }
                }
                PromptCacheWindow::MindEvidence {
                    from,
                    context_id,
                    principal_id,
                } => {
                    q.push("(context_id,sequence)>=(").push_bind(context_id.to_owned()).push(",").push_bind(i64::try_from(from).unwrap_or(i64::MAX))
                        .push(") AND (context_id,sequence)<=(").push_bind(context_id.to_owned()).push(",").push_bind(through)
                        .push(") ORDER BY context_id,sequence OFFSET 0) AS scoped WHERE ((type='context_transaction' AND topic='chat/context_tx_committed' AND actor='Agent-Context')
                        OR (type='agent_call' AND topic='chat/assistant_call' AND CASE WHEN jsonb_typeof(payload->'tool_calls')='array' THEN jsonb_array_length(payload->'tool_calls')=1 ELSE false END
                            AND payload#>>'{tool_calls,0,function,name}'='context_tx')
                        OR (type='tool_output' AND topic='chat/tool_output' AND payload->>'tool_name'='context_tx'
                            AND payload->>'tool_status'='success')) AND payload->>'principal_id'=")
                        .push_bind(principal_id.to_owned());
                    " ORDER BY context_id,sequence"
                }
                PromptCacheWindow::LatestUserRoute
                | PromptCacheWindow::UserPosture { .. }
                | PromptCacheWindow::CallPointers { .. }
                | PromptCacheWindow::BranchSeed { .. }
                | PromptCacheWindow::ConcurrentSeed { .. } => unreachable!(),
            };
            visible(&mut q, read.visibility_snapshot);
            q.push(order).push(" LIMIT ").push_bind(read.fetch_rows());
        }
    }
    finish(q, read, "c.body", "LATERAL (SELECT id,timestamp,actor,type,topic FROM events WHERE sequence=c.sequence LIMIT 1) e ON TRUE ")
}

impl PromptCacheRead<'_> {
    fn fetch_rows(self) -> i64 {
        // Each projection is a nonempty JSON object. A read that exactly
        // exhausts its budget must still check whether another record exists.
        self.max_bytes.clamp(1, FETCH_ROWS) as i64
    }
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
    q.push("), sized AS MATERIALIZED (SELECT sequence, CAST(length(body) AS BIGINT) AS bytes FROM candidates), \
        bounds AS MATERIALIZED (SELECT CASE WHEN COALESCE(SUM(bytes),0)<=")
        .push_bind(i64::try_from(read.max_bytes).unwrap_or(i64::MAX));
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
    batch_bytes: usize,
    batch_start: usize,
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
        self.batch_bytes = self
            .batch_bytes
            .checked_add(slice.len())
            .ok_or("cache read size overflow")?;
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

    // Advance only past a fully decoded, ordered batch. The original upper
    // frontier and (for Postgres) transaction snapshot never change.
    pub(super) fn advance(&mut self, read: &mut PromptCacheRead<'_>) -> Result<bool, &'static str> {
        if !self.pending.is_empty() {
            return Err("incomplete cache record");
        }
        let full = self.events.len() - self.batch_start == read.fetch_rows() as usize;
        self.batch_start = self.events.len();
        read.max_bytes = read
            .max_bytes
            .checked_sub(std::mem::take(&mut self.batch_bytes))
            .ok_or("cache projection exceeded budget")?;
        if !full {
            return Ok(false);
        }
        let from = match &mut read.window {
            PromptCacheWindow::Lineage { from, .. }
            | PromptCacheWindow::MindEvidence { from, .. } => from,
            _ => return Ok(false),
        };
        let last = self
            .events
            .last()
            .and_then(|e| e.sequence)
            .ok_or("missing cache cursor")?;
        if last < *from || last > read.through {
            return Err("invalid cache cursor");
        }
        if last == read.through {
            return Ok(false);
        }
        *from = last + 1;
        Ok(true)
    }

    pub(super) fn finish(self) -> Option<Vec<crate::event::Event>> {
        self.pending.is_empty().then_some(self.events)
    }
}

#[cfg(test)]
mod tests;
