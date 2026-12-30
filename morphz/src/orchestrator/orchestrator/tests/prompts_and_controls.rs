use super::*;

#[test]
fn model_prompts_do_not_pin_sections_to_one_transport_order() {
    let chat = semantic_sexpr_vm_chat_system_prompt();
    for prompt in [
        baseline_system_prompt(),
        cognitive_sexpr_vm_system_prompt(),
        semantic_sexpr_vm_system_prompt(),
        chat,
    ] {
        assert!(!prompt.contains("inbox → observation-state"));
        assert!(!prompt.contains("inbox -> observation-state"));
    }
    // Both postures declare the sole entry in the protocol. Work also
    // explains how to resolve a concurrent entry, Chat only needs routing.
    assert!(semantic_sexpr_vm_system_prompt().contains("Runtime-bound evaluate"));
    assert!(chat.contains("reply to kernel.active-session"));
}

#[test]
fn response_recovery_and_vm_prompts_preserve_the_same_communication_boundary() {
    for prompt in [
        baseline_system_prompt(),
        cognitive_sexpr_vm_system_prompt(),
        semantic_sexpr_vm_system_prompt(),
    ] {
        assert!(prompt.contains(
            "return the exact original business value through the frozen Session IO carrier"
        ));
        assert!(prompt.contains("Pure infer and empty (requires (tools)) prohibit work"));
        assert!(prompt.contains("actual work is needed, you MUST put applicable annotations"));
        assert!(prompt.contains("Missing or invalid optional metadata is tolerated at reception"));
        assert!(prompt.contains("For historical bindings ONLY"));
        assert!(!prompt.contains("include TWO deliver_message calls"));
        assert!(!prompt
            .contains("return one native JSON value containing body, annotations and effects"));
    }
    let correction = super::response_protocol_correction_prompt("test", None, false);
    assert!(correction.contains("another work/control tool"));
    assert!(correction.contains("annotations belong to the SAME actual native work call"));
    assert!(!correction.contains("ordinary text or another tool;"));
    let interrupted = super::interrupted_text_continuation_prompt();
    assert!(interrupted.contains("Runtime assembles it with the saved prefix"));
    assert!(interrupted.contains("complete declared value"));
    for kernel in [
        crate::sexpr_vm_contract::ANNOTATED_KERNEL,
        crate::sexpr_vm_contract::ANNOTATED_RESPONSE_KERNEL,
    ] {
        assert!(kernel.contains("actual caller: its active Session or parent Plan"));
        assert!(!kernel.contains("when no tool or maintenance process remains"));
    }
    assert!(super::CRITICAL_MAINTENANCE_PROMPT.contains("physical-work admission"));
    for prompt in [
        semantic_sexpr_vm_system_prompt(),
        semantic_sexpr_vm_chat_system_prompt(),
    ] {
        assert!(prompt.contains("context-tx-available false"));
        assert!(prompt.contains("same caller and carrier"));
    }
    assert!(super::SAFETY_REFUSAL_RECOVERY_PROMPT.contains("through the frozen Session IO carrier"));
    for prompt in [
        super::SAFETY_REFUSAL_RECOVERY_PROMPT,
        super::MAINTENANCE_BUDGET_EXHAUSTED_PROMPT,
        super::OBJECTIVE_FINALIZATION_PROMPT,
    ] {
        assert!(!prompt.contains("SAME value"));
        assert!(
            prompt.contains("historical explicit outputs")
                || prompt.contains("Historical explicit outputs")
        );
        assert!(prompt.contains("native_v3") || prompt.contains("Native_v3"));
    }
    assert!(
        super::OBJECTIVE_CLOSURE_REVIEW_PROTOCOL_ERROR.contains("implicit or native bound return")
    );
    assert!(super::OBJECTIVE_FINALIZATION_PROMPT.contains("only work/control call"));
}

#[test]
fn system_prompt_has_a_deterministic_generated_contract_prefix() {
    let first = baseline_system_prompt();
    let second = baseline_system_prompt();
    assert_eq!(first, second);
    assert_eq!(
        first,
        format!(
            "{AGENT_OWNED_CONTEXT_PROMPT_BASE}\n\n{}\n\n{}\n\n{}",
            render_system_contract(),
            crate::session_io::response::CONTRACT,
            response_annotations::RECEIPT_CONTRACT
        )
    );
    assert!(first.contains("Runtime Reality Contract"));
    assert!(first.contains("Agent Epistemic Contract"));
    assert!(first.contains("claims-no-stronger-than-sources"));
    assert!(first.contains("without prescribing Mind BODY structure"));
    assert!(first.contains("sandbox_permissions=require_escalated"));
    assert!(first.contains("Do not infer permission failure from an ordinary command error"));
    assert!(first.contains("protocol.skill-discovery-contract fallback"));
    assert!(first.contains("do not preload all Skills"));
    assert!(!contains_cjk(first));
    for prompt in [
        first,
        cognitive_sexpr_vm_system_prompt(),
        semantic_sexpr_vm_system_prompt(),
    ] {
        assert!(
            prompt.contains("persisted Event") || prompt.contains("event-sequence"),
            "system prompt lost durable Event semantics"
        );
        assert!(prompt.contains("public URLs, Session attachments"));
        assert!(prompt.contains("registered resources"));
        assert!(!prompt.contains("read --help"));
        assert!(!prompt.contains("max_frames"));
    }
}

#[test]
fn context_encoding_mounts_exact_harness_as_stable_profile_and_dynamic_binding() {
    let package = crate::harness_package::HarnessPackage::from_source(
        "coding.hns",
        r#"
            (manifest
              (id coding)
              (version "1.0.0")
              (title "Coding")
              (capabilities (tools read) (skills rust)))
            (contract (identity "coding"))
            (mind (frame (id coding/evidence)))
            (fn private-helper
              (params (path String))
              (returns String)
              (body path))
            (fn make-receipt
              (visibility exported)
              (description "Build a typed coding receipt")
              (params (path String))
              (returns Receipt)
              (effects)
              (body (record Receipt (path path) (verified true))))
            (eval
              (requires (tools read))
              (types (record Receipt (path String) (verified Bool)))
              (call read (path "README.md")))
        "#,
    )
    .unwrap();
    let registry = DomainHarnessRegistry::default();
    registry.register_package(package.clone()).unwrap();
    let harness = registry.get("coding", "1.0.0").unwrap();
    let binding = HarnessBinding {
        harness_id: "coding".to_string(),
        harness_version: "1.0.0".to_string(),
        artifact_hash: package.artifact_hash,
        scope: crate::harness::HarnessBindingScope::Evaluation,
        objective_id: Some("objective-1".to_string()),
        evaluation_id: Some("evaluation-2".to_string()),
        inherited_from_objective_id: Some("objective-1".to_string()),
    };
    let rendered = render_harness_context(&binding, harness.as_ref()).unwrap();
    let base = "(context (protocol (version 1)) (evaluation-profile none) (inbox) (mind) (evaluation-environment) (evaluate (root-input test)))";
    let context = compose_context_encoding(
        base,
        EvaluationContextOverlay {
            evaluation_profile: Some(&rendered.profile),
            harness_binding: Some(&rendered.binding),
            return_binding: None,
            runtime_directive: Some(("work", "继续执行")),
            ..Default::default()
        },
    )
    .unwrap();

    crate::sexpr::parse(&context).expect("mounted context must stay one S-expression");
    assert!(context.contains("(evaluation-profile"));
    assert!(context.contains("(evaluation-environment"));
    assert!(context.contains("(harness-binding"));
    assert!(context.contains("(objective objective-1)"));
    assert!(context.contains("(evaluation evaluation-2)"));
    assert!(context.contains("(read-only-default-mind (mind"));
    assert!(context.contains("(capabilities read rust)"));
    assert!(context.contains("(entry (owner runtime)"));
    assert!(context.contains("(types (record Receipt"));
    assert!(context.contains("(functions (fn make-receipt"));
    assert!(context.contains("Build a typed coding receipt"));
    assert!(!context.contains("private-helper"));
    assert!(!context.contains("(body (record Receipt"));
    assert!(!context.contains("(program (eval"));
    assert!(context.contains("Runtime lowers this entry to Typed Plan IR"));
    assert!(context.find("(evaluation-profile").unwrap() < context.find("(inbox").unwrap());
    assert!(context.find("(evaluation-environment").unwrap() > context.find("(inbox").unwrap());
    assert!(context.find("(evaluation-environment").unwrap() < context.find("(evaluate ").unwrap());
}

#[test]
fn context_encoding_preserves_authoritative_local_time_when_mounting_overlay() {
    let base = "(context (protocol (version 1)) (evaluation-profile none) (inbox) (mind) (evaluation-environment (local-time (current 2026-08-11T12:00:00+08:00) (time-zone Asia/Shanghai) (utc-offset +08:00))) (evaluate (root-input test)))";
    assert_eq!(
        compose_context_encoding(base, EvaluationContextOverlay::default()).unwrap(),
        base
    );

    let context = compose_context_encoding(
        base,
        EvaluationContextOverlay {
            runtime_directive: Some(("work", "继续执行")),
            ..EvaluationContextOverlay::default()
        },
    )
    .unwrap();
    let parsed = crate::sexpr::parse(&context).expect("composed context must remain valid");
    assert_eq!(
        parsed
            .get_path(&["evaluation-environment", "local-time", "time-zone"])
            .map(ToString::to_string)
            .as_deref(),
        Some("Asia/Shanghai")
    );
    assert!(context.contains("(runtime-directive (kind work)"));
    assert!(context.find("(local-time").unwrap() < context.find("(runtime-directive").unwrap());
    assert!(context.find("(runtime-directive").unwrap() < context.find("(evaluate ").unwrap());
}

#[test]
fn return_binding_changes_only_dynamic_tail_not_cached_evidence_or_tools() {
    use crate::sexpr::SExpr;
    let prefix = "Runtime Context:";
    let base="(context (protocol (version 35)) (evaluation-profile none) (inbox (observation (ref @e1) (content original))) (observation-state) (mind) (session-directory) (kernel) (evaluation-environment) (evaluate (root-input test)))";
    let on =
        crate::session_io::response::ReturnBinding::new("actual-thread", 3, "evaluation-one", true);
    let off = crate::session_io::response::ReturnBinding::new(
        "actual-thread",
        3,
        "evaluation-two",
        false,
    );
    let render = |binding: &crate::session_io::response::ReturnBinding| {
        compose_segmented_context_message(
            prefix,
            base,
            EvaluationContextOverlay {
                return_binding: Some(binding),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let first = render(&on);
    let second = render(&off);
    let a = segmented_model_text(&first).unwrap();
    let b = segmented_model_text(&second).unwrap();
    assert_eq!(a.prompt_cache_key, b.prompt_cache_key);
    assert_eq!(&a.parts[..a.parts.len() - 1], &b.parts[..b.parts.len() - 1]);
    let text = model_visible_message_text(&first);
    assert!(text.find("session-io-return").unwrap() > text.find("(inbox").unwrap());
    assert!(text.find("session-io-return").unwrap() < text.find("(evaluate ").unwrap());
    let parsed = crate::sexpr::parse(text.strip_prefix(&format!("{prefix}\n")).unwrap()).unwrap();
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "session-io-return", "delivery_id"]),
        Some(&SExpr::Atom(on.delivery_id))
    );
    let system = semantic_sexpr_vm_system_prompt();
    let tree = crate::sexpr::parse(system).unwrap();
    assert_eq!(
        tree.get_path(&["session-io-contract"]),
        Some(&SExpr::Atom(crate::session_io::response::CONTRACT.into()))
    );
    assert_eq!(system.matches("(session-io-contract").count(), 1);
    assert!(!system.contains(":::morphz-reply"));
    assert!(!system.contains("return a JSON object with content"));
}

#[test]
fn native_result_refs_replace_only_the_runtime_return_slot_in_both_context_transports() {
    let prefix = "Runtime Context:";
    let base = "(context (protocol (version 35)) (evaluation-profile none) (inbox (observation (ref @e1) (content original))) (observation-state) (mind) (session-directory) (kernel) (evaluation-environment) (evaluate (root-input test)))";
    let mut binding = crate::session_io::response::ReturnBinding::new(
        "actual-thread",
        3,
        "actual-evaluation",
        true,
    );
    let original = compose_segmented_context_message(
        prefix,
        base,
        EvaluationContextOverlay {
            return_binding: Some(&binding),
            runtime_directive: Some(("work", "keep this actual directive")),
            ..Default::default()
        },
    )
    .unwrap();
    let seed = segmented_model_text(&original).unwrap();
    binding.annotation_observation_refs = vec!["@e42".into()];
    let replaced = super::replace_context_return_binding(&original, prefix, &binding).unwrap();
    let current = segmented_model_text(&replaced).unwrap();
    assert_eq!(
        &seed.parts[..seed.parts.len() - 1],
        &current.parts[..current.parts.len() - 1]
    );
    assert_eq!(seed.prompt_cache_key, current.prompt_cache_key);
    let visible = model_visible_message_text(&replaced);
    let tree = crate::sexpr::parse(visible.strip_prefix(&format!("{prefix}\n")).unwrap()).unwrap();
    assert_eq!(
        tree.get_path(&[
            "evaluation-environment",
            "session-io-return",
            "annotation_observation_refs"
        ])
        .unwrap()
        .to_string(),
        "@e42"
    );
    assert!(visible.contains("keep this actual directive"));
    let delta = structured_context_delta_message(
        &original,
        &[PromptCacheStructuredDelta {
            source_sequence: 42,
            observation_id: "actual-result".into(),
            source_observation_id: None,
            kind: PromptCacheDeltaKind::ToolOutput,
            covered_assistant_call_id: None,
            text: "(context-delta (observation (ref @e42)))".into(),
        }],
        None,
    )
    .unwrap();
    let replaced = super::replace_context_return_binding(&delta, prefix, &binding).unwrap();
    let before = segmented_model_text(&delta).unwrap();
    let after = segmented_model_text(&replaced).unwrap();
    assert_eq!(&before.parts[1..], &after.parts[1..]);
    assert_eq!(before.prompt_cache_key, after.prompt_cache_key);
    assert!(after.parts[0]
        .text
        .contains("(annotation_observation_refs @e42)"));
    assert!(super::replace_context_return_binding(
        &Message {
            role: "user".into(),
            content: "ordinary user data".into(),
            name: None,
            tool_calls: None,
            tool_call_id: None
        },
        prefix,
        &binding
    )
    .is_err());
}

