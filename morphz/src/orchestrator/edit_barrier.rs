//! One optional dependency inside a single native tool response. This is
//! scheduling metadata, never an argument for a physical exec or a Yao leaf.
use crate::event::{Event, TYPE_TOOL_OUTPUT};
use crate::llm::{ToolCallRepr, ToolDefinition};
use serde_json::{json, Value};

pub(crate) fn is_edit(name: &str) -> bool {
    matches!(name, "edit" | "write")
}

pub(super) fn project(tools: &mut [ToolDefinition]) {
    if !tools.iter().any(|t| is_edit(&t.name)) {
        return;
    }
    if let Some(properties) = tools
        .iter_mut()
        .find(|t| t.name == "exec")
        .and_then(|t| t.parameters.get_mut("properties")?.as_object_mut())
    {
        properties.insert("after_edits".into(), json!({
            "type": "boolean",
            "description": "Set true to run a check only after all edit/write calls in this response succeed. Requires at least one and no dry_run. Otherwise calls run independently."
        }));
    }
}

pub(super) fn is_preview(call: &ToolCallRepr) -> bool {
    call.func_name == "edit"
        && serde_json::from_str::<Value>(&call.arguments)
            .ok()
            .and_then(|v| v.get("dry_run")?.as_bool())
            == Some(true)
}

/// Called on the *dispatch copy* after persisting the original arguments
/// and provider continuation. A malformed value must never launch a command.
pub(super) fn take_flag(call: &mut ToolCallRepr) -> Result<bool, &'static str> {
    if call.func_name != "exec" {
        return Ok(false);
    }
    let Ok(Value::Object(mut args)) = serde_json::from_str(&call.arguments) else {
        // Leave malformed calls for the native argument rejection path.
        return Ok(false);
    };
    let Some(flag) = args.remove("after_edits") else {
        return Ok(false);
    };
    let Some(wait) = flag.as_bool() else {
        return Err("exec.after_edits must be a boolean");
    };
    call.arguments = Value::Object(args).to_string();
    Ok(wait)
}

pub(crate) fn declared(arguments: &str) -> bool {
    serde_json::from_str::<Value>(arguments)
        .ok()
        .and_then(|v| v.get("after_edits")?.as_bool())
        == Some(true)
}

/// Match the exact expected members including unavailable calls. Never
/// interpret a missing, skipped, stale, or merely non-error result as success.
pub(super) fn ready(
    edits: &[(String, String)],
    outputs: &[(Event, bool)],
    group: Option<&str>,
    attempt: &str,
) -> Result<(), &'static str> {
    if edits.is_empty() {
        return Err("exec.after_edits requires an edit or write in the same response");
    }
    let Some(group) = group else {
        return Err("Missing action group for exec.after_edits");
    };
    for (id, name) in edits {
        let completed = outputs.iter().any(|(out, _)| {
            let field = |k| out.payload.get(k).and_then(Value::as_str);
            out.event_type == TYPE_TOOL_OUTPUT
                && field("tool_call_id") == Some(id.as_str())
                && field("tool_name") == Some(name.as_str())
                && field("action_group_id") == Some(group)
                && field("attempt_id") == Some(attempt)
                && field("tool_status") == Some("success")
                && out.payload.get("executed") != Some(&Value::Bool(false))
        });
        if !completed {
            return Err("An edit or write did not succeed. Inspect its receipt before checking. Successful edits still apply.");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_needs_success_for_each_writer_in_its_own_batch() {
        let writes = vec![("a".into(), "edit".into()), ("b".into(), "write".into())];
        let output = |id: &str, name: &str| {
            let payload = json!({
                "tool_call_id": id, "tool_name": name, "action_group_id": "batch",
                "attempt_id": "attempt", "tool_status": "success"
            });
            Event::new(
                format!("output_attempt_{id}"),
                "System-Executor".into(),
                TYPE_TOOL_OUTPUT.into(),
                "chat/tool_output".into(),
                payload.as_object().unwrap().clone(),
            )
        };
        let outputs = [(output("b", "write"), true), (output("a", "edit"), true)];
        let ok = |out: &[(Event, bool)]| ready(&writes, out, Some("batch"), "attempt").is_ok();
        assert!(ok(&outputs));
        assert!(!ok(&outputs[..1]));
        assert!(ready(&writes, &outputs, None, "attempt").is_err());
        for (key, value) in [
            ("tool_call_id", json!("b")),
            ("tool_name", json!("write")),
            ("action_group_id", json!("other")),
            ("attempt_id", json!("other")),
            ("tool_status", json!("running")),
            ("tool_status", json!("unknown")),
            ("executed", json!(false)),
        ] {
            let mut bad = outputs.clone();
            bad[1].0.payload.insert(key.into(), value);
            assert!(!ok(&bad), "{key}");
        }
    }
}
