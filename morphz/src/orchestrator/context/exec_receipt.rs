//! Compact known successful foreground receipts without making the model
//! call recall just to get a log path or inspect an execution boundary.
use super::ContextObservation;
use serde_json::Value;

pub(super) fn completed_exec(row: &ContextObservation) -> Option<String> {
    if row.kind != crate::event::TYPE_TOOL_OUTPUT
        || row.topic != "chat/tool_output"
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
        || receipt.get("process_status")? != "succeeded"
        || receipt.get("exit_code")?.as_i64()? != 0
        || !receipt.get("boundary_remediation")?.is_null()
    {
        return None;
    }
    let text = receipt.get("output")?.as_str()?;
    if text.starts_with("[Context preview was truncated")
        || outer_empty != text.is_empty()
        || receipt.get("output_empty")?.as_bool()? != outer_empty
        || receipt.get("artifact_path")?.as_str()?.is_empty()
    {
        return None;
    }
    let boundary = receipt.get_mut("effective_boundary")?.as_object_mut()?;
    if boundary.len() != 5
        || !boundary.get("secret_env")?.as_array()?.is_empty()
        || !boundary.get("network_enabled")?.is_boolean()
        || !boundary.get("permission_request_available")?.is_boolean()
        || !boundary.get("sandbox_backend")?.is_string()
        || boundary.get("sandbox_status")? != "enforced"
    {
        return None;
    }
    // The Observation already renders this same output-empty flag.
    boundary.remove("secret_env");
    receipt.remove("boundary_remediation");
    receipt.remove("output_empty");
    let encoded = serde_json::to_string(&value).ok()?;
    (encoded.len() < raw.len()).then_some(encoded)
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