#[test]
fn segmented_context_message_is_byte_identical_and_marks_only_structural_boundaries() {
    let prefix = "Runtime Context Encoding:";
    let base = "(context (protocol (version 26)) (evaluation-profile none) (inbox (observation (ref @e1) (seq 1)) (observation (ref @e2) (seq 2))) (observation-state) (mind (frame (id current))) (session-directory) (kernel) (evaluation-environment) (evaluate (root-input test)))";
    let overlay = EvaluationContextOverlay {
        runtime_directive: Some(("work", "continue")),
        ..EvaluationContextOverlay::default()
    };
    let canonical = format!(
        "{prefix}\n{}",
        compose_context_encoding(base, overlay).unwrap()
    );
    let message = compose_segmented_context_message(prefix, base, overlay).unwrap();
    let segmented = segmented_model_text(&message).expect("segmented Context envelope");

    assert_eq!(model_visible_message_text(&message), canonical);
    assert!(canonical.contains("(observation (ref @e1)) (observation (ref @e2))"));
    assert!(!canonical.contains("(seq "));
    assert_eq!(segmented.parts.len(), 5);
    assert!(segmented.parts[0].cache_boundary_after);
    assert!(!segmented.parts[0].cache_boundary_candidate_after);
    assert!(segmented.parts[0]
        .text
        .ends_with("(evaluation-profile none)"));
    assert_eq!(segmented.parts[1].text, " (inbox");
    assert!(!segmented.parts[1].cache_boundary_after);
    assert!(segmented.parts[2].cache_boundary_candidate_after);
    assert!(!segmented.parts[2].cache_boundary_after);
    assert!(segmented.parts[3].cache_boundary_candidate_after);
    assert!(segmented.parts[3].cache_boundary_after);
    assert!(!segmented.parts[4].cache_boundary_after);
    assert!(segmented.parts[4].text.starts_with(") (observation-state)"));
    assert!(segmented.parts[4]
        .text
        .contains("(runtime-directive (kind work) (description continue))"));
    assert!(segmented.parts[4].text.ends_with(')'));
    assert_eq!(
        segmented.prompt_cache_key.as_deref(),
        compose_segmented_context_message(prefix, base, overlay)
            .ok()
            .and_then(|message| segmented_model_text(&message))
            .and_then(|content| content.prompt_cache_key)
            .as_deref()
    );
    assert!(segmented
        .prompt_cache_key
        .as_deref()
        .is_some_and(|key| key.starts_with("morphz-prefix-v2-") && key.len() == 64));
}

#[test]
fn semantic_prompt_marks_infer_harness_entry_as_model_owned_program() {
    let package = crate::harness_package::HarnessPackage::from_source(
        "research.hns",
        r#"
            (manifest
              (id research)
              (version "1.0.0")
              (title "Research"))
            (contract (identity "research"))
            (infer
              (requires (tools))
              "形成有证据边界的研究结论")
        "#,
    )
    .unwrap();
    let registry = DomainHarnessRegistry::default();
    registry.register_package(package.clone()).unwrap();
    let harness = registry.get("research", "1.0.0").unwrap();
    let binding = HarnessBinding {
        harness_id: "research".to_string(),
        harness_version: "1.0.0".to_string(),
        artifact_hash: package.artifact_hash,
        scope: crate::harness::HarnessBindingScope::Evaluation,
        objective_id: Some("objective-research".to_string()),
        evaluation_id: Some("evaluation-research".to_string()),
        inherited_from_objective_id: Some("objective-research".to_string()),
    };
    let rendered = render_harness_context(&binding, harness.as_ref()).unwrap();

    assert!(rendered.profile.contains("(entry (owner model)"));
    assert!(rendered.profile.contains("(program (infer"));
    assert!(rendered
        .profile
        .contains("active entry program for the current Evaluation"));
    assert!(rendered
        .profile
        .contains("through an explicit Function Call offered for this Evaluation"));
    assert!(rendered
        .profile
        .contains("do not return a new bare (eval ...) or (infer ...) Program"));
}

#[test]
fn harness_entry_tools_follow_explicit_eval_or_infer_owner() {
    let runtime = vec!["search".to_string(), "read".to_string()];
    let model = ["read", "write", "exec", "eval", "no_reply"]
        .into_iter()
        .map(|name| ToolDefinition {
            name: name.to_string(),
            description: String::new(),
            parameters: json!({"type": "object"}),
        })
        .collect::<Vec<_>>();

    assert_eq!(
        harness_entry_callable_tools(
            crate::sexpr_eval::EvaluationOwner::Runtime,
            &runtime,
            &model,
        ),
        runtime
    );
    assert_eq!(
        harness_entry_callable_tools(crate::sexpr_eval::EvaluationOwner::Model, &[], &model,),
        vec!["read".to_string(), "write".to_string(), "exec".to_string()]
    );

    let declared = vec!["read".to_string()];
    let scope = model_harness_tool_scope(Some((
        crate::sexpr_eval::EvaluationOwner::Model,
        Some(&declared),
    )))
    .unwrap();
    let mut narrowed = model;
    restrict_tools_to_scope(&mut narrowed, Some(&scope));
    assert_eq!(
        narrowed
            .into_iter()
            .map(|tool| tool.name)
            .collect::<Vec<_>>(),
        vec!["read"]
    );
    assert_eq!(
        model_harness_tool_scope(Some((
            crate::sexpr_eval::EvaluationOwner::Runtime,
            Some(&declared),
        ))),
        None
    );
}

#[test]
fn failed_harness_entry_admission_is_not_redispatched_as_fresh_work() {
    let mut event = Event::new(
        "output".into(),
        "Executor".into(),
        TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        json!({"tool_call_id":"entry", "tool_status":"error"})
            .as_object()
            .unwrap()
            .clone(),
    );
    assert!(failed_harness_entry_result(&event, "entry"));
    assert!(!failed_harness_entry_result(&event, "unrelated"));
    event.payload.insert("tool_status".into(), json!("success"));
    assert!(!failed_harness_entry_result(&event, "entry"));
    event.payload.insert("tool_status".into(), json!("error"));
    event.event_type = TYPE_USER_MESSAGE.into();
    assert!(!failed_harness_entry_result(&event, "entry"));
}

#[test]
fn runtime_harness_entry_only_dispatches_at_root_evaluation_boundary() {
    for phase in ["schedule-receipt", "objective-finalization"] {
        assert!(!should_dispatch_runtime_harness_entry("self", phase));
    }
    assert!(should_dispatch_runtime_harness_entry("self", "work"));
    assert!(should_dispatch_runtime_harness_entry("objective", "work"));
    assert!(!should_dispatch_runtime_harness_entry("plan_infer", "work"));
    assert!(!should_dispatch_runtime_harness_entry(
        "self",
        "critical-maintenance"
    ));
    assert!(!should_dispatch_runtime_harness_entry(
        "self",
        "final-reply"
    ));
}

#[test]
fn runtime_harness_relay_cannot_bypass_plan_but_children_keep_their_scope() {
    use crate::sexpr_eval::EvaluationOwner;
    let scope = Some(HashSet::from(["read".to_string()]));
    assert_eq!(
        harness_relay_tool_scope(Some(EvaluationOwner::Runtime), "self", false, scope.clone()),
        Some(HashSet::from([
            "context_tx".to_string(),
            "recall".to_string()
        ]))
    );
    assert_eq!(
        harness_relay_tool_scope(
            Some(EvaluationOwner::Runtime),
            "plan_infer",
            true,
            scope.clone()
        ),
        scope
    );
    assert_eq!(
        harness_relay_tool_scope(Some(EvaluationOwner::Model), "self", false, scope.clone()),
        scope
    );
    assert_eq!(harness_relay_tool_scope(None, "self", false, None), None);
    assert_eq!(
        harness_relay_tool_scope(Some(EvaluationOwner::Runtime), "self", true, scope),
        Some(HashSet::from([
            "context_tx".to_string(),
            "recall".to_string(),
            "objective_update".to_string(),
        ]))
    );
}

#[test]
fn runtime_harness_capacity_maintenance_cannot_reenter_domain_work() {
    let scope = harness_relay_tool_scope(
        Some(crate::sexpr_eval::EvaluationOwner::Runtime),
        "self",
        false,
        Some(HashSet::from(["host_market_batch".to_string()])),
    );
    let mut tools = named_tools(&[
        "context_tx",
        "recall",
        "eval",
        "host_market_batch",
        "exec",
        "read",
    ]);
    restrict_tools_to_scope(&mut tools, scope.as_ref());
    assert_eq!(
        tools.into_iter().map(|tool| tool.name).collect::<Vec<_>>(),
        vec!["context_tx", "recall"]
    );
}

#[test]
fn plan_infer_tool_scope_never_inherits_parent_tools_implicitly() {
    let base = serde_json::Map::from_iter([
        ("context_id".to_string(), json!("context-1")),
        ("session_id".to_string(), json!("session-1")),
    ]);
    let inherited = Event::new(
        "infer-inherited".to_string(),
        "Runtime".to_string(),
        TYPE_INFER_REQUEST.to_string(),
        "chat/infer_request".to_string(),
        base.clone(),
    );
    assert_eq!(
        plan_infer_tool_scope(&inherited).unwrap(),
        Some(HashSet::new())
    );

    let mut pure_payload = base.clone();
    pure_payload.insert("tools".to_string(), json!([]));
    let pure = Event::new(
        "infer-pure".to_string(),
        "Runtime".to_string(),
        TYPE_INFER_REQUEST.to_string(),
        "chat/infer_request".to_string(),
        pure_payload,
    );
    assert_eq!(plan_infer_tool_scope(&pure).unwrap(), Some(HashSet::new()));

    let mut scoped_payload = base;
    scoped_payload.insert("tools".to_string(), json!(["read"]));
    let scoped = Event::new(
        "infer-scoped".to_string(),
        "Runtime".to_string(),
        TYPE_INFER_REQUEST.to_string(),
        "chat/infer_request".to_string(),
        scoped_payload,
    );
    let scope = plan_infer_tool_scope(&scoped).unwrap().unwrap();
    let mut tools = ["read", "edit"]
        .into_iter()
        .map(|name| ToolDefinition {
            name: name.to_string(),
            description: String::new(),
            parameters: json!({"type": "object"}),
        })
        .collect::<Vec<_>>();
    restrict_tools_to_scope(&mut tools, Some(&scope));
    assert_eq!(
        tools.into_iter().map(|tool| tool.name).collect::<Vec<_>>(),
        vec!["read"]
    );
}

#[test]
fn coordinate_tool_is_visible_only_when_the_context_binding_is_enabled() {
    let mut disabled = named_tools(&["exec", "coordinate"]);
    retain_context_bound_capability_tools(&mut disabled, &[]);
    assert_eq!(
        disabled
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>(),
        vec!["exec"]
    );

    let binding = ContextCapabilityBindingRecord {
        context_id: "context-a".to_string(),
        capability_id: crate::experimental::COGNITIVE_COORDINATION.to_string(),
        enabled: true,
        revision: 1,
        updated_at: chrono::Utc::now(),
    };
    let mut enabled = named_tools(&["exec", "coordinate"]);
    retain_context_bound_capability_tools(&mut enabled, std::slice::from_ref(&binding));
    assert_eq!(
        enabled
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>(),
        vec!["exec", "coordinate"]
    );

    let mut explicitly_disabled = named_tools(&["coordinate"]);
    retain_context_bound_capability_tools(
        &mut explicitly_disabled,
        &[ContextCapabilityBindingRecord {
            enabled: false,
            ..binding
        }],
    );
    assert!(explicitly_disabled.is_empty());
}

