use super::*;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Dialect {
    Sqlite,
    Postgres,
}

impl Dialect {
    pub(super) fn sqlite(self) -> bool {
        self == Self::Sqlite
    }

    pub(super) fn seq(self) -> &'static str {
        if self.sqlite() {
            "rowid"
        } else {
            "sequence"
        }
    }

    pub(super) fn bytes(self, column: &str) -> String {
        if self.sqlite() {
            format!("length(CAST({column} AS BLOB))")
        } else {
            format!("octet_length({column}::text)")
        }
    }
}
pub(super) fn scope(d: Dialect) -> String {
    // A rewind owns its independent copy, not a live reference to its
    // ancestors. Only its original mount can create descendant versions.
    let kind = if d.sqlite() {
        "m.mount_kind"
    } else {
        "s.mount_kind"
    };
    let allowed = format!(
        "((a.root_context_id=c.id AND c.seed_context_id IS NULL
        AND {kind} IN ('new_blank_context','existing_context')) OR
        ({kind}='new_context_from_mind' AND c.seed_projection='cognitive_rewind_v1'
        AND c.seed_context_id IS NOT NULL AND c.seed_context_id<>c.id
        AND substr(c.id,1,11)='rewind_ctx_' AND length(c.id)=75
        AND s.id='rewind_session_'||substr(c.id,12)))"
    );
    let mount = if d.sqlite() {
        format!(
            "EXISTS (SELECT 1 FROM session_mounts m WHERE m.session_id=s.id AND m.context_id=c.id
        AND m.generation=1 AND m.unmounted_at IS NULL AND m.attention_state='active'
        AND {allowed})"
        )
    } else {
        format!("s.attention_state='active' AND {allowed}")
    };
    format!("FROM sessions s JOIN cognitive_contexts c ON s.context_id=c.id AND s.agent_id=c.agent_id
        JOIN agents a ON c.agent_id=a.id
        JOIN session_principal_bindings b ON s.id=b.session_id AND b.unbound_at IS NULL
        WHERE s.status='active' AND c.status='active' AND a.status='active' AND s.parent_session_id IS NULL
        AND s.context_sharing='shared' AND {mount}
        AND NOT EXISTS(SELECT 1 FROM session_principal_bindings ob WHERE ob.session_id=s.id AND ob.principal_id<>b.principal_id)")
}

// Non-unique, non-throwing lookup for the independent recorder. The reader
// proves contiguous, unambiguous membership, including the last page key.
pub(super) fn safe_revision(d: Dialect) -> &'static str {
    if d.sqlite() {
        "CASE WHEN json_valid(payload) THEN CASE WHEN json_type(payload,'$.after_version')='integer' AND typeof(json_extract(payload,'$.after_version'))='integer' THEN json_extract(payload,'$.after_version') END END"
    } else {
        "CASE WHEN jsonb_typeof(payload->'after_version')='number' AND length(payload->>'after_version') BETWEEN 1 AND 18 AND (payload->>'after_version') ~ '^[1-9][0-9]*$' THEN (payload->>'after_version')::bigint END"
    }
}

pub(super) fn independent_page(d: Dialect) -> String {
    let rev = safe_revision(d);
    format!(
        "SELECT ({rev}), {}, CASE WHEN {}<={MAX_KEY} THEN id END FROM events WHERE context_id=$1
        AND topic='{MIND_TOPIC}' AND ({rev})>$2 AND ({rev})<=$3 ORDER BY ({rev}) LIMIT 17",
        d.seq(),
        d.bytes("id")
    )
}
