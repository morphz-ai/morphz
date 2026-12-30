use super::*;

#[test]
fn context_tx_contract_states_the_delivery_fence_in_work_and_chat() {
    use crate::orchestrator::context::render::{
        render_chat_protocol, render_protocol_with_options,
    };

    for card in [false, true] {
        for protocol in [
            render_protocol_with_options(card),
            render_chat_protocol(card),
        ] {
            let policy = protocol
                .get_path(&["context-tx-contract", "frame-retirement-policy"])
                .unwrap();
            let guard = policy.get_path(&["root-input"]).unwrap().to_string();
            assert!(guard.contains("current root-input is a valid source"));
            assert!(guard.contains("rejects the entire transaction"));
            assert!(guard.contains("even when paired with a reply"));
            assert_eq!(
                policy
                    .get_path(&["observation-retire"])
                    .unwrap()
                    .to_string(),
                "immediate"
            );
        }
    }
}

#[test]
fn stale_revise_of_unchanged_frame_is_rebased() {
    let state = MindState {
        version: 7,
        frames: vec![
            ContextFrame {
                id: "mine".to_string(),
                body: "(status old)".to_string(),
                sources: Vec::new(),
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 2,
                updated_version: 2,
            },
            ContextFrame {
                id: "other".to_string(),
                body: "(status concurrent)".to_string(),
                sources: Vec::new(),
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 7,
                updated_version: 7,
            },
        ],
        ..Default::default()
    };
    let mut tx =
        parse_transaction("(context-tx (base-version 6) (revise mine (status new)))").unwrap();

    rebase_stale_context_transaction(&state, &mut tx).unwrap();
    let (next, _) = apply_parsed_transaction(&state, &tx, &HashSet::new()).unwrap();
    let mine = next.frames.iter().find(|frame| frame.id == "mine").unwrap();
    assert_eq!(mine.revision, 2);
    assert_eq!(mine.body, "(status new)");
}

#[test]
fn stale_revise_of_changed_frame_is_a_semantic_conflict() {
    let state = MindState {
        version: 7,
        frames: vec![ContextFrame {
            id: "shared".to_string(),
            body: "(status concurrent-update)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 3,
            created_version: 2,
            updated_version: 7,
        }],
        ..Default::default()
    };
    let mut tx =
        parse_transaction("(context-tx (base-version 6) (revise shared (status mine)))").unwrap();

    let error = rebase_stale_context_transaction(&state, &mut tx).unwrap_err();
    assert!(error.contains("Frame MVCC conflict"));
    assert!(error.contains("shared"));
    assert_eq!(tx.base_version, 6);
}

#[test]
fn stale_lifecycle_operation_rebases_when_its_target_is_unchanged() {
    let state = MindState {
        version: 7,
        frames: vec![ContextFrame {
            id: "shared".to_string(),
            body: "(status current)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 2,
            updated_version: 2,
        }],
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            ..Default::default()
        },
        ..Default::default()
    };
    let mut tx =
        parse_transaction("(context-tx (base-version 6) (reason cleanup) (retire shared))")
            .unwrap();

    rebase_stale_context_transaction(&state, &mut tx).unwrap();
    assert_eq!(tx.base_version, 7);
    let (next, _) = apply_parsed_transaction(&state, &tx, &HashSet::new()).unwrap();
    assert!(next.retired.contains("shared"));
}

#[test]
fn stale_protect_cannot_acquire_a_frame_created_after_its_read_version() {
    let created = planned_test_transaction(
        &MindState::default(),
        "(context-tx (base-version 0) (create concurrent (fact 1)))",
        &HashSet::new(),
    );
    let mut stale =
        parse_transaction("(context-tx (base-version 0) (protect concurrent))").unwrap();
    rebase_stale_context_transaction(&created.next, &mut stale)
        .expect_err("another transaction created the target after the initiating View");
    assert_eq!(stale.base_version, 0);
    let mut local =
        parse_transaction("(context-tx (base-version 0) (create local (fact 2)) (protect local))")
            .unwrap();
    rebase_stale_context_transaction(&created.next, &mut local).unwrap();
    let (next, _) = apply_parsed_transaction(&created.next, &local, &HashSet::new()).unwrap();
    assert!(next.protected.contains("local"));
}

#[test]
fn stale_lifecycle_operation_conflicts_when_its_target_changed() {
    let state = MindState {
        version: 7,
        frames: vec![ContextFrame {
            id: "shared".to_string(),
            body: "(status current)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 2,
            updated_version: 2,
        }],
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            lifecycle_versions: BTreeMap::from([("shared".to_string(), 7)]),
            ..Default::default()
        },
        ..Default::default()
    };
    let mut tx =
        parse_transaction("(context-tx (base-version 6) (reason cleanup) (retire shared))")
            .unwrap();

    let error = rebase_stale_context_transaction(&state, &mut tx).unwrap_err();
    assert!(error.contains("Context lifecycle MVCC conflict"));
    assert!(error.contains("shared"));
    assert_eq!(tx.base_version, 6);
}

#[test]
fn stale_mixed_maintenance_transaction_rebases_atomically() {
    let state = MindState {
        version: 8,
        frames: vec![ContextFrame {
            id: "unrelated".to_string(),
            body: "(status concurrent)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 8,
            updated_version: 8,
        }],
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            ..Default::default()
        },
        ..Default::default()
    };
    let mut tx = parse_transaction(
        "(context-tx (base-version 7) (reason compact) \
         (derive active-task (from observation-1) (status active)) \
         (protect active-task) (retire observation-1))",
    )
    .unwrap();

    rebase_stale_context_transaction(&state, &mut tx).unwrap();
    let observations = HashSet::from(["observation-1".to_string()]);
    let (next, _) = apply_parsed_transaction(&state, &tx, &observations).unwrap();
    assert_eq!(next.version, 9);
    assert!(next.frames.iter().any(|frame| frame.id == "active-task"));
    assert!(next.protected.contains("active-task"));
    assert!(next.retired.contains("observation-1"));
}

#[test]
fn stale_relation_rebases_only_when_the_exact_edge_and_endpoints_are_unchanged() {
    let frames = ["subject", "object", "concurrent"]
        .into_iter()
        .map(|id| ContextFrame {
            id: id.to_string(),
            body: format!("(fact {id})"),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: if id == "concurrent" { 7 } else { 2 },
            updated_version: if id == "concurrent" { 7 } else { 2 },
        })
        .collect();
    let state = MindState {
        version: 7,
        frames,
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            ..Default::default()
        },
        ..Default::default()
    };
    let mut disjoint =
        parse_transaction("(context-tx (base-version 6) (relate subject supports object))")
            .unwrap();
    rebase_stale_context_transaction(&state, &mut disjoint).unwrap();
    let (related, _) = apply_parsed_transaction(&state, &disjoint, &HashSet::new()).unwrap();
    assert_eq!(related.relations.len(), 1);

    let key = relation_mutation_key("subject", "supports", "object");
    let mut changed = state;
    changed.mutation_clocks.relation_versions.insert(key, 7);
    let mut conflicting =
        parse_transaction("(context-tx (base-version 6) (relate subject supports object))")
            .unwrap();
    let error = rebase_stale_context_transaction(&changed, &mut conflicting).unwrap_err();
    assert!(error.contains("Relation MVCC conflict"));
}