#[test]
fn required_coordination_is_runtime_dispatched_once_for_an_ordinary_user_root() {
    let required = Event::new(
        "message-required".to_string(),
        "User-Test".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::from_iter([
            ("text".to_string(), json!("Compare both designs")),
            ("coordination_mode".to_string(), json!("required")),
            ("attachments".to_string(), json!([{"name": "design.png"}])),
        ]),
    );
    let response = required_cognitive_coordination_response(&required, &required.id)
        .expect("required ordinary user input must dispatch coordination");
    assert!(response.content.is_empty());
    assert_eq!(response.tool_calls.len(), 1);
    let call = &response.tool_calls[0];
    assert_eq!(
        call.func_name,
        crate::experimental::COGNITIVE_COORDINATION_TOOL_NAME
    );
    let arguments: serde_json::Value = serde_json::from_str(&call.arguments).unwrap();
    assert_eq!(arguments["operation"], "evaluate");
    assert_eq!(arguments["question"], "Compare both designs");
    assert_eq!(arguments["shared_input"]["root_turn_id"], required.id);
    assert_eq!(
        arguments["shared_input"]["attachments"][0]["name"],
        "design.png"
    );

    let mut local = required.clone();
    local
        .payload
        .insert("coordination_mode".to_string(), json!("local"));
    assert!(required_cognitive_coordination_response(&local, &local.id).is_none());

    let mut participant = required;
    participant.actor = crate::experimental::COGNITIVE_COORDINATION_PARTICIPANT_ACTOR.to_string();
    assert!(required_cognitive_coordination_response(&participant, &participant.id).is_none());
}

#[test]
fn critical_and_final_phases_preserve_bound_objective_control() {
    let mut critical = named_tools(&[
        "context_tx",
        "recall",
        "exec",
        "objective_update",
        "objective_amend",
    ]);
    retain_context_maintenance_tools(&mut critical, true, false);
    assert_eq!(
        critical
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>(),
        vec!["context_tx", "recall", "objective_update"]
    );

    let mut unbound_critical = named_tools(&[
        "context_tx",
        "recall",
        "exec",
        "objective_update",
        "objective_amend",
    ]);
    retain_context_maintenance_tools(&mut unbound_critical, false, true);
    assert_eq!(
        unbound_critical
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>(),
        vec!["context_tx", "recall", "objective_amend"]
    );

    let mut final_reply = named_tools(&["exec", "objective_update", "objective_amend"]);
    retain_final_reply_control_tools(&mut final_reply, true, false);
    assert_eq!(final_reply[0].name, "objective_update");

    let mut unbound_final_reply = named_tools(&["exec", "objective_update", "objective_amend"]);
    retain_final_reply_control_tools(&mut unbound_final_reply, false, true);
    assert_eq!(unbound_final_reply[0].name, "objective_amend");
}

#[test]
fn transient_admission_does_not_mutate_route_owned_tool_definitions() {
    let stable = named_tools(&[
        "context_tx",
        "recall",
        "exec",
        "objective_update",
        "objective_amend",
        "deliver_message",
        "no_reply",
    ]);
    let bytes = serde_json::to_vec(&stable).unwrap();
    let mut allowed = stable.clone();
    retain_context_maintenance_tools(&mut allowed, true, false);
    assert!(allowed.iter().all(|tool| tool.name != "exec"));
    assert!(allowed.iter().any(|tool| tool.name == "deliver_message"));
    assert_eq!(serde_json::to_vec(&stable).unwrap(), bytes);
    retain_final_reply_control_tools(&mut allowed, true, false);
    assert!(allowed.iter().any(|tool| tool.name == "deliver_message"));
    assert!(allowed
        .iter()
        .all(|tool| !["context_tx", "recall", "exec"].contains(&tool.name.as_str())));
    assert_eq!(serde_json::to_vec(&stable).unwrap(), bytes);
}

#[test]
fn critical_projection_keeps_native_attachments_without_replaying_tool_transcript() {
    let messages = vec![
        Message {
            role: "assistant".to_string(),
            content: String::new(),
            name: None,
            tool_call_id: None,
            tool_calls: Some(Vec::new()),
        },
        Message {
            role: "tool".to_string(),
            content: r#"{"path":"/app/contact.jpg","sha256":"stable"}"#.to_string(),
            name: Some("read".to_string()),
            tool_call_id: Some("call-image".to_string()),
            tool_calls: None,
        },
        attachment_message(vec![crate::llm::ModelAttachment {
            name: "contact.jpg".to_string(),
            media_type: "image/jpeg".to_string(),
            data_base64: "aW1hZ2U=".to_string(),
        }])
        .unwrap(),
    ];

    assert_eq!(
        continuation_messages_for_projection(&messages, false),
        messages
    );
    let projected = continuation_messages_for_projection(&messages, true);
    assert_eq!(projected.len(), 1);
    assert!(model_attachments(&projected[0]).is_some());
}

#[tokio::test]
async fn rejected_objective_event_audit_is_replay_safe() {
    let tmp = TempDir::new().unwrap();
    let store = SqliteStore::new(tmp.path().join("rejected-event.db").to_str().unwrap())
        .await
        .unwrap();
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-rejected".into(),
                title: "Rejected event fixture".into(),
                root_context_id: "context-rejected".into(),
            },
            NewCognitiveContext {
                id: "context-rejected".into(),
                agent_id: "agent-rejected".into(),
                title: "Rejected event fixture".into(),
            },
            NewSession {
                id: "session-rejected".into(),
                agent_id: "agent-rejected".into(),
                context_id: "context-rejected".into(),
                parent_session_id: None,
                title: "Rejected event fixture".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let session = store
        .get_session("session-rejected")
        .await
        .unwrap()
        .unwrap();
    let source = Event::new(
        "stale-input".into(),
        "Runtime-Test".into(),
        TYPE_TOOL_OUTPUT.into(),
        "chat/tool_output".into(),
        json!({
            "context_id": session.context_id,
            "session_id": session.id,
            "objective_id": "objective-rejected",
            "objective_evaluation_id": "evaluation-rejected",
            "objective_generation": 1,
            "runtime_force_evaluation": true,
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    store.append(source.clone()).await.unwrap();
    for _ in 0..3 {
        store
            .append(super::objective_event_rejection(
                &source,
                &session,
                "objective-rejected",
                "evaluation-rejected",
            ))
            .await
            .unwrap();
    }
    let audits = store
        .query(QueryFilter {
            topic: Some("runtime/objective_event_rejected".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].timestamp, source.timestamp);
}

#[test]
fn objective_supervision_always_uses_execution_threads() {
    let supervisor_entry = Event::new(
        "objective-supervisor-entry".to_string(),
        "Runtime".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [("tool_name".to_string(), json!("objective_supervisor"))]
            .into_iter()
            .collect(),
    );
    assert_eq!(
        derived_thread_kind(&supervisor_entry, true),
        crate::memory::ThreadKind::Execution
    );

    let work_entry = Event::new(
        "objective-work-entry".to_string(),
        "Runtime".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        [("tool_name".to_string(), json!("read"))]
            .into_iter()
            .collect(),
    );
    assert_eq!(
        derived_thread_kind(&work_entry, true),
        crate::memory::ThreadKind::Execution
    );

    let current =
        crate::memory::ThreadSupervision::objective("objective-1", "evaluation-current", 3, None);
    let now = chrono::Utc::now();
    let mut objective = crate::memory::ObjectiveRecord {
        model_alias: None,
        reasoning_effort: None,
        id: "objective-1".into(),
        agent_id: "agent-1".into(),
        context_id: "context-1".into(),
        coordinator_session_id: "session-1".into(),
        delivery_session_id: "session-1".into(),
        parent_objective_id: None,
        source_event_id: "source-1".into(),
        initiating_principal_id: None,
        stated_objective: "test".into(),
        revision: 3,
        generation: 1,
        status: crate::memory::ObjectiveStatus::Active,
        status_reason: None,
        wait_condition: None,
        completion_intent: None,
        active_evaluation_id: Some("evaluation-current".into()),
        evaluation_lease_expires_at: None,
        continuation_sequence: 0,
        token_budget: None,
        tokens_used: 0,
        time_used_seconds: 0,
        created_at: now,
        updated_at: now,
    };
    assert!(objective_supervision_matches_state(
        &current,
        Some(&objective)
    ));
    assert_eq!(
        super::objective_generation_for_new_thread(&objective, "evaluation-current", None).unwrap(),
        1
    );
    assert!(super::objective_generation_for_new_thread(
        &objective,
        "evaluation-current",
        Some(objective.revision)
    )
    .is_err());
    objective.active_evaluation_id = Some("evaluation-replacement".into());
    assert!(super::objective_generation_for_new_thread(
        &objective,
        "evaluation-current",
        Some(objective.generation)
    )
    .is_err());
    assert!(
        super::objective_generation_for_new_thread(&objective, "evaluation-current", None).is_err()
    );
    assert_eq!(
        super::objective_generation_for_new_thread(&objective, "evaluation-replacement", None)
            .unwrap(),
        1
    );
    assert!(!objective_supervision_matches_state(
        &current,
        Some(&objective)
    ));

    let primary = crate::memory::ThreadSupervision::objective_primary_execution(
        "objective-1",
        objective.generation,
    );
    objective.active_evaluation_id = None;
    assert!(objective_supervision_matches_state(
        &primary,
        Some(&objective)
    ));
    objective.generation += 1;
    assert!(
        super::objective_generation_for_new_thread(&objective, "evaluation-current", Some(1))
            .is_err()
    );
    assert!(!objective_supervision_matches_state(
        &primary,
        Some(&objective)
    ));
}

#[test]
fn cognitive_vm_prompt_changes_identity_without_task_specific_hints() {
    let baseline = baseline_system_prompt();
    let candidate = cognitive_sexpr_vm_system_prompt();
    assert_ne!(baseline, candidate);
    assert!(baseline.contains(crate::sexpr_vm_contract::MORPHZ_MACHINE_NAME_EN));
    assert!(baseline.contains("nondeterministic semantic processor"));
    assert!(!baseline.contains("AI Agent that manages its own working Context"));
    assert!(!baseline.contains("Cognitive S-Expression Machine"));
    assert!(!baseline.contains("S-expression semantic virtual machine"));
    assert!(candidate.contains(crate::sexpr_vm_contract::MORPHZ_MACHINE_NAME_EN));
    assert!(candidate.contains("nondeterministic semantic processor"));
    assert!(!candidate.contains("Cognitive S-Expression Machine"));
    assert!(!candidate.contains("S-expression semantic virtual machine"));
    assert!(candidate.contains("nondeterministic execution cycle"));
    assert!(candidate.contains("persistent symbolic program and cognitive state"));
    assert!(candidate.contains("applicability, sources, counterexamples, and uncertainty"));
    assert!(candidate.contains("Every response must explicitly choose"));
    assert!(candidate.contains("Runtime Reality Contract"));
    assert!(!contains_cjk(candidate));
    for leaked_task_hint in ["ALPHA", "BETA", "CHARLIE", "approved-current"] {
        assert!(!candidate.contains(leaked_task_hint));
    }
}

#[test]
fn semantic_vm_prompt_is_a_parseable_third_profile_with_shared_rules() {
    let baseline = baseline_system_prompt();
    let cognitive = cognitive_sexpr_vm_system_prompt();
    let semantic = semantic_sexpr_vm_system_prompt();
    assert_ne!(semantic, baseline);
    assert_ne!(semantic, cognitive);
    assert!(semantic.starts_with("(system-prompt morphz"));
    assert!(
        semantic.len() <= 14_500,
        "compact SemanticSexprVm system prompt exceeded budget: {} bytes",
        semantic.len()
    );
    crate::sexpr::parse(semantic).expect("semantic profile must be one S-expression");
    assert!(semantic.contains(crate::sexpr_vm_contract::MORPHZ_MACHINE_NAME_EN));
    assert!(semantic.contains("nondeterministic semantic processor"));
    assert!(!semantic.contains("Cognitive S-Expression Machine"));
    assert!(!semantic.contains("S-expression semantic virtual machine"));
    for marker in [
        "(model-role",
        "sole Yao Language Card in Context Encoding",
        "frozen Session IO carrier",
        "no_reply",
        "runtime-contracts",
        "reality-contract-v1",
        "claims-no-stronger-than-sources",
        "Every response must explicitly choose",
        "protocol.skill-discovery-contract fallback",
        "do not preload all Skills",
        "after=[thread_id]",
    ] {
        assert!(semantic.contains(marker), "missing marker: {marker}");
    }
    let no_reply_def = no_reply_tool_definition();
    assert!(no_reply_def.description.contains("schedule_tx"));
    assert!(no_reply_def.description.contains("after="));
    assert!(!semantic.contains("(operator seq"));
    assert!(!semantic.contains("(vm morphz"));
    for leaked_task_hint in ["ALPHA", "BETA", "CHARLIE", "approved-current"] {
        assert!(!semantic.contains(leaked_task_hint));
    }
    assert!(!contains_cjk(semantic));
}

#[test]
fn production_prompt_inspection_uses_the_authoritative_selected_profile() {
    let inspection = production_system_prompt_inspection().unwrap();
    let mode = super::SystemPromptMode::from_environment().unwrap();
    assert_eq!(inspection.profile, mode.as_str());
    assert_eq!(inspection.content, super::render_stable_system_prompt(mode));
    if mode == super::SystemPromptMode::SemanticSexprVm {
        crate::sexpr::parse(inspection.content)
            .expect("the semantic production System Prompt must remain a complete S-expression");
    }
}

#[test]
fn runtime_directives_live_in_context_tail_not_system_prompt() {
    let stable = semantic_sexpr_vm_system_prompt().to_string();
    let composed = compose_context_encoding(
        "(context (protocol (version 1)) (evaluation-profile none) (inbox) (mind) (evaluation-environment) (evaluate (root-input test)))",
        EvaluationContextOverlay {
            runtime_directive: Some((
                "final-reply",
                "仅在本轮动态尾部返回最终文本",
            )),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(composed.starts_with("(context"));
    assert!(composed.contains("(runtime-directive"));
    assert!(composed.contains("(kind final-reply)"));
    assert!(composed.find("(runtime-directive").unwrap() > composed.find("(inbox").unwrap());
    assert!(composed.find("(runtime-directive").unwrap() < composed.find("(evaluate ").unwrap());
    crate::sexpr::parse(&composed).expect("dynamic Context must remain one SExpr");
    assert_eq!(stable, semantic_sexpr_vm_system_prompt());
    assert!(!stable.contains("仅在本轮动态尾部返回最终文本"));
}

#[test]
fn response_classifier_accepts_plain_text_and_exclusive_no_reply() {
    let plain = crate::llm::Response {
        content: "done".to_string(),
        tool_calls: Vec::new(),
    };
    assert_eq!(
        classify_terminal_response(&plain, false),
        Ok(Some(TerminalDecision::Deliver("done".to_string())))
    );

    for source in ["(eval 42)", "(infer (returns String) \"done\")"] {
        let bare_program = crate::llm::Response {
            content: source.to_string(),
            tool_calls: Vec::new(),
        };
        assert_eq!(
            classify_terminal_response(&bare_program, false),
            Ok(Some(TerminalDecision::Deliver(source.to_string()))),
            "bare Yao text must not be reinterpreted as an executable action"
        );
    }

    let no_reply = crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "no-reply-1".to_string(),
            r#type: "function".to_string(),
            func_name: "no_reply".to_string(),
            arguments: json!({"mode":"silent"}).to_string(),
        }],
    };
    assert_eq!(
        classify_terminal_response(&no_reply, false),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Silent)))
    );

    let mixed = crate::llm::Response {
        content: "not silent".to_string(),
        tool_calls: no_reply.tool_calls,
    };
    assert_eq!(
        classify_terminal_response(&mixed, false),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Silent)))
    );
}

