//! A detached child need not interrupt a foreground turn with a second
//! conversation. Decide ownership while committing the one result receipt.
//! Never infer the owner from the most recent thread in a Session.

use super::{DelegationRecord, DelegationStatus};
use crate::event::{Event, TYPE_TOOL_OUTPUT};
use serde_json::{json, Value};

/// Only native, successful, non-fork returns can join the originating Thread.
/// Explicit attached routes, failures and independent programmatic receipts
/// keep their existing delivery contracts.
pub(super) fn request_id(d: &DelegationRecord, result: &Event) -> Option<String> {
    if d.status != DelegationStatus::Completed
        || d.context_scope == "cognitive_sealed"
        || result.event_type != TYPE_TOOL_OUTPUT
        || result.topic != "chat/tool_output"
        || result.actor != format!("Sub-Agent-{}", d.child_session_id)
        || result.payload.contains_key("thread_id")
        || result.payload.get("delegation_id")?.as_str()? != d.id
        || result.payload.get("tool_name")?.as_str()? != "delegate"
        || result.payload.get("tool_status")?.as_str()? != "success"
        || result.payload.get("subagent_context_id")?.as_str()? != d.child_context_id
        || result.payload.get("subagent_session_id")?.as_str()? != d.child_session_id
    {
        return None;
    }
    Some(format!(
        "delegate_request_{}",
        d.id.strip_prefix("delegation_")?
    ))
}

// All identities are exact point reads. Routing is based on the persisted
// request, never on an argument supplied by the child. The Postgres caller
// takes the same Thread lock as terminal commit. SQLite already owns the write
// transaction. Only piggyback on a live generation doing foreground work.
pub(super) const LIVE_PARENT: &str = r#"
SELECT t.id, t.root_turn_id, a.id, t.generation, t.response_annotations
FROM events e
CROSS JOIN delegations d
CROSS JOIN threads t
CROSS JOIN thread_activations a
CROSS JOIN events root
WHERE e.id = $1 AND d.id = $2
  AND e.topic = 'chat/delegate' AND e.type = 'agent_call'
  AND e.actor = 'Parent-Agent-' || d.parent_session_id
  AND e.session_id = d.parent_session_id AND e.context_id = d.parent_context_id
  AND e.payload ->> 'mode' = 'detached'
  AND e.payload ->> 'delegation_id' = d.id
  AND e.payload ->> 'parent_context_id' = d.parent_context_id
  AND e.payload ->> 'parent_session_id' = d.parent_session_id
  AND e.payload ->> 'child_session_id' = d.child_session_id
  AND e.payload ->> 'child_context_id' = d.child_context_id
  AND t.id = e.thread_id AND t.root_turn_id = e.root_turn_id
  AND t.agent_id = d.agent_id AND t.session_id = e.session_id AND t.context_id = e.context_id
  AND t.initiating_principal_id IS NOT DISTINCT FROM d.initiating_principal_id
  AND t.status = 'open' AND t.control_state = 'active'
  AND t.kind = 'execution' AND t.executor_kind = 'self' AND t.supervisor_kind = 'runtime'
  AND a.id = e.activation_id AND a.generation = t.generation
  AND a.root_turn_id = t.root_turn_id AND a.agent_id = t.agent_id
  AND a.session_id = t.session_id AND a.context_id = t.context_id
  AND a.initiating_principal_id IS NOT DISTINCT FROM t.initiating_principal_id
  AND root.id = t.root_turn_id AND root.type IN ('user_message','session_message')
  AND root.session_id = t.session_id AND root.context_id = t.context_id
  AND EXISTS (SELECT 1 FROM thread_activations live
              WHERE live.root_turn_id = t.root_turn_id AND live.generation = t.generation
                AND live.status IN ('running','queued'))
"#;

pub(super) type Parent = (String, String, String, i64, String);

pub(super) fn bind(event: &mut Event, route: Option<Parent>) {
    let Some((thread, root, origin, generation, annotations)) = route else {
        // This Event is the root of its own delegation-router Thread. A
        // missing root makes an unrelated adopted Delta lineage ambiguous.
        event.payload.insert("root_turn_id".into(), json!(event.id));
        return;
    };
    let p = &mut event.payload;
    p.insert("thread_id".into(), Value::String(thread));
    p.insert("root_turn_id".into(), Value::String(root));
    p.insert("activation_id".into(), json!(origin));
    p.insert("parent_activation_id".into(), Value::String(origin));
    p.insert("thread_generation".into(), json!(generation));
    p.insert("thread_kind".into(), json!("execution"));
    p.insert("delegation_return".into(), json!("active_parent"));
    if annotations != "off" {
        p.insert("response_annotations".into(), Value::String(annotations));
    }
}

// A reply generated before the return arrived cannot finish over the
// unconsumed result. The next Activation claims it along with other outputs.
pub(super) const PENDING_INPUT: &str = r#"
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM thread_signals s WHERE s.thread_id = $1
               AND s.status = 'pending' AND s.kind = 'chat/steering') THEN 'steering'
  WHEN EXISTS (SELECT 1 FROM thread_signals s WHERE s.thread_id = $1
               AND s.status = 'pending' AND s.kind = 'chat/tool_output'
               AND s.thread_generation = $2
               AND (SELECT e.payload ->> 'delegation_return' FROM events e
                    WHERE e.id = s.event_id) = 'active_parent')
    THEN 'delegation'
END"#;

#[cfg(test)]
mod tests;