#[test]
fn stale_frame_order_and_global_replacement_remain_semantic_conflicts() {
    let mut order_changed = MindState {
        version: 7,
        frames: vec![ContextFrame {
            id: "frame".to_string(),
            body: "(fact current)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 2,
            updated_version: 2,
        }],
        mutation_clocks: ContextMutationClocks {
            tracking_started_version: Some(0),
            frame_order_version: 7,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut place = parse_transaction("(context-tx (base-version 6) (place frame first))").unwrap();
    let error = rebase_stale_context_transaction(&order_changed, &mut place).unwrap_err();
    assert!(error.contains("Frame order MVCC conflict"));

    order_changed.mutation_clocks.frame_order_version = 2;
    order_changed.mutation_clocks.global_barrier_version = 7;
    let mut create =
        parse_transaction("(context-tx (base-version 6) (create new-frame (fact new)))").unwrap();
    let error = rebase_stale_context_transaction(&order_changed, &mut create).unwrap_err();
    assert!(error.contains("global-barrier conflict"));
}

#[test]
fn legacy_lifecycle_projection_requires_one_fresh_boundary() {
    let state = MindState {
        version: 7,
        frames: vec![ContextFrame {
            id: "legacy".to_string(),
            body: "(fact legacy)".to_string(),
            sources: Vec::new(),
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 2,
            updated_version: 2,
        }],
        ..Default::default()
    };
    let mut stale = parse_transaction("(context-tx (base-version 6) (protect legacy))").unwrap();
    let error = rebase_stale_context_transaction(&state, &mut stale).unwrap_err();
    assert!(error.contains("legacy Mind projection"));

    let exact = parse_transaction("(context-tx (base-version 7) (protect legacy))").unwrap();
    let (tracked, _) = apply_parsed_transaction(&state, &exact, &HashSet::new()).unwrap();
    assert_eq!(tracked.mutation_clocks.tracking_started_version, Some(7));
    assert_eq!(tracked.mutation_clocks.lifecycle_versions["legacy"], 8);
}

#[test]
fn legacy_replay_keeps_the_pre_clock_state_shape() {
    let tx = parse_transaction("(context-tx (base-version 0) (create legacy (fact old)))").unwrap();
    let (state, _) = apply_parsed_transaction_with_policy_and_provenance(
        &MindState::default(),
        &tx,
        &HashSet::new(),
        FrameRetirementPolicy::legacy_immediate(),
        &FrameFormationContext::default(),
        false,
    )
    .unwrap();
    assert_eq!(state.mutation_clocks, ContextMutationClocks::default());
    assert!(mind_state_hash_v34(&state).unwrap().is_some());
}

#[test]
fn canonical_transaction_replays_multilingual_body_atoms() {
    let input = r#"(context-tx (base-version 0) (reason "从案例 A 提炼可复用证据优先级策略，长期维护") (create EVIDENCE-AUTHORITY-BEFORE-RECENCY (context-body (strategy "判断相互冲突的证据时，按以下优先级排序：1) 明确取代关系（supersedes）最优先；2) 权威性与批准状态高于单纯到达顺序；3) 到达先后仅作为同权威同批准状态下的次要参考。") (applicability 适用于来源权威性或批准状态可明确区分的证据冲突场景。) (boundary 本策略不否定已批准的更新证据合法取代旧结论——当新证据同样获得同等或更高权威批准时，应采信新证据。权威与批准状态始终是核心判据，到达顺序仅在权威和批准状态均相当时才作为参考。) (non-absolute "不可将权威优先绝对化为'旧权威永远正确'；若新证据已获同等或更高批准，则取代有效。") (derived-from case-a-decision))))"#;
    let parsed = parse_transaction(input).unwrap();
    let canonical = render_parsed_transaction(&parsed);
    let replayed = parse_transaction(&canonical).unwrap();
    let (recorded, recorded_changes) =
        apply_parsed_transaction(&MindState::default(), &parsed, &HashSet::new()).unwrap();
    let (candidate, replayed_changes) =
        apply_parsed_transaction(&MindState::default(), &replayed, &HashSet::new()).unwrap();

    assert_eq!(recorded, candidate, "canonical={canonical}");
    assert_eq!(recorded_changes, replayed_changes);
}

#[test]
fn transaction_rejects_maintenance_operations_accidentally_nested_in_frame_body() {
    let error = parse_transaction(
        r#"(context-tx
            (base-version 7)
            (reason "critical maintenance")
            (derive compact-v2 (from compact-v1)
                (context-body
                    (context-body (status active))
                    (protect compact-v2)
                    (retire compact-v1 @e42))))"#,
    )
    .unwrap_err();

    assert!(error.contains("is nested inside"), "{error}");
    assert!(error.contains("context-tx top level"), "{error}");
}

#[test]
fn render_has_kernel_mind_and_inbox_without_fixed_cognitive_schema() {
    let mut state = MindState::default();
    state.frames.push(ContextFrame {
        id: "free-form".to_string(),
        body: "(whatever (the agent invents))".to_string(),
        sources: Vec::new(),
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 1,
        updated_version: 1,
    });
    state.frames.push(ContextFrame {
        id: "free-form-later".to_string(),
        body: "(whatever (must remain later))".to_string(),
        sources: Vec::new(),
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 1,
        updated_version: 1,
    });
    state.version = 1;
    let pressure = ContextPressure {
        level: "normal".to_string(),
        estimated_tokens: 10,
        token_source: default_context_token_source(),
        token_accuracy: default_context_token_accuracy(),
        token_scope: default_context_token_scope(),
        token_model: None,
        soft_limit: 100,
        hard_limit: 200,
        maintenance_reserve: 20,
        active_frames: 1,
        active_observations: 0,
    };
    let mut budget = TurnBudget {
        attempt: 1,
        context_transactions_used: 0,
        context_transactions_limit: 6,
        context_tx_available: true,
        phase: "work".to_string(),
    };
    let wake = WakeSignal {
        cause: "user-message".to_string(),
        event_id: Some("user:1".to_string()),
        tool_name: None,
        visible_in_inbox: true,
    };
    let references = ContextReferences {
        mind_source_names: Default::default(),
        alias_to_id: HashMap::from([("@e7".to_string(), "user:1".to_string())]),
        id_to_alias: HashMap::from([("user:1".to_string(), "@e7".to_string())]),
    };
    let observations = vec![ContextObservation {
        concurrent_assistant_reply: None,
        file_evidence: None,
        interrupted_assistant_reply: None,
        response_annotation_receipt: None,
        io_resources: Vec::new(),
        io_page: None,
        io_limits: None,
        io_message: None,
        io_format_binding: None,
        session_io: None,
        id: "user:1".to_string(),
        reference: "@e7".to_string(),
        session_id: Some("s1".to_string()),
        principal_id: Some("principal-default".to_string()),
        dispatch_mode: None,
        input_destination: None,
        response_disposition: None,
        sequence: 7,
        turn: 1,
        attempt: None,
        caused_by: None,
        kind: "user_message".to_string(),
        topic: "chat/user_message".to_string(),
        actor: "User".to_string(),
        timestamp: "2026-07-26T00:00:00Z".to_string(),
        preview: "先回答我".to_string(),
        truncated: false,
        representation: "full".to_string(),
        visible_chars: 4,
        total_chars: 4,
        retrievable: true,
        protected: true,
        tool_name: None,
        tool_status: None,
        output_empty: None,
        resource: None,
        freshness: ContextFreshness::default(),
        usage: ContextUsage::default(),
    }];
    let evaluation = ActivationFocus {
        activation_id: "work-current".to_string(),
        thread_id: Some("actual-test-thread".into()),
        session_id: "s1".to_string(),
        principal_id: None,
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "user:1".to_string(),
        root_event_id: "user:1".to_string(),
        root_input_format: None,
        thread_kind: "dialogue_turn".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "先回答我".to_string(),
        trigger_event_id: "user:1".to_string(),
        trigger_kind: "chat/user_message".to_string(),
        trigger_preview: "先回答我".to_string(),
        trigger_fallback_preview: None,
        signal_batch: vec![ActivationSignalFocus {
            event_id: "user:1".to_string(),
            kind: "chat/user_message".to_string(),
            sequence: 7,
        }],
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".to_string(),
        supervisor_id: Some("dialogue-router".to_string()),
        model_alias: Some("primary-route".to_string()),
    };
    let concurrent_activations = vec![ConcurrentActivationView {
        activation_id: "work-existing".to_string(),
        session_id: "s1".to_string(),
        root_turn_id: "user:old".to_string(),
        thread_kind: "execution".to_string(),
        thread_id: "user:old".to_string(),
        status: "running".to_string(),
        root_preview: "运行长任务".to_string(),
        pending_tools: vec!["exec".to_string()],
    }];
    let working_set = SessionWorkingSetView {
        active_window_secs: 86_400,
        max_sessions: 50,
        current_session_ids: vec!["s1".to_string()],
        full_session_ids: Vec::new(),
        metadata_only_session_ids: Vec::new(),
        excluded: SessionWorkingSetExclusions::default(),
        selection: "test".to_string(),
    };
    let cognitive_clock = ContextCognitiveClock {
        context_id: "context-1".to_string(),
        tick: 142,
        last_signal_batch_id: Some("work-current".to_string()),
        revision: 142,
    };
    let evaluation_model_policy = EvaluationModelPolicy {
        primary: "primary-route".to_string(),
        agent_allowed: vec!["primary-route".to_string(), "fast-route".to_string()],
    };
    let work_assignments = vec![WorkAssignmentRecord {
        id: "assignment-local-1".to_string(),
        kind: "cognitive_coordination/evaluation".to_string(),
        external_id: "assignment-wire-1".to_string(),
        agent_id: "agent-1".to_string(),
        context_id: "context-1".to_string(),
        session_id: "coord-eval-1".to_string(),
        role: "participant".to_string(),
        request_id: Some("request-1".to_string()),
        objective_id: Some("objective-1".to_string()),
        counterparty_id: Some("agent-remote".to_string()),
        summary: "Evaluate a distributed proposal".to_string(),
        input: serde_json::json!({"question": "Which proposal is stronger?"}),
        output: None,
        status: crate::memory::WorkAssignmentStatus::Running,
        status_reason: None,
        lease_expires_at: Utc::now() + chrono::Duration::minutes(1),
        revision: 1,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    }];
    // Maintenance sees only rows authorized in this page. No historical
    // event ID or deferred page may leak into diagnostics.
    let mut totals = ContextAttribution {
        estimated_total_tokens: 220_000,
        ..Default::default()
    };
    for (kind, id, estimated_tokens) in [
        ("observation", "user:1", 1_000),
        ("observation", "other-page", 2_000),
        ("frame", "free-form", 100_000),
        ("frame", "free-form-later", 90_000),
        ("mind_structure", "mind-structure", 500),
    ] {
        totals.components.push(ContextAttributionComponent {
            kind: kind.into(),
            id: id.into(),
            label: String::new(),
            weight_units: 0,
            estimated_tokens,
            share: 0.0,
        });
    }
    let mut measured = pressure.clone();
    measured.estimated_tokens = 220_000;
    measured.hard_limit = 262_144;
    measured.soft_limit = 209_716;
    measured.maintenance_reserve = 32_768;
    for level in ["normal", "notice", "warning", "critical"] {
        measured.level = level.into();
        let hint = super::super::space::estimate(
            &measured,
            &totals,
            &state,
            &observations,
            Some(&evaluation),
        );
        let audit = super::super::space::recorded_space(&measured, &totals, &state, &observations);
        if matches!(level, "normal" | "notice") {
            assert!(hint.is_none());
            assert!(audit.is_none());
            continue;
        }
        let audit = audit.unwrap();
        assert!(audit.partial);
        assert_eq!(
            (audit.total, audit.mind, audit.inbox),
            (220_000, 190_500, 3_000)
        );
        let encoded = serde_json::to_string(&audit).unwrap();
        assert!(!encoded.contains("free-form") && !encoded.contains("other-page"));
        let mut incomplete = totals.clone();
        incomplete.components.retain(|c| c.id != "free-form");
        assert!(
            super::super::space::recorded_space(&measured, &incomplete, &state, &observations)
                .is_none()
        );
        let hint = hint.unwrap().to_string();
        for expected in [
            "(mind 190500)",
            "(inbox 3000)",
            "(other 26500)",
            "(aim-if-safe 190056)",
            "(relief-to-aim 29944)",
            "(visible-older-unprotected-inbox 0)",
            "(inbox-page partial)",
            "(@e7 1000)",
            "(free-form 100000)",
        ] {
            assert!(hint.contains(expected), "{hint}");
        }
        assert!(!hint.contains("other-page") && !hint.contains("user:1"));
    }
    let rendered = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-1",
        active_session_id: "s1",
        active_principal_id: None,
        parent_session_id: None,
        sessions: &[],
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&evaluation),
        concurrent_activations: &concurrent_activations,
        background_tasks: &[],
        objectives: &[],
        work_assignments: &work_assignments,
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &evaluation_model_policy,
        capability_bindings: &[],
        cognitive_clock: &cognitive_clock,
        frame_retirement_cooling_ticks: 8,
        state: &state,
        observations: &observations,
        pressure: &pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &references,
    });
    let parsed = parse(&rendered).unwrap();
    assert_eq!(
        parsed.get_path(&["protocol", "version"]),
        Some(&SExpr::Atom(CONTEXT_PROTOCOL_VERSION.to_string()))
    );
    let chat = render_chat_protocol(false);
    for protocol in [parsed.get_path(&["protocol"]).unwrap(), &chat] {
        assert_eq!(
            protocol.get_path(&["layout-contract", "sole-entry"]),
            Some(&SExpr::Atom("evaluate".into()))
        );
        assert!(protocol
            .get_path(&["layout-contract", "physical-order"])
            .is_none());
        assert!(protocol
            .get_path(&["layout-contract", "prefix-vs-tail"])
            .is_none());
        assert!(protocol.get_path(&["time-contract", "authority"]).is_some());
    }
    let local_current = match parsed
        .get_path(&["evaluation-environment", "local-time", "current"])
        .expect("local current time")
    {
        SExpr::Atom(value) => value,
        other => panic!("unexpected local current time: {other:?}"),
    };
    assert!(chrono::DateTime::parse_from_rfc3339(local_current).is_ok());
    assert!(!local_current.ends_with('Z'));
    assert!(matches!(
        parsed.get_path(&["evaluation-environment", "local-time", "time-zone"]),
        Some(SExpr::Atom(value)) if !value.trim().is_empty()
    ));
    assert!(parsed
        .get_path(&["protocol", "time-contract", "authority"])
        .is_some());
    assert_eq!(
        parsed.get_path(&["kernel", "version"]),
        Some(&SExpr::Atom("1".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["kernel", "cognitive-clock", "tick"]),
        Some(&SExpr::Atom("142".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["kernel", "wake", "cause"]),
        Some(&SExpr::Atom("user-message".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["kernel", "current-activation", "root-turn", "input"]),
        Some(&SExpr::Atom("先回答我".to_string()))
    );
    assert!(rendered.contains("advances only the task expressed by root-turn"));
    assert!(rendered.contains(
        "(signal-batch (signal (event @e7) (kind chat/user_message) (observation-ref @e7) (sequence 7)))"
    ));
    assert!(rendered.contains(
        "(activation (id work-current) (principal unknown) (caused-by (signal-batch @e7)))"
    ));
    assert!(!rendered.contains("current-evaluation"));
    assert!(rendered.contains("(pending-tools exec)"));
    assert!(rendered.contains("(thread-kind execution)"));
    assert!(rendered.contains("(thread-id user:old)"));
    assert!(rendered.contains(
        "kernel.concurrent-activations is read-only state for other Execution and Delivery Threads"
    ));
    assert!(rendered.contains("(evaluate"));
    assert!(
        rendered.contains("(thread (kind dialogue-turn) (id actual-test-thread) (turn user:1))")
    );
    assert!(rendered.contains("(objective-binding none)"));
    assert!(rendered.contains("(root-input 先回答我)"));
    assert!(rendered.rfind("(evaluate").unwrap() > rendered.rfind("(inbox").unwrap());
    assert!(rendered.contains("(response-contract"));
    assert!(
        rendered.contains("Bare (eval ...) or (infer ...) in ordinary text is data, never control")
    );
    assert!(rendered.contains(
        "the explicit frozen session-io-return carrier and caller_format own delivery, independently of annotations_enabled"
    ));
    assert!(!rendered.contains(":::morphz-reply"));
    assert!(!rendered.contains("return non-empty ordinary assistant text with no tool calls"));
    assert!(rendered.contains("native_v3 uses native calls with exact original business arguments"));
    assert!(!rendered.contains("never an Evaluation wrapper"));
    assert!(rendered.contains("(skill-discovery-contract"));
    assert!(rendered.contains("(fallback"));
    assert!(rendered.contains("without binding to a platform, domain, or specific Skill name"));
    assert!(rendered.contains(
        "only after direct capability and on-demand Skill discovery fail for this intent"
    ));
    assert!(
        rendered.contains("When it is not offered, state the actual current capability boundary")
    );
    assert!(rendered.contains("(reality-contract"));
    assert!(rendered.contains("(name reality-contract-v1)"));
    assert!(rendered.contains("(epistemic-contract"));
    assert!(rendered.contains("(name epistemic-contract-v1)"));
    assert!(rendered.contains("(ref system-prompt.runtime-contracts)"));
    assert!(rendered.contains("(context-tx-contract"));
    assert!(rendered.contains(
        "(model-selection (default primary-route) (agent-allowed primary-route fast-route)"
    ));
    assert!(rendered.contains("(model primary-route)"));
    assert!(rendered.contains("(objective-contract"));
    assert!(rendered.contains("(work-assignments (assignment"));
    assert!(rendered.contains("(external-id assignment-wire-1)"));
    assert!(rendered.contains("(status running)"));
    assert!(rendered.contains("(execution-session coord-eval-1)"));
    assert!(rendered.contains("(lease-expires-at"));
    assert!(rendered.contains("(counterparty agent-remote)"));
    assert!(rendered.contains("objective_create"));
    assert!(rendered.contains("Runtime creates its ID and binds current Agent/Context/Session"));
    assert!(rendered.contains("(body-arity \"create derive revise one-or-more\")"));
    assert!(rendered.contains("(body-normalization"));
    assert!(rendered.contains("(revise-semantics"));
    assert!(rendered.contains("(checkpoint-policy"));
    assert!(rendered.contains("(source-placement"));
    assert!(rendered.contains("(syntax \"(retire ID...)\")"));
    assert!(rendered.contains("(mind (frame"));
    assert!(
        rendered.find("(id free-form)").unwrap() < rendered.find("(id free-form-later)").unwrap(),
        "model-visible Mind must preserve authoritative Frame order for prefix caching",
    );
    assert!(rendered.contains("(inbox (observation (ref @e7)"));
    assert!(rendered.contains("(observation-state (state (ref @e7)"));
    assert!(!rendered.contains("todo_stack"));
    assert!(!rendered.contains("(maintenance-candidates"));
    assert!(!rendered.contains("discard-absorbed-observations-first"));
    assert!(rendered.contains("aim-if-safe is advisory"));
    assert!(rendered.contains("(frame-selection semantic-value-validity-usage-and-relations)"));
    assert!(rendered.contains("(frame-size-alone never-a-retirement-reason)"));
    assert!(parsed
        .get_path(&["kernel", "current-activation", "shared-state-boundary"])
        .is_none());
    assert!(parsed
        .get_path(&["kernel", "current-activation", "progress-query"])
        .is_none());
    assert!(parsed
        .get_path(&["kernel", "current-activation", "responsibility"])
        .is_none());
    assert!(parsed
        .get_path(&["kernel", "frame-retirement-policy", "clock"])
        .is_some());
    assert!(parsed
        .get_path(&["kernel", "frame-retirement-policy", "cooling-ticks"])
        .is_some());
    assert!(parsed
        .get_path(&["kernel", "frame-retirement-policy", "frame-size-alone"])
        .is_none());
    assert!(parsed
        .get_path(&["evaluation-environment", "model-selection", "contract"])
        .is_none());
    assert!(parsed
        .get_path(&["evaluation-environment", "local-time", "contract"])
        .is_none());
    assert!(parsed
        .get_path(&["protocol", "model-selection-contract", "rule"])
        .is_some());
    assert!(parsed
        .get_path(&[
            "protocol",
            "evaluation-responsibility-contract",
            "concurrent"
        ])
        .is_some());
    assert!(parsed
        .get_path(&[
            "protocol",
            "context-tx-contract",
            "frame-retirement-policy",
            "frame-size-alone"
        ])
        .is_some());
    let mind_text = parsed.get_path(&["mind"]).unwrap().to_string();
    assert!(!mind_text.contains("(protected false)"));
    assert!(!mind_text.contains("(lifecycle (state active))"));
    assert!(!mind_text.contains("(sources)"));
    assert!(
        mind_text.contains("(provenance"),
        "frame provenance must remain intact when default shell fields are omitted"
    );
    let compact_protocol =
        crate::orchestrator::context::render::render_protocol_with_options(false);
    assert!(compact_protocol.get_path(&["language-card"]).is_none());

    let mut warning_pressure = pressure.clone();
    warning_pressure.level = "warning".to_string();
    let warning = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-1",
        active_session_id: "s1",
        active_principal_id: None,
        parent_session_id: None,
        sessions: &[],
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&evaluation),
        concurrent_activations: &concurrent_activations,
        background_tasks: &[],
        objectives: &[],
        work_assignments: &work_assignments,
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &evaluation_model_policy,
        capability_bindings: &[],
        cognitive_clock: &cognitive_clock,
        frame_retirement_cooling_ticks: 8,
        state: &state,
        observations: &observations,
        pressure: &warning_pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &references,
    });
    assert!(warning.contains("(level warning)"));
    assert!(!warning.contains("(maintenance-candidates"));
    assert!(!warning.contains("active-token-cost-estimate"));

    assert!(rendered.starts_with("(context (protocol"));
    let top_level_names = match parse(&rendered).unwrap() {
        SExpr::List(items) => items
            .iter()
            .filter_map(|item| match item {
                SExpr::Atom(name) => Some(name.clone()),
                SExpr::List(values) => values.first().and_then(|value| match value {
                    SExpr::Atom(name) => Some(name.clone()),
                    _ => None,
                }),
            })
            .collect::<Vec<_>>(),
        _ => unreachable!(),
    };
    assert_eq!(
        top_level_names,
        vec![
            "context",
            "protocol",
            "evaluation-profile",
            "inbox",
            "observation-state",
            "mind",
            "session-directory",
            "kernel",
            "evaluation-environment",
            "evaluate",
        ]
    );
    let kernel_offset = rendered.find(" (kernel (context context-1)").unwrap();
    budget.attempt = 2;
    let changed = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-1",
        active_session_id: "s2",
        active_principal_id: None,
        parent_session_id: None,
        sessions: &[],
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&evaluation),
        concurrent_activations: &concurrent_activations,
        background_tasks: &[],
        objectives: &[],
        work_assignments: &work_assignments,
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &evaluation_model_policy,
        capability_bindings: &[],
        cognitive_clock: &cognitive_clock,
        frame_retirement_cooling_ticks: 8,
        state: &state,
        observations: &observations,
        pressure: &pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &references,
    });
    assert_ne!(rendered, changed);
    assert_eq!(
        &rendered[..kernel_offset],
        &changed[..changed.find(" (kernel (context context-1)").unwrap()],
        "ordinary active-session/turn changes must not invalidate the protocol + Inbox + observation-state + Mind + Session prefix",
    );

    let mut observations_with_new_projection_state = observations.clone();
    observations_with_new_projection_state[0].protected = false;
    observations_with_new_projection_state[0]
        .usage
        .recall_count_total = 1;
    let state_changed = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-1",
        active_session_id: "s1",
        active_principal_id: None,
        parent_session_id: None,
        sessions: &[],
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&evaluation),
        concurrent_activations: &concurrent_activations,
        background_tasks: &[],
        objectives: &[],
        work_assignments: &work_assignments,
        execution_targets: &[],
        evaluation_model_policy: &evaluation_model_policy,
        execution_target_access: &[],
        capability_bindings: &[],
        cognitive_clock: &cognitive_clock,
        frame_retirement_cooling_ticks: 8,
        state: &state,
        observations: &observations_with_new_projection_state,
        pressure: &pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &references,
    });
    let observation_state_offset = rendered.find(" (observation-state").unwrap();
    assert_eq!(
        &rendered[..observation_state_offset],
        &state_changed[..state_changed.find(" (observation-state").unwrap()],
        "mutable Observation projection metadata must not rewrite the append-mostly Inbox prefix",
    );
    assert_ne!(rendered, state_changed);
}