#[test]
fn response_classifier_makes_every_wait_finite() {
    let wait = |arguments: serde_json::Value| crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "no-reply-wait".to_string(),
            r#type: "function".to_string(),
            func_name: "no_reply".to_string(),
            arguments: arguments.to_string(),
        }],
    };

    assert_eq!(
        classify_terminal_response(&wait(json!({"mode":"wait"})), false),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Wait {
            wait_secs: 60,
            explicitly_requested: false,
        })))
    );
    assert_eq!(
        classify_terminal_response(
            &wait(json!({
                "mode":"wait",
                "wait_secs": 86_400
            })),
            false
        ),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Wait {
            wait_secs: 86_400,
            explicitly_requested: true,
        })))
    );
    assert!(classify_terminal_response(
        &wait(json!({
            "mode":"wait",
            "wait_secs": 0
        })),
        false
    )
    .is_err());
    assert!(classify_terminal_response(
        &wait(json!({
            "mode":"silent",
            "wait_secs": 60
        })),
        false
    )
    .is_err());
}

#[test]
fn native_malformed_controls_do_not_establish_terminal_or_batch_semantics() {
    let call = |name: &str, arguments: &str| crate::llm::ToolCallRepr {
        id: "bad-control".into(),
        r#type: "function".into(),
        func_name: name.into(),
        arguments: arguments.into(),
    };
    for (name, arguments) in [
        ("no_reply", r#"{"mode":"#),
        ("no_reply", r#"{"mode":"wait","mode":"silent"}"#),
        ("no_reply", r#"["silent"]"#),
        ("schedule_tx", r#"{"ops":"#),
        (
            "objective_update",
            r#"{"status":"completed","title":"x","title":"y"}"#,
        ),
    ] {
        assert!(crate::session_io::native::parse_tool_arguments(arguments).is_err());
        for mixed in [false, true] {
            let mut response = crate::llm::Response {
                content: String::new(),
                tool_calls: vec![call(name, arguments)],
            };
            if mixed {
                response.tool_calls.push(crate::llm::ToolCallRepr {
                    id: "valid-sibling".into(),
                    ..call("read", r#"{"path":"synthetic"}"#)
                });
            }
            assert!(super::validate_schedule_tx_response(&response, true).is_ok());
            assert!(validate_objective_completion_call(&response, true).is_ok());
            assert!(!completed_objective_update_call(&response, true));
            assert_eq!(classify_terminal_response(&response, true), Ok(None));
        }
    }
}

#[test]
fn native_argument_rejection_preserves_legal_control_exclusivity_and_wait_rules() {
    let one = |name: &str, arguments: &str| crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "valid-control".into(),
            r#type: "function".into(),
            func_name: name.into(),
            arguments: arguments.into(),
        }],
    };
    let silent = one("no_reply", r#"{"mode":"silent"}"#);
    assert_eq!(
        classify_terminal_response(&silent, true),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Silent)))
    );
    assert_eq!(
        classify_terminal_response(&one("no_reply", r#"{"mode":"wait"}"#), true),
        Ok(Some(TerminalDecision::NoReply(NoReplyMode::Wait {
            wait_secs: 60,
            explicitly_requested: false,
        })))
    );
    for arguments in [
        r#"{"mode":"wait","wait_secs":0}"#,
        r#"{"mode":"silent","wait_secs":60}"#,
        r#"{"mode":"silent","extra":true}"#,
    ] {
        assert!(classify_terminal_response(&one("no_reply", arguments), true).is_err());
    }
    for (name, arguments) in [
        ("no_reply", r#"{"mode":"silent"}"#),
        ("schedule_tx", r#"{"program":"synthetic"}"#),
        ("objective_update", r#"{"status":"completed"}"#),
    ] {
        let valid = one(name, arguments);
        match name {
            "no_reply" => assert!(classify_terminal_response(&valid, true).is_ok()),
            "schedule_tx" => {
                assert!(super::validate_schedule_tx_response(&valid, true).is_ok())
            }
            _ => assert!(completed_objective_update_call(&valid, true)),
        }
        // A well-formed exclusive control still cannot accompany another
        // wire call, even a rejected one. Never execute the control to
        // manufacture a result or conceal this independent batch error.
        for other_arguments in [r#"{"path":"ok"}"#, r#"{"path":"#] {
            let mut mixed = valid.clone();
            mixed.tool_calls.push(crate::llm::ToolCallRepr {
                id: "sibling".into(),
                r#type: "function".into(),
                func_name: "read".into(),
                arguments: other_arguments.into(),
            });
            let rejected = match name {
                "no_reply" => classify_terminal_response(&mixed, true).is_err(),
                "schedule_tx" => super::validate_schedule_tx_response(&mixed, true).is_err(),
                _ => validate_objective_completion_call(&mixed, true).is_err(),
            };
            assert!(rejected);
        }
    }
    // These independent admission gates are intentionally unchanged.
    let work = one("read", r#"{"path":"synthetic"}"#);
    for phase in ["final-reply", "objective-finalization", "schedule-receipt"] {
        assert!(validate_final_reply_response(phase, false, &work, None).is_err());
    }
}

#[tokio::test]
async fn thread_wait_timer_persists_long_wait_cancels_and_emits_fallback_wake() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("thread-wait.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let context_id = "context-thread-wait";
    let session_id = "session-thread-wait";
    let thread_id = "thread-thread-wait";
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-thread-wait".to_string(),
                title: "Thread Wait Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "agent-thread-wait".to_string(),
                title: "Thread Wait Context".to_string(),
            },
            NewSession {
                id: session_id.to_string(),
                agent_id: "agent-thread-wait".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "Thread Wait Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: ResponseAnnotationProtocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.to_string(),
            agent_id: "agent-thread-wait".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-thread-wait".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();

    let bus = Arc::new(InMemoryEventBus::new());
    let config = crate::config::OrchestratorConfig::default();
    let context_engine = Arc::new(
        ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config.clone())
            .with_session_store(Arc::clone(&store) as Arc<dyn crate::memory::SessionStore>),
    );
    let timers = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
    let orchestrator = Orchestrator::new_test_with_context_engine(
        bus,
        Arc::clone(&store) as Arc<dyn EventStore>,
        None,
        Arc::clone(&store) as Arc<dyn crate::memory::ActionGroupStore>,
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        config,
        context_engine,
        timers,
        None,
    )
    .unwrap();

    let long_wait = orchestrator
        .arm_thread_wait(
            context_id,
            session_id,
            thread_id,
            "activation-long-wait",
            86_400,
            true,
        )
        .await
        .unwrap();
    assert_eq!(long_wait.kind, crate::memory::RuntimeTimerKind::ThreadWait);
    assert_eq!(long_wait.payload["wait_secs"], 86_400);
    assert_eq!(long_wait.payload["wait_source"], "model");
    assert!(long_wait.due_at >= chrono::Utc::now() + chrono::Duration::hours(23));

    orchestrator.cancel_thread_wait(thread_id).await.unwrap();
    assert_eq!(
        store
            .get_runtime_timer(&long_wait.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        RuntimeTimerStatus::Cancelled
    );

    let fallback = orchestrator
        .arm_thread_wait(
            context_id,
            session_id,
            thread_id,
            "activation-default-wait",
            60,
            false,
        )
        .await
        .unwrap();
    assert!(fallback.generation > long_wait.generation);
    assert_eq!(fallback.payload["wait_source"], "runtime_default");
    assert_eq!(
        Arc::clone(&orchestrator)
            .dispatch_thread_wait(fallback.clone())
            .await
            .unwrap(),
        TimerDisposition::Complete
    );
    let wake = store
        .query(QueryFilter {
            event_id: Some(format!(
                "thread_wait_due_{thread_id}_g{}",
                fallback.generation
            )),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(wake.len(), 1);
    assert_eq!(wake[0].payload["wake_kind"], "thread_wait_timeout");
    assert_eq!(wake[0].payload["wait_secs"], 60);
}

#[tokio::test]
async fn wait_requires_a_live_attached_delegation_of_this_thread_generation() {
    use crate::memory::{DelegationStatus, DelegationStore as _, NewDelegation};
    let (_directory, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::On).await;
    let pending = |activation: ThreadActivationRecord| {
        let store = store.clone();
        async move {
            store
                .has_pending_attached_delegation(&activation)
                .await
                .unwrap()
        }
    };
    for mode in ["detached", "attached"] {
        let id = format!("delegation_{mode}");
        let context = format!("context-{mode}");
        let session = format!("session-{mode}");
        store
            .create_delegation_scaffold(
                NewCognitiveContext {
                    id: context.clone(),
                    agent_id: thread.agent_id.clone(),
                    title: mode.into(),
                },
                NewSession {
                    id: session.clone(),
                    agent_id: thread.agent_id.clone(),
                    context_id: context.clone(),
                    parent_session_id: None,
                    title: mode.into(),
                    mount_kind: SessionMountKind::NewBlankContext,
                },
                NewDelegation {
                    id: id.clone(),
                    agent_id: thread.agent_id.clone(),
                    parent_context_id: thread.context_id.clone(),
                    parent_session_id: thread.session_id.clone(),
                    child_context_id: context.clone(),
                    child_session_id: session.clone(),
                    initiating_principal_id: None,
                    task: mode.into(),
                    success_when: None,
                    context_scope: "blank".into(),
                },
            )
            .await
            .unwrap();
        assert!(
            !pending(activation.clone()).await,
            "scaffold without a return route"
        );
        store.append(Event::new(
            format!("delegate_request_{mode}"), format!("Parent-Agent-{}", thread.session_id),
            TYPE_AGENT_CALL.into(), "chat/delegate".into(),
            json!({
                "session_id": thread.session_id, "context_id": thread.context_id, "thread_id": thread.id,
                "root_turn_id": thread.root_turn_id, "activation_id": activation.id, "mode": mode,
                "delegation_id": id, "child_session_id": session, "child_context_id": context,
            }).as_object().unwrap().clone(),
        )).await.unwrap();
        assert_eq!(pending(activation.clone()).await, mode == "attached");
        store
            .update_delegation_status(&id, DelegationStatus::Running, None)
            .await
            .unwrap();
        if mode == "detached" {
            assert!(!pending(activation.clone()).await);
            continue;
        }
        let mut later = activation.clone();
        later.id = "after-another-result".into();
        assert!(pending(later.clone()).await);
        for other in [
            ThreadActivationRecord {
                root_turn_id: "other-turn".into(),
                ..later.clone()
            },
            ThreadActivationRecord {
                generation: later.generation + 1,
                ..later.clone()
            },
            ThreadActivationRecord {
                initiating_principal_id: Some("other".into()),
                ..later.clone()
            },
            ThreadActivationRecord {
                session_id: "other-session".into(),
                ..later.clone()
            },
            ThreadActivationRecord {
                context_id: "other-context".into(),
                ..later.clone()
            },
            ThreadActivationRecord {
                agent_id: "other-agent".into(),
                ..later.clone()
            },
        ] {
            assert!(!pending(other).await);
        }
        store
            .update_delegation_status(&id, DelegationStatus::Failed, None)
            .await
            .unwrap();
        assert!(!pending(later).await);
    }
}

#[tokio::test]
async fn owned_thread_group_wait_requires_current_exact_persisted_scope() {
    use crate::memory::{
        NewThreadGroup, NewThreadGroupMember, NewThreadGroupPlan, ScheduleStore as _,
        ThreadGroupPolicy, ThreadGroupStatus, ThreadGroupStore as _, ThreadLifecycle,
        ThreadMutation, ThreadSupervisorKind,
    };
    let (_directory, store, thread, activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::On).await;
    assert!(
        !super::has_pending_owned_thread_group(store.as_ref(), &activation)
            .await
            .unwrap()
    );
    // An unrelated durable open Thread is not an owned Group and cannot
    // authorize waiting; detached work must not be inferred by Session.
    let mut unrelated = NewThread {
        response_annotations: ResponseAnnotationProtocol::On,
        model_alias: None,
        reasoning_effort: None,
        id: "group-unrelated".into(),
        agent_id: thread.agent_id.clone(),
        context_id: thread.context_id.clone(),
        session_id: thread.session_id.clone(),
        initiating_principal_id: None,
        root_turn_id: "scheduled_root_unrelated".into(),
        kind: ThreadKind::Execution,
        executor_kind: "self".into(),
        executor_id: None,
        target_id: None,
        supervision: crate::memory::ThreadSupervision::runtime("Runtime"),
    };
    store.ensure_thread(unrelated.clone()).await.unwrap();
    assert!(
        !super::has_pending_owned_thread_group(store.as_ref(), &activation)
            .await
            .unwrap()
    );
    unrelated.id = "group-member".into();
    unrelated.root_turn_id = "scheduled_root_group-member".into();
    unrelated.supervision =
        crate::memory::ThreadSupervision::attached(&thread.id, thread.generation, &activation.id);
    unrelated.supervision.thread_group_id = Some("owned-open-group".into());
    store
        .commit_schedule_transaction(
            &[],
            &[],
            &[unrelated],
            &[],
            &[NewThreadGroupPlan {
                group: NewThreadGroup {
                    id: "owned-open-group".into(),
                    context_id: thread.context_id.clone(),
                    session_id: thread.session_id.clone(),
                    supervisor_kind: ThreadSupervisorKind::Thread,
                    supervisor_id: thread.id.clone(),
                    generation: thread.generation,
                    policy: ThreadGroupPolicy::Any,
                    completion_contract: json!({}),
                },
                members: vec![NewThreadGroupMember {
                    thread_id: "group-member".into(),
                    ordinal: 0,
                    required: true,
                }],
            }],
        )
        .await
        .unwrap();
    assert!(
        super::has_pending_owned_thread_group(store.as_ref(), &activation)
            .await
            .unwrap()
    );
    assert_eq!(
        super::owned_group_next_schedule_wait_secs(store.as_ref(), &activation)
            .await
            .unwrap(),
        None,
        "an unscheduled attached child keeps the short recovery fallback"
    );
    store
        .ensure_schedule(crate::memory::NewSchedule {
            reasoning_effort: None,
            id: "group-future-schedule".into(),
            thread_id: "group-member".into(),
            source_turn_id: thread.root_turn_id.clone(),
            intent: "run the attached child later".into(),
            model_alias: None,
            not_before: Some(Utc::now() + chrono::Duration::hours(5)),
            interval_seconds: None,
            dependency_thread_ids: Vec::new(),
        })
        .await
        .unwrap();
    let scheduled_wait = super::owned_group_next_schedule_wait_secs(store.as_ref(), &activation)
        .await
        .unwrap()
        .expect("future child schedule determines a bounded fallback");
    assert!((18_000..=18_060).contains(&scheduled_wait));
    for field in [
        "agent",
        "context",
        "session",
        "principal",
        "generation",
        "root",
    ] {
        let mut foreign = activation.clone();
        match field {
            "agent" => foreign.agent_id = "foreign-agent".into(),
            "context" => foreign.context_id = "foreign-context".into(),
            "session" => foreign.session_id = "foreign-session".into(),
            "principal" => foreign.initiating_principal_id = Some("foreign-principal".into()),
            "generation" => foreign.generation += 1,
            "root" => foreign.root_turn_id = "missing-root".into(),
            _ => unreachable!(),
        }
        assert!(
            !super::has_pending_owned_thread_group(store.as_ref(), &foreign)
                .await
                .unwrap(),
            "{field}"
        );
    }
    let member = store.get_thread("group-member").await.unwrap().unwrap();
    assert!(matches!(
        store
            .control_thread(
                &member.id,
                member.revision,
                crate::memory::ThreadControlAction::Cancel,
                Some("test completion"),
                Some("test-host")
            )
            .await
            .unwrap(),
        ThreadMutation::Updated(_)
    ));
    let settled = store
        .get_thread_group("owned-open-group")
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        settled.status,
        ThreadGroupStatus::Open,
        "actual member cancellation settles its actual Group"
    );
    assert!(
        !super::has_pending_owned_thread_group(store.as_ref(), &activation)
            .await
            .unwrap()
    );
    assert_eq!(
        super::owned_group_next_schedule_wait_secs(store.as_ref(), &activation)
            .await
            .unwrap(),
        None
    );
    let current = store.get_thread(&thread.id).await.unwrap().unwrap();
    let supersede = crate::memory::thread_supersede_event(
        &current,
        "A new generation",
        "test fence",
        "test-host",
    );
    let newer = store
        .supersede_thread(&current.id, current.revision, &supersede)
        .await
        .unwrap();
    assert!(
        matches!(newer,ThreadMutation::Updated(ref current) if current.generation>activation.generation && current.lifecycle==ThreadLifecycle::Open)
    );
    assert!(
        !super::has_pending_owned_thread_group(store.as_ref(), &activation)
            .await
            .unwrap()
    );
    let current = store.get_thread(&thread.id).await.unwrap().unwrap();
    let terminal = store
        .control_thread(
            &current.id,
            current.revision,
            crate::memory::ThreadControlAction::Cancel,
            Some("test end"),
            Some("test-host"),
        )
        .await
        .unwrap();
    let ThreadMutation::Updated(terminal) = terminal else {
        panic!("actual owner cancellation must commit");
    };
    assert_eq!(terminal.lifecycle, ThreadLifecycle::Cancelled);
    let mut latest = activation.clone();
    latest.generation = terminal.generation;
    assert!(
        !super::has_pending_owned_thread_group(store.as_ref(), &latest)
            .await
            .unwrap(),
        "a terminal owner cannot wait even with matching latest generation"
    );
}

#[tokio::test]
async fn thread_wait_timer_fences_stale_generations_in_both_annotation_modes() {
    for protocol in [
        ResponseAnnotationProtocol::On,
        ResponseAnnotationProtocol::Off,
    ] {
        let (_directory, store, thread, _activation) = group_wait_scope_fixture(protocol).await;
        let timer=store.upsert_runtime_timer(crate::memory::NewRuntimeTimer{
            id:"exact-old-generation-wait".into(),generation:777,kind:crate::memory::RuntimeTimerKind::ThreadWait,owner_id:thread.id.clone(),due_at:Utc::now()+chrono::Duration::hours(1),
            payload:json!({"context_id":thread.context_id,"session_id":thread.session_id,"activation_id":"old-generation-activation","response_annotations":protocol,"thread_generation":thread.generation,"wait_secs":60}),
        }).await.unwrap();
        let supersede = crate::memory::thread_supersede_event(
            &thread,
            "new generation",
            "test exact timer fence",
            "test-host",
        );
        let newer = store
            .supersede_thread(&thread.id, thread.revision, &supersede)
            .await
            .unwrap();
        assert!(
            matches!(newer,crate::memory::ThreadMutation::Updated(ref current) if current.generation>thread.generation && current.lifecycle==crate::memory::ThreadLifecycle::Open)
        );
        let signals_before = store
            .list_context_thread_signals_for_threads(
                &thread.context_id,
                std::slice::from_ref(&thread.id),
                None,
            )
            .await
            .unwrap();
        let config = crate::config::OrchestratorConfig::default();
        let context_engine = Arc::new(
            ContextEngine::new(store.clone() as Arc<dyn EventStore>, config.clone())
                .with_session_store(store.clone() as Arc<dyn crate::memory::SessionStore>),
        );
        let orchestrator = Orchestrator::new_test_with_context_engine(
            Arc::new(InMemoryEventBus::new()),
            store.clone() as Arc<dyn EventStore>,
            None,
            store.clone() as Arc<dyn crate::memory::ActionGroupStore>,
            Arc::new(NeverCalledClient),
            Arc::new(Registry::new()),
            config,
            context_engine,
            Arc::new(TimerEngine::new(store.clone() as Arc<dyn TimerStore>)),
            None,
        )
        .unwrap();
        // Pause does not advance the generation or cancel in-flight
        // Evaluations. Its existing timer admission fence must remain
        // intact for a valid current-generation timer as well.
        let current = store.get_thread(&thread.id).await.unwrap().unwrap();
        let paused = store
            .control_thread(
                &current.id,
                current.revision,
                crate::memory::ThreadControlAction::Pause,
                Some("timer pause test"),
                Some("test-host"),
            )
            .await
            .unwrap();
        let crate::memory::ThreadMutation::Updated(paused) = paused else {
            panic!("actual pause must commit");
        };
        assert_eq!(paused.generation, current.generation);
        let mut valid_payload = timer.payload.clone();
        valid_payload["thread_generation"] = json!(current.generation);
        let valid = store
            .upsert_runtime_timer(crate::memory::NewRuntimeTimer {
                id: "current-generation-paused-wait".into(),
                generation: 778,
                kind: timer.kind,
                owner_id: thread.id.clone(),
                due_at: Utc::now() + chrono::Duration::hours(1),
                payload: valid_payload,
            })
            .await
            .unwrap();
        assert_eq!(
            orchestrator
                .clone()
                .dispatch_thread_wait(valid.clone())
                .await
                .unwrap(),
            TimerDisposition::Complete
        );
        assert!(store
            .query(QueryFilter {
                event_id: Some(format!(
                    "thread_wait_due_{}_g{}",
                    thread.id, valid.generation
                )),
                ..Default::default()
            })
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .list_context_thread_signals_for_threads(
                    &thread.context_id,
                    std::slice::from_ref(&thread.id),
                    None
                )
                .await
                .unwrap(),
            signals_before
        );
        assert!(
            matches!(store.control_thread(&paused.id,paused.revision,crate::memory::ThreadControlAction::Resume,Some("timer resume test"),Some("test-host")).await.unwrap(),crate::memory::ThreadMutation::Updated(ref current) if current.generation==paused.generation)
        );
        assert_eq!(
            orchestrator
                .dispatch_thread_wait(timer.clone())
                .await
                .unwrap(),
            TimerDisposition::Complete
        );
        let wake = store
            .query(QueryFilter {
                event_id: Some(format!(
                    "thread_wait_due_{}_g{}",
                    thread.id, timer.generation
                )),
                ..Default::default()
            })
            .await
            .unwrap();
        let signals_after = store
            .list_context_thread_signals_for_threads(
                &thread.context_id,
                std::slice::from_ref(&thread.id),
                None,
            )
            .await
            .unwrap();
        if protocol.is_off() {
            assert_eq!(
                wake.len(),
                1,
                "Off preserves its preexisting dispatch contract"
            );
            assert_eq!(signals_after.len(), signals_before.len() + 1);
        } else {
            assert!(
                wake.is_empty(),
                "stale {protocol:?} timer must not append a current-generation wake"
            );
            assert_eq!(
                signals_after, signals_before,
                "stale timer must not create a Signal or model Evaluation"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parallel_response_protocol_errors_keep_independent_persisted_scope_and_source() {
    let (_directory, store, left, left_activation) =
        group_wait_scope_fixture(ResponseAnnotationProtocol::On).await;
    store
        .create_agent_bundle(
            NewAgent {
                id: "error-right-agent".into(),
                title: "Right".into(),
                root_context_id: "error-right-context".into(),
            },
            NewCognitiveContext {
                id: "error-right-context".into(),
                agent_id: "error-right-agent".into(),
                title: "Right".into(),
            },
            NewSession {
                id: "error-right-session".into(),
                agent_id: "error-right-agent".into(),
                context_id: "error-right-context".into(),
                parent_session_id: None,
                title: "Right".into(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let right = store
        .ensure_thread(NewThread {
            response_annotations: ResponseAnnotationProtocol::On,
            model_alias: None,
            reasoning_effort: None,
            id: "error-right-thread".into(),
            agent_id: "error-right-agent".into(),
            context_id: "error-right-context".into(),
            session_id: "error-right-session".into(),
            initiating_principal_id: None,
            root_turn_id: "scheduled_root_error-right".into(),
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let trigger=Event::new("error-right-trigger".into(),"test-host".into(),TYPE_TOOL_OUTPUT.into(),"chat/schedule_due".into(),json!({"context_id":right.context_id,"session_id":right.session_id,"root_turn_id":right.root_turn_id}).as_object().unwrap().clone());
    store.append(trigger.clone()).await.unwrap();
    let trigger = store
        .query(QueryFilter {
            event_id: Some(trigger.id),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    let right_activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "error-right-activation".into(),
            agent_id: right.agent_id.clone(),
            context_id: right.context_id.clone(),
            session_id: right.session_id.clone(),
            initiating_principal_id: None,
            trigger_event_id: trigger.id,
            trigger_sequence: trigger.sequence.unwrap(),
            trigger_kind: "chat/schedule_due".into(),
            parent_activation_id: None,
            root_turn_id: right.root_turn_id.clone(),
        })
        .await
        .unwrap();
    let bus = Arc::new(InMemoryEventBus::new());
    let writer_store = store.clone();
    bus.subscribe_durable(
        "runtime/response_protocol_error".into(),
        Arc::new(move |event| {
            let store = writer_store.clone();
            Box::pin(async move { store.append(event).await })
        }),
    );
    let config = crate::config::OrchestratorConfig::default();
    let context_engine = Arc::new(
        ContextEngine::new(store.clone() as Arc<dyn EventStore>, config.clone())
            .with_session_store(store.clone() as Arc<dyn crate::memory::SessionStore>),
    );
    let orchestrator = Orchestrator::new_test_with_context_engine(
        bus,
        store.clone() as Arc<dyn EventStore>,
        None,
        store.clone() as Arc<dyn crate::memory::ActionGroupStore>,
        Arc::new(NeverCalledClient),
        Arc::new(Registry::new()),
        config,
        context_engine,
        Arc::new(TimerEngine::new(store.clone() as Arc<dyn TimerStore>)),
        None,
    )
    .unwrap();
    for (thread, activation) in [(&left, &left_activation), (&right, &right_activation)] {
        orchestrator
            .session_contexts
            .insert(thread.session_id.clone(), thread.context_id.clone());
        // These are trusted host route snapshots of the actual rows,
        // not model-reported identities. This test invokes the production
        // error publisher directly; it does not claim model validation.
        orchestrator.activation_routes.insert(
            activation.id.clone(),
            super::ActivationRoute {
                native_calls_allowed: false,
                return_binding: crate::session_io::response::ReturnBinding::new(
                    &thread.id,
                    thread.generation,
                    &activation.id,
                    !thread.response_annotations.is_off(),
                ),
                thread_id: thread.id.clone(),
                thread_generation: thread.generation,
                response_annotations: thread.response_annotations,
                activation_id: activation.id.clone(),
                root_turn_id: thread.root_turn_id.clone(),
                trigger_event_id: activation.trigger_event_id.clone(),
                trigger_sequence: activation.trigger_sequence,
                initiating_principal_id: activation.initiating_principal_id.clone(),
                context_snapshot_version: None,
                model_alias: "test".into(),
                explicit_model_alias: None,
                explicit_reasoning_effort: None,
                reasoning_effort: "provider_default".into(),
                context_token_budget: None,
                thread_kind: "execution",
                internal_child_handoff: false,
                returns_to_parent: false,
                inference_source: None,
                delivery_thread_ids: vec![],
            },
        );
    }
    futures_util::future::try_join_all((0..64).map(|index| {
        let orchestrator = orchestrator.clone();
        let (session, attempt) = if index % 2 == 0 {
            (left.session_id.clone(), left_activation.id.clone())
        } else {
            (right.session_id.clone(), right_activation.id.clone())
        };
        async move {
            let response = crate::llm::Response {
                content: format!("source-{index}"),
                tool_calls: vec![],
            };
            orchestrator
                .record_response_protocol_error(
                    &session,
                    &attempt,
                    index,
                    "invalid_wait",
                    &format!("reason-{index}"),
                    Some(&response),
                )
                .await
        }
    }))
    .await
    .unwrap();
    let events = store
        .query(QueryFilter {
            topic: Some("runtime/response_protocol_error".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(events.len(), 64);
    assert_eq!(
        events
            .iter()
            .map(|event| &event.id)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        64
    );
    for event in events {
        let suffix = event.id.strip_prefix("response_protocol_error_").unwrap();
        assert_eq!(suffix.len(), 32);
        assert!(suffix.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let index = event.payload["error_count"].as_u64().unwrap();
        let (thread, activation) = if index % 2 == 0 {
            (&left, &left_activation)
        } else {
            (&right, &right_activation)
        };
        assert_eq!(event.payload["context_id"], thread.context_id);
        assert_eq!(event.payload["session_id"], thread.session_id);
        assert_eq!(event.payload["thread_id"], thread.id);
        assert_eq!(event.payload["root_turn_id"], thread.root_turn_id);
        assert_eq!(event.payload["activation_id"], activation.id);
        assert_eq!(event.payload["thread_generation"], thread.generation);
        assert_eq!(
            event.payload["trigger_event_id"],
            activation.trigger_event_id
        );
        assert_eq!(
            event.payload["trigger_sequence"],
            activation.trigger_sequence
        );
        assert_eq!(event.payload["reason"], format!("reason-{index}"));
        assert_eq!(
            event.payload["response_content_preview"],
            format!("source-{index}")
        );
        assert_eq!(
            event.payload["response_content_chars"],
            format!("source-{index}").chars().count()
        );
        assert_eq!(event.payload["response_state"], "invalid_wait");
        assert_eq!(event.payload["response_tool_call_count"], 0);
        assert!(event.sequence.is_some());
    }
}

#[test]
fn closure_review_requires_a_durable_state_or_action_commit() {
    let plain = Some(TerminalDecision::Deliver("看起来已经完成".to_string()));
    let error = validate_objective_closure_review_response(true, plain)
        .expect_err("closure-review cannot terminate with an uncommitted narrative");
    assert!(error.contains("Runtime reports only"));
    assert!(error.contains("does not decide"));

    let silent = Some(TerminalDecision::NoReply(NoReplyMode::Silent));
    assert!(validate_objective_closure_review_response(true, silent).is_err());

    assert_eq!(
        validate_objective_closure_review_response(true, None),
        Ok(None),
        "a real tool or Objective control action satisfies the review boundary"
    );
    assert_eq!(
        validate_objective_closure_review_response(
            false,
            Some(TerminalDecision::Deliver("普通回复".to_string()))
        ),
        Ok(Some(TerminalDecision::Deliver("普通回复".to_string()))),
        "ordinary evaluations keep their existing terminal protocol"
    );
}

#[test]
fn final_reply_allows_only_the_bound_objective_control_action() {
    let objective_update = crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "objective-update-1".to_string(),
            r#type: "function".to_string(),
            func_name: "objective_update".to_string(),
            arguments: json!({
                "status": "completed",
                "reason": "验收证据满足"
            })
            .to_string(),
        }],
    };
    assert_eq!(
        validate_final_reply_response("final-reply", true, &objective_update, None),
        Ok(None)
    );
    assert!(validate_final_reply_response("final-reply", false, &objective_update, None).is_err());

    let physical_tool = crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "exec-1".to_string(),
            r#type: "function".to_string(),
            func_name: "exec".to_string(),
            arguments: json!({"command":"true"}).to_string(),
        }],
    };
    assert!(validate_final_reply_response("final-reply", true, &physical_tool, None).is_err());
    assert_eq!(
        validate_final_reply_response("work", true, &physical_tool, None),
        Ok(None)
    );

    assert!(completed_objective_update_call(&objective_update, false));
    assert!(validate_objective_completion_call(&objective_update, false).is_ok());
    let mut mixed_completion = objective_update.clone();
    mixed_completion.content = "提前写出的最终报告".to_string();
    assert!(validate_objective_completion_call(&mixed_completion, false).is_err());

    let final_text = Some(TerminalDecision::Deliver("完整最终报告".to_string()));
    assert_eq!(
        validate_final_reply_response(
            "objective-finalization",
            true,
            &crate::llm::Response {
                content: "完整最终报告".to_string(),
                tool_calls: Vec::new(),
            },
            final_text.clone(),
        ),
        Ok(final_text)
    );
    assert!(
        validate_final_reply_response("objective-finalization", true, &physical_tool, None,)
            .is_err()
    );
    assert!(validate_final_reply_response(
        "objective-finalization",
        true,
        &crate::llm::Response {
            content: String::new(),
            tool_calls: Vec::new(),
        },
        Some(TerminalDecision::NoReply(NoReplyMode::Wait {
            wait_secs: 60,
            explicitly_requested: false,
        })),
    )
    .is_err());
}

#[test]
fn schedule_receipt_allows_delivery_or_silence_but_no_work_or_new_wait() {
    let text = crate::llm::Response {
        content: "Scheduled; results pending".into(),
        tool_calls: vec![],
    };
    assert!(validate_final_reply_response(
        "schedule-receipt",
        true,
        &text,
        Some(TerminalDecision::Deliver(text.content.clone()))
    )
    .is_ok());
    assert!(validate_final_reply_response(
        "schedule-receipt",
        true,
        &text,
        Some(TerminalDecision::NoReply(NoReplyMode::Silent))
    )
    .is_ok());
    assert!(validate_final_reply_response(
        "schedule-receipt",
        true,
        &text,
        Some(TerminalDecision::NoReply(NoReplyMode::Wait {
            wait_secs: 1,
            explicitly_requested: true
        }))
    )
    .is_err());
    for name in [
        "exec",
        "eval",
        "context_tx",
        "thread_control",
        "schedule_tx",
        "objective_update",
    ] {
        let response = crate::llm::Response {
            content: String::new(),
            tool_calls: vec![crate::llm::ToolCallRepr {
                id: "forbidden".into(),
                r#type: "function".into(),
                func_name: name.into(),
                arguments: "{}".into(),
            }],
        };
        assert!(
            validate_final_reply_response("schedule-receipt", true, &response, None).is_err(),
            "{name}"
        );
    }
}

#[test]
fn critical_pressure_with_exhausted_maintenance_budget_forces_final_reply() {
    assert!(should_force_final_for_maintenance(
        "work", "critical", false
    ));
    assert!(!should_force_final_for_maintenance(
        "work", "warning", false
    ));
    assert!(!should_force_final_for_maintenance(
        "work", "critical", true
    ));
    assert!(!should_force_final_for_maintenance(
        "schedule-receipt",
        "critical",
        false
    ));
}

#[test]
fn critical_recovery_uses_a_separate_high_safety_budget() {
    assert!(critical_maintenance_transaction_available(6));
    assert!(critical_maintenance_transaction_available(255));
    assert!(!critical_maintenance_transaction_available(256));
}

#[test]
fn tool_call_activity_preview_is_structured_redacted_and_bounded() {
    let secret_call = crate::llm::ToolCallRepr {
        id: "exec-1".to_string(),
        r#type: "function".to_string(),
        func_name: "exec".to_string(),
        arguments: json!({
            "cmd": "run",
            "env": {
                "OPENAI_API_KEY": "local-secret",
                "max_tokens": 128000
            }
        })
        .to_string(),
    };
    let secret_preview = tool_call_activity_preview(&secret_call);
    let arguments = secret_preview["arguments"].as_str().unwrap();
    assert_eq!(secret_preview["name"], "exec");
    assert_eq!(secret_preview["truncated"], false);
    assert!(arguments.contains("[REDACTED]"));
    assert!(!arguments.contains("local-secret"));
    assert!(arguments.contains("max_tokens"));

    let long_call = crate::llm::ToolCallRepr {
        id: "write-1".to_string(),
        r#type: "function".to_string(),
        func_name: "write".to_string(),
        arguments: json!({"body": "x".repeat(5_000)}).to_string(),
    };
    let long_preview = tool_call_activity_preview(&long_call);
    assert_eq!(long_preview["truncated"], true);
    assert!(long_preview["arguments"]
        .as_str()
        .unwrap()
        .contains("argument preview truncated"));
}

#[test]
fn persisted_context_view_manifest_round_trips_and_malformed_data_fails_closed() {
    let manifest = ContextViewManifest::context_wide(
        "manifest-recovery-context",
        7,
        99,
        ["resident-event".to_string()],
        ["resident-frame".to_string()],
    );
    let persisted = Event::new(
        "call-manifest-recovery".to_string(),
        "Agent-Morphz".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        serde_json::Map::from_iter([("context_view_manifest".to_string(), json!(manifest))]),
    );
    assert_eq!(
        persisted_context_view_manifest(&persisted).unwrap(),
        Some(manifest)
    );

    let legacy = Event::new(
        "call-before-manifest".to_string(),
        "Agent-Morphz".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        serde_json::Map::new(),
    );
    assert_eq!(persisted_context_view_manifest(&legacy).unwrap(), None);

    let legacy_recall = Event::new(
        "call-before-manifest-with-recall".to_string(),
        "Agent-Morphz".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        serde_json::Map::from_iter([(
            "tool_calls".to_string(),
            json!([{"id":"recall-1","name":"recall","arguments":"{}"}]),
        )]),
    );
    let legacy_recall_error = persisted_context_view_manifest(&legacy_recall)
        .unwrap_err()
        .to_string();
    assert!(legacy_recall_error.contains("selected Recall without a Context View manifest"));
    assert!(legacy_recall_error.contains("call-before-manifest-with-recall"));

    for field in ["continuation_tool_calls", "transcript_tool_calls"] {
        let legacy_shape = Event::new(
            format!("call-before-manifest-{field}"),
            "Agent-Morphz".to_string(),
            crate::event::TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            serde_json::Map::from_iter([
                ("tool_calls".to_string(), json!([])),
                (
                    field.to_string(),
                    json!([{
                        "id": "recall-legacy-shape",
                        "function": {"name": "recall", "arguments": "{}"}
                    }]),
                ),
            ]),
        );
        let error = persisted_context_view_manifest(&legacy_shape)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("selected Recall without a Context View manifest"),
            "legacy field {field} must fail closed even when tool_calls exists but is empty: {error}"
        );
    }

    let malformed = Event::new(
        "call-corrupt-manifest".to_string(),
        "Agent-Morphz".to_string(),
        crate::event::TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        serde_json::Map::from_iter([(
            "context_view_manifest".to_string(),
            json!({"context_id": 17}),
        )]),
    );
    let error = persisted_context_view_manifest(&malformed)
        .unwrap_err()
        .to_string();
    assert!(error.contains("invalid Context View manifest"));
    assert!(error.contains("call-corrupt-manifest"));
}

#[test]
fn exec_results_expose_physical_facts_without_copying_output_fields() {
    let mut payload = serde_json::Map::new();
    extend_exec_output_facts(
        &mut payload,
        &json!({
            "kind":"exec_result",
            "execution":"completed",
            "process_status":"failed",
            "exit_code":7,
            "effective_boundary":{"network_enabled":false},
            "artifact_path":"/tmp/task.log",
            "output":"boom"
        })
        .to_string(),
    );
    assert_eq!(payload["process_status"], "failed");
    assert_eq!(payload["exit_code"], 7);
    assert_eq!(payload["effective_boundary"]["network_enabled"], false);
    assert_eq!(payload["artifact_path"], "/tmp/task.log");
    assert!(!payload.contains_key("output"));
}

#[test]
fn model_visible_attachment_references_are_recursive_ordered_and_deduplicated() {
    let value = json!({
        "task": "inspect",
        "evidence": {
            "model_attachments": [
                {
                    "id": "attachment-a",
                    "sha256": "aaa",
                    "source_event_id": "output-1"
                },
                {
                    "id": "attachment-a",
                    "sha256": "aaa",
                    "source_event_id": "output-1"
                },
                {
                    "nested": {
                        "id": "attachment-b",
                        "sha256": "bbb",
                        "source_event_id": "output-2"
                    }
                }
            ]
        }
    });

    assert_eq!(
        model_visible_attachment_references(&value),
        vec![
            ModelVisibleAttachmentReference {
                id: "attachment-a".to_string(),
                sha256: "aaa".to_string(),
                source_event_id: "output-1".to_string(),
            },
            ModelVisibleAttachmentReference {
                id: "attachment-b".to_string(),
                sha256: "bbb".to_string(),
                source_event_id: "output-2".to_string(),
            },
        ]
    );
}

#[test]
fn action_group_recovery_rebuilds_the_exact_durable_barrier_route() {
    let now = chrono::Utc::now();
    let group = ActionGroupRecord {
        id: "group-recovery".to_string(),
        revision: 2,
        activation_id: "activation-recovery".to_string(),
        thread_id: "thread-recovery".to_string(),
        agent_id: "agent-recovery".to_string(),
        context_id: "context-recovery".to_string(),
        session_id: "session-recovery".to_string(),
        assistant_call_event_id: "call-attempt-recovery".to_string(),
        objective_id: Some("objective-recovery".to_string()),
        objective_evaluation_id: Some("evaluation-recovery".to_string()),
        objective_revision: Some(7),
        status: crate::memory::ActionGroupStatus::Running,
        member_count: 2,
        terminal_member_count: 1,
        created_at: now,
        updated_at: now,
        settled_at: None,
    };
    let selected = Event::new(
        "tool_calls_selected_attempt-recovery".to_string(),
        "test".to_string(),
        "runtime_control".to_string(),
        "runtime/tool_calls_selected".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(group.context_id)),
            ("session_id".to_string(), json!(group.session_id)),
            ("activation_id".to_string(), json!(group.activation_id)),
            ("thread_id".to_string(), json!(group.thread_id)),
            ("root_turn_id".to_string(), json!("root-recovery")),
            ("trigger_event_id".to_string(), json!("trigger-recovery")),
            ("trigger_sequence".to_string(), json!(11)),
            ("principal_id".to_string(), json!("principal-recovery")),
        ]),
    );
    let settled = recovered_action_group_settled_event(&group, &selected, "direct_signal").unwrap();
    assert_eq!(settled.id, "action_group_settled_group-recovery");
    assert_eq!(settled.payload["action_group_id"], group.id);
    assert_eq!(settled.payload["thread_id"], group.thread_id);
    assert_eq!(settled.payload["wake_policy"], "direct_signal");
    assert_eq!(settled.payload["objective_revision"], 7);
    let mut selected = selected;
    let binding = crate::objective::ActiveObjectiveEvaluation {
        objective_id: "objective-recovery".into(),
        evaluation_id: "evaluation-recovery".into(),
        revision: 7,
        started_at: now,
        pending_dependency_id: Some("exact-interrupted-wait".into()),
    };
    binding.stamp_route(&mut selected.payload);
    let recovered =
        recovered_action_group_settled_event(&group, &selected, "direct_signal").unwrap();
    assert_eq!(
        crate::objective::ActiveObjectiveEvaluation::from_event(&recovered),
        Some(binding)
    );
    selected
        .payload
        .insert("objective_evaluation_id".into(), json!("stale-evaluation"));
    assert!(recovered_action_group_settled_event(&group, &selected, "direct_signal").is_err());
}

#[tokio::test]
async fn action_group_recovery_converges_from_durable_member_results_without_restart() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("group-recovery.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let context_engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        crate::config::OrchestratorConfig::default(),
    );
    let group_id = "group-live-recovery";
    let activation_id = "activation-live-recovery";
    let context_id = "context-live-recovery";
    let session_id = "session-live-recovery";
    let thread_id = "thread-live-recovery";
    store
        .create_agent_bundle(
            NewAgent {
                id: "agent-live-recovery".to_string(),
                title: "Recovery Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "agent-live-recovery".to_string(),
                title: "Recovery Context".to_string(),
            },
            NewSession {
                id: session_id.to_string(),
                agent_id: "agent-live-recovery".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "Recovery Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    let selected = Event::new(
        "tool_calls_selected_attempt-live-recovery".to_string(),
        "test".to_string(),
        "runtime_control".to_string(),
        "runtime/tool_calls_selected".to_string(),
        serde_json::Map::from_iter([
            ("context_id".to_string(), json!(context_id)),
            ("session_id".to_string(), json!(session_id)),
            ("activation_id".to_string(), json!(activation_id)),
            ("thread_id".to_string(), json!(thread_id)),
            ("root_turn_id".to_string(), json!("root-live-recovery")),
            (
                "trigger_event_id".to_string(),
                json!("trigger-live-recovery"),
            ),
            ("trigger_sequence".to_string(), json!(17)),
            ("action_group_wake_policy".to_string(), json!("none")),
        ]),
    );
    store.append(selected.clone()).await.unwrap();
    let selected_sequence = store
        .query(QueryFilter {
            event_id: Some(selected.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()[0]
        .sequence
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: ResponseAnnotationProtocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.to_string(),
            agent_id: "agent-live-recovery".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            root_turn_id: "root-live-recovery".to_string(),
            kind: ThreadKind::Execution,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    store
        .ensure_thread_activation(NewThreadActivation {
            id: activation_id.to_string(),
            agent_id: "agent-live-recovery".to_string(),
            context_id: context_id.to_string(),
            session_id: session_id.to_string(),
            initiating_principal_id: None,
            trigger_event_id: selected.id.clone(),
            trigger_sequence: selected_sequence,
            trigger_kind: selected.topic.clone(),
            parent_activation_id: None,
            root_turn_id: "root-live-recovery".to_string(),
        })
        .await
        .unwrap();
    store
        .append(Event::new(
            "call_attempt-live-recovery".to_string(),
            "test".to_string(),
            crate::event::TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            serde_json::Map::from_iter([
                ("context_id".to_string(), json!(context_id)),
                ("session_id".to_string(), json!(session_id)),
                ("activation_id".to_string(), json!(activation_id)),
                ("thread_id".to_string(), json!(thread_id)),
            ]),
        ))
        .await
        .unwrap();
    let group = store
        .create_action_group(
            NewActionGroup {
                id: group_id.to_string(),
                activation_id: activation_id.to_string(),
                thread_id: thread_id.to_string(),
                agent_id: "agent-live-recovery".to_string(),
                context_id: context_id.to_string(),
                session_id: session_id.to_string(),
                assistant_call_event_id: "call_attempt-live-recovery".to_string(),
                objective_id: None,
                objective_evaluation_id: None,
                objective_revision: None,
            },
            vec![
                NewActionGroupMember {
                    ordinal: 0,
                    tool_call_id: "call-a".to_string(),
                    tool_name: "read".to_string(),
                    execution_job_id: None,
                },
                NewActionGroupMember {
                    ordinal: 1,
                    tool_call_id: "call-b".to_string(),
                    tool_name: "search".to_string(),
                    execution_job_id: None,
                },
            ],
        )
        .await
        .unwrap();
    for tool_call_id in ["call-a", "call-b"] {
        store
            .append(Event::new(
                format!("output_{activation_id}_{tool_call_id}"),
                "test".to_string(),
                TYPE_TOOL_OUTPUT.to_string(),
                "chat/tool_output".to_string(),
                serde_json::Map::from_iter([
                    ("context_id".to_string(), json!(context_id)),
                    ("action_group_id".to_string(), json!(group_id)),
                    ("tool_call_id".to_string(), json!(tool_call_id)),
                    ("tool_status".to_string(), json!("success")),
                ]),
            ))
            .await
            .unwrap();
    }

    assert_eq!(
        recover_action_group_from_durable_events(&context_engine, &group, store.as_ref(),)
            .await
            .unwrap(),
        2
    );
    let recovered = store.get_action_group(group_id).await.unwrap().unwrap();
    assert_eq!(recovered.status, ActionGroupStatus::Settled);
    assert_eq!(recovered.terminal_member_count, 2);
    assert_eq!(
        recover_action_group_from_durable_events(&context_engine, &recovered, store.as_ref(),)
            .await
            .unwrap(),
        0,
        "convergence replay must be idempotent"
    );
}

#[test]
fn deferring_a_warning_keeps_the_window_and_user_text_and_never_hides_critical() {
    for level in ["warning", "critical"] {
        let base = format!("(context (protocol (version 35)) (evaluation-profile none) (inbox) (observation-state) (mind (frame (id f1) (note \"(level warning)\"))) (session-directory) (kernel (context-pressure (level {level}) (hard-limit 262144))) (evaluation-environment) (evaluate (root-input test)))");
        for defer in [true, false] {
            let message = super::super::prompts::compose_scheduled_context_message(
                "Runtime Context:",
                &base,
                EvaluationContextOverlay::default(),
                defer,
            )
            .unwrap();
            let text = crate::llm::model_visible_message_text(&message);
            assert!(text.contains("(context-window (hard-limit 262144))"));
            assert!(text.contains("(level warning)"));
            assert_eq!(
                text.contains(&format!("(context-pressure (level {level})")),
                !defer || level == "critical"
            );
        }
    }
}

#[test]
fn large_mind_emits_candidate_boundary_and_preserves_prefix_on_return_binding_replace() {
    let prefix = "Runtime Context:";
    let long_fact = "shared-memory-entry ".repeat(80);
    let base = format!(
        "(context (protocol (version 35)) (evaluation-profile none) (inbox (observation (ref @e1) (seq 1))) (observation-state) (mind (frame (id f1) (note \"{long_fact}\"))) (session-directory) (kernel) (evaluation-environment) (evaluate (root-input test)))"
    );
    let mut binding =
        crate::session_io::response::ReturnBinding::new("thread-1", 1, "eval-1", true);
    let msg = compose_segmented_context_message(
        prefix,
        &base,
        EvaluationContextOverlay {
            return_binding: Some(&binding),
            runtime_directive: Some(("work", "continue")),
            ..Default::default()
        },
    )
    .unwrap();
    let segmented = segmented_model_text(&msg).unwrap();
    assert_eq!(segmented.parts.len(), 5);
    assert!(segmented.parts[3].cache_boundary_candidate_after);
    assert!(!segmented.parts[3].cache_boundary_after);
    assert!(segmented.parts[3].text.contains("(mind (frame (id f1)"));
    assert!(segmented.parts[4].text.starts_with(" (session-directory)"));

    binding.annotation_observation_refs = vec!["@e1".into()];
    let replaced = super::replace_context_return_binding(&msg, prefix, &binding).unwrap();
    let after = segmented_model_text(&replaced).unwrap();
    assert_eq!(&segmented.parts[..4], &after.parts[..4]);
    assert!(after.parts[4]
        .text
        .contains("(annotation_observation_refs @e1)"));
    assert!(after.parts[4].text.starts_with(" (session-directory)"));
    assert!(crate::sexpr::parse(
        model_visible_message_text(&replaced)
            .strip_prefix(&format!("{prefix}\n"))
            .unwrap()
    )
    .is_ok());
}

#[test]
fn chat_posture_prompt_and_protocol_preserve_memory_contracts_and_morph_primitive() {
    let chat_prompt = semantic_sexpr_vm_chat_system_prompt();
    let work_prompt = semantic_sexpr_vm_system_prompt();
    assert!(crate::sexpr::parse(chat_prompt).is_ok());
    assert!(chat_prompt.len() * 2 < work_prompt.len());
    assert!(!chat_prompt.contains("layer-1-work"));
    assert!(chat_prompt.contains("layer-0-chat"));
    assert!(chat_prompt.contains("morph"));
    assert!(chat_prompt.contains("context_tx"));
    assert!(chat_prompt.contains("recall"));
    assert!(chat_prompt.contains("runtime-contracts"));

    let morph_tool = morph_tool_definition();
    assert_eq!(morph_tool.name, MORPH_TOOL_NAME);
    let native_wrapped =
        crate::session_io::native::model_tools(&[morph_tool, no_reply_tool_definition()]).unwrap();
    let native_morph = native_wrapped
        .iter()
        .find(|tool| tool.name == MORPH_TOOL_NAME)
        .unwrap();
    assert!(native_morph.parameters["properties"]["_morphz"].is_null());
    let native_no_reply = native_wrapped
        .iter()
        .find(|tool| tool.name == NO_REPLY_TOOL_NAME)
        .unwrap();
    assert!(native_no_reply.parameters["properties"]["_morphz"].is_object());

    let valid_morph = crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "call_morph_1".into(),
            r#type: "function".into(),
            func_name: MORPH_TOOL_NAME.into(),
            arguments: r#"{"to":"work","reason":"need to read Cargo.toml"}"#.into(),
        }],
    };
    assert_eq!(
        classify_morph_call(&valid_morph, true).unwrap(),
        Some("need to read Cargo.toml".to_string())
    );

    let mut annotated = valid_morph.clone();
    for execution in [
        json!({"title":"Inspect","progress":"Reading"}),
        json!("Reading"),
    ] {
        annotated.tool_calls[0].arguments=json!({"to":"work","reason":"read","_morphz":{"intent":"inspect","execution":execution}}).to_string();
        assert_eq!(
            classify_morph_call(&annotated, true).unwrap().as_deref(),
            Some("read")
        );
        assert!(classify_morph_call(&annotated, false).is_err());
    }
    for bad in [
        r#"{"to":"work","reason":"read","exec":"command","_morphz":{}}"#,
        r#"{"to":"work","reason":"read","_morphz":{"actions":[]}}"#,
        r#"{"to":"work","reason":"read","_morphz":{"execution":{"tool":"read"}}}"#,
        r#"{"to":"chat","reason":"read","_morphz":{"intent":"inspect"}}"#,
        r#"{"to":"chat","to":"work","reason":"read"}"#,
    ] {
        annotated.tool_calls[0].arguments = bad.into();
        assert!(classify_morph_call(&annotated, true).is_err());
    }
    let invalid_json_morph = crate::llm::Response {
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "call_morph_bad".into(),
            r#type: "function".into(),
            func_name: MORPH_TOOL_NAME.into(),
            arguments: "{not json".into(),
        }],
        ..valid_morph.clone()
    };
    assert!(classify_morph_call(&invalid_json_morph, true).is_err());

    let empty_reason_morph = crate::llm::Response {
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: "call_morph_empty".into(),
            r#type: "function".into(),
            func_name: MORPH_TOOL_NAME.into(),
            arguments: r#"{"to":"work","reason":"   "}"#.into(),
        }],
        ..valid_morph
    };
    assert!(classify_morph_call(&empty_reason_morph, true).is_err());

    let base_context = "(context (protocol (version 35) (objective-contract (creation old))) (evaluation-profile none) (inbox (observation (ref @e1) (seq 1))) (observation-state) (mind) (session-directory) (kernel (context ctx-1) (execution-targets (target local)) (frame-retirement-policy (clock cognitive-activity) (cooling-ticks 8)) (in-flight-activations 0) (thread-scheduler (threads (thread (id t1) (kind dialogue_turn) (status settled)))) (session-working-set (excluded (archived 0) (retired 0) (isolated 0) (outside-window 0) (over-count 0) (token-budget 0))) (cognitive-clock (tick 1))) (application-format-definitions (format-definition (ref r1) (format (id \"morphz.chat\")))) (evaluation-environment) (evaluate (root-input test)))";
    let chat_context = compose_context_encoding(
        base_context,
        EvaluationContextOverlay {
            omit_language_card: true,
            posture: SessionPosture::Chat,
            ..Default::default()
        },
    )
    .unwrap();
    let work_context = compose_context_encoding(
        base_context,
        EvaluationContextOverlay {
            omit_language_card: true,
            posture: SessionPosture::Work,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(chat_context.contains("(context-tx-contract"));
    assert!(chat_context.contains("(morph (rule"));
    assert!(!chat_context.contains("(objective-contract"));
    assert!(!chat_context.contains("(skill-discovery-contract"));
    assert!(!chat_context.contains("(execution-targets"));
    assert!(!chat_context.contains("(frame-retirement-policy (clock"));
    assert!(!chat_context.contains("(in-flight-activations 0)"));
    assert!(!chat_context.contains("(thread-scheduler"));
    for state in [
        "(delivery pending)",
        "(delivery deferred)",
        "(result undelivered)",
    ] {
        let outstanding = base_context.replace("(status settled)", state);
        assert!(compose_context_encoding(
            &outstanding,
            EvaluationContextOverlay {
                omit_language_card: true,
                posture: SessionPosture::Chat,
                ..Default::default()
            }
        )
        .unwrap()
        .contains(state));
    }
    assert!(!chat_context.contains("(session-working-set"));
    assert!(!chat_context.contains("(application-format-definitions"));
    let custom = base_context.replace(
        "(format (id \"morphz.chat\"))",
        "(format (id \"notes\")) (description \"morphz.chat\")",
    );
    let custom_chat = compose_context_encoding(
        &custom,
        EvaluationContextOverlay {
            omit_language_card: true,
            posture: SessionPosture::Chat,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(custom_chat.contains("(application-format-definitions"));
    assert!(work_context.contains("(objective-contract"));
    assert!(work_context.contains("(execution-targets"));
    assert!(work_context.contains("(thread-scheduler"));
    assert!(work_context.contains("(session-working-set"));
    assert!(work_context.contains("(application-format-definitions"));

    let isolated_context = "(context (protocol (version 35)) (evaluation-profile none) (inbox) (observation-state) (mind) (session-directory) (kernel (context ctx-1) (session-working-set (excluded (archived 0) (retired 0) (isolated 1) (outside-window 0) (over-count 0) (token-budget 0)))) (evaluation-environment) (evaluate (root-input test)))";
    let isolated_chat = compose_context_encoding(
        isolated_context,
        EvaluationContextOverlay {
            omit_language_card: true,
            posture: SessionPosture::Chat,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(isolated_chat.contains("(isolated 1)"));
}

#[test]
fn round7_stamp_response_annotation_route_sets_visibility_and_thread_kind() {
    let mut public_route = crate::orchestrator::orchestrator::ActivationRoute {
        return_binding: crate::session_io::response::ReturnBinding::new(
            "thread-1", 2, "act-1", false,
        ),
        native_calls_allowed: true,
        thread_id: "thread-1".to_string(),
        thread_generation: 2,
        response_annotations: crate::response_annotations::Protocol::Off,
        activation_id: "act-1".to_string(),
        root_turn_id: "root-1".to_string(),
        trigger_event_id: "trig-1".to_string(),
        trigger_sequence: 10,
        initiating_principal_id: None,
        context_snapshot_version: None,
        model_alias: "m".to_string(),
        explicit_model_alias: None,
        explicit_reasoning_effort: None,
        reasoning_effort: "provider_default".to_string(),
        context_token_budget: None,
        thread_kind: "dialogue_turn",
        internal_child_handoff: false,
        returns_to_parent: false,
        inference_source: None,
        delivery_thread_ids: Vec::new(),
    };
    let mut public_payload = serde_json::Map::new();
    crate::orchestrator::orchestrator::prompts::stamp_response_annotation_route(
        &mut public_payload,
        &public_route,
    );
    assert_eq!(
        public_payload
            .get("thread_kind")
            .and_then(serde_json::Value::as_str),
        Some("dialogue_turn")
    );
    assert_eq!(
        public_payload
            .get("model_output_visibility")
            .and_then(serde_json::Value::as_str),
        Some("public")
    );

    public_route.thread_kind = "execution";
    public_route.internal_child_handoff = true;
    let mut internal_payload = serde_json::Map::new();
    crate::orchestrator::orchestrator::prompts::stamp_response_annotation_route(
        &mut internal_payload,
        &public_route,
    );
    assert_eq!(
        internal_payload
            .get("thread_kind")
            .and_then(serde_json::Value::as_str),
        Some("execution")
    );
    assert_eq!(
        internal_payload
            .get("model_output_visibility")
            .and_then(serde_json::Value::as_str),
        Some("internal")
    );
}

#[test]
fn round8_thread_lifecycle_and_cancelled_tool_output_preserve_visibility_and_thread_kind() {
    let now = chrono::Utc::now();
    let plan_thread = crate::memory::ThreadRecord {
        response_annotations: crate::response_annotations::Protocol::Off,
        model_alias: None,
        reasoning_effort: None,
        id: "thread-plan-r8".to_string(),
        revision: 1,
        generation: 1,
        agent_id: "agent-1".to_string(),
        context_id: "ctx-1".to_string(),
        session_id: "sess-1".to_string(),
        initiating_principal_id: None,
        root_turn_id: "root-1".to_string(),
        kind: crate::memory::ThreadKind::Execution,
        lifecycle: crate::memory::ThreadLifecycle::Open,
        control_state: crate::memory::ThreadControlState::Active,
        executor_kind: "plan_infer".to_string(),
        executor_id: Some("plan".to_string()),
        target_id: None,
        supervision: crate::memory::ThreadSupervision::legacy(),
        result_text: None,
        result_event_id: None,
        delivery_status: crate::memory::DeliveryStatus::Pending,
        delivery_event_id: None,
        created_at: now,
        updated_at: now,
    };

    let superseded =
        crate::memory::thread_supersede_event(&plan_thread, "new intent", "reason", "User");
    assert_eq!(
        superseded
            .payload
            .get("thread_kind")
            .and_then(serde_json::Value::as_str),
        Some("execution")
    );
    assert_eq!(
        superseded
            .payload
            .get("model_output_visibility")
            .and_then(serde_json::Value::as_str),
        Some("internal")
    );

    let mut child_thread = plan_thread.clone();
    child_thread.id = "thread-child-r8".to_string();
    child_thread.supervision.supervisor_kind = crate::memory::ThreadSupervisorKind::Thread;
    child_thread.supervision.supervisor_id = Some(plan_thread.id.clone());
    let outcome = crate::memory::ThreadOutcomeRecord {
        id: "outcome-r8".to_string(),
        thread_id: child_thread.id.clone(),
        thread_generation: child_thread.generation,
        root_turn_id: child_thread.root_turn_id.clone(),
        activation_id: "act-child-r8".to_string(),
        session_id: child_thread.session_id.clone(),
        terminal_kind: crate::memory::ThreadLifecycle::Failed,
        disposition: "failed".to_string(),
        summary: Some("child failed".to_string()),
        result_event_id: "evt-child-r8".to_string(),
        artifact_refs: Vec::new(),
        evidence_refs: Vec::new(),
        check_results: serde_json::json!([]),
        unresolved_failures: Vec::new(),
        terminal_event_sequence: None,
        created_at: now,
        delivered_at: None,
    };
    let barrier =
        crate::memory::thread_terminal_barrier_event(&child_thread, &outcome, Some(&plan_thread))
            .unwrap()
            .unwrap();
    assert_eq!(
        barrier
            .payload
            .get("thread_kind")
            .and_then(serde_json::Value::as_str),
        Some("execution")
    );
    assert_eq!(
        barrier
            .payload
            .get("model_output_visibility")
            .and_then(serde_json::Value::as_str),
        Some("internal")
    );

    let job = crate::memory::ExecutionJobRecord {
        id: "job-r8".to_string(),
        revision: 1,
        activation_id: "act-r8".to_string(),
        thread_id: plan_thread.id.clone(),
        agent_id: "agent-1".to_string(),
        context_id: "ctx-1".to_string(),
        session_id: "sess-1".to_string(),
        initiating_principal_id: None,
        target_id: "local".to_string(),
        tool_call_id: "call-r8".to_string(),
        tool_name: "exec".to_string(),
        request: serde_json::json!({}),
        status: crate::memory::ExecutionJobStatus::Queued,
        retry_safety: crate::memory::ExecutionRetrySafety::AtMostOnce,
        claimed_by: None,
        claim_token: None,
        lease_expires_at: None,
        heartbeat_at: None,
        approval_ref: None,
        side_effect_started_at: None,
        cancel_requested_at: None,
        cancel_reason: None,
        progress_ref: None,
        checkpoint_generation: None,
        checkpoint_due_at: None,
        result_event_id: None,
        result_refs: Vec::new(),
        error: None,
        exit_code: None,
        created_at: now,
        started_at: None,
        updated_at: now,
        finished_at: None,
    };
    let cancelled_tool =
        crate::orchestrator::orchestrator::helpers_and_vm::unstarted_cancelled_tool_output(
            &job,
            Some(&plan_thread),
            "cancelled",
        );
    assert_eq!(
        cancelled_tool
            .payload
            .get("thread_kind")
            .and_then(serde_json::Value::as_str),
        Some("execution")
    );
    assert_eq!(
        cancelled_tool
            .payload
            .get("model_output_visibility")
            .and_then(serde_json::Value::as_str),
        Some("internal")
    );
}
