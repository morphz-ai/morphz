//! Compact only known, complete foreground receipts. The immutable event
//! remains readable via recall; partial output must keep its direct read path.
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
        || row.reference.strip_prefix("@e")?.parse::<u64>().is_err()
    {
        return None;
    }
    reduced(&row.preview, &row.reference)
}

fn reduced(raw: &str, reference: &str) -> Option<String> {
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
        || receipt.get("output_empty")?.as_bool()? != text.is_empty()
    {
        return None;
    }
    let file = std::path::Path::new(receipt.get("artifact_path")?.as_str()?)
        .file_name()?
        .to_str()?;
    let job = file.strip_prefix("job_")?.strip_suffix(".log")?;
    if job.len() != 64 || !job.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let boundary = receipt.get_mut("effective_boundary")?.as_object_mut()?;
    if boundary.len() != 5
        || !boundary.get("secret_env")?.as_array()?.is_empty()
        || !boundary.get("network_enabled")?.is_boolean()
        || !boundary.get("permission_request_available")?.is_boolean()
        || !boundary.get("sandbox_backend")?.is_string()
        || !boundary.get("sandbox_status")?.is_string()
    {
        return None;
    }
    if boundary.get("sandbox_status")? == "enforced" {
        boundary.remove("sandbox_backend");
        boundary.remove("secret_env");
    }
    receipt.remove("boundary_remediation");
    receipt.remove("artifact_path");
    receipt.insert(
        "full_receipt_via_recall".into(),
        Value::String(reference.into()),
    );
    let encoded = serde_json::to_string(&value).ok()?;
    (encoded.len() < raw.len()).then_some(encoded)
}

#[test]
fn only_successful_untruncated_foreground_logs_are_indirect() {
    let source = serde_json::json!({
        "kind":"exec_result","execution":"completed","process_status":"succeeded","exit_code":0,
        "output":"line 1\nline 2\n","output_empty":false,"boundary_remediation":null,
        "artifact_path":format!("/archive/job_{}.log","f".repeat(64)),
        "effective_boundary":{"sandbox_status":"enforced","sandbox_backend":"seatbelt",
            "permission_request_available":false,"network_enabled":false,"secret_env":[]}
    });
    let small: Value = serde_json::from_str(&reduced(&source.to_string(), "@e7").unwrap()).unwrap();
    assert_eq!(small["output"], source["output"]);
    assert_eq!(small["full_receipt_via_recall"], "@e7");
    assert_eq!(small["effective_boundary"]["network_enabled"], false);
    assert_eq!(
        small["effective_boundary"]["permission_request_available"],
        false
    );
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
        assert!(reduced(&changed.to_string(), "@e7").is_none());
    }
}