#[test]
fn render_context_exposes_session_and_active_model_route_distinct_from_runtime_default() {
    let now = Utc::now();
    let mut session = working_set_session("s1", now);
    session.model_alias = Some("deepseek-flash".to_string());
    let projected_sessions = vec![ProjectedSession {
        session,
        projection: SessionProjection::Full,
        principal_ids: vec!["user-1".to_string()],
        active_activation_ids: Vec::new(),
        active_objective_ids: Vec::new(),
    }];
    let working_set = SessionWorkingSetView {
        active_window_secs: 86_400,
        max_sessions: 8,
        current_session_ids: vec!["s1".to_string()],
        full_session_ids: Vec::new(),
        metadata_only_session_ids: Vec::new(),
        excluded: SessionWorkingSetExclusions::default(),
        selection: "test".to_string(),
    };
    let evaluation = ActivationFocus {
        activation_id: "work-model-route".to_string(),
        thread_id: Some("thread-1".into()),
        session_id: "s1".to_string(),
        principal_id: Some("user-1".to_string()),
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "user:1".to_string(),
        root_event_id: "user:1".to_string(),
        root_input_format: None,
        thread_kind: "dialogue_turn".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "check model".to_string(),
        trigger_event_id: "user:1".to_string(),
        trigger_kind: "chat/user_message".to_string(),
        trigger_preview: "check model".to_string(),
        trigger_fallback_preview: None,
        signal_batch: Vec::new(),
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".to_string(),
        supervisor_id: None,
        model_alias: Some("deepseek-flash".to_string()),
    };
    let policy = EvaluationModelPolicy {
        primary: "gpt-6.2-sol".to_string(),
        agent_allowed: vec!["gpt-6.2-sol".to_string()],
    };
    let pressure = ContextPressure {
        level: "normal".to_string(),
        estimated_tokens: 10,
        token_source: default_context_token_source(),
        token_accuracy: default_context_token_accuracy(),
        token_scope: default_context_token_scope(),
        token_model: Some("deepseek-flash".to_string()),
        soft_limit: 100,
        hard_limit: 200,
        maintenance_reserve: 20,
        active_frames: 0,
        active_observations: 0,
    };
    let budget = TurnBudget {
        attempt: 1,
        context_transactions_used: 0,
        context_transactions_limit: 6,
        context_tx_available: true,
        phase: "work".to_string(),
    };
    let wake = WakeSignal {
        cause: "user-message".to_string(),
        event_id: Some("user:1".to_string()),
        tool_name: None,
        visible_in_inbox: true,
    };
    let clock = ContextCognitiveClock {
        context_id: "context-test".to_string(),
        tick: 1,
        last_signal_batch_id: None,
        revision: 1,
    };
    let rendered = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-test",
        active_session_id: "s1",
        active_principal_id: Some("user-1"),
        parent_session_id: None,
        sessions: &projected_sessions,
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&evaluation),
        concurrent_activations: &[],
        background_tasks: &[],
        objectives: &[],
        work_assignments: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
        capability_bindings: &[],
        cognitive_clock: &clock,
        frame_retirement_cooling_ticks: 8,
        state: &MindState::default(),
        observations: &[],
        pressure: &pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &ContextReferences::default(),
    });
    let parsed = parse(&rendered).unwrap();
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "default"]),
        Some(&SExpr::Atom("gpt-6.2-sol".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "session-route"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "active-route"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["kernel", "current-activation", "model"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "agent-allowed"]),
        Some(&SExpr::Atom("gpt-6.2-sol".to_string()))
    );
    assert!(rendered.contains("(model deepseek-flash)"));

    // Inheriting Session (no model_alias) omits session-route and resolves active-route to Runtime primary.
    let inherited_sessions = vec![ProjectedSession {
        session: working_set_session("s1", now),
        projection: SessionProjection::Full,
        principal_ids: vec!["user-1".to_string()],
        active_activation_ids: Vec::new(),
        active_objective_ids: Vec::new(),
    }];
    let mut inherited_eval = evaluation.clone();
    inherited_eval.model_alias = None;
    let inherited_rendered = render_context(ContextRenderInput {
        attribution: None,
        local_clock: crate::local_time::LocalTimeSnapshot::capture(),
        custom: None,
        context_id: "context-test",
        active_session_id: "s1",
        active_principal_id: Some("user-1"),
        parent_session_id: None,
        sessions: &inherited_sessions,
        session_working_set: &working_set,
        active_activations: &[],
        threads: &[],
        thread_groups: &[],
        thread_group_members: &[],
        thread_outcomes: &[],
        thread_signals: &[],
        schedules: &[],
        activation: Some(&inherited_eval),
        concurrent_activations: &[],
        background_tasks: &[],
        objectives: &[],
        work_assignments: &[],
        execution_targets: &[],
        execution_target_access: &[],
        evaluation_model_policy: &policy,
        capability_bindings: &[],
        cognitive_clock: &clock,
        frame_retirement_cooling_ticks: 8,
        state: &MindState::default(),
        observations: &[],
        pressure: &pressure,
        turn_budget: &budget,
        wake: &wake,
        references: &ContextReferences::default(),
    });
    let inherited_parsed = parse(&inherited_rendered).unwrap();
    assert_eq!(
        inherited_parsed.get_path(&["evaluation-environment", "model-selection", "session-route"]),
        None
    );
    assert_eq!(
        inherited_parsed.get_path(&["evaluation-environment", "model-selection", "active-route"]),
        Some(&SExpr::Atom("gpt-6.2-sol".to_string()))
    );
}

