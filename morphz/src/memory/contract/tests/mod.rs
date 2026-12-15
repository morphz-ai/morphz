use super::*;
use serde_json::Value as JsonValue;

#[test]
fn any_group_can_require_more_than_one_verified_success() {
    let contract = serde_json::json!({
        "minimum_successful_members": 2,
        "maximum_failed_members": 1
    });
    let open = evaluate_thread_group_contract(ThreadGroupPolicy::Any, 3, 1, 1, &contract);
    assert_eq!(open.status, ThreadGroupStatus::Open);

    let satisfied = evaluate_thread_group_contract(ThreadGroupPolicy::Any, 3, 2, 2, &contract);
    assert_eq!(satisfied.status, ThreadGroupStatus::Satisfied);
}

#[test]
fn group_fails_when_verified_success_is_no_longer_reachable() {
    let contract = serde_json::json!({
        "minimum_successful_members": 2
    });
    let failed = evaluate_thread_group_contract(ThreadGroupPolicy::Any, 3, 2, 0, &contract);
    assert_eq!(failed.status, ThreadGroupStatus::Failed);
    assert_eq!(
        failed.contract_results["success_reachable"],
        JsonValue::Bool(false)
    );
}

#[test]
fn thread_contract_turns_unverified_completion_into_failure() {
    let evaluated = evaluate_thread_completion_contract(
        &serde_json::json!({
            "require_summary": true,
            "min_artifacts": 1,
            "required_checks": ["tests"]
        }),
        ThreadLifecycle::Completed,
        Some("implemented"),
        &[],
        &[JsonValue::String("event-1".to_string())],
        &serde_json::json!({"tests": false}),
        &[],
    );
    assert!(!evaluated.passed);
    assert!(evaluated
        .unresolved_failures
        .iter()
        .any(|failure| failure == "completion_contract:artifacts=0<1"));
    assert!(evaluated
        .unresolved_failures
        .iter()
        .any(|failure| failure == "completion_contract:check_failed:tests"));
}

#[test]
fn message_request_fingerprint_binds_intent_but_not_storage_location() {
    let payload = |principal: &str, text: &str, storage_path: &str| {
        serde_json::json!({
            "principal_id": principal,
            "text": text,
            "attachments": [{
                "name": "diagram.png",
                "media_type": "image/png",
                "sha256": "abc123",
                "size_bytes": 42,
                "storage_path": storage_path
            }],
            "requested_harness_id": "coding",
            "requested_harness_version": "1",
            "requested_harness_artifact_hash": "harness-sha"
        })
        .as_object()
        .unwrap()
        .clone()
    };
    let base =
        message_request_fingerprint(&payload("principal:a", "hello", "/node-a/blob")).unwrap();
    let mut effective_only = payload("principal:a", "hello", "/node-a/blob");
    effective_only.insert("response_annotations".into(), serde_json::json!("on"));
    assert_eq!(
        base,
        message_request_fingerprint(&effective_only).unwrap(),
        "resolved defaults are not caller intent"
    );
    let mut explicit_off = effective_only.clone();
    explicit_off.insert(
        "requested_response_annotations".into(),
        serde_json::json!("off"),
    );
    let mut explicit_on = effective_only.clone();
    explicit_on.insert(
        "requested_response_annotations".into(),
        serde_json::json!("on"),
    );
    let mut work = payload("principal:a", "hello", "/node-a/blob");
    work.insert("initial_posture".into(), serde_json::json!("work"));
    let mut chat = work.clone();
    chat.insert("initial_posture".into(), serde_json::json!("chat"));
    assert_ne!(base, message_request_fingerprint(&work).unwrap());
    assert_ne!(
        message_request_fingerprint(&chat).unwrap(),
        message_request_fingerprint(&work).unwrap()
    );
    assert_ne!(base, message_request_fingerprint(&explicit_off).unwrap());
    assert_ne!(
        message_request_fingerprint(&explicit_off).unwrap(),
        message_request_fingerprint(&explicit_on).unwrap()
    );
    assert_eq!(
        base,
        message_request_fingerprint(&payload("principal:a", "hello", "/node-b/blob")).unwrap(),
        "physical storage paths are deployment details, not request intent"
    );
    assert_ne!(
        base,
        message_request_fingerprint(&payload("principal:b", "hello", "/node-a/blob")).unwrap()
    );
    assert_ne!(
        base,
        message_request_fingerprint(&payload("principal:a", "different", "/node-a/blob")).unwrap()
    );
    let mut different_harness = payload("principal:a", "hello", "/node-a/blob");
    different_harness.insert(
        "requested_harness_artifact_hash".to_string(),
        serde_json::json!("other-harness-sha"),
    );
    assert_ne!(
        base,
        message_request_fingerprint(&different_harness).unwrap()
    );
    let mut with_reference = payload("principal:a", "hello", "/node-a/blob");
    with_reference.insert(
        "references".to_string(),
        serde_json::json!([{
            "kind": "session",
            "session_id": "session-target",
            "title": "Old title",
            "context_id": "context-target",
            "agent_id": "agent-a"
        }]),
    );
    let reference_fingerprint = message_request_fingerprint(&with_reference).unwrap();
    assert_ne!(base, reference_fingerprint);
    with_reference["references"][0]["title"] = serde_json::json!("Renamed");
    assert_eq!(
        reference_fingerprint,
        message_request_fingerprint(&with_reference).unwrap(),
        "display title snapshots do not replace stable Session identity"
    );
    with_reference["references"][0]["session_id"] = serde_json::json!("session-other");
    assert_ne!(
        reference_fingerprint,
        message_request_fingerprint(&with_reference).unwrap()
    );
}
