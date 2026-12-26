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
// Cache seeds and provider continuation are not Agent-visible history. Bound
// both the source document and the materialized projection at the SQL boundary.
pub(super) fn call_payload(d: Dialect, limit: usize) -> String {
    let projected = if d.sqlite() {
        "json_remove(e.payload,'$.prompt_cache_transport_seed','$.provider_continuation','$.raw_text','$.continuation_tool_calls')"
    } else {
        "(e.payload - 'prompt_cache_transport_seed' - 'provider_continuation' - 'raw_text' - 'continuation_tool_calls')::text"
    };
    format!(
        "CASE WHEN {}<={MAX_HISTORY_BYTES} THEN CASE WHEN {}<={limit} THEN {projected} END END",
        d.bytes("e.payload"),
        d.bytes(projected)
    )
}

// Read only provenance when replay depends on a tool observation's identity.
// Preserve the *shape* predicates used by is_context_observation: nonempty
// tool_calls and the context_tx error prefix. Other topics need their normal
// payload (e.g. steering drafts, Session IO annotations and terminal states).
pub(super) fn event_payload(d: Dialect, origin: bool) -> String {
    let full = format!(
        "CASE WHEN {}<={MAX_EVENT_BYTES} THEN CAST(e.payload AS TEXT) END",
        d.bytes("e.payload")
    );
    if !origin {
        return format!("CASE WHEN e.topic='chat/assistant_call' AND e.type='agent_call' THEN {} ELSE {full} END",
            call_payload(d, MAX_EVENT_BYTES));
    }
    let fields = if d.sqlite() {
        "json_object('context_id',e.payload->'context_id','session_id',e.payload->'session_id',
            'principal_id',e.payload->'principal_id','tool_name',e.payload->'tool_name',
            'tool_calls',json(CASE WHEN json_array_length(e.payload,'$.tool_calls')>0 THEN '[null]' ELSE '[]' END),
            'text',CASE WHEN json_type(e.payload,'$.text')='text' THEN substr(e.payload->>'text',1,32) END)"
    } else {
        "jsonb_build_object('context_id',e.payload->'context_id','session_id',e.payload->'session_id',
            'principal_id',e.payload->'principal_id','tool_name',e.payload->'tool_name',
            'tool_calls',CASE WHEN jsonb_typeof(e.payload->'tool_calls')='array'
                 THEN CASE WHEN jsonb_array_length(e.payload->'tool_calls')>0 THEN '[null]'::jsonb END END,
            'text',CASE WHEN jsonb_typeof(e.payload->'text')='string' THEN left(e.payload->>'text',32) END)::text"
    };
    format!("CASE WHEN e.topic IN ('chat/assistant_call','chat/tool_output') THEN
        CASE WHEN {}<={MAX_HISTORY_BYTES} THEN CASE WHEN {}<={MAX_ANCHOR_BYTES} THEN {fields} END END
        ELSE {full} END", d.bytes("e.payload"), d.bytes(fields))
}

/// Scoped to one native store. Constructed only at bootstrap, never from
/// caller-provided IDs or from a serialized version/snapshot.
#[derive(Clone, Default)]
pub(crate) struct Workspace(Option<Arc<Personal>>);
struct Personal {
    owner: String,
    old_owner: String,
    filter: String,
}
impl Workspace {
    // This is provenance, not a login alias. An old author may only be
    // interpreted after the canonical owner AND the old ID were verified
    // in the very same source Session. Never accept a service as a Human.
    pub(super) fn legacy_author(&self, owner: &str, author: &str) -> bool {
        self.0.as_ref().is_some_and(|p| {
            owner == p.owner && (author == "principal-default" || author == p.old_owner)
        })
    }

    pub(crate) fn new(config: &crate::config::AppConfig) -> Self {
        let Some(ns) = config.personal_workspace_namespace.as_deref() else {
            return Self::default();
        };
        if config.server.identity.mode != crate::config::ServerIdentityMode::TrustedGateway
            || config.server.identity.provider_id != "morphz-host"
        {
            return Self::default();
        }
        // Match application/runtime-principal.ts. Only fixed strings and
        // SHA-256 hex digests enter SQL; no user input or raw namespace.
        let hash = |s: &str| format!("{:x}", Sha256::digest(s.as_bytes()));
        let tag = &hash(ns)[..16];
        let owner = crate::config::personal_workspace_owner_principal_id(ns);
        let service = format!("morphz:service:{tag}");
        let old_owner = format!("mw-{}", hash(&format!("{ns}:local-owner")));
        let old_service = format!("mw-{}", hash(&format!("{ns}:morphz-service")));
        let filter = format!(
            "b.principal_id NOT IN ('{service}','{old_service}')
            AND (b.principal_id<>'{owner}' OR EXISTS (
                SELECT 1 FROM principals p WHERE p.id=b.principal_id
                AND p.provider_id='morphz-host' AND p.assurance='trusted-gateway'))
            AND NOT EXISTS (SELECT 1 FROM session_principal_bindings ob
                WHERE ob.session_id=s.id AND ob.principal_id<>b.principal_id
                AND NOT (b.principal_id='{owner}' AND ob.unbound_at IS NULL
                    AND EXISTS (SELECT 1 FROM principals op WHERE op.id=ob.principal_id AND (
                        (op.id IN ('{service}','{old_service}','{old_owner}')
                          AND op.provider_id='morphz-host' AND op.assurance='trusted-gateway')
                        OR (op.id='principal-default' AND op.provider_id='runtime-default'
                          AND op.assurance='runtime-default')))))"
        );
        Self(Some(Arc::new(Personal {
            owner,
            old_owner,
            filter,
        })))
    }
}

pub(super) fn scope(d: Dialect, workspace: &Workspace) -> String {
    // A rewind owns its independent copy, not a live reference to its
    // ancestors. Only its original mount can create descendant versions.
    let kind = if d.sqlite() {
        "m.mount_kind"
    } else {
        "s.mount_kind"
    };
    let allowed = format!(
        "((c.seed_context_id IS NULL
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
    let filter = workspace.0.as_ref().map(|p|p.filter.as_str()).unwrap_or(
        "NOT EXISTS(SELECT 1 FROM session_principal_bindings ob WHERE ob.session_id=s.id AND ob.principal_id<>b.principal_id)");
    format!("FROM sessions s JOIN cognitive_contexts c ON s.context_id=c.id AND s.agent_id=c.agent_id
        JOIN agents a ON c.agent_id=a.id
        JOIN session_principal_bindings b ON s.id=b.session_id AND b.unbound_at IS NULL
        WHERE s.status='active' AND c.status='active' AND a.status='active' AND s.parent_session_id IS NULL
        AND s.context_sharing='shared' AND {mount}
        AND {filter}")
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