#[tokio::test]
async fn build_context_encoding_for_activation_with_model_projects_bound_model_when_activation_record_is_unbound(
) {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("model-route-encoding.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    store
        .create_agent_bundle(
            NewAgent {
                id: "route-agent".to_string(),
                title: "Route Agent".to_string(),
                root_context_id: "route-context".to_string(),
            },
            NewCognitiveContext {
                id: "route-context".to_string(),
                agent_id: "route-agent".to_string(),
                title: "Route Context".to_string(),
            },
            NewSession {
                id: "route-session".to_string(),
                agent_id: "route-agent".to_string(),
                context_id: "route-context".to_string(),
                parent_session_id: None,
                title: "Main".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
    store
        .update_session(
            "route-session",
            crate::memory::SessionUpdate {
                model_alias: Some(Some("deepseek-flash".to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .append(Event::new(
            "event:route-1".to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            serde_json::json!({
                "context_id": "route-context",
                "session_id": "route-session",
                "text": "which model?"
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await
        .unwrap();
    let event = store
        .query(QueryFilter {
            event_id: Some("event:route-1".to_string()),
            ..Default::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: "thread:route-1".to_string(),
            agent_id: "route-agent".to_string(),
            context_id: "route-context".to_string(),
            session_id: "route-session".to_string(),
            initiating_principal_id: None,
            root_turn_id: "event:route-1".to_string(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "self".to_string(),
            executor_id: None,
            target_id: None,
            supervision: crate::memory::ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation = store
        .ensure_thread_activation(NewThreadActivation {
            id: "activation:route-1".to_string(),
            agent_id: "route-agent".to_string(),
            context_id: "route-context".to_string(),
            session_id: "route-session".to_string(),
            initiating_principal_id: None,
            trigger_event_id: "event:route-1".to_string(),
            trigger_sequence: event.sequence.unwrap(),
            trigger_kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            root_turn_id: "event:route-1".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(activation.model_alias, None);

    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    )
    .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
    .with_evaluation_model_policy("gpt-6.2-sol", Vec::<String>::new());

    let view = engine
        .build_context_encoding_for_activation_with_model(
            "route-context",
            &activation,
            &HashSet::new(),
            Some("deepseek-flash"),
        )
        .await
        .unwrap();

    assert_eq!(
        view.activation
            .as_ref()
            .and_then(|focus| focus.model_alias.as_deref()),
        Some("deepseek-flash")
    );
    let parsed = parse(&view.sexpr).unwrap();
    assert_eq!(
        parsed.get_path(&["kernel", "current-activation", "model"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "default"]),
        Some(&SExpr::Atom("gpt-6.2-sol".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "session-route"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );
    assert_eq!(
        parsed.get_path(&["evaluation-environment", "model-selection", "active-route"]),
        Some(&SExpr::Atom("deepseek-flash".to_string()))
    );

    store
        .create_test_context(NewCognitiveContext {
            id: "different-context".into(),
            agent_id: "other-agent".into(),
            title: "Different Context".into(),
        })
        .await
        .unwrap();
    let crossed = engine
        .build_context_encoding_for_activation("different-context", &activation, &HashSet::new())
        .await;
    assert!(
        crossed.is_err(),
        "a real Activation must not be projected into another Context"
    );
}

#[test]
fn final_dialogue_directive_keeps_objective_visible_but_read_only() {
    let evaluation = ActivationFocus {
        activation_id: "work-dialogue".to_string(),
        thread_id: Some("actual-test-thread".into()),
        session_id: "session-a".to_string(),
        principal_id: Some("principal:a".to_string()),
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "message-new".to_string(),
        root_event_id: "message-new".to_string(),
        root_input_format: None,
        thread_kind: "dialogue_turn".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "人呢？".to_string(),
        trigger_event_id: "message-new".to_string(),
        trigger_kind: "chat/user_message".to_string(),
        trigger_preview: "人呢？".to_string(),
        trigger_fallback_preview: None,
        signal_batch: Vec::new(),
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".to_string(),
        supervisor_id: Some("dialogue-router".to_string()),
        model_alias: None,
    };
    let now = Utc::now();
    let objectives = vec![ObjectiveRecord {
        model_alias: None,
        reasoning_effort: None,
        id: "objective-background".to_string(),
        agent_id: "agent-a".to_string(),
        context_id: "context-a".to_string(),
        coordinator_session_id: "session-a".to_string(),
        delivery_session_id: "session-a".to_string(),
        parent_objective_id: None,
        source_event_id: "objective-source".to_string(),
        initiating_principal_id: None,
        stated_objective: "继续后台编码任务".to_string(),
        revision: 3,
        generation: 1,
        status: ObjectiveStatus::Active,
        status_reason: Some("等待后台工具".to_string()),
        wait_condition: None,
        completion_intent: None,
        active_evaluation_id: Some("objective-evaluation".to_string()),
        evaluation_lease_expires_at: None,
        continuation_sequence: 2,
        token_budget: None,
        tokens_used: 100,
        time_used_seconds: 12,
        created_at: now,
        updated_at: now,
    }];

    let rendered =
        render_evaluation_directive(&evaluation, &objectives, &ContextReferences::default())
            .to_string();
    assert!(rendered.contains("(thread (kind dialogue-turn)"));
    assert!(rendered.contains("(objective-binding none)"));
    assert!(rendered.contains("(status active)"));
    assert!(rendered.contains("(role background-read-only)"));
    assert!(rendered.contains("(goal 继续后台编码任务)"));
}

#[test]
fn routed_user_wake_keeps_exact_objective_binding_and_convergence_contract() {
    let evaluation = ActivationFocus {
        activation_id: "work-objective-user-wake".to_string(),
        thread_id: Some("actual-test-thread".into()),
        session_id: "session-a".to_string(),
        principal_id: Some("principal:a".to_string()),
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "message-resume".to_string(),
        root_event_id: "message-resume".to_string(),
        root_input_format: None,
        // The physical route began as a user message, but the durable
        // Objective claim promotes its responsibility to Execution.
        thread_kind: "execution".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "立刻开干".to_string(),
        trigger_event_id: "message-resume".to_string(),
        trigger_kind: "chat/user_message".to_string(),
        trigger_preview: "立刻开干".to_string(),
        trigger_fallback_preview: None,
        signal_batch: Vec::new(),
        objective_id: Some("objective-active".to_string()),
        objective_evaluation_id: Some("objective-evaluation-resumed".to_string()),
        supervisor_kind: "objective".to_string(),
        supervisor_id: Some("objective-active".to_string()),
        model_alias: None,
    };
    let now = Utc::now();
    let objectives = vec![ObjectiveRecord {
        model_alias: None,
        reasoning_effort: None,
        id: "objective-active".to_string(),
        agent_id: "agent-a".to_string(),
        context_id: "context-a".to_string(),
        coordinator_session_id: "session-a".to_string(),
        delivery_session_id: "session-a".to_string(),
        parent_objective_id: None,
        source_event_id: "objective-source".to_string(),
        initiating_principal_id: None,
        stated_objective: "完成完整绘画项目".to_string(),
        revision: 8,
        generation: 1,
        status: ObjectiveStatus::Active,
        status_reason: Some("用户输入已满足等待".to_string()),
        wait_condition: None,
        completion_intent: None,
        active_evaluation_id: Some("objective-evaluation-resumed".to_string()),
        evaluation_lease_expires_at: None,
        continuation_sequence: 7,
        token_budget: None,
        tokens_used: 100,
        time_used_seconds: 12,
        created_at: now,
        updated_at: now,
    }];

    let rendered =
        render_evaluation_directive(&evaluation, &objectives, &ContextReferences::default())
            .to_string();
    assert!(rendered.contains("(mode objective-evaluation)"));
    assert!(rendered.contains("(objective-binding objective-active)"));
    assert!(rendered.contains("(objective-evaluation objective-evaluation-resumed)"));
    assert!(rendered.contains("(root-kind chat/user_message)"));
    assert!(rendered.contains("(root-input 立刻开干)"));
    assert!(rendered.contains("classify the previous Objective Evaluation"));
    assert!(rendered.contains("take the next materially different safe action"));
    assert!(rendered.contains("call objective_update(status=completed)"));
    assert!(rendered
        .contains("a reply using the active response encoding or no_reply ends only this Objective Evaluation slice"));
}

#[test]
fn internal_infer_directive_keeps_metadata_optional_and_business_encoding_unchanged() {
    let mut evaluation = ActivationFocus {
        activation_id: "infer-work".into(),
        thread_id: Some("infer-thread".into()),
        session_id: "infer-session".into(),
        principal_id: Some("human".into()),
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "infer-root".into(),
        root_event_id: "infer-root".into(),
        root_input_format: None,
        thread_kind: "execution".into(),
        root_kind: "chat/infer_request".into(),
        root_preview: "typed body".into(),
        trigger_event_id: "work-result".into(),
        trigger_kind: "chat/tool_output".into(),
        trigger_preview: "actual result".into(),
        trigger_fallback_preview: None,
        signal_batch: vec![],
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".into(),
        supervisor_id: Some("event-router".into()),
        model_alias: None,
    };
    let directive =
        render_evaluation_directive(&evaluation, &[], &ContextReferences::default()).to_string();
    assert!(directive.contains("(mode internal-infer)"));
    assert!(directive.contains("via frozen session-io-return"));
    assert!(directive.contains("raw JSON/UTF-8 under native_v3"));
    assert!(!directive.contains("not merely a prose field or an Evaluation wrapper"));
    assert!(directive.contains("When annotations_enabled=true on work calls, supply _morphz"));
    assert!(directive.contains("Do not add calls solely for annotations"));
    evaluation.root_kind = "chat/user_message".into();
    evaluation.thread_kind = "dialogue_turn".into();
    let dialogue =
        render_evaluation_directive(&evaluation, &[], &ContextReferences::default()).to_string();
    assert!(dialogue.contains("When annotations_enabled=true on work calls, supply _morphz {intent, execution}; otherwise omit _morphz"));
    assert!(dialogue.contains("Follow session-io-return"));
    assert!(!dialogue.contains("execution result WITH the final answer"));
    assert!(!dialogue.contains("calls[index].intent"));
}

#[test]
fn first_seen_principal_is_rendered_as_a_distinct_authenticated_arrival() {
    let evaluation = ActivationFocus {
        activation_id: "work-first-seen".to_string(),
        thread_id: Some("actual-test-thread".into()),
        session_id: "session-first-seen".to_string(),
        principal_id: Some("principal:new".to_string()),
        principal_first_seen_in_context: true,
        principal_encounter_id: Some("principal_encounter_event-new".to_string()),
        root_turn_id: "event-new".to_string(),
        root_event_id: "event-new".to_string(),
        root_input_format: None,
        thread_kind: "dialogue_turn".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "hello".to_string(),
        trigger_event_id: "event-new".to_string(),
        trigger_kind: "chat/user_message".to_string(),
        trigger_preview: "hello".to_string(),
        trigger_fallback_preview: None,
        signal_batch: Vec::new(),
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".to_string(),
        supervisor_id: Some("dialogue-router".to_string()),
        model_alias: None,
    };

    let current = render_current_activation(&evaluation, &ContextReferences::default()).to_string();
    assert!(current.contains("(first-seen-in-context true)"));
    assert!(current.contains("(prior-interaction none)"));
    assert!(!current.contains("(prior-cognition none)"));
    assert!(current.contains("(identity-equivalence none)"));
    assert!(current.contains("(encounter principal_encounter_event-new)"));

    let directive =
        render_evaluation_directive(&evaluation, &[], &ContextReferences::default()).to_string();
    assert!(directive.contains("(principal-arrival"));
    assert!(directive.contains("(principal principal:new)"));
    assert!(directive.contains("(first-seen-in-context true)"));
    assert!(directive.contains("(prior-interaction none)"));
    assert!(!directive.contains("(prior-cognition none)"));
    assert!(directive.contains("distinct authenticated Principal"));
    assert!(directive.contains("without forcing an identity questionnaire"));
}

#[test]
fn turn_control_counts_attempts_without_periodic_prompt_or_phase_changes() {
    let user = Event::new(
        "user:1".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::new(),
    );
    let call = |id: &str| {
        Event::new(
            id.to_string(),
            "Agent".to_string(),
            TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            serde_json::Map::new(),
        )
    };
    let config = OrchestratorConfig {
        attempt_soft_checkpoint_interval: 3,
        max_context_transactions_per_turn: 2,
        ..Default::default()
    };
    let events = vec![call("old"), user, call("new-1"), call("new-2")];
    assert_eq!(turn_budget_for(&events, &config).attempt, 3);
    for n in [1, 2, 3, 4, 89, 90, 91, 180, 181, usize::MAX] {
        let budget =
            crate::orchestrator::context::render::turn_budget_from_counts(n - 1, 1, &config);
        assert_eq!(budget.attempt, n);
        assert_eq!(budget.phase, "work");
        assert!(budget.context_tx_available);
        let rendered =
            crate::orchestrator::context::render::render_turn_control(&budget).to_string();
        assert!(!rendered.contains("checkpoint"));
        assert!(rendered.contains("(context-transactions-used 1)"));
    }
}

#[test]
fn objective_evaluation_started_does_not_reset_context_tx_cycle_budget() {
    let event = |id: &str, event_type: &str, topic: &str, payload: serde_json::Value| {
        Event::new(
            id.to_string(),
            "test".to_string(),
            event_type.to_string(),
            topic.to_string(),
            payload.as_object().unwrap().clone(),
        )
    };
    let context_tx_call = |id: &str| {
        event(
            id,
            TYPE_AGENT_CALL,
            "chat/assistant_call",
            json!({
                "continuation_tool_calls": [{
                    "function": {"name": "context_tx", "arguments": "{}"}
                }]
            }),
        )
    };
    let events = vec![
        event("user-1", TYPE_USER_MESSAGE, "chat/user_message", json!({})),
        context_tx_call("call-old-1"),
        context_tx_call("call-old-2"),
        event(
            "objective-cycle-2",
            crate::objective::TYPE_OBJECTIVE_CONTROL,
            "objective/evaluation_started",
            json!({"objective_id":"objective-1"}),
        ),
        context_tx_call("call-current"),
    ];
    let config = OrchestratorConfig {
        max_context_transactions_per_turn: 2,
        ..OrchestratorConfig::default()
    };
    let budget = turn_budget_for(&events, &config);
    assert_eq!(budget.attempt, 4);
    assert_eq!(budget.context_transactions_used, 3);
    assert!(!budget.context_tx_available);
}

#[test]
fn context_only_calls_use_an_independent_budget() {
    let user = Event::new(
        "user:1".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::new(),
    );
    let context_call = |id: &str| {
        Event::new(
            id.to_string(),
            "Agent".to_string(),
            TYPE_AGENT_CALL.to_string(),
            "chat/assistant_call".to_string(),
            vec![(
                "tool_calls".to_string(),
                json!([{"function": {"name": "context_tx"}}]),
            )]
            .into_iter()
            .collect(),
        )
    };
    let physical_call = Event::new(
        "read".to_string(),
        "Agent".to_string(),
        TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        vec![(
            "tool_calls".to_string(),
            json!([{"function": {"name": "read"}}]),
        )]
        .into_iter()
        .collect(),
    );
    let config = OrchestratorConfig {
        attempt_soft_checkpoint_interval: 4,
        max_context_transactions_per_turn: 2,
        ..Default::default()
    };
    let budget = turn_budget_for(
        &[
            user,
            context_call("context-1"),
            context_call("context-2"),
            physical_call,
        ],
        &config,
    );
    assert_eq!(budget.attempt, 4);
    assert_eq!(budget.context_transactions_used, 2);
    assert!(!budget.context_tx_available);
    assert_eq!(budget.phase, "work");
}

#[test]
fn disabled_context_transactions_are_unavailable_even_with_unused_budget() {
    let user = Event::new(
        "user:read-only".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::new(),
    );
    let config = OrchestratorConfig {
        context_transactions_enabled: false,
        max_context_transactions_per_turn: 6,
        ..Default::default()
    };
    let budget = turn_budget_for(&[user], &config);
    assert_eq!(budget.context_transactions_used, 0);
    assert_eq!(budget.context_transactions_limit, 6);
    assert!(!budget.context_tx_available);
}

#[test]
fn pure_infer_keeps_complete_program_and_lexical_captures_in_root_input() {
    let now = chrono::Utc::now();
    let activation: ThreadActivationRecord = serde_json::from_value(json!({
        "id": "activation", "revision": 1, "generation": 1,
        "agent_id": "agent", "context_id": "context", "session_id": "session",
        "root_turn_id": "infer", "trigger_event_id": "infer", "trigger_sequence": 1,
        "trigger_kind": "chat/infer_request", "status": "queued",
        "created_at": now, "updated_at": now,
    }))
    .unwrap();
    let thread: ThreadRecord = serde_json::from_value(json!({
        "id": "child", "revision": 1, "generation": 1,
        "agent_id": "agent", "context_id": "context", "session_id": "session",
        "root_turn_id": "infer", "kind": "execution", "lifecycle": "open", "control_state": "active",
        "executor_kind": "plan_infer", "executor_id": "plan",
        "supervision": ThreadSupervision::runtime("test"), "delivery_status": "none",
        "created_at": now, "updated_at": now,
    })).unwrap();
    let text = format!(
        "{} REQUIRED-MIDDLE-CAPTURE {}",
        "a".repeat(2_000),
        "z".repeat(2_000)
    );
    let event = Event::new(
        "infer".into(),
        "Runtime-Yao".into(),
        TYPE_INFER_REQUEST.into(),
        "chat/infer_request".into(),
        json!({"text": text}).as_object().unwrap().clone(),
    );
    let focus = activation_focus(
        &activation,
        &[],
        &[],
        Some(&thread),
        Some(&event),
        Some(&event),
    );
    assert_eq!(focus.root_preview, text);
    assert!(!focus.root_preview.contains("use recall"));
    // An arbitrary event named infer is not enough to bypass previews.
    let ordinary = activation_focus(&activation, &[], &[], None, Some(&event), Some(&event));
    assert!(!ordinary.root_preview.contains("REQUIRED-MIDDLE-CAPTURE"));
}

#[test]
fn wake_signal_distinguishes_user_external_tool_and_context_receipt() {
    let user = Event::new(
        "user:1".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::new(),
    );
    assert_eq!(wake_for(std::slice::from_ref(&user)).cause, "user-message");

    let read_output = Event::new(
        "output:read".to_string(),
        "Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![("tool_name".to_string(), json!("read"))]
            .into_iter()
            .collect(),
    );
    let external = wake_for(&[user.clone(), read_output]);
    assert_eq!(external.cause, "tool-output");
    assert_eq!(external.tool_name.as_deref(), Some("read"));
    assert!(external.visible_in_inbox);

    let context_output = Event::new(
        "output:context".to_string(),
        "Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("context_tx")),
            ("text".to_string(), json!(r#"{"status":"committed"}"#)),
        ]
        .into_iter()
        .collect(),
    );
    let receipt = wake_for(&[user.clone(), context_output]);
    assert_eq!(receipt.cause, "context-transaction-result");
    assert!(!receipt.visible_in_inbox);

    let failure = Event::new(
        "output:context-failure".to_string(),
        "Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("context_tx")),
            ("text".to_string(), json!("执行失败: stale version")),
        ]
        .into_iter()
        .collect(),
    );
    let failure_wake = wake_for(&[user.clone(), failure]);
    assert_eq!(failure_wake.cause, "context-transaction-result");
    assert!(failure_wake.visible_in_inbox);

    // A question raised by the Agent's own half-evaluated program must not
    // look like someone speaking: mistaking it for a user message would
    // send the answer to the user instead of to the waiting `infer`.
    let infer_request = Event::new(
        "infer:1".to_string(),
        "Runtime-Evaluator".to_string(),
        crate::event::TYPE_INFER_REQUEST.to_string(),
        "chat/infer_request".to_string(),
        vec![("task".to_string(), json!("铜印现在是什么形态"))]
            .into_iter()
            .collect(),
    );
    let inference = wake_for(&[user.clone(), infer_request]);
    assert_eq!(inference.cause, "infer-request");
    assert!(inference.visible_in_inbox);

    let dialogue_retry = Event::new(
        "retry:1".to_string(),
        "Runtime-DialogueRetry".to_string(),
        crate::event::TYPE_INFER_REQUEST.to_string(),
        "chat/dialogue_retry".to_string(),
        vec![("root_turn_id".to_string(), json!("user:1"))]
            .into_iter()
            .collect(),
    );
    let retry_wake = wake_for(&[user.clone(), dialogue_retry]);
    assert_eq!(retry_wake.cause, "dialogue-retry");
    assert!(retry_wake.visible_in_inbox);

    let policy = Event::new(
        "output:context-policy".to_string(),
        "Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("context_tx")),
            (
                "context_tx_status".to_string(),
                json!("attachment-required"),
            ),
            (
                "text".to_string(),
                json!("执行拒绝: CONTEXT_TX_ATTACHMENT_REQUIRED"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let policy_wake = wake_for(&[user, policy]);
    assert_eq!(policy_wake.cause, "context-transaction-result");
    assert!(policy_wake.visible_in_inbox);
}

#[test]
fn control_plane_signal_does_not_expose_a_forgeable_observation_sequence() {
    let focus = ActivationFocus {
        activation_id: "work-control".to_string(),
        thread_id: Some("actual-test-thread".into()),
        session_id: "session-control".to_string(),
        principal_id: None,
        principal_first_seen_in_context: false,
        principal_encounter_id: None,
        root_turn_id: "user:root".to_string(),
        root_event_id: "user:root".to_string(),
        root_input_format: None,
        thread_kind: "execution".to_string(),
        root_kind: "chat/user_message".to_string(),
        root_preview: "continue".to_string(),
        trigger_event_id: "output:context-receipt".to_string(),
        trigger_kind: "chat/tool_output".to_string(),
        trigger_preview: r#"{"status":"committed"}"#.to_string(),
        trigger_fallback_preview: None,
        signal_batch: vec![ActivationSignalFocus {
            event_id: "output:context-receipt".to_string(),
            kind: "chat/tool_output".to_string(),
            sequence: 122_453,
        }],
        objective_id: None,
        objective_evaluation_id: None,
        supervisor_kind: "runtime".to_string(),
        supervisor_id: Some("event-router".to_string()),
        model_alias: None,
    };

    let rendered = render_current_activation(&focus, &ContextReferences::default()).to_string();
    assert!(rendered.contains(
        "(signal-batch (signal (event output:context-receipt) (kind chat/tool_output) (observation-ref none)))"
    ));
    assert!(!rendered.contains("122453"));
    assert!(!rendered.contains("@e122453"));
}

#[test]
fn retire_inline_reason_returns_actionable_error() {
    let tx = parse_transaction(
        "(context-tx (base-version 0) (reason \"cleanup\") (retire event:1 \"inline reason\"))",
    )
    .unwrap();
    let error = apply_parsed_transaction(&MindState::default(), &tx, &observations(&["event:1"]))
        .unwrap_err();
    assert!(error.contains("reason must be written at transaction level"));
    assert!(error.contains("not inside retire"));
}

#[test]
fn derive_multiple_bodies_are_canonicalized_without_losing_sources() {
    let tx = parse_transaction(
        "(context-tx (base-version 0) (derive task (from user:1) (goal x) (status active)))",
    )
    .unwrap();
    let (state, _) =
        apply_parsed_transaction(&MindState::default(), &tx, &observations(&["user:1"])).unwrap();
    assert_eq!(state.frames[0].sources, vec!["user:1"]);
    assert_eq!(
        state.frames[0].body,
        "(context-body (goal x) (status active))"
    );
}

#[test]
fn create_multiple_bodies_are_canonicalized_and_single_body_stays_compatible() {
    let tx = parse_transaction(
        "(context-tx (base-version 0) (create task (goal x) (status active)) (create note (note y)))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction(&MindState::default(), &tx, &HashSet::new()).unwrap();
    assert_eq!(
        state.frames[0].body,
        "(context-body (goal x) (status active))"
    );
    assert_eq!(state.frames[1].body, "(note y)");
}

#[test]
fn revise_multiple_bodies_supports_optional_sources() {
    let mut state = MindState::default();
    state.frames.push(ContextFrame {
        id: "task".to_string(),
        body: "(status pending)".to_string(),
        sources: Vec::new(),
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 0,
        updated_version: 0,
    });
    let tx = parse_transaction(
        "(context-tx (base-version 0) (revise task (from user:1) (status completed) (next none)))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction(&state, &tx, &observations(&["user:1"])).unwrap();
    assert_eq!(state.frames[0].sources, vec!["user:1"]);
    assert_eq!(
        state.frames[0].body,
        "(context-body (status completed) (next none))"
    );
    assert_eq!(state.frames[0].revision, 2);
}

#[test]
fn create_with_from_is_rejected_in_favor_of_explicit_derive() {
    let error = parse_transaction(
        "(context-tx (base-version 0) (create task (from user:1) (status active)))",
    )
    .unwrap_err();
    assert!(error.contains("create does not accept"));
    assert!(error.contains("derive"));
}

#[test]
fn preview_keeps_head_and_tail_without_semantic_rewrite() {
    let (preview, truncated) = preview_text("abcdefghij", 6);
    assert!(truncated);
    assert_eq!(
        preview, "abcdef",
        "a tiny budget cannot also fit the recall marker"
    );
    let original = "abcdefghij".repeat(30);
    let (preview, truncated) = preview_text(&original, 100);
    assert!(truncated);
    assert!(preview.starts_with("abc"));
    assert!(preview.ends_with("hij"));
    assert!(preview.contains("use recall with this ref"));
    assert!(preview.chars().count() <= 100);
}

#[test]
fn supersedes_relation_marks_freshness_without_deleting_history() {
    let old = Event::new(
        "config:old".to_string(),
        "Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("configuration")),
            ("text".to_string(), json!("port=8080")),
            (
                "context_resource".to_string(),
                json!({"kind":"configuration", "key":"service-port", "version":"v1"}),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let new = Event::new(
        "config:new".to_string(),
        "Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("configuration")),
            ("text".to_string(), json!("port=9090")),
            (
                "context_resource".to_string(),
                json!({"kind":"configuration", "key":"service-port", "version":"v2"}),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let tx = parse_transaction(
        "(context-tx (base-version 0) (relate config:new supersedes config:old))",
    )
    .unwrap();
    let ids = observations(&["config:old", "config:new"]);
    let (state, _) = apply_parsed_transaction(&MindState::default(), &tx, &ids).unwrap();
    let metadata = observation_metadata(&[old, new], &state);

    assert_eq!(metadata["config:new"].freshness.latest, Some(true));
    assert_eq!(metadata["config:old"].freshness.latest, Some(false));
    assert_eq!(
        metadata["config:old"].freshness.superseded_by,
        vec!["config:new"]
    );
    assert!(!state.retired.contains("config:old"));

    let remove = parse_transaction(
        "(context-tx (base-version 1) (reason \"关系判断已撤销\") (unrelate config:new supersedes config:old))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction(&state, &remove, &ids).unwrap();
    assert!(state.relations.is_empty());
}

#[test]
fn usage_counts_only_active_recall_and_semantic_sources() {
    let source = Event::new(
        "evidence:1".to_string(),
        "Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("source")),
            ("text".to_string(), json!("important evidence")),
        ]
        .into_iter()
        .collect(),
    );
    let recall = Event::new(
        "recall:1".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("tool_name".to_string(), json!("recall")),
            (
                "text".to_string(),
                json!(json!({"event_id":"evidence:1", "text":"important evidence"}).to_string()),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let transaction =
        "(context-tx (base-version 0) (derive finding (from evidence:1) (fact verified)))";
    let committed = Event::new(
        "context:1".to_string(),
        "Agent-Context".to_string(),
        TYPE_CONTEXT_TRANSACTION.to_string(),
        "chat/context_tx_committed".to_string(),
        vec![("transaction".to_string(), json!(transaction))]
            .into_iter()
            .collect(),
    );
    let mut state = MindState::default();
    state.frames.push(ContextFrame {
        id: "finding".to_string(),
        body: "(fact verified)".to_string(),
        sources: vec!["evidence:1".to_string()],
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 1,
        updated_version: 1,
    });
    let metadata = observation_metadata(&[source, recall, committed], &state);
    let usage = &metadata["evidence:1"].usage;
    assert_eq!(usage.recall_count_total, 1);
    assert_eq!(usage.reference_count_total, 1);
    assert_eq!(usage.referenced_by_active_frames, 1);

    let merely_present = Event::new(
        "evidence:2".to_string(),
        "Tool".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![("text".to_string(), json!("only shown"))]
            .into_iter()
            .collect(),
    );
    let metadata = observation_metadata(&[merely_present], &MindState::default());
    assert_eq!(metadata["evidence:2"].usage, ContextUsage::default());
}

#[test]
fn dialogue_input_batch_preserves_message_order_and_boundaries() {
    let events = [
        ("user:b", "先把标题改短一点", 42),
        ("user:c", "另外不要改变正文结构", 43),
    ]
    .into_iter()
    .map(|(id, text, sequence)| {
        let mut event = Event::new(
            id.to_string(),
            "User".to_string(),
            TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            vec![("text".to_string(), json!(text))]
                .into_iter()
                .collect(),
        );
        event.sequence = Some(sequence);
        event
    })
    .collect::<Vec<_>>();
    let now = Utc::now();
    let signals = events
        .iter()
        .map(|event| ThreadSignalRecord {
            id: format!("signal:{}", event.id),
            thread_id: "thread:next-dialogue".to_string(),
            thread_generation: 1,
            event_id: event.id.clone(),
            principal_id: Some("principal-default".to_string()),
            sequence: event.sequence.unwrap(),
            kind: "chat/user_message".to_string(),
            parent_activation_id: None,
            status: ThreadSignalStatus::Claimed,
            created_at: now,
            claimed_at: Some(now),
            acknowledged_at: None,
        })
        .collect::<Vec<_>>();

    let preview = dialogue_input_batch_preview(events.first(), &signals, &events);
    assert!(preview.contains("[input 1 · event user:b · sequence 42]"));
    assert!(preview.contains("先把标题改短一点"));
    assert!(preview.contains("[input 2 · event user:c · sequence 43]"));
    assert!(preview.contains("另外不要改变正文结构"));
    assert!(
        preview.find("先把标题改短一点").unwrap() < preview.find("另外不要改变正文结构").unwrap()
    );
}

#[test]
fn chronology_and_causality_are_runtime_facts() {
    let mut user = Event::new(
        "user:1".to_string(),
        "User".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        serde_json::Map::new(),
    );
    user.sequence = Some(41);
    let call = Event::new(
        "call:1".to_string(),
        "Agent-Morphz".to_string(),
        TYPE_AGENT_CALL.to_string(),
        "chat/assistant_call".to_string(),
        vec![("attempt_id".to_string(), json!("attempt:1"))]
            .into_iter()
            .collect(),
    );
    let mut output = Event::new(
        "output:1".to_string(),
        "System-Executor".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        vec![
            ("attempt_id".to_string(), json!("attempt:1")),
            ("tool_call_id".to_string(), json!("tool-call:1")),
            ("text".to_string(), json!("result")),
        ]
        .into_iter()
        .collect(),
    );
    output.sequence = Some(43);

    let metadata = observation_metadata(&[user, call, output], &MindState::default());
    assert_eq!(metadata["output:1"].sequence, 43);
    assert_eq!(metadata["output:1"].turn, 1);
    assert_eq!(metadata["output:1"].attempt, Some(1));
    assert_eq!(
        metadata["output:1"].caused_by.as_deref(),
        Some("tool-call:1")
    );
}

#[test]
fn mind_state_defaults_optional_relation_collections() {
    let state: MindState = serde_json::from_value(json!({
        "version": 2,
        "frames": [],
        "retired": [],
        "protected": []
    }))
    .unwrap();
    assert_eq!(state.version, 2);
    assert!(state.relations.is_empty());
    assert!(state.checkpoints.is_empty());
}

#[test]
fn checkpoint_rollback_restores_complete_frame_after_lossy_revision() {
    let observations = HashSet::new();
    let create = parse_transaction(
        "(context-tx (base-version 0) (create project (project ORBIT-42) (port 9090) (timezone UTC)) (protect project))",
    )
    .unwrap();
    let (state, _) =
        apply_parsed_transaction(&MindState::default(), &create, &observations).unwrap();
    let checkpoint =
        parse_transaction("(context-tx (base-version 1) (checkpoint before-policy-change))")
            .unwrap();
    let (state, _) = apply_parsed_transaction(&state, &checkpoint, &observations).unwrap();
    assert_eq!(state.checkpoints.len(), 1);

    let lossy = parse_transaction(
        "(context-tx (base-version 2) (revise project (timezone Asia/Shanghai)))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction(&state, &lossy, &observations).unwrap();
    assert!(!state.frames[0].body.contains("ORBIT-42"));

    let rollback = parse_transaction(
        "(context-tx (base-version 3) (reason \"stable identity was lost\") (rollback before-policy-change))",
    )
    .unwrap();
    let (state, changes) = apply_parsed_transaction(&state, &rollback, &observations).unwrap();
    assert!(state.frames[0].body.contains("ORBIT-42"));
    assert!(state.frames[0].body.contains("9090"));
    assert!(state.protected.contains("project"));
    assert_eq!(state.checkpoints.len(), 1);
    assert_eq!(changes[0].operation, "rollback");

    let drop_checkpoint = parse_transaction(
        "(context-tx (base-version 4) (reason \"recovery verified\") (drop-checkpoint before-policy-change))",
    )
    .unwrap();
    let (state, _) = apply_parsed_transaction(&state, &drop_checkpoint, &observations).unwrap();
    assert!(state.checkpoints.is_empty());
}

#[test]
fn runtime_generated_long_event_ids_remain_valid_context_references() {
    let id = format!(
        "output_attempt_{}_call_{}",
        "session".repeat(35),
        "a".repeat(64)
    );
    assert!(id.len() > 128);
    assert_eq!(validated_id(&id).unwrap(), id);
}

#[tokio::test]
async fn short_event_references_are_rendered_resolved_and_canonicalized_for_replay() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("short-event-references.db");
    let store = Arc::new(SqliteStore::new(db.to_str().unwrap()).await.unwrap());
    let session_id = "short-reference-session";
    let long_id = format!(
        "output_attempt_{}_call_{}",
        "session".repeat(25),
        "a".repeat(48)
    );
    store
        .append(Event::new(
            long_id.clone(),
            "System-Executor".to_string(),
            TYPE_TOOL_OUTPUT.to_string(),
            "chat/tool_output".to_string(),
            vec![
                ("session_id".to_string(), json!(session_id)),
                ("text".to_string(), json!("stable evidence")),
            ]
            .into_iter()
            .collect(),
        ))
        .await
        .unwrap();
    let config = OrchestratorConfig::default();
    let engine = ContextEngine::new(Arc::clone(&store) as Arc<dyn EventStore>, config.clone());

    let before = engine
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(before.observations[0].reference, "@e1");
    assert!(before.sexpr.contains("(ref @e1)"));
    assert!(before.sexpr.contains("(event @e1)"));
    assert!(!before.sexpr.contains(&long_id));

    engine
        .apply_context_transaction(
            session_id,
            session_id,
            r#"(context-tx (base-version 0) (reason "evidence absorbed")
                (derive finding (from @e1) (finding stable) (confidence high))
                (relate finding supersedes @e1)
                (protect finding)
                (retire @e1))"#,
        )
        .await
        .unwrap();

    let after = engine
        .build_context_encoding(session_id, session_id, &HashSet::new())
        .await
        .unwrap();
    assert_eq!(after.state.frames[0].sources, vec![long_id.clone()]);
    assert_eq!(
        after.state.frames[0].body,
        "(context-body (finding stable) (confidence high))"
    );
    assert_eq!(after.state.relations[0].object, long_id);
    assert!(after
        .state
        .retired
        .contains(&after.state.frames[0].sources[0]));
    assert!(after.sexpr.contains("(sources @e1)"));
    assert!(after.sexpr.contains("(supersedes @e1)"));
    assert!(!after.sexpr.contains(&after.state.frames[0].sources[0]));
    let committed = store
        .query(QueryFilter {
            session_id: Some(session_id.to_string()),
            topic: Some("chat/context_tx_committed".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let canonical = committed[0].payload["transaction"].as_str().unwrap();
    assert!(canonical.contains(&after.state.frames[0].sources[0]));
    assert!(!canonical.contains("@e1"));

    let restarted = ContextEngine::new(store, config);
    assert_eq!(
        restarted
            .build_context_encoding(session_id, session_id, &HashSet::new())
            .await
            .unwrap()
            .state,
        after.state
    );
}

#[tokio::test]
async fn context_engine_auto_rebases_disjoint_frame_commits() {
    let tmp = TempDir::new().unwrap();
    let store = Arc::new(
        SqliteStore::new(tmp.path().join("frame-mvcc.db").to_str().unwrap())
            .await
            .unwrap(),
    );
    let engine = ContextEngine::new(
        Arc::clone(&store) as Arc<dyn EventStore>,
        OrchestratorConfig::default(),
    );

    engine
        .apply_context_transaction(
            "frame-mvcc-context",
            "session-a",
            "(context-tx (base-version 0) (create frame-a (fact a)))",
        )
        .await
        .unwrap();
    let rebased = engine
        .apply_context_transaction(
            "frame-mvcc-context",
            "session-b",
            "(context-tx (base-version 0) (create frame-b (fact b)))",
        )
        .await
        .unwrap();

    assert_eq!(rebased.before_version, 1);
    assert_eq!(rebased.after_version, 2);
    let state = engine
        .load_current_mind("frame-mvcc-context", None)
        .await
        .unwrap();
    assert_eq!(state.version, 2);
    assert!(state.frames.iter().any(|frame| frame.id == "frame-a"));
    assert!(state.frames.iter().any(|frame| frame.id == "frame-b"));
    let committed = store
        .query(QueryFilter {
            topic: Some("chat/context_tx_committed".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let rebased_event = committed
        .iter()
        .find(|event| event.payload["after_version"] == json!(2))
        .unwrap();
    assert_eq!(rebased_event.payload["requested_base_version"], json!(0));
    assert_eq!(rebased_event.payload["before_version"], json!(1));
    assert_eq!(rebased_event.payload["auto_rebased"], json!(true));
    assert!(rebased_event.payload["transaction"]
        .as_str()
        .unwrap()
        .contains("(base-version 1)"));
    let metrics = engine.capacity_metrics();
    assert_eq!(metrics.context_tx_conflicts_total, 1);
    assert_eq!(metrics.context_tx_auto_rebases_total, 1);
}
