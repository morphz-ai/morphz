//! Model-only projections of completed commands. Raw receipts, boundaries
//! and log archives are always available through their original handles.
use super::{ContextObservation, Event};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Budget stdout/stderr, not the enclosing JSON (in particular exit status,
/// permissions and archive path). The enclosing Context limit still applies.
pub(super) fn requested_preview(event: &Event, raw: &str) -> Option<String> {
    let tokens = event.payload.get("exec_preview_tokens")?.as_u64()?;
    if tokens == 0
        || event.event_type != crate::event::TYPE_TOOL_OUTPUT
        || event.actor != "System-Executor"
        || event.topic != "chat/tool_output"
        || event.payload.get("tool_name")? != "exec"
        || event.payload.get("tool_status")? != "success"
    {
        return None;
    }
    let mut receipt: Value = serde_json::from_str(raw).ok()?;
    if receipt.get("kind")? != "exec_result"
        || receipt.get("execution")? != "completed"
        || receipt.get("artifact_path")?.as_str()?.is_empty()
        || serde_json::to_string(&receipt).ok()? != raw
    {
        return None;
    }
    let text = receipt.get("output")?.as_str()?;
    let units = tokens.saturating_mul(4);
    if super::text_weight_units(text) <= units {
        return None;
    }
    // Same character weights as the Context estimator. Never cut UTF-8.
    fn take(iter: impl Iterator<Item = char>, mut left: u64) -> usize {
        iter.map_while(|c| {
            left = left.checked_sub(if c.is_ascii() { 1 } else { 4 })?;
            Some(c.len_utf8())
        })
        .sum()
    }
    let marker = "\n…[output preview, read artifact_path for full log]…\n";
    let marker = if super::text_weight_units(marker) < units / 2 {
        marker
    } else {
        "…"
    };
    let allowance = units - super::text_weight_units(marker);
    let head = take(text.chars(), allowance / 2);
    let tail = take(text.chars().rev(), allowance - allowance / 2);
    let short = format!("{}{marker}{}", &text[..head], &text[text.len() - tail..]);
    // The outer preview flag and the ellipsis distinguish missing text.
    receipt["output"] = Value::String(short);
    Some(receipt.to_string())
}

pub(super) fn completed_exec(row: &ContextObservation) -> Option<String> {
    if row.kind != crate::event::TYPE_TOOL_OUTPUT
        || row.topic != "chat/tool_output"
        || row.actor != "System-Executor"
        || row.tool_name.as_deref() != Some("exec")
        || row.tool_status.as_deref() != Some("success")
        || row.truncated
        || row.representation != "full"
        || row.visible_chars != row.total_chars
        || row.preview.len() > crate::tool::resource_read::PAGE_BUDGET * 2
    {
        return None;
    }
    reduced(&row.preview, row.output_empty?)
}

fn reduced(raw: &str, outer_empty: bool) -> Option<String> {
    let mut value: Value = serde_json::from_str(raw).ok()?;
    if serde_json::to_string(&value).ok()? != raw {
        return None;
    }
    let receipt = value.as_object_mut()?;
    if receipt.len() != 9
        || receipt.get("kind")? != "exec_result"
        || receipt.get("execution")? != "completed"
    {
        return None;
    }
    let failed = match (
        receipt.get("process_status")?.as_str()?,
        receipt.get("exit_code")?.as_i64()?,
    ) {
        ("succeeded", 0) if receipt.get("boundary_remediation")?.is_null() => false,
        ("failed", n) if n != 0 && receipt.get("boundary_remediation")?.is_string() => true,
        _ => return None,
    };
    let text = receipt.get("output")?.as_str()?;
    if text.starts_with("[Context preview was truncated")
        || outer_empty != text.is_empty()
        || receipt.get("output_empty")?.as_bool()? != outer_empty
        || receipt.get("artifact_path")?.as_str()?.is_empty()
    {
        return None;
    }
    let parts = if failed {
        Some(fold_output(text)?)
    } else {
        None
    };
    let boundary = receipt.get_mut("effective_boundary")?.as_object_mut()?;
    if boundary.len() != 5
        || !boundary.get("secret_env")?.as_array()?.is_empty()
        || !boundary.get("network_enabled")?.is_boolean()
        || !boundary.get("permission_request_available")?.is_boolean()
        || !boundary.get("sandbox_backend")?.is_string()
        || !(boundary.get("sandbox_status")? == "enforced"
            || (failed && boundary.get("sandbox_status")? == "disabled"))
    {
        return None;
    }
    // The Observation already renders this same output-empty flag.
    boundary.remove("secret_env");
    if let Some(parts) = parts {
        // Exit failures can also be boundary failures. Keep the actual
        // boundary and remediation even when a log looks like test output.
        receipt.remove("output");
        receipt.insert("output_parts".into(), parts);
    } else {
        receipt.remove("boundary_remediation");
    }
    receipt.remove("output_empty");
    let encoded = serde_json::to_string(&value).ok()?;
    (encoded.len() < raw.len()).then_some(encoded)
}

/// Split at the boundary between unique lines and repeated lines. Intern
/// only whole, byte-identical runs. Distinct test names, parameters, stack
/// frames and summaries retain their original positions. Literal log text
/// is always a string and cannot synthesize a reference.
fn fold_output(text: &str) -> Option<Value> {
    let mut repeated = HashMap::new();
    for line in text.split_inclusive('\n') {
        repeated
            .entry(line)
            .and_modify(|seen| *seen = true)
            .or_insert(false);
    }
    let mut seen = HashMap::new();
    let mut parts = Vec::new();
    let mut offset = 0;
    let mut lines = text.split_inclusive('\n').peekable();
    while let Some(line) = lines.next() {
        let start = offset;
        let shared = repeated[line];
        offset += line.len();
        while let Some(next) = lines.next_if(|s| repeated[*s] == shared) {
            offset += next.len();
        }
        let run = &text[start..offset];
        if shared {
            let index = *seen.entry(run).or_insert(parts.len());
            if index < parts.len() {
                parts.push(json!({"repeat_part_1based":index+1}));
                continue;
            }
        }
        parts.push(Value::String(run.to_owned()));
    }
    parts
        .iter()
        .any(Value::is_object)
        .then_some(Value::Array(parts))
}

#[test]
fn only_successful_untruncated_foreground_logs_drop_empty_metadata() {
    let source = serde_json::json!({
        "kind":"exec_result","execution":"completed","process_status":"succeeded","exit_code":0,
        "output":"line 1\nline 2\n","output_empty":false,"boundary_remediation":null,
        "artifact_path":format!("/archive/job_{}.log","f".repeat(64)),
        "effective_boundary":{"sandbox_status":"enforced","sandbox_backend":"seatbelt",
            "permission_request_available":false,"network_enabled":false,"secret_env":[]}
    });
    let mut small: Value =
        serde_json::from_str(&reduced(&source.to_string(), false).unwrap()).unwrap();
    assert!(small.get("output_empty").is_none());
    assert!(small.get("boundary_remediation").is_none());
    assert!(small["effective_boundary"].get("secret_env").is_none());
    small["output_empty"] = serde_json::json!(false);
    small["boundary_remediation"] = Value::Null;
    small["effective_boundary"]["secret_env"] = serde_json::json!([]);
    assert_eq!(small, source);
    assert!(reduced(&source.to_string(), true).is_none());
    for (key, val) in [
        ("secret_env", serde_json::json!(["TEST"])),
        ("sandbox_status", serde_json::json!("disabled")),
    ] {
        let mut changed = source.clone();
        changed["effective_boundary"][key] = val;
        assert!(reduced(&changed.to_string(), false).is_none());
    }
    for (key, val) in [
        ("exit_code", serde_json::json!(1)),
        ("execution", serde_json::json!("background")),
        (
            "output",
            serde_json::json!(
                "[Context preview was truncated at the buffer limit; complete raw output: /a]"
            ),
        ),
        ("unknown", serde_json::json!(true)),
        ("boundary_remediation", serde_json::json!("denied")),
    ] {
        let mut changed = source.clone();
        changed[key] = val;
        assert!(reduced(&changed.to_string(), false).is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator::context::tool_budget;

    fn failed(output: &str) -> Value {
        json!({"kind":"exec_result","execution":"completed","process_status":"failed","exit_code":1,
            "output":output,"output_empty":false,"boundary_remediation":"keep actual remediation",
            "artifact_path":"/archive/stdout","effective_boundary":{"sandbox_status":"disabled",
            "sandbox_backend":"seatbelt","permission_request_available":false,"network_enabled":true,
            "secret_env":[]}})
    }

    #[test]
    fn only_identical_runs_fold_and_expand_byte_for_byte() {
        let stack = format!(
            "stack\r\n{}\nexpected 2, got 1\n\n",
            " at /abc.py:123".repeat(22)
        );
        let output = format!(
            "❌ A\n{stack}❌ B\n{stack}❌ C\n{}{{\"repeat_part_1based\":1}}",
            stack.replace("got 1", "got 3")
        );
        let original = failed(&output);
        let compact = reduced(&original.to_string(), false).unwrap();
        assert_eq!(compact.matches("expected 2, got 1").count(), 1);
        assert!(compact.contains("got 3"));
        let receipt: Value = serde_json::from_str(&compact).unwrap();
        for field in [
            "exit_code",
            "boundary_remediation",
            "effective_boundary",
            "artifact_path",
            "process_status",
        ] {
            if field == "effective_boundary" {
                assert_eq!(receipt[field]["sandbox_status"], "disabled");
            } else {
                assert_eq!(receipt[field], original[field]);
            }
        }
        let parts = receipt["output_parts"].as_array().unwrap();
        let mut restored = String::new();
        for (i, part) in parts.iter().enumerate() {
            if let Some(index) = part["repeat_part_1based"].as_u64() {
                assert!(index > 0 && index as usize <= i);
                restored.push_str(parts[index as usize - 1].as_str().unwrap());
            } else {
                restored.push_str(part.as_str().unwrap());
            }
        }
        assert_eq!(restored, output);
        assert!(reduced(&failed("one unique failure\n").to_string(), false).is_none());
        for (key, v) in [
            ("execution", json!("background")),
            ("exit_code", json!(0)),
            ("extra", json!(true)),
        ] {
            let mut other = original.clone();
            other[key] = v;
            assert!(reduced(&other.to_string(), false).is_none());
        }
    }

    #[test]
    fn requested_output_budget_preserves_receipt_and_history_even_for_unicode() {
        let output = format!("start{}end", "界🌍a\\\"\n".repeat(300));
        let receipt = failed(&output);
        let raw = receipt.to_string();
        let mut event = Event::new(
            "result".into(),
            "System-Executor".into(),
            crate::event::TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            serde_json::from_value(json!({"tool_name":"exec","tool_status":"success","text":raw}))
                .unwrap(),
        );
        assert_eq!(
            tool_budget::preview(&event, &raw, raw.len()),
            (raw.clone(), false)
        );
        assert_eq!(
            tool_budget::exec_tokens(r#"{"max_output_tokens":128}"#),
            Some(128)
        );
        for n in [1, 2, 17, 128] {
            event.payload.insert("exec_preview_tokens".into(), json!(n));
            let (short, clipped) = tool_budget::preview(&event, &raw, raw.len());
            assert!(clipped);
            let mut shape: Value = serde_json::from_str(&short).unwrap();
            let part = shape["output"].as_str().unwrap();
            assert!(super::super::estimate_text_tokens(part) <= n);
            if n == 128 {
                assert!(
                    part.starts_with("start")
                        && part.ends_with("end")
                        && part.contains("artifact_path")
                );
            }
            shape["output"] = json!(output);
            assert_eq!(shape, receipt);
            assert_eq!(
                tool_budget::preview(&event, &raw, short.chars().count()),
                (short, true)
            );
            assert!(tool_budget::preview(&event, &raw, 42).0.chars().count() <= 42);
        }
        assert_eq!(event.payload["text"], raw);
        event.actor = "User".into();
        assert_eq!(tool_budget::preview(&event, &raw, raw.len()), (raw, false));
    }
}
